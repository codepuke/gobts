# gobts

TypeScript port of Go's [`encoding/gob`](https://pkg.go.dev/encoding/gob) binary serialization format. Sister library to `pygob` (Python) and `gobdotnet` (C#).

It interoperates both ways, within the [limits](#limits) below: streams Go's encoder writes decode in TypeScript, and streams gobts writes decode in Go. Every value it writes is checked by decoding it in Go.

To look inside a gob stream without knowing its types, use [gobspect](https://github.com/codepuke/gobspect) and its `gq` command line tool. gobspect's [wire format reference](https://github.com/codepuke/gobspect/blob/main/docs/03-wire-format.md) describes the bytes. The docs pages for this library start at [docs/00-overview.md](docs/00-overview.md).

**Runtimes:** Node.js 20+, Bun 1.1+, modern browsers (no Node-specific APIs used). Zero runtime dependencies.

## Table of Contents

- [Installation](#installation)
- [Quick start](#quick-start)
- [Type mapping](#type-mapping)
- [Schemas](#schemas)
- [Type inference](#type-inference)
- [Encoding](#encoding)
- [Decoding](#decoding)
- [Working with GobObject](#working-with-gobobject)
- [Registering concrete types for interface{} fields](#registering-concrete-types-for-interface-fields)
- [Codecs: time.Time and uuid.UUID](#codecs-timetime-and-uuiduuid)
- [Custom codecs](#custom-codecs)
- [Errors](#errors)
- [SemanticType](#semantictype)
- [Schema evolution](#schema-evolution)
- [Go and TypeScript interchange examples](#go-and-typescript-interchange-examples)
- [Wire format compatibility notes](#wire-format-compatibility-notes)
- [Limitations](#limitations)
- [Limits](#limits)
- [Performance](#performance)
- [Development](#development)
- [Sister libraries](#sister-libraries)

---

## Installation

gobts is not published to the npm registry. Install the tarball attached to the GitHub release:

```sh
npm install https://github.com/codepuke/gobts/releases/download/v0.2.0/gobts-0.2.0.tgz
bun add https://github.com/codepuke/gobts/releases/download/v0.2.0/gobts-0.2.0.tgz
```

Or let npm build it from the tagged source (its `prepare` script compiles `dist/`):

```sh
npm install github:codepuke/gobts#v0.2.0
```

Do not `npm install gobts`: a package of that name on the registry, if there is one, is not this library.

---

## Quick start

```ts
import { encode, decode, Schema, GobObject, GOB_INT } from 'gobts';

// Define a schema that matches your Go struct:
//   type Point struct { X, Y int }
const PointSchema = new Schema('Point', {
  X: GOB_INT,
  Y: GOB_INT,
});

// Encode
const bytes = encode({ X: 3n, Y: -7n }, { schema: PointSchema });

// Decode
const obj = decode<GobObject>(bytes);  // a struct decodes to a GobObject
obj.get('X');                          // 3n (bigint)
obj.get('Y');                          // -7n
```

> **Note on integers:** Go's `int` is 64-bit. gobts decodes all gob integers as `bigint` to avoid silent precision loss above `Number.MAX_SAFE_INTEGER`. Convert with `Number(x)` when you know the value is safe.

---

## Type mapping

| Go type | TypeScript type | Notes |
|---------|-----------------|-------|
| `int` / `int64` | `bigint` | All integer sizes decode to `bigint` |
| `uint` / `uint64` | `bigint` | Sign tracked by schema, not value type |
| `bool` | `boolean` | |
| `float64` | `number` | |
| `float32` | `number` | Encoded as float64 on the wire |
| `complex128` | `Complex` | `{ re: number, im: number }` |
| `string` | `string` | UTF-8; invalid UTF-8 throws unless `stringErrors: 'replace'` (see [Strings](#strings)) |
| `[]byte` | `Uint8Array` | |
| `[]T` | `T[]` | |
| `[N]T` | `T[]` | N elements. An absent field (Go omits only a nil `*[N]T`) decodes to `null`, like an absent struct field. The length is kept in a decoded struct's schema, not on a top-level array |
| `map[K]V` | `Map<K, V>` | Preserves non-string key types. A nil Go map (or nil `*map`) and an empty one both decode to an empty `Map`, and re-encode as an empty map, so Go reads a non-nil map back. Set the field to `null` to send Go a nil map |
| `struct` | `GobObject` | Or typed plain object with a registered factory |
| `interface{}` | `unknown` | Concrete value embedded in stream; a `GobInterface` with `wrapInterfaces` |
| `time.Time` | `Date` | With `DEFAULT_CODECS`; ms precision, UTC only. An absent field (Go's zero time, or a nil `*time.Time`, which Go omits alike) decodes to `null`, and `null` re-encodes as absent: see [Absent marshaler fields](#absent-marshaler-fields) |
| `uuid.UUID` | `string` | Canonical hyphenated lowercase. Absent (the zero UUID, or nil) decodes to `null`, as for `time.Time` |
| `time.Duration` | `bigint` | Nanoseconds, via `GOB_DURATION` |

---

## Schemas

Schemas describe the structure of Go types to the encoder. They are not needed for decoding (gob is self-describing), but are required when encoding structs.

```ts
import { Schema, GOB_INT, GOB_STRING, GOB_FLOAT, GOB_BOOL, SliceOf, MapOf } from 'gobts';

// Matches: type Point struct { X, Y int }
const PointSchema = new Schema('Point', {
  X: GOB_INT,
  Y: GOB_INT,
});

// Nested struct: a Schema is itself a valid field type
const PersonSchema = new Schema('Person', {
  Name:   GOB_STRING,
  Age:    GOB_INT,
  Score:  GOB_FLOAT,
  Active: GOB_BOOL,
  Home:   PointSchema,
});

// Collections
const TagsSchema = new Schema('TagsContainer', {
  Tags:   SliceOf(GOB_STRING),
  Scores: MapOf(GOB_STRING, GOB_INT),
});
```

Two schemas are one Go type to the encoder, sharing one type ID and one definition, exactly when they define the same type on the wire: the same name, and the same field names in the same order with the same field types. So a schema built twice (by a helper, or a decoded one next to your own) is one type, while two Go types that share a bare name but not their fields (`a.Point` and `b.Point`, which gob sends as `"Point"` both) stay two. Slices, maps and arrays are identified by their kind, length, and element and key types.

### Field type constants and factories

```ts
// Primitives
GOB_BOOL        // bool
GOB_INT         // int / int64 → bigint
GOB_UINT        // uint / uint64 → bigint
GOB_FLOAT       // float64 → number
GOB_BYTES       // []byte → Uint8Array
GOB_STRING      // string
GOB_COMPLEX     // complex128 → Complex
GOB_INTERFACE   // interface{} → unknown
GOB_DURATION    // time.Duration → bigint (nanoseconds)

// Composite factories
SliceOf(elem)               // []T
ArrayOf(elem, length)       // [N]T
MapOf(key, elem)            // map[K]V
Marshaler(typeName, kind)   // GobEncoder / BinaryMarshaler / TextMarshaler field
Schema.ref(() => S)         // *S, for a struct that contains itself
SliceOf(() => S)            // type S []S: an element type function, also for MapOf and ArrayOf
```

### Recursive types

A struct that contains itself (through a pointer, a slice or a map), or two that contain each other, use `Schema.ref()`, which looks the schema up when the encoder first needs it. The schema needs an explicit type, because TypeScript cannot infer a constant's type from an initializer that refers to it:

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

encode({ V: 1n, Next: { V: 2n, Next: null } }, { schema: NodeSchema });
```

`InferSchema` types a ref field as the struct or `null`; `null` encodes as a nil pointer. Each recursive type is defined once in the stream, as Go does it.

A slice, map or array that contains itself with no struct in between, such as Go's `type S []S`, takes its element type as a function, called the first time the encoder needs it. Again the constant needs its type spelled out:

```ts
import { encode, ArrayOf, MapOf, SliceOf, GOB_STRING, type ArrayField, type MapField, type SliceField } from 'gobts';

const S: SliceField = SliceOf(() => S);               // type S []S
const M: MapField = MapOf(GOB_STRING, () => M);       // type M map[string]M
const A: ArrayField = ArrayOf(() => SliceOf(A), 2);   // type A [2][]A

encode([[], [[]]], { elemType: S }); // an S at the top level
```

A decoded struct holding such a type has a schema that describes it the same way, so it re-encodes as it is. Build each such type once and reuse the constant: two descriptors of one self-referential type, built separately, get two type IDs, which Go refuses when one field's type reaches the type through both. A fresh `SliceOf(A)` for the `A` above is fine, since it is reached through `A`'s own element.

---

## Type inference

`InferSchema<S>` derives the TypeScript type from a `Schema` at compile time, with no decorators, no code generation and no build step.

```ts
import { Schema, GOB_INT, GOB_STRING, SliceOf, type InferSchema } from 'gobts';

const PersonSchema = new Schema('Person', {
  Name: GOB_STRING,
  Age:  GOB_INT,
  Tags: SliceOf(GOB_STRING),
});

type Person = InferSchema<typeof PersonSchema>;
// { Name: string; Age: bigint; Tags: string[] }
```

---

## Encoding

### One-shot

```ts
import { encode, Schema, GOB_INT, GOB_STRING } from 'gobts';

const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });

// Struct
const bytes = encode({ X: 1n, Y: 2n }, { schema: PointSchema });

// Scalar
const intBytes = encode(42n);

// Slice
const sliceBytes = encode([1n, 2n, 3n], { elemType: GOB_INT });

// Map
const mapBytes = encode(new Map([['a', 1n], ['b', 2n]]), {
  keyType: GOB_STRING,
  elemType: GOB_INT,
});

// Empty collections require explicit types
const emptySlice = encode([], { elemType: GOB_INT });
const emptyMap   = encode(new Map(), { keyType: GOB_STRING, elemType: GOB_INT });
```

### Streaming (reuse encoder across messages)

```ts
import { GobEncoder, Schema, GOB_INT } from 'gobts';

const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });
const enc = new GobEncoder();

// First call emits type def + value; subsequent calls emit value only.
enc.encode({ X: 1n, Y: 2n }, { schema: PointSchema });
const chunk1 = enc.bytes();   // type def + first message

enc.encode({ X: 3n, Y: 4n }, { schema: PointSchema });
const chunk2 = enc.bytes();   // value message only (type def already sent)

// Reset type state to start a fresh stream (e.g., new connection)
enc.reset();
```

`bytes()` returns accumulated bytes and clears the internal buffer. Type-definition state is preserved across calls, so the same schema is never emitted twice in a session.

---

## Decoding

### One-shot

```ts
import { decode, GobObject } from 'gobts';

const obj = decode<GobObject>(bytes);  // a struct decodes to a GobObject
obj.get('X');                          // unknown: cast or check
obj.has('Y');
for (const [key, val] of obj) console.log(key, val);
```

`decode<T>()` is an unchecked cast, like `as T`: it does not check the value.

### Streaming

```ts
import { GobDecoder } from 'gobts';

const dec = new GobDecoder(initialBytes);
dec.feed(moreBytes);                     // append more bytes at any time

while (true) {
  const result = dec.tryDecode();
  if (!result.ok) break;
  console.log(result.value);
}

// Or with for...of (same behaviour)
for (const value of dec) {
  console.log(value);
}
```

`decode()` throws `EndOfStreamError` when the buffer ends cleanly between two values. `tryDecode()` returns `{ ok: false }` instead.

If the buffer ends partway through a value, `decode()` throws `UnexpectedEndOfStreamError` and consumes nothing, so the same call succeeds after `feed()` supplies the rest. `tryDecode()` returns `{ ok: false }` in that case too; `hasMore()` stays `true` while a partial value is buffered, which is how to tell a truncated stream from a finished one.

### Strings

A Go `string` may hold any bytes, but a JavaScript string holds UTF-16 text. By default the decoder throws `GobDecodeError` on a string (or a type name) that is not valid UTF-8, and the message names the option that relaxes it:

```ts
const value = decode(bytes, { stringErrors: 'replace' });
```

`'replace'` decodes invalid sequences as U+FFFD, losing the original bytes, so two distinct Go strings can decode equal (as map keys, a `GobDecodeError`, since entries would be lost). To move arbitrary bytes between Go and TypeScript intact, use `[]byte` (`Uint8Array`) on both sides. A leading byte-order mark (U+FEFF) is part of the string and is kept.

---

## Working with GobObject

Decoded structs without a registered factory are returned as `GobObject` instances.

```ts
const obj = decode<GobObject>(bytes);

obj.type          // Go type name, e.g. "Point"
obj.goName        // "main.Point" for a struct from an interface slot, else undefined
obj.schema        // Schema built from the wire type (on first read)
obj.get('X')      // unknown
obj.has('Y')      // boolean
obj.keys()        // string[]
obj.values()      // unknown[]
obj.entries()     // [string, unknown][]

for (const [key, value] of obj) console.log(key, value);

// Re-encode a GobObject without extra setup
new GobEncoder().encode(obj);
```

The schema describes each marshaler field as `Marshaler(name, kind)`. A field that decoded to a `GobEncoded` re-encodes verbatim; one a codec decoded (a `Date`) needs the same codec on the encoder.

`GobObject` does not support bracket-notation access (`obj['X']`): that would require a `Proxy`, which has measurable performance cost.

---

## Registering concrete types for `interface{}` fields

When a Go struct has an `interface{}` field, gobts returns the concrete value as a `GobObject` by default. Register a factory to get a typed value instead:

```ts
import { GobDecoder, Schema, GOB_INT } from 'gobts';

const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });

const dec = new GobDecoder(bytes);
dec.register('main.Point', fields => ({
  x: Number(fields['X'] as bigint),
  y: Number(fields['Y'] as bigint),
}));

const result = dec.decode();
```

### Which name to register

An interface value carries **two** names on the wire, and `register` accepts either:

| Name | Where it comes from | Example |
|------|---------------------|---------|
| Qualified | The interface header: whatever was passed to `gob.Register` on the Go side | `"main.Point"` |
| Unqualified | The inline type definition's `CommonType.Name` | `"Point"` |

The qualified name is tried first, so it wins when both are registered. Use it
to disambiguate same-named types from different packages. The unqualified name
is the portable choice: it is what `pygob` and `gobdotnet` key their decode-side
registries on, and it is also the name a **top-level** (non-interface) struct is
matched by.

> **The qualified name is not always `main.X`.** Go builds it from the full
> import path, so a type outside `package main` registers as
> `"github.com/you/pkg.Point"`, not `"pkg.Point"`. If you are unsure of the
> exact string, register the unqualified name instead.

Note the asymmetry with the encoder: `encoder.register(goName, schema)` writes
`goName` into the interface header for every `GobObject` whose schema is the
same type as `schema` (the same name and fields, see [Schemas](#schemas)), so it
must be the **qualified** name that the Go decoder expects (`"*main.Point"`
after `gob.Register(&Point{})`). Same-named types from two packages can each be
registered under their own name. A `GobObject` built without a schema takes the
registration whose name is its `goName`, or else the one schema registered under
its `type`; with two schemas of that name registered, that is a
`GobEncodeError`, and the object needs a schema or a `goName`. A decoded struct
needs no registration: it carries the name it arrived under as `goName`, and the
encoder writes that first, then the registered name, then the bare type name.

### Encoding any value into an interface: `GobInterface`

A `GobObject` covers structs: a decoded one carries its `goName`, and one you build gets its name from `encoder.register(goName, schema)` or from the constructor (`new GobObject('Point', fields, PointSchema, 'main.Point')`). For anything else (an int, a string, a slice, a map), wrap the value in a `GobInterface` with its Go name and gob type:

```ts
import { encode, GobInterface, Schema, SliceOf, MapOf, GOB_INT, GOB_STRING, GOB_INTERFACE } from 'gobts';

const Box = new Schema('Box', { Value: GOB_INTERFACE });
encode({ Value: new GobInterface('int', GOB_INT, 42n) }, { schema: Box });
encode({ Value: new GobInterface('[]string', SliceOf(GOB_STRING), ['a', 'b']) }, { schema: Box });
encode({ Value: new GobInterface('map[string]int', MapOf(GOB_STRING, GOB_INT), new Map([['a', 1n]])) }, { schema: Box });

// On its own: a top-level interface value, as Go's enc.Encode(&x) writes for x of type any.
encode(new GobInterface('int', GOB_INT, 42n));
```

The name is Go's `reflect.Type.String()`:

| Go value | Go name | gob type |
|---|---|---|
| `int`, `int64`, `uint` | `"int"`, `"int64"`, `"uint"` | `GOB_INT`, `GOB_INT`, `GOB_UINT` |
| `float64`, `bool`, `string` | `"float64"`, `"bool"`, `"string"` | `GOB_FLOAT`, `GOB_BOOL`, `GOB_STRING` |
| `[]byte` | `"[]uint8"` | `GOB_BYTES` |
| `[]int`, `[]string` | `"[]int"`, `"[]string"` | `SliceOf(GOB_INT)`, `SliceOf(GOB_STRING)` |
| `map[string]int` | `"map[string]int"` | `MapOf(GOB_STRING, GOB_INT)` |
| `main.Point` | `"main.Point"` | `PointSchema` |

Go registers the basic types and slices of them itself, but not maps or other composites: the Go side must call `gob.Register(map[string]int{})` before it can decode one. By default the decoder returns non-struct interface values unwrapped (`42n`, `['a', 'b']`) and without their Go name, so re-encoding one takes a `GobInterface` again, unless you decode with `wrapInterfaces`.

### Keeping the Go type of decoded interface values: `wrapInterfaces`

Decode with `wrapInterfaces: true` and every non-nil interface value comes back as a `GobInterface`, in a struct field, a slice or array element, a map key or value, or at the top level:

```ts
import { decode, encode, GobInterface, GobObject } from 'gobts';

// Go: enc.Encode(Box{V: Celsius(21.5)}), with gob.Register(Celsius(0))
const box = decode<GobObject>(bytes, { wrapInterfaces: true });
const v = box.get('V') as GobInterface;
v.goName;  // 'main.Celsius'
v.type;    // GOB_FLOAT: a named basic type travels as its base type
v.value;   // 21.5

encode(box); // Go reads Box{V: Celsius(21.5)} back
```

- `goName` is the name as sent: `"int64"`, `"main.Celsius"`, `"time.Time"`, `"*main.Point"`.
- `type` describes the concrete type: the `GOB_*` constant for a basic type, `SliceOf`/`ArrayOf`/`MapOf` for a collection, `Marshaler(name, kind)` for a marshaler, and for a struct the same `Schema` its `GobObject` carries. Structs are wrapped too; the `GobObject` inside keeps its `goName`. The decoder builds one descriptor per type and shares it.
- A nil interface is still `null`.
- A wrapped value re-encodes under the same name, with a type Go accepts. So `int(1)` and `int64(1)` keys of a `map[any]T` stay apart (each key is its own `GobInterface`), and a top-level interface value holding a struct re-encodes as an interface value, which Go can decode into an `any`.
- A value a codec decoded (a `Date`) re-encodes only through the same codec: give the encoder the same codecs, or decode without codecs for a byte-exact round trip. A factory's output (`registry` or `register()`) re-encodes by field name, through the struct's schema, and may hold no other keys.
- `decode()` of a top-level interface value returns the `GobInterface`, not the bare value, whatever `T` you pass.
- At the top level, `encode()` infers `GOB_INTERFACE` for an array's elements, or a `Map`'s keys or values, when any of them is `null` or a `GobInterface`, so a decoded `[]any` or `map[any]T` re-encodes with no options whatever comes first.

A nil interface is `null` both ways, map keys included: Go's `map[any]int{nil: 1, "a": 2}` decodes to a `Map` whose `get(null)` is `1n`, and a `null` key encodes as a nil interface. At the top level, `encode(null)` writes a nil interface value, the four bytes Go's `Encode(&x)` writes for a nil `x` of type `any`; `undefined` is an error.

---

## Codecs: time.Time and uuid.UUID

The default codecs are tree-shaken separately so scalar-only apps don't pay for them.

```ts
import { encode, decode, GobEncoder } from 'gobts';
import { DEFAULT_CODECS } from 'gobts/codecs';
// or individually:
import { TimeCodec } from 'gobts/codecs/time';
import { UuidCodec } from 'gobts/codecs/uuid';

// Decode a Go time.Time → Date
const date = decode(bytes, { codecs: DEFAULT_CODECS }) as Date;

// Encode a Date → Go time.Time
const enc = new GobEncoder({ codecs: DEFAULT_CODECS });
// TimeCodec is a 'gob' codec, the kind gob uses for time.Time.
enc.encode(new Date('2009-11-10T23:00:00.000Z'), { marshalerType: 'Time' });

// Decode a Go uuid.UUID → string
const uuid = decode(bytes, { codecs: DEFAULT_CODECS }) as string;
// "6ba7b810-9dad-11d1-80b4-00c04fd430c8"
```

### TimeCodec precision

`Date` has millisecond precision; Go stores nanoseconds. Sub-millisecond values are **truncated** on both encode and decode. The timezone offset and IANA zone name are also lost, since `Date` stores only UTC milliseconds. The encoded value always carries the UTC sentinel.

`TimeCodec` accepts exactly what Go's `Time.UnmarshalBinary` accepts: version 1 at 15 bytes, and version 2 at 16 bytes (Go writes it when the zone offset has seconds, as local mean time does). Anything else is a `GobDecodeError`. A well-formed time a `Date` cannot hold (beyond about ±275,000 years from 1970) decodes to a `GobEncoded`, never an Invalid Date.

For full nanosecond precision or offset preservation, register a custom codec:

```ts
import type { Codec } from 'gobts';

const NanoTimeCodec: Codec<{ seconds: bigint; nanos: number }> = {
  kind: 'gob',
  decode(data) { /* parse 15-byte format */ },
  encode(value) { /* write 15-byte format */ },
};
```

### Absent marshaler fields

Go omits a struct field of a marshaler type (`time.Time`, `uuid.UUID`, any `GobEncoder` or `BinaryMarshaler`) when its value is zero (`IsZero()`: Go's zero time, the zero UUID) and when it is a nil pointer, alike, so the wire cannot tell the two apart. Such an absent field decodes to `null`, with a codec or without one, and `null` re-encodes as an absent field, which Go reads back as it was. Read such fields with optional chaining:

```ts
const created = (event.get('CreatedAt') as Date | null)?.toISOString();
```

A zero value you set yourself, such as Go's zero time as a `Date`, is sent where Go would omit it. Go reads it back as the same zero value, so this is harmless.

### UuidCodec compatibility

`UuidCodec` is compatible with `github.com/google/uuid`, `github.com/gofrs/uuid`, and `github.com/satori/go.uuid`, which all produce the same 16-byte RFC 4122 wire format.

### Values that arrive without a name

Codecs are looked up by type name, and Go does not always send one: there is none for a value reached through a pointer (a `*time.Time` field, or `enc.Encode(&t)`), a map key or value, an array element, or an element of a slice of pointers, and once a process has sent a type unnamed it sends it unnamed everywhere. Such a value stays a `GobEncoded` whose `typeName` is `''`, with no error. The bytes are the same, so decode it with the codec yourself when you know what it is:

```ts
import { decode, GobEncoded, GobObject } from 'gobts';
import { TimeCodec } from 'gobts/codecs/time';

// Go: type Event struct { P *time.Time; A time.Time }
const event = decode<GobObject>(bytes);
const at = event.get('A');
const when = at instanceof GobEncoded && at.kind === 'gob' ? TimeCodec.decode(at.data) : at;
// A Date, or KEEP_ENCODED for a time no Date can hold.
```

gobspect's [opaque types reference](https://github.com/codepuke/gobspect/blob/main/docs/02-opaque-types.md) explains when Go sends a type name.

---

## Custom codecs

Implement the `Codec<T>` interface:

```ts
import type { Codec } from 'gobts';

// For a Go type that implements encoding.BinaryMarshaler:
const MyCodec: Codec<MyType> = {
  kind: 'binary',  // 'gob' | 'binary' | 'text'
  encode(value: MyType): Uint8Array { ... },
  decode(bytes: Uint8Array): MyType { ... },
};

// Register with encoder / decoder
const enc = new GobEncoder({ codecs: { MyType: MyCodec } });
const dec = new GobDecoder(bytes, { codecs: { MyType: MyCodec } });
```

The `kind` is the Go interface gob uses for the type: `'gob'` for a `GobEncoder` (gob prefers it when a type implements several, as `time.Time` does), otherwise `'binary'` for a `BinaryMarshaler` (the wire's `'text'` kind, for `TextMarshaler`, is one Go's encoder does not use). The decoder applies a codec only to values of its kind and leaves others as `GobEncoded`. The encoder writes a codec's values as its kind, so `encode(value, { marshalerType: 'MyType' })` needs no `marshalerKind`, and naming a different kind is a `GobEncodeError`.

`decode()` should throw on bytes the Go type's unmarshal method would reject, and return `KEEP_ENCODED` for well-formed bytes `MyType` cannot represent; the decoder then returns a `GobEncoded`. Anything a codec throws reaches the caller as `GobDecodeError` (from `decode`) or `GobEncodeError` (from `encode`), with the original error as `cause`.

### GobEncoded

A marshaler value with no codec decodes to a `GobEncoded`: `typeName` (unqualified, and empty when Go sent no name, as it does for a value reached through a pointer, a map or an array), the raw `data`, and the `kind` it came from. The encoder writes a `GobEncoded` verbatim, as that kind, without consulting any codec, at the top level or in a field. In a `Marshaler(name, kind)` slot it must be of the slot's kind, since Go decodes a value only from the kind its type implements: a `'binary'` uuid blob in a `'gob'` field is a `GobEncodeError` naming the field and both kinds. At the top level, an explicit `marshalerKind` relabels it.

---

## Errors

```ts
import {
  decode, encode, GobDecodeError, GobEncodeError, EndOfStreamError, UnexpectedEndOfStreamError,
} from 'gobts';

try {
  decode(malformedBytes);
} catch (e) {
  if (e instanceof EndOfStreamError)           { /* clean end, between values */ }
  if (e instanceof UnexpectedEndOfStreamError) { /* ended partway through a value */ }
  if (e instanceof GobDecodeError)             { /* malformed wire data, a limit, or the above partial value */ }
}

try {
  encode(2n ** 64n);
} catch (e) {
  if (e instanceof GobEncodeError) { /* a value that does not fit its field type, or a schema error */ }
}
```

A corrupt message length (a prefix longer than 8 bytes, or a length at or past `MAX_MESSAGE_SIZE`) is a fatal framing error: `hasMore()` turns `false`, and every later `decode()` or `tryDecode()` throws a `GobDecodeError` ("gob stream unusable after an earlier framing error"), with the first error as its `cause`. Any other corrupt value skips the messages it took, and the next `decode()` reads on.

All the library's error classes extend `GobError extends Error`. `EndOfStreamError` is a `GobError` but not a `GobDecodeError`; `UnexpectedEndOfStreamError` is a `GobDecodeError`. A `DecodeOptions` value out of range (`maxDepth`, `stringErrors`, `zeroValueBudget`, `wrapInterfaces`) throws `RangeError`, as does an `EncodeOptions.maxDepth` that is not a positive integer.

Decoded values are not checked against a schema, but the encoder checks each value against its field type as it writes it, and a value of the wrong JavaScript type is a `GobEncodeError` naming the field, the Go type and what it got (`Outer.Items[3] > Point.X: a Go int needs a bigint or a safe integer number, got a string`), never JavaScript's own garbage (a string in a `[]byte` field as zero bytes, in a float field as `NaN`). A field takes the types its decoder produces, plus safe integer `number`s for `GOB_INT` and `GOB_UINT`; a map takes a `Map`, not a plain object; a struct takes a `GobObject` or a plain object, and a key its schema lacks is an error rather than dropped. An error your own code throws while encoding (a getter, a `SemanticType`, a codec) is wrapped in a `GobEncodeError` with it as the `cause`; one a codec or a registered factory throws while decoding is wrapped in a `GobDecodeError`, even an `EndOfStreamError` from a nested `decode()`, so it can never pass for the end of the stream.

---

## SemanticType

Map a named Go type (e.g., `type Status string`) to a TypeScript type:

```ts
import { Schema, SemanticType, GOB_STRING } from 'gobts';

type Status = 'active' | 'inactive';

const GOB_STATUS = SemanticType<Status>({
  wire: GOB_STRING,
  encode: (s: Status) => s,
  decode: (w: unknown) => w as Status,
  zero: 'inactive',
});

const UserSchema = new Schema('User', {
  Name:   GOB_STRING,
  Status: GOB_STATUS,
});
```

---

## Schema evolution

Adding or removing fields is safe. This is a guarantee of the gob wire format that gobts inherits:

- **Fields present in Go, absent in TS schema:** decoded and ignored.
- **Fields absent in Go, present in TS schema:** filled with zero values.
- **Field types must not change** within a stream: gob has no field-level type negotiation.

---

## Go and TypeScript interchange examples

These patterns are validated by the project's cross-validation test suite, which encodes values in TypeScript and pipes the bytes to a live Go decoder.

### Go encodes, TypeScript decodes

```go
// Go
type Point struct{ X, Y int }
var buf bytes.Buffer
enc := gob.NewEncoder(&buf)
enc.Encode(Point{22, 33})
// send buf.Bytes() over the wire
```

```ts
// TypeScript
const obj = decode<GobObject>(gobBytes);
console.log(obj.get('X')); // 22n
console.log(obj.get('Y')); // 33n
console.log(obj.type);     // "Point"
```

### TypeScript encodes, Go decodes

```ts
// TypeScript
const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });
const bytes = encode({ X: 22n, Y: 33n }, { schema: PointSchema });
// send bytes over the wire
```

```go
// Go
type Point struct{ X, Y int }
var p Point
gob.NewDecoder(bytes.NewReader(data)).Decode(&p)
// p == Point{22, 33}
```

### Nested structs

```ts
const PointSchema = new Schema('Point', { X: GOB_INT, Y: GOB_INT });
const PersonSchema = new Schema('Person', {
  Name: GOB_STRING,
  Home: PointSchema,
});
const bytes = encode(
  { Name: 'Alice', Home: { X: 10n, Y: 20n } },
  { schema: PersonSchema },
);
```

```go
type Person struct {
    Name string
    Home Point
}
var p Person
gob.NewDecoder(bytes.NewReader(data)).Decode(&p)
// p == Person{Name: "Alice", Home: Point{10, 20}}
```

---

## Wire format compatibility notes

- **User type IDs differ from Go's.** A fresh gobts encoder numbers user types from 65. Go numbers them from 64 in a fresh process, and its type registry is process-wide, so a Go program that has already encoded other types uses higher IDs. IDs are per-stream labels, so all of these are correct, but **byte-level comparison against Go-generated `.gob` files is reliable only for scalars** (which carry no user type IDs). For structs, slices of structs, and maps: decode both sides and compare values structurally. The `go_verify` test helper does this.

- **Go map iteration is non-deterministic.** Never byte-compare map-containing gob output between runs or processes: the key-value order varies. Decode and compare structurally.

- **Zero-valued fields are omitted on the wire.** The decoder pre-populates all fields with zero values before the delta loop, so missing fields arrive as their Go zero value (`0n`, `false`, `""`, etc.).

- **Float bytes are reversed.** Go's float encoding is byte-reversed IEEE 754, then encoded as unsigned int. This is a feature (trailing-zero compression), not a bug.

- **Nested struct fields are unwrapped.** A nested struct value is raw delta-encoded bytes with no type def and no byte-count prefix.

- **Unnamed collection wire types use an empty `CommonType.Name`.** For `[]int` or `map[string]int` the `Id` field arrives with delta=2, skipping the absent `Name`; a named type such as `type IDs []int` carries its name. This is the most common source of off-by-one delta bugs.

- **An interface value can span messages.** When an interface holds a concrete type the stream has not defined yet, Go writes the definition in the middle of the value. At the top level that ends the message and the value continues in the next one; inside another interface's value it becomes a delimited chunk of that value, so the interface's byte count covers only the first chunk. gobts reads and writes this layout as Go does, and defines each type once per stream.

---

## Limitations

- **Integers default to `bigint`.** Convert with `Number(x)` when you know the value is safe (≤ `Number.MAX_SAFE_INTEGER`).
- **`time.Time` loses offset and sub-millisecond precision** through `TimeCodec`. Decode without it (the `GobEncoded` keeps every bit) or register a custom codec for nanosecond or offset fidelity.
- **`interface{}` encoding needs the Go type's name.** Register a struct's schema (`encoder.register(goName, schema)`) with the fully-qualified Go name, or wrap any value in a `GobInterface(goName, type, value)`. Decoding is always self-describing and requires no registration; registering a decode-side factory is optional, and accepts either the qualified or the unqualified name. A decoded struct keeps the name as `goName` and re-encodes as it is; other interface values come back unwrapped, so re-encoding one takes a `GobInterface`, unless you decode with [`wrapInterfaces`](#keeping-the-go-type-of-decoded-interface-values-wrapinterfaces).
- **No async API.** Use `decoder.feed()` inside a chunk loop for streaming over WebSockets or Node streams.
- **A top-level array's length is not preserved.** `[3]int` decodes to `bigint[]` of length 3, which re-encodes as a slice; pass `arrayLength: 3` to `encode()` to restore wire fidelity. An array in a decoded struct keeps its length in the struct's schema.
- **Map ordering is non-deterministic** in Go. Byte-level comparison of map-containing gob streams is unreliable: decode and compare structurally.
- **Distinct Go map keys can be equal here.** A decoded `Map` compares keys with SameValueZero, so keys Go keeps apart can be one key: `int(1)`, `int64(1)` and `uint(1)` in a `map[any]T` all decode to `1n`, every NaN key in a `map[float64]T` is the same `NaN`, and with `stringErrors: 'replace'` invalid UTF-8 keys can decode to the same string. A map that ends up with fewer entries than the stream sent is a `GobDecodeError`, never a silent loss: decode with `wrapInterfaces` (its `GobInterface` keys never collide), keep strict strings, and decode marshaler keys without codecs. Struct and array keys decode to fresh objects and never collide, but `get()` cannot find them by value: iterate instead.
- **Codecs match by type name, and Go does not always send one.** A `time.Time` behind a pointer, in a map or in an array, among others, stays a `GobEncoded`; see [Values that arrive without a name](#values-that-arrive-without-a-name).
- **Recursive types need an explicit TypeScript type** (see [Recursive types](docs/02-schemas.md#recursive-types)): a schema with `Schema.ref(() => Node)`, or a collection with an element type function, `SliceOf(() => S)`, cannot have its type inferred.
- **`bigint` values outside `[-(2^63), 2^63-1]` throw `GobEncodeError`**, with no silent truncation.
- **Strings must be valid UTF-8 to decode** unless `DecodeOptions.stringErrors` is `'replace'`. A JavaScript string with a lone UTF-16 surrogate, which UTF-8 cannot encode, is a `GobEncodeError` rather than written with U+FFFD in its place (as `TextEncoder` would): the encoder never changes a string.
- **`SemanticType` conversion is encode-side only.** The decoder has no schema to infer the semantic type from; it returns the underlying wire primitive (`bigint`, `number`, `string`, etc.). Apply your conversion after decoding.

## Limits

Decoding untrusted bytes is safe and bounded: a stream past any of these limits is a `GobDecodeError`. pygob and gobdotnet enforce the same limits.

| Limit | gobts | Option |
|---|---|---|
| Message size | A body of 1 GiB or more (`MAX_MESSAGE_SIZE`) is refused before any of it is buffered. Go's own cap is 8 GiB on 64-bit platforms (1 GiB on 32-bit). | none |
| Nesting depth | 1,000 levels (`DEFAULT_MAX_DEPTH`) | `maxDepth` |
| Zero-value budget | 1 Mi (1,048,576) struct fields, plus 64 per byte of message body | `zeroValueBudget` |
| Interface type name | 1,024 bytes of UTF-8, as in Go; the encoder refuses to write a longer one (`GobEncodeError`) | none |
| Type IDs | Go's `int32` range; a stream defines its own types from 64 up, each once, as Go does | none |
| Counts and lengths | Checked against the bytes present, never allocated ahead; an array's count must equal its type's length | none |
| Strings | Valid UTF-8 | `stringErrors` |

A self-referential Go type lets a stream nest one level per byte; Node's default stack holds about 1,500 levels of the deepest shape, so raise `maxDepth` only with a bigger stack. The encoder enforces the same limit, counted the same way, with `EncodeOptions.maxDepth` (default `DEFAULT_MAX_DEPTH`): a value it writes decodes with the same `maxDepth`, a deeper one is a `GobEncodeError`, and so is a value or type that exhausts the stack first. Gob omits zero fields, so a struct value can cost far more fields than bytes; the zero-value budget allows a top-level slice of 5,156 all-zero 300-field structs and refuses 5,157. `zeroValueBudget` sets the fields allowed per byte: `0` allows only the 1 Mi floor, and `Infinity` turns the check off. One cost is not bounded: the engines hash number and `bigint` `Map` keys with fixed functions, so a hostile map of keys chosen to collide decodes in quadratic time (20,000 `int64` keys, about 200 KB, take 1.2 s under Node); bound the bytes you accept from untrusted sources ([Hash flooding](docs/05-limitations.md#hash-flooding)). An option out of range is a `RangeError`. The details are on [Limitations and Performance](docs/05-limitations.md#limits).

---

## Performance

gobts is not a high-performance serializer, and it trails the engine's built-in `JSON.stringify`/`JSON.parse` by a wide margin. Measured on an AMD Ryzen 9 5950X under Bun 1.3.13 (averages; your numbers will differ):

| Scenario | gobts | JSON equivalent | Ratio |
|----------|-------|-----------------|-------|
| encode `42n` | 2.89 µs | 34 ns | ~85× |
| encode `"hello, world!"` | 3.21 µs | 44 ns | ~72× |
| decode bigint | 2.15 µs | 31 ns | ~69× |
| encode Point (cold) | 6.89 µs | 62 ns | ~112× |
| encode Point (warm encoder) | 2.93 µs | 62 ns | ~47× |
| decode Point | 6.57 µs | 84 ns | ~78× |
| encode `[]int` (1000 elements) | 232 µs | 9.2 µs | ~25× |
| decode `[]int` (1000 elements) | 102 µs | 18.4 µs | ~6× |
| encode 1000 Points | 650 µs | 41 µs | ~16× |
| decode 1000 Points | 441 µs | 75 µs | ~6× |

The gap is widest on tiny payloads, where gob's framing and type definitions dominate, and narrows on larger ones. For streams, reuse a single `GobEncoder` across many messages: each type definition is then written once, and a Point message costs about 3 µs.

Run benchmarks: `bun bench/index.bench.ts`

---

## Development

```sh
bun run test                      # run all tests (bun test --timeout 30000, as CI does)
bun test tests/decoder.test.ts    # one file
bunx tsc --noEmit                 # type-check only
bun run build                     # compile to dist/, the package's entry points
bun bench/index.bench.ts          # benchmarks
go -C tests run generate_testdata.go  # regenerate Go fixtures (requires Go)
```

Tests include four validation layers:

1. **Go → TS**: every `.gob` file in `tests/testdata/` decoded against a JSON sidecar.
2. **TS → TS round-trip**: catches asymmetric encoder/decoder bugs.
3. **TS → Go cross-validation**: gobts output piped to a Go decoder; skipped (not failed) when Go is absent.
4. **Property tests**: `fast-check` fuzzes round-trip invariants at 1000 runs per shape.

CI (`.github/workflows/test.yml`) runs the tests and both type checks on every push and pull request to `main`, with Go installed, so the cross-validation always runs there.

---

## Sister libraries

| Language | Library |
|----------|---------|
| Go | [`encoding/gob`](https://pkg.go.dev/encoding/gob) (standard library) |
| Go, without the types | [gobspect](https://github.com/codepuke/gobspect) and its `gq` tool (decode only) |
| Python | [pygob](https://github.com/codepuke/pygob) |
| C# | [gobdotnet](https://github.com/codepuke/gobdotnet) |
| TypeScript | **gobts** (this library) |

Same mental model across all ports: `Schema`, `SliceOf`, `MapOf`, `GOB_INT`, etc.

---

## License

MIT
