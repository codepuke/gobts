import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { TimeCodec } from '../src/codecs/time.ts';
import { UuidCodec } from '../src/codecs/uuid.ts';
import { DEFAULT_CODECS } from '../src/codecs/index.ts';
import { GobEncoded, GobObject, KEEP_ENCODED } from '../src/types.ts';
import { GobDecodeError } from '../src/errors.ts';
import { loadTestdata } from './fixtures.ts';

/** TimeCodec.decode for bytes a Date can hold. */
function decodeTime(bytes: Uint8Array): Date {
  const d = TimeCodec.decode(bytes);
  if (!(d instanceof Date)) throw new Error('expected a Date');
  return d;
}

/** A time.Time binary encoding: version, seconds since year 1, nanoseconds, offset minutes (and seconds for v2). */
function timeBytes(version: number, secFromYear1: bigint, nsec: number, offsetMin: number, offsetSec = 0): Uint8Array {
  const out = new Uint8Array(version === 2 ? 16 : 15);
  const view = new DataView(out.buffer);
  out[0] = version;
  view.setBigInt64(1, secFromYear1, false);
  view.setInt32(9, nsec, false);
  view.setInt16(13, offsetMin, false);
  if (version === 2) view.setInt8(15, offsetSec);
  return out;
}

const UNIX_EPOCH_FROM_YEAR1 = 62135596800n;

// ---------------------------------------------------------------------------
// TimeCodec
// ---------------------------------------------------------------------------

describe('TimeCodec', () => {
  test('kind is "gob" (time.Time uses GobEncoder, not BinaryMarshaler)', () => {
    expect(TimeCodec.kind).toBe('gob');
  });

  test('decode: scalar_time.gob → unix timestamp 1257894000', () => {
    const { gobBytes } = loadTestdata('scalar_time');
    const dec = new GobDecoder(gobBytes, { codecs: { Time: TimeCodec } });
    const result = dec.decode<Date>();
    expect(result).toBeInstanceOf(Date);
    expect(result.getTime() / 1000).toBe(1257894000);
  });

  test('decode produces UTC Date (no timezone offset)', () => {
    const { gobBytes } = loadTestdata('scalar_time');
    const dec = new GobDecoder(gobBytes, { codecs: { Time: TimeCodec } });
    const result = dec.decode<Date>();
    // Unix epoch 1257894000 = 2009-11-10T23:00:00Z
    expect(result.toISOString()).toBe('2009-11-10T23:00:00.000Z');
  });

  test('encode zero Date round-trips', () => {
    const d = new Date(0); // Unix epoch
    const bytes = TimeCodec.encode(d);
    const back = decodeTime(bytes);
    expect(back.getTime()).toBe(0);
  });

  test('encode positive timestamp round-trips', () => {
    const d = new Date(1257894000 * 1000); // 2009-11-11T01:00:00Z
    const bytes = TimeCodec.encode(d);
    const back = decodeTime(bytes);
    expect(back.getTime()).toBe(d.getTime());
  });

  test('encode negative timestamp (pre-epoch) round-trips', () => {
    const d = new Date(-1000 * 1000); // 1000 seconds before epoch
    const bytes = TimeCodec.encode(d);
    const back = decodeTime(bytes);
    expect(back.getTime()).toBe(d.getTime());
  });

  test('encode output is 15 bytes', () => {
    const bytes = TimeCodec.encode(new Date(0));
    expect(bytes.length).toBe(15);
    expect(bytes[0]).toBe(1); // version
  });

  test('millisecond precision is preserved', () => {
    const d = new Date(1257894000123); // 123 ms
    const bytes = TimeCodec.encode(d);
    const back = decodeTime(bytes);
    expect(back.getTime()).toBe(1257894000123);
  });

  test('sub-millisecond nanoseconds are truncated on decode', () => {
    // Manually craft a payload with 999_999 extra nanoseconds (just under 1ms).
    const payload = new Uint8Array(15);
    const view = new DataView(payload.buffer);
    payload[0] = 1; // version
    const secFromYear1 = 62135596800n + 1000n; // 1000 seconds after epoch
    view.setInt32(1, Number(secFromYear1 >> 32n), false);
    view.setUint32(5, Number(secFromYear1 & 0xFFFFFFFFn), false);
    view.setInt32(9, 999_999, false); // 0.000999999 seconds → truncated to 0 ms
    view.setInt16(13, -1, false); // UTC
    const result = decodeTime(payload);
    expect(result.getTime()).toBe(1000 * 1000); // 1000 seconds in ms, no extra ms
  });

  test('end-to-end: GobEncoder + GobDecoder with TimeCodec', () => {
    const d = new Date(1257894000123);
    const enc = new GobEncoder({ codecs: { Time: TimeCodec } });
    enc.encode(d, { marshalerType: 'Time', marshalerKind: 'gob' });
    const dec = new GobDecoder(enc.bytes(), { codecs: { Time: TimeCodec } });
    expect(dec.decode<Date>().getTime()).toBe(1257894000123);
  });
});

