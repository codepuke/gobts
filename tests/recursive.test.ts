import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { decode, encode } from '../src/index.ts';
import {
  ArrayOf, GobObject, MapOf, Schema, SliceOf, GOB_INT, GOB_STRING,
  type ArrayField, type FieldMap, type MapField, type SchemaRef, type SliceField,
} from '../src/types.ts';
import type { InferSchema } from '../src/infer.ts';
import { goVerifyAvailable, loadTestdata, messageTypeIds, runGoVerify } from './fixtures.ts';

const maybeTest = goVerifyAvailable() ? test : test.skip;

// A Schema could not refer to itself, so a self-referential struct could not
// be encoded at all (docs/05-limitations.md said so). Schema.ref() is a field
// type that looks its schema up when the encoder first needs it, and the
// encoder assigns a type its ID before describing its fields.

// type Node struct { V int; Next *Node }
interface NodeFields extends FieldMap {
  V: typeof GOB_INT;
  Next: SchemaRef<Schema<NodeFields>>;
}
const NodeSchema: Schema<NodeFields> = new Schema('Node', {
  V: GOB_INT,
  Next: Schema.ref(() => NodeSchema),
});
type Node = InferSchema<typeof NodeSchema>;

// type A struct { Name string; B *B }; type B struct { N int; A *A }
interface AFields extends FieldMap { Name: typeof GOB_STRING; B: SchemaRef<Schema<BFields>> }
interface BFields extends FieldMap { N: typeof GOB_INT; A: SchemaRef<Schema<AFields>> }
const ASchema: Schema<AFields> = new Schema('A', { Name: GOB_STRING, B: Schema.ref(() => BSchema) });
const BSchema: Schema<BFields> = new Schema('B', { N: GOB_INT, A: Schema.ref(() => ASchema) });

// type Tree struct { Label string; Kids []Tree }
interface TreeFields extends FieldMap { Label: typeof GOB_STRING; Kids: ReturnType<typeof SliceOf> }
const TreeSchema: Schema<TreeFields> = new Schema('Tree', {
  Label: GOB_STRING,
  Kids: SliceOf(Schema.ref(() => TreeSchema)),
});

const list: Node = { V: 1n, Next: { V: 2n, Next: { V: 3n, Next: null } } };
const mutual = { Name: 'a', B: { N: 1n, A: { Name: 'inner', B: null } } };
const tree = { Label: 'root', Kids: [{ Label: 'x', Kids: [] }, { Label: 'y', Kids: [{ Label: 'z', Kids: [] }] }] };

/** A decoded value as plain data: GobObjects become their fields. */
function plain(v: unknown): unknown {
  if (v instanceof GobObject) return Object.fromEntries(v.entries().map(([k, x]) => [k, plain(x)]));
  if (Array.isArray(v)) return v.map(plain);
  if (v instanceof Map) return new Map([...v].map(([k, x]) => [k, plain(x)]));
  return v;
}

describe('recursive schemas', () => {
  test('InferSchema types a ref field as the struct or null', () => {
    const n: Node = { V: 1n, Next: null };
    const m: Node = { V: 1n, Next: n };
    expect(m.Next?.V).toBe(1n);
  });

  test('a linked list round-trips', () => {
    const back = decode(encode(list, { schema: NodeSchema }));
    expect(plain(back)).toEqual(list);
  });

  test('two mutually recursive types round-trip', () => {
    expect(plain(decode(encode(mutual, { schema: ASchema })))).toEqual(mutual);
  });

  test('a struct holding a slice of itself round-trips', () => {
    expect(plain(decode(encode(tree, { schema: TreeSchema })))).toEqual(tree);
  });

  test('each recursive type is defined once, and its fields refer back to it', () => {
    const enc = new GobEncoder();
    enc.encode(mutual, { schema: ASchema });
    enc.encode(mutual, { schema: ASchema });
    const bytes = enc.bytes();
    // A (65) is defined first, then B (66), then the two values.
    expect(messageTypeIds(bytes)).toEqual([-65, -66, 65, 65]);
    const dec = new GobDecoder(bytes);
    const first = dec.decode<GobObject>();
    dec.decode();
    const a = first.schema!;
    const b = a.fields[1]![1].kind === 'struct' ? (a.fields[1]![1] as { schema: Schema }).schema : undefined;
    expect(b!.name).toBe('B');
    // B's field A refers back to the schema of A.
    expect((b!.fields[1]![1] as { schema: Schema }).schema).toBe(a);
  });

  test('a ref is resolved once, when first needed', () => {
    let calls = 0;
    const S: Schema = new Schema('S', { Next: Schema.ref(() => { calls++; return S; }) });
    expect(calls).toBe(0);
    encode({ Next: null }, { schema: S });
    expect(calls).toBe(1);
  });
});

