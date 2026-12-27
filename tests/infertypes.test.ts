import { test, expect } from 'bun:test';
import {
  ArrayOf, MapOf, Schema, SliceOf,
  GOB_INT, GOB_STRING,
  type ArrayField, type MapField, type SliceField,
} from '../src/types.ts';
import type { InferSchema } from '../src/infer.ts';

// ---------------------------------------------------------------------------
// InferSchema types collection fields by their element types (T7)
//
// Regression: SliceOf, MapOf and ArrayOf returned non-generic descriptors,
// so InferSchema typed every collection field as unknown[] or
// Map<unknown, unknown>, and a value with the wrong element types compiled.
// These are compile-time checks: `bunx tsc --noEmit` fails if one breaks.
// ---------------------------------------------------------------------------

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;

// README.md (Type inference) and PRD.md (Phase 5).
const PersonSchema = new Schema('Person', {
  Name: GOB_STRING,
  Age: GOB_INT,
  Tags: SliceOf(GOB_STRING),
});
type Person = InferSchema<typeof PersonSchema>;
export type ReadmePerson = Expect<Equal<Person, { Name: string; Age: bigint; Tags: string[] }>>;

const Collections = new Schema('Collections', {
  Tags: SliceOf(GOB_STRING),
  M: MapOf(GOB_STRING, GOB_INT),
  A: ArrayOf(GOB_INT, 3),
  Nested: SliceOf(MapOf(GOB_INT, SliceOf(GOB_STRING))),
  Lazy: SliceOf(() => GOB_INT),
});
type C = InferSchema<typeof Collections>;
export type CollectionFields = Expect<Equal<C, {
  Tags: string[];
  M: Map<string, bigint>;
  A: bigint[];
  Nested: Array<Map<bigint, string[]>>;
  Lazy: bigint[];
}>>;

// The annotations the docs use for self-referential collections still compile.
const S: SliceField = SliceOf(() => S);
const M: MapField = MapOf(GOB_STRING, () => M);
const A: ArrayField = ArrayOf(() => SliceOf(A), 2);

test('collection fields infer their element types', () => {
  // The hunter's value, which the documented type rejects.
  // @ts-expect-error Tags holds bigints, an object and null; M has number keys; A strings.
  const wrong: InferSchema<typeof Collections> = { Tags: [1n, {}, null], M: new Map([[1, 'x']]), A: ['nope'], Nested: [], Lazy: [] };
  const right: C = { Tags: ['a'], M: new Map([['k', 1n]]), A: [1n, 2n, 3n], Nested: [new Map([[1n, ['s']]])], Lazy: [1n] };
  expect([wrong, right, S, M, A].length).toBe(5);
});
