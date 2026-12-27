import { GobWriter } from './codec.ts';
import { GobEncodeError } from './errors.ts';
import {
  Complex, GobEncoded, GobInterface, GobObject, Schema,
  type ArrayField, type GobFieldType, type MapField, type MarshalerKind, type SliceField,
} from './types.ts';
import type { Codec, CodecMap } from './decoder.ts';
import {
  BOOL, INT, UINT, FLOAT, BYTES, STRING, COMPLEX, INTERFACE,
  FIRST_USER_ID,
} from './wire.ts';

export type { Codec, CodecMap };
export type { GobFieldType } from './types.ts';
export { Schema } from './types.ts';

// ---------------------------------------------------------------------------
// EncodeOptions
// ---------------------------------------------------------------------------

export interface EncodeOptions {
  schema?: Schema;
  elemType?: GobFieldType;
  keyType?: GobFieldType;
  arrayLength?: number;
  codecs?: CodecMap;
  /** For top-level marshaler types (e.g., time.Time, uuid.UUID). Unqualified Go type name. */
  marshalerType?: string;
  /**
   * Marshaler kind: 'gob' | 'binary' | 'text'. Defaults to the kind of the
   * codec registered for `marshalerType`, or to a `GobEncoded` value's own
   * kind. A value a codec encodes must be of the codec's kind.
   */
  marshalerKind?: MarshalerKind;
}

// ---------------------------------------------------------------------------
// GobEncoder
// ---------------------------------------------------------------------------

export class GobEncoder {
  private readonly _outer: GobWriter;
  private readonly _codecRegistry: Map<string, Codec<unknown>>;
  // Each struct schema's representative: the first schema met whose
  // definition is identical to it (see _sameStruct). Struct type IDs,
  // definitions and interface registrations are keyed by representative, so
  // separately built schemas of one Go type share an ID, and same-named
  // types with other fields (a.Point, b.Point: gob sends both as "Point")
  // do not.
  private _reps: WeakMap<Schema, Schema>;
  // Representatives by field count and name: the schemas a new one may equal.
  private _repsByShape: Map<string, Schema[]>;
  // Representative → assigned type ID.
  private _structIds: Map<Schema, number>;
  // Collection descriptor → type ID, by identity: a cache, and the IDs
  // reserved for collections met again while their element types resolve
  // (they contain themselves, as Go's type S []S does).
  private _collectionIds: WeakMap<GobFieldType, number>;
  // Collections whose element types are being resolved.
  private readonly _resolving = new Set<GobFieldType>();
  // Collection structure (kind, element and key type IDs, length) or
  // marshaler signature → assigned type ID.
  private _collectionRegistry: Map<string, number>;
  // Schema representative → the name the Go side registered the type under,
  // and the schema given, for structs in interface slots.
  private readonly _interfaceRegistry: Map<Schema, Registration>;
  // Type IDs whose definitions are in the stream. A type is defined exactly
  // once per stream, wherever it is first needed: Go's decoder rejects a
  // second definition ("duplicate type received").
  private readonly _sent: Set<number>;
  // Writer stack, as in encoding/gob. Entry 0 stages the messages of the
  // encode() in progress; while an interface's concrete value is encoded, the
  // buffer the interface itself is written into is pushed, and definitions
  // met inside the concrete value are flushed into it.
  private _writers: GobWriter[];
  // Type IDs marked sent by the encode() in progress, unmarked if it fails.
  private _sentNow: number[];

  private _nextId: number;

  constructor(options?: EncodeOptions) {
    this._outer = new GobWriter();
    this._codecRegistry = new Map();
    this._reps = new WeakMap();
    this._repsByShape = new Map();
    this._structIds = new Map();
    this._collectionIds = new WeakMap();
    this._collectionRegistry = new Map();
    this._interfaceRegistry = new Map();
    this._sent = new Set();
    this._writers = [];
    this._sentNow = [];
    this._nextId = FIRST_USER_ID;

    if (options?.codecs) {
      for (const [name, codec] of Object.entries(options.codecs)) {
        this._codecRegistry.set(name, codec);
      }
    }
  }

  /**
   * Append a value's message(s) to the internal buffer. The messages are
   * staged and appended only once the whole value has encoded, so a value
   * that throws leaves the stream as it was.
   */
  encode<T>(value: T, options?: EncodeOptions): void {
    const stage = new GobWriter();
    this._writers = [stage];
    this._sentNow = [];
    try {
      this._encodeTopLevel(value, options);
    } catch (e) {
      for (const id of this._sentNow) this._sent.delete(id);
      throw e;
    } finally {
      this._writers = [];
      this._sentNow = [];
    }
    this._outer.writeRaw(stage.bytes());
  }

