---
title: Overview
---

# gobts

`gobts` is a pure TypeScript port of Go's `encoding/gob` binary serialization
format that interoperates both ways: a stream Go's encoder writes decodes here,
and a stream `gobts` writes decodes in Go, within the limits on
[Limitations and Performance](05-limitations.md#limits). Every value it writes
is checked by decoding it in Go, and every Go-written test fixture decodes to
the value Go encoded.

It has no runtime dependencies, only platform built-ins (`Uint8Array`,
`DataView`, `TextEncoder`/`TextDecoder`, `Map`, `bigint`), and runs on Node 20+,
Bun 1.1+ and modern browsers. It is ESM only.

To look inside a gob stream without writing any code or knowing its types, use
[gobspect](https://github.com/codepuke/gobspect/blob/main/docs/00-overview.md),
a Go library that decodes any stream into a structured tree, and its command
line tool, [gq](https://github.com/codepuke/gobspect/blob/main/cmd/gq/docs/00-overview.md),
which queries streams the way jq queries JSON. gobspect's
[wire format reference](https://github.com/codepuke/gobspect/blob/main/docs/03-wire-format.md)
describes the bytes this library reads and writes.

## Installation

`gobts` is not published to the npm registry. Install the tarball attached to
the GitHub release, with npm or Bun:

```sh
npm install https://github.com/codepuke/gobts/releases/download/v0.1.0/gobts-0.1.0.tgz
bun add https://github.com/codepuke/gobts/releases/download/v0.1.0/gobts-0.1.0.tgz
```

Or let npm build it from the tagged source, which its `prepare` script
compiles:

```sh
npm install github:codepuke/gobts#v0.1.0
```

Do not `npm install gobts`: a package of that name on the registry, if there is
one, is not this library.

The rest of these pages cover [encoding and decoding](01-encoding-decoding.md),
[schemas](02-schemas.md), [codecs](03-codecs.md) for marshaler types such as
`time.Time`, [interoperating with Go](04-go-interop.md), and the
[limitations](05-limitations.md).

## Encoding a value

A schema describes a Go struct to the encoder. Encoding a struct needs one;
decoding never does, because gob streams are self-describing.

:::examples encode-struct

Go's `int` is 64 bits wide, so `gobts` represents every gob integer as a
`bigint`. It never silently narrows to `number`, which would lose precision
above `Number.MAX_SAFE_INTEGER`. Convert with `Number(x)` when you know a value
is in range.

## Decoding a value

:::examples decode-struct

A struct with no registered factory decodes to a `GobObject`, which exposes the
field names carried on the wire. See
[Reading untyped structs](01-encoding-decoding.md#reading-untyped-structs).

## Type mapping

| Go type | TypeScript type | Notes |
|---------|-----------------|-------|
| `int` / `int64` | `bigint` | All integer sizes decode to `bigint` |
| `uint` / `uint64` | `bigint` | Sign is tracked by the schema, not the value type |
| `bool` | `boolean` | |
| `float64` | `number` | |
| `float32` | `number` | Encoded as float64 on the wire |
| `complex128` | `Complex` | `{ re: number, im: number }` |
| `string` | `string` | UTF-8; invalid UTF-8 throws unless `stringErrors: 'replace'` |
| `[]byte` | `Uint8Array` | |
| `[]T` | `T[]` | |
| `[N]T` | `T[]` | N elements. An absent field (Go omits only a nil `*[N]T`) decodes to `null`, like an absent struct field. A decoded struct's schema keeps the length; a top-level array does not |
| `map[K]V` | `Map<K, V>` | Preserves non-string key types |
| `struct` | `GobObject` | Or a typed plain object with a registered factory |
| `interface{}` | `unknown` | Concrete value is embedded in the stream; a struct keeps its Go name as `goName`. With `wrapInterfaces`, every interface value is a `GobInterface` |
| `time.Time` | `Date` | With `DEFAULT_CODECS`; millisecond precision, UTC only. A value Go sent without its type name stays a `GobEncoded` (see [Codecs](03-codecs.md#values-that-arrive-without-a-name)) |
| `uuid.UUID` | `string` | With `DEFAULT_CODECS`; canonical hyphenated lowercase. Likewise a `GobEncoded` without its type name |
| `time.Duration` | `bigint` | Nanoseconds, via `GOB_DURATION` |

## Sister libraries

The same mental model (`Schema`, `SliceOf`, `MapOf`, `GOB_INT`) carries across
every port, with each spelling it idiomatically for its host language.

| Language | Library |
|----------|---------|
| Go | [`encoding/gob`](https://pkg.go.dev/encoding/gob) (standard library) |
| Go, without the types | [gobspect](https://github.com/codepuke/gobspect/blob/main/docs/00-overview.md) and [gq](https://github.com/codepuke/gobspect/blob/main/cmd/gq/docs/00-overview.md) (decode only) |
| Python | [pygob](https://github.com/codepuke/pygob/blob/main/docs/00-overview.md) |
| C# | [gobdotnet](https://github.com/codepuke/gobdotnet/blob/main/docs/00-overview.md) |
| TypeScript | **gobts** |
