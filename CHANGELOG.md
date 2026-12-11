# Changelog

All notable changes to gobts are tracked here. The format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
- `GobInterface(goName, type, value)` puts any value in an interface position,
  not only a struct: `new GobInterface('int', GOB_INT, 42n)`,
  `new GobInterface('map[string]int', MapOf(GOB_STRING, GOB_INT), m)`. On its
  own it is a top-level interface value, as Go writes `Encode(&x)` for `x` of
  type `any`. A nil interface is `null` both ways, map keys included.
- Recursive types encode: `Schema.ref(() => NodeSchema)` lets a schema refer to
  itself or to a schema declared later. The encoder gives a type its ID before
  describing its fields, so each type is defined once, as Go does.
- Type names follow Go: a struct first reached as a map key or array element,
  or a marshaler sent through a pointer, has no name on the wire, and a decoded
  type without a name re-encodes without one.
- User type IDs start at 65. Go's `firstUserId` is 64 and a fresh Go process
  gives its first type ID 64; the difference is harmless, since IDs are
  per-stream labels.

### Marshalers and codecs

- A `GobEncoder`, `BinaryMarshaler` or `TextMarshaler` value with no codec
  decodes to `GobEncoded`, which records which of the three it was (`kind`).
  The encoder writes a `GobEncoded` back verbatim, bypassing any codec, so an
  unknown marshaler value round-trips byte for byte.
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
  budget per decoder: 1,048,576 to start, plus 64 for every byte of every
  message read. A wide definition followed by many tiny values cannot make
  decoding cost more than the stream's size allows. Real data, mostly-zero
  wide structs included, stays well inside it.
- A field named `__proto__` is an ordinary field.
- A stream cut off between values raises `EndOfStreamError`; one cut inside a
  value raises `UnexpectedEndOfStreamError` and rolls the decoder back, type
  definitions and budget included, so `feed()` more bytes and retry.

### Not done, on purpose

- Duplicate map keys in a decoded map are not an error; the last one wins.
- The package is not published to any registry.
