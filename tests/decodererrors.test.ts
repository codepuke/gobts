import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { decode, encode } from '../src/index.ts';
import { EndOfStreamError, GobDecodeError, UnexpectedEndOfStreamError } from '../src/errors.ts';
import { Schema, GOB_BYTES, GOB_INT } from '../src/types.ts';
import { loadTestdata } from './fixtures.ts';

// ---------------------------------------------------------------------------
// Errors thrown by a registered factory (S3, T5)
//
// Regression: a factory was called unwrapped, so one that decodes a nested
// gob payload with decode() and meets an empty one (EndOfStreamError) ended
// a for...of loop silently, losing values, and one that meets a cut payload
// (UnexpectedEndOfStreamError) made a complete stream look partial forever:
// tryDecode() returned { ok: false } with hasMore() true. Codecs were already
// wrapped; factories now are too.
// ---------------------------------------------------------------------------

describe('a factory that throws', () => {
  // Go: type Envelope struct { Seq int; Payload []byte }, Payload a gob stream.
  const Envelope = new Schema('Envelope', { Seq: GOB_INT, Payload: GOB_BYTES });
  const factory = (f: Record<string, unknown>) => ({ seq: f['Seq'], inner: decode(f['Payload'] as Uint8Array) });
  const stream = (payloads: Uint8Array[]): Uint8Array => {
    const enc = new GobEncoder();
    payloads.forEach((Payload, i) => enc.encode({ Seq: BigInt(i + 1), Payload }, { schema: Envelope }));
    return enc.bytes();
  };

  test('an EndOfStreamError from the factory is a GobDecodeError, not the end of the stream', () => {
    const dec = new GobDecoder(stream([encode(1n), new Uint8Array(0), encode(3n)]));
    dec.register('Envelope', factory);
    const seen: unknown[] = [];
    let err: unknown;
    try {
      for (const v of dec) seen.push((v as { seq: bigint }).seq);
    } catch (e) {
      err = e;
    }
    expect(seen).toEqual([1n]);
    expect(err).toBeInstanceOf(GobDecodeError);
    expect((err as Error).message).toBe('decoding a struct of type "Envelope": its registered factory threw EndOfStreamError: end of gob stream');
    expect((err as Error).cause).toBeInstanceOf(EndOfStreamError);
    // The value was consumed: the next one decodes.
    expect((dec.decode() as { seq: bigint }).seq).toBe(3n);
    expect(() => dec.decode()).toThrow(EndOfStreamError);
  });

  test('an UnexpectedEndOfStreamError from the factory does not stall a complete stream', () => {
    const dec = new GobDecoder(stream([encode('hello').subarray(0, 4), encode(2n)]));
    dec.register('Envelope', factory);
    let err: unknown;
    try {
      dec.tryDecode();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GobDecodeError);
    expect(err).not.toBeInstanceOf(UnexpectedEndOfStreamError);
    expect((err as Error).cause).toBeInstanceOf(UnexpectedEndOfStreamError);
    expect(dec.tryDecode()).toEqual({ ok: true, value: { seq: 2n, inner: 2n } });
    expect(dec.tryDecode()).toEqual({ ok: false });
    expect(dec.hasMore()).toBe(false);
  });

  test('any other error is wrapped, with the original as cause', () => {
    const dec = new GobDecoder(stream([encode(1n)]), {
      registry: new Map([['Envelope', () => { throw new TypeError('bad'); }]]),
    });
    expect(() => dec.decode()).toThrow('decoding a struct of type "Envelope": its registered factory threw TypeError: bad');
  });
});

// ---------------------------------------------------------------------------
// An interface value whose concrete type ID is 8 (S8, X1)
//
// Regression: without wrapInterfaces such a value decoded, as the nested
// interface it holds (here nil, so null), and only with the option was it an
// error. Go always refuses it: a registered type is never an interface type.
// ---------------------------------------------------------------------------

describe('an interface value naming the interface type as its concrete type', () => {
  // A top-level interface named "main.X", concrete type 8, holding a nil interface.
  const x1 = new Uint8Array([0x0d, 0x10, 0x00, 0x06, ...new TextEncoder().encode('main.X'), 0x10, 0x02, 0x00, 0x00]);

  for (const wrapInterfaces of [false, true]) {
    test(`is a GobDecodeError (wrapInterfaces: ${wrapInterfaces})`, () => {
      expect(() => decode(x1, { wrapInterfaces }))
        .toThrow('interface value "main.X" names the interface type as its concrete type');
    });
  }
});

// ---------------------------------------------------------------------------
// Framing errors are fatal and sticky (S9, T9)
//
// Regression: after a corrupt message length the decoder never advanced:
// every decode() repeated the error and hasMore() stayed true, so a reader
// that logs bad values and carries on while hasMore() spun forever. A
// framing error (a length prefix longer than 8 bytes, or a length at or past
// MAX_MESSAGE_SIZE) now leaves the stream unusable: hasMore() is false, and
// every later decode() or tryDecode() throws.
// ---------------------------------------------------------------------------

