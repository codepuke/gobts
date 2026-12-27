import { test, expect, describe } from 'bun:test';
import { GobEncoder } from '../src/encoder.ts';
import { GobDecoder } from '../src/decoder.ts';
import { GobObject, MapOf, Schema, SliceOf, GOB_INT, GOB_STRING } from '../src/types.ts';
import { goVerifyAvailable, loadTestdata, messageTypeIds, runGoVerify } from './fixtures.ts';

const maybeTest = goVerifyAvailable() ? test : test.skip;

// Go: type HasMap struct { M, N map[string]int; X int }
const HasMap = new Schema('HasMap', { M: MapOf(GOB_STRING, GOB_INT), N: MapOf(GOB_STRING, GOB_INT), X: GOB_INT });

// ---------------------------------------------------------------------------
// Empty maps (S2, T2)
//
// Regression: the encoder omitted an empty Map field, as if it were nil.
// Go sends a non-nil empty map on purpose (encode.go: "the receiver might
// want to use the map"), and a Go receiver that writes to the nil map it
// then gets panics. An empty Map is now sent with count 0; only null or
// undefined is omitted. An absent map field still decodes to an empty Map,
// the safe direction: a Go nil map comes back non-nil.
// ---------------------------------------------------------------------------

describe('empty maps', () => {
  test('an empty Map field is sent, a null one omitted', () => {
    const encoded = (v: Record<string, unknown>): Uint8Array => {
      const enc = new GobEncoder();
      enc.encode(v, { schema: HasMap });
      return enc.bytes();
    };
    const none = encoded({ X: 1n });
    expect(encoded({ N: null, X: 1n })).toEqual(none);
    // M's delta (1) and count (0): two bytes more, and one more in the length.
    const empty = encoded({ M: new Map(), N: null, X: 1n });
    expect(empty.length).toBe(none.length + 2);
    expect([...empty.subarray(-5)]).toEqual([1, 0, 2, 2, 0]);
  });

  maybeTest('Go reads an empty Map as a non-nil empty map, and null as nil', async () => {
    const enc = new GobEncoder();
    enc.encode({ M: new Map(), N: null, X: 1n }, { schema: HasMap });
    expect(await runGoVerify('has_map', enc.bytes())).toEqual([{ M: {}, MNil: false, N: null, NNil: true, X: 1 }]);
  });

  maybeTest('Go -> gobts -> Go keeps an empty map non-nil, and a nil one becomes empty', async () => {
    const v = new GobDecoder(loadTestdata('struct_empty_map').gobBytes).decode<GobObject>();
    expect(v.get('M')).toEqual(new Map());
    expect(v.get('N')).toEqual(new Map());
    const enc = new GobEncoder();
    enc.encode(v);
    expect(await runGoVerify('has_map', enc.bytes())).toEqual([{ M: {}, MNil: false, N: {}, NNil: false, X: 1 }]);
  });

  test('an empty array in a slice field is still omitted, as Go omits an empty slice', () => {
    const S = new Schema('S', { L: SliceOf(GOB_INT), X: GOB_INT });
    const withEmpty = new GobEncoder();
    withEmpty.encode({ L: [], X: 1n }, { schema: S });
    const without = new GobEncoder();
    without.encode({ X: 1n }, { schema: S });
    expect(withEmpty.bytes()).toEqual(without.bytes());
  });
});
