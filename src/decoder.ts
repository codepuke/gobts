import { GobReader } from './codec.ts';
import { EndOfStreamError, GobDecodeError, UnexpectedEndOfStreamError, isStackOverflow } from './errors.ts';
import {
  Complex, GobEncoded, GobInterface, GobObject, KEEP_ENCODED, Schema,
  GOB_BOOL, GOB_INT, GOB_UINT, GOB_FLOAT, GOB_BYTES, GOB_STRING, GOB_COMPLEX, GOB_INTERFACE,
  ArrayOf, Marshaler, MapOf, SliceOf,
  type FieldMap, type GobFieldType, type MarshalerKind,
} from './types.ts';
import {
  BOOL, INT, UINT, FLOAT, BYTES, STRING, COMPLEX, INTERFACE,
  WIRE_TYPE, ARRAY_TYPE, COMMON_TYPE, SLICE_TYPE, STRUCT_TYPE,
  FIELD_TYPE, FIELD_TYPE_SLICE, MAP_TYPE,
  type StructWireType, type WireType,
  decodeWireType, readTypeId,
} from './wire.ts';

// ---------------------------------------------------------------------------
// Codec interface (used by decoder; mirrors what Phase 6 will fully define)
// ---------------------------------------------------------------------------

/**
 * Converts a marshaler type's bytes to and from a TypeScript value. `decode`
 * throws on bytes the Go type would reject, and returns `KEEP_ENCODED` for
 * well-formed bytes that `T` cannot represent, which then decode to a
 * `GobEncoded`. The decoder reports either failure as `GobDecodeError`, and
 * the encoder reports a failing `encode` as `GobEncodeError`, with the
 * codec's error as the `cause`.
 *
 * `kind` is the Go interface gob uses for the type: `'gob'` (`GobEncoder`),
 * `'binary'` (`encoding.BinaryMarshaler`) or `'text'`. The decoder applies a
 * codec only to values of that kind, and the encoder writes the codec's
 * values as that kind.
 */
export interface Codec<T> {
  readonly kind: MarshalerKind;
  encode(value: T): Uint8Array;
  decode(bytes: Uint8Array): T | typeof KEEP_ENCODED;
}

export type CodecMap = Record<string, Codec<unknown>>;

export interface DecodeOptions {
  codecs?: CodecMap;
  /**
   * What to do with a string that is not valid UTF-8, which a Go string may
   * be. `'strict'` (the default) throws `GobDecodeError`. `'replace'` decodes
   * it with U+FFFD replacement characters, losing the original bytes, so
   * distinct strings can decode equal (as map keys, a `GobDecodeError`).
   */
  stringErrors?: 'strict' | 'replace';
  registry?: Map<string, (fields: Record<string, unknown>) => unknown>;
  /**
   * Deepest nesting of values the decoder follows before rejecting the
   * stream with `GobDecodeError`. A self-referential type (`type S []S`, or a
   * linked list through an interface) lets a hostile stream nest one level
   * per byte. Defaults to `DEFAULT_MAX_DEPTH`.
   */
  maxDepth?: number;
  /**
   * The zero-value budget's rate: how many struct fields the decoder may fill
   * per byte of the stream it reads. A decoded struct holds every field its
   * type declares, zero-filled where the wire omits it, and gob omits zero
   * fields, so a struct value can cost far more fields than bytes. Each
   * decoder may fill 1,048,576 fields plus this many per byte of every message
   * it reads (the bytes after each length prefix, type definitions included),
   * and spends a struct type's field count on each struct value; going past it
   * is a `GobDecodeError`. `0` leaves the 1,048,576 floor alone, and `Infinity`
   * turns the check off. Defaults to `DEFAULT_ZERO_VALUE_BUDGET` (64): enough
   * for a slice of 5,156 all-zero 300-field structs in one stream.
   */
  zeroValueBudget?: number;
  /**
   * Return every non-nil interface value as a `GobInterface` holding the
   * name Go registered its type under (as sent), a descriptor of its type,
   * and the value decoded as usual: struct fields, slice and array elements,
   * map keys and values, and a top-level interface value alike. Structs are
   * wrapped too; the `GobObject` inside keeps its `goName`. A nil interface
   * is still `null`. A wrapped value re-encodes under the same name, with a
   * type Go accepts, so `int64(1)` stays an `int64` and `Celsius(21.5)` a
   * `main.Celsius`, and a `map[any]T` keeps keys Go keeps apart.
   *
   * Off by default: interface values then decode to the bare value (`42n`,
   * a `GobObject`), and only a struct keeps its name, as `goName`.
   */
  wrapInterfaces?: boolean;
}

/**
 * Default `DecodeOptions.maxDepth`. Chosen to stay well inside the default
 * JavaScript stack of Node, Bun and browsers for the most stack-hungry shape
 * (a linked list through interface values).
 */
export const DEFAULT_MAX_DEPTH = 1000;

/**
 * Default `DecodeOptions.zeroValueBudget`: 64 zero-filled struct fields per
 * byte read, on top of the 1,048,576 floor.
 */
export const DEFAULT_ZERO_VALUE_BUDGET = 64;