describe('framing errors', () => {
  const good = encode(1n);
  const badLength = new Uint8Array([0xf7, 1, 2, 3, 4, 5, 6, 7, 8, 9]); // a 9-byte uint
  const tooLong = new Uint8Array([0xfc, 0x40, 0x00, 0x00, 0x00]); // 1 GiB
  const join = (...parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };

  for (const [label, bad, message] of [
    ['a 9-byte length', badLength, 'corrupt message length: 9-byte uint exceeds 64 bits'],
    ['a length past MAX_MESSAGE_SIZE', tooLong, 'message length 1073741824 exceeds the 1073741824-byte limit'],
  ] as const) {
    test(`${label} is fatal, and every later call says so`, () => {
      const dec = new GobDecoder(join(good, bad, good));
      expect(dec.decode<bigint>()).toBe(1n);
      expect(() => dec.decode()).toThrow(message);
      expect(dec.hasMore()).toBe(false);
      let later: unknown;
      try {
        dec.decode();
      } catch (e) {
        later = e;
      }
      expect(later).toBeInstanceOf(GobDecodeError);
      expect((later as Error).message).toBe(`gob stream unusable after an earlier framing error: ${message}`);
      expect(((later as Error).cause as Error).message).toBe(message);
      expect(() => dec.tryDecode()).toThrow('gob stream unusable after an earlier framing error');
      dec.feed(good);
      expect(() => dec.decode()).toThrow('gob stream unusable');
    });
  }

  test('for...of throws rather than ending quietly', () => {
    const seen: unknown[] = [];
    const run = (): void => {
      for (const v of new GobDecoder(join(good, badLength, good))) seen.push(v);
    };
    expect(run).toThrow('corrupt message length');
    expect(seen).toEqual([1n]);
  });

  test('an error inside a well-framed message is not sticky', () => {
    // A message whose value has an undefined type ID, then a good one.
    const bad = new Uint8Array([0x03, 0xff, 0xc8, 0x00]);
    const dec = new GobDecoder(join(bad, good));
    expect(() => dec.decode()).toThrow(GobDecodeError);
    expect(dec.hasMore()).toBe(true);
    expect(dec.decode<bigint>()).toBe(1n);
  });

  test('a buffer that ends inside a length prefix stays retriable', () => {
    const dec = new GobDecoder(new Uint8Array([0xfe, 0x01]));
    expect(dec.tryDecode()).toEqual({ ok: false });
    expect(dec.hasMore()).toBe(true);
    expect(() => dec.decode()).toThrow(UnexpectedEndOfStreamError);
  });
});

// ---------------------------------------------------------------------------
// Distinct Go map keys that decode equal (S12)
//
// Regression: a decoded map silently kept the last of several Go keys that
// are equal as JavaScript Map keys: int(1) and int64(1) in a map[any]T
// (both 1n), NaN keys (Map's SameValueZero makes every NaN one key), and
// strings that 'replace' decoding maps to the same U+FFFD text. A map that
// ends up with fewer entries than the stream sent is now a GobDecodeError.
// ---------------------------------------------------------------------------

describe('map keys distinct in Go but equal here', () => {
  test('NaN keys of a map[float64]T', () => {
    const { gobBytes } = loadTestdata('map_nan_keys');
    expect(() => decode(gobBytes)).toThrow(
      'a map of 2 entries in the stream decodes to 1: 1 of its keys are distinct in Go but equal here',
    );
  });

  test('the message names the remedies', () => {
    let message = '';
    try {
      decode(loadTestdata('map_any_typed').gobBytes);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('DecodeOptions.wrapInterfaces');
    expect(message).toContain("stringErrors 'strict'");
    expect(message).toContain('without codecs');
  });

  test('the error skips the map, and the decoder reads on', () => {
    const dec = new GobDecoder(new Uint8Array([...loadTestdata('map_nan_keys').gobBytes, ...encode(5n)]));
    expect(() => dec.decode()).toThrow(GobDecodeError);
    expect(dec.decode<bigint>()).toBe(5n);
  });

  test('with wrapInterfaces, interface keys of different Go types stay apart', () => {
    const m = decode<Map<unknown, unknown>>(loadTestdata('map_any_typed').gobBytes, { wrapInterfaces: true });
    expect(m.size).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// The options' registry is copied (T8)
//
// Regression: the decoder kept DecodeOptions.registry itself, so register()
// on one decoder wrote into the caller's Map, and a second decoder built from
// the same options picked up the first one's factory.
// ---------------------------------------------------------------------------

test('register() does not write into DecodeOptions.registry', () => {
  const registry = new Map<string, (f: Record<string, unknown>) => unknown>();
  const options = { registry };
  const bytes = encode({ X: 1n }, { schema: new Schema('Point', { X: GOB_INT }) });
  const d1 = new GobDecoder(bytes, options);
  d1.register('Point', () => 'from d1');
  expect(registry.size).toBe(0);
  expect(d1.decode<string>()).toBe('from d1');
  expect(new GobDecoder(bytes, options).decode<unknown>()).not.toBe('from d1');
  // Entries the options had are used.
  registry.set('Point', () => 'from options');
  expect(new GobDecoder(bytes, options).decode<string>()).toBe('from options');
});
