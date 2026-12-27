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
- **Codecs match by type name, and Go does not always send one.** A
  `time.Time` reached through a pointer, a map or an array, among others,
  arrives unnamed and stays a `GobEncoded`; decode it with the codec yourself
  (see [Codecs](03-codecs.md#values-that-arrive-without-a-name)).
- **Encoding `interface{}` needs the Go type's name.** Register a struct's
  schema, or wrap any value in a `GobInterface`. Decoding never does, since the
  stream is self-describing. A decoded struct keeps the name as `goName` and
  re-encodes as it is, but other interface values come back unwrapped and
  without it, so re-encoding one takes a `GobInterface` (see
  [Go Interoperability](04-go-interop.md#values-other-than-structs)), unless
  you decode with `wrapInterfaces`, which returns each interface value as a
  `GobInterface` that re-encodes as it came (see
  [Keeping the Go type of decoded values](04-go-interop.md#keeping-the-go-type-of-decoded-values)).
- **Strings must be valid UTF-8 to decode.** A Go `string` may hold any bytes;
  the decoder throws `GobDecodeError` on one that is not UTF-8, unless
  `DecodeOptions.stringErrors` is `'replace'`, which decodes invalid sequences
  as U+FFFD and loses the original bytes. Use `[]byte` for binary data.
  Encoding a string with a lone UTF-16 surrogate, which UTF-8 cannot encode,
  is a `GobEncodeError`: the encoder never changes a string silently.
- **`SemanticType` converts on encode only.** The decoder returns the underlying
  wire primitive; convert after decoding.
- **A top-level array's length is not preserved.** `[3]int` decodes to a
  `bigint[]` of length 3, which re-encodes as a slice; pass `arrayLength: 3` to
  `encode()` to restore wire fidelity. An array in a decoded struct keeps its
  length in the struct's schema.
- **Map ordering is non-deterministic**, so byte-level comparison of
  map-containing streams is unreliable. Compare decoded values.
- **Distinct Go map keys can be equal here.** A decoded map is a JavaScript
  `Map`, which compares keys with SameValueZero, so keys Go keeps apart can be
  one key here: in a `map[any]T`, `int(1)`, `int64(1)` and `uint(1)` all decode
  to `1n`; in a `map[float64]T`, every NaN key (each unequal to the others in
  Go) is the same `NaN`; with `stringErrors: 'replace'`, invalid UTF-8 keys can
  decode to the same string. Rather than keep the last of them silently, the
  decoder throws `GobDecodeError` for a map that ends up with fewer entries
  than the stream sent, saying how many keys were lost. Decode with
  `wrapInterfaces` to keep interface keys apart (the keys are then
  `GobInterface`s, which never collide), keep `stringErrors: 'strict'`, and
  decode marshaler keys without codecs. A map with several NaN keys does not
  decode. Struct and array keys decode to fresh objects, so they never collide,
  but `get()` cannot find them by value: iterate the map instead.
- **Recursive types need an explicit type.** `Schema.ref(() => Node)` lets a
  schema refer to itself, and `SliceOf(() => S)` a slice (or a map or an
  array) contain itself, but TypeScript cannot infer the type of a constant
  whose initializer mentions it, so spell it out (see
  [Recursive types](02-schemas.md#recursive-types)).
- **No async API.** Drive `decoder.feed()` from your own chunk loop for
  WebSocket or Node stream sources.

## Limits

Decoding untrusted bytes is safe and bounded. A stream past any of these limits
is a `GobDecodeError`, never a raw `RangeError`, a stack overflow, or an
allocation the input did not pay for. pygob and gobdotnet enforce the same
limits.

| Limit | gobts | Option |
|---|---|---|
| Message size | A body of 1 GiB or more (`MAX_MESSAGE_SIZE`) is refused before any of it is buffered. Go's own cap is 8 GiB on 64-bit platforms (1 GiB on 32-bit). | none |
| Nesting depth | 1,000 levels (`DEFAULT_MAX_DEPTH`) | `maxDepth` |
| Zero-value budget | 1 Mi (1,048,576) struct fields, plus 64 per byte of message body | `zeroValueBudget` |
| Interface type name | 1,024 bytes of UTF-8, as in Go; the encoder refuses to write a longer one (`GobEncodeError`) | none |
| Type IDs | Go's `int32` range; a stream defines its own types from 64 up, each once, as Go does | none |
| Counts and lengths | Checked against the bytes present, never allocated ahead; an array's count must equal its type's length | none |
| Strings | Valid UTF-8 | `stringErrors` |

All of them are `DecodeOptions` for `new GobDecoder(bytes, options)` and
`decode(bytes, options)`; an option out of range is a `RangeError`.

### Nesting depth

A self-referential Go type (`type S []S`, or a linked list through an
interface) lets a stream nest one level per byte, so the decoder follows at
most `maxDepth` levels and rejects deeper values. Node's default stack holds
about 1,500 levels of the deepest shape; raise the limit only with a bigger
stack (`node --stack-size=…`). Past the stack, the overflow is still reported
as a `GobDecodeError`.

The encoder enforces the same limit, `EncodeOptions.maxDepth` (default
`DEFAULT_MAX_DEPTH`, given to the `GobEncoder` constructor or `encode()`),
counting levels exactly as the decoder does: one for each nested value that is
not a basic type (a struct, a slice, an array, a map, an interface value, nil
ones included, or a marshaler), with a top-level struct not counted. So a value
that encodes at depth N decodes at depth N, and a deeper one is a
`GobEncodeError` naming where it is. The JavaScript stack runs out first only
past the default: under Node's default stack the encoder writes about 1,300
levels of a linked list through interface values, the deepest shape, and Bun
about 6,500. Exhausting the stack, in a value or in a type that nests too
deeply, is a `GobEncodeError` too, and the encoder is usable afterwards.

### Hash flooding

The limits above bound memory and nesting, but not every cost. The decoder
builds each Go map as a JavaScript `Map`, and the engines hash number and
`bigint` keys with fixed, unseeded functions, so a hostile stream can carry
keys chosen offline to share a hash bucket, which makes inserting them
quadratic. Measured: a `map[int64]T` of 20,000 such keys, about 200 KB, takes
1.2 s to decode under Node 24 instead of 5 ms, and a `map[float64]T` of 20,000
such keys 0.4 s under Node and 0.3 s under Bun 1.3, each four times longer for
every doubling. gobts has no remedy that keeps decoded maps plain `Map`s, so
when the input is untrusted, bound the bytes you accept per stream, or decode
in a worker you can stop.

### The zero-value budget

A decoded struct holds every field its type declares, with a zero value for
each one the wire omits, and gob omits zero fields, so a struct value can cost
far more fields than bytes: a stream could define a type with 50,000 fields and
follow it with one-byte values. Each decoder therefore fills at most 1,048,576
fields plus 64 for every byte of every message body it reads (the bytes after
each length prefix, type definitions included), and spends a struct type's
field count on each struct value. Going past it is a `GobDecodeError` that
names the option.

A struct value that takes at least one byte for every 64 fields it declares
pays its own way, so only values that are almost entirely zero draw on the
floor. For example, Go's `make([]Wide300, n)`, a top-level slice of all-zero
values of a struct with 300 `int` fields (`F0` to `F299`), costs one byte per
element: with `n` = 5,156 (a 7.6 KB stream) it decodes, and with 5,157 it is
refused. pygob and gobdotnet draw the line at the same element.

`zeroValueBudget` sets the fields allowed per byte (default
`DEFAULT_ZERO_VALUE_BUDGET`, 64). Raise it for data you trust to be sparse, set
it to `0` to allow only the 1,048,576, or pass `Infinity` to turn the check off:

```ts
import { decode } from 'gobts';

decode(bytes, { zeroValueBudget: 1024 });
decode(bytes, { zeroValueBudget: Infinity });
```

## Performance

`gobts` is not a high-performance serializer, and it does not try to compete
with `msgpack-javascript`, `@bufbuild/protobuf`, or the engine's built-in
`JSON.stringify`/`JSON.parse`, which it trails by a wide margin. Measured with
`bun bench/index.bench.ts` on an AMD Ryzen 9 5950X under Bun 1.3.13 (averages;
your numbers will differ):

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

The gap is worst on tiny payloads, where gob's per-message framing and type
definitions dominate, and narrows on larger ones. It follows from the engine's
native JSON routines versus per-object allocation in TypeScript, `bigint`
arithmetic, and `Map` lookups. Decoding is the cheaper direction.

The practical lever is encoder reuse: keeping one `GobEncoder` for a stream
emits each type definition once, and brings a Point message down to about
3 µs.