  private _encodeTopLevel(value: unknown, options?: EncodeOptions): void {
    if (value instanceof GobInterface) {
      // A top-level interface value, as Go's Encode(&x) writes for x of
      // type any: type ID 8, then the value as a singleton.
      const payload = new GobWriter();
      payload.writeInt(BigInt(INTERFACE));
      payload.writeUInt(0n);
      this._writeInterfaceField(payload, value);
      this._flush(this._writer(), payload);
      return;
    }

    const schema = options?.schema;
    if (schema !== undefined) {
      // Encode a struct.
      this._encodeStruct(value as Record<string, unknown>, schema);
      return;
    }

    if (options?.marshalerType !== undefined || value instanceof GobEncoded) {
      // A GobEncoded is written verbatim, as the type and kind it came with
      // unless the options say otherwise. Any other value is written by the
      // codec registered for the type, as the codec's kind.
      const raw = value instanceof GobEncoded ? value : undefined;
      const typeName = options?.marshalerType ?? raw!.typeName;
      const marshalerKind = options?.marshalerKind ?? raw?.kind ?? this._codecFor(typeName).kind;
      this._encodeMarshalerTopLevel(value, typeName, marshalerKind);
      return;
    }

    // Infer type from value.
    if (typeof value === 'boolean') {
      this._encodeScalar(BOOL, w => w.writeBool(value));
      return;
    }
    if (typeof value === 'bigint') {
      // Default to signed int; caller can specify schema with GOB_UINT.
      this._encodeScalar(INT, w => w.writeInt(value));
      return;
    }
    if (typeof value === 'number') {
      this._encodeScalar(FLOAT, w => w.writeFloat(value));
      return;
    }
    if (typeof value === 'string') {
      this._encodeScalar(STRING, w => w.writeString(value));
      return;
    }
    if (value instanceof Uint8Array) {
      this._encodeScalar(BYTES, w => w.writeBytes(value));
      return;
    }
    if (value instanceof Complex) {
      this._encodeScalar(COMPLEX, w => w.writeComplex(value));
      return;
    }
    if (value instanceof GobObject) {
      // GobObjects carry their schema and type name.
      this._encodeGobObjectTopLevel(value);
      return;
    }
    if (Array.isArray(value)) {
      const elemType = options?.elemType ?? this._inferElemType(value);
      this._encodeSliceTopLevel(value as unknown[], elemType, options?.arrayLength);
      return;
    }
    if (value instanceof Map) {
      const keyType = options?.keyType ?? this._inferKeyType(value);
      const elemType = options?.elemType ?? this._inferMapElemType(value);
      this._encodeMapTopLevel(value as Map<unknown, unknown>, keyType, elemType);
      return;
    }
    throw new GobEncodeError(`encode: cannot encode value of type ${typeof value}`);
  }

  /**
   * Register a struct type for interface slots, under `goName`, the name the
   * Go side registered the type under (`gob.Register(Point{})` in package
   * main registers `"main.Point"`). A `GobObject` with no `goName` of its own
   * is written under it when its schema equals `schema` (the same name and
   * fields, see `Schema`), so same-named types from two Go packages can each
   * have their own. A `GobObject` with no schema takes the registration whose
   * `goName` is its own, or else the one schema registered under its `type`.
   */
  register(goName: string, schema: Schema): void {
    this._interfaceRegistry.set(this._rep(schema), { goName, schema });
  }

  /** Register a codec for a marshaler type. */
  registerCodec<T>(typeName: string, codec: Codec<T>): void {
    this._codecRegistry.set(typeName, codec as Codec<unknown>);
  }

  /** Return accumulated bytes and reset the internal buffer. Type defs are preserved. */
  bytes(): Uint8Array {
    const result = this._outer.bytes();
    this._outer.reset();
    return result;
  }

  /** Clear all state: buffer, type registries, interface registrations. Codec registrations are preserved. */
  reset(): void {
    this._outer.reset();
    this._reps = new WeakMap();
    this._repsByShape = new Map();
    this._structIds = new Map();
    this._collectionIds = new WeakMap();
    this._collectionRegistry = new Map();
    this._interfaceRegistry.clear();
    this._sent.clear();
    this._nextId = FIRST_USER_ID;
  }

  // ---------------------------------------------------------------------------
  // Messages and the writer stack
  // ---------------------------------------------------------------------------

  /** The innermost writer: the stream, or the buffer of the enclosing interface value. */
  private _writer(): GobWriter {
    return this._writers[this._writers.length - 1]!;
  }

  /**
   * Write `buf` to `writer` as one length-delimited unit and empty it, like
   * encoding/gob's writeMessage. Written to the stream it is a message;
   * written into an interface value's buffer it is a delimited chunk.
   */
  private _flush(writer: GobWriter, buf: GobWriter): void {
    writer.writeUInt(BigInt(buf.length));
    writer.writeRaw(buf.bytes());
    buf.reset();
  }

  /** Send the definitions a top-level value of type `ft` needs, each as a message of its own. */
  private _sendTopLevelType(ft: GobFieldType): void {
    this._sendType(this._writer(), new GobWriter(), ft);
  }

