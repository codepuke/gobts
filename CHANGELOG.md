# Changelog

All notable changes to gobts are tracked here. The format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## v0.2.0

Decoded interface values can keep their Go type, slices, maps and arrays
that contain themselves encode, and array fields follow Go: absent only as a
nil pointer, and always of their type's length. Struct types of one bare
name from different Go packages keep their own type IDs, the encoder checks
every value against its field type and Go's limits, and errors that used to
lose data or stall a stream (collapsed map keys, a factory's end-of-stream
error, a corrupt message length) now say so.

### Breaking changes

- An absent array field decodes to `null`, not `[]`. Go always sends a
  `[N]T` field, all-zero included, so a field is absent only when Go had a
  nil `*[N]T`; `null` re-encodes as that nil pointer, as an absent struct
  field's `null` already did.
- The encoder checks array lengths. An array value with any other count
  than its type's length is a `GobEncodeError` naming both, wherever it is: a
  struct field, a slice element, a map key or value, an interface value, or a
  top-level value with `arrayLength`. An array field is omitted only when it
  is `null` or `undefined`; `[]` for a `[3]T` field used to be omitted
  silently and is now an error.
- A decoded `GobObject`'s `schema` is never undefined. A struct holding a
  type that contains itself through slices, maps or arrays alone (Go's
  `type S []S`) used to have an undefined schema; it now has one, and
  re-encodes. `schema` is undefined only for a `GobObject` constructed
  without one.
- The encoder checks every value against its field type, and a value of
  the wrong JavaScript type is a `GobEncodeError` naming its position
  (`Outer.Items[3] > Point.X`), the Go type and what it got. It used to be
  written as garbage (a string in a `[]byte` field as zero bytes, in a float
  field as `NaN`, `'false'` in a bool field as `true`, a `Map` in a struct
  slot as an all-zero struct) or to fail with JavaScript's own `TypeError` or
  `RangeError` (`3.7` or `5n` in the wrong field). A field takes the types
  its decoder produces, plus a safe integer `number` for a Go int or uint; a
  map takes a `Map`, not a plain object; a struct takes a `GobObject` or a
  plain object. A key a struct's schema lacks is an error rather than
  dropped, and so is a `GobObject` whose schema is not its slot's type.
  Errors your code throws while encoding (getters, `SemanticType.encode`,
  codecs) are wrapped in `GobEncodeError`, with the original as `cause`.
- Two struct schemas share a type ID exactly when their definitions are
  identical: the same name and the same fields, in order, of the same
  types. They used to share one whenever their names matched, and gob
  sends a struct's bare name, so `a.Pair{X, Y}` and `b.Pair{Y, X}` were
  written against one definition and Go swapped or zeroed fields, or
  refused the stream. `register(goName, schema)` is keyed by the schema's
  type the same way: a `GobObject` whose schema has other fields than the
  registered one no longer takes its name, and one without a schema takes
  the registration under its `goName`, else the only one for its type name
  (two of that name are a `GobEncodeError`).
- Collections are identified by their element and key type IDs, so a
  non-recursive collection now gets its type ID after its element's: type
  IDs in encoded streams can differ from v0.1.0's (they are labels; Go reads
  either).
- An empty `Map` field is sent with no entries, as Go sends a non-nil
  empty map; it used to be omitted, so Go read a nil map, which panics when
  written to. Only `null` or `undefined` is omitted. Decoding is unchanged:
  an absent map field, a Go nil map, decodes to an empty `Map`.
- A string with a lone UTF-16 surrogate is a `GobEncodeError`; it used to
  be written with U+FFFD in its place.
- The encoder enforces the decoder's depth limit, `EncodeOptions.maxDepth`
  (default `DEFAULT_MAX_DEPTH`, 1,000), counted the same way, so a value it
  writes decodes with the same `maxDepth`. Deeper values, which used to be
  written (or to overflow the stack with a raw `RangeError`), are a
  `GobEncodeError`, as is any stack exhaustion.
- An interface type name over 1,024 bytes of UTF-8, which Go's decoder
  refuses, is a `GobEncodeError` when written, and in `register()`.
