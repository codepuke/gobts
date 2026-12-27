---
title: Go Interoperability
---

# Go Interoperability

Wire fidelity is the point of this library: bytes Go writes must read here, and
bytes written here must read in Go. The project's test suite proves the second
direction by piping encoder output to a live Go decoder subprocess.

## interface{} fields

Decoding an interface value needs no setup: the concrete value's type
definition travels inline in the stream. Encoding one needs the name the Go
side registered the type under. A struct decoded from an interface slot keeps
that name as `GobObject.goName`, so it re-encodes as it is. For a struct of
your own, `encoder.register(goName, schema)` supplies it for every `GobObject`
whose schema is the same type as `schema`: the same name and fields, so
same-named types from two packages can each have their own. A `GobObject`
built without a schema takes the registration under its `goName`, or else the
one schema registered under its `type`.

:::examples interface-values

Two details are easy to get wrong here:

- The name the **encoder** writes must be the one Go registered:
  `gob.Register(Point{})` in `package main` registers `"main.Point"`, and
  `gob.Register(&Point{})` registers `"*main.Point"`. Go builds it from the
  full import path, so a type outside `package main` is
  `"github.com/you/pkg.Point"`, not `"pkg.Point"`. Codec type names, by
  contrast, are unqualified. For a `GobObject` the encoder takes the object's
  `goName`, then the name registered for its type, and last its bare type name
  (`"Point"`), which a Go reader accepts only after
  `gob.RegisterName("Point", Point{})`.
- Every type is defined **once per stream**, where the stream first needs it.
  For a concrete type behind an interface, that is inside the interface value
  that first holds it. A second definition makes Go's decoder fail with
  "duplicate type received", so the encoder remembers what it has sent.

### Values other than structs

A `GobObject` covers structs. An interface can hold any value, though,
and Go sends ints, strings, slices and maps there too. To encode one, wrap it
in a `GobInterface` with its Go name and its gob type:

```ts
import { encode, GobInterface, Schema, SliceOf, GOB_INT, GOB_STRING, GOB_INTERFACE } from 'gobts';

const Box = new Schema('Box', { Value: GOB_INTERFACE });
encode({ Value: new GobInterface('int', GOB_INT, 42n) }, { schema: Box });
encode({ Value: new GobInterface('[]string', SliceOf(GOB_STRING), ['a', 'b']) }, { schema: Box });
```

`GobInterface` takes structs too (`new GobInterface('main.Point', PointSchema,
{ X: 3n, Y: 4n })`), with no registration. Encoded on its own, it is a
top-level interface value, which is what Go's `enc.Encode(&x)` writes for `x`
of type `any`.

The name is Go's `reflect.Type.String()`:

| Go value | Go name | gob type |
|---|---|---|
| `int`, `int64`, `uint` | `"int"`, `"int64"`, `"uint"` | `GOB_INT`, `GOB_INT`, `GOB_UINT` |
| `float64`, `bool`, `string` | `"float64"`, `"bool"`, `"string"` | `GOB_FLOAT`, `GOB_BOOL`, `GOB_STRING` |
| `[]byte` | `"[]uint8"` | `GOB_BYTES` |
| `[]int`, `[]string` | `"[]int"`, `"[]string"` | `SliceOf(GOB_INT)`, `SliceOf(GOB_STRING)` |
| `map[string]int` | `"map[string]int"` | `MapOf(GOB_STRING, GOB_INT)` |
| `main.Point` | `"main.Point"` | `PointSchema` |

Go registers the basic types and slices of them on its own, but not maps or
other composites: the Go reader must call `gob.Register(map[string]int{})`
before it can decode one. By default the decoder hands non-struct interface
values back unwrapped (`42n`, `['a', 'b']`) and without their Go name, so
re-encoding one takes a `GobInterface` again. A struct keeps its name as
`goName`.

### Keeping the Go type of decoded values

With `DecodeOptions.wrapInterfaces`, the decoder returns every non-nil
interface value as a `GobInterface`, wherever it is: a struct field, a slice or
array element, a map key or value, or a top-level interface value.

```ts
import { decode, encode, GobInterface, GobObject } from 'gobts';

// Go: enc.Encode(Box{V: Celsius(21.5)}), with gob.Register(Celsius(0))
const box = decode<GobObject>(bytes, { wrapInterfaces: true });
const v = box.get('V') as GobInterface;
v.goName; // 'main.Celsius'
v.type;   // GOB_FLOAT: a named basic type travels as its base type
v.value;  // 21.5

encode(box); // Go reads Box{V: Celsius(21.5)} back
```

`goName` is the name as sent, and `type` is the descriptor of the concrete
type the decoder builds once per type: the `GOB_*` constant for a basic type,
`SliceOf`, `ArrayOf` or `MapOf` for a collection, `Marshaler(name, kind)` for a
marshaler, and for a struct the `Schema` its `GobObject` carries. Structs are
wrapped too, and the `GobObject` inside keeps its `goName`. A nil interface is
still `null`.

A wrapped value re-encodes under the same name, with a type Go accepts. The
`int(1)` and `int64(1)` keys of a `map[any]T` stay apart, and a top-level
interface value holding a struct goes back as an interface value, which is
what Go needs to decode it into an `any`. Two things re-encode only with help:
a value a codec decoded (a `Date`) needs the same codec on the encoder (decode
without codecs for a byte-exact round trip), and a factory's output
(`registry` or `register()`), which may hold only the struct's fields, is
written by field name through the struct's schema. With the option on,
`decode()` of a top-level interface value returns the `GobInterface`, not the
bare value.