  /**
   * Send the definition of `ft`'s type, then of the types it refers to, if
   * the stream does not have them yet, as encoding/gob's sendType does: each
   * definition (`-id`, wireType) is appended to `buf`, which is then flushed
   * to `writer`. `buf` may already hold the start of a value — an interface's
   * enclosing value — which then ends with the first definition.
   */
  private _sendType(writer: GobWriter, buf: GobWriter, ft: GobFieldType): void {
    if (ft.kind === 'primitive') return; // built-in types (and interface) are never sent
    if (ft.kind === 'semantic') {
      this._sendType(writer, buf, ft.wire);
      return;
    }
    const id = this._typeIdOf(ft);
    if (this._sent.has(id)) return;
    this._sent.add(id);
    this._sentNow.push(id);

    // A struct type is defined by its representative, the schema its ID
    // was assigned for.
    const def: GobFieldType = ft.kind === 'struct' ? this._rep(ft.schema) : ft;
    buf.writeInt(BigInt(-id));
    this._writeWireType(buf, id, def);
    this._flush(writer, buf);

    if (def.kind === 'struct') {
      for (const [, fieldType] of def.schema.fields) this._sendType(writer, buf, fieldType);
    } else if (ft.kind === 'slice' || ft.kind === 'array') {
      this._sendType(writer, buf, ft.elem);
    } else if (ft.kind === 'map') {
      this._sendType(writer, buf, ft.key);
      this._sendType(writer, buf, ft.elem);
    }
  }

  // ---------------------------------------------------------------------------
  // Top-level scalar encoding
  // ---------------------------------------------------------------------------

  private _encodeScalar(typeId: number, writeFn: (w: GobWriter) => void): void {
    const payload = new GobWriter();
    // typeId encoded as signed int (positive value messages use positive int).
    payload.writeInt(BigInt(typeId));
    // Singleton wrapper: 0x00 + value.
    payload.writeUInt(0n);
    writeFn(payload);
    this._flush(this._writer(), payload);
  }

  // ---------------------------------------------------------------------------
  // Struct encoding
  // ---------------------------------------------------------------------------

  private _encodeMarshalerTopLevel(value: unknown, typeName: string, marshalerKind: MarshalerKind): void {
    const ft: GobFieldType = { kind: 'marshaler', typeName, marshalerKind };
    this._sendTopLevelType(ft);
    const typeId = this._typeIdOf(ft);
    const data = this._marshal(value, typeName, marshalerKind);
    const payload = new GobWriter();
    payload.writeInt(BigInt(typeId));
    payload.writeUInt(0n); // singleton wrapper
    payload.writeUInt(BigInt(data.length));
    payload.writeRaw(data);
    this._flush(this._writer(), payload);
  }

  private _encodeGobObjectTopLevel(obj: GobObject): void {
    if (obj.schema === undefined) throw noSchema(obj);
    this._encodeStruct(obj.fields as Record<string, unknown>, obj.schema);
  }

  private _encodeStruct(value: Record<string, unknown>, schema: Schema): void {
    this._sendTopLevelType(schema);
    const payload = new GobWriter();
    // TypeId: positive int for value message.
    payload.writeInt(BigInt(this._typeIdOf(schema)));
    this._writeStructPayload(payload, value, schema);
    this._flush(this._writer(), payload);
  }

  private _writeStructPayload(out: GobWriter, value: Record<string, unknown> | GobObject, schema: Schema): void {
    // A decoded struct nested in another arrives as a GobObject. One that
    // carries a schema must be of the slot's type.
    let fields: Readonly<Record<string, unknown>>;
    if (value instanceof GobObject) {
      const own = value.schema;
      if (own !== undefined && own !== schema && this._rep(own) !== this._rep(schema)) {
        throw new GobEncodeError(
          `a GobObject of type "${value.type}" whose schema differs from its slot's struct type "${schema.name}" (another name, or other fields): build it with the slot's schema`,
        );
      }
      fields = value.fields;
    } else {
      fields = value;
    }
    let prevField = -1;
    for (let i = 0; i < schema.fields.length; i++) {
      const [fieldName, fieldType] = schema.fields[i]!;
      const fieldValue = fields[fieldName];
      if (this._isZero(fieldValue, fieldType)) continue;

      const delta = i - prevField;
      out.writeUInt(BigInt(delta));
      this._writeFieldValue(out, fieldValue, fieldType);
      prevField = i;
    }
    out.writeUInt(0n); // struct terminator
  }

