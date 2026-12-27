// ---------------------------------------------------------------------------
// Complex number for gob complex128 values.
// ---------------------------------------------------------------------------

export class Complex {
  readonly re: number;
  readonly im: number;

  constructor(re: number, im: number) {
    this.re = re;
    this.im = im;
  }

  static readonly ZERO: Complex = new Complex(0, 0);

  equals(other: Complex): boolean {
    const reEq = this.re === other.re || (isNaN(this.re) && isNaN(other.re));
    const imEq = this.im === other.im || (isNaN(this.im) && isNaN(other.im));
    return reEq && imEq;
  }

  toString(): string {
    const sign = this.im < 0 || Object.is(this.im, -0) ? '' : '+';
    return `${this.re}${sign}${this.im}i`;
  }
}

// ---------------------------------------------------------------------------
// GobEncoded — opaque bytes for a marshaler type without a registered codec
// ---------------------------------------------------------------------------

/**
 * Which Go interface wrote a marshaler value's bytes: `GobEncoder` (`'gob'`),
 * `encoding.BinaryMarshaler` (`'binary'`) or `encoding.TextMarshaler`
 * (`'text'`). Each is a different wire type, and Go decodes a value only from
 * the kind its type implements.
 */
export type MarshalerKind = 'gob' | 'binary' | 'text';

/**
 * A marshaler value kept as its raw bytes: what the decoder returns for a type
 * with no codec registered, or one whose codec cannot represent the value.
 * The encoder writes it back verbatim, as the marshaler kind it came from,
 * without consulting any codec, so a decoded value always round-trips. In a
 * `Marshaler` slot it must be of the slot's kind.
 */
export class GobEncoded {
  /** The unqualified Go type name from the wire (`"Time"`); empty when Go sent none. */
  readonly typeName: string;
  readonly data: Uint8Array;
  readonly kind: MarshalerKind;

  constructor(typeName: string, data: Uint8Array, kind: MarshalerKind) {
    this.typeName = typeName;
    this.data = data;
    this.kind = kind;
  }
}

/**
 * Returned by a codec's `decode()` for bytes that are well formed but that its
 * TypeScript type cannot represent, such as a `time.Time` outside the range of
 * a `Date`. The decoder then returns the value as a `GobEncoded`, which
 * re-encodes to the same bytes. Malformed bytes should throw instead.
 */
export const KEEP_ENCODED: unique symbol = Symbol('gobts.keepEncoded');

// ---------------------------------------------------------------------------
// GobFieldType — discriminated union for field type descriptors
// ---------------------------------------------------------------------------

export interface PrimitiveField {
  readonly kind: 'primitive';
  readonly typeId: number;
}

// The collection descriptors carry their element types as type parameters,
// for InferSchema. The defaults keep annotations such as `const S:
// SliceField = SliceOf(() => S)` working.

export interface SliceField<E extends GobFieldType = GobFieldType> {
  readonly kind: 'slice';
  readonly elem: E;
}

export interface MapField<K extends GobFieldType = GobFieldType, V extends GobFieldType = GobFieldType> {
  readonly kind: 'map';
  readonly key: K;
  readonly elem: V;
}

export interface ArrayField<E extends GobFieldType = GobFieldType> {
  readonly kind: 'array';
  readonly elem: E;
  readonly length: number;
}

export interface StructField {
  readonly kind: 'struct';
  readonly schema: Schema;
}

/**
 * A reference to a struct schema that is looked up when the encoder first
 * needs it, made by `Schema.ref()`. It lets a schema refer to itself, or two
 * schemas to each other. Like a Go pointer field, its value may be `null`,
 * which the encoder omits (a nil pointer).
 */
export interface SchemaRef<S extends Schema = Schema> {
  readonly kind: 'struct';
  readonly ref: true;
  readonly schema: S;
}

export interface MarshalerField {
  readonly kind: 'marshaler';
  readonly typeName: string;
  readonly marshalerKind: MarshalerKind;
}

export interface SemanticField<T = unknown> {
  readonly kind: 'semantic';
  readonly wire: GobFieldType;
  // Method syntax, not a readonly property: TS checks property-typed function
  // parameters contravariantly, which would make SemanticField<Status>
  // unassignable to SemanticField<unknown> and so unusable inside a Schema.
  // Method parameters are checked bivariantly, which is what a field
  // descriptor needs. Type-level only — no runtime difference.
  encode(value: T): unknown;
  decode(wire: unknown): T;
  readonly zero: T;
}

export type FieldMap = Record<string, GobFieldType>;

export type GobFieldType =
  | PrimitiveField
  | SliceField
  | MapField
  | ArrayField
  | StructField
  | SchemaRef
  | MarshalerField
  | SemanticField<unknown>;