- A `GobEncoded` in a `Marshaler(name, kind)` slot of another kind (a
  `'binary'` `uuid.UUID` blob in a `Marshaler('Time', 'gob')` field) is a
  `GobEncodeError` naming the field and both kinds. It used to be written
  as it was, and Go's decoder refused it. An explicit top-level
  `marshalerKind` still relabels a `GobEncoded`.
- A map that decodes to fewer entries than the stream sent, because keys
  distinct in Go are equal here (`int(1)` and `int64(1)` interface keys
  without `wrapInterfaces`, NaN keys, strings decoded with `'replace'`), is
  a `GobDecodeError`. The last key used to win silently.
- An interface value whose concrete type is the interface type is a
  `GobDecodeError` with or without `wrapInterfaces`, as Go refuses it. It
  used to decode to the nested value without the option.
- A framing error (a message length prefix longer than 8 bytes, or a
  length at or past `MAX_MESSAGE_SIZE`) is fatal: `hasMore()` turns false
  and every later `decode()` or `tryDecode()` throws "gob stream unusable
  after an earlier framing error", with the first error as `cause`. The
  decoder used to repeat the error forever with `hasMore()` true.
- An error a registered factory throws is wrapped in a `GobDecodeError`
  naming the struct type, as codec errors are. An `EndOfStreamError` from a
  factory that decodes a nested payload used to end a `for...of` loop
  silently, and an `UnexpectedEndOfStreamError` stalled a complete stream.
- `InferSchema` types collection fields by their element types
  (`SliceOf(GOB_STRING)` as `string[]`, `MapOf(GOB_STRING, GOB_INT)` as
  `Map<string, bigint>`), as documented, instead of `unknown[]` and
  `Map<unknown, unknown>`. `SliceField`, `MapField`, `ArrayField` and
  `ElemType` take their element types as type parameters, with defaults, so
  existing annotations still compile; code that relied on the loose types
  may not.

### New

- `DecodeOptions.wrapInterfaces` (default `false`). When set, every non-nil
  interface value decodes to a `GobInterface`: a struct field, a slice or
  array element, a map key or value, and a top-level interface value. Its
  `goName` is the name Go registered the type under, as sent (`"int64"`,
  `"main.Celsius"`, `"time.Time"`, `"*main.Point"`); its `type` describes
  the concrete type (a `GOB_*` constant, `SliceOf`/`ArrayOf`/`MapOf`,
  `Marshaler(name, kind)`, or for a struct the `Schema` its `GobObject`
  carries, which keeps its `goName`). A nil interface is still `null`. A
  wrapped value re-encodes under the same name with a type Go accepts, so
  `int(1)` and `int64(1)` keys of a `map[any]T` stay apart and a top-level
  `any` holding a struct round-trips. A value a codec decoded re-encodes
  only through the same codec. A non-boolean option is a `RangeError`.
- `SliceOf`, `MapOf` (its element, not its key) and `ArrayOf` take the
  element type as a function, called once, the first time it is read, so a
  collection can contain itself: `const S: SliceField = SliceOf(() => S)` is
  Go's `type S []S`. The element type parameter's type is exported as
  `ElemType`. A collection met again while its element resolves gets its
  type ID there, as in Go, so each such type is defined once, and another
  descriptor of the type reached through it (a field `SliceOf(A)` for
  `A = ArrayOf(() => SliceOf(A), 2)`) shares the ID; Go refused that
  stream before. Build each self-referential type once and reuse it.
- The decoder builds one descriptor per wire type and shares it: two decoded
  values of one type have the same `schema` object, and a collection type's
  descriptor is the same object wherever it appears.
