import { test, expect, describe } from 'bun:test';
import { GobEncoder } from '../src/encoder.ts';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncodeError } from '../src/errors.ts';
import { encode } from '../src/index.ts';
import {
  ArrayOf, Complex, GobEncoded, GobObject, MapOf, Marshaler, Schema, SemanticType, SliceOf,
  GOB_BOOL, GOB_BYTES, GOB_COMPLEX, GOB_FLOAT, GOB_INT, GOB_INTERFACE, GOB_STRING, GOB_UINT,
} from '../src/types.ts';
import { goVerifyAvailable, runGoVerify } from './fixtures.ts';

const maybeTest = goVerifyAvailable() ? test : test.skip;

/** The GobEncodeError encoding `value` with `schema` throws; fails if it throws anything else or nothing. */
function encodeError(value: unknown, schema: Schema): GobEncodeError {
  try {
    new GobEncoder().encode(value, { schema });
  } catch (e) {
    expect(e).toBeInstanceOf(GobEncodeError);
    return e as GobEncodeError;
  }
  throw new Error('encode did not throw');
}

// ---------------------------------------------------------------------------
// Values of the wrong JavaScript type (S5, T12)
//
// Regression: the encoder cast values to their slot's type unchecked, so
// JavaScript's own conversions wrote garbage: a string in a []byte field as
// zero bytes, a string in a float field as NaN, 'false' in a bool field as
// true. Others threw a raw TypeError or RangeError ({ I: 3.7 }, { F: 5n }).
// Every slot now accepts the JavaScript types its decoder produces (and a
// safe integer number for a Go int or uint), and anything else is a
// GobEncodeError naming the field, the Go type and what it got.
// ---------------------------------------------------------------------------

describe('a value of the wrong type is a GobEncodeError naming the field', () => {
  const S = new Schema('S', {
    B: GOB_BYTES, F: GOB_FLOAT, Str: GOB_STRING, Ok: GOB_BOOL, I: GOB_INT, U: GOB_UINT, C: GOB_COMPLEX,
  });
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['a string for []byte', { B: 'hello' }, 'S.B: a Go []byte needs a Uint8Array, got a string'],
    ['a string for float', { F: 'abc' }, 'S.F: a Go float needs a number, got a string'],
    ['a bigint for float', { F: 5n }, 'S.F: a Go float needs a number, got the bigint 5'],
    ['a number for string', { Str: 42 }, 'S.Str: a Go string needs a string, got the number 42'],
    ['a string for bool', { Ok: 'false' }, 'S.Ok: a Go bool needs a boolean, got a string'],
    ['a number for bool', { Ok: 1 }, 'S.Ok: a Go bool needs a boolean, got the number 1'],
    ['a fraction for int', { I: 3.7 }, 'S.I: a Go int needs a bigint or a safe integer number, got the number 3.7'],
    ['an unsafe integer for int', { I: 2 ** 53 }, 'S.I: a Go int needs a bigint or a safe integer number, got the number 9007199254740992'],
    ['a string for int', { I: '7' }, 'S.I: a Go int needs a bigint or a safe integer number, got a string'],
    ['a boolean for int', { I: true }, 'S.I: a Go int needs a bigint or a safe integer number, got the boolean true'],
    ['a bigint past int64', { I: 2n ** 63n }, 'S.I: a Go int needs a value in int64 range, got the bigint 9223372036854775808'],
    ['a negative number for uint', { U: -1 }, 'S.U: a Go uint needs a non-negative bigint or safe integer number, got the number -1'],
    ['a negative bigint for uint', { U: -1n }, 'S.U: a Go uint needs a value in uint64 range, got the bigint -1'],
    ['a number for complex', { C: 1 }, 'S.C: a Go complex needs a Complex, got the number 1'],
  ];
  for (const [label, value, message] of cases) {
    test(label, () => {
      expect(encodeError(value, S).message).toBe(message);
    });
  }

  test('values of the right types encode', () => {
    const enc = new GobEncoder();
    enc.encode({
      B: new Uint8Array([1]), F: 1.5, Str: 's', Ok: true, I: 7, U: 2n ** 64n - 1n, C: new Complex(1, 2),
    }, { schema: S });
    expect(new GobDecoder(enc.bytes()).decode<GobObject>().fields).toEqual({
      B: new Uint8Array([1]), F: 1.5, Str: 's', Ok: true, I: 7n, U: 2n ** 64n - 1n, C: new Complex(1, 2),
    });
  });
});

