import type { Codec } from '../decoder.ts';
import { GobDecodeError, GobEncodeError } from '../errors.ts';
import { KEEP_ENCODED } from '../types.ts';

// Seconds from January 1, year 1 to January 1, 1970 (Unix epoch).
// Matches Go's time package: 1969 full years × 365.2425 days/year × 86400 s/day.
const SECS_FROM_YEAR1_TO_UNIX_EPOCH = 62135596800n;

// The largest distance from the Unix epoch a Date can hold, in milliseconds
// (ECMAScript's time value range: 100,000,000 days either side).
const MAX_DATE_MS = 8_640_000_000_000_000n;

/**
 * Codec for Go's `time.Time`, as gob sends it: through `GobEncode`.
 *
 * Decoding accepts exactly what Go's `Time.UnmarshalBinary` accepts:
 *
 *   byte[0]:       version, 1 or 2
 *   bytes[1..8]:   seconds since January 1, year 1, UTC (int64 big-endian)
 *   bytes[9..12]:  nanoseconds within the second (int32 big-endian)
 *   bytes[13..14]: zone offset in minutes (int16 big-endian); -1 = UTC
 *   byte[15]:      version 2 only: the offset's seconds (int8), for zones
 *                  such as local mean time whose offset is not whole minutes
 *
 * Version 1 is exactly 15 bytes and version 2 exactly 16; any other length or
 * version throws.
 *
 * Precision: JavaScript Date has millisecond resolution only. Sub-millisecond
 * nanoseconds (1–999_999 ns) are truncated on decode. The zone offset is
 * discarded: the decoded Date is the same instant, in UTC.
 *
 * A well-formed time that no Date can hold (more than about 275,000 years from
 * 1970, or a nanosecond count outside 0–999,999,999, which Go accepts) decodes
 * to `KEEP_ENCODED`, so the decoder returns it as a `GobEncoded`.
 *
 * Encoding writes version 1 with the UTC offset.
 *
 * `kind` is 'gob': time.Time implements both encoding.GobEncoder and
 * encoding.BinaryMarshaler, and gob uses GobEncoder when a type has both, so
 * its values always arrive as 'gob' marshaler values. Go rejects a time.Time
 * written as 'binary', and the decoder leaves a 'binary' value named "Time"
 * as a GobEncoded.
 */
export const TimeCodec: Codec<Date> = {
  kind: 'gob',

  decode(data: Uint8Array): Date | typeof KEEP_ENCODED {
    if (data.length === 0) {
      throw new GobDecodeError('TimeCodec: no data');
    }
    const version = data[0]!;
    if (version !== 1 && version !== 2) {
      throw new GobDecodeError(`TimeCodec: unsupported version ${version}`);
    }
    const want = version === 1 ? 15 : 16;
    if (data.length !== want) {
      throw new GobDecodeError(`TimeCodec: a version ${version} time is ${want} bytes, got ${data.length}`);
    }

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const secFromYear1 = view.getBigInt64(1, false);
    const nsec = view.getInt32(9, false);
    if (nsec < 0 || nsec > 999_999_999) return KEEP_ENCODED;

    const ms = (secFromYear1 - SECS_FROM_YEAR1_TO_UNIX_EPOCH) * 1000n + BigInt(Math.floor(nsec / 1_000_000));
    if (ms > MAX_DATE_MS || ms < -MAX_DATE_MS) return KEEP_ENCODED;
    return new Date(Number(ms));
  },

  encode(value: Date): Uint8Array {
    const ms = value.getTime();
    if (Number.isNaN(ms)) {
      throw new GobEncodeError('TimeCodec: cannot encode an Invalid Date');
    }
    const buf = new Uint8Array(15);
    const view = new DataView(buf.buffer);

    const unixSec = BigInt(Math.floor(ms / 1000));
    const secFromYear1 = unixSec + SECS_FROM_YEAR1_TO_UNIX_EPOCH;

    // Nanoseconds within the second (from millisecond precision).
    let nsWithinSec = (ms % 1000) * 1_000_000;
    if (nsWithinSec < 0) nsWithinSec += 1_000_000_000;

    buf[0] = 1; // version
    view.setBigInt64(1, secFromYear1, false);
    view.setInt32(9, nsWithinSec, false);
    // int16 big-endian offset minutes: -1 = UTC (JS Date has no timezone info)
    view.setInt16(13, -1, false);

    return buf;
  },
};
