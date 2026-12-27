import { GobWriter } from './codec.ts';
import { GobEncodeError, isStackOverflow } from './errors.ts';
import {
  Complex, GobEncoded, GobInterface, GobObject, Schema,
  GOB_BOOL, GOB_BYTES, GOB_COMPLEX, GOB_FLOAT, GOB_INT, GOB_INTERFACE, GOB_STRING,
  type ArrayField, type GobFieldType, type MapField, type MarshalerKind, type SemanticField, type SliceField,
} from './types.ts';
import { DEFAULT_MAX_DEPTH, type Codec, type CodecMap } from './decoder.ts';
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
  /**
   * Deepest nesting of values the encoder writes, counted as the decoder
   * counts it (`DecodeOptions.maxDepth`), so a value that encodes decodes
   * with the same limit. Deeper values are a `GobEncodeError`. Read by the
   * constructor (and by `encode()`, which passes its options to one).
   * Defaults to `DEFAULT_MAX_DEPTH`.
   */
  maxDepth?: number;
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
  // Each schema's field names, for checking the keys of struct values.
  private readonly _fieldNames = new WeakMap<Schema, ReadonlySet<string>>();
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
  // Value nesting of the encode() in progress, and its limit.
  private _depth = 0;
  private readonly _maxDepth: number;

  constructor(options?: EncodeOptions) {
    const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
    if (!Number.isInteger(maxDepth) || maxDepth < 1) {
      throw new RangeError(`maxDepth must be a positive integer, got ${maxDepth}`);
    }
    this._maxDepth = maxDepth;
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
    this._depth = 0;
    this._resolving.clear();
    try {
      this._encodeTopLevel(value, options);
    } catch (e) {
      for (const id of this._sentNow) this._sent.delete(id);
      if (isStackOverflow(e)) {
        throw new GobEncodeError(
          `encoding exhausted the JavaScript call stack: the value or its type nests too deeply; lower EncodeOptions.maxDepth (now ${this._maxDepth}), which the reader's DecodeOptions.maxDepth must allow too`,
          { cause: e },
        );
      }
      throw asEncodeError(e);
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
      this._encodeSingleton(value, GOB_INTERFACE);
      return;
    }

    const schema = options?.schema;
    if (schema !== undefined) {
      // Encode a struct.
      this._encodeStruct(value, schema);
      return;
    }

    if (options?.marshalerType !== undefined || value instanceof GobEncoded) {
      // A GobEncoded is written verbatim, as the type and kind it came with
      // unless the options say otherwise. Any other value is written by the
      // codec registered for the type, as the codec's kind.
      const raw = value instanceof GobEncoded ? value : undefined;
      const typeName = options?.marshalerType ?? raw!.typeName;
      const marshalerKind = options?.marshalerKind ?? raw?.kind ?? this._codecFor(typeName).kind;
      // An explicit marshalerKind relabels a GobEncoded at the top level.
      const v = raw !== undefined && raw.kind !== marshalerKind ? new GobEncoded(raw.typeName, raw.data, marshalerKind) : value;
      this._encodeSingleton(v, { kind: 'marshaler', typeName, marshalerKind });
      return;
    }

    // Infer type from value. null is a nil interface, as Go's Encode(&x)
    // writes for a nil x of type any.
    if (value === null) {
      this._encodeSingleton(null, GOB_INTERFACE);
      return;
    }
    if (typeof value === 'boolean') {
      this._encodeSingleton(value, GOB_BOOL);
      return;
    }
    if (typeof value === 'bigint') {
      // Default to signed int; caller can specify schema with GOB_UINT.
      this._encodeSingleton(value, GOB_INT);
      return;
    }
    if (typeof value === 'number') {
      this._encodeSingleton(value, GOB_FLOAT);
      return;
    }
    if (typeof value === 'string') {
      this._encodeSingleton(value, GOB_STRING);
      return;
    }
    if (value instanceof Uint8Array) {
      this._encodeSingleton(value, GOB_BYTES);
      return;
    }
    if (value instanceof Complex) {
      this._encodeSingleton(value, GOB_COMPLEX);
      return;
    }
    if (value instanceof GobObject) {
      // GobObjects carry their schema and type name.
      this._encodeGobObjectTopLevel(value);
      return;
    }
    if (Array.isArray(value)) {
      const elem = options?.elemType ?? this._inferElemType(value);
      const length = options?.arrayLength;
      this._encodeSingleton(value, length !== undefined ? { kind: 'array', elem, length } : { kind: 'slice', elem });
      return;
    }
    if (value instanceof Map) {
      const key = options?.keyType ?? this._inferKeyType(value);
      const elem = options?.elemType ?? this._inferMapElemType(value);
      this._encodeSingleton(value, { kind: 'map', key, elem });
      return;
    }
    throw new GobEncodeError(
      `encode: cannot infer a gob type for ${describe(value)}: pass { schema } for a struct, elemType (and keyType) for an empty array or Map, or wrap the value in a GobInterface`,
    );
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
    checkInterfaceName(goName);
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
  // Top-level values
  // ---------------------------------------------------------------------------

  /**
   * A top-level value other than a struct, as encoding/gob sends one: the
   * type ID, then the value as a singleton (a zero delta, then the value,
   * sent even when it is zero).
   */
  private _encodeSingleton(value: unknown, ft: GobFieldType): void {
    this._sendTopLevelType(ft);
    const payload = new GobWriter();
    payload.writeInt(BigInt(this._typeIdOf(ft)));
    payload.writeUInt(0n);
    this._writeFieldValue(payload, value, ft);
    this._flush(this._writer(), payload);
  }

  private _encodeGobObjectTopLevel(obj: GobObject): void {
    if (obj.schema === undefined) throw noSchema(obj);
    this._encodeStruct(obj, obj.schema);
  }

  private _encodeStruct(value: unknown, schema: Schema): void {
    this._sendTopLevelType(schema);
    const payload = new GobWriter();
    // TypeId: positive int for value message.
    payload.writeInt(BigInt(this._typeIdOf(schema)));
    this._writeStructPayload(payload, value, schema);
    this._flush(this._writer(), payload);
  }

  // ---------------------------------------------------------------------------
  // Values
  //
  // Each value is checked against its slot's wire type, and a value of
  // another JavaScript type is a GobEncodeError naming where it is, the Go
  // type and what it got: JavaScript's own conversions would write garbage
  // (a string in a []byte field as zero bytes, in a float field as NaN).
  // Errors are caught at each struct field, element and map entry on the way
  // out, to add the value's position to the message (withPath).
  // ---------------------------------------------------------------------------

  private _writeStructPayload(out: GobWriter, value: unknown, schema: Schema): void {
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
    } else if (isStructValue(value)) {
      fields = value;
    } else {
      throw mismatch(`struct ${schema.name || '(unnamed)'}`, 'a GobObject or a plain object', value);
    }
    this._checkFieldNames(fields, schema);

    let prevField = -1;
    let i = 0;
    try {
      for (; i < schema.fields.length; i++) {
        const [fieldName, fieldType] = schema.fields[i]!;
        const fieldValue = fields[fieldName];
        if (this._isZero(fieldValue, fieldType)) continue;

        const delta = i - prevField;
        out.writeUInt(BigInt(delta));
        this._writeFieldValue(out, fieldValue, fieldType);
        prevField = i;
      }
    } catch (e) {
      throw withPath(e, `${schema.name || 'struct'}.${schema.fields[i]![0]}`);
    }
    out.writeUInt(0n); // struct terminator
  }

  /**
   * Throws for a key of a struct value that is not one of its schema's
   * fields: a misspelt field would otherwise be dropped silently.
   */
  private _checkFieldNames(fields: Readonly<Record<string, unknown>>, schema: Schema): void {
    let names = this._fieldNames.get(schema);
    if (names === undefined) {
      names = new Set(schema.fields.map(([name]) => name));
      this._fieldNames.set(schema, names);
    }
    for (const key in fields) {
      if (!names.has(key)) {
        throw new GobEncodeError(
          `struct type ${schema.name || '(unnamed)'} has no field ${JSON.stringify(key)} (its fields: ${[...names].join(', ') || 'none'})`,
        );
      }
    }
  }

  /**
   * Write a value of the given type: a field, an element, a key, or a
   * singleton's body. Every nested value passes through here, so this is
   * where nesting depth is counted, as the decoder's _decodeValue counts it:
   * one level for each value that is not a basic type (structs, collections,
   * interfaces, nil ones included, and marshalers). The counted levels end
   * when an error abandons the value; encode() resets the depth.
   */
  private _writeFieldValue(out: GobWriter, value: unknown, fieldType: GobFieldType): void {
    const ft = fieldType as GobFieldType;

    if (ft.kind === 'semantic') {
      this._writeFieldValue(out, semanticEncode(ft, value), ft.wire);
      return;
    }

    if (ft.kind === 'primitive' && ft.typeId !== INTERFACE) {
      this._writePrimitiveField(out, value, ft.typeId);
      return;
    }

    if (this._depth >= this._maxDepth) {
      throw new GobEncodeError(
        `value nests deeper than maxDepth (${this._maxDepth}); raise EncodeOptions.maxDepth, and the reader's DecodeOptions.maxDepth with it`,
      );
    }
    // One function rather than a counting wrapper around a dispatcher: each
    // frame per level costs stack depth.
    this._depth++;
    if (ft.kind === 'primitive') {
      this._writeInterfaceField(out, value);
    } else if (ft.kind === 'struct') {
      // Nested struct: no byte-count prefix, no type-def, just raw delta-encoded fields.
      this._writeStructPayload(out, value, ft.schema);
    } else if (ft.kind === 'slice' || ft.kind === 'array') {
      if (!Array.isArray(value)) {
        throw mismatch(ft.kind === 'slice' ? 'slice' : `array [${ft.length}]`, 'an array', value);
      }
      if (ft.kind === 'array') checkArrayLength(value, ft.length);
      out.writeUInt(BigInt(value.length));
      let i = 0;
      try {
        for (; i < value.length; i++) this._writeFieldValue(out, value[i], ft.elem);
      } catch (e) {
        throw withPath(e, `[${i}]`);
      }
    } else if (ft.kind === 'map') {
      if (!(value instanceof Map)) throw mismatch('map', 'a Map', value);
      out.writeUInt(BigInt(value.size));
      let n = 0;
      let key: unknown;
      let atKey = true;
      try {
        for (const [k, v] of value) {
          key = k;
          atKey = true;
          this._writeFieldValue(out, k, ft.key);
          atKey = false;
          this._writeFieldValue(out, v, ft.elem);
          n++;
        }
      } catch (e) {
        throw withPath(e, atKey ? `[key ${describeKey(key, n)}]` : `[${describeKey(key, n)}]`);
      }
    } else if (ft.kind === 'marshaler') {
      const data = this._marshal(value, ft.typeName, ft.marshalerKind);
      out.writeUInt(BigInt(data.length));
      out.writeRaw(data);
    } else {
      throw new GobEncodeError(`writeFieldValue: unsupported field type kind "${(ft as {kind:string}).kind}"`);
    }
    this._depth--;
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
   * A marshaler value's bytes: a `GobEncoded`'s own, verbatim, if they are of
   * the kind being written, or else what the codec registered for the type
   * makes of the value, which must be a codec for that kind.
   */
  private _marshal(value: unknown, typeName: string, kind: MarshalerKind): Uint8Array {
    if (value instanceof GobEncoded) {
      // Go decodes a value only from the kind its type implements: a uuid's
      // MarshalBinary bytes in a GobEncoder slot are refused. (Type names are
      // not compared: Go often sends none.)
      if (value.kind !== kind) {
        throw new GobEncodeError(
          `a GobEncoded of type ${JSON.stringify(value.typeName)} holds '${value.kind}' bytes, but the slot is a '${kind}' marshaler of type ${JSON.stringify(typeName)}: Go decodes a value only from the kind its type implements`,
        );
      }
      return value.data;
    }
    const codec = this._codecFor(typeName);
    if (codec.kind !== kind) {
      throw new GobEncodeError(
        `the codec registered for marshaler type "${typeName}" writes '${codec.kind}' values, not '${kind}': a Go type's marshaler kinds need not share a format`,
      );
    }
    let data: unknown;
    try {
      data = codec.encode(value);
    } catch (e) {
      throw new GobEncodeError(
        `encoding a ${typeName || 'unnamed'} marshaler value: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
    if (!(data instanceof Uint8Array)) {
      throw new GobEncodeError(`the codec for marshaler type "${typeName}" returned ${describe(data)}, not a Uint8Array`);
    }
    return data;
  }

  private _writePrimitiveField(out: GobWriter, value: unknown, typeId: number): void {
    switch (typeId) {
      case BOOL:
        if (typeof value !== 'boolean') throw mismatch('bool', 'a boolean', value);
        out.writeBool(value);
        return;
      case INT:
        out.writeInt(toInt64(value));
        return;
      case UINT:
        out.writeUInt(toUint64(value));
        return;
      case FLOAT:
        if (typeof value !== 'number') throw mismatch('float', 'a number', value);
        out.writeFloat(value);
        return;
      case STRING:
        if (typeof value !== 'string') throw mismatch('string', 'a string', value);
        out.writeString(value);
        return;
      case BYTES:
        if (!(value instanceof Uint8Array)) throw mismatch('[]byte', 'a Uint8Array', value);
        out.writeBytes(value);
        return;
      case COMPLEX:
        if (!(value instanceof Complex)) throw mismatch('complex', 'a Complex', value);
        out.writeComplex(value);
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
        concrete = semanticEncode(ft, concrete);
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
      throw new GobEncodeError(
        `interface field: cannot encode ${describe(value)} as an interface value without its Go type: wrap it in a GobInterface with its Go name and gob type, as in new GobInterface('int', GOB_INT, 42n)${isStructValue(value) ? ', or make it a GobObject with a schema' : ''}. A value decoded with DecodeOptions.wrapInterfaces keeps both and re-encodes as it is`,
      );
    }

    checkInterfaceName(goName);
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
        this._writeStructPayload(data, concrete, ft.schema);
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
      return value === f.zero || this._isZero(semanticEncode(f, value), f.wire);
    }
    // Structs and arrays are omitted only when null (a nil pointer in Go):
    // Go sends them even when all their fields or elements are zero.
    if (f.kind === 'struct' || f.kind === 'array') return false;
    // An empty slice is omitted, as Go omits one (Len() == 0); gob cannot
    // tell it from a nil one anyway.
    if (f.kind === 'slice') {
      return Array.isArray(value) && (value as unknown[]).length === 0;
    }
    // An empty map is sent: Go omits only a nil map, since "the receiver
    // might want to use the map" (writing to a nil one panics in Go).
    if (f.kind === 'map') return false;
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

  // A position holding null or a GobInterface anywhere is an interface: a
  // decoded []any or map[any]T may hold a nil first. Otherwise the type comes
  // from the first entry.

  private _inferElemType(arr: unknown[]): GobFieldType {
    if (arr.length === 0) throw new GobEncodeError('cannot infer the element type of an empty array: pass elemType');
    return this._inferFrom(arr, 'element', 'elemType');
  }

  private _inferKeyType(map: Map<unknown, unknown>): GobFieldType {
    if (map.size === 0) throw new GobEncodeError('cannot infer the key type of an empty Map: pass keyType and elemType');
    return this._inferFrom(map.keys(), 'key', 'keyType');
  }

  private _inferMapElemType(map: Map<unknown, unknown>): GobFieldType {
    if (map.size === 0) throw new GobEncodeError('cannot infer the value type of an empty Map: pass keyType and elemType');
    return this._inferFrom(map.values(), 'value', 'elemType');
  }

  private _inferFrom(values: Iterable<unknown>, what: string, option: string): GobFieldType {
    let first: unknown;
    let seen = false;
    for (const v of values) {
      if (v === null || v === undefined || v instanceof GobInterface) return GOB_INTERFACE;
      if (!seen) {
        first = v;
        seen = true;
      }
    }
    const ft = this._inferFieldType(first);
    if (ft === undefined) {
      throw new GobEncodeError(`cannot infer the ${what} type from ${describe(first)}: pass ${option}`);
    }
    return ft;
  }

  private _inferFieldType(value: unknown): GobFieldType | undefined {
    if (typeof value === 'boolean') return GOB_BOOL;
    if (typeof value === 'bigint') return GOB_INT;
    if (typeof value === 'number') return GOB_FLOAT;
    if (typeof value === 'string') return GOB_STRING;
    if (value instanceof Uint8Array) return GOB_BYTES;
    if (value instanceof Complex) return GOB_COMPLEX;
    return undefined;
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

// ---------------------------------------------------------------------------
// Value checks and error messages
// ---------------------------------------------------------------------------

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;

/** A Go int's value: a bigint in int64 range, or a safe integer number. */
function toInt64(value: unknown): bigint {
  if (typeof value === 'bigint') {
    if (value < INT64_MIN || value > INT64_MAX) throw mismatch('int', 'a value in int64 range', value);
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw mismatch('int', 'a bigint or a safe integer number', value);
}

/** A Go uint's value: a bigint in uint64 range, or a non-negative safe integer number. */
function toUint64(value: unknown): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n || value > UINT64_MAX) throw mismatch('uint', 'a value in uint64 range', value);
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw mismatch('uint', 'a non-negative bigint or safe integer number', value);
}

/**
 * True for a value that can be a struct: an object that is none of the
 * values of other wire types (arrays, Maps, Sets, typed arrays, Dates and the
 * library's own value classes).
 */
function isStructValue(value: unknown): value is Readonly<Record<string, unknown>> {
  return (
    typeof value === 'object' && value !== null &&
    !Array.isArray(value) && !(value instanceof Map) && !(value instanceof Set) &&
    !ArrayBuffer.isView(value) && !(value instanceof Date) &&
    !(value instanceof Complex) && !(value instanceof GobEncoded) && !(value instanceof GobInterface)
  );
}

/** A SemanticType's wire value for `value`; an error from its `encode` becomes a GobEncodeError. */
function semanticEncode(ft: SemanticField<unknown>, value: unknown): unknown {
  try {
    return ft.encode(value);
  } catch (e) {
    throw new GobEncodeError(`a SemanticType's encode threw for ${describe(value)}: ${errorText(e)}`, { cause: e });
  }
}

/** The error for a value of the wrong JavaScript type for its Go type. */
function mismatch(goType: string, wanted: string, value: unknown): GobEncodeError {
  return new GobEncodeError(`a Go ${goType} needs ${wanted}, got ${describe(value)}`);
}

/** A value's JavaScript type, for an error message. Strings are not quoted: they may be secrets. */
function describe(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'undefined': return 'undefined';
    case 'string': return 'a string';
    case 'number': return `the number ${String(value)}`;
    case 'bigint': return `the bigint ${String(value)}`;
    case 'boolean': return `the boolean ${String(value)}`;
    case 'symbol': return 'a symbol';
    case 'function': return 'a function';
  }
  if (Array.isArray(value)) return 'an array';
  if (value instanceof Map) return 'a Map';
  if (value instanceof Set) return 'a Set';
  if (value instanceof Date) return 'a Date';
  if (value instanceof Uint8Array) return 'a Uint8Array';
  if (ArrayBuffer.isView(value)) return `a ${value.constructor.name}`;
  if (value instanceof GobObject) return `a GobObject of type ${JSON.stringify(value.type)}`;
  if (value instanceof GobEncoded) return `a GobEncoded of type ${JSON.stringify(value.typeName)}`;
  if (value instanceof GobInterface) return `a GobInterface named ${JSON.stringify(value.goName)}`;
  if (value instanceof Complex) return 'a Complex';
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return 'a plain object';
  const name = (proto as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === 'string' && name !== '' ? `an object of class ${name}` : 'an object';
}

/** A map key, for the position in an error message: a scalar key itself, else the entry's index. */
function describeKey(key: unknown, index: number): string {
  if (typeof key === 'bigint' || typeof key === 'number' || typeof key === 'boolean') return String(key);
  if (key === null) return 'nil';
  return `entry ${index}`;
}

function errorText(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

const PATH = Symbol('gobts.path');

interface PathedError extends GobEncodeError {
  [PATH]?: { readonly base: string; readonly segments: string[] };
}

/**
 * Adds a position (`Point.X`, `[3]`, `[key 1]`) to an error thrown while
 * encoding the value at it, and returns the error. A GobEncodeError gets the
 * position in front of its message; any other error but a stack overflow
 * (which encode() reports itself) is first wrapped in one, with the original
 * as `cause`: an error thrown by user code (a getter, a SemanticType, a
 * codec) is reported as the encoder's.
 */
function withPath(e: unknown, segment: string): unknown {
  if (isStackOverflow(e)) return e;
  const err: PathedError = e instanceof GobEncodeError ? e : new GobEncodeError(errorText(e), { cause: e });
  const path = (err[PATH] ??= { base: err.message, segments: [] });
  path.segments.unshift(segment);
  const segs = path.segments;
  const where = segs.length <= 2 * PATH_ENDS + 1
    ? joinPath(segs)
    : `${joinPath(segs.slice(0, PATH_ENDS))} > (${segs.length - 2 * PATH_ENDS} more) > ${joinPath(segs.slice(-PATH_ENDS))}`;
  err.message = `${where}: ${path.base}`;
  return err;
}

// A longer path is shortened to this many positions at each end.
const PATH_ENDS = 8;

/** Positions joined: `Outer.Items[3] > Point.X`. */
function joinPath(segments: readonly string[]): string {
  let where = '';
  for (const s of segments) where += where === '' || s.startsWith('[') ? s : ` > ${s}`;
  return where;
}

/** The error encode() throws for `e`: a GobEncodeError as it is, anything else wrapped in one. */
function asEncodeError(e: unknown): unknown {
  if (e instanceof GobEncodeError || isStackOverflow(e)) return e;
  return new GobEncodeError(errorText(e), { cause: e });
}

// encoding/gob's decoder refuses longer interface type names (decode.go,
// "name too long"), and so does ours.
const MAX_INTERFACE_NAME = 1024;

/** Throws for an interface type name longer, in UTF-8, than Go's decoder accepts. */
function checkInterfaceName(name: string): void {
  // A UTF-16 unit is at most 3 bytes of UTF-8 (a surrogate pair, 4 for 2).
  if (name.length * 3 <= MAX_INTERFACE_NAME) return;
  const bytes = new TextEncoder().encode(name).length;
  if (bytes > MAX_INTERFACE_NAME) {
    throw new GobEncodeError(
      `interface type name of ${bytes} bytes exceeds the ${MAX_INTERFACE_NAME}-byte limit Go's decoder accepts`,
    );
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