describe('collections, structs and nested positions', () => {
  const Point = new Schema('Point', { X: GOB_INT, Y: GOB_INT });
  const Outer = new Schema('Outer', {
    Ints: SliceOf(GOB_INT),
    Arr: ArrayOf(GOB_INT, 2),
    M: MapOf(GOB_STRING, GOB_INT),
    MK: MapOf(GOB_INT, GOB_STRING),
    P: Point,
    Ps: SliceOf(Point),
  });

  test('a string for a slice is an error, not its characters', () => {
    expect(encodeError({ Ints: 'abc' }, Outer).message).toBe('Outer.Ints: a Go slice needs an array, got a string');
  });

  test('an element of the wrong type names its index', () => {
    expect(encodeError({ Ints: [1n, 2n, 'x'] }, Outer).message)
      .toBe('Outer.Ints[2]: a Go int needs a bigint or a safe integer number, got a string');
    expect(encodeError({ Arr: [1n, null] }, Outer).message)
      .toBe('Outer.Arr[1]: a Go int needs a bigint or a safe integer number, got null');
  });

  test('a plain object for a map is an error', () => {
    expect(encodeError({ M: { a: 1n } }, Outer).message).toBe('Outer.M: a Go map needs a Map, got a plain object');
  });

  test('a map value or key of the wrong type names the key', () => {
    expect(encodeError({ MK: new Map<unknown, unknown>([[1n, 'a'], [2n, 3n]]) }, Outer).message)
      .toBe('Outer.MK[2]: a Go string needs a string, got the bigint 3');
    expect(encodeError({ MK: new Map<unknown, unknown>([[1n, 'a'], ['2', 'b']]) }, Outer).message)
      .toBe('Outer.MK[key entry 1]: a Go int needs a bigint or a safe integer number, got a string');
  });

  test('a Map or an array for a struct is an error, not an all-zero struct', () => {
    expect(encodeError({ P: new Map([['X', 1n]]) }, Outer).message)
      .toBe('Outer.P: a Go struct Point needs a GobObject or a plain object, got a Map');
    expect(encodeError({ P: [1n, 2n] }, Outer).message)
      .toBe('Outer.P: a Go struct Point needs a GobObject or a plain object, got an array');
    expect(encodeError({ X: 1n }, new Schema('W', { P: Point, D: Point })).message).toContain('has no field "X"');
    expect(() => new GobEncoder().encode(new Date(), { schema: Point })).toThrow('a Go struct Point needs a GobObject or a plain object, got a Date');
  });

  test('nested positions join', () => {
    expect(encodeError({ Ps: [{ X: 1n }, { X: 1n, Y: 'y' }] }, Outer).message)
      .toBe('Outer.Ps[1] > Point.Y: a Go int needs a bigint or a safe integer number, got a string');
  });

  test('a null element of a slice of structs is an error (Go cannot send a nil element)', () => {
    expect(encodeError({ Ps: [null] }, Outer).message)
      .toBe('Outer.Ps[0]: a Go struct Point needs a GobObject or a plain object, got null');
  });

  test('top-level collections name the position too', () => {
    expect(() => encode([1n, 'b'])).toThrow('[1]: a Go int needs a bigint or a safe integer number, got a string');
    expect(() => encode(new Map<string, unknown>([['a', 1n], ['b', 'x']])))
      .toThrow('[entry 1]: a Go int needs a bigint or a safe integer number, got a string');
  });
});