describe('recursive types from Go', () => {
  const { gobBytes, expected } = loadTestdata('struct_recursive');
  const goValues = (expected as { values: unknown[] }).values;
  // Go's JSON has null for a nil slice; the decoder gives [].
  const fromGo = JSON.parse(JSON.stringify(goValues).replaceAll('"Kids":null', '"Kids":[]')) as unknown[];

  test('decode, with a schema whose recursive field reads back the same schema', () => {
    const values = [...new GobDecoder(gobBytes)];
    expect(values.map(v => JSON.parse(JSON.stringify(plain(v), (_, x) => typeof x === 'bigint' ? Number(x) : x)))).toEqual(fromGo);
    const node = values[0] as GobObject;
    const next = node.schema!.fields[1]![1] as SchemaRef;
    expect(next.ref).toBe(true);
    expect(next.schema).toBe(node.schema!);
  });

  maybeTest('decoded recursive values re-encode, and Go reads them back', async () => {
    const [n, a, t] = [...new GobDecoder(gobBytes)];
    for (const [name, v, want] of [['linked_list', n, goValues[0]], ['mutual', a, goValues[1]], ['tree', t, goValues[2]]] as const) {
      const enc = new GobEncoder();
      enc.encode(v);
      expect(await runGoVerify(name, enc.bytes())).toEqual(want);
    }
  });
});

// type S []S contains itself through a slice alone. No descriptor could say
// so: a decoded struct holding one had an undefined schema, and encoding it
// was a GobEncodeError. SliceOf, MapOf and ArrayOf now take a function for
// the element type, the decoder builds a descriptor whose element is the
// descriptor itself, and the encoder gives the type its ID before its element.

// type S []S; type SM map[string]SM; type SA [2][]SA
const S: SliceField = SliceOf(() => S);
const SM: MapField = MapOf(GOB_STRING, () => SM);
const SA: ArrayField = ArrayOf(() => SliceOf(SA), 2);
// type Cycles struct { S S; M SM; A SA }
const CyclesSchema = new Schema('Cycles', { S, M: SM, A: SA });

const cycleS = [[], [[]]];
const cycleM = new Map([['a', new Map([['b', new Map()]])]]);
const cycleA = [[], [[[], []]]];

