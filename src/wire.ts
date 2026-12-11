import type { GobReader } from './codec.ts';
import { GobDecodeError } from './errors.ts';

// ---------------------------------------------------------------------------
// Bootstrap type ID constants
// ---------------------------------------------------------------------------

export const BOOL = 1;
export const INT = 2;
export const UINT = 3;
export const FLOAT = 4;
export const BYTES = 5;
export const STRING = 6;
export const COMPLEX = 7;
export const INTERFACE = 8;
export const WIRE_TYPE = 16;
export const ARRAY_TYPE = 17;
export const COMMON_TYPE = 18;
export const SLICE_TYPE = 19;
export const STRUCT_TYPE = 20;
export const FIELD_TYPE = 21;
export const FIELD_TYPE_SLICE = 22;
export const MAP_TYPE = 23;
// The first type ID this encoder assigns. Go's own firstUserId is 64, and a
// fresh Go process gives its first user type 64; starting at 65, as pygob and
// gobdotnet do, is harmless (IDs are per-stream labels) and keeps byte-level
// tests stable.
export const FIRST_USER_ID = 65;

// ---------------------------------------------------------------------------
// Wire-type record interfaces
// ---------------------------------------------------------------------------

export interface CommonType {
  readonly name: string;
  readonly id: number;
}

export interface FieldWireType {
  readonly name: string;
  readonly id: number;
}

export interface StructWireType {
  readonly common: CommonType;
  readonly fields: ReadonlyArray<FieldWireType>;
}

export interface SliceWireType {
  readonly common: CommonType;
  readonly elem: number;
}

export interface ArrayWireType {
  readonly common: CommonType;
  readonly elem: number;
  readonly len: number;
}

export interface MapWireType {
  readonly common: CommonType;
  readonly key: number;
  readonly elem: number;
}

export interface MarshalerWireType {
  readonly common: CommonType;
}

export interface WireType {
  readonly array?: ArrayWireType;
  readonly slice?: SliceWireType;
  readonly struct?: StructWireType;
  readonly map?: MapWireType;
  readonly gobEncoder?: MarshalerWireType;
  readonly binaryMarshaler?: MarshalerWireType;
  readonly textMarshaler?: MarshalerWireType;
}

// ---------------------------------------------------------------------------
// Wire-type decoding
// ---------------------------------------------------------------------------

const INT32_MAX = 2n ** 31n - 1n;

/**
 * Read a type ID. Gob type IDs are int32; a value outside that range (or
 * -2^31, whose negation is not an int32) is corrupt data, rejected here before
 * it can be rounded by the conversion to `number`. Negative IDs are allowed:
 * message framing uses them to mark type definitions.
 */
export function readTypeId(r: GobReader): number {
  const v = r.readInt();
  if (v > INT32_MAX || v < -INT32_MAX) {
    throw new GobDecodeError(`type ID ${v} out of int32 range`);
  }
  return Number(v);
}

/** Read the ID of a type a definition refers to (field, element, key), which must be positive. */
function readRefTypeId(r: GobReader, what: string): number {
  const v = r.readInt();
  if (v <= 0n || v > INT32_MAX) {
    throw new GobDecodeError(`${what}: invalid type ID ${v}`);
  }
  return Number(v);
}

/**
 * Read the next field number of a delta-encoded wire-type struct: `prev` plus
 * the next delta, or -1 at the zero terminator. The delta is compared as a
 * bigint, so a huge one cannot round or wrap to a valid index.
 */
function nextField(r: GobReader, prev: number, numFields: number, what: string): number {
  const delta = r.readUInt();
  if (delta === 0n) return -1;
  if (delta > BigInt(numFields - 1 - prev)) {
    throw new GobDecodeError(
      `${what}: field index ${BigInt(prev) + delta} out of range (${numFields} fields)`,
    );
  }
  return prev + Number(delta);
}

function decodeCommonType(r: GobReader): CommonType {
  let name = '';
  let id = 0;
  for (let f = nextField(r, -1, 2, 'CommonType'); f >= 0; f = nextField(r, f, 2, 'CommonType')) {
    if (f === 0) {
      name = r.readString();
    } else {
      id = readTypeId(r);
    }
  }
  return { name, id };
}

function decodeFieldWireType(r: GobReader): FieldWireType {
  let name = '';
  let id = 0;
  for (let f = nextField(r, -1, 2, 'fieldType'); f >= 0; f = nextField(r, f, 2, 'fieldType')) {
    if (f === 0) {
      name = r.readString();
    } else {
      id = readRefTypeId(r, `field ${JSON.stringify(name)}`);
    }
  }
  return { name, id };
}

function decodeArrayWireType(r: GobReader): ArrayWireType {
  let common: CommonType = { name: '', id: 0 };
  let elem = 0;
  let len = 0;
  for (let f = nextField(r, -1, 3, 'arrayType'); f >= 0; f = nextField(r, f, 3, 'arrayType')) {
    if (f === 0) {
      common = decodeCommonType(r);
    } else if (f === 1) {
      elem = readRefTypeId(r, 'array element');
    } else {
      const v = r.readInt();
      if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new GobDecodeError(`arrayType: invalid length ${v}`);
      }
      len = Number(v);
    }
  }
  return { common, elem, len };
}

function decodeSliceWireType(r: GobReader): SliceWireType {
  let common: CommonType = { name: '', id: 0 };
  let elem = 0;
  for (let f = nextField(r, -1, 2, 'sliceType'); f >= 0; f = nextField(r, f, 2, 'sliceType')) {
    if (f === 0) {
      common = decodeCommonType(r);
    } else {
      elem = readRefTypeId(r, 'slice element');
    }
  }
  return { common, elem };
}