- At the top level, `encode()` infers `GOB_INTERFACE` for an array's
  elements, or a `Map`'s keys or values, when any of them is `null` or a
  `GobInterface`, so a decoded `[]any` or `map[any]T` re-encodes with no
  options whatever its first entry (it used to depend on Go's map order).
- `encode(null)` writes a top-level nil interface, the bytes Go's
  `Encode(&x)` writes for a nil `x` of type `any`. `undefined` is still an
  error.
- `EncodeOptions.maxDepth`, validated as `DecodeOptions.maxDepth` is.
- CI: `.github/workflows/test.yml` runs the tests, with Go for the
  cross-validation, and both type checks on every push and pull request.
  The tests run with a 30 s per-test timeout (`bun run test`, which is
  `bun test --timeout 30000`), in CI and locally.

### Fixed

- `feed()` is amortized linear. It copied the whole buffer on every call,
  so 16 MiB fed in 16 KiB chunks took 5.7 s; it now takes about 40 ms.
- `register()` on a decoder no longer writes into the
  `DecodeOptions.registry` Map it was given.
- An interface value that cannot be encoded is named by its kind (an
  array, a `Map`, a `Date`, a `GobEncoded`), not as "a plain object", with
  pointers to `GobInterface` and `wrapInterfaces`.
- A stack overflow is recognised reliably, so deep values are reported as
  nesting errors under Node too.

### Documentation

- An absent marshaler field (`time.Time`, `uuid.UUID`: Go's zero value or
  a nil pointer, which Go omits alike) decodes to `null`, and `null`
  re-encodes as absent; an explicitly set zero value is sent.
- A nil Go map and an empty one both decode to an empty `Map`; set a map
  field to `null` to send Go a nil map.
- Hash flooding: the engines hash number and `bigint` `Map` keys with fixed
  functions, so a hostile map of colliding keys decodes in quadratic time.
  Bound the input you accept from untrusted sources.

## v0.1.0

The first release. gobts reads and writes Go's `encoding/gob` wire format in
TypeScript, with no runtime dependencies, as ES modules for Bun, Node 20+ and
browsers. Streams decode without a schema, into plain values and `GobObject`s
that carry their field names, type name and a schema. To encode, describe the
Go type with a `Schema` (`SliceOf`, `MapOf`, `ArrayOf`, `Marshaler`,
`SemanticType` and the `GOB_*` primitives), and `InferSchema` gives the
matching TypeScript type. Go `int` and `uint` are `bigint`; `time.Time` and
`uuid.UUID` have opt-in codecs (`DEFAULT_CODECS`, `gobts/codecs`).

gobts is installed from the release tarball or the tagged source, not from the
npm registry; see the README.

### Wire compatibility

- Every value gobts writes is checked by decoding it in Go (`go_verify`), and
  every Go-written fixture decodes to its JSON sidecar. Go's output is the
  reference: where a round trip in TypeScript and Go disagree, gobts is wrong.
- Interface values are read and written the way `encoding/gob` does: the type
  definitions they need sit inside the value, a top-level interface value (type
  ID 8) spans messages, and interfaces nest. Decoding an interface needs no
  registration.
- A struct decoded from an interface slot keeps the name Go registered its
  type under as `GobObject.goName` (`"main.Point"`, or `"*main.Point"` after
  `gob.Register(&Point{})`), so it re-encodes into the same interface without
  setup. For a `GobObject` in an interface slot the encoder uses its `goName`,
  then the name registered with `encoder.register(goName, schema)`, which is
  keyed by the schema's name, then the bare type name. It takes the object's
  own schema, falling back to the registered one.
- `GobInterface(goName, type, value)` puts any value in an interface position,
  not only a struct: `new GobInterface('int', GOB_INT, 42n)`,
  `new GobInterface('map[string]int', MapOf(GOB_STRING, GOB_INT), m)`. On its
  own it is a top-level interface value, as Go writes `Encode(&x)` for `x` of
  type `any`. A nil interface is `null` both ways, map keys included.
- Recursive types encode: `Schema.ref(() => NodeSchema)` lets a schema refer to
  itself or to a schema declared later. The encoder gives a type its ID before
  describing its fields, so each type is defined once, as Go does. A type that
  contains itself through slices, arrays or maps alone (`type S []S`) decodes,
  but no `Schema` can describe it: a decoded struct holding one has an
  undefined `schema`, and encoding it is a `GobEncodeError`.
- Type names follow Go: a struct first reached as a map key or array element,
  or a marshaler sent through a pointer, has no name on the wire, and a decoded
  type without a name re-encodes without one.
- User type IDs start at 65. A fresh Go process gives its first type ID 64;
  the difference is harmless, since IDs are per-stream labels.

### Marshalers and codecs

- A `GobEncoder`, `BinaryMarshaler` or `TextMarshaler` value with no codec
  decodes to `GobEncoded`, which records which of the three it was (`kind`).
  The encoder writes a `GobEncoded` back verbatim, bypassing any codec, so an
  unknown marshaler value round-trips byte for byte.
- A codec's `kind` is read both ways. The decoder applies a codec only to
  values of its kind and leaves any other as `GobEncoded`; the encoder writes
  a codec's values as its kind, so `encode(id, { marshalerType: 'UUID' })`
  writes a `BinaryMarshaler` value, and naming a different `marshalerKind` is
  a `GobEncodeError`. `time.Time` implements both `GobEncoder` and
  `BinaryMarshaler`; gob uses `GobEncoder`, so `TimeCodec` is a `'gob'` codec.
- Codecs are looked up by the wire's type name. A marshaler value Go sent
  without one (behind a pointer, in a map or array, and so on) stays
  `GobEncoded` with `typeName` `''`; decode its `data` with the codec by
  hand.
- A decoded struct carries a schema that describes its marshaler fields as
  marshalers, so a decoded `Event{At time.Time, ID uuid.UUID}` re-encodes into
  a stream Go reads, with or without codecs.
- `TimeCodec` accepts exactly what Go's `time.Time.UnmarshalBinary` accepts:
  version 1 in 15 bytes, version 2 (an offset with seconds) in 16. A
  well-formed time a `Date` cannot hold (beyond year 275760, or with an
  out-of-range nanosecond field) stays `GobEncoded`, so it survives a round
  trip. `UuidCodec` takes exactly 16 bytes.
- A codec may return `KEEP_ENCODED` to leave a value as `GobEncoded`. Any error
  a codec throws is reported as a `GobDecodeError` or `GobEncodeError` naming
  the marshaler type, with the codec's error as its `cause`.

### Strings

- Strings must be valid UTF-8, as Go's text is. By default a string (or a type
  or interface name) that is not raises `GobDecodeError`;
  `DecodeOptions.stringErrors: 'replace'` decodes it with U+FFFD instead, which
  can make distinct Go map keys collide.
