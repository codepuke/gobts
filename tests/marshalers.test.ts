import { test, expect, describe } from 'bun:test';
import { GobDecoder, type Codec } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { DEFAULT_CODECS } from '../src/codecs/index.ts';
import {
  GobEncoded, GobObject, KEEP_ENCODED, Schema, Marshaler,
  GOB_BOOL, GOB_INT, GOB_FLOAT, GOB_STRING, GOB_INTERFACE, SliceOf, MapOf, ArrayOf,
} from '../src/types.ts';
import { GobDecodeError, GobEncodeError, UnexpectedEndOfStreamError } from '../src/errors.ts';
import { loadTestdata } from './fixtures.ts';

function decodeAll(bytes: Uint8Array, codecs?: Record<string, Codec<unknown>>): unknown[] {
  return [...new GobDecoder(bytes, codecs ? { codecs } : undefined)];
}

function caught(fn: () => unknown): Error {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected an error');
}

// ---------------------------------------------------------------------------
// GobEncoded carries its marshaler kind, and the encoder writes it verbatim
// ---------------------------------------------------------------------------

describe('GobEncoded kind', () => {
  test('the decoder records the wire kind: gob, binary, text', () => {
    for (const kind of ['gob', 'binary', 'text'] as const) {
      const enc = new GobEncoder();
      enc.encode(new GobEncoded('Thing', new Uint8Array([1, 2, 3]), kind));
      const back = new GobDecoder(enc.bytes()).decode<GobEncoded>();
      expect(back).toBeInstanceOf(GobEncoded);
      expect(back.kind).toBe(kind);
      expect(back.typeName).toBe('Thing');
      expect([...back.data]).toEqual([1, 2, 3]);
    }
  });

  test('a GobEncoded field bypasses the codec registered for its type', () => {
    const S = new Schema('Event', { At: Marshaler('Time', 'gob') });
    const raw = loadTestdata('scalar_time');
    const bytes = new GobDecoder(raw.gobBytes).decode<GobEncoded>().data;
    let calls = 0;
    const spy: Codec<Date> = { kind: 'gob', encode: () => { calls++; return new Uint8Array(0); }, decode: () => new Date(0) };
    const enc = new GobEncoder({ codecs: { Time: spy as Codec<unknown> } });
    enc.encode({ At: new GobEncoded('Time', bytes, 'gob') }, { schema: S });
    expect(calls).toBe(0);
    const back = new GobDecoder(enc.bytes()).decode<GobObject>();
    expect((back.get('At') as GobEncoded).data).toEqual(bytes);
  });
});

// ---------------------------------------------------------------------------
// Decoded structs carry a schema built from their wire type
// ---------------------------------------------------------------------------

