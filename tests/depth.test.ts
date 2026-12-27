import { test, expect, describe } from 'bun:test';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { GobEncoder, type EncodeOptions } from '../src/encoder.ts';
import { DEFAULT_MAX_DEPTH, GobDecoder } from '../src/decoder.ts';
import { GobDecodeError, GobEncodeError } from '../src/errors.ts';
import { encode } from '../src/index.ts';
import {
  GobEncoded, GobInterface, GobObject, MapOf, Marshaler, Schema, SliceOf,
  GOB_INT, GOB_INTERFACE, GOB_STRING,
  type FieldMap, type GobFieldType, type SchemaRef, type SliceField,
} from '../src/types.ts';

// ---------------------------------------------------------------------------
// Encoder nesting depth (S4, T10)
//
// Regression: the encoder recursed without limit, so a deep value overflowed
// the stack with a raw RangeError (under Node at 2,000 levels of a linked
// list), and wrote values deeper than its own decoder's maxDepth accepts.
// The encoder now counts levels exactly as the decoder does, refuses values
// past EncodeOptions.maxDepth (default DEFAULT_MAX_DEPTH, the decoder's),
// and reports any remaining stack exhaustion as a GobEncodeError.
// ---------------------------------------------------------------------------

const Box = new Schema('Box', { V: GOB_INTERFACE });
interface NodeFields extends FieldMap { V: typeof GOB_INT; Next: SchemaRef<Schema<NodeFields>> }
const Node: Schema<NodeFields> = new Schema('Node', { V: GOB_INT, Next: Schema.ref(() => Node) });
const S: SliceField = SliceOf(() => S);
const Mixed = new Schema('Mixed', { M: MapOf(GOB_STRING, SliceOf(GOB_INTERFACE)), T: Marshaler('T', 'binary') });

/** A value of each shape nesting `n` levels deep, and the options to encode it with. */
const shapes: Record<string, (n: number) => [unknown, EncodeOptions?]> = {
  // Each Box's V is an interface value: one level each, the last holding an int.
  'interface chain': n => {
    if (n === 0) return [new GobObject('Box', {}, Box)];
    let v: unknown = new GobInterface('int', GOB_INT, 1n);
    for (let i = 1; i < n; i++) v = new GobObject('Box', { V: v }, Box, 'main.Box');
    return [new GobObject('Box', { V: v }, Box)];
  },
  'pointer chain': n => {
    let v: unknown = null;
    for (let i = 0; i < n; i++) v = { V: BigInt(i), Next: v };
    return [v ?? { V: 0n }, { schema: Node }];
  },
  'type S []S': n => {
    let v: unknown[] = [];
    for (let i = 1; i < n; i++) v = [v];
    return [v, { elemType: S }];
  },
  'top-level interface': n => {
    let v: unknown = null;
    for (let i = 1; i < n; i++) v = new GobInterface('[]interface {}', SliceOf(GOB_INTERFACE), [v]);
    return [n === 0 ? 1n : v];
  },
  'maps, slices, interfaces and a marshaler': n => {
    let v: unknown = { T: new GobEncoded('T', new Uint8Array([1]), 'binary') };
    for (let i = 0; i < n; i++) v = { M: new Map([['k', [new GobInterface('main.Mixed', Mixed, v)]]]) };
    return [v, { schema: Mixed }];
  },
};

const encodes = (value: unknown, options: EncodeOptions | undefined, maxDepth: number): Uint8Array | undefined => {
  try {
    const enc = new GobEncoder({ maxDepth });
    enc.encode(value, options);
    return enc.bytes();
  } catch (e) {
    expect(e).toBeInstanceOf(GobEncodeError);
    expect((e as Error).message).toContain(`value nests deeper than maxDepth (${maxDepth})`);
    return undefined;
  }
};

const decodes = (bytes: Uint8Array, maxDepth: number): boolean => {
  try {
    new GobDecoder(bytes, { maxDepth }).decode();
    return true;
  } catch (e) {
    expect(e).toBeInstanceOf(GobDecodeError);
    return false;
  }
};

describe('the encoder counts nesting as the decoder does', () => {
  for (const [name, shape] of Object.entries(shapes)) {
    test(name, () => {
      for (let limit = 1; limit <= 5; limit++) {
        for (let n = 0; n <= 3 * limit + 3; n++) {
          const [value, options] = shape(n);
          const bytes = encodes(value, options, 1000)!;
          expect({ n, limit, encodes: encodes(value, options, limit) !== undefined })
            .toEqual({ n, limit, encodes: decodes(bytes, limit) });
        }
      }
    });
  }
});

describe('the default limit', () => {
  const [atLimit] = shapes['interface chain']!(DEFAULT_MAX_DEPTH);
  const [overLimit] = shapes['interface chain']!(DEFAULT_MAX_DEPTH + 1);

  test('a value at the limit encodes and decodes; one level more is refused both ways', () => {
    expect(new GobDecoder(encode(atLimit)).decode()).toBeInstanceOf(GobObject);
    expect(() => encode(overLimit)).toThrow(`value nests deeper than maxDepth (${DEFAULT_MAX_DEPTH})`);
    const deeper = encode(overLimit, { maxDepth: DEFAULT_MAX_DEPTH + 1 });
    expect(() => new GobDecoder(deeper).decode()).toThrow(GobDecodeError);
    expect(new GobDecoder(deeper, { maxDepth: DEFAULT_MAX_DEPTH + 1 }).decode()).toBeInstanceOf(GobObject);
  });

  test('the error names where, shortened in the middle', () => {
    let message = '';
    try {
      encode(overLimit);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toStartWith('Box.V > Box.V');
    expect(message).toContain(`> (${DEFAULT_MAX_DEPTH + 1 - 16} more) >`);
    expect(message.length).toBeLessThan(400);
  });

  const node = spawnSync('node', ['--version'], { encoding: 'utf8' });
  (node.status === 0 ? test : test.skip)('under Node with its default stack', () => {
    const run = spawnSync('node', [join(import.meta.dir, 'node', 'deep_interface.mjs'), join(import.meta.dir, '..', 'src', 'index.ts')], {
      encoding: 'utf8',
    });
    expect(run.stderr).not.toContain('Error');
    expect(JSON.parse(run.stdout)).toEqual({ depth: DEFAULT_MAX_DEPTH, over: 'GobEncodeError' });
  });
});

describe('maxDepth', () => {
  test('must be a positive integer', () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity, '3' as unknown as number]) {
      expect(() => new GobEncoder({ maxDepth: bad })).toThrow(RangeError);
      expect(() => encode(1n, { maxDepth: bad })).toThrow(RangeError);
    }
  });
});

describe('stack exhaustion is a GobEncodeError', () => {
  test('in a value walk', () => {
    const [deep] = shapes['interface chain']!(200_000);
    const enc = new GobEncoder({ maxDepth: 1_000_000_000 });
    expect(() => enc.encode(deep)).toThrow(/^encoding exhausted the JavaScript call stack/);
    // The encoder is usable afterwards.
    enc.encode(1n);
    expect(new GobDecoder(enc.bytes()).decode<bigint>()).toBe(1n);
  });

  test('in a type walk', () => {
    let t: GobFieldType = GOB_INT;
    for (let i = 0; i < 200_000; i++) t = SliceOf(t);
    const enc = new GobEncoder();
    expect(() => enc.encode([], { elemType: t })).toThrow(/^encoding exhausted the JavaScript call stack/);
    enc.encode('ok');
    expect(new GobDecoder(enc.bytes()).decode<string>()).toBe("ok");
  });
});