- A leading byte order mark is part of a Go string and is kept.
- Map keys that differ in Go but are equal in JavaScript (struct keys, which
  become fresh objects, and interface keys such as `int(1)` and `uint(1)`)
  collapse to one entry, the last one read.

### Hostile input

Decoding untrusted bytes is safe and bounded. Errors are `GobDecodeError`,
never a raw `RangeError` or stack overflow.

- Type IDs, field deltas, element counts, array lengths, message length (at
  most `MAX_MESSAGE_SIZE`, 1 GiB) and interface name length are validated
  before use; no count drives an allocation on its own.
- Nesting is limited to `DecodeOptions.maxDepth` (default
  `DEFAULT_MAX_DEPTH`, 1000), with a backstop for the engine's own stack.
- The struct fields a decoder fills with zero values are paid for out of one
  zero-value budget per decoder: 1,048,576 to start, plus
  `DecodeOptions.zeroValueBudget` (default `DEFAULT_ZERO_VALUE_BUDGET`, 64)
  for every byte of every message body read, less each struct value's field
  count. A wide definition followed by many tiny values cannot make decoding
  cost more than the stream's size allows. Only nearly all-zero wide structs
  come near it: a top-level slice of 5,156 all-zero 300-field structs
  decodes, and 5,157 do not, as in pygob and gobdotnet. `0` allows the floor
  alone, `Infinity` turns the check off, and a negative, fractional or NaN
  value is a `RangeError`.
- A field named `__proto__` is an ordinary field.
- A stream cut off between values raises `EndOfStreamError`; one cut inside a
  value raises `UnexpectedEndOfStreamError` and rolls the decoder back, type
  definitions and budget included, so `feed()` more bytes and retry.

### Not done, on purpose

- Duplicate map keys in a decoded map are not an error; the last one wins.
- The package is not published to any registry.