/**
 * Largest message the decoder accepts, in bytes. A declared length at or past
 * it is rejected as corrupt before anything is buffered for it. encoding/gob's
 * own limit is larger (8 GiB on 64-bit), but no JavaScript runtime holds a
 * message that size in one `Uint8Array`.
 */
export const MAX_MESSAGE_SIZE = 1 << 30;

/**
 * The zero-value budget's floor. A decoded struct holds every declared field,
 * so each struct value fills as many slots as its type has fields, with a
 * zero value for each field the wire omits. A stream could define a type with
 * 50,000 fields and follow it with one-byte values, for 50,000 slots per
 * byte. Each decoder therefore starts with ZERO_VALUE_FLOOR slots, gains
 * DecodeOptions.zeroValueBudget (default DEFAULT_ZERO_VALUE_BUDGET) for every
 * byte of every message it reads, type definitions included, and spends a
 * struct's field count on each struct value, so the work is bounded by the
 * input's size. Going past it is a GobDecodeError.
 */
const ZERO_VALUE_FLOOR = 1 << 20;

// Lowest type ID a stream may define (encoding/gob's firstUserId): IDs below it
// are reserved for gob's built-in types.
const FIRST_DEFINABLE_TYPE_ID = 64;

// encoding/gob rejects longer concrete type names in interface values.
const MAX_INTERFACE_NAME = 1024;

const EMPTY = new Uint8Array(0);

// The smallest buffer feed() allocates.
const INITIAL_BUFFER = 4096;

/**
 * The zero-valued fields of a struct type, built once per type: `template`
 * holds every field with its zero value (shared, immutable ones), and
 * `fresh` lists the fields whose zero value is mutable and must be created
 * per struct value.
 */
interface ZeroTemplate {
  readonly template: Readonly<Record<string, unknown>>;
  readonly names: readonly string[];
  readonly values: readonly unknown[];
  readonly fresh: ReadonlyArray<readonly [string, () => unknown]>;
  // True when no field is named __proto__, so the template can be copied by
  // assignment: faster than spread, but assignment uses [[Set]], and would
  // set the copy's prototype instead of defining that field.
  readonly assignable: boolean;
}

// Up to this many fields, Object.assign copies a template fastest. Past it,
// V8 keeps objects as hash tables and a loop of assignments is several times
// faster.
const ASSIGN_LIMIT = 1024;

/** A new fields object holding a struct type's zero values. */
function copyTemplate(zero: ZeroTemplate): Record<string, unknown> {
  if (!zero.assignable) return { ...zero.template };
  if (zero.names.length <= ASSIGN_LIMIT) return Object.assign({}, zero.template);
  const out: Record<string, unknown> = {};
  const { names, values } = zero;
  for (let i = 0; i < names.length; i++) out[names[i]!] = values[i];
  return out;
}

const newSlice = (): unknown[] => [];
const newMap = (): Map<unknown, unknown> => new Map();
const newBytes = (): Uint8Array => new Uint8Array(0);

// Bootstrap type IDs that are always in the registry as null.
const BOOTSTRAP_IDS = new Set([
  BOOL, INT, UINT, FLOAT, BYTES, STRING, COMPLEX, INTERFACE,
  WIRE_TYPE, ARRAY_TYPE, COMMON_TYPE, SLICE_TYPE, STRUCT_TYPE,
  FIELD_TYPE, FIELD_TYPE_SLICE, MAP_TYPE,
]);

/**
 * The cursor over the current message. Every value read from a message must
 * lie inside it, so running off the end is corrupt data, not end of stream.
 */
class MessageReader extends GobReader {
  // Set for stringErrors: 'strict'.
  private readonly _fatal: TextDecoder | null;

