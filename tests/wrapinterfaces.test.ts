import { test, expect, describe } from 'bun:test';
import { GobDecoder, type DecodeOptions } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { GobDecodeError, GobEncodeError } from '../src/errors.ts';
import { GobWriter } from '../src/codec.ts';
import { DEFAULT_CODECS } from '../src/codecs/index.ts';
import { encode } from '../src/index.ts';
import {
  GobEncoded, GobInterface, GobObject, Schema,
  GOB_FLOAT, GOB_INT, GOB_INTERFACE, GOB_STRING,
  type ArrayField, type MapField, type SliceField,
} from '../src/types.ts';
import { goVerifyAvailable, loadTestdata, runGoVerify, TESTDATA_NAMES } from './fixtures.ts';

const maybeTest = goVerifyAvailable() ? test : test.skip;

// A decoded interface value kept its Go name only when it was a struct
// (GobObject.goName). Any other value came back bare: 42n, a Map, a number
// for a main.Celsius, so re-encoding it into an interface took a GobInterface
// built by hand, and Go's int and int64 keys of one map[any]int collapsed
// into one. A top-level interface holding a struct could not round-trip at
// all: it re-encoded as a plain struct message, which Go cannot decode into
// an any. DecodeOptions.wrapInterfaces returns every non-nil interface value
// as a GobInterface(name as sent, descriptor, value).

const wrap: DecodeOptions = { wrapInterfaces: true };

/** Every value of a fixture's stream. */
function decodeAll(name: string, options?: DecodeOptions): unknown[] {
  return [...new GobDecoder(loadTestdata(name).gobBytes, options)];
}

/** The sidecar values of a fixture. */
function sidecar<T = unknown>(name: string): T[] {
  return (loadTestdata(name).expected as { values: T[] }).values;
}

/** Encode values with one encoder. */
function encodeAll(values: readonly unknown[]): Uint8Array {
  const enc = new GobEncoder();
  for (const v of values) enc.encode(v);
  return enc.bytes();
}

/** The V of a decoded Box. */
const boxValue = (box: unknown): unknown => (box as GobObject).get('V');

describe('wrapInterfaces off: interface values decode bare, as before', () => {
  test('a field holds the plain value; a struct keeps only its goName', () => {
    const vs = decodeAll('iface_wrap_fields').map(boxValue);
    expect(vs[0]).toBe(42n);
    expect(vs[3]).toBe(21.5);
    expect(vs[4]).toBeInstanceOf(GobEncoded);
    expect((vs[5] as GobObject).goName).toBe('main.Point');
    expect(vs[12]).toBeNull();
    expect(vs.some(v => v instanceof GobInterface)).toBe(false);
  });

  test('Go\'s int(1) and int64(1) map keys, equal unwrapped, are a GobDecodeError', () => {
    expect(() => new GobDecoder(loadTestdata('map_any_typed').gobBytes).decode())
      .toThrow('1 of its keys are distinct in Go but equal here');
  });
});

