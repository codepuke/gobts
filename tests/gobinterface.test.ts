import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { decode, encode } from '../src/index.ts';
import {
  GobInterface, GobObject, Schema, SliceOf, MapOf, SemanticType,
  GOB_INT, GOB_UINT, GOB_FLOAT, GOB_BOOL, GOB_STRING, GOB_BYTES, GOB_INTERFACE,
} from '../src/types.ts';
import { GobEncodeError } from '../src/errors.ts';
import {
  goVerifyAvailable, runGoVerify, loadTestdata, messageTypeIds,
  LeafSchema, InnerSchema, OuterSchema, leaf, inner, nestedEncoder,
} from './fixtures.ts';

const maybeTest = goVerifyAvailable() ? test : test.skip;

// The encoder could put only structs in an interface{} position; Go also
// sends ints, strings, slices and maps there (and the decoder reads them).
// GobInterface names the Go type, and its gob type, of any value.

const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });

const goInt = (v: bigint): GobInterface => new GobInterface('int', GOB_INT, v);

/** The values go_verify and the round trips below use, in an Outer{I, Tail}. */
function cases(): Array<[unknown, string]> {
  return [
    [goInt(42n), 'int'],
    [new GobInterface('string', GOB_STRING, 'str'), 'string'],
    [new GobInterface('float64', GOB_FLOAT, 2.5), 'float'],
    [new GobInterface('bool', GOB_BOOL, true), 'bool'],
    [new GobInterface('[]int', SliceOf(GOB_INT), [1n, 2n]), 'slice'],
    [new GobInterface('[]string', SliceOf(GOB_STRING), ['a', 'b']), 'strings'],
    [new GobInterface('map[string]int', MapOf(GOB_STRING, GOB_INT), new Map([['a', 1n]])), 'map'],
    [new GobInterface('main.Leaf', LeafSchema, { X: 7n }), 'struct'],
    // A struct holding an interface, itself in an interface.
    [new GobInterface('main.Inner', InnerSchema, { J: goInt(8n) }), 'nested'],
    // A slice of interfaces in an interface.
    [new GobInterface('[]interface {}', SliceOf(GOB_INTERFACE), [goInt(1n), new GobInterface('string', GOB_STRING, 'x'), null]), 'nested slice'],
    // Zero values are still sent: the concrete value is a singleton.
    [goInt(0n), 'zero'],
    [null, 'nil'],
  ];
}

function encodeCases(): Uint8Array {
  const enc = new GobEncoder();
  for (const [I, Tail] of cases()) enc.encode({ I, Tail }, { schema: OuterSchema });
  return enc.bytes();
}

/** A decoded value as plain JSON-like data. */
function plain(v: unknown): unknown {
  if (v instanceof GobObject) return Object.fromEntries(v.entries().map(([k, x]) => [k, plain(x)]));
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [String(k), plain(x)]));
  if (Array.isArray(v)) return v.map(plain);
  if (typeof v === 'bigint') return Number(v);
  return v;
}

const expectedOuter = [
  { I: 42, Tail: 'int' },
  { I: 'str', Tail: 'string' },
  { I: 2.5, Tail: 'float' },
  { I: true, Tail: 'bool' },
  { I: [1, 2], Tail: 'slice' },
  { I: ['a', 'b'], Tail: 'strings' },
  { I: { a: 1 }, Tail: 'map' },
  { I: { X: 7 }, Tail: 'struct' },
  { I: { J: 8 }, Tail: 'nested' },
  { I: [1, 'x', null], Tail: 'nested slice' },
  { I: 0, Tail: 'zero' },
  { I: null, Tail: 'nil' },
];

