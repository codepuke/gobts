import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncodeError } from '../src/errors.ts';
import { GobEncoder } from '../src/encoder.ts';
import { decode, encode } from '../src/index.ts';
import {
  GobObject, Schema, SliceOf, GOB_INT, GOB_STRING,
  type FieldMap, type SchemaRef,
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

// type S []S contains itself through a slice alone. Reading the schema of a
// struct holding one used to throw GobDecodeError from a property getter; it
// is undefined now, and encoding the object is a GobEncodeError.
describe('a type that contains itself through a slice alone', () => {
  const { gobBytes } = loadTestdata('struct_slice_cycle');

  test('decodes, and its schema is undefined', () => {
    const w = new GobDecoder(gobBytes).decode<GobObject>();
    expect(w.type).toBe('W');
    expect(w.get('X')).toEqual([[], [[]]]);
    expect(w.schema).toBeUndefined();
    // Read again: still undefined, no throw.
    expect(w.schema).toBeUndefined();
  });

  test('encoding it is a GobEncodeError that says why', () => {
    const w = new GobDecoder(gobBytes).decode<GobObject>();
    let err: unknown;
    try {
      new GobEncoder().encode(w);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GobEncodeError);
    expect((err as Error).message).toContain('type S []S');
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