describe('wrapInterfaces on: every non-nil interface value is a GobInterface', () => {
  const vs = decodeAll('iface_wrap_fields', wrap).map(boxValue);
  const at = (i: number): GobInterface => {
    const v = vs[i];
    expect(v).toBeInstanceOf(GobInterface);
    return v as GobInterface;
  };

  test('a basic type, a slice, a map and a named basic type', () => {
    expect(at(0)).toEqual(new GobInterface('int', GOB_INT, 42n));
    expect(at(1).goName).toBe('[]int');
    expect(at(1).type.kind).toBe('slice');
    expect((at(1).type as SliceField).elem).toBe(GOB_INT);
    expect(at(1).value).toEqual([1n, 2n]);
    expect(at(2).goName).toBe('map[string]int');
    expect((at(2).type as MapField).key).toBe(GOB_STRING);
    expect((at(2).type as MapField).elem).toBe(GOB_INT);
    expect(at(2).value).toEqual(new Map([['a', 1n]]));
    // A named basic type travels as its base type, under its own name.
    expect(at(3)).toEqual(new GobInterface('main.Celsius', GOB_FLOAT, 21.5));
  });

  test('a marshaler is a Marshaler descriptor holding the GobEncoded', () => {
    expect(at(4).goName).toBe('time.Time');
    expect(at(4).type).toEqual({ kind: 'marshaler', typeName: 'Time', marshalerKind: 'gob' });
    expect(at(4).value).toBeInstanceOf(GobEncoded);
  });

  test('a struct is wrapped too: its type is the schema the GobObject carries, which keeps goName', () => {
    const point = at(5);
    expect(point.goName).toBe('main.Point');
    expect(point.type).toBeInstanceOf(Schema);
    const obj = point.value as GobObject;
    expect(obj.goName).toBe('main.Point');
    expect(point.type).toBe(obj.schema!);
  });

  test('nested interfaces, and interfaces in a slice and in a map', () => {
    const outer = at(6);
    expect(outer.goName).toBe('main.Box');
    const inner = (outer.value as GobObject).get('V') as GobInterface;
    expect(inner.goName).toBe('main.Box');
    // One descriptor per type ID, shared by every value of the type.
    expect(inner.type).toBe(outer.type);
    expect((inner.value as GobObject).get('V')).toEqual(new GobInterface('string', GOB_STRING, 'deep'));

    expect(at(7).goName).toBe('[]interface {}');
    expect((at(7).type as SliceField).elem).toBe(GOB_INTERFACE);
    // int64 stays apart from int.
    expect(at(7).value).toEqual([new GobInterface('int64', GOB_INT, 7n), new GobInterface('string', GOB_STRING, 's'), null]);
    expect(at(8).value).toEqual(new Map([['k', new GobInterface('float64', GOB_FLOAT, 2.5)]]));
  });

  test('types that contain themselves get descriptors that lead back to themselves', () => {
    const s = at(9).type as SliceField;
    expect(at(9).goName).toBe('main.S');
    expect(s.elem).toBe(s);
    expect(at(9).value).toEqual([[], [[]]]);
    const m = at(10).type as MapField;
    expect(m.elem).toBe(m);
    const a = at(11).type as ArrayField;
    expect(a.length).toBe(2);
    expect((a.elem as SliceField).elem).toBe(a);
  });

  test('the option must be a boolean', () => {
    expect(() => new GobDecoder(new Uint8Array(0), { wrapInterfaces: 1 as unknown as boolean })).toThrow(RangeError);
    expect(new GobDecoder(new Uint8Array(0), { wrapInterfaces: false }).hasMore()).toBe(false);
  });

  test('a nil interface is still null', () => {
    expect(vs[12]).toBeNull();
  });

  test('map keys Go keeps apart stay apart', () => {
    const m = new GobDecoder(loadTestdata('map_any_typed').gobBytes, wrap).decode<Map<GobInterface, bigint>>();
    expect(m.size).toBe(5);
    expect([...m].map(([k, v]) => [k.goName, k.value, v])).toEqual([
      ['int', 1n, 1n], ['int64', 1n, 2n], ['bool', true, 3n], ['float64', 1, 4n], ['string', 'a', 5n],
    ]);
  });

  test('a top-level interface value is a GobInterface', () => {
    const [point, n, celsius, box, s] = decodeAll('iface_wrap_top_level', wrap) as GobInterface[];
    expect(point!.goName).toBe('main.Point');
    expect((point!.value as GobObject).get('X')).toBe(3n);
    expect(n).toEqual(new GobInterface('int', GOB_INT, 42n));
    expect(celsius).toEqual(new GobInterface('main.Celsius', GOB_FLOAT, 21.5));
    expect((box!.value as GobObject).get('V')).toEqual(new GobInterface('int64', GOB_INT, -1n));
    expect(s!.goName).toBe('main.S');
  });

  test('a pointer registration keeps its name', () => {
    const [elems] = decodeAll('iface_any_ptr_point', wrap) as GobInterface[][];
    expect(elems![0]!.goName).toBe('*main.Point');
    expect((elems![0]!.value as GobObject).goName).toBe('*main.Point');
  });

  test('an interface whose concrete type is the interface type is a GobDecodeError', () => {
    const w = new GobWriter();
    w.writeInt(8n);           // a top-level interface value
    w.writeUInt(0n);          // singleton delta
    w.writeString('main.X');  // its name
    w.writeInt(8n);           // concrete type: interface
    w.writeUInt(2n);          // byte count
    w.writeString('');        // a nil interface inside
    const msg = w.bytes();
    const stream = new GobWriter();
    stream.writeUInt(BigInt(msg.length));
    stream.writeRaw(msg);
    expect(() => new GobDecoder(stream.bytes(), wrap).decode()).toThrow(GobDecodeError);
  });

  // Every fixture but the large budget streams, the one whose strings are
  // not UTF-8 and the one with NaN keys, which do not decode with the
  // default options.
  const fixtures = TESTDATA_NAMES.filter(
    n => !n.startsWith('zero_value_budget_') && n !== 'map_invalid_utf8' && n !== 'map_nan_keys',
  );

  test('unwrapped, every fixture decodes as it does without the option', () => {
    // Except the map whose keys collapse without it.
    for (const name of fixtures.filter(n => n !== 'map_any_typed')) {
      expect([name, plain(decodeAll(name, wrap), true)]).toEqual([name, plain(decodeAll(name), false)]);
    }
  });

  test('wrapped values re-encode and decode the same, for every fixture of structs and interfaces', () => {
    for (const name of fixtures) {
      const values = decodeAll(name, wrap);
      if (!values.every(v => v instanceof GobObject || v instanceof GobInterface)) continue;
      const again = [...new GobDecoder(encodeAll(values), wrap)];
      expect([name, plain(again, false)]).toEqual([name, plain(values, false)]);
    }
  });
});

