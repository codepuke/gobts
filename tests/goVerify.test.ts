import { test, expect, describe } from 'bun:test';
import { GobEncoder, Schema } from '../src/encoder.ts';
import { Marshaler } from '../src/types.ts';
import { TimeCodec } from '../src/codecs/time.ts';
import { UuidCodec } from '../src/codecs/uuid.ts';
import {
  goVerifyAvailable, runGoVerify, loadTestdata,
  nestedEncoder, OuterSchema, leaf, inner, deep, bag,
} from './fixtures.ts';
import { GobEncoded, GobObject } from '../src/types.ts';
import { GobDecoder } from '../src/decoder.ts';
import { DEFAULT_CODECS } from '../src/codecs/index.ts';

const skip = !goVerifyAvailable();
const maybeTest = skip ? test.skip : test;

const GOB_INT = { kind: 'primitive' as const, typeId: 2 };
const GOB_UINT = { kind: 'primitive' as const, typeId: 3 };
const GOB_FLOAT = { kind: 'primitive' as const, typeId: 4 };
const GOB_BOOL = { kind: 'primitive' as const, typeId: 1 };
const GOB_STRING = { kind: 'primitive' as const, typeId: 6 };
const GOB_BYTES = { kind: 'primitive' as const, typeId: 5 };
const GOB_INTERFACE = { kind: 'primitive' as const, typeId: 8 };

function encodeWith(fn: (enc: GobEncoder) => void): Uint8Array {
  const enc = new GobEncoder();
  fn(enc);
  return enc.bytes();
}

describe('go_verify: scalar types', () => {
  maybeTest('scalar_int_positive: TS → Go', async () => {
    const bytes = encodeWith(enc => enc.encode(42n));
    const result = await runGoVerify('scalar_int_positive', bytes) as number;
    expect(result).toBe(42);
  });

  maybeTest('scalar_int_zero: TS → Go', async () => {
    const bytes = encodeWith(enc => enc.encode(0n));
    const result = await runGoVerify('scalar_int_zero', bytes) as number;
    expect(result).toBe(0);
  });

  maybeTest('scalar_int_negative: TS → Go', async () => {
    const bytes = encodeWith(enc => enc.encode(-42n));
    const result = await runGoVerify('scalar_int_negative', bytes) as number;
    expect(result).toBe(-42);
  });

  maybeTest('scalar_bool_true: TS → Go', async () => {
    const bytes = encodeWith(enc => enc.encode(true));
    const result = await runGoVerify('scalar_bool_true', bytes) as boolean;
    expect(result).toBe(true);
  });

  maybeTest('scalar_bool_false: TS → Go', async () => {
    const bytes = encodeWith(enc => enc.encode(false));
    const result = await runGoVerify('scalar_bool_false', bytes) as boolean;
    expect(result).toBe(false);
  });

  maybeTest('scalar_float_zero: TS → Go', async () => {
    const bytes = encodeWith(enc => enc.encode(0.0));
    const result = await runGoVerify('scalar_float_zero', bytes) as number;
    expect(result).toBe(0);
  });

  maybeTest('scalar_string_empty: TS → Go', async () => {
    const bytes = encodeWith(enc => enc.encode(''));
    const result = await runGoVerify('scalar_string_empty', bytes) as string;
    expect(result).toBe('');
  });

  maybeTest('scalar_string: TS → Go', async () => {
    const { gobBytes } = await import('./fixtures.ts').then(m => m.loadTestdata('scalar_string'));
    // First decode to get the value, then re-encode and verify.
    const { GobDecoder } = await import('../src/decoder.ts');
    const v = new GobDecoder(gobBytes).decode<string>();
    const bytes = encodeWith(enc => enc.encode(v));
    const result = await runGoVerify('scalar_string', bytes) as string;
    expect(result).toBe(v);
  });
});