describe('keys a struct type does not have (S5 JUDGE: rejected)', () => {
  const Point = new Schema('Point', { X: GOB_INT, Y: GOB_INT });

  test('a plain object with a misspelt field is an error naming the key and the schema', () => {
    expect(encodeError({ X: 1n, y: 2n }, Point).message).toBe('struct type Point has no field "y" (its fields: X, Y)');
  });

  test('a GobObject with a field its schema lacks is an error', () => {
    const obj = new GobObject('Point', { X: 1n, Z: 3n }, Point);
    expect(() => new GobEncoder().encode(obj)).toThrow('struct type Point has no field "Z" (its fields: X, Y)');
  });

  test('a nested struct names where it is', () => {
    const Line = new Schema('Line', { A: Point, B: Point });
    expect(encodeError({ A: { X: 1n }, B: { X: 1n, Q: 0n } }, Line).message)
      .toBe('Line.B: struct type Point has no field "Q" (its fields: X, Y)');
  });
});

describe('errors from user code while encoding become GobEncodeErrors', () => {
  test('a SemanticType whose encode throws', () => {
    const Status = SemanticType<string>({
      wire: GOB_INT,
      encode: s => { throw new TypeError(`no status ${s}`); },
      decode: w => String(w),
      zero: '',
    });
    const S = new Schema('S', { St: Status });
    const err = encodeError({ St: 'odd' }, S);
    expect(err.message).toBe("S.St: a SemanticType's encode threw for a string: TypeError: no status odd");
    expect(err.cause).toBeInstanceOf(TypeError);
  });

  test('a getter that throws', () => {
    const value = { get X(): bigint { throw new Error('boom'); } };
    const err = encodeError(value, new Schema('P', { X: GOB_INT }));
    expect(err.message).toBe('P.X: Error: boom');
    expect((err.cause as Error).message).toBe('boom');
  });

  test('a codec that returns something other than bytes', () => {
    const codec = { kind: 'binary' as const, encode: () => 'nope' as unknown as Uint8Array, decode: () => 0 };
    const enc = new GobEncoder({ codecs: { T: codec } });
    expect(() => enc.encode({ T: 1 }, { schema: new Schema('S', { T: Marshaler('T', 'binary') }) }))
      .toThrow('S.T: the codec for marshaler type "T" returned a string, not a Uint8Array');
  });

  test('the encoder is usable after any of these', () => {
    const P = new Schema('P', { X: GOB_INT });
    const enc = new GobEncoder();
    expect(() => enc.encode({ X: 'x' }, { schema: P })).toThrow(GobEncodeError);
    enc.encode({ X: 1n }, { schema: P });
    expect(new GobDecoder(enc.bytes()).decode<GobObject>().get('X')).toBe(1n);
  });
});

describe('values in interface slots name what they are (T11)', () => {
  const Box = new Schema('Box', { V: GOB_INTERFACE });
  const cases: Array<[string, unknown, string]> = [
    ['a GobEncoded', new GobEncoded('Time', new Uint8Array([1]), 'gob'), 'a GobEncoded of type "Time"'],
    ['a Date', new Date(0), 'a Date'],
    ['an array', [1n], 'an array'],
    ['a Map', new Map(), 'a Map'],
    ['a bigint', 42n, 'the bigint 42'],
    ['a string', 's', 'a string'],
    ['a plain object', { X: 1n }, 'a plain object'],
  ];
  for (const [label, value, what] of cases) {
    test(label, () => {
      const message = encodeError({ V: value }, Box).message;
      expect(message).toStartWith(`Box.V: interface field: cannot encode ${what} as an interface value without its Go type`);
      expect(message).toContain('GobInterface');
      expect(message).toContain('wrapInterfaces');
    });
  }

  test('a plain object is pointed at GobObject too', () => {
    expect(encodeError({ V: { X: 1n } }, Box).message).toContain('or make it a GobObject with a schema');
    expect(encodeError({ V: 1n }, Box).message).not.toContain('GobObject');
  });
});

maybeTest('Go reads safe integer numbers in int fields', async () => {
  const Mixed = new Schema('MixedStruct', { Name: GOB_STRING, Age: GOB_INT, Score: GOB_FLOAT, Active: GOB_BOOL });
  const enc = new GobEncoder();
  enc.encode({ Name: 'Alice', Age: 30, Score: 9.5, Active: true }, { schema: Mixed });
  expect(await runGoVerify('struct_mixed', enc.bytes())).toEqual({ Name: 'Alice', Age: 30, Score: 9.5, Active: true });
});
