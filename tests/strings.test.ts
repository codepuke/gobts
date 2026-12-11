import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { decode, encode } from '../src/index.ts';
import { GobObject, Schema, GOB_INT, GOB_INTERFACE } from '../src/types.ts';
import { GobDecodeError, UnexpectedEndOfStreamError } from '../src/errors.ts';
import { loadTestdata } from './fixtures.ts';

// A Go string may hold any bytes. gobts used to decode every string with
// U+FFFD replacement, silently: map[string]int{"\xff": 1, "\xfe": 2} came
// back as a Map with one key. Strict is now the default.
describe('strings that are not valid UTF-8', () => {
  const { gobBytes, expected } = loadTestdata('map_invalid_utf8');

  test('strict by default: GobDecodeError naming the option', () => {
    let err: unknown;
    try {
      decode(gobBytes);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GobDecodeError);
    expect(err).not.toBeInstanceOf(UnexpectedEndOfStreamError);
    expect((err as Error).message).toContain('stringErrors');
    expect((err as Error).message).toContain("'replace'");
    expect((err as Error).cause).toBeInstanceOf(TypeError);
  });

  test("explicit 'strict' behaves the same", () => {
    expect(() => decode(gobBytes, { stringErrors: 'strict' })).toThrow(GobDecodeError);
  });

  test("'replace' decodes with U+FFFD, and the two keys collapse into one", () => {
    const entries = (expected as { entries: Array<{ key_hex: string; value: number }> }).entries;
    expect(entries.map(e => e.key_hex)).toEqual(['fe', 'ff']);
    const m = decode<Map<string, bigint>>(gobBytes, { stringErrors: 'replace' });
    expect([...m]).toEqual([['�', BigInt(entries[1]!.value)]]);
  });

  test('a strict failure skips the corrupt message, as other corrupt data does', () => {
    const second = encode(42n);
    const both = new Uint8Array([...gobBytes, ...second]);
    const dec = new GobDecoder(both);
    expect(() => dec.decode()).toThrow(GobDecodeError);
    expect(dec.decode<bigint>()).toBe(42n);
  });

  test('applies to interface type names too', () => {
    const P = new Schema('P', { X: GOB_INT });
    const Box = new Schema('Box', { V: GOB_INTERFACE });
    const enc = new GobEncoder();
    enc.register('Ab', P);
    enc.encode({ V: new GobObject('Ab', { X: 1n }) }, { schema: Box });
    const bytes = enc.bytes();
    // Patch the registered name's two bytes to invalid UTF-8.
    const at = bytes.findIndex((b, i) => b === 0x41 && bytes[i + 1] === 0x62);
    bytes[at] = 0xff;
    bytes[at + 1] = 0xfe;
    expect(() => decode(bytes)).toThrow(/stringErrors/);
    const v = decode<GobObject>(bytes, { stringErrors: 'replace' });
    expect((v.get('V') as GobObject).fields).toEqual({ X: 1n });
  });

  test('an unknown stringErrors value is a RangeError', () => {
    expect(() => new GobDecoder(gobBytes, { stringErrors: 'ignore' as 'strict' })).toThrow(RangeError);
  });
});

// TextDecoder strips a leading byte-order mark by default, and gobts used it
// that way: a Go string starting with U+FEFF lost it.
describe('a leading byte-order mark is part of the string', () => {
  test('from Go', () => {
    expect(decode<string>(loadTestdata('string_bom').gobBytes)).toBe('﻿bom');
    expect(decode<string>(loadTestdata('string_bom').gobBytes, { stringErrors: 'replace' })).toBe('﻿bom');
  });

  test('round trip', () => {
    expect(decode<string>(encode('﻿'))).toBe('﻿');
    expect(decode<string>(encode('﻿﻿x'))).toBe('﻿﻿x');
  });
});