describe('go_verify: struct types', () => {
  maybeTest('struct_simple: Point{X:22, Y:33} TS → Go', async () => {
    const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });
    const bytes = encodeWith(enc => enc.encode({ X: 22n, Y: 33n }, { schema: PointSchema }));
    const result = await runGoVerify('struct_simple', bytes) as { X: number; Y: number };
    expect(result.X).toBe(22);
    expect(result.Y).toBe(33);
  });

  maybeTest('struct_zero_fields: zero fields omitted TS → Go', async () => {
    const PartialSchema = new Schema('PartialStruct', {
      Name: GOB_STRING,
      Value: GOB_INT,
      Extra: GOB_FLOAT,
    });
    const bytes = encodeWith(enc => enc.encode({ Name: 'test', Value: 0n, Extra: 0 }, { schema: PartialSchema }));
    const result = await runGoVerify('struct_zero_fields', bytes) as { Name: string; Value: number; Extra: number };
    expect(result.Name).toBe('test');
    expect(result.Value).toBe(0);
  });

  maybeTest('struct_nested: nested struct TS → Go', async () => {
    const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });
    const NestedSchema = new Schema('NestedStruct', {
      Label: GOB_STRING,
      Origin: { kind: 'struct' as const, schema: PointSchema },
    });
    const bytes = encodeWith(enc =>
      enc.encode({ Label: 'origin', Origin: { X: 0n, Y: 0n } }, { schema: NestedSchema })
    );
    const result = await runGoVerify('struct_nested', bytes) as { Label: string; Origin: { X: number; Y: number } };
    expect(result.Label).toBe('origin');
    expect(result.Origin.X).toBe(0);
  });
});

describe('go_verify: collections', () => {
  maybeTest('slice_int: TS → Go', async () => {
    const bytes = encodeWith(enc => enc.encode([1n, 2n, 3n], { elemType: GOB_INT }));
    const result = await runGoVerify('slice_int', bytes) as number[];
    expect(result).toEqual([1, 2, 3]);
  });

  maybeTest('slice_empty: TS → Go', async () => {
    const bytes = encodeWith(enc => enc.encode([], { elemType: GOB_INT }));
    const result = await runGoVerify('slice_empty', bytes) as number[];
    expect(result).toEqual([]);
  });

  maybeTest('map_string_int: TS → Go', async () => {
    const m = new Map([['a', 1n], ['b', 2n]]);
    const bytes = encodeWith(enc => enc.encode(m, { keyType: GOB_STRING, elemType: GOB_INT }));
    const result = await runGoVerify('map_string_int', bytes) as Record<string, number>;
    expect(result['a']).toBe(1);
    expect(result['b']).toBe(2);
  });

  maybeTest('multi_message: two Point values TS → Go', async () => {
    const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });
    const enc = new GobEncoder();
    enc.encode({ X: 1n, Y: 2n }, { schema: PointSchema });
    enc.encode({ X: 3n, Y: 4n }, { schema: PointSchema });
    const bytes = enc.bytes();
    const result = await runGoVerify('multi_message', bytes) as Array<{ X: number; Y: number }>;
    expect(result[0]!.X).toBe(1);
    expect(result[0]!.Y).toBe(2);
    expect(result[1]!.X).toBe(3);
    expect(result[1]!.Y).toBe(4);
  });
});

describe('go_verify: codecs', () => {
  maybeTest('scalar_time: TS Date → Go time.Time', async () => {
    // 2009-11-10T23:00:00Z = unix 1257894000
    const d = new Date(1257894000 * 1000);
    const enc = new GobEncoder({ codecs: { Time: TimeCodec } });
    enc.encode(d, { marshalerType: 'Time', marshalerKind: 'gob' });
    const bytes = enc.bytes();
    const result = await runGoVerify('scalar_time', bytes) as { unix: number; utc: string };
    expect(result.unix).toBe(1257894000);
  });

  maybeTest('scalar_uuid: TS UUID string → Go uuid.UUID', async () => {
    const uuid = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const enc = new GobEncoder({ codecs: { UUID: UuidCodec } });
    enc.encode(uuid, { marshalerType: 'UUID', marshalerKind: 'binary' });
    const bytes = enc.bytes();
    const result = await runGoVerify('scalar_uuid', bytes) as string;
    expect(result).toBe(uuid);
  });

  // Regression: the top-level kind defaulted to 'gob' rather than coming from
  // the codec, so a uuid.UUID written without marshalerKind was a GobEncoder
  // value, and Go rejected it.
  maybeTest('scalar_uuid: the kind comes from UuidCodec when the options leave it out', async () => {
    const uuid = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    for (const codecs of [{ UUID: UuidCodec }, DEFAULT_CODECS]) {
      const enc = new GobEncoder({ codecs });
      enc.encode(uuid, { marshalerType: 'UUID' });
      expect(await runGoVerify('scalar_uuid', enc.bytes())).toBe(uuid);
    }
  });

  maybeTest('scalar_time: the kind comes from TimeCodec when the options leave it out', async () => {
    const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
    enc.encode(new Date(1257894000 * 1000), { marshalerType: 'Time' });
    const result = await runGoVerify('scalar_time', enc.bytes()) as { unix: number };
    expect(result.unix).toBe(1257894000);
  });
});

