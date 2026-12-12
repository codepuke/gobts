---
title: Limitations and Performance
---

# Limitations and Performance

## Limitations

- **Integers are `bigint`.** Convert with `Number(x)` when you know a value is
  at or below `Number.MAX_SAFE_INTEGER`. Values outside
  `[-(2^63), 2^63 - 1]` raise `GobEncodeError` rather than truncating.
- **`time.Time` loses offset and sub-millisecond precision** through
  `TimeCodec`. Decode without it (the `GobEncoded` keeps every bit) or register
  a custom codec for nanosecond or offset fidelity.
- **Encoding `interface{}` needs the Go type's name.** Register a struct's
  schema, or wrap any value in a `GobInterface`. Decoding never does, since the
  stream is self-describing. A decoded struct keeps the name as `goName` and
  re-encodes as it is, but other interface values come back unwrapped and
  without it, so re-encoding one takes a `GobInterface`.
- **Strings must be valid UTF-8 to decode.** A Go `string` may hold any bytes;
  the decoder throws `GobDecodeError` on one that is not UTF-8, unless
  `DecodeOptions.stringErrors` is `'replace'`, which decodes invalid sequences
  as U+FFFD and loses the original bytes. Use `[]byte` for binary data.
  Encoding a string with a lone UTF-16 surrogate writes U+FFFD in its place.
- **`SemanticType` converts on encode only.** The decoder returns the underlying
  wire primitive; convert after decoding.
- **Array length is not preserved.** `[3]int` decodes to a `bigint[]` of length
  3; re-encode with `ArrayOf(GOB_INT, 3)` to restore wire fidelity.
- **Map ordering is non-deterministic**, so byte-level comparison of
  map-containing streams is unreliable. Compare decoded values.
- **Distinct Go map keys can collapse.** A decoded map is a JavaScript `Map`,
  which compares keys with SameValueZero, so keys Go keeps apart but JavaScript
  sees as equal become one entry, and the last one read wins. In a `map[any]T`,
  `int(1)`, `int64(1)` and `uint(1)` all decode to `1n`. In a `map[float64]T`,
  every NaN key (each unequal to the others in Go) decodes to the same `NaN`.
  With `stringErrors: 'replace'`, invalid UTF-8 keys can decode to the same
  string.
  Struct and array keys decode to fresh objects, so they never collapse, but
  `get()` cannot find them by value: iterate the map instead.
- **Recursive schemas need an explicit type.** `Schema.ref(() => Node)` lets a
  schema refer to itself, but TypeScript cannot infer the type of a constant
  whose initializer mentions it, so declare the fields as an interface (see
  Schemas and Types). A type that contains itself only through slices, arrays
  or maps, with no struct in the cycle (`type S []S`), decodes, but no
  `Schema` can describe it: a decoded struct holding one has an undefined
  `schema`, and encoding that `GobObject` is a `GobEncodeError`.
- **Decoded nesting is capped.** A self-referential Go type (`type S []S`, or a
  linked list through an interface) lets a stream nest one level per byte, so
  the decoder follows at most `maxDepth` levels (`DecodeOptions`, default
  `DEFAULT_MAX_DEPTH` = 1,000) and rejects deeper values with `GobDecodeError`.
  Node's default stack holds about 1,500 levels of the deepest shape; raise the
  limit only with a bigger stack (`node --stack-size=…`). Past the stack, the
  overflow is still reported as a `GobDecodeError`.
- **Messages are capped at 1 GiB** (`MAX_MESSAGE_SIZE`). A longer declared
  length is rejected as corrupt before any of it is buffered. Element counts and
  string lengths are never trusted to size an allocation: a hostile message
  fails on the bytes it actually has.
- **Zero-filled struct fields are budgeted.** A decoded struct holds every
  field its type declares, with a zero value for each one the wire omits, and
  gob omits zero fields, so a struct value can cost far more fields than bytes:
  a stream could define a type with 50,000 fields and follow it with one-byte
  values. Each decoder fills at most 1,048,576 fields plus 64 for every byte of
  every message it reads (the bytes after each length prefix, type definitions
  included), and spends a struct type's field count on each struct value.
  Going past it is a `GobDecodeError`. A value's bytes pay for its fields
  unless nearly all of them are zero, so the tight case is a slice of wide,
  all-zero structs: Go's `make([]Wide300, 5156)`, a top-level slice of 300-field
  structs (`F0` to `F299 int`), decodes, and 5,157 elements do not.
  `DecodeOptions.zeroValueBudget` sets the per-byte rate (default
  `DEFAULT_ZERO_VALUE_BUDGET`, 64); `0` leaves the 1,048,576 floor alone, and
  `Infinity` turns the check off, for streams you trust.
- **No async API.** Drive `decoder.feed()` from your own chunk loop for
  WebSocket or Node stream sources.

## Performance

`gobts` is not a high-performance serializer, and it does not try to compete
with `msgpack-javascript` or `@bufbuild/protobuf`. The target is to stay within
a small constant factor of `JSON.stringify`/`JSON.parse` for equivalent
payloads. Measured on an AMD Ryzen 9 5950X under Bun 1.3.10:

| Scenario | gobts | JSON equivalent | Ratio |
|----------|-------|-----------------|-------|
| encode `42n` | 2.81 µs | 34 ns | ~83× |
| encode `"hello, world!"` | 2.88 µs | 43 ns | ~67× |
| decode bigint | 3.02 µs | 30 ns | ~100× |
| encode Point (cold) | 7.20 µs | 60 ns | ~120× |
| encode Point (warm encoder) | 2.53 µs | 62 ns | ~40× |
| decode Point | 6.66 µs | 83 ns | ~80× |
| decode `[]int` (1000 elements) | 103 µs | 17.8 µs | ~6× |
| decode 1000 Points | 318 µs | 75 µs | ~4× |

The shape of that gap — worst on tiny payloads, converging on larger ones — is
consistent across the Python and C# ports, and follows from V8's built-in JSON
routines versus per-object allocation in TypeScript, `bigint` arithmetic, and
`Map` lookups. At 1000 Points the overhead is roughly 4×, which is workable for
typical RPC payloads.

The practical lever is encoder reuse: keeping one `GobEncoder` for a stream
emits each type definition once and brings a Point message down to about
2.5 µs.
