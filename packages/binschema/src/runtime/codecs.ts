/**
 * Codec registry for `compressed` regions.
 *
 * A `compressed` field serializes its inner type to a buffer, runs it through
 * a named codec, and frames the result. Codecs are resolved by name from a
 * module-level registry:
 *
 *   - `store`   — identity passthrough (no compression). Always available.
 *   - `deflate` — raw DEFLATE (RFC 1951), via the vendored fflate.
 *   - `gzip`    — gzip container (RFC 1952), via the vendored fflate.
 *
 * The registry is pluggable: register additional codecs (zstd, lz4, snappy, …)
 * with `registerCodec(name, codec)` before encoding/decoding. Generated code
 * calls `resolveCodec(name)` to encode and `decompressRegion` to decode; an
 * unknown name throws so the failure is loud rather than silently producing
 * wrong bytes.
 */

import { Inflate, deflateSync, inflateWhole, gzipSync } from "./fflate.js";
import type { BitStreamDecoder } from "./bit-stream.js";
import { crc32 } from "./crc32.js";
import { BinSchemaError, ErrorCode } from "./errors.js";

/**
 * A codec transforms a byte buffer in both directions.
 *
 * `expectedSize` is the size the input declares for the output. It is within
 * the limit of `setMaxDecompressedSize`, but the data may still expand to
 * something else entirely: an implementation should stop once it has produced
 * more than `expectedSize` bytes. Whatever it returns is checked against the
 * declared size, and whatever it throws is reported as INVALID_ENCODING.
 */
export interface Codec {
  compress(data: Uint8Array): Uint8Array;
  decompress(data: Uint8Array, expectedSize: number): Uint8Array;
}

/** DEFLATE's best ratio: 258 bytes from a one-bit length and a one-bit distance code. */
const MAX_DEFLATE_RATIO = 1032;

/** Up to this much input is inflated in one go; more goes through in pieces. */
const INFLATE_CHUNK = 16384;

function sizeMismatch(expected: number, actual: string): BinSchemaError {
  return new BinSchemaError(ErrorCode.INVALID_ENCODING, `Decompressed size mismatch: expected ${expected}, got ${actual}`);
}

function checkUnused(unused: number): void {
  if (unused > 0) {
    throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "Compressed data continues after the end of the DEFLATE stream");
  }
}

/**
 * Inflate raw DEFLATE data that must be one whole stream and expand to exactly
 * `expectedSize` bytes.
 */
function inflateExact(data: Uint8Array, expectedSize: number): Uint8Array {
  if (data.length === 0) {
    throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "Empty DEFLATE stream");
  }
  // Checked before allocating, so the buffer below is proportional to the input.
  if (expectedSize > data.length * MAX_DEFLATE_RATIO) {
    throw sizeMismatch(expectedSize, "less");
  }

  if (data.length <= INFLATE_CHUNK) {
    // fflate drops what does not fit the buffer, so leave room for one byte too
    // many: that tells a stream that is too long from one that fits exactly.
    const { output, unused } = inflateWhole(data, new Uint8Array(expectedSize + 1));
    if (output.length !== expectedSize) {
      throw sizeMismatch(expectedSize, output.length > expectedSize ? "more" : String(output.length));
    }
    checkUnused(unused);
    return output;
  }

  // In one go, fflate would keep expanding a long stream after the output is
  // already too large. In pieces, it can be stopped.
  const out = new Uint8Array(expectedSize);
  let size = 0;
  const inflate = new Inflate((chunk) => {
    if (chunk.length > expectedSize - size) {
      throw sizeMismatch(expectedSize, "more");
    }
    out.set(chunk, size);
    size += chunk.length;
  });
  for (let start = 0; start < data.length; start += INFLATE_CHUNK) {
    const end = start + INFLATE_CHUNK;
    inflate.push(data.subarray(start, end), end >= data.length);
    checkUnused(inflate.unused());
  }
  if (size !== expectedSize) {
    throw sizeMismatch(expectedSize, String(size));
  }
  return out;
}

const GZIP_TRAILER_SIZE = 8;