// ---------------------------------------------------------------------------
// Schema — named struct definition. Implements StructField so it can be used
// directly as a GobFieldType (nested struct shorthand).
// ---------------------------------------------------------------------------

export class Schema<out F extends FieldMap = FieldMap> {
  readonly kind = 'struct' as const;
  readonly name: string;
  readonly fields: ReadonlyArray<readonly [string, GobFieldType]>;

  // Phantom field for InferSchema — not emitted at runtime.
  declare readonly _fields: F;

  // Self-reference enables Schema to satisfy StructField.
  get schema(): Schema<F> { return this; }

  constructor(name: string, fields: F) {
    this.name = name;
    this.fields = Object.entries(fields) as ReadonlyArray<readonly [string, GobFieldType]>;
  }

  static from<F extends FieldMap>(name: string, fields: F): Schema<F> {
    return new Schema(name, fields);
  }

  /**
   * A field type referring to the schema `get` returns, called the first time
   * the encoder needs it. Use it for a struct that contains itself, which Go
   * spells with a pointer (`Next *Node`), or for two structs that contain
   * each other:
   *
   * ```ts
   * interface NodeFields extends FieldMap { V: typeof GOB_INT; Next: SchemaRef<Schema<NodeFields>> }
   * const Node: Schema<NodeFields> = new Schema('Node', { V: GOB_INT, Next: Schema.ref(() => Node) });
   * ```
   *
   * The explicit type is needed because TypeScript cannot infer the type of a
   * constant from an initializer that refers to the constant itself.
   */
  static ref<S extends Schema>(get: () => S): SchemaRef<S> {
    let schema: S | undefined;
    return {
      kind: 'struct',
      ref: true,
      get schema(): S {
        return (schema ??= get());
      },
    };
  }
}

// ---------------------------------------------------------------------------
// GobObject — decoded struct with no registered TS type
// ---------------------------------------------------------------------------

export class GobObject {
  /** The Go type name from the wire, unqualified (`"Point"`); empty when Go sent none. */
  readonly type: string;
  readonly fields: Readonly<Record<string, unknown>>;
  /**
   * For a struct that arrived in an interface slot, the name its Go type was
   * registered under, verbatim (`"main.Point"`, or `"*main.Point"` after
   * `gob.Register(&Point{})`). The encoder writes it when the object goes
   * into an interface slot again, so a decoded value re-encodes as it came.
   * Absent (not even an own property) for any other struct.
   */
  declare readonly goName?: string;
  #schema: Schema | (() => Schema | undefined) | undefined;

  /**
   * `schema` describes the struct to the encoder, so the object can be
   * re-encoded as it is. The decoder passes a function, which builds the
   * schema from the stream's type definitions the first time it is read.
   * `goName` is the name to write for the object in an interface slot, as
   * the Go side registered its type.
   */
  constructor(
    type: string,
    fields: Record<string, unknown>,
    schema?: Schema | (() => Schema | undefined),
    goName?: string,
  ) {
    this.type = type;
    this.fields = fields;
    this.#schema = schema;
    if (goName !== undefined) this.goName = goName;
  }

  /**
   * The struct's schema: the one passed to the constructor, or, for a decoded
   * struct, the one its wire type describes, with marshaler fields as
   * `Marshaler(name, kind)`, and a slice, map or array that contains itself
   * (Go's `type S []S`) as a descriptor whose element leads back to itself.
   * Undefined only for an object constructed without one.
   */
  get schema(): Schema | undefined {
    if (typeof this.#schema === 'function') this.#schema = this.#schema();
    return this.#schema;
  }

  get(key: string): unknown {
    return this.fields[key];
  }

  has(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.fields, key);
  }

  keys(): string[] {
    return Object.keys(this.fields);
  }

  values(): unknown[] {
    return Object.values(this.fields);
  }

  entries(): Array<[string, unknown]> {
    return Object.entries(this.fields);
  }

  [Symbol.iterator](): IterableIterator<[string, unknown]> {
    return Object.entries(this.fields)[Symbol.iterator]();
  }
}

// ---------------------------------------------------------------------------
// GobInterface — a value for an interface{} position, with its Go type
// ---------------------------------------------------------------------------

