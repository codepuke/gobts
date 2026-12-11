// Interface values on the wire, both directions. The Go side is covered by the
// iface_* fixtures (decoded by the parametric test in decoder.test.ts) and by
// go_verify (goVerify.test.ts); this file checks what those cannot see.
//
// Regression: the decoder used to read an interface's inline type definitions
// "until the end of the message", then take the concrete value from the next
// message and decode it from a slice of exactly the advertised byte count.
// That broke on every shape encoding/gob writes for a nested interface — the
// inner definition sits inside the outer value, the byte count is advisory,
// and the enclosing value continues in the continuation message — with
// "field index 9 out of range for struct \"Outer\" (2 fields)".
import { test, expect, describe } from 'bun:test';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncodeError } from '../src/errors.ts';
import { GobObject } from '../src/types.ts';
import {
  loadTestdata, normalize, messageTypeIds,
  nestedEncoder, OuterSchema, leaf, inner, deep, bag,
} from './fixtures.ts';

const sidecarValues = (name: string): unknown[] =>
  (loadTestdata(name).expected as { values: unknown[] }).values;

function decodeAll(bytes: Uint8Array): unknown[] {
  return [...new GobDecoder(bytes)];
}

describe('decoding nested interfaces from Go', () => {
  test('the brief repro: inner definition inside the outer interface value', () => {
    const [v1, v2, v3] = decodeAll(loadTestdata('iface_nested').gobBytes) as GobObject[];
    expect(v1!.type).toBe('Outer');
    const i1 = v1!.get('I') as GobObject;
    expect(i1.type).toBe('Inner');
    expect((i1.get('J') as GobObject).type).toBe('Leaf');
    expect((i1.get('J') as GobObject).get('X')).toBe(1n);
    // The field after the interface is read from the continuation message.
    expect(v1!.get('Tail')).toBe('a');
    // Second occurrence: no definitions left to send.
    expect(((v2!.get('I') as GobObject).get('J') as GobObject).get('X')).toBe(2n);
    expect(v2!.get('Tail')).toBe('b');
    expect(v3!.get('I')).toBeNull();
    expect(v3!.get('Tail')).toBe('c');
  });

  test('factories registered by qualified name fire at every nesting level', () => {
    const dec = new GobDecoder(loadTestdata('iface_nested_3level').gobBytes);
    dec.register('main.Leaf', f => ({ leaf: f['X'] }));
    dec.register('main.Deep', f => ({ deep: f['M'] }));
    dec.decode();
    dec.decode();
    const v3 = dec.decode<GobObject>();
    expect((v3.get('I') as GobObject).get('J')).toEqual({ deep: { leaf: 5n } });
  });

  test('a top-level slice of interfaces spans two messages', () => {
    // 40 elements, but the first message ends after the first element's type
    // definition: the count may exceed the bytes left in the current message.
    const [leaves] = decodeAll(loadTestdata('iface_top_level_slice').gobBytes) as unknown[][];
    expect(leaves!.length).toBe(40);
    expect((leaves![39] as GobObject).get('X')).toBe(39n);
  });

  test('a top-level interface value (type ID 8) decodes to its concrete value', () => {
    const [v1] = decodeAll(loadTestdata('iface_top_level').gobBytes) as GobObject[];
    expect(v1!.type).toBe('Leaf');
    expect(v1!.get('X')).toBe(5n);
  });
});

describe('encoding nested interfaces', () => {
  function encodeNested(): Uint8Array {
    const enc = nestedEncoder();
    enc.encode({ I: inner(leaf(1n)), Tail: 'a' }, { schema: OuterSchema });
    enc.encode({ I: inner(leaf(2n)), Tail: 'b' }, { schema: OuterSchema });
    enc.encode({ I: null, Tail: 'c' }, { schema: OuterSchema });
    return enc.bytes();
  }

  test('decodes to the same values as the Go-generated stream', () => {
    expect(decodeAll(encodeNested()).map(normalize)).toEqual(sidecarValues('iface_nested'));
  });

  test('lays out messages as encoding/gob does', () => {
    // Go: Outer's definition; the first value up to Inner's definition; its
    // continuation, with Leaf's definition inline; then one message per value.
    // Type IDs differ (Go numbers types process-wide), so compare the signs.
    const shape = (b: Uint8Array) => messageTypeIds(b).map(Math.sign);
    expect(shape(encodeNested())).toEqual(shape(loadTestdata('iface_nested').gobBytes));
    expect(shape(encodeNested())).toEqual([-1, 1, 1, 1, 1]);
  });

  test('three levels and interfaces in collections round-trip', () => {
    const enc = nestedEncoder();
    enc.encode({ I: inner(inner(leaf(3n))), Tail: 'x' }, { schema: OuterSchema });
    enc.encode({ I: inner(inner(leaf(4n))), Tail: 'y' }, { schema: OuterSchema });
    enc.encode({ I: inner(deep(leaf(5n))), Tail: 'z' }, { schema: OuterSchema });
    enc.encode(
      { I: bag([leaf(1n), inner(leaf(2n)), null], new Map([['k', deep(leaf(3n))]])), Tail: 'c' },
      { schema: OuterSchema },
    );
    expect(decodeAll(enc.bytes()).map(normalize)).toEqual([
      ...sidecarValues('iface_nested_3level'),
      { I: { Items: [{ X: 1 }, { J: { X: 2 } }, null], ByName: { k: { M: { X: 3 } } } }, Tail: 'c' },
    ]);
  });

  test('a type is defined once per stream, however deep it was first used', () => {
    const enc = nestedEncoder();
    enc.encode({ I: inner(leaf(1n)), Tail: 'a' }, { schema: OuterSchema });
    enc.bytes();
    // Every type is known now: one value message, no definitions.
    enc.encode({ I: inner(leaf(2n)), Tail: 'b' }, { schema: OuterSchema });
    expect(messageTypeIds(enc.bytes()).filter(id => id < 0)).toEqual([]);
  });

  test('a value that fails to encode leaves the stream valid', () => {
    const enc = nestedEncoder();
    // Inner's definition is written before the unregistered type is met.
    expect(() =>
      enc.encode({ I: inner(new GobObject('main.Nope', {})), Tail: 'x' }, { schema: OuterSchema }),
    ).toThrow(GobEncodeError);
    // So it must be sent again with the next value that needs it.
    enc.encode({ I: inner(leaf(7n)), Tail: 'y' }, { schema: OuterSchema });
    expect(decodeAll(enc.bytes()).map(normalize)).toEqual([{ I: { J: { X: 7 } }, Tail: 'y' }]);
  });
});