  private _writeFieldValue(out: GobWriter, value: unknown, fieldType: GobFieldType): void {
    const ft = fieldType as GobFieldType;

    if (ft.kind === 'primitive') {
      this._writePrimitiveField(out, value, ft.typeId);
      return;
    }

    if (ft.kind === 'semantic') {
      const wireValue = ft.encode(value);
      this._writeFieldValue(out, wireValue, ft.wire);
      return;
    }

    if (ft.kind === 'struct') {
      // Nested struct: no byte-count prefix, no type-def, just raw delta-encoded fields.
      this._writeStructPayload(out, value as Record<string, unknown>, ft.schema);
      return;
    }

    if (ft.kind === 'slice') {
      const arr = value as unknown[];
      out.writeUInt(BigInt(arr.length));
      for (const elem of arr) {
        this._writeFieldValue(out, elem, ft.elem);
      }
      return;
    }

    if (ft.kind === 'array') {
      const arr = value as unknown[];
      checkArrayLength(arr, ft.length);
      out.writeUInt(BigInt(arr.length));
      for (const elem of arr) {
        this._writeFieldValue(out, elem, ft.elem);
      }
      return;
    }

    if (ft.kind === 'map') {
      const map = value as Map<unknown, unknown>;
      out.writeUInt(BigInt(map.size));
      for (const [k, v] of map.entries()) {
        this._writeFieldValue(out, k, ft.key);
        this._writeFieldValue(out, v, ft.elem);
      }
      return;
    }

    if (ft.kind === 'marshaler') {
      const data = this._marshal(value, ft.typeName, ft.marshalerKind);
      out.writeUInt(BigInt(data.length));
      out.writeRaw(data);
      return;
    }

    throw new GobEncodeError(`writeFieldValue: unsupported field type kind "${(ft as {kind:string}).kind}"`);
  }

  /** The codec registered for a marshaler type. */
  private _codecFor(typeName: string): Codec<unknown> {
    const codec = this._codecRegistry.get(typeName);
    if (codec === undefined) {
      throw new GobEncodeError(`no codec registered for marshaler type "${typeName}"`);
    }
    return codec;
  }