describe('types that contain themselves through collections alone', () => {
  test('the element type function is called once, when first needed', () => {
    let calls = 0;
    const T: SliceField = SliceOf(() => { calls++; return T; });
    expect(calls).toBe(0);
    expect(T.elem).toBe(T);
    expect(T.elem).toBe(T);
    expect(calls).toBe(1);
  });

  test('a function that returns nothing is a TypeError when the element is read', () => {
    const T = SliceOf(() => undefined as unknown as SliceField);
    expect(() => T.elem).toThrow(TypeError);
  });

  test('a hand-built value round-trips, each type defined once', () => {
    const enc = new GobEncoder();
    enc.encode({ S: cycleS, M: cycleM, A: cycleA }, { schema: CyclesSchema });
    enc.encode({ S: cycleS, M: cycleM, A: cycleA }, { schema: CyclesSchema });
    const bytes = enc.bytes();
    // Cycles, S, SM, SA and []SA, then two values.
    expect(messageTypeIds(bytes)).toEqual([-65, -66, -67, -68, -69, 65, 65]);
    for (const v of new GobDecoder(bytes)) {
      expect(plain(v)).toEqual({ S: cycleS, M: cycleM, A: cycleA });
    }
  });

  test('a decoded struct holding one has a schema whose element leads back to the type', () => {
    const w = new GobDecoder(loadTestdata('struct_slice_cycle').gobBytes).decode<GobObject>();
    expect(w.type).toBe('W');
    expect(w.get('X')).toEqual([[], [[]]]);
    const x = w.schema!.fields[0]![1] as SliceField;
    expect(x.kind).toBe('slice');
    expect(x.elem).toBe(x);

    const c = new GobDecoder(loadTestdata('cycle_fields').gobBytes).decode<GobObject>();
    const [s, m, a] = c.schema!.fields.map(([, ft]) => ft) as [SliceField, MapField, ArrayField];
    expect(s.kind).toBe('slice');
    expect(s.elem).toBe(s);
    expect(m.kind).toBe('map');
    expect(m.key).toBe(GOB_STRING);
    expect(m.elem).toBe(m);
    expect(a.kind).toBe('array');
    expect(a.length).toBe(2);
    const aElem = a.elem as SliceField;
    expect(aElem.kind).toBe('slice');
    expect(aElem.elem).toBe(a!);
  });

  test('a decoded value re-encodes and decodes the same', () => {
    const { gobBytes } = loadTestdata('cycle_fields');
    const c = new GobDecoder(gobBytes).decode<GobObject>();
    expect(plain(decode(encode(c)))).toEqual({ S: cycleS, M: cycleM, A: cycleA });
  });
});

describe('go_verify: types that contain themselves through collections alone', () => {
  const want = (name: string): unknown[] => (loadTestdata(name).expected as { values: unknown[] }).values;

  maybeTest('decoded from Go in a struct field, re-encoded, read back by Go', async () => {
    const w = new GobDecoder(loadTestdata('struct_slice_cycle').gobBytes).decode<GobObject>();
    expect(await runGoVerify('slice_cycle', encode(w))).toEqual(want('struct_slice_cycle')[0]);
    const c = new GobDecoder(loadTestdata('cycle_fields').gobBytes).decode<GobObject>();
    expect(await runGoVerify('cycle_fields', encode(c))).toEqual(want('cycle_fields')[0]);
  });

  maybeTest('hand-built with the function form, read by Go', async () => {
    const bytes = encode({ S: cycleS, M: cycleM, A: cycleA }, { schema: CyclesSchema });
    expect(await runGoVerify('cycle_fields', bytes)).toEqual(want('cycle_fields')[0]);
  });

  maybeTest('at the top level, with elemType, keyType and arrayLength', async () => {
    const [s, m, a] = [...new GobDecoder(loadTestdata('cycle_top_level').gobBytes)];
    expect(s).toEqual(cycleS);
    expect(m).toEqual(cycleM);
    expect(a).toEqual(cycleA);
    const enc = new GobEncoder();
    enc.encode(s, { elemType: S });
    enc.encode(m, { keyType: GOB_STRING, elemType: SM });
    enc.encode(a, { elemType: SA.elem, arrayLength: 2 });
    expect(await runGoVerify('cycle_top_level', enc.bytes())).toEqual(want('cycle_top_level'));
  });
});

describe('go_verify: recursive schemas', () => {
  maybeTest('linked list TS → Go', async () => {
    expect(await runGoVerify('linked_list', encode(list, { schema: NodeSchema }))).toEqual({
      V: 1, Next: { V: 2, Next: { V: 3, Next: null } },
    });
  });

  maybeTest('mutually recursive types TS → Go', async () => {
    expect(await runGoVerify('mutual', encode(mutual, { schema: ASchema }))).toEqual({
      Name: 'a', B: { N: 1, A: { Name: 'inner', B: null } },
    });
  });

  maybeTest('a struct holding a slice of itself TS → Go', async () => {
    expect(await runGoVerify('tree', encode(tree, { schema: TreeSchema }))).toEqual({
      Label: 'root',
      Kids: [{ Label: 'x', Kids: null }, { Label: 'y', Kids: [{ Label: 'z', Kids: null }] }],
    });
  });
});