// Decode a Go stream, re-encode what was decoded, and Go reads the same
// values back. Marshaler fields used to have no way back: decoded structs had
// no schema, GobEncoded values could not be encoded, and the codecs were
// lossy in ways that went unnoticed.
describe('go_verify: re-encoding decoded values', () => {
  const events = loadTestdata('struct_event');
  const goValues = (events.expected as { values: unknown[] }).values;

  maybeTest('Event{time.Time, uuid.UUID} without codecs: exactly the same values', async () => {
    const enc = new GobEncoder();
    for (const e of new GobDecoder(events.gobBytes)) enc.encode(e);
    const result = await runGoVerify('event_stream', enc.bytes());
    expect(result).toEqual(goValues);
  });

  maybeTest('Event{time.Time, uuid.UUID} with codecs: the same instants, in UTC, to the millisecond', async () => {
    const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
    for (const e of new GobDecoder(events.gobBytes, { codecs: DEFAULT_CODECS })) enc.encode(e);
    const result = await runGoVerify('event_stream', enc.bytes());
    expect(result).toEqual([
      goValues[0],
      { At: '2009-11-10T17:30:00.123Z', ID: '00112233-4455-6677-8899-aabbccddeeff' },
    ]);
  });

  maybeTest('a time.Time no Date can hold, kept as GobEncoded', async () => {
    const { gobBytes, expected } = loadTestdata('time_edges');
    const want = (expected as { values: Array<{ unix: number }> }).values;
    const dec = new GobDecoder(gobBytes, { codecs: DEFAULT_CODECS });
    dec.decode();
    for (const w of want.slice(1)) {
      const v = dec.decode();
      expect(v).toBeInstanceOf(GobEncoded);
      const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
      enc.encode(v);
      const result = await runGoVerify('scalar_time', enc.bytes()) as { unix: number };
      expect(result.unix).toBe(w.unix);
    }
  });

  // P5: a struct from an interface slot keeps the name Go registered, and the
  // encoder writes it with no registration.
  maybeTest('[]any{main.Point{3, 4}}: decoded, re-encoded unregistered, and Go reads a main.Point', async () => {
    const enc = new GobEncoder();
    for (const v of new GobDecoder(loadTestdata('iface_any_point').gobBytes)) enc.encode(v, { elemType: GOB_INTERFACE });
    expect(await runGoVerify('iface_types', enc.bytes())).toEqual([[{ type: 'main.Point', value: { X: 3, Y: 4 } }]]);
  });

  maybeTest('gob.Register(&Point{}): the name "*main.Point" is kept verbatim', async () => {
    const enc = new GobEncoder();
    for (const v of new GobDecoder(loadTestdata('iface_any_ptr_point').gobBytes)) enc.encode(v, { elemType: GOB_INTERFACE });
    expect(await runGoVerify('iface_types_ptr', enc.bytes())).toEqual([[{ type: '*main.Point', value: { X: 3, Y: 4 } }]]);
  });

  maybeTest('Container{Value: main.Point}: a decoded struct with an interface field re-encodes with no setup', async () => {
    const { gobBytes } = loadTestdata('interface_value');
    const enc = new GobEncoder();
    enc.encode(new GobDecoder(gobBytes).decode());
    expect(await runGoVerify('interface_value', enc.bytes())).toEqual(await runGoVerify('interface_value', gobBytes));
  });

  maybeTest('map[Key]string, whose struct key type has no name', async () => {
    const m = new GobDecoder(loadTestdata('map_struct_key').gobBytes).decode<Map<GobObject, string>>();
    const keySchema = [...m.keys()][0]!.schema!;
    const enc = new GobEncoder();
    enc.encode(m, { keyType: keySchema, elemType: GOB_STRING });
    const result = await runGoVerify('map_struct_key', enc.bytes());
    expect(result).toEqual([{ key: { A: 1, B: 2 }, value: 'x' }]);
  });
});