/**
 * A value to encode in an `interface{}` position, with the two things the
 * encoder cannot work out from a JavaScript value: the name the Go side
 * registered its type under, and its gob type.
 *
 * Go's names are `reflect.Type.String()`: `"int"`, `"string"`, `"float64"`,
 * `"bool"`, `"[]int"`, `"[]uint8"` (for `[]byte`), `"map[string]int"`, and
 * `"main.Point"` for a struct in package main. Go registers the basic types
 * and slices of them itself, but not maps or anything else: the Go reader
 * must `gob.Register(map[string]int{})` before it can decode one.
 *
 * ```ts
 * new GobInterface('int', GOB_INT, 42n)
 * new GobInterface('[]string', SliceOf(GOB_STRING), ['a', 'b'])
 * new GobInterface('main.Point', PointSchema, { X: 3n, Y: 4n })
 * ```
 *
 * Encoded on its own, it is a top-level interface value, as Go's
 * `enc.Encode(&x)` writes for `x` of type `any`. A struct in an interface
 * field can also be a `GobObject`, written under its `goName` or the name
 * its type is registered under with the encoder.
 *
 * The decoder returns interface values unwrapped by default (`42n`; a struct
 * as a `GobObject` that keeps the name as `goName`). With
 * `DecodeOptions.wrapInterfaces` it returns each non-nil one as a
 * `GobInterface` whose `goName` is the name as sent and whose `type` is a
 * descriptor of the concrete type, which re-encodes under the same name.
 */
export class GobInterface {
  readonly goName: string;
  readonly type: GobFieldType;
  readonly value: unknown;

  constructor(goName: string, type: GobFieldType, value: unknown) {
    this.goName = goName;
    this.type = type;
    this.value = value;
  }
}

// ---------------------------------------------------------------------------
// Primitive constants — use `as const` to preserve literal typeId types for
// InferSchema<S> type inference.
// ---------------------------------------------------------------------------

export const GOB_BOOL = { kind: 'primitive' as const, typeId: 1 as const };
export const GOB_INT = { kind: 'primitive' as const, typeId: 2 as const };
export const GOB_UINT = { kind: 'primitive' as const, typeId: 3 as const };
export const GOB_FLOAT = { kind: 'primitive' as const, typeId: 4 as const };
export const GOB_BYTES = { kind: 'primitive' as const, typeId: 5 as const };
export const GOB_STRING = { kind: 'primitive' as const, typeId: 6 as const };
export const GOB_COMPLEX = { kind: 'primitive' as const, typeId: 7 as const };
export const GOB_INTERFACE = { kind: 'primitive' as const, typeId: 8 as const };

// time.Duration: bigint nanoseconds on the wire — same wire format as GOB_INT.
export const GOB_DURATION = { kind: 'primitive' as const, typeId: 2 as const };

// ---------------------------------------------------------------------------
// Composite factories
// ---------------------------------------------------------------------------

/**
 * The element type of a collection, or a function returning it, called the
 * first time the element type is needed. The function form lets a slice, map
 * or array contain itself, as Go's `type S []S` does:
 *
 * ```ts
 * const S: SliceField = SliceOf(() => S);
 * const M: MapField = MapOf(GOB_STRING, () => M);
 * const A: ArrayField = ArrayOf(() => SliceOf(A), 2); // type A [2][]A
 * ```
 *
 * The explicit type is needed because TypeScript cannot infer the type of a
 * constant from an initializer that refers to the constant itself.
 */
export type ElemType<E extends GobFieldType = GobFieldType> = E | (() => E);

/**
 * A function returning what `get` returns, calling `get` once, the first time
 * it is called.
 */
function once<E extends GobFieldType>(get: () => E): () => E {
  let resolved: E | undefined;
  return () => {
    if (resolved === undefined) {
      const ft = get();
      if (ft === undefined || ft === null) {
        throw new TypeError('the element type function of a SliceOf, MapOf or ArrayOf returned no field type');
      }
      resolved = ft;
    }
    return resolved;
  };
}

/** A Go slice, `[]T`. `elem` may be a function: see `ElemType`. */
export function SliceOf<E extends GobFieldType>(elem: ElemType<E>): SliceField<E> {
  if (typeof elem !== 'function') return { kind: 'slice', elem };
  const get = once(elem);
  return { kind: 'slice', get elem() { return get(); } };
}

/**
 * A Go map, `map[K]V`. `elem` may be a function: see `ElemType`. The key may
 * not, since a Go map key cannot contain its map.
 */
export function MapOf<K extends GobFieldType, V extends GobFieldType>(key: K, elem: ElemType<V>): MapField<K, V> {
  if (typeof elem !== 'function') return { kind: 'map', key, elem };
  const get = once(elem);
  return { kind: 'map', key, get elem() { return get(); } };
}

/** A Go array, `[N]T`. `elem` may be a function: see `ElemType`. */
export function ArrayOf<E extends GobFieldType>(elem: ElemType<E>, length: number): ArrayField<E> {
  if (typeof elem !== 'function') return { kind: 'array', elem, length };
  const get = once(elem);
  return { kind: 'array', get elem() { return get(); }, length };
}

export function Marshaler(typeName: string, marshalerKind: MarshalerKind): MarshalerField {
  return { kind: 'marshaler', typeName, marshalerKind };
}

export function SemanticType<T>(opts: {
  wire: GobFieldType;
  encode: (value: T) => unknown;
  decode: (wire: unknown) => T;
  zero: T;
}): SemanticField<T> {
  return { kind: 'semantic', ...opts };
}
