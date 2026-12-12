import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncoder } from '../src/encoder.ts';
import { GobEncodeError } from '../src/errors.ts';
import { decode, encode } from '../src/index.ts';
import {
  ArrayOf, GobInterface, GobObject, MapOf, Schema, SliceOf,
  GOB_INT, GOB_INTERFACE, GOB_STRING,
} from '../src/types.ts';
import { goVerifyAvailable, loadTestdata, runGoVerify } from './fixtures.ts';

const maybeTest = goVerifyAvailable() ? test : test.skip;

// Go always sends a [N]T field, all-zero included, so the wire omits one only
// for a nil *[N]T. The decoder filled an absent array field with [], which
// re-encodes as an array of 0 elements: Go rejects that for any N > 0 ("length
// mismatch in decodeArray"). An absent array field is null now, like an absent
// struct field, and null re-encodes as the nil pointer it came from. The
// encoder checks every array's length.

// type ArrPtr struct { A *[3]int; B int }; type ArrVal struct { A [3]int; B int }
const ArrPtr = new Schema('ArrPtr', { A: ArrayOf(GOB_INT, 3), B: GOB_INT });
const ArrVal = new Schema('ArrVal', { A: ArrayOf(GOB_INT, 3), B: GOB_INT });

describe('array fields from Go', () => {
  const { gobBytes, expected } = loadTestdata('struct_array_fields');
  const goValues = (expected as { values: unknown[] }).values;

  test('an absent array field is null; a sent all-zero one is N zeros', () => {
    const [nilPtr, zeroPtr, zeroVal] = [...new GobDecoder(gobBytes)] as GobObject[];
    expect(nilPtr!.get('A')).toBeNull();
    expect(nilPtr!.get('B')).toBe(7n);
    expect(zeroPtr!.get('A')).toEqual([0n, 0n, 0n]);
    expect(zeroVal!.get('A')).toEqual([0n, 0n, 0n]);
  });

  test('the decoded schema keeps the array type', () => {
    const v = new GobDecoder(gobBytes).decode<GobObject>();
    const a = v.schema!.fields[0]![1];
    expect(a.kind).toBe('array');
    expect(a.kind === 'array' && a.length).toBe(3);
  });

  maybeTest('decoded values re-encode, and Go reads a nil pointer, a zero array and a zero array', async () => {
    const enc = new GobEncoder();
    for (const v of new GobDecoder(gobBytes)) enc.encode(v);
    expect(await runGoVerify('array_fields', enc.bytes())).toEqual(goValues);
  });

  maybeTest('a null array field from a schema is a nil pointer in Go', async () => {
    const enc = new GobEncoder();
    enc.encode({ A: null, B: 7n }, { schema: ArrPtr });
    enc.encode({ A: [0n, 0n, 0n], B: 7n }, { schema: ArrPtr });
    enc.encode({ A: [0n, 0n, 0n], B: 7n }, { schema: ArrVal });
    expect(await runGoVerify('array_fields', enc.bytes())).toEqual(goValues);
  });

  test('a null array field is omitted, and decodes as null again', () => {
    const v = decode<GobObject>(encode({ A: null, B: 7n }, { schema: ArrPtr }));
    expect(v.get('A')).toBeNull();
    // An all-zero array is sent: Go sends array fields even when zero.
    expect(decode<GobObject>(encode({ A: [0n, 0n, 0n], B: 0n }, { schema: ArrVal })).get('A')).toEqual([0n, 0n, 0n]);
  });
});

describe('the encoder checks array lengths', () => {
  const Pair = ArrayOf(GOB_INT, 2);

  /** The message of the GobEncodeError `fn` throws. */
  function encodeError(fn: () => void): string {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(GobEncodeError);
      return (e as Error).message;
    }
    throw new Error('no error thrown');
  }

  test('in a field, [] and too few or too many elements are errors naming both counts', () => {
    expect(encodeError(() => encode({ A: [], B: 1n }, { schema: ArrVal }))).toContain('exactly 3 elements, its type\'s length, got 0');
    expect(encodeError(() => encode({ A: [1n], B: 1n }, { schema: ArrVal }))).toContain('got 1');
    expect(encodeError(() => encode({ A: [1n, 2n, 3n, 4n], B: 1n }, { schema: ArrVal }))).toContain('got 4');
  });

  test('as a slice element, a map key and a map value', () => {
    const Elems = new Schema('Elems', { S: SliceOf(Pair) });
    expect(() => encode({ S: [[1n, 2n], [1n]] }, { schema: Elems })).toThrow(GobEncodeError);
    const Keys = new Schema('Keys', { M: MapOf(Pair, GOB_STRING) });
    expect(() => encode({ M: new Map([[[1n, 2n, 3n], 'x']]) }, { schema: Keys })).toThrow(GobEncodeError);
    const Vals = new Schema('Vals', { M: MapOf(GOB_STRING, Pair) });
    expect(() => encode({ M: new Map([['x', []]]) }, { schema: Vals })).toThrow(GobEncodeError);
  });

  test('at the top level, with arrayLength', () => {
    expect(encodeError(() => encode([1n, 2n], { elemType: GOB_INT, arrayLength: 3 }))).toContain('exactly 3 elements');
    expect(decode<bigint[]>(encode([1n, 2n, 3n], { elemType: GOB_INT, arrayLength: 3 }))).toEqual([1n, 2n, 3n]);
  });

  test('as an interface value', () => {
    const Box = new Schema('Box', { V: GOB_INTERFACE });
    expect(() => encode({ V: new GobInterface('[2]int', Pair, [1n]) }, { schema: Box })).toThrow(GobEncodeError);
  });

  test('a failed value leaves the stream as it was', () => {
    const enc = new GobEncoder();
    expect(() => enc.encode({ A: [1n], B: 1n }, { schema: ArrVal })).toThrow(GobEncodeError);
    enc.encode({ A: [1n, 2n, 3n], B: 1n }, { schema: ArrVal });
    expect(decode<GobObject>(enc.bytes()).get('A')).toEqual([1n, 2n, 3n]);
  });
});