describe('decoded schemas', () => {
  test('primitive, nested, interface and marshaler fields', () => {
    const mixed = new GobDecoder(loadTestdata('struct_mixed').gobBytes).decode<GobObject>();
    expect(mixed.schema!.name).toBe('MixedStruct');
    expect(mixed.schema!.fields).toEqual([
      ['Name', GOB_STRING], ['Age', GOB_INT], ['Score', GOB_FLOAT], ['Active', GOB_BOOL],
    ]);

    const nested = new GobDecoder(loadTestdata('struct_nested').gobBytes).decode<GobObject>();
    const [label, origin] = nested.schema!.fields;
    expect(label).toEqual(['Label', GOB_STRING]);
    expect(origin![0]).toBe('Origin');
    const point = origin![1] as Schema;
    expect(point).toBeInstanceOf(Schema);
    expect(point.name).toBe('Point');
    expect(point.fields).toEqual([['X', GOB_INT], ['Y', GOB_INT]]);
    // The nested value shares the schema object.
    expect((nested.get('Origin') as GobObject).schema).toBe(point);

    const container = new GobDecoder(loadTestdata('interface_value').gobBytes).decode<GobObject>();
    expect(container.schema!.fields).toEqual([['Name', GOB_STRING], ['Value', GOB_INTERFACE]]);

    const [event] = decodeAll(loadTestdata('struct_event').gobBytes) as GobObject[];
    expect(event!.schema!.fields).toEqual([
      ['At', Marshaler('Time', 'gob')],
      ['ID', Marshaler('UUID', 'binary')],
    ]);
  });

  test('collection fields', () => {
    const Bag = new Schema('Bag', {
      S: SliceOf(GOB_STRING),
      A: ArrayOf(GOB_INT, 2),
      M: MapOf(GOB_STRING, SliceOf(GOB_INT)),
    });
    const enc = new GobEncoder();
    enc.encode({ S: ['a'], A: [1n, 2n], M: new Map([['k', [3n]]]) }, { schema: Bag });
    const back = new GobDecoder(enc.bytes()).decode<GobObject>();
    expect(back.schema!.fields).toEqual(Bag.fields);
  });

  test('a decoded struct re-encodes without any setup', () => {
    const obj = new GobDecoder(loadTestdata('struct_nested').gobBytes).decode<GobObject>();
    const enc = new GobEncoder();
    enc.encode(obj);
    const back = new GobDecoder(enc.bytes()).decode<GobObject>();
    expect(back.get('Label')).toBe('test');
    expect((back.get('Origin') as GobObject).fields).toEqual({ X: 1n, Y: 2n });
  });

  test('a schema is built only when read, once per type', () => {
    const [a, b] = decodeAll(loadTestdata('multi_message').gobBytes) as GobObject[];
    expect(a!.schema).toBe(b!.schema!);
  });

  test('a struct type first reached as a map key has no name, and re-encodes', () => {
    const m = new GobDecoder(loadTestdata('map_struct_key').gobBytes).decode<Map<GobObject, string>>();
    const [key] = [...m.keys()];
    expect(key!.type).toBe('');
    expect(key!.schema!.name).toBe('');
    expect(key!.fields).toEqual({ A: 1n, B: 2n });

    const enc = new GobEncoder();
    enc.encode(m, { keyType: key!.schema!, elemType: GOB_STRING });
    const again = new GobDecoder(enc.bytes()).decode<Map<GobObject, string>>();
    const [k2, v2] = [...again][0]!;
    expect(k2.fields).toEqual({ A: 1n, B: 2n });
    expect(v2).toBe('x');
  });

  test('unnamed schemas are told apart by identity, not by their empty name', () => {
    const K1 = new Schema('', { A: GOB_INT });
    const K2 = new Schema('', { B: GOB_STRING });
    const Both = new Schema('Both', { One: K1, Two: K2, OneAgain: K1 });
    const enc = new GobEncoder();
    enc.encode({ One: { A: 1n }, Two: { B: 'b' }, OneAgain: { A: 2n } }, { schema: Both });
    const back = new GobDecoder(enc.bytes()).decode<GobObject>();
    expect((back.get('One') as GobObject).fields).toEqual({ A: 1n });
    expect((back.get('Two') as GobObject).fields).toEqual({ B: 'b' });
    expect((back.get('OneAgain') as GobObject).fields).toEqual({ A: 2n });
    expect(back.schema!.fields[0]![1]).toBe(back.schema!.fields[2]![1]);
  });
});

// ---------------------------------------------------------------------------
// Re-encoding a decoded struct with marshaler fields (Go checks: goVerify)
// ---------------------------------------------------------------------------

