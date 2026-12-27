import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { decode, encode } from '../src/index.ts';
import { GobObject, Schema, GOB_INT, GOB_INTERFACE, GOB_STRING } from '../src/types.ts';
import { GobDecodeError, GobEncodeError, UnexpectedEndOfStreamError } from '../src/errors.ts';
import { loneSurrogateAt } from '../src/codec.ts';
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

  test("'replace' decodes with U+FFFD, and two keys that become one are a GobDecodeError", () => {
    const entries = (expected as { entries: Array<{ key_hex: string; value: number }> }).entries;
    expect(entries.map(e => e.key_hex)).toEqual(['fe', 'ff']);
    expect(() => decode(gobBytes, { stringErrors: 'replace' })).toThrow('1 of its keys are distinct in Go but equal here');
    const S = new Schema('S', { Str: GOB_STRING });
    const bytes = new Uint8Array(encode({ Str: 'ab' }, { schema: S }));
    bytes[bytes.length - 3] = 0xff; // 'a' becomes an invalid byte
    expect((decode<GobObject>(bytes, { stringErrors: 'replace' })).get('Str')).toBe('\uFFFDb');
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
    enc.encode({ V: new GobObject('P', { X: 1n }) }, { schema: Box });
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

// ---------------------------------------------------------------------------
// Lone surrogates (S13)
//
// Regression: TextEncoder writes a lone UTF-16 surrogate as U+FFFD, so
// encode('a\uD800b') silently wrote 61 ef bf bd 62. An encoder never changes
// a string: a lone surrogate is now a GobEncodeError.
// ---------------------------------------------------------------------------

describe('strings with a lone surrogate', () => {
  test('a top-level string, a field and a name are GobEncodeErrors', () => {
    expect(() => encode('a\uD800b')).toThrow(GobEncodeError);
    expect(() => encode('a\uD800b')).toThrow('the string holds a lone UTF-16 surrogate at index 1');
    const S = new Schema('S', { Str: GOB_STRING });
    expect(() => new GobEncoder().encode({ Str: 'x\uDC00' }, { schema: S })).toThrow(/^S\.Str: the string holds a lone UTF-16 surrogate at index 1/);
    expect(() => new GobEncoder().encode({}, { schema: new Schema('T\uD800', {}) })).toThrow(GobEncodeError);
  });

  test('surrogate pairs are fine', () => {
    expect(decode<string>(encode('a\u{1F600}b'))).toBe('a\u{1F600}b');
  });

  test('the fallback for runtimes without isWellFormed agrees', () => {
    const wellFormed = (s: string): boolean => (s as unknown as { isWellFormed(): boolean }).isWellFormed();
    for (const s of ['', 'abc', '\u{1F600}', '\uD83D\uDE00x', 'a\uD800', '\uDC00b', '\uDE00\uD83D', 'x\uD83D\uD83D\uDE00']) {
      expect(loneSurrogateAt(s) === -1).toBe(wellFormed(s));
    }
    expect(loneSurrogateAt('x\uD83D\uD83D\uDE00')).toBe(1);
    expect(loneSurrogateAt('ab\uDC00')).toBe(2);
  });
});