function decodeStructWireType(r: GobReader): StructWireType {
  let common: CommonType = { name: '', id: 0 };
  let fields: FieldWireType[] = [];
  for (let f = nextField(r, -1, 2, 'structType'); f >= 0; f = nextField(r, f, 2, 'structType')) {
    if (f === 0) {
      common = decodeCommonType(r);
    } else {
      const count = r.readUInt();
      // Every field record takes at least one byte, so a count beyond the
      // bytes left is corrupt; checking first keeps a lying count cheap.
      if (count > BigInt(r.remaining)) {
        throw new GobDecodeError(`structType: ${count} fields declared, ${r.remaining} bytes left`);
      }
      fields = [];
      for (let i = 0, n = Number(count); i < n; i++) {
        fields.push(decodeFieldWireType(r));
      }
    }
  }
  return { common, fields };
}

function decodeMapWireType(r: GobReader): MapWireType {
  let common: CommonType = { name: '', id: 0 };
  let key = 0;
  let elem = 0;
  for (let f = nextField(r, -1, 3, 'mapType'); f >= 0; f = nextField(r, f, 3, 'mapType')) {
    if (f === 0) {
      common = decodeCommonType(r);
    } else if (f === 1) {
      key = readRefTypeId(r, 'map key');
    } else {
      elem = readRefTypeId(r, 'map element');
    }
  }
  return { common, key, elem };
}

function decodeMarshalerWireType(r: GobReader): MarshalerWireType {
  let common: CommonType = { name: '', id: 0 };
  for (let f = nextField(r, -1, 1, 'gobEncoderType'); f >= 0; f = nextField(r, f, 1, 'gobEncoderType')) {
    common = decodeCommonType(r);
  }
  return { common };
}

/**
 * Decode a WireType struct from the reader.
 *
 * The reader must be positioned immediately after the type-ID field in a
 * type-definition message. Dispatches on the delta-encoded field index to
 * produce the correct variant.
 *
 * Critical: collection types (slice, map, array) have empty CommonType.Name.
 * Since gob omits zero-value fields, the Name field is not transmitted and
 * the Id field arrives with delta=2 (skipping Name at index 0). This is
 * handled transparently inside decodeCommonType.
 *
 * Throws GobDecodeError on a field index past a struct's last field, a type ID
 * outside int32 (or not positive where it names another type), or a
 * definition that does not set exactly one variant.
 */
export function decodeWireType(r: GobReader): WireType {
  let array: ArrayWireType | undefined;
  let slice: SliceWireType | undefined;
  let struct: StructWireType | undefined;
  let map: MapWireType | undefined;
  let gobEncoder: MarshalerWireType | undefined;
  let binaryMarshaler: MarshalerWireType | undefined;
  let textMarshaler: MarshalerWireType | undefined;

  let variants = 0;
  for (let f = nextField(r, -1, 7, 'wireType'); f >= 0; f = nextField(r, f, 7, 'wireType')) {
    variants++;
    if (f === 0) {
      array = decodeArrayWireType(r);
    } else if (f === 1) {
      slice = decodeSliceWireType(r);
    } else if (f === 2) {
      struct = decodeStructWireType(r);
    } else if (f === 3) {
      map = decodeMapWireType(r);
    } else if (f === 4) {
      gobEncoder = decodeMarshalerWireType(r);
    } else if (f === 5) {
      binaryMarshaler = decodeMarshalerWireType(r);
    } else {
      textMarshaler = decodeMarshalerWireType(r);
    }
  }
  // encoding/gob always sets exactly one variant.
  if (variants !== 1) {
    throw new GobDecodeError(`wireType: ${variants} type variants set, want 1`);
  }

  const wt: WireType = {};
  if (array !== undefined) (wt as { array?: ArrayWireType }).array = array;
  if (slice !== undefined) (wt as { slice?: SliceWireType }).slice = slice;
  if (struct !== undefined) (wt as { struct?: StructWireType }).struct = struct;
  if (map !== undefined) (wt as { map?: MapWireType }).map = map;
  if (gobEncoder !== undefined) (wt as { gobEncoder?: MarshalerWireType }).gobEncoder = gobEncoder;
  if (binaryMarshaler !== undefined) (wt as { binaryMarshaler?: MarshalerWireType }).binaryMarshaler = binaryMarshaler;
  if (textMarshaler !== undefined) (wt as { textMarshaler?: MarshalerWireType }).textMarshaler = textMarshaler;
  return wt;
}

/** Return the type ID that this WireType describes. */
export function wireTypeId(wt: WireType): number {
  if (wt.array) return wt.array.common.id;
  if (wt.slice) return wt.slice.common.id;
  if (wt.struct) return wt.struct.common.id;
  if (wt.map) return wt.map.common.id;
  if (wt.gobEncoder) return wt.gobEncoder.common.id;
  if (wt.binaryMarshaler) return wt.binaryMarshaler.common.id;
  if (wt.textMarshaler) return wt.textMarshaler.common.id;
  throw new GobDecodeError('WireType has no variant set');
}

/** Return the display name of a WireType (for error messages). */
export function wireTypeName(wt: WireType): string {
  if (wt.array) return wt.array.common.name || '<array>';
  if (wt.slice) return wt.slice.common.name || '<slice>';
  if (wt.struct) return wt.struct.common.name;
  if (wt.map) return wt.map.common.name || '<map>';
  if (wt.gobEncoder) return wt.gobEncoder.common.name;
  if (wt.binaryMarshaler) return wt.binaryMarshaler.common.name;
  if (wt.textMarshaler) return wt.textMarshaler.common.name;
  return '<unknown>';
}