describe('GobInterface', () => {
  test('every kind of concrete value round-trips', () => {
    const values = [...new GobDecoder(encodeCases())].map(plain);
    expect(values).toEqual(expectedOuter);
  });

  test('matches the layout Go writes for the same values (iface_scalars)', () => {
    const go = loadTestdata('iface_scalars');
    const enc = new GobEncoder();
    const goValues = [
      goInt(42n),
      new GobInterface('string', GOB_STRING, 'str'),
      new GobInterface('float64', GOB_FLOAT, 2.5),
      new GobInterface('bool', GOB_BOOL, true),
      new GobInterface('[]int', SliceOf(GOB_INT), [1n, 2n]),
      new GobInterface('map[string]int', MapOf(GOB_STRING, GOB_INT), new Map([['a', 1n]])),
    ];
    const tails = ['int', 'string', 'float', 'bool', 'slice', 'map'];
    goValues.forEach((I, i) => enc.encode({ I, Tail: tails[i] }, { schema: OuterSchema }));
    const ours = enc.bytes();
    // Same messages in the same order: Outer's definition, values, and the
    // slice and map types defined inside their interface values (so the
    // message count matches; Go numbers its types differently).
    const shape = (ids: number[]) => ids.map(id => (id < 0 ? 'def' : 'value'));
    expect(shape(messageTypeIds(ours))).toEqual(shape(messageTypeIds(go.gobBytes)));
    expect([...new GobDecoder(ours)].map(plain)).toEqual((go.expected as { values: unknown[] }).values);
  });

  test('a top-level GobInterface is a top-level interface value (type ID 8)', () => {
    const bytes = encode(new GobInterface('main.Leaf', LeafSchema, { X: 5n }));
    // The first message starts the value and ends with Leaf's definition; the
    // second carries on with Leaf's type ID and the value.
    expect(messageTypeIds(bytes)).toEqual([8, 65]);
    expect(plain(decode(bytes))).toEqual({ X: 5 });
    expect(plain(decode(encode(goInt(3n))))).toBe(3);
    expect(messageTypeIds(encode(goInt(3n)))).toEqual([8]);
  });

  test('top-level stream of GobInterface values, like Go\'s iface_top_level', () => {
    const go = loadTestdata('iface_top_level');
    const enc = new GobEncoder();
    enc.register('main.Leaf', LeafSchema);
    enc.encode(new GobInterface('main.Leaf', LeafSchema, { X: 5n }));
    enc.encode(new GobInterface('main.Inner', InnerSchema, {
      J: new GobInterface('main.Deep', new Schema('Deep', { M: GOB_INTERFACE }), { M: leaf(6n) }),
    }));
    const ours = enc.bytes();
    expect(messageTypeIds(ours).map(id => Math.sign(id))).toEqual(messageTypeIds(go.gobBytes).map(id => Math.sign(id)));
    expect([...new GobDecoder(ours)].map(plain)).toEqual((go.expected as { values: unknown[] }).values);
  });

  test('a struct concrete value may be a GobObject, a decoded one included', () => {
    const decoded = decode<GobObject>(encode({ X: 1n, Y: 2n }, { schema: PointSchema }));
    const bytes = encode(new GobInterface('main.Point', decoded.schema!, decoded));
    expect(plain(decode(bytes))).toEqual({ X: 1, Y: 2 });
  });

  test('semantic types convert, then travel as their wire type', () => {
    const Status = SemanticType<'on' | 'off'>({
      wire: GOB_BOOL, encode: v => v === 'on', decode: w => (w ? 'on' : 'off'), zero: 'off',
    });
    expect(decode<boolean>(encode(new GobInterface('main.Status', Status, 'on')))).toBe(true);
  });

  test('[]byte travels as []uint8, gob type BYTES', () => {
    const v = decode(encode(new GobInterface('[]uint8', GOB_BYTES, new Uint8Array([1, 2]))));
    expect(v).toEqual(new Uint8Array([1, 2]));
  });

  test('Go keys that are distinct but equal in JavaScript are a GobDecodeError, unless wrapped', () => {
    // map[any]int{int(1): 1, int64(1): 2, uint(1): 3}: three keys in Go.
    const m = new Map<unknown, bigint>([
      [goInt(1n), 1n],
      [new GobInterface('int64', GOB_INT, 1n), 2n],
      [new GobInterface('uint', GOB_UINT, 1n), 3n],
    ]);
    const bytes = encode(m, { keyType: GOB_INTERFACE, elemType: GOB_INT });
    expect(() => decode(bytes)).toThrow('2 of its keys are distinct in Go but equal here');
    expect(decode<Map<unknown, bigint>>(bytes, { wrapInterfaces: true }).size).toBe(3);
  });

  test('misuse is a GobEncodeError', () => {
    const box = (I: unknown) => () => encode({ I, Tail: '' }, { schema: OuterSchema });
    expect(box(42n)).toThrow(/new GobInterface/);
    expect(box('s')).toThrow(GobEncodeError);
    expect(box({ X: 1n })).toThrow(/plain object/);
    expect(box(new GobInterface('', GOB_INT, 1n))).toThrow(/must not be empty/);
    expect(box(new GobInterface('any', GOB_INTERFACE, 1n))).toThrow(/cannot hold an interface type/);
    expect(box(new GobInterface('int', GOB_INT, null))).toThrow(/must not be null/);
  });
});

