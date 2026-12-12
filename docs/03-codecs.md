---
title: Codecs
---

# Codecs

Go types that implement `GobEncoder`, `BinaryMarshaler`, or `TextMarshaler`
appear on the wire as opaque bytes tagged with a type name. A codec is the
translation between those bytes and a native TypeScript value.

Without a codec, such a value decodes to a `GobEncoded`: the type name, the raw
bytes, undisturbed, and the marshaler `kind` the bytes came from (`'gob'`,
`'binary'` or `'text'`). The encoder writes a `GobEncoded` back verbatim, as the
same kind, without consulting any codec, so a decoded value always re-encodes to
the bytes it came from.

Codecs ship as separate entry points so applications that only move scalars
never pull them in:

```ts
import { DEFAULT_CODECS } from 'gobts/codecs';
import { TimeCodec } from 'gobts/codecs/time';
import { UuidCodec } from 'gobts/codecs/uuid';
```

`DEFAULT_CODECS` is `{ Time: TimeCodec, UUID: UuidCodec }`.

## Type names on the wire are unqualified

Codecs are keyed by the **unqualified** Go type name — `"Time"`, `"UUID"` — the
name `reflect.Type.Name()` returns. This is distinct from `interface{}` concrete
type registration, which uses the package-qualified name (`"main.Point"`). Using
the wrong one is a silent mismatch, not an error.

## time.Time

`time.Time` implements both `GobEncoder` and `BinaryMarshaler`. gob uses
`GobEncoder` when a type implements both, so a time always arrives as a
`'gob'` marshaler value, and `TimeCodec` is a `'gob'` codec. Go rejects a
`time.Time` written as `'binary'`.

:::examples time-values

`Date` stores UTC milliseconds and nothing else, so three things are lost in
both directions: sub-millisecond precision, the timezone offset, and the IANA
zone name. Encoded values always carry the UTC sentinel. Register a custom codec
if you need nanosecond or offset fidelity, or decode without a codec: the
`GobEncoded` keeps every bit.

The codec accepts exactly what Go's `Time.UnmarshalBinary` accepts: version 1,
15 bytes, and version 2, 16 bytes, which Go writes when the zone offset is not a
whole number of minutes (local mean time, in zones before 1900 or so). Any other
length or version is a `GobDecodeError`. A well-formed time that a `Date`
cannot hold, more than about 275,000 years from 1970, decodes to a `GobEncoded`
instead of an Invalid Date, and re-encodes unchanged.

## uuid.UUID

`uuid.UUID` is a `BinaryMarshaler` — 16 raw bytes. It decodes to the canonical
hyphenated lowercase string, matching what `crypto.randomUUID()` produces, which
keeps it JSON-friendly and directly comparable.

:::examples uuid-values

## Writing your own

A `Codec<T>` declares its kind and converts in both directions. Register it on
the encoder, the decoder, or both, under the Go type's unqualified name.

The kind is the Go interface gob uses for the type: `'gob'` for a
`GobEncoder`, which gob prefers when a type implements several, otherwise
`'binary'` for a `BinaryMarshaler`. (The wire also has a `'text'` kind, for
`TextMarshaler`, which Go's encoder does not use.) The decoder applies a codec only to values of its
kind and leaves any other as a `GobEncoded`, since one Go type's `GobEncode`
and `MarshalBinary` need not write the same bytes. The encoder writes a codec's
values as its kind, so `encode(value, { marshalerType })` needs no
`marshalerKind`; naming a different one is a `GobEncodeError`.

:::examples custom-marshaler

`decode()` should accept exactly the bytes the Go type's own unmarshal method
accepts, and throw on anything else. For bytes that are well formed but that
`T` cannot represent, it returns `KEEP_ENCODED`, and the decoder hands back a
`GobEncoded` instead. Whatever a codec throws reaches you as a `GobDecodeError`
(or, from `encode()`, a `GobEncodeError`), with the codec's error as its
`cause`.

## Re-encoding decoded structs

A decoded struct's `GobObject` carries a schema built from the stream's type
definitions, with each marshaler field described as `Marshaler(name, kind)`,
and a struct from an interface field carries the name Go registered it under
(`goName`). So `encoder.encode(obj)` writes it back with no setup. A field that
decoded to a `GobEncoded` is written verbatim. A field a codec decoded (a
`Date`, say) needs the same codec on the encoder.
