---
title: Encoding and Decoding
---

# Encoding and Decoding

`encode(value, options?)` and `decode(bytes, options?)` are one-shot
conveniences that build a fresh encoder or decoder per call. `GobEncoder` and
`GobDecoder` are the stream-oriented forms, and they keep type state across
messages. Encoding a struct takes a `Schema`, described on
[Schemas and Types](02-schemas.md); decoding never does.

## Scalars

Scalar values (integers, floats, booleans, strings) need no schema at all: the
wire type is inferred from the value itself.

:::examples encode-scalars

## Collections

A top-level slice or map carries no struct schema, so the element type, and for
maps the key type, has to be named explicitly. The same applies to empty
collections, where there is no value to infer from.

:::examples encode-slice

Maps decode to `Map` instances rather than plain objects, because gob map keys
are not necessarily strings.

:::examples encode-map

## Streaming

Reusing one `GobEncoder` across messages is what makes gob cheap for RPC: each
type definition is written once, before the first value that needs it, and never
repeated. `bytes()` drains the accumulated buffer while preserving that type
state; `reset()` clears it to start a fresh stream. On the read side a
`GobDecoder` yields every value in the buffer, and `feed()` appends more bytes
at any time, which is how you drive it from a socket or a chunked HTTP body.
`feed()` copies the bytes, so you may reuse your chunk buffer, and its cost is
linear in the bytes fed, however small the chunks.

:::examples stream-multiple-values

`gobts` has no async API. Wrap the decoder in your own chunk loop: the caller
owns whatever stream they put around it, and the library never opens, closes, or
manages one.

## End of stream

`decode()` throws `EndOfStreamError` when the buffer ends cleanly between two
values; `tryDecode()` reports it as `{ ok: false }` instead. End of stream is
never swallowed silently, so a partial message cannot be mistaken for a complete
one.

A buffer that ends partway through a value, inside a message or between the
messages of a value that spans several, is different. `decode()` throws
`UnexpectedEndOfStreamError` and consumes nothing, so the same call succeeds once
`feed()` has supplied the rest. `tryDecode()` returns `{ ok: false }` here too,
since the rest may still be on its way; `hasMore()` tells the two cases apart,
staying `true` while a partial value is buffered.

:::examples end-of-stream

Corrupt data inside a well-framed message is a `GobDecodeError` that skips the
messages the value took, so the next `decode()` reads on. A corrupt message
length is different, since nothing then says where the next message starts: a
length prefix longer than 8 bytes, or a length at or past `MAX_MESSAGE_SIZE`,
is a fatal framing error. After it `hasMore()` is `false`, and every later
`decode()` or `tryDecode()`, and so a `for...of` loop, throws a
`GobDecodeError` saying the stream is unusable, with the framing error as its
`cause`. It never reports a clean end.

## Reading untyped structs

Without a registered factory, a struct decodes to a `GobObject`: the Go type
name plus the field names and values that arrived on the wire, and a schema, so
it re-encodes as it is. A struct from an interface field also keeps the name Go
registered its type under, as `goName` (see
[Go Interoperability](04-go-interop.md#interface-fields)).

:::examples dynamic-field-access

`GobObject` deliberately does not support bracket access (`obj['X']`). That
would require a `Proxy`, which carries a measurable performance cost and
confuses structured clone.

## Errors

The library's own error classes extend `GobError`, which extends `Error`.
`EndOfStreamError` is not a `GobDecodeError`; `UnexpectedEndOfStreamError` is.

| Class | Raised when |
|---|---|
| `GobDecodeError` | The wire data is malformed, references an unknown type, nests deeper than `maxDepth`, overdraws the zero-value budget, holds a string that is not valid UTF-8 (unless `stringErrors: 'replace'`), holds a map whose keys, distinct in Go, decode equal (see [Limitations](05-limitations.md)), or a codec rejects its bytes. An error a codec or a registered factory throws is wrapped in one, as its `cause`, even an `EndOfStreamError`, so it can never end or stall the stream |
| `UnexpectedEndOfStreamError` | The buffer ended partway through a value (a `GobDecodeError`) |
| `EndOfStreamError` | The buffer ended cleanly between two values (a `GobError`, not a `GobDecodeError`) |
| `GobEncodeError` | A value does not fit its field type (see below), a struct value has a key its schema lacks, a marshaler value has no codec of its kind, an interface value has no Go name or schema, an interface type name is over the 1,024 bytes Go's decoder accepts, a value nests deeper than `EncodeOptions.maxDepth` or exhausts the call stack, or a schema is unsupported. An error thrown by your own code while encoding (a getter, a `SemanticType`'s `encode`, a codec) is wrapped in one, as its `cause` |
| `RangeError` | A `DecodeOptions` value is out of range (`maxDepth`, `stringErrors`, `zeroValueBudget` or `wrapInterfaces`), or `EncodeOptions.maxDepth` is |

`decode<T>()` is an unchecked cast, like `as T`: it never checks the decoded
value against `T`, and decoded values are not checked against a schema. The
encoder does check every value against its field type as it writes it, since
JavaScript's own conversions would write garbage. A field takes the types its
decoder produces: a `boolean` for `GOB_BOOL`; a `bigint` in range, or a safe
integer `number`, for `GOB_INT` and `GOB_UINT` (non-negative); a `number` for
`GOB_FLOAT`; a `string` (with no lone UTF-16 surrogate, which UTF-8 cannot
encode), a `Uint8Array` or a `Complex` for `GOB_STRING`, `GOB_BYTES` and
`GOB_COMPLEX`; an array for a slice or an array; a `Map` for a
map; a `GobObject` or a plain object, with no keys its schema lacks, for a
struct; and for a `Marshaler(name, kind)` field, a value its codec takes, or a
`GobEncoded` of the field's kind. Anything else is a `GobEncodeError` that names the field (`Outer.Items[3]
> Point.X`), the Go type and what it got. The limits that turn a hostile stream
into a `GobDecodeError` are listed under [Limits](05-limitations.md#limits).