describe('go_verify: GobInterface', () => {
  maybeTest('int, string, float64, bool, []int, []string, map[string]int, structs and nesting TS → Go', async () => {
    const result = await runGoVerify('iface_stream', encodeCases());
    expect(result).toEqual(expectedOuter);
  });

  maybeTest('top-level GobInterface values TS → Go', async () => {
    const enc = nestedEncoder();
    enc.encode(goInt(42n));
    enc.encode(new GobInterface('[]string', SliceOf(GOB_STRING), ['a']));
    enc.encode(new GobInterface('map[string]int', MapOf(GOB_STRING, GOB_INT), new Map([['k', 2n]])));
    enc.encode(new GobInterface('main.Leaf', LeafSchema, { X: 5n }));
    enc.encode(new GobInterface('main.Inner', InnerSchema, { J: inner(leaf(6n)) }));
    const result = await runGoVerify('iface_any_stream', enc.bytes());
    expect(result).toEqual([42, ['a'], { k: 2 }, { X: 5 }, { J: { J: { X: 6 } } }]);
  });
});

// map[any]int{nil: 1, "a": 2}: a nil interface is a valid map key in Go. It
// decodes to a null key, and a null key encodes as a nil interface.
describe('nil interface map keys', () => {
  const { gobBytes, expected } = loadTestdata('map_nil_key');
  const entries = (expected as { entries: Array<{ key: string | null; value: number }> }).entries;

  test('decode: the nil key is null', () => {
    const m = decode<Map<unknown, bigint>>(gobBytes);
    expect([...m]).toEqual(entries.map(e => [e.key, BigInt(e.value)]));
    expect(m.get(null)).toBe(1n);
  });

  test('round trip: null stays a nil key', () => {
    const m = new Map<unknown, bigint>([[null, 1n], [new GobInterface('string', GOB_STRING, 'a'), 2n]]);
    const back = decode<Map<unknown, bigint>>(encode(m, { keyType: GOB_INTERFACE, elemType: GOB_INT }));
    expect([...back]).toEqual([[null, 1n], ['a', 2n]]);
  });

  maybeTest('TS → Go, from a Map built here and from the decoded Go map', async () => {
    const want = entries;
    const built = new Map<unknown, bigint>([[null, 1n], [new GobInterface('string', GOB_STRING, 'a'), 2n]]);
    expect(await runGoVerify('map_any_int', encode(built, { keyType: GOB_INTERFACE, elemType: GOB_INT }))).toEqual(want);

    // Decoded interface keys come back unwrapped; wrap the string again.
    const decoded = decode<Map<unknown, bigint>>(gobBytes);
    const rewrapped = new Map([...decoded].map(([k, v]) => [typeof k === 'string' ? new GobInterface('string', GOB_STRING, k) : k, v]));
    expect(await runGoVerify('map_any_int', encode(rewrapped, { keyType: GOB_INTERFACE, elemType: GOB_INT }))).toEqual(want);
  });
});

// ---------------------------------------------------------------------------
// Interface names past Go's limit (S7)
//
// Regression: the encoder wrote interface type names of any length, and Go's
// decoder (and ours) refuses one over 1,024 bytes ("name too long").
// ---------------------------------------------------------------------------

describe('interface type names over 1,024 bytes', () => {
  const Box = new Schema('Box', { V: GOB_INTERFACE });
  const Point = new Schema('Point', { X: GOB_INT });
  const limit = "interface type name of 1025 bytes exceeds the 1024-byte limit Go's decoder accepts";

  test('a GobInterface name is checked as it is written, in UTF-8 bytes', () => {
    const at = 'p.' + 'x'.repeat(1022);
    const over = 'p.' + 'é'.repeat(511) + 'x'; // 2 + 1,022 + 1 bytes, 514 UTF-16 units
    const enc = new GobEncoder();
    enc.encode({ V: new GobInterface(at, GOB_INT, 1n) }, { schema: Box });
    expect(new GobDecoder(enc.bytes()).decode<GobObject>().get('V')).toBe(1n);
    expect(() => enc.encode({ V: new GobInterface(over, GOB_INT, 1n) }, { schema: Box })).toThrow(limit);
    expect(() => encode(new GobInterface(over, GOB_INT, 1n))).toThrow(limit);
  });

  test('register() checks the name early, and a GobObject goName is checked too', () => {
    const name = 'n'.repeat(1025);
    expect(() => new GobEncoder().register(name, Point)).toThrow(limit);
    const obj = new GobObject('Point', { X: 1n }, Point, name);
    expect(() => new GobEncoder().encode({ V: obj }, { schema: Box })).toThrow(limit);
  });
});