describe('re-encoding decoded marshaler fields', () => {
  const { gobBytes } = loadTestdata('struct_event');

  test('without codecs: GobEncoded values, re-encoded byte for byte', () => {
    const events = decodeAll(gobBytes) as GobObject[];
    const enc = new GobEncoder();
    for (const e of events) enc.encode(e);
    const again = decodeAll(enc.bytes()) as GobObject[];
    expect(again.length).toBe(2);
    for (let i = 0; i < 2; i++) {
      for (const f of ['At', 'ID']) {
        const want = events[i]!.get(f) as GobEncoded;
        const got = again[i]!.get(f) as GobEncoded;
        expect(got).toBeInstanceOf(GobEncoded);
        expect(got.kind).toBe(want.kind);
        expect(got.data).toEqual(want.data);
      }
    }
  });

  test('with codecs: Date and string values, re-encoded through the codecs', () => {
    const events = decodeAll(gobBytes, DEFAULT_CODECS) as GobObject[];
    expect(events[0]!.get('At')).toEqual(new Date('2009-11-10T23:00:00Z'));
    expect(events[1]!.get('ID')).toBe('00112233-4455-6677-8899-aabbccddeeff');
    const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
    for (const e of events) enc.encode(e);
    const again = decodeAll(enc.bytes(), DEFAULT_CODECS) as GobObject[];
    expect(again.map(e => e.fields)).toEqual(events.map(e => e.fields));
  });

  test('a decoded Date field without a codec on the encoder is a GobEncodeError', () => {
    const [event] = decodeAll(gobBytes, DEFAULT_CODECS) as GobObject[];
    expect(() => new GobEncoder().encode(event)).toThrow(GobEncodeError);
  });
});

// ---------------------------------------------------------------------------
// Codec failures are the library's errors
// ---------------------------------------------------------------------------

describe('codec errors', () => {
  const stream = (() => {
    const enc = new GobEncoder();
    enc.encode(new GobEncoded('Celsius', new Uint8Array(8), 'binary'));
    return enc.bytes();
  })();

  test('a codec that throws a plain Error raises GobDecodeError, with the error as cause', () => {
    const boom = new Error('boom');
    const codec: Codec<number> = { kind: 'binary', encode: () => new Uint8Array(0), decode: () => { throw boom; } };
    const err = caught(() => new GobDecoder(stream, { codecs: { Celsius: codec as Codec<unknown> } }).decode());
    expect(err).toBeInstanceOf(GobDecodeError);
    expect(err.message).toContain('Celsius');
    expect(err.message).toContain('boom');
    expect(err.cause).toBe(boom);
  });

  test('a codec throwing UnexpectedEndOfStreamError does not pass for a truncated stream', () => {
    const codec: Codec<number> = {
      kind: 'binary',
      encode: () => new Uint8Array(0),
      decode: () => { throw new UnexpectedEndOfStreamError('inner'); },
    };
    const dec = new GobDecoder(stream, { codecs: { Celsius: codec as Codec<unknown> } });
    const err = caught(() => dec.decode());
    expect(err).toBeInstanceOf(GobDecodeError);
    expect(err).not.toBeInstanceOf(UnexpectedEndOfStreamError);
    // Corrupt, not incomplete: tryDecode() raises rather than waiting for more.
    const dec2 = new GobDecoder(stream, { codecs: { Celsius: codec as Codec<unknown> } });
    expect(() => dec2.tryDecode()).toThrow(GobDecodeError);
  });

  test('a codec returning KEEP_ENCODED yields a GobEncoded', () => {
    const codec: Codec<number> = { kind: 'binary', encode: () => new Uint8Array(0), decode: () => KEEP_ENCODED };
    const v = new GobDecoder(stream, { codecs: { Celsius: codec as Codec<unknown> } }).decode();
    expect(v).toBeInstanceOf(GobEncoded);
    expect((v as GobEncoded).kind).toBe('binary');
    expect((v as GobEncoded).typeName).toBe('Celsius');
  });

  test('a codec whose encode throws raises GobEncodeError, with the error as cause', () => {
    const boom = new Error('boom');
    const codec: Codec<number> = { kind: 'binary', encode: () => { throw boom; }, decode: () => 0 };
    const enc = new GobEncoder({ codecs: { Celsius: codec as Codec<unknown> } });
    const err = caught(() => enc.encode(21.5, { marshalerType: 'Celsius', marshalerKind: 'binary' }));
    expect(err).toBeInstanceOf(GobEncodeError);
    expect(err.cause).toBe(boom);
  });
});