  /**
   * A marshaler value's bytes: a `GobEncoded`'s own, verbatim, or else what
   * the codec registered for the type makes of the value, which must be a
   * codec for the kind being written.
   */
  private _marshal(value: unknown, typeName: string, kind: MarshalerKind): Uint8Array {
    if (value instanceof GobEncoded) return value.data;
    const codec = this._codecFor(typeName);
    if (codec.kind !== kind) {
      throw new GobEncodeError(
        `the codec registered for marshaler type "${typeName}" writes '${codec.kind}' values, not '${kind}': a Go type's marshaler kinds need not share a format`,
      );
    }
    try {
      return codec.encode(value);
    } catch (e) {
      throw new GobEncodeError(
        `encoding a ${typeName || 'unnamed'} marshaler value: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
  }

  private _writePrimitiveField(out: GobWriter, value: unknown, typeId: number): void {
    if (typeId === BOOL) {
      out.writeBool(value as boolean);
      return;
    }
    if (typeId === INT) {
      const v = typeof value === 'number' ? BigInt(value) : value as bigint;
      out.writeInt(v);
      return;
    }
    if (typeId === UINT) {
      const v = typeof value === 'number' ? BigInt(value) : value as bigint;
      out.writeUInt(v);
      return;
    }
    if (typeId === FLOAT) {
      out.writeFloat(value as number);
      return;
    }
    if (typeId === STRING) {
      out.writeString(value as string);
      return;
    }
    if (typeId === BYTES) {
      out.writeBytes(value as Uint8Array);
      return;
    }
    if (typeId === COMPLEX) {
      out.writeComplex(value as Complex);
      return;
    }
    if (typeId === INTERFACE) {
      this._writeInterfaceField(out, value);
      return;
    }
    throw new GobEncodeError(`writePrimitiveField: unknown type ID ${typeId}`);
  }

  // ---------------------------------------------------------------------------
  // Interface field encoding
  // ---------------------------------------------------------------------------

  /**
   * Write an interface value into `out` as encoding/gob's encodeInterface
   * does: the registered name, then the definitions of any types the stream
   * lacks, then the concrete type ID and the concrete value as a delimited
   * chunk.
   *
   * Each definition ends the unit being built in `out` and flushes it to the
   * innermost writer. At the top level that ends the current message, and the
   * value continues in the next one; inside another interface's value it
   * writes a delimited chunk into that value. The concrete value is encoded
   * with `out` pushed as the writer, so the definitions an interface nested
   * inside it needs go into this value.
   */
  private _writeInterfaceField(out: GobWriter, value: unknown): void {
    if (value === null || value === undefined) {
      out.writeString(''); // nil interface
      return;
    }

    // Find the concrete type: a GobInterface names it; a GobObject carries
    // its name and schema, or its type is registered.
    let goName: string;
    let ft: GobFieldType;
    let concrete: unknown;
    if (value instanceof GobInterface) {
      goName = value.goName;
      ft = value.type;
      concrete = value.value;
      if (goName === '') {
        throw new GobEncodeError('GobInterface: the Go type name must not be empty');
      }
      if (ft.kind === 'primitive' && ft.typeId === INTERFACE) {
        throw new GobEncodeError(`GobInterface "${goName}": an interface value cannot hold an interface type`);
      }
      if (concrete === null || concrete === undefined) {
        throw new GobEncodeError(`GobInterface "${goName}": the value must not be null (a nil interface is null itself)`);
      }
      // A semantic type converts its value, then travels as its wire type.
      while (ft.kind === 'semantic') {
        concrete = ft.encode(concrete);
        ft = ft.wire;
      }
    } else if (value instanceof GobObject) {
      // The object's own schema and name come first: a decoded struct carries
      // both, and needs no registration. Then the registration for its
      // schema, or, for an object with none, the one for its goName or its
      // type name. Last the bare type name.
      let schema = value.schema;
      const registered = schema !== undefined
        ? this._interfaceRegistry.get(this._rep(schema))
        : this._registrationFor(value);
      schema ??= registered?.schema;
      if (schema === undefined) {
        throw new GobEncodeError(
          `interface field: GobObject "${value.type}" has no schema. Pass one to its constructor, call encoder.register(goName, schema) with a schema named "${value.type}", or wrap the value in a GobInterface.`,
        );
      }
      goName = value.goName ?? registered?.goName ?? value.type;
      if (goName === '') {
        throw new GobEncodeError(
          'interface field: a GobObject with no type name and no goName has no name to write (an empty name is a nil interface)',
        );
      }
      ft = schema;
      concrete = value;
    } else {
      const what = typeof value === 'object' ? 'a plain object' : `a ${typeof value}`;
      throw new GobEncodeError(
        `interface field: cannot encode ${what} as an interface value without its Go type; wrap it, as in new GobInterface('int', GOB_INT, 42n)`,
      );
    }

    out.writeString(goName);
    this._sendType(this._writer(), out, ft);
    out.writeInt(BigInt(this._typeIdOf(ft)));

    // The concrete value, as encoding/gob's encode() writes it: a struct's
    // fields directly, anything else as a singleton (a zero delta, then the
    // value, sent even when it is zero).
    const data = new GobWriter();
    this._writers.push(out);
    try {
      if (ft.kind === 'struct') {
        this._writeStructPayload(data, concrete as Record<string, unknown> | GobObject, ft.schema);
      } else {
        data.writeUInt(0n);
        this._writeFieldValue(data, concrete, ft);
      }
    } finally {
      this._writers.pop();
    }
    this._flush(out, data);
  }

  /**
   * The registration for a `GobObject` that carries no schema: the one under
   * its `goName`, or else the one schema registered under its type name. Two
   * same-named schemas registered make the type name ambiguous.
   */
  private _registrationFor(value: GobObject): Registration | undefined {
    const all = [...this._interfaceRegistry.values()];
    if (value.goName !== undefined) return all.find(r => r.goName === value.goName);
    const named = all.filter(r => r.schema.name === value.type);
    if (named.length > 1) {
      throw new GobEncodeError(
        `interface field: GobObject "${value.type}" has no schema, and ${named.length} registered schemas are named "${value.type}" (registered as ${named.map(r => JSON.stringify(r.goName)).join(', ')}): pass the GobObject a schema or a goName`,
      );
    }
    return named[0];
  }

  // ---------------------------------------------------------------------------
  // Collection top-level encoding
  // ---------------------------------------------------------------------------

  private _encodeSliceTopLevel(value: unknown[], elemType: GobFieldType, arrayLength?: number): void {
    if (arrayLength !== undefined) checkArrayLength(value, arrayLength);
    const ft: GobFieldType = arrayLength !== undefined
      ? { kind: 'array', elem: elemType, length: arrayLength }
      : { kind: 'slice', elem: elemType };
    this._sendTopLevelType(ft);

    const payload = new GobWriter();
    payload.writeInt(BigInt(this._typeIdOf(ft)));
    // Singleton wrapper: 0x00
    payload.writeUInt(0n);
    payload.writeUInt(BigInt(value.length));
    for (const elem of value) {
      this._writeFieldValue(payload, elem, elemType);
    }
    this._flush(this._writer(), payload);
  }

  private _encodeMapTopLevel(value: Map<unknown, unknown>, keyType: GobFieldType, elemType: GobFieldType): void {
    const ft: GobFieldType = { kind: 'map', key: keyType, elem: elemType };
    this._sendTopLevelType(ft);

    const payload = new GobWriter();
    payload.writeInt(BigInt(this._typeIdOf(ft)));
    payload.writeUInt(0n); // singleton wrapper
    payload.writeUInt(BigInt(value.size));
    for (const [k, v] of value.entries()) {
      this._writeFieldValue(payload, k, keyType);
      this._writeFieldValue(payload, v, elemType);
    }
    this._flush(this._writer(), payload);
  }

  // ---------------------------------------------------------------------------
  // Type IDs and wire types
  // ---------------------------------------------------------------------------

  /**
   * The type ID for a field type, allocating IDs for it and the types it
   * refers to on first use. Allocation writes nothing: definitions are sent
   * separately, by _sendType, where the stream first needs them.
   */
  private _typeIdOf(ft: GobFieldType): number {
    const f = ft as GobFieldType;

    if (f.kind === 'primitive') return f.typeId;
    if (f.kind === 'semantic') return this._typeIdOf(f.wire);
    if (f.kind === 'struct') return this._structTypeId(f.schema);
    if (f.kind === 'slice' || f.kind === 'array' || f.kind === 'map') return this._collectionTypeId(f);
    if (f.kind === 'marshaler') return this._marshalerTypeId(f.typeName, f.marshalerKind);

    throw new GobEncodeError(`_typeIdOf: unsupported field type kind "${(f as {kind:string}).kind}"`);
  }

  /**
   * A struct type gets its ID before its fields' types do, as in Go, so a
   * field that leads back to the struct finds it.
   */
  private _structTypeId(schema: Schema): number {
    const rep = this._rep(schema);
    const existing = this._structIds.get(rep);
    if (existing !== undefined) return existing;
    const typeId = this._nextId++;
    this._structIds.set(rep, typeId);
    for (const [, fieldType] of rep.fields) this._typeIdOf(fieldType);
    return typeId;
  }

  /**
   * The representative of a struct schema: the first schema met whose
   * definition is identical, or the schema itself.
   */
  private _rep(schema: Schema): Schema {
    const known = this._reps.get(schema);
    if (known !== undefined) return known;
    const shape = `${schema.fields.length}:${schema.name}`;
    let candidates = this._repsByShape.get(shape);
    if (candidates === undefined) {
      candidates = [];
      this._repsByShape.set(shape, candidates);
    }
    for (const c of candidates) {
      if (this._sameStruct(schema, c, new Map())) {
        this._reps.set(schema, c);
        return c;
      }
    }
    candidates.push(schema);
    this._reps.set(schema, schema);
    return schema;
  }

  /**
   * Whether two struct schemas produce the same definition: the same name
   * (empty included), the same field names in the same order, and field
   * types the same by `_sameType`. A pair already under comparison counts as
   * equal (`assumed`), so recursive types compare in finite time.
   */
  private _sameStruct(a: Schema, b: Schema, assumed: Map<object, Set<object>>): boolean {
    if (a === b) return true;
    const ra = this._reps.get(a);
    const rb = this._reps.get(b);
    if (ra !== undefined && rb !== undefined) return ra === rb;
    if (a.name !== b.name || a.fields.length !== b.fields.length) return false;
    if (assume(assumed, a, b)) return true;
    for (let i = 0; i < a.fields.length; i++) {
      const [na, ta] = a.fields[i]!;
      const [nb, tb] = b.fields[i]!;
      if (na !== nb || !this._sameType(ta, tb, assumed)) return false;
    }
    return true;
  }

  /**
   * Whether two field types are the same wire type: primitives by type ID, a
   * semantic type as its wire type, marshalers by type name and kind, structs
   * by `_sameStruct`, collections by kind, length and element and key types.
   */
  private _sameType(x: GobFieldType, y: GobFieldType, assumed: Map<object, Set<object>>): boolean {
    while (x.kind === 'semantic') x = x.wire;
    while (y.kind === 'semantic') y = y.wire;
    if (x === y) return true;
    switch (x.kind) {
      case 'primitive':
        return y.kind === 'primitive' && x.typeId === y.typeId;
      case 'marshaler':
        return y.kind === 'marshaler' && x.typeName === y.typeName && x.marshalerKind === y.marshalerKind;
      case 'struct':
        return y.kind === 'struct' && this._sameStruct(x.schema, y.schema, assumed);
      case 'slice':
        return y.kind === 'slice' && (assume(assumed, x, y) || this._sameType(x.elem, y.elem, assumed));
      case 'array':
        return y.kind === 'array' && x.length === y.length &&
          (assume(assumed, x, y) || this._sameType(x.elem, y.elem, assumed));
      case 'map':
        return y.kind === 'map' && (assume(assumed, x, y) ||
          (this._sameType(x.key, y.key, assumed) && this._sameType(x.elem, y.elem, assumed)));
    }
    return false;
  }

  /**
   * A collection type is identified by its kind, its element and key types'
   * IDs and its length, as Go identifies an unnamed type, so separately
   * built descriptors of one Go type share an ID. A collection met again
   * while its own element type resolves contains itself (`type S []S`): it
   * gets its ID there, as in Go, and keeps it by identity, and its structure
   * is then registered for that ID too, so another descriptor of the same
   * type reached through it (the field type `SliceOf(A)` for an `A` whose
   * element is `SliceOf(A)`) gets the same ID.
   */
  private _collectionTypeId(f: SliceField | ArrayField | MapField): number {
    const known = this._collectionIds.get(f);
    if (known !== undefined) return known;
    if (this._resolving.has(f)) {
      const reserved = this._nextId++;
      this._collectionIds.set(f, reserved);
      return reserved;
    }
    this._resolving.add(f);
    let key: string;
    try {
      if (f.kind === 'slice') key = `slice:${this._typeIdOf(f.elem)}`;
      else if (f.kind === 'array') key = `array:${this._typeIdOf(f.elem)}:${f.length}`;
      else key = `map:${this._typeIdOf(f.key)}:${this._typeIdOf(f.elem)}`;
    } finally {
      this._resolving.delete(f);
    }
    const reserved = this._collectionIds.get(f);
    if (reserved !== undefined) {
      if (!this._collectionRegistry.has(key)) this._collectionRegistry.set(key, reserved);
      return reserved;
    }
    let typeId = this._collectionRegistry.get(key);
    if (typeId === undefined) {
      typeId = this._nextId++;
      this._collectionRegistry.set(key, typeId);
    }
    this._collectionIds.set(f, typeId);
    return typeId;
  }

  /** Marshalers: GobEncoder, BinaryMarshaler, TextMarshaler. */
  private _marshalerTypeId(typeName: string, marshalerKind: MarshalerKind): number {
    const key = `marshaler:${marshalerKind}:${typeName}`;
    const existing = this._collectionRegistry.get(key);
    if (existing !== undefined) return existing;
    const typeId = this._nextId++;
    this._collectionRegistry.set(key, typeId);
    return typeId;
  }

  /** Write the wireType record describing type `typeId` (of field type `ft`). */
  private _writeWireType(out: GobWriter, typeId: number, ft: GobFieldType): void {
    if (ft.kind === 'struct') {
      this._writeWireTypeStruct(out, typeId, ft.schema);
    } else if (ft.kind === 'map') {
      // Map: WireType delta=4 → MapT (field 3)
      out.writeUInt(4n);
      // MapWireType: delta=1 → CommonType (empty name)
      out.writeUInt(1n);
      // CommonType with empty name: skip Name (omitted), delta=2 → Id
      out.writeUInt(2n);
      out.writeInt(BigInt(typeId));
      out.writeUInt(0n); // end CommonType
      out.writeUInt(1n); // delta=1 → Key
      out.writeInt(BigInt(this._typeIdOf(ft.key)));
      out.writeUInt(1n); // delta=1 → Elem
      out.writeInt(BigInt(this._typeIdOf(ft.elem)));
      out.writeUInt(0n); // end MapWireType
      out.writeUInt(0n); // end WireType
    } else if (ft.kind === 'array') {
      // Array: WireType delta=1 → ArrayT (field 0)
      out.writeUInt(1n);
      // ArrayWireType: delta=1 → CommonType (empty name)
      out.writeUInt(1n);
      out.writeUInt(2n); // skip Name, delta=2 → Id
      out.writeInt(BigInt(typeId));
      out.writeUInt(0n); // end CommonType
      out.writeUInt(1n); // delta=1 → Elem
      out.writeInt(BigInt(this._typeIdOf(ft.elem)));
      out.writeUInt(1n); // delta=1 → Len
      out.writeInt(BigInt(ft.length));
      out.writeUInt(0n); // end ArrayWireType
      out.writeUInt(0n); // end WireType
    } else if (ft.kind === 'slice') {
      // Slice: WireType delta=2 → SliceT (field 1)
      out.writeUInt(2n);
      // SliceWireType: delta=1 → CommonType (empty name)
      out.writeUInt(1n);
      out.writeUInt(2n); // skip Name, delta=2 → Id
      out.writeInt(BigInt(typeId));
      out.writeUInt(0n); // end CommonType
      out.writeUInt(1n); // delta=1 → Elem
      out.writeInt(BigInt(this._typeIdOf(ft.elem)));
      out.writeUInt(0n); // end SliceWireType
      out.writeUInt(0n); // end WireType
    } else if (ft.kind === 'marshaler') {
      // WireType field: gob=5 (field 4), binary=6 (field 5), text=7 (field 6).
      const delta = ft.marshalerKind === 'gob' ? 5n : ft.marshalerKind === 'binary' ? 6n : 7n;
      out.writeUInt(delta);
      // MarshalerWireType: delta=1 → CommonType
      out.writeUInt(1n);
      this._writeCommonType(out, ft.typeName, typeId);
      out.writeUInt(0n); // end MarshalerWireType
      out.writeUInt(0n); // end WireType
    } else {
      throw new GobEncodeError(`_writeWireType: no wire type for field type kind "${ft.kind}"`);
    }
  }

  /** Write a StructWireType struct into the given writer. */
  private _writeWireTypeStruct(out: GobWriter, typeId: number, schema: Schema): void {
    // WireType: delta=3 → StructT (field 2)
    out.writeUInt(3n);

    // StructWireType:
    // delta=1 → CommonType (field 0)
    out.writeUInt(1n);
    this._writeCommonType(out, schema.name, typeId);

    // delta=1 → Field []FieldWireType (field 1 of StructWireType)
    out.writeUInt(1n);
    out.writeUInt(BigInt(schema.fields.length));
    for (const [fieldName, fieldType] of schema.fields) {
      this._writeFieldWireType(out, fieldName, fieldType);
    }

    // delta=0 → end StructWireType
    out.writeUInt(0n);
    // delta=0 → end WireType
    out.writeUInt(0n);
  }

  /**
   * Write a CommonType (Name, Id). An empty name is omitted, as Go omits it:
   * Go sends no name for a struct or marshaler type first reached through a
   * pointer, a map, or an array.
   */
  private _writeCommonType(out: GobWriter, name: string, typeId: number): void {
    if (name !== '') {
      out.writeUInt(1n); // delta=1 → Name
      out.writeString(name);
      out.writeUInt(1n); // delta=1 → Id
    } else {
      out.writeUInt(2n); // Name omitted, delta=2 → Id
    }
    out.writeInt(BigInt(typeId));
    out.writeUInt(0n); // end CommonType
  }

  /** Write a FieldWireType (Name, Id) for a field. */
  private _writeFieldWireType(out: GobWriter, name: string, ft: GobFieldType): void {
    out.writeUInt(1n); // delta=1 → Name
    out.writeString(name);
    out.writeUInt(1n); // delta=1 → Id
    out.writeInt(BigInt(this._typeIdOf(ft)));
    out.writeUInt(0n); // delta=0 → end FieldWireType
  }

  // ---------------------------------------------------------------------------
  // Zero-value detection
  // ---------------------------------------------------------------------------

  private _isZero(value: unknown, ft: GobFieldType): boolean {
    if (value === null || value === undefined) return true;
    const f = ft as GobFieldType;

    if (f.kind === 'primitive') {
      return this._isPrimitiveZero(value, f.typeId);
    }
    if (f.kind === 'semantic') {
      // Compare against the semantic zero.
      return value === f.zero || this._isZero(f.encode(value), f.wire);
    }
    // Structs and arrays are omitted only when null (a nil pointer in Go):
    // Go sends them even when all their fields or elements are zero.
    if (f.kind === 'struct' || f.kind === 'array') return false;
    if (f.kind === 'slice') {
      return Array.isArray(value) && (value as unknown[]).length === 0;
    }
    if (f.kind === 'map') {
      return value instanceof Map && value.size === 0;
    }
    if (f.kind === 'marshaler') return false; // marshaler values are never omitted
    return false;
  }

  private _isPrimitiveZero(value: unknown, typeId: number): boolean {
    if (typeId === BOOL) return value === false;
    if (typeId === INT || typeId === UINT) return value === 0n || value === 0;
    if (typeId === FLOAT) return value === 0;
    if (typeId === STRING) return value === '';
    if (typeId === BYTES) return value instanceof Uint8Array && value.length === 0;
    if (typeId === COMPLEX) return value instanceof Complex && value.equals(Complex.ZERO);
    if (typeId === INTERFACE) return value === null;
    return false;
  }

  // ---------------------------------------------------------------------------
  // Inference helpers (for encode() without schema)
  // ---------------------------------------------------------------------------

  private _inferElemType(arr: unknown[]): GobFieldType {
    const first = arr[0];
    if (first === undefined) throw new GobEncodeError('cannot infer element type of empty slice — provide elemType option');
    return this._inferFieldType(first);
  }

  private _inferKeyType(map: Map<unknown, unknown>): GobFieldType {
    const first = map.keys().next().value;
    if (first === undefined) throw new GobEncodeError('cannot infer key type of empty map — provide keyType option');
    return this._inferFieldType(first);
  }

  private _inferMapElemType(map: Map<unknown, unknown>): GobFieldType {
    const first = map.values().next().value;
    if (first === undefined) throw new GobEncodeError('cannot infer value type of empty map — provide elemType option');
    return this._inferFieldType(first);
  }

  private _inferFieldType(value: unknown): GobFieldType {
    if (value instanceof GobInterface) return { kind: 'primitive', typeId: INTERFACE };
    if (typeof value === 'boolean') return { kind: 'primitive', typeId: BOOL };
    if (typeof value === 'bigint') return { kind: 'primitive', typeId: INT };
    if (typeof value === 'number') return { kind: 'primitive', typeId: FLOAT };
    if (typeof value === 'string') return { kind: 'primitive', typeId: STRING };
    if (value instanceof Uint8Array) return { kind: 'primitive', typeId: BYTES };
    if (value instanceof Complex) return { kind: 'primitive', typeId: COMPLEX };
    throw new GobEncodeError(`cannot infer field type for ${typeof value}`);
  }
}

/**
 * Throws unless `arr` has exactly the `length` elements of its array type. Go
 * rejects an array whose count differs from its type's length.
 */
function checkArrayLength(arr: readonly unknown[], length: number): void {
  if (arr.length !== length) {
    throw new GobEncodeError(`array value needs exactly ${length} elements, its type's length, got ${String(arr.length)}`);
  }
}

/** A struct type registered for interface slots. */
interface Registration {
  readonly goName: string;
  readonly schema: Schema;
}

/**
 * Records that `x` and `y` are under comparison, and returns whether they
 * already were: a pair met again inside its own comparison counts as equal.
 */
function assume(assumed: Map<object, Set<object>>, x: object, y: object): boolean {
  let with_ = assumed.get(x);
  if (with_ === undefined) {
    with_ = new Set();
    assumed.set(x, with_);
  } else if (with_.has(y)) {
    return true;
  }
  with_.add(y);
  return false;
}

/** The error for a GobObject the encoder has no schema for: one constructed without one. */
function noSchema(obj: GobObject): GobEncodeError {
  return new GobEncodeError(
    `GobObject "${obj.type}" has no schema: pass one to its constructor, new GobObject(type, fields, schema)`,
  );
}
