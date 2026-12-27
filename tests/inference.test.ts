import { test, expect, describe } from 'bun:test';
import { decode, encode } from '../src/index.ts';
import { GobEncodeError } from '../src/errors.ts';
import { GobInterface, GOB_INT } from '../src/types.ts';
import { goVerifyAvailable, loadTestdata, runGoVerify } from './fixtures.ts';

const maybeTest = goVerifyAvailable() ? test : test.skip;
const wrap = { wrapInterfaces: true } as const;

// ---------------------------------------------------------------------------
// Top-level inference with nil entries, and a top-level nil interface (S6, T6)
//
// Regression: encode() inferred a top-level collection's element, key and
// value types from the first entry alone, so a decoded []any{nil, 1},
// map[string]any{"a": nil} or map[any]int{nil: 1} did not re-encode
// ("cannot infer field type for object"), and whether Go's
// map[any]int{nil: 1, "a": 2} did depended on Go's random map order. A
// position holding null or a GobInterface anywhere is now an interface.
// encode(null) writes a top-level nil interface, as Go's Encode(&x) does.
// ---------------------------------------------------------------------------

describe('collections of interfaces with nil entries re-encode with no options', () => {
  maybeTest('[]any{nil, 1}', async () => {
    const v = decode(loadTestdata('slice_any_nil_first').gobBytes, wrap);
    expect(await runGoVerify('iface_slice_stream', encode(v))).toEqual([[null, 1]]);
  });

  maybeTest('map[string]any{"a": nil}', async () => {
    const v = decode(loadTestdata('map_string_any_nil').gobBytes, wrap);
    expect(await runGoVerify('map_string_any', encode(v))).toEqual({ a: null });
  });

  maybeTest('map[any]int{nil: 1, "a": 2}, in either order Go writes it', async () => {
    const want = [{ key: null, value: 1 }, { key: 'a', value: 2 }];
    for (const name of ['map_nil_key', 'map_nil_key_last']) {
      const v = decode<Map<unknown, unknown>>(loadTestdata(name).gobBytes, wrap);
      expect(await runGoVerify('map_any_int', encode(v))).toEqual(want);
    }
  });

  test('a null anywhere makes the position an interface, not just first', () => {
    const m = new Map<unknown, unknown>([[new GobInterface('int', GOB_INT, 1n), 'x'], [null, 'y']]);
    expect([...decode<Map<unknown, string>>(encode(m))]).toEqual([[1n, 'x'], [null, 'y']]);
    expect(decode<unknown[]>(encode([new GobInterface('int', GOB_INT, 7n), null]))).toEqual([7n, null]);
  });

  test('a bare value next to a null still needs wrapping', () => {
    const v = decode(loadTestdata('slice_any_nil_first').gobBytes); // [null, 1n], unwrapped
    expect(() => encode(v)).toThrow(/\[1\]: interface field: cannot encode the bigint 1 as an interface value without its Go type/);
  });

  test('an empty collection still needs explicit types', () => {
    expect(() => encode([])).toThrow('cannot infer the element type of an empty array: pass elemType');
    expect(() => encode(new Map())).toThrow('cannot infer the key type of an empty Map: pass keyType and elemType');
  });

  test('an element of no gob type is named, null included', () => {
    expect(() => encode([{ X: 1n }])).toThrow('cannot infer the element type from a plain object: pass elemType');
  });
});

describe('a top-level nil interface', () => {
  const goBytes = loadTestdata('iface_nil_top_level').gobBytes;

  test("encode(null) writes what Go's Encode(&x) writes for a nil any", () => {
    expect([...encode(null)]).toEqual([0x03, 0x10, 0x00, 0x00]);
    expect(encode(null)).toEqual(new Uint8Array(goBytes));
    expect(decode(goBytes)).toBeNull();
  });

  maybeTest('Go decodes it into an any as nil', async () => {
    expect(await runGoVerify('iface_any_stream', encode(null))).toEqual([null]);
  });

  test('undefined is still an error', () => {
    expect(() => encode(undefined)).toThrow(GobEncodeError);
  });
});
