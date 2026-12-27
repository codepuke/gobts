import { test, expect, describe } from 'bun:test';
import { GobEncoder } from '../src/encoder.ts';
import { GobDecoder } from '../src/decoder.ts';
import { GobEncodeError } from '../src/errors.ts';
import {
  ArrayOf, GobInterface, GobObject, MapOf, Schema, SliceOf,
  GOB_INT, GOB_INTERFACE, GOB_STRING,
  type ArrayField, type FieldMap, type SchemaRef,
} from '../src/types.ts';
import { goVerifyAvailable, loadTestdata, messageTypeIds, normalize, runGoVerify } from './fixtures.ts';

const maybeTest = goVerifyAvailable() ? test : test.skip;

// ---------------------------------------------------------------------------
// Struct type identity (S1, T3)
//
// Regression: the encoder keyed struct types by schema name, so two Go types
// of one bare name (a.Pair{X, Y} and b.Pair{Y, X}, which gob sends as "Pair"
// both) shared the first one's type ID and definition, and the second one's
// values were written against the wrong fields: Go swapped or zeroed them,
// or refused the stream. Struct types now share an ID exactly when their
// definitions are identical; collections are keyed by their element types'
// IDs.
// ---------------------------------------------------------------------------

const A_POINT = 'gobts/tests/samename/a.Point';
const B_POINT = 'gobts/tests/samename/b.Point';
const C_POINT = 'gobts/tests/samename/c.Point';

/** Every value of a fixture, decoded with the default options. */
function decodeAll(name: string): unknown[] {
  return [...new GobDecoder(loadTestdata(name).gobBytes)];
}

/** The values encoded with one encoder, each as it is. */
function encodeAll(values: readonly unknown[], enc = new GobEncoder()): Uint8Array {
  for (const v of values) enc.encode(v);
  return enc.bytes();
}

/** The number of type definitions in a stream. */
function definitions(stream: Uint8Array): number {
  return messageTypeIds(stream).filter(id => id < 0).length;
}

/** The fixture's sidecar values. */
function sidecarValues(name: string): unknown[] {
  return (loadTestdata(name).expected as { values: unknown[] }).values;
}

describe('same-named struct types from Go keep their own type IDs', () => {
  for (const name of ['samename_pair', 'samename_fields', 'samename_stream']) {
    maybeTest(`${name}: Go -> gobts -> Go`, async () => {
      const bytes = encodeAll(decodeAll(name));
      expect(await runGoVerify(name, bytes)).toEqual(sidecarValues(name));
    });
  }

  maybeTest('samename_iface: Go -> gobts -> Go keeps each Go type', async () => {
    const bytes = encodeAll(decodeAll('samename_iface'));
    expect(await runGoVerify('samename_iface', bytes)).toEqual([
      { type: 'a.Point', value: { X: 7 } },
      { type: 'b.Point', value: { Name: 'seven' } },
    ]);
  });

  test('a decoded stream re-encodes to values equal to the decoded ones', () => {
    for (const name of ['samename_pair', 'samename_fields', 'samename_stream', 'samename_iface']) {
      const values = decodeAll(name);
      const again = [...new GobDecoder(encodeAll(values))];
      expect(again.map(normalize)).toEqual(values.map(normalize));
    }
  });
});