// Regression: the encoder used to end an interface's inline type definitions
// with a stray 0x00 and send the concrete value as a separate message after
// the enclosing one, and it re-sent the definition on every occurrence. Go
// rejected every interface value it wrote ("EOF", "unknown type id or
// corrupted data"). Each stream below decodes with encoding/gob to the same
// JSON as the Go-generated sidecar or the input values.
describe('go_verify: interface values', () => {

  maybeTest('container_stream: same concrete type twice TS → Go', async () => {
    const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });
    const ContainerSchema = new Schema('Container', { Name: GOB_STRING, Value: GOB_INTERFACE });
    const enc = new GobEncoder();
    enc.register('main.Point', PointSchema);
    enc.encode({ Name: 'a', Value: new GobObject('Point', { X: 1n, Y: 2n }) }, { schema: ContainerSchema });
    enc.encode({ Name: 'b', Value: new GobObject('Point', { X: 3n, Y: 4n }) }, { schema: ContainerSchema });
    const result = await runGoVerify('container_stream', enc.bytes());
    expect(result).toEqual([
      { Name: 'a', Value: { X: 1, Y: 2 } },
      { Name: 'b', Value: { X: 3, Y: 4 } },
    ]);
  });

  maybeTest('iface_nested: interface inside an interface TS → Go', async () => {
    const enc = nestedEncoder();
    enc.encode({ I: inner(leaf(1n)), Tail: 'a' }, { schema: OuterSchema });
    enc.encode({ I: inner(leaf(2n)), Tail: 'b' }, { schema: OuterSchema });
    enc.encode({ I: null, Tail: 'c' }, { schema: OuterSchema });
    const result = await runGoVerify('iface_stream', enc.bytes());
    expect(result).toEqual((loadTestdata('iface_nested').expected as { values: unknown[] }).values);
  });

  maybeTest('iface_nested_3level: three levels, new type one level down TS → Go', async () => {
    const enc = nestedEncoder();
    enc.encode({ I: inner(inner(leaf(3n))), Tail: 'x' }, { schema: OuterSchema });
    enc.encode({ I: inner(inner(leaf(4n))), Tail: 'y' }, { schema: OuterSchema });
    enc.encode({ I: inner(deep(leaf(5n))), Tail: 'z' }, { schema: OuterSchema });
    const result = await runGoVerify('iface_stream', enc.bytes());
    expect(result).toEqual((loadTestdata('iface_nested_3level').expected as { values: unknown[] }).values);
  });

  maybeTest('interfaces in a slice and a map inside an interface TS → Go', async () => {
    const enc = nestedEncoder();
    enc.encode(
      { I: bag([leaf(1n), inner(leaf(2n)), null], new Map([['k', deep(leaf(3n))]])), Tail: 'c' },
      { schema: OuterSchema },
    );
    enc.encode(
      { I: bag([deep(inner(leaf(4n)))], new Map([['q', leaf(5n)]])), Tail: 'd' },
      { schema: OuterSchema },
    );
    const result = await runGoVerify('iface_stream', enc.bytes());
    expect(result).toEqual([
      { I: { Items: [{ X: 1 }, { J: { X: 2 } }, null], ByName: { k: { M: { X: 3 } } } }, Tail: 'c' },
      { I: { Items: [{ M: { J: { X: 4 } } }], ByName: { q: { X: 5 } } }, Tail: 'd' },
    ]);
  });

  maybeTest('top-level slice of interfaces TS → Go', async () => {
    const enc = nestedEncoder();
    const leaves = Array.from({ length: 40 }, (_, i) => leaf(BigInt(i)));
    enc.encode(leaves, { elemType: GOB_INTERFACE });
    enc.encode([inner(leaf(41n)), null], { elemType: GOB_INTERFACE });
    const result = await runGoVerify('iface_slice_stream', enc.bytes());
    expect(result).toEqual((loadTestdata('iface_top_level_slice').expected as { values: unknown[] }).values);
  });
});
