import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { encode } from '../src/index.ts';
import { Schema, GOB_BYTES, GOB_STRING } from '../src/types.ts';

// ---------------------------------------------------------------------------
// feed() is amortized linear (T4)
//
// Regression: every feed() copied everything buffered so far into a new
// buffer of exactly the new size, so a large value fed in chunks, with a
// tryDecode() after each (the documented socket pattern), cost time
// quadratic in its size: 16 MiB in 16 KiB chunks took 5.7 s. The buffer
// now grows by doubling and drops the consumed prefix only once it is at
// least half the buffer.
// ---------------------------------------------------------------------------

describe('feed()', () => {
  test('16 MiB fed in 16 KiB chunks, with a tryDecode() after each, takes well under a second', () => {
    const payload = new Uint8Array(16 << 20).map((_, i) => i & 0xff);
    const bytes = encode(payload);
    const dec = new GobDecoder();
    const start = performance.now();
    let got: unknown;
    for (let at = 0; at < bytes.length; at += 16 << 10) {
      dec.feed(bytes.subarray(at, at + (16 << 10)));
      const r = dec.tryDecode();
      if (r.ok) got = r.value;
    }
    const ms = performance.now() - start;
    expect(got).toEqual(payload);
    expect(ms).toBeLessThan(1000);
  });

  test('the caller may reuse the bytes it fed, and decoded values never alias the buffer', () => {
    const S = new Schema('S', { B: GOB_BYTES, T: GOB_STRING });
    const enc = new GobEncoder();
    for (let i = 0; i < 50; i++) enc.encode({ B: new Uint8Array([i, i + 1]), T: `t${i}` }, { schema: S });
    const bytes = enc.bytes();
    const dec = new GobDecoder();
    const chunk = new Uint8Array(7);
    const values: Array<{ fields: Record<string, unknown> }> = [];
    for (let at = 0; at < bytes.length; at += chunk.length) {
      const part = bytes.subarray(at, at + chunk.length);
      chunk.fill(0xee).set(part);
      dec.feed(chunk.subarray(0, part.length));
      chunk.fill(0xdd); // the caller reuses its buffer
      for (let r = dec.tryDecode(); r.ok; r = dec.tryDecode()) values.push(r.value as { fields: Record<string, unknown> });
    }
    expect(values.length).toBe(50);
    // Feeding more and compacting the buffer leaves decoded values alone.
    dec.feed(new Uint8Array(1 << 16).fill(0x42));
    values.forEach((v, i) => {
      expect(v.fields['B']).toEqual(new Uint8Array([i, i + 1]));
      expect(v.fields['T']).toBe(`t${i}`);
    });
  });

  test('a decoder built over a buffer does not write into it when fed', () => {
    const first = encode(1n);
    const own: Uint8Array = new Uint8Array([...first]);
    const dec = new GobDecoder(own);
    dec.feed(encode(2n));
    expect(own).toEqual(first);
    expect([...dec]).toEqual([1n, 2n]);
  });

  test('interleaved feeding and decoding keeps every value', () => {
    const values = Array.from({ length: 300 }, (_, i) => `value ${i} `.repeat(i % 17));
    const enc = new GobEncoder();
    for (const v of values) enc.encode(v);
    const bytes = enc.bytes();
    for (const size of [1, 3, 64, 1000]) {
      const dec = new GobDecoder();
      const out: unknown[] = [];
      for (let at = 0; at < bytes.length; at += size) {
        dec.feed(bytes.subarray(at, at + size));
        for (let r = dec.tryDecode(); r.ok; r = dec.tryDecode()) out.push(r.value);
      }
      expect(out).toEqual(values);
      expect(dec.hasMore()).toBe(false);
    }
  });
});