describe('same-named schemas built in TypeScript', () => {
  const APair = new Schema('Pair', { X: GOB_INT, Y: GOB_INT });
  const BPair = new Schema('Pair', { Y: GOB_INT, X: GOB_INT });
  const SamePair = new Schema('SamePair', { A: APair, B: BPair });

  test('fields in another order are another type', () => {
    const enc = new GobEncoder();
    enc.encode({ A: { X: 1n, Y: 2n }, B: { Y: 3n, X: 4n } }, { schema: SamePair });
    const v = new GobDecoder(enc.bytes()).decode<GobObject>();
    expect(normalize(v)).toEqual({ A: { X: 1, Y: 2 }, B: { Y: 3, X: 4 } });
    expect((v.get('B') as GobObject).keys()).toEqual(['Y', 'X']);
  });

  maybeTest('Go reads them as a.Pair and b.Pair', async () => {
    const enc = new GobEncoder();
    enc.encode({ A: { X: 1n, Y: 2n }, B: { Y: 3n, X: 4n } }, { schema: SamePair });
    expect(await runGoVerify('samename_pair', enc.bytes())).toEqual([{ A: { X: 1, Y: 2 }, B: { Y: 3, X: 4 } }]);
  });

  maybeTest('register() holds one name per type, so same-named types keep their Go names', async () => {
    const APoint = new Schema('Point', { X: GOB_INT });
    const BPoint = new Schema('Point', { Name: GOB_STRING });
    const Box = new Schema('Box', { V: GOB_INTERFACE });
    const enc = new GobEncoder();
    enc.register(A_POINT, APoint);
    enc.register(B_POINT, BPoint);
    enc.encode({ V: new GobObject('Point', { X: 7n }, APoint) }, { schema: Box });
    enc.encode({ V: new GobObject('Point', { Name: 'seven' }, BPoint) }, { schema: Box });
    expect(await runGoVerify('samename_iface', enc.bytes())).toEqual([
      { type: 'a.Point', value: { X: 7 } },
      { type: 'b.Point', value: { Name: 'seven' } },
    ]);
  });

  test('a GobObject with no schema takes a registration by type name only when one schema has that name', () => {
    const Box = new Schema('Box', { V: GOB_INTERFACE });
    const enc = new GobEncoder();
    enc.register(A_POINT, new Schema('Point', { X: GOB_INT }));
    enc.encode({ V: new GobObject('Point', { X: 7n }) }, { schema: Box });
    expect((new GobDecoder(enc.bytes()).decode<GobObject>().get('V') as GobObject).goName).toBe(A_POINT);

    enc.register(B_POINT, new Schema('Point', { Name: GOB_STRING }));
    expect(() => enc.encode({ V: new GobObject('Point', { X: 7n }) }, { schema: Box }))
      .toThrow(/2 registered schemas are named "Point".*pass the GobObject a schema or a goName/);
  });

  test('a GobObject whose schema differs from the registered one does not take its name', () => {
    const Box = new Schema('Box', { V: GOB_INTERFACE });
    const enc = new GobEncoder();
    enc.register(A_POINT, new Schema('Point', { X: GOB_INT }));
    const Wide = new Schema('Point', { X: GOB_INT, Y: GOB_INT });
    enc.encode({ V: new GobObject('Point', { X: 1n }, Wide) }, { schema: Box });
    expect((new GobDecoder(enc.bytes()).decode<GobObject>().get('V') as GobObject).goName).toBe('Point');
  });
});