  constructor(strict: boolean) {
    super(EMPTY);
    this._fatal = strict ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }) : null;
  }

  protected override underflow(detail: string): never {
    throw new GobDecodeError(`corrupt message: it ends early, ${detail}`);
  }

  override text(bytes: Uint8Array): string {
    if (this._fatal === null) return super.text(bytes);
    try {
      return this._fatal.decode(bytes);
    } catch (e) {
      throw new GobDecodeError(
        "a string in the stream is not valid UTF-8; set DecodeOptions.stringErrors to 'replace' to decode it with U+FFFD replacement characters",
        { cause: e },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// GobDecoder
// ---------------------------------------------------------------------------

export class GobDecoder {
  // The stream's bytes: the first _len of _buf. _buf is the caller's array
  // until the first feed(), then one of the decoder's own, with room to
  // grow (see feed()).
  private _buf: Uint8Array;
  private _len: number;
  private _owned: boolean;
  // Start of the first message of the next value. Only a successful decode()
  // (or a corrupt one, which skips what it read) moves it.
  private _pos: number;
  // Where the next message of the value being decoded starts.
  private _next: number;
  // The current message. One reader serves the whole value: an interface value
  // can continue in a later message, and the code decoding the enclosing
  // value must then carry on in that message too, as encoding/gob does.
  private readonly _msg: MessageReader;
  private _depth: number;
  private readonly _maxDepth: number;
  // Struct field slots this decoder may still fill (see ZERO_VALUE_FLOOR),
  // the slots each byte read adds, and whether the budget is off (Infinity).
  private _budget: number;
  private readonly _budgetRate: number;
  private readonly _unbudgeted: boolean;
  private readonly _zeroTemplates: Map<number, ZeroTemplate>;
  // Type IDs registered by the decode() in progress, removed again if the
  // value turns out to be incomplete so that a retry after feed() can re-read
  // their definitions.
  private _defined: number[];
  private readonly _typeRegistry: Map<number, WireType | null>;
  // Descriptors of the stream's types: GobObject.schema, built when first read.
  private readonly _schemas: WireSchemas;
  private readonly _codecRegistry: Map<string, Codec<unknown>>;
  private readonly _factory: Map<string, (fields: Record<string, unknown>) => unknown>;
  private readonly _wrap: boolean;
  // The framing error that made the stream unusable, if one has: after a bad
  // message length there is no telling where the next message starts.
  private _fatal: GobDecodeError | undefined;

  constructor(bytes: Uint8Array = new Uint8Array(0), options?: DecodeOptions) {
    this._buf = bytes;
    this._len = bytes.length;
    this._owned = false;
    this._pos = 0;
    this._next = 0;
    const stringErrors = options?.stringErrors ?? 'strict';
    if (stringErrors !== 'strict' && stringErrors !== 'replace') {
      throw new RangeError(`stringErrors must be 'strict' or 'replace', got ${String(stringErrors)}`);
    }
    this._msg = new MessageReader(stringErrors === 'strict');
    this._depth = 0;
    this._defined = [];
    this._budget = ZERO_VALUE_FLOOR;
    this._zeroTemplates = new Map();

    const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
    if (!Number.isInteger(maxDepth) || maxDepth < 1) {
      throw new RangeError(`maxDepth must be a positive integer, got ${maxDepth}`);
    }
    this._maxDepth = maxDepth;

    // Infinity skips the check rather than counting: Infinity * 0 is NaN.
    const rate = options?.zeroValueBudget ?? DEFAULT_ZERO_VALUE_BUDGET;
    if (rate !== Infinity && !(Number.isInteger(rate) && rate >= 0)) {
      throw new RangeError(`zeroValueBudget must be a non-negative integer or Infinity, got ${String(rate)}`);
    }
    this._budgetRate = rate;
    this._unbudgeted = rate === Infinity;

    // Pre-populate bootstrap type IDs as null.
    this._typeRegistry = new Map();
    for (const id of BOOTSTRAP_IDS) {
      this._typeRegistry.set(id, null);
    }
    this._schemas = new WireSchemas(this._typeRegistry);

    this._codecRegistry = new Map();
    if (options?.codecs) {
      for (const [name, codec] of Object.entries(options.codecs)) {
        this._codecRegistry.set(name, codec);
      }
    }

    // A copy, as for codecs: register() must not write into the caller's Map.
    this._factory = new Map(options?.registry ?? []);
    const wrap = options?.wrapInterfaces ?? false;
    if (typeof wrap !== 'boolean') {
      throw new RangeError(`wrapInterfaces must be a boolean, got ${String(wrap)}`);
    }
    this._wrap = wrap;
  }

  /**
   * Append bytes to the internal buffer. The bytes are copied, so the
   * caller may reuse its array. Buffering is amortized linear: the buffer
   * doubles when it is full, and the bytes already decoded are dropped only
   * once they are at least half of it.
   */
  feed(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    if (this._owned && this._len + bytes.length <= this._buf.length) {
      this._buf.set(bytes, this._len);
      this._len += bytes.length;
      return;
    }
    // Out of room, or still the caller's array: drop the consumed prefix if
    // it is at least half the bytes held, and grow.
    const drop = this._pos * 2 >= this._len ? this._pos : 0;
    const keep = this._len - drop;
    const need = keep + bytes.length;
    let buf = this._buf;
    if (!this._owned || need > buf.length) {
      buf = new Uint8Array(Math.max(INITIAL_BUFFER, need * 2));
      buf.set(this._buf.subarray(drop, this._len));
    } else {
      buf.copyWithin(0, drop, this._len);
    }
    buf.set(bytes, keep);
    this._buf = buf;
    this._owned = true;
    this._len = need;
    this._pos -= drop;
  }

  /**
   * Decode the next complete value.
   *
   * Throws `EndOfStreamError` when the buffer ends cleanly between values,
   * and `UnexpectedEndOfStreamError` when it ends partway through one; in
   * that case nothing is consumed, so the call can be repeated after
   * `feed()`. Throws `GobDecodeError` on corrupt data: inside a message,
   * the messages read are skipped and the next call reads on; a corrupt
   * message length (a framing error) makes every later call throw.
   */
  decode<T = unknown>(): T {
    if (this._fatal !== undefined) {
      throw new GobDecodeError(`gob stream unusable after an earlier framing error: ${this._fatal.message}`, {
        cause: this._fatal,
      });
    }
    const start = this._pos;
    const budget = this._budget;
    this._next = start;
    this._depth = 0;
    this._defined = [];
    this._msg.load(EMPTY);
    this._schemas.begin();
    let rollback = false;
    try {
      const typeId = this._typeSequence(false);
      const value = this._decodeTopLevel(typeId);
      // Bytes left in the message after the value are ignored, as encoding/gob does.
      this._pos = this._next;
      return value as T;
    } catch (e) {
      if (e instanceof UnexpectedEndOfStreamError) {
        for (const id of this._defined) {
          this._typeRegistry.delete(id);
          this._zeroTemplates.delete(id);
          this._schemas.forget(id);
        }
        // Descriptors built for this value may refer to those types.
        rollback = true;
        this._pos = start;
        this._budget = budget;
        throw e;
      }
      // Corrupt data: skip the messages read, as encoding/gob does. (After a
      // clean end of stream nothing was read.)
      this._pos = this._next;
      if (isStackOverflow(e)) {
        throw new GobDecodeError(
          `value nesting exhausted the JavaScript call stack; lower DecodeOptions.maxDepth (now ${this._maxDepth})`,
        );
      }
      throw e;
    } finally {
      this._schemas.end(rollback);
      this._msg.load(EMPTY);
      this._defined = [];
    }
  }

  /**
   * Attempt to decode; returns `{ ok: false }` when no complete value is
   * buffered — at a clean end of stream, or partway through a value whose
   * remaining bytes have not been fed yet. `hasMore()` tells the two apart.
   */
  tryDecode<T = unknown>(): { ok: true; value: T } | { ok: false } {
    // After a framing error, decode() throws: the stream never ends cleanly.
    if (this._fatal !== undefined) return { ok: true, value: this.decode<T>() };
    if (!this.hasMore()) return { ok: false };
    try {
      return { ok: true, value: this.decode<T>() };
    } catch (e) {
      if (e instanceof EndOfStreamError || e instanceof UnexpectedEndOfStreamError) return { ok: false };
      throw e;
    }
  }

  /**
   * True if the buffer has unread bytes. After `tryDecode()` returns
   * `{ ok: false }`, true means the buffer ends partway through a value.
   * False after a framing error, which leaves the stream unusable.
   */
  hasMore(): boolean {
    return this._fatal === undefined && this._pos < this._len;
  }

  /**
   * Register a factory for a Go struct type: the name it was registered under
   * in Go (`"main.Point"`, matched for a struct from an interface slot), or
   * its unqualified name (`"Point"`, matched everywhere).
   */
  register<T>(goTypeName: string, factory: (fields: Record<string, unknown>) => T): void {
    this._factory.set(goTypeName, factory as (f: Record<string, unknown>) => unknown);
  }

  /** Register a codec for a marshaler type. */
  registerCodec<T>(typeName: string, codec: Codec<T>): void {
    this._codecRegistry.set(typeName, codec as Codec<unknown>);
  }

  [Symbol.iterator](): IterableIterator<unknown> {
    const decoder = this;
    return {
      next(): IteratorResult<unknown> {
        const result = decoder.tryDecode();
        if (!result.ok) return { done: true, value: undefined };
        return { done: false, value: result.value };
      },
      [Symbol.iterator]() { return this; },
    };
  }

  // ---------------------------------------------------------------------------
  // Private: message framing
  // ---------------------------------------------------------------------------

  /**
   * Load the next message of the stream into the message reader. Returns
   * false if the buffer ends exactly here; throws UnexpectedEndOfStreamError
   * if it ends inside the message.
   */
  private _recvMessage(): boolean {
    const buf = this._buf;
    const end = this._len;
    let p = this._next;
    if (p >= end) return false;

    // The length prefix is a gob uint, read straight from the stream buffer.
    const first = buf[p++]!;
    let len: number;
    if (first < 0x80) {
      len = first;
    } else {
      const n = 256 - first;
      if (n > 8) {
        throw this._framingError(`corrupt message length: ${n}-byte uint exceeds 64 bits`);
      }
      if (p + n > end) {
        throw new UnexpectedEndOfStreamError('gob stream ends inside a message length');
      }
      let v = 0n;
      for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(buf[p++]!);
      if (v >= BigInt(MAX_MESSAGE_SIZE)) {
        throw this._framingError(`message length ${v} exceeds the ${MAX_MESSAGE_SIZE}-byte limit`);
      }
      len = Number(v);
    }
    if (len > end - p) {
      throw new UnexpectedEndOfStreamError(
        `gob stream ends inside a message: ${len} bytes declared, ${end - p} buffered`,
      );
    }
    this._msg.load(buf.subarray(p, p + len));
    this._next = p + len;
    if (!this._unbudgeted) this._budget += this._budgetRate * len;
    return true;
  }

  /**
   * A framing error: fatal, and sticky. Every later decode() throws, and
   * hasMore() is false.
   */
  private _framingError(message: string): GobDecodeError {
    this._fatal = new GobDecodeError(message);
    return this._fatal;
  }

  /**
   * Read type definitions until a value's type ID, and return that ID.
   * Mirrors encoding/gob's decodeTypeSequence:
   *
   * - When the current message is used up, the sequence continues in the next
   *   one. At the top level every definition is a message of its own; an
   *   interface value whose concrete type is new continues, after the
   *   definitions, in a later message.
   * - Inside an interface value (`inInterface`), a definition can instead be
   *   followed by more of the same message: the uint length of the next
   *   delimited chunk, which is skipped. At the top level that is an error.
   */
  private _typeSequence(inInterface: boolean): number {
    let first = true;
    for (;;) {
      if (this._msg.eof() && !this._recvMessage()) {
        if (first && !inInterface) throw new EndOfStreamError();
        throw new UnexpectedEndOfStreamError(
          inInterface
            ? 'gob stream ends before the rest of an interface value'
            : 'gob stream ends after a type definition, before the value that needs it',
        );
      }
      const id = readTypeId(this._msg);
      if (id >= 0) return id;
      this._recvType(-id);
      if (!this._msg.eof()) {
        if (!inInterface) {
          throw new GobDecodeError(`extra data after the definition of type ID ${-id}`);
        }
        this._msg.readUInt();
      }
      first = false;
    }
  }

  /** Read a type definition for `id` from the message reader and register it. */
  private _recvType(id: number): void {
    if (id < FIRST_DEFINABLE_TYPE_ID) {
      throw new GobDecodeError(`type definition for reserved type ID ${id}`);
    }
    if (this._typeRegistry.has(id)) {
      throw new GobDecodeError(`duplicate definition of type ID ${id}`);
    }
    const wt = decodeWireType(this._msg);
    this._typeRegistry.set(id, wt);
    this._defined.push(id);
  }

  // ---------------------------------------------------------------------------
  // Private: value dispatch
  // ---------------------------------------------------------------------------

  /**
   * Decode a value as encoding/gob sends it on its own: the value of a
   * message, or the concrete value of an interface. A struct's field deltas
   * start at once; any other value follows a zero "singleton" delta.
   */
  private _decodeTopLevel(typeId: number, qualifiedName?: string): unknown {
    // Built-in IDs are in the registry (as null), so undefined means never defined.
    const wt = this._typeRegistry.get(typeId);
    if (wt === undefined) {
      throw new GobDecodeError(`value of undefined type ID ${typeId}`);
    }
    if (wt?.struct !== undefined) {
      return this._decodeStruct(typeId, wt.struct, qualifiedName);
    }
    const delta = this._msg.readUInt();
    if (delta !== 0n) {
      throw new GobDecodeError(`corrupt data: field delta ${delta} for a singleton value, want 0`);
    }
    return this._decodeValue(typeId);
  }

  /**
   * Decode a value of the given type: a field, an element, a key, or a
   * singleton's body. Every nested value passes through here, so this is where
   * nesting depth is counted. (One function rather than a counting wrapper
   * around a dispatcher: each frame per level costs stack depth.)
   */
  private _decodeValue(typeId: number): unknown {
    const r = this._msg;
    switch (typeId) {
      case BOOL: return r.readBool();
      case INT: return r.readInt();
      case UINT: return r.readUInt();
      case FLOAT: return r.readFloat();
      case BYTES: return r.readBytes();
      case STRING: return r.readString();
      case COMPLEX: return r.readComplex();
    }

    if (this._depth >= this._maxDepth) {
      throw new GobDecodeError(`value nesting exceeds ${this._maxDepth} levels`);
    }
    // No try/finally: an error abandons the whole value, and decode() resets
    // the depth.
    this._depth++;
    let v: unknown;
    if (typeId === INTERFACE) {
      v = this._decodeInterface();
    } else {
      const wt = this._typeRegistry.get(typeId);
      if (wt === undefined) {
        throw new GobDecodeError(`unknown type ID ${typeId}`);
      }
      if (wt === null) {
        throw new GobDecodeError(`bootstrap type ID ${typeId} not valid as a value type`);
      }
      if (wt.struct !== undefined) {
        v = this._decodeStruct(typeId, wt.struct);
      } else if (wt.slice !== undefined) {
        v = this._decodeList(wt.slice.elem, -1);
      } else if (wt.array !== undefined) {
        v = this._decodeList(wt.array.elem, wt.array.len);
      } else if (wt.map !== undefined) {
        v = this._decodeMap(wt.map.key, wt.map.elem);
      } else if (wt.gobEncoder !== undefined || wt.binaryMarshaler !== undefined || wt.textMarshaler !== undefined) {
        v = this._applyCodec(wt, r.readBytes());
      } else {
        throw new GobDecodeError(`type ID ${typeId}: unsupported wire type variant`);
      }
    }
    this._depth--;
    return v;
  }

  // ---------------------------------------------------------------------------
  // Private: struct decoding
  // ---------------------------------------------------------------------------

  /**
   * Decode a struct's field deltas and values.
   *
   * `qualifiedName` is supplied only when the struct arrived as the concrete
   * value of an interface field, where the wire carries two different names:
   * the package-qualified name from `gob.Register` (the interface header) and
   * the unqualified `CommonType.Name` (the type definition). The qualified one
   * is preferred for factory lookup because it disambiguates same-named types
   * from different packages; the unqualified one is the portable key the sister
   * ports use, so it stays as the fallback.
   */
  private _decodeStruct(
    typeId: number,
    structT: StructWireType,
    qualifiedName?: string,
  ): GobObject | unknown {
    const numFields = structT.fields.length;
    if (!this._unbudgeted) {
      this._budget -= numFields;
      if (this._budget < 0) {
        throw new GobDecodeError(
          `zero-value budget exhausted: a value of the ${numFields}-field struct type "${structT.common.name}" would take the decoder past ${ZERO_VALUE_FLOOR} zero-filled fields plus ${this._budgetRate} per byte read. ` +
            `Gob omits zero fields, so a stream of wide, mostly-zero structs can cost far more fields than bytes. ` +
            `Raise DecodeOptions.zeroValueBudget (now ${this._budgetRate}), or set it to Infinity to turn the check off`,
        );
      }
    }

    // Pre-populate all fields with their zero values. Every field is then an
    // own property, so assigning to one by name (even __proto__) sets it.
    const zero = this._zeroTemplate(typeId, structT);
    const fields = copyTemplate(zero);
    for (const [name, make] of zero.fresh) fields[name] = make();

    const r = this._msg;
    let fieldNum = -1;
    // A zero delta ends the struct; so does the end of the message, as in
    // encoding/gob.
    while (!r.eof()) {
      const delta = r.readUInt();
      if (delta === 0n) break;
      // Compared as a bigint: a huge delta must not round or wrap into range.
      if (delta > BigInt(numFields - 1 - fieldNum)) {
        throw new GobDecodeError(
          `field index ${BigInt(fieldNum) + delta} out of range for struct "${structT.common.name}" (${numFields} fields)`,
        );
      }
      fieldNum += Number(delta);
      const fieldDef = structT.fields[fieldNum]!;
      fields[fieldDef.name] = this._decodeValue(fieldDef.id);
    }

    const typeName = structT.common.name;
    const factory =
      (qualifiedName !== undefined ? this._factory.get(qualifiedName) : undefined) ??
      this._factory.get(typeName);
    if (factory !== undefined) {
      try {
        return factory(fields);
      } catch (e) {
        if (isStackOverflow(e)) throw e;
        // Always wrapped, as a codec's errors are: an EndOfStreamError or
        // UnexpectedEndOfStreamError from the factory (one that decodes a
        // nested gob payload) must not pass for the end of this stream.
        throw new GobDecodeError(
          `decoding a struct of type ${JSON.stringify(typeName)}: its registered factory threw ${errorText(e)}`,
          { cause: e },
        );
      }
    }
    // GobObject.type stays the unqualified wire name, matching the sister ports
    // and the testdata sidecars. A struct from an interface slot keeps the name
    // its type was registered under, so it re-encodes under the same name.
    return new GobObject(typeName, fields, this._schemas.thunk(typeId), qualifiedName);
  }

  // ---------------------------------------------------------------------------
  // Private: collection decoding
  //
  // Element counts come off the wire and are not trusted: nothing is
  // allocated up front, and since every element takes at least one byte, an
  // element that would start at the end of the message is corrupt data. That
  // bounds the work by the bytes actually present. The count is not checked
  // against the message size up front: a slice of interfaces can continue in
  // a later message.
  // ---------------------------------------------------------------------------

  /** Decode a slice (`arrayLen` -1) or an array, whose count must equal its type's length. */
  private _decodeList(elemTypeId: number, arrayLen: number): unknown[] {
    const r = this._msg;
    const count = r.readUInt();
    if (arrayLen >= 0 && count !== BigInt(arrayLen)) {
      throw new GobDecodeError(`array of ${count} elements, its type has ${arrayLen}`);
    }
    const result: unknown[] = [];
    for (let i = 0, n = Number(count); i < n; i++) {
      if (r.eof()) {
        throw new GobDecodeError(`corrupt message: it ends after ${i} of ${count} elements`);
      }
      result.push(this._decodeValue(elemTypeId));
    }
    return result;
  }

  private _decodeMap(keyTypeId: number, elemTypeId: number): Map<unknown, unknown> {
    const r = this._msg;
    const count = r.readUInt();
    const result = new Map<unknown, unknown>();
    for (let i = 0, n = Number(count); i < n; i++) {
      if (r.eof()) {
        throw new GobDecodeError(`corrupt message: it ends after ${i} of ${count} map entries`);
      }
      const key = this._decodeValue(keyTypeId);
      const val = this._decodeValue(elemTypeId);
      result.set(key, val);
    }
    // Keys Go keeps apart can be one Map key: int(1) and int64(1) in a
    // map[any]T both decode to 1n, every NaN is one key under SameValueZero,
    // and 'replace' strings can decode alike. Losing entries silently is
    // worse than refusing the map.
    if (result.size !== Number(count)) {
      const lost = Number(count) - result.size;
      throw new GobDecodeError(
        `a map of ${count} entries in the stream decodes to ${result.size}: ${lost} of its keys are distinct in Go but equal here ` +
          '(int and int64 interface keys both decode to the same bigint, NaN keys are one Map key, and replaced strings can be equal). ' +
          "Decode with DecodeOptions.wrapInterfaces to keep interface keys of different Go types apart, decode marshaler keys without codecs, or keep stringErrors 'strict'",
      );
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Private: interface decoding
  // ---------------------------------------------------------------------------

  /**
   * Decode an interface value: the concrete type's registered name (empty for
   * nil), the definitions of any types the stream has not sent yet, the
   * concrete type ID, a byte count, and the concrete value.
   *
   * The concrete value is decoded in place on the shared message reader, as
   * encoding/gob does. The byte count is advisory and ignored: when the
   * concrete value holds a nested interface whose type is new, the encoder
   * writes that type's definition inside this value, splitting it into
   * several delimited chunks, and the count covers only the first. Afterwards
   * the reader may be in a later message than the one this value began in;
   * the enclosing value carries on from there.
   */
  private _decodeInterface(): unknown {
    const r = this._msg;
    const nameLen = r.readUInt();
    if (nameLen === 0n) return null;
    if (nameLen > BigInt(MAX_INTERFACE_NAME)) {
      throw new GobDecodeError(`interface type name of ${nameLen} bytes exceeds the ${MAX_INTERFACE_NAME}-byte limit`);
    }
    const typeName = r.text(r.readRaw(Number(nameLen)));

    const concreteId = this._typeSequence(true);
    r.readUInt();
    // A registered type is never an interface type, so Go rejects this,
    // with or without wrapInterfaces (a GobInterface cannot hold it either).
    if (concreteId === INTERFACE) {
      throw new GobDecodeError(`interface value "${typeName}" names the interface type as its concrete type`);
    }
    if (!this._wrap) return this._decodeTopLevel(concreteId, typeName);
    const value = this._decodeTopLevel(concreteId, typeName);
    return new GobInterface(typeName, this._schemas.describe(concreteId), value);
  }

  // ---------------------------------------------------------------------------
  // Private: helpers
  // ---------------------------------------------------------------------------

  /** The zero-valued fields of struct type `typeId`, built on its first value. */
  private _zeroTemplate(typeId: number, structT: StructWireType): ZeroTemplate {
    let zero = this._zeroTemplates.get(typeId);
    if (zero !== undefined) return zero;
    const template: Record<string, unknown> = {};
    const fresh: Array<readonly [string, () => unknown]> = [];
    for (const f of structT.fields) {
      const z = this._zeroValue(f.id);
      if (typeof z === 'function') {
        // A placeholder, so the field keeps its place in the key order.
        setField(template, f.name, null);
        fresh.push([f.name, z as () => unknown]);
      } else {
        setField(template, f.name, z);
      }
    }
    zero = {
      template,
      names: Object.keys(template),
      values: Object.values(template),
      fresh,
      assignable: !Object.hasOwn(template, '__proto__'),
    };
    this._zeroTemplates.set(typeId, zero);
    return zero;
  }

  /**
   * The zero value of a field of type `typeId`, or, for a type whose zero
   * value is mutable, a function making a fresh one.
   *
   * An absent struct or array field is null. Go always sends a struct or an
   * array field, so it is absent only when Go had a nil pointer to one
   * (`*Point`, `*[3]int`), and null re-encodes as that nil pointer.
   */
  private _zeroValue(typeId: number): unknown {
    if (typeId === BOOL) return false;
    if (typeId === INT || typeId === UINT) return 0n;
    if (typeId === FLOAT) return 0;
    if (typeId === STRING) return '';
    if (typeId === BYTES) return newBytes;
    if (typeId === COMPLEX) return Complex.ZERO;
    if (typeId === INTERFACE) return null;

    const wt = this._typeRegistry.get(typeId);
    if (wt !== undefined && wt !== null) {
      if (wt.slice !== undefined) return newSlice;
      if (wt.map !== undefined) return newMap;
    }
    return null;
  }

  /**
   * Decode a marshaler value's bytes with the codec registered for its type
   * name, or keep them as a `GobEncoded` when there is none, when the codec is
   * for another marshaler kind than the wire's (the bytes of one Go type's
   * `GobEncode` and `MarshalBinary` need not agree), or when the codec cannot
   * represent the value.
   */
  private _applyCodec(wt: WireType, data: Uint8Array): unknown {
    const [typeName, kind] = marshalerOf(wt)!;
    const codec = this._codecRegistry.get(typeName);
    if (codec === undefined || codec.kind !== kind) {
      return new GobEncoded(typeName, data, kind);
    }
    let v: unknown;
    try {
      v = codec.decode(data);
    } catch (e) {
      // Always wrapped, even a GobDecodeError: an UnexpectedEndOfStreamError
      // from inside a codec must not pass for the end of this stream.
      throw new GobDecodeError(`decoding a ${typeName || 'unnamed'} marshaler value: ${errorMessage(e)}`, { cause: e });
    }
    return v === KEEP_ENCODED ? new GobEncoded(typeName, data, kind) : v;
  }
}

/** The Go type name and marshaler kind of a marshaler wire type, or undefined for any other. */
function marshalerOf(wt: WireType): [string, MarshalerKind] | undefined {
  if (wt.gobEncoder) return [wt.gobEncoder.common.name, 'gob'];
  if (wt.binaryMarshaler) return [wt.binaryMarshaler.common.name, 'binary'];
  if (wt.textMarshaler) return [wt.textMarshaler.common.name, 'text'];
  return undefined;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function errorText(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

// ---------------------------------------------------------------------------
// Descriptors of the stream's types
// ---------------------------------------------------------------------------

const PRIMITIVE_FIELDS: ReadonlyMap<number, GobFieldType> = new Map<number, GobFieldType>([
  [BOOL, GOB_BOOL], [INT, GOB_INT], [UINT, GOB_UINT], [FLOAT, GOB_FLOAT],
  [BYTES, GOB_BYTES], [STRING, GOB_STRING], [COMPLEX, GOB_COMPLEX], [INTERFACE, GOB_INTERFACE],
]);

/**
 * Builds the field type descriptor a wire type describes, so a decoded value
 * can be re-encoded as it is: a `Schema` for a struct (`GobObject.schema`),
 * `SliceOf`/`ArrayOf`/`MapOf` for a collection, `Marshaler(name, kind)` for a
 * marshaler, and the `GOB_*` constant for a built-in type. Each is built once
 * per type ID, when first needed, and shared by every value of the type.
 *
 * A collection is cached before its element type is described, so a type
 * that contains itself through collections alone (Go's `type S []S`) gets a
 * descriptor whose element leads back to the descriptor itself; a struct
 * that contains itself refers to its schema through `Schema.ref`.
 *
 * This holds the decoder's type registry but not the decoder, so a decoded
 * object does not keep the stream's buffer alive.
 */
class WireSchemas {
  private readonly _types: ReadonlyMap<number, WireType | null>;
  private readonly _cache = new Map<number, GobFieldType>();
  private readonly _thunks = new Map<number, () => Schema>();
  // Struct types whose schemas are being built, and collection types whose
  // keys are being described (they are cached only after): meeting one
  // again is a cycle.
  private readonly _building = new Set<number>();
  // Type IDs cached by the describe() in progress, uncached if it fails.
  private _added: number[] = [];
  // Type IDs cached during the decode() in progress, or null between them.
  private _log: number[] | null = null;

  constructor(types: ReadonlyMap<number, WireType | null>) {
    this._types = types;
  }

  /** Start logging what is cached, for a decode() that may be rolled back. */
  begin(): void {
    this._log = [];
  }

  /** Stop logging; forget what was cached since begin() if the decode() is rolled back. */
  end(rollback: boolean): void {
    if (rollback && this._log !== null) for (const id of this._log) this.forget(id);
    this._log = null;
  }

  /** Drop what was cached for a type ID whose definition was rolled back. */
  forget(id: number): void {
    this._cache.delete(id);
    this._thunks.delete(id);
  }

  /** A function returning the schema of struct type `id`, shared by all its values. */
  thunk(id: number): () => Schema {
    let t = this._thunks.get(id);
    if (t === undefined) {
      t = () => this.describe(id) as Schema;
      this._thunks.set(id, t);
    }
    return t;
  }

  /**
   * The descriptor of type `id`. A definition that refers to a type the
   * stream never defined, or to one that is not a value type, is a
   * `GobDecodeError`, and nothing is cached for it.
   */
  describe(id: number): GobFieldType {
    const known = PRIMITIVE_FIELDS.get(id) ?? this._cache.get(id);
    if (known !== undefined) return known;
    try {
      return this._field(id);
    } catch (e) {
      for (const added of this._added) this._cache.delete(added);
      if (isStackOverflow(e)) {
        throw new GobDecodeError(`the definition of type ID ${id} nests too deeply to describe`);
      }
      throw e;
    } finally {
      this._added = [];
      this._building.clear();
    }
  }

  private _remember(id: number, ft: GobFieldType): void {
    this._cache.set(id, ft);
    this._added.push(id);
    this._log?.push(id);
  }

  private _field(id: number): GobFieldType {
    const known = PRIMITIVE_FIELDS.get(id) ?? this._cache.get(id);
    if (known !== undefined) return known;
    const wt = this._types.get(id);
    if (wt === undefined || wt === null) {
      throw new GobDecodeError(`type ID ${id} is not a value type`);
    }

    const st = wt.struct;
    if (st !== undefined) {
      // A struct that refers to itself, directly or through other types: the
      // field reads the schema once it is built.
      if (this._building.has(id)) return Schema.ref(() => this.describe(id) as Schema);
      this._building.add(id);
      const fields: FieldMap = {};
      for (const f of st.fields) setField(fields, f.name, this._field(f.id));
      const schema = new Schema(st.common.name, fields);
      this._building.delete(id);
      this._remember(id, schema);
      return schema;
    }

    const marshaler = marshalerOf(wt);
    if (marshaler !== undefined) {
      const ft = Marshaler(marshaler[0], marshaler[1]);
      this._remember(id, ft);
      return ft;
    }

    // The collection is cached before its element type is described, which
    // can lead back to it. Its element is set before anything reads it.
    let elem: GobFieldType | undefined;
    const getElem = (): GobFieldType => elem!;
    let ft: GobFieldType;
    let elemId: number;
    if (wt.slice !== undefined) {
      ft = SliceOf(getElem);
      elemId = wt.slice.elem;
    } else if (wt.array !== undefined) {
      ft = ArrayOf(getElem, wt.array.len);
      elemId = wt.array.elem;
    } else if (wt.map !== undefined) {
      // A Go map key cannot contain its map; a stream whose key does is corrupt.
      if (this._building.has(id)) {
        throw new GobDecodeError(`type ID ${id} is a map whose key type contains the map`);
      }
      this._building.add(id);
      ft = MapOf(this._field(wt.map.key), getElem);
      this._building.delete(id);
      elemId = wt.map.elem;
    } else {
      throw new GobDecodeError(`type ID ${id}: unsupported wire type variant`);
    }
    this._remember(id, ft);
    elem = this._field(elemId);
    return ft;
  }
}

/**
 * Sets a struct field on a decoded fields object as an own property. Field
 * names come from the stream, and plain assignment of a name such as
 * `__proto__` would invoke Object.prototype's setter and replace the object's
 * prototype instead of adding a field.
 */
function setField(fields: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(fields, name, { value, writable: true, enumerable: true, configurable: true });
}