A nil interface is `null` in both directions, map keys included: Go's
`map[any]int{nil: 1, "a": 2}` decodes to a `Map` whose `get(null)` is `1n`, and
a `null` key encodes as a nil interface. At the top level, `encode(null)` writes
a nil interface value, as Go's `Encode(&x)` does for a nil `x` of type `any`
(`undefined` is an error). A top-level array or `Map` whose elements, keys or
values include a `null` or a `GobInterface` anywhere has interface elements,
keys or values, so a decoded `[]any` or `map[any]T` re-encodes with no options;
a bare value beside them still needs its `GobInterface`.

### Nested interfaces

An interface can hold a struct that holds another interface, and the inner
concrete type may be new to the stream too. Go then writes its definition in
the middle of the outer value, and the layout depends on where that happens:

- **At the top level**, a definition ends the current message. The value
  carries on in the next message, and so does whatever follows the interface in
  the enclosing struct.
- **Inside another interface's value**, the definition is written into that
  value as a delimited chunk.

So an interface's byte count covers only the first chunk of its value. The
decoder ignores it and reads the value in place, as Go's own decoder does, and
the encoder writes the same layout Go does. Both directions are checked against
Go for three levels of nesting and for interfaces inside slices and maps.
gobspect's wire format reference walks through the layout under
[Interface Encoding](https://github.com/codepuke/gobspect/blob/main/docs/03-wire-format.md#interface-encoding).

### Two names, one value

An interface value carries both names: the qualified one in the interface
header, and the unqualified `CommonType.Name` in the inline type definition. The
decoded `GobObject` reports the unqualified name as `type` and the registered
one, verbatim, as `goName`. An optional decode-side factory registered with
`decoder.register()` matches on either, qualified first and unqualified as a
fallback. Registering the unqualified name is the portable choice, since it is
also what the Python and C# ports key on.

Decoding never *requires* any of this. The stream is self-describing; a factory
only lets you swap the resulting `GobObject` for a value of your own shape.

## Schema evolution

Adding and removing fields is safe, and that safety is inherited from the wire
format rather than implemented on top of it:

- Fields present in Go but absent from the TypeScript schema are decoded and
  ignored.
- Fields absent in Go but present in the schema are filled with zero values.
- Field **types** must not change within a stream. Gob has no field-level type
  negotiation.

## Zero values on the wire

Gob never sends a zero-valued field. Encoding `Point{3, 0}` writes only `X`, so
the byte stream is shorter than the one for `Point{3, 4}`. The decoder
pre-populates every field with its zero value before applying the wire's field
deltas, so the omitted `Y` comes back as `0n`.

Struct and array fields are the exception: Go sends them even when every field
or element is zero, and omits one only when it is a nil pointer (`*Point`,
`*[3]int`). Such an absent field decodes to `null`, and `null` encodes as the
nil pointer again. An array value must have exactly its type's length: the
encoder throws `GobEncodeError` for any other count, wherever the array is.

Maps differ from slices. Go omits an empty slice field (gob cannot tell it from
a nil one), but sends an empty map, since a receiver writing to a nil map
panics, and omits only a nil one. So the encoder sends an empty `Map` with no
entries, and omits a `null` one. On the way in, a nil Go map (or nil `*map`)
and an empty one both decode to an empty `Map`, which re-encodes as an empty
map: Go reads a non-nil map back. Set the field to `null` to send Go a nil
map.

:::examples zero-fields-omitted

Marshaler fields (`time.Time`, `uuid.UUID`, any `GobEncoder` or
`BinaryMarshaler` type) are absent in two cases Go treats alike: when the value
is zero (`IsZero()`, as Go's zero time is) and when it is a nil pointer. The
wire cannot tell them apart, so an absent marshaler field decodes to `null`,
with a codec or without one, and `null` re-encodes as an absent field, which Go
reads back as it was. Read such fields with optional chaining:

```ts
const created = (event.get('CreatedAt') as Date | null)?.toISOString();
```

A zero value you set yourself, such as Go's zero time as a `Date`, is sent
where Go would omit it. Go reads it back as the same zero value, so this is
harmless.

## Wire format notes

These are the behaviours most likely to surprise you when comparing output
against Go by hand. gobspect's
[wire format reference](https://github.com/codepuke/gobspect/blob/main/docs/03-wire-format.md)
describes the whole format.

- **User type IDs differ from Go's.** A fresh `gobts` encoder numbers user
  types from 65. Go numbers them from 64 in a fresh process, and assigns them
  process-wide, so a Go program that has already encoded other types uses
  higher IDs. IDs are labels local to a stream, so all of these are correct,
  but byte-level comparison against Go-generated `.gob` files is reliable
  **only for scalars**, which carry no user type IDs. For structs, slices of
  structs, and maps, decode both sides and compare values structurally.

- **Go map iteration is non-deterministic.** The key/value order in a
  map-containing stream varies between runs. Never byte-compare such output.

- **Floats are byte-reversed IEEE 754**, then encoded as an unsigned integer.
  That is deliberate: it makes trailing zeros compress.

- **An unnamed collection type carries an empty `CommonType.Name`.** Go writes
  `[]int` or `map[string]int` with no name, so the `Id` field arrives with
  delta 2, skipping the absent name; a named one, such as `type IDs []int`,
  carries `"IDs"` and its `Id` arrives with delta 1. Getting this wrong is the
  most common source of off-by-one delta bugs.

- **The first field delta is 1, not 0.** Field indices start at −1, and a delta
  of 0 terminates the struct.

- **Top-level non-struct values are singleton-wrapped**: a `0x00` byte precedes
  the value.