describe('identical definitions share a type ID', () => {
  const twin = (): Schema => new Schema('Point', { X: GOB_INT });

  maybeTest('two equal schemas (a.Point and c.Point) share one definition, and Go reads both', async () => {
    const APoint = twin();
    const CPoint = twin();
    const Twins = new Schema('Twins', { A: APoint, C: CPoint, M: MapOf(APoint, CPoint) });
    const enc = new GobEncoder();
    enc.encode({ A: { X: 1n }, C: { X: 2n }, M: new Map([[{ X: 3n }, { X: 4n }]]) }, { schema: Twins });
    const bytes = enc.bytes();
    // Twins, Point and map[Point]Point.
    expect(definitions(bytes)).toBe(3);
    expect(await runGoVerify('twins', bytes)).toEqual([
      { A: { X: 1 }, C: { X: 2 }, M: [{ key: { X: 3 }, value: { X: 4 } }] },
    ]);
  });

  maybeTest('one type ID under two interface names', async () => {
    const Box = new Schema('Box', { V: GOB_INTERFACE });
    const enc = new GobEncoder();
    enc.encode({ V: new GobInterface(A_POINT, twin(), { X: 1n }) }, { schema: Box });
    enc.encode({ V: new GobInterface(C_POINT, twin(), { X: 2n }) }, { schema: Box });
    const bytes = enc.bytes();
    // The decoder describes each type ID once, so one descriptor means one ID.
    const [b1, b2] = [...new GobDecoder(bytes, { wrapInterfaces: true })] as GobObject[];
    expect((b1!.get('V') as GobInterface).type).toBe((b2!.get('V') as GobInterface).type);
    expect(await runGoVerify('samename_iface', bytes)).toEqual([
      { type: 'a.Point', value: { X: 1 } },
      { type: 'c.Point', value: { X: 2 } },
    ]);
  });

  maybeTest('a map field whose key and value are two equal schemas reaches its type through one ID', async () => {
    const Point = (): Schema => new Schema('Point', { X: GOB_INT, Y: GOB_INT });
    const PointMap = new Schema('PointMap', { M: MapOf(Point(), Point()) });
    const enc = new GobEncoder();
    enc.encode({ M: new Map([[{ X: 1n, Y: 2n }, { X: 3n, Y: 4n }]]) }, { schema: PointMap });
    expect(await runGoVerify('point_map', enc.bytes())).toEqual([{ key: { X: 1, Y: 2 }, value: { X: 3, Y: 4 } }]);
  });

  maybeTest('equal recursive schemas built twice share one ID', async () => {
    interface NodeFields extends FieldMap { V: typeof GOB_INT; Next: SchemaRef<Schema<NodeFields>> }
    const node = (): Schema<NodeFields> => {
      const N: Schema<NodeFields> = new Schema('Node', { V: GOB_INT, Next: Schema.ref(() => N) });
      return N;
    };
    const Nodes = new Schema('Nodes', { A: node(), B: node() });
    const enc = new GobEncoder();
    enc.encode({ A: { V: 1n, Next: { V: 2n, Next: null } }, B: { V: 3n, Next: null } }, { schema: Nodes });
    const bytes = enc.bytes();
    expect(definitions(bytes)).toBe(2); // Nodes and Node
    expect(await runGoVerify('nodes', bytes)).toEqual({
      A: { V: 1, Next: { V: 2, Next: null } },
      B: { V: 3, Next: null },
    });
  });

  test('equal unnamed schemas share one ID', () => {
    const Holder = new Schema('Holder', { A: new Schema('', { X: GOB_INT }), B: new Schema('', { X: GOB_INT }) });
    const enc = new GobEncoder();
    enc.encode({ A: { X: 1n }, B: { X: 2n } }, { schema: Holder });
    expect(definitions(enc.bytes())).toBe(2);
  });

  test('schemas of one name with other field types are distinct', () => {
    const Holder = new Schema('Holder', {
      A: new Schema('P', { X: GOB_INT }),
      B: new Schema('P', { X: GOB_STRING }),
      C: new Schema('P', { X: SliceOf(GOB_INT) }),
      D: new Schema('P', { X: SliceOf(GOB_STRING) }),
    });
    const enc = new GobEncoder();
    enc.encode({ A: { X: 1n }, B: { X: 'b' }, C: { X: [3n] }, D: { X: ['d'] } }, { schema: Holder });
    const bytes = enc.bytes();
    expect(definitions(bytes)).toBe(7); // Holder, four P, []int, []string
    expect(normalize(new GobDecoder(bytes).decode())).toEqual({ A: { X: 1 }, B: { X: 'b' }, C: { X: [3] }, D: { X: ['d'] } });
  });
});

describe('self-referential collections reached through two descriptors (T3)', () => {
  // Go: type SA [2][]SA; type WSA struct{ G, F []SA }
  const SA: ArrayField = ArrayOf(() => SliceOf(SA), 2);
  const sa = [[], [[[], []]]];

  for (const [label, fields] of [
    ['a fresh SliceOf(SA)', { G: SliceOf(SA), F: SliceOf(SA) }],
    ['SA\'s own element, then a fresh SliceOf(SA)', { G: SA.elem, F: SliceOf(SA) }],
  ] as const) {
    maybeTest(`${label}: Go reads it`, async () => {
      const WSA = new Schema('WSA', fields);
      const enc = new GobEncoder();
      enc.encode({ G: [sa], F: [sa] }, { schema: WSA });
      const bytes = enc.bytes();
      expect(definitions(bytes)).toBe(3); // WSA, SA and []SA
      const want = [[null, [[null, null]]]];
      expect(await runGoVerify('wsa', bytes)).toEqual({ G: want, F: want });
    });
  }
});

test('a struct value carrying another schema than its slot is a GobEncodeError', () => {
  const Outer = new Schema('Outer', { P: new Schema('Point', { X: GOB_INT }) });
  const other = new GobObject('Point', { Name: 'x' }, new Schema('Point', { Name: GOB_STRING }));
  expect(() => new GobEncoder().encode({ P: other }, { schema: Outer })).toThrow(GobEncodeError);
  // One equal to the slot's schema is fine.
  const same = new GobObject('Point', { X: 1n }, new Schema('Point', { X: GOB_INT }));
  const enc = new GobEncoder();
  enc.encode({ P: same }, { schema: Outer });
  expect(normalize(new GobDecoder(enc.bytes()).decode())).toEqual({ P: { X: 1 } });
});
