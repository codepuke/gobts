---
title: Schemas and Types
---

# Schemas and Types

A `Schema` describes the shape of a Go type to the encoder. Schemas are required
for encoding structs and are never needed for decoding: a gob stream carries
its own type definitions.

:::examples define-schema

## Field types

Field descriptors are a discriminated union, `GobFieldType`. Primitives are
exported as constants; composites come from factory functions.

| Descriptor | Go type |
|---|---|
| `GOB_BOOL` | `bool` |
| `GOB_INT` | `int`, `int8` … `int64` |
| `GOB_UINT` | `uint`, `uint8` … `uint64` |
| `GOB_FLOAT` | `float32`, `float64` |
| `GOB_BYTES` | `[]byte` |
| `GOB_STRING` | `string` |
| `GOB_COMPLEX` | `complex64`, `complex128` |
| `GOB_INTERFACE` | `interface{}` / `any` |
| `GOB_DURATION` | `time.Duration` |
| `SliceOf(elem)` | `[]T` |
| `MapOf(key, elem)` | `map[K]V` |
| `ArrayOf(elem, n)` | `[N]T` |
| `Marshaler(name, kind)` | a `GobEncoder` / `BinaryMarshaler` / `TextMarshaler` type |
| `Schema.ref(() => S)` | a struct that is defined later or contains itself, such as `*Node` |
| `SliceOf(() => S)`, `MapOf(key, () => M)`, `ArrayOf(() => E, n)` | a slice, map or array that contains itself, such as `type S []S` |
| `SemanticType({...})` | a named Go type over a wire primitive |

## Nested structs

A `Schema` is itself a valid field type, so structs nest directly with no
wrapper. On the wire a nested struct field is unwrapped: raw delta-encoded
bytes with no type definition and no byte-count prefix of its own.

:::examples nested-struct

## Recursive types

A Go struct can contain itself through a pointer (`Next *Node`), a slice or a
map, and two structs can contain each other. A schema cannot name itself in its
own initializer, so such a field uses `Schema.ref()`, which looks the schema up
when the encoder first needs it. TypeScript cannot infer the type of a constant
whose initializer refers to it, so the schema needs an explicit type, built
from an interface:

```ts
import { encode, Schema, GOB_INT, type FieldMap, type SchemaRef } from 'gobts';

// type Node struct { V int; Next *Node }
interface NodeFields extends FieldMap {
  V: typeof GOB_INT;
  Next: SchemaRef<Schema<NodeFields>>;
}
const NodeSchema: Schema<NodeFields> = new Schema('Node', {
  V: GOB_INT,
  Next: Schema.ref(() => NodeSchema),
});

const bytes = encode(
  { V: 1n, Next: { V: 2n, Next: null } },
  { schema: NodeSchema },
);
```

`InferSchema` types a ref field as the struct or `null`, and `null` encodes as a
nil pointer. A ref works anywhere a field type does, `SliceOf(Schema.ref(() =>
TreeSchema))` included. The encoder gives each type its ID before describing its
fields, so each recursive type is defined once, as Go defines it. A struct
decoded from Go carries a schema whose recursive fields are refs too, so it
re-encodes as it is.

A slice, map or array can contain itself with no struct in the cycle, as Go's
`type S []S` does. `SliceOf`, `MapOf` and `ArrayOf` take the element type as a
function for that, called once, the first time the encoder needs it, and the
constant again needs its type spelled out:

```ts
import { encode, ArrayOf, MapOf, SliceOf, GOB_STRING, type ArrayField, type MapField, type SliceField } from 'gobts';

const S: SliceField = SliceOf(() => S);               // type S []S
const M: MapField = MapOf(GOB_STRING, () => M);       // type M map[string]M
const A: ArrayField = ArrayOf(() => SliceOf(A), 2);   // type A [2][]A

const bytes = encode([[], [[]]], { elemType: S }); // an S at the top level
```

A map's key type cannot be a function, since a Go map key cannot contain its
map. The encoder gives a collection its type ID before its element type, as Go
does. A struct decoded from Go that holds such a type has a schema that
describes it the same way, so it re-encodes as it is.

## Deriving TypeScript types

`InferSchema<S>` computes the plain-object type for a schema. It is purely
type-level and emits no runtime code, so there is no cost to using it.

:::examples schema-type-inference

There are no decorators and no runtime validation of decoded values against a
schema. Gob is already type-safe on the wire; validating shapes on top of it is
a job for a validation library.

## Named Go types

`SemanticType` maps a named Go type, such as `type Status string`, onto a
TypeScript type, converting as it encodes.

:::examples semantic-type

The conversion is **encode-side only**. The decoder has no schema to infer the
semantic type from, so it hands back the underlying wire primitive (`bigint`,
`number`, `string`, …). Apply your own conversion after decoding; the
descriptor's own `decode` will do (`GOB_STATUS.decode(user.get('Status'))`).