/** Size of the header of a gzip member (RFC 1952, section 2.3). */
function gzipHeaderSize(data: Uint8Array): number {
  const invalid = () => new BinSchemaError(ErrorCode.INVALID_ENCODING, "Invalid gzip header");
  if (data.length < 10 + GZIP_TRAILER_SIZE || data[0] !== 0x1f || data[1] !== 0x8b || data[2] !== 8) {
    throw invalid();
  }
  const flags = data[3];
  let size = 10;
  if (flags & 4) {
    size += 2 + (data[10] | (data[11] << 8));
  }
  // File name, then comment, each zero-terminated.
  for (const flag of [8, 16]) {
    if (flags & flag) {
      const end = data.indexOf(0, size);
      if (end < 0) throw invalid();
      size = end + 1;
    }
  }
  if (flags & 2) {
    size += 2;
  }
  if (size > data.length - GZIP_TRAILER_SIZE) throw invalid();
  return size;
}

/**
 * Expand a single gzip member. Not `gunzipSync`: that allocates whatever size
 * the trailer names and does not verify the checksum.
 */
function gunzipExact(data: Uint8Array, expectedSize: number): Uint8Array {
  const trailer = data.length - GZIP_TRAILER_SIZE;
  const out = inflateExact(data.subarray(gzipHeaderSize(data), trailer), expectedSize);
  const view = new DataView(data.buffer, data.byteOffset + trailer, GZIP_TRAILER_SIZE);
  if (view.getUint32(0, true) !== crc32(out) || view.getUint32(4, true) !== expectedSize % 0x100000000) {
    throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "gzip checksum mismatch");
  }
  return out;
}

const STORE_CODEC: Codec = {
  compress: (data) => data,
  decompress: (data) => data,
};

const DEFLATE_CODEC: Codec = {
  compress: (data) => deflateSync(data),
  decompress: inflateExact,
};

const GZIP_CODEC: Codec = {
  compress: (data) => gzipSync(data),
  decompress: gunzipExact,
};

const registry = new Map<string, Codec>([
  ["store", STORE_CODEC],
  ["deflate", DEFLATE_CODEC],
  ["gzip", GZIP_CODEC],
]);

/**
 * Register (or override) a codec by name. Use for codecs that aren't built in
 * (e.g. zstd/lz4/snappy) by wrapping the library of your choice.
 */
export function registerCodec(name: string, codec: Codec): void {
  registry.set(name, codec);
}

/**
 * Resolve a codec by name. Throws BinSchemaError(INVALID_ENCODING) if the name
 * isn't a built-in and hasn't been registered.
 */
export function resolveCodec(name: string): Codec {
  const codec = registry.get(name);
  if (!codec) {
    throw new BinSchemaError(
      ErrorCode.INVALID_ENCODING,
      `No codec registered for '${name}'. Built-in codecs: store, deflate, gzip. Register custom codecs with registerCodec('${name}', …).`,
      { context: `codec:${name}` }
    );
  }
  return codec;
}

/** 256 MiB. */
const DEFAULT_MAX_DECOMPRESSED_SIZE = 256 * 1024 * 1024;

let maxDecompressedSize = DEFAULT_MAX_DECOMPRESSED_SIZE;

/**
 * Set how many bytes the `compressed` regions of one decode may expand to in
 * all, nested regions included. Applies to every decode from now on. The
 * default is 256 MiB; a region that would exceed the limit fails with
 * INVALID_VALUE before anything is decompressed.
 */
export function setMaxDecompressedSize(bytes: number): void {
  if (!(bytes >= 0)) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Invalid decompressed size limit: ${bytes}`);
  }
  maxDecompressedSize = bytes;
}

/**
 * Read the `compressedLength` bytes of a region from `decoder` and expand them
 * to exactly `uncompressedSize` bytes. Both sizes come from the input.
 */
export function decompressRegion(
  decoder: BitStreamDecoder,
  codecName: string,
  uncompressedSize: number,
  compressedLength: number
): Uint8Array {
  decoder.chargeDecompressed(uncompressedSize, maxDecompressedSize);
  const compressed = decoder.readBytesSlice(compressedLength);
  const codec = resolveCodec(codecName);
  let out: Uint8Array;
  try {
    out = codec.decompress(compressed, uncompressedSize);
  } catch (error) {
    if (error instanceof BinSchemaError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new BinSchemaError(ErrorCode.INVALID_ENCODING, `Cannot decompress: ${reason}`, {
      position: decoder.byteOffset,
      context: `codec:${codecName}`,
    });
  }
  if (out.length !== uncompressedSize) {
    throw sizeMismatch(uncompressedSize, String(out.length));
  }
  return out;
}
