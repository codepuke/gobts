import { test, expect, describe } from 'bun:test';
import { GobDecoder, type Codec } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { DEFAULT_CODECS } from '../src/codecs/index.ts';
import {
  GobEncoded, GobObject, KEEP_ENCODED, Schema, Marshaler,
  GOB_BOOL, GOB_INT, GOB_FLOAT, GOB_STRING, GOB_INTERFACE, SliceOf, MapOf, ArrayOf,
} from '../src/types.ts';
import { GobDecodeError, GobEncodeError, UnexpectedEndOfStreamError } from '../src/errors.ts';
import { goVerifyAvailable, loadTestdata, runGoVerify } from './fixtures.ts';

const maybeTest = goVerifyAvailable() ? test : test.skip;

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

// ---------------------------------------------------------------------------
// A codec is for one marshaler kind, in both directions
// ---------------------------------------------------------------------------

describe('codec kind', () => {
  const celsius = (kind: 'gob' | 'binary' | 'text'): Uint8Array => {
    const enc = new GobEncoder();
    enc.encode(new GobEncoded('Celsius', new Uint8Array(8), kind));
    return enc.bytes();
  };
  const CelsiusCodec: Codec<number> = {
    kind: 'binary',
    encode: () => new Uint8Array(8),
    decode: () => 21.5,
  };

  test('the decoder applies a codec only to values of its kind', () => {
    const codecs = { Celsius: CelsiusCodec as Codec<unknown> };
    expect(new GobDecoder(celsius('binary'), { codecs }).decode<number>()).toBe(21.5);
    for (const kind of ['gob', 'text'] as const) {
      const v = new GobDecoder(celsius(kind), { codecs }).decode();
      expect(v).toBeInstanceOf(GobEncoded);
      expect((v as GobEncoded).kind).toBe(kind);
    }
  });

  test('a Go uuid.UUID (binary) stays GobEncoded under a gob-kind codec', () => {
    const { gobBytes } = loadTestdata('scalar_uuid');
    const wrongKind: Codec<string> = { kind: 'gob', encode: () => new Uint8Array(16), decode: () => 'nope' };
    const v = new GobDecoder(gobBytes, { codecs: { UUID: wrongKind as Codec<unknown> } }).decode();
    expect(v).toBeInstanceOf(GobEncoded);
    expect((v as GobEncoded).kind).toBe('binary');
    expect(new GobDecoder(gobBytes, { codecs: DEFAULT_CODECS }).decode<string>()).toBe('6ba7b810-9dad-11d1-80b4-00c04fd430c8');
  });

  test('a "Time" value written as binary is not decoded by TimeCodec', () => {
    const { gobBytes } = loadTestdata('scalar_time');
    const time = new GobDecoder(gobBytes).decode<GobEncoded>();
    const enc = new GobEncoder();
    enc.encode(new GobEncoded('Time', time.data, 'binary'));
    const v = new GobDecoder(enc.bytes(), { codecs: DEFAULT_CODECS }).decode();
    expect(v).toBeInstanceOf(GobEncoded);
    expect((v as GobEncoded).kind).toBe('binary');
  });

  test("a top-level value is written as its codec's kind", () => {
    const enc = new GobEncoder({ codecs: { ...DEFAULT_CODECS, Celsius: CelsiusCodec as Codec<unknown> } });
    enc.encode('6ba7b810-9dad-11d1-80b4-00c04fd430c8', { marshalerType: 'UUID' });
    enc.encode(new Date(0), { marshalerType: 'Time' });
    enc.encode(21.5, { marshalerType: 'Celsius' });
    const kinds = decodeAll(enc.bytes()).map(v => (v as GobEncoded).kind);
    expect(kinds).toEqual(['binary', 'gob', 'binary']);
  });

  test('a kind other than the codec\'s is a GobEncodeError, at the top level and in a field', () => {
    const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
    const top = caught(() => enc.encode('6ba7b810-9dad-11d1-80b4-00c04fd430c8', { marshalerType: 'UUID', marshalerKind: 'gob' }));
    expect(top).toBeInstanceOf(GobEncodeError);
    expect(top.message).toContain("'binary'");
    const S = new Schema('HasUUID', { ID: Marshaler('UUID', 'gob') });
    const field = caught(() => enc.encode({ ID: '6ba7b810-9dad-11d1-80b4-00c04fd430c8' }, { schema: S }));
    expect(field).toBeInstanceOf(GobEncodeError);
    // Nothing was written by either failure.
    expect(enc.bytes().length).toBe(0);
  });

  test('a GobEncoded keeps its own kind; an explicit marshalerKind overrides it', () => {
    const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
    enc.encode(new GobEncoded('UUID', new Uint8Array(16), 'binary'));
    enc.encode(new GobEncoded('UUID', new Uint8Array(16), 'binary'), { marshalerKind: 'text' });
    expect(decodeAll(enc.bytes()).map(v => (v as GobEncoded).kind)).toEqual(['binary', 'text']);
  });

  // Regression: a GobEncoded in a Marshaler slot was written whatever its
  // kind, so a 'binary' uuid.UUID blob in a Marshaler('Time', 'gob') field
  // went out silently and Go's decoder failed on it ("Time.UnmarshalBinary:
  // unsupported version"). Go decodes a value only from the kind its type
  // implements, so a kind other than the slot's is now a GobEncodeError.
  describe('in a Marshaler slot of another kind', () => {
    const Event = new Schema('Event', { At: Marshaler('Time', 'gob'), ID: Marshaler('UUID', 'binary') });
    const [first] = decodeAll(loadTestdata('struct_event').gobBytes) as GobObject[];
    const at = first!.get('At') as GobEncoded;
    const id = first!.get('ID') as GobEncoded;

    test('is a GobEncodeError naming the field and both kinds', () => {
      const enc = new GobEncoder();
      const err = caught(() => enc.encode({ At: id, ID: id }, { schema: Event }));
      expect(err).toBeInstanceOf(GobEncodeError);
      expect(err.message).toBe(
        "Event.At: a GobEncoded of type \"UUID\" holds 'binary' bytes, but the slot is a 'gob' marshaler of type \"Time\": Go decodes a value only from the kind its type implements",
      );
      expect(enc.bytes().length).toBe(0);
    });

    test('wherever the slot is', () => {
      const InSlice = new Schema('S', { L: SliceOf(Marshaler('Time', 'gob')) });
      expect(caught(() => new GobEncoder().encode({ L: [at, id] }, { schema: InSlice })).message)
        .toStartWith("S.L[1]: a GobEncoded of type \"UUID\" holds 'binary' bytes, but the slot is a 'gob' marshaler");
      const InMap = new Schema('M', { M: MapOf(GOB_STRING, Marshaler('UUID', 'binary')) });
      expect(caught(() => new GobEncoder().encode({ M: new Map([['a', at]]) }, { schema: InMap })))
        .toBeInstanceOf(GobEncodeError);
    });

    test('an explicit top-level marshalerKind still relabels a GobEncoded', () => {
      const enc = new GobEncoder();
      enc.encode(id, { marshalerKind: 'text' });
      expect((decodeAll(enc.bytes())[0] as GobEncoded).kind).toBe('text');
    });

    maybeTest('matching kinds still round-trip through Go', async () => {
      const values = decodeAll(loadTestdata('struct_event').gobBytes) as GobObject[];
      const enc = new GobEncoder();
      for (const v of values) enc.encode({ At: v.get('At'), ID: v.get('ID') }, { schema: Event });
      expect(await runGoVerify('event_stream', enc.bytes())).toEqual(
        (loadTestdata('struct_event').expected as { values: unknown[] }).values,
      );
    });
  });

  test('a marshaler type with no codec, and no GobEncoded, is a GobEncodeError', () => {
    const err = caught(() => new GobEncoder().encode(21.5, { marshalerType: 'Celsius' }));
    expect(err).toBeInstanceOf(GobEncodeError);
    expect(err.message).toContain('no codec registered');
  });
});