// Go's Time.UnmarshalBinary takes version 1 at exactly 15 bytes and version 2
// (an offset with seconds, as local mean time has) at exactly 16. The codec
// used to take any version-1 prefix of 15 bytes or more, and reject version 2.
describe('TimeCodec accepts exactly what Go accepts', () => {
  const sec = UNIX_EPOCH_FROM_YEAR1 + 1257894000n;

  test('version 2 (offset with seconds) decodes to the same instant', () => {
    const d = decodeTime(timeBytes(2, sec, 5_000_000, -297, -2));
    expect(d.getTime()).toBe(1257894000005);
  });

  test('version 2 from Go: local mean time, 1850', () => {
    const { gobBytes, expected } = loadTestdata('time_edges');
    const want = (expected as { values: Array<{ unix: number; offset_seconds: number }> }).values[0]!;
    expect(want.offset_seconds % 60).not.toBe(0);
    const dec = new GobDecoder(gobBytes);
    const raw = dec.decode<GobEncoded>();
    expect(raw.data.length).toBe(16);
    expect(raw.data[0]).toBe(2);
    expect(new GobDecoder(gobBytes, { codecs: DEFAULT_CODECS }).decode<Date>().getTime()).toBe(want.unix * 1000);
  });

  const malformed: Array<[string, Uint8Array]> = [
    ['no data', new Uint8Array(0)],
    ['version 0', (() => { const b = timeBytes(1, sec, 0, -1); b[0] = 0; return b; })()],
    ['version 3', (() => { const b = timeBytes(2, sec, 0, -1); b[0] = 3; return b; })()],
    ['version 1, 14 bytes', timeBytes(1, sec, 0, -1).subarray(0, 14)],
    ['version 1, 16 bytes', (() => { const b = new Uint8Array(16); b.set(timeBytes(1, sec, 0, -1)); return b; })()],
    ['version 2, 15 bytes', timeBytes(2, sec, 0, -1).subarray(0, 15)],
    ['version 2, 17 bytes', (() => { const b = new Uint8Array(17); b.set(timeBytes(2, sec, 0, -1)); return b; })()],
  ];
  for (const [name, bytes] of malformed) {
    test(`rejects ${name}`, () => {
      expect(() => TimeCodec.decode(bytes)).toThrow(GobDecodeError);
    });
  }

  test('a malformed time in a stream is a GobDecodeError with the codec error as cause', () => {
    const enc = new GobEncoder();
    enc.encode(new GobEncoded('Time', timeBytes(1, sec, 0, -1).subarray(0, 14), 'gob'));
    const dec = new GobDecoder(enc.bytes(), { codecs: DEFAULT_CODECS });
    let err: unknown;
    try { dec.decode(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(GobDecodeError);
    expect((err as Error).message).toContain('15 bytes, got 14');
    expect((err as Error).cause).toBeInstanceOf(GobDecodeError);
  });
});

// A JavaScript Date spans about ±275,000 years from 1970; Go's time.Time spans
// far more. The codec used to return an Invalid Date for those silently.
describe('TimeCodec: times a Date cannot hold stay GobEncoded', () => {
  test('years ±300000 from Go decode to GobEncoded and re-encode to the same bytes', () => {
    const { gobBytes } = loadTestdata('time_edges');
    const raw = new GobDecoder(gobBytes);
    const withCodecs = new GobDecoder(gobBytes, { codecs: DEFAULT_CODECS });
    raw.decode();
    withCodecs.decode();
    for (let i = 0; i < 2; i++) {
      const want = raw.decode<GobEncoded>();
      const got = withCodecs.decode();
      expect(got).toBeInstanceOf(GobEncoded);
      const ge = got as GobEncoded;
      expect(ge.typeName).toBe('Time');
      expect(ge.kind).toBe('gob');
      expect(ge.data).toEqual(want.data);

      const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
      enc.encode(ge);
      expect(new GobDecoder(enc.bytes()).decode<GobEncoded>().data).toEqual(want.data);
    }
  });

  test('the edges of the Date range', () => {
    const maxMs = 8_640_000_000_000_000n;
    const atMax = UNIX_EPOCH_FROM_YEAR1 + maxMs / 1000n;
    expect(decodeTime(timeBytes(1, atMax, 0, -1)).getTime()).toBe(8.64e15);
    expect(TimeCodec.decode(timeBytes(1, atMax, 1_000_000, -1))).toBe(KEEP_ENCODED);
    const atMin = UNIX_EPOCH_FROM_YEAR1 - maxMs / 1000n;
    expect(decodeTime(timeBytes(1, atMin, 0, -1)).getTime()).toBe(-8.64e15);
    expect(TimeCodec.decode(timeBytes(1, atMin - 1n, 999_000_000, -1))).toBe(KEEP_ENCODED);
  });

  test('a nanosecond count Go accepts but no time has stays GobEncoded', () => {
    expect(TimeCodec.decode(timeBytes(1, UNIX_EPOCH_FROM_YEAR1, -1, -1))).toBe(KEEP_ENCODED);
    expect(TimeCodec.decode(timeBytes(1, UNIX_EPOCH_FROM_YEAR1, 1_000_000_000, -1))).toBe(KEEP_ENCODED);
  });

  test('encoding an Invalid Date is a GobEncodeError', () => {
    const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
    let err: unknown;
    try { enc.encode(new Date(NaN), { marshalerType: 'Time' }); } catch (e) { err = e; }
    expect((err as Error).name).toBe('GobEncodeError');
    expect((err as Error).message).toContain('Invalid Date');
  });
});

// ---------------------------------------------------------------------------
// UuidCodec
// ---------------------------------------------------------------------------

describe('UuidCodec', () => {
  test('kind is "binary"', () => {
    expect(UuidCodec.kind).toBe('binary');
  });

  test('decode: scalar_uuid.gob → canonical UUID string', () => {
    const { gobBytes } = loadTestdata('scalar_uuid');
    const dec = new GobDecoder(gobBytes, { codecs: { UUID: UuidCodec } });
    const result = dec.decode<string>();
    expect(result).toBe('6ba7b810-9dad-11d1-80b4-00c04fd430c8');
  });

  test('decode produces lowercase hyphenated format', () => {
    const bytes = new Uint8Array([
      0x6b, 0xa7, 0xb8, 0x10, 0x9d, 0xad, 0x11, 0xd1,
      0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8,
    ]);
    const result = UuidCodec.decode(bytes);
    expect(result).toBe('6ba7b810-9dad-11d1-80b4-00c04fd430c8');
  });

  test('encode produces 16 bytes', () => {
    const bytes = UuidCodec.encode('6ba7b810-9dad-11d1-80b4-00c04fd430c8');
    expect(bytes.length).toBe(16);
  });

  test('encode round-trips', () => {
    const uuid = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const bytes = UuidCodec.encode(uuid);
    const back = UuidCodec.decode(bytes);
    expect(back).toBe(uuid);
  });

  test('encode matches raw bytes', () => {
    const uuid = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const bytes = UuidCodec.encode(uuid);
    expect(bytes[0]).toBe(0x6b);
    expect(bytes[4]).toBe(0x9d);
    expect(bytes[6]).toBe(0x11);
    expect(bytes[8]).toBe(0x80);
    expect(bytes[10]).toBe(0x00);
    expect(bytes[15]).toBe(0xc8);
  });

  test('decode: struct_with_uuid.gob → HasUUID with ID string', () => {
    const { gobBytes } = loadTestdata('struct_with_uuid');
    const dec = new GobDecoder(gobBytes, { codecs: { UUID: UuidCodec } });
    const result = dec.decode() as { get: (k: string) => unknown };
    expect(result.get('ID')).toBe('6ba7b810-9dad-11d1-80b4-00c04fd430c8');
  });

  test('decode all-zeros UUID', () => {
    const bytes = new Uint8Array(16);
    const result = UuidCodec.decode(bytes);
    expect(result).toBe('00000000-0000-0000-0000-000000000000');
  });

  test('encode all-zeros UUID', () => {
    const bytes = UuidCodec.encode('00000000-0000-0000-0000-000000000000');
    expect([...bytes]).toEqual(Array(16).fill(0));
  });

  test('decode wrong byte count throws', () => {
    expect(() => UuidCodec.decode(new Uint8Array(15))).toThrow(GobDecodeError);
    expect(() => UuidCodec.decode(new Uint8Array(17))).toThrow(GobDecodeError);
  });

  test('encode throws for invalid UUID string (wrong length)', () => {
    expect(() => UuidCodec.encode('not-a-uuid')).toThrow();
  });

  test('encode throws for invalid hex characters', () => {
    expect(() => UuidCodec.encode('zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// DEFAULT_CODECS
// ---------------------------------------------------------------------------

describe('DEFAULT_CODECS', () => {
  test('has Time and UUID keys', () => {
    expect(DEFAULT_CODECS['Time']).toBeDefined();
    expect(DEFAULT_CODECS['UUID']).toBeDefined();
  });

  test('Time codec is TimeCodec', () => {
    expect(DEFAULT_CODECS['Time']!.kind).toBe('gob');
  });

  test('UUID codec is UuidCodec', () => {
    expect(DEFAULT_CODECS['UUID']!.kind).toBe('binary');
  });

  test('decode scalar_time.gob with DEFAULT_CODECS', () => {
    const { gobBytes } = loadTestdata('scalar_time');
    const dec = new GobDecoder(gobBytes, { codecs: DEFAULT_CODECS });
    const result = dec.decode<Date>();
    expect(result).toBeInstanceOf(Date);
    expect(result.getTime()).toBe(1257894000 * 1000);
  });

  test('decode scalar_uuid.gob with DEFAULT_CODECS', () => {
    const { gobBytes } = loadTestdata('scalar_uuid');
    const dec = new GobDecoder(gobBytes, { codecs: DEFAULT_CODECS });
    const result = dec.decode<string>();
    expect(result).toBe('6ba7b810-9dad-11d1-80b4-00c04fd430c8');
  });
});

// ---------------------------------------------------------------------------
// Marshaler values Go sends without a type name (P1)
//
// Go sends no name for a *time.Time field, and once a process has sent the
// type unnamed it sends it unnamed everywhere: in time_unnamed, written by a
// fresh process, both TimeEvent{P *time.Time; A time.Time} fields share one
// unnamed GobEncoder type. Codecs are looked up by name, so these stay
// GobEncoded; docs/03-codecs.md shows the manual route tested here.
// ---------------------------------------------------------------------------

describe('marshaler values without a type name', () => {
  const { gobBytes } = loadTestdata('time_unnamed');

  test('stay GobEncoded with an empty typeName, even with DEFAULT_CODECS', () => {
    const event = new GobDecoder(gobBytes, { codecs: DEFAULT_CODECS }).decode<GobObject>();
    for (const field of ['P', 'A']) {
      const v = event.get(field) as GobEncoded;
      expect(v).toBeInstanceOf(GobEncoded);
      expect(v.typeName).toBe('');
      expect(v.kind).toBe('gob');
    }
  });

  test('decode with the codec by hand, as the docs show', () => {
    const event = new GobDecoder(gobBytes, { codecs: DEFAULT_CODECS }).decode<GobObject>();
    const at = event.get('A');
    const when = at instanceof GobEncoded && at.kind === 'gob' ? TimeCodec.decode(at.data) : at;
    expect(when).toBeInstanceOf(Date);
    expect((when as Date).toISOString()).toBe('2009-11-10T23:00:00.000Z');
  });
});