describe('go_verify: wrapped interface values re-encode, and Go reads the same values and types', () => {
  maybeTest('each kind of value in an interface field', async () => {
    const bytes = encodeAll(decodeAll('iface_wrap_fields', wrap));
    expect(await runGoVerify('box_typed', bytes)).toEqual(sidecar('iface_wrap_fields'));
  });

  maybeTest('top-level interface values, a struct among them', async () => {
    const bytes = encodeAll(decodeAll('iface_wrap_top_level', wrap));
    expect(await runGoVerify('any_typed', bytes)).toEqual(sidecar('iface_wrap_top_level'));
  });

  maybeTest('without the option, a top-level interface holding a struct does not round-trip', async () => {
    // The GobObject re-encodes as a plain struct message, not an interface value.
    const [point] = decodeAll('iface_wrap_top_level');
    await expect(runGoVerify('any_typed', encodeAll([point]))).rejects.toThrow(/interface/);
  });

  maybeTest('a map[any]int keeps its five keys, and their types', async () => {
    const m = new GobDecoder(loadTestdata('map_any_typed').gobBytes, wrap).decode();
    const want = [...(loadTestdata('map_any_typed').expected as { entries: Array<{ type: string }> }).entries]
      .sort((a, b) => (a.type < b.type ? -1 : 1));
    // The key type is inferred: a GobInterface is an interface value.
    expect(await runGoVerify('map_any_typed', encode(m))).toEqual(want);
    expect(await runGoVerify('map_any_typed', encode(m, { keyType: GOB_INTERFACE, elemType: GOB_INT }))).toEqual(want);
  });

  maybeTest('a pointer registration, *main.Point', async () => {
    const values = decodeAll('iface_any_ptr_point', wrap);
    expect(await runGoVerify('iface_types_ptr', encodeAll(values))).toEqual([
      [{ type: '*main.Point', value: { X: 3, Y: 4 } }],
    ]);
  });

  maybeTest('a factory\'s output re-encodes by field name, and only with the schema\'s fields', async () => {
    class Pt { constructor(readonly X: unknown, readonly Y: unknown) {} }
    const registry = new Map([['main.Point', (f: Record<string, unknown>) => new Pt(f['X'], f['Y'])]]);
    const values = decodeAll('iface_wrap_fields', { ...wrap, registry });
    const point = boxValue(values[5]) as GobInterface;
    expect(point.value).toBeInstanceOf(Pt);
    expect(await runGoVerify('box_typed', encodeAll(values))).toEqual(sidecar('iface_wrap_fields'));

    // A key the schema does not have is an error, not dropped.
    const extra = new Map([['main.Point', (f: Record<string, unknown>) => ({ ...f, extra: true })]]);
    expect(() => encodeAll(decodeAll('iface_wrap_fields', { ...wrap, registry: extra })))
      .toThrow('Box.V: struct type Point has no field "extra" (its fields: X, Y)');
  });

  maybeTest('a value a codec decoded re-encodes through the same codec only', async () => {
    const values = decodeAll('iface_wrap_fields', { ...wrap, codecs: DEFAULT_CODECS });
    expect((boxValue(values[4]) as GobInterface).value).toBeInstanceOf(Date);
    expect(() => encodeAll(values)).toThrow(GobEncodeError);
    const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
    for (const v of values) enc.encode(v);
    expect(await runGoVerify('box_typed', enc.bytes())).toEqual(sidecar('iface_wrap_fields'));
  });
});

/**
 * A decoded value as plain data for comparison: a GobObject as its type,
 * goName and fields, a Map as its entries, and, when `unwrap` is set, a
 * GobInterface as its value.
 */
function plain(v: unknown, unwrap: boolean): unknown {
  if (v instanceof GobInterface) return unwrap ? plain(v.value, unwrap) : { goName: v.goName, value: plain(v.value, unwrap) };
  if (v instanceof GobObject) {
    return { type: v.type, goName: v.goName, fields: v.entries().map(([k, x]) => [k, plain(x, unwrap)]) };
  }
  if (v instanceof Map) return { map: [...v].map(([k, x]) => [plain(k, unwrap), plain(x, unwrap)]) };
  if (Array.isArray(v)) return v.map(x => plain(x, unwrap));
  return v;
}
