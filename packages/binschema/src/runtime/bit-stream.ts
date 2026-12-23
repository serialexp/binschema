/**
 * BitStream - Low-level bit-level reading/writing
 *
 * Handles bit-level precision for encoding/decoding.
 * Maintains a buffer and bit offset for streaming operations.
 */

import { BinSchemaError, ErrorCode } from "./errors.js";

export type Endianness = "big_endian" | "little_endian";
export type BitOrder = "msb_first" | "lsb_first";

/** Fixed-width integer types that can carry a length, count, size or position. */
export type LengthType = "uint8" | "uint16" | "uint32" | "uint64";

export type TextEncoding = "utf8" | "ascii" | "latin1" | "utf16";

const MAX_LENGTH: Record<LengthType, number | bigint> = {
  uint8: 0xff,
  uint16: 0xffff,
  uint32: 0xffffffff,
  uint64: 0xffffffffffffffffn,
};

const MAX_UINT64 = 0xffffffffffffffffn;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;

/**
 * Check a value before any of its bytes are written. A number beyond
 * Number.MAX_SAFE_INTEGER may already have been rounded, so those must be bigint.
 */
function checkedInteger(value: number | bigint, min: bigint, max: bigint, encoding: string): bigint {
  if (typeof value !== "bigint" && !Number.isSafeInteger(value)) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `${encoding} encoding requires an integer (a bigint above 2^53 - 1), got ${value}`);
  }
  const integer = BigInt(value);
  if (integer < 0n && min === 0n) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `${encoding} encoding requires non-negative value, got ${value}`);
  }
  if (integer < min || integer > max) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `${encoding} value ${value} is out of range (${min} to ${max})`);
  }
  return integer;
}

/** For a value that is not one of the integers its field can hold: out of range, or no integer at all. */
function doesNotFit(value: unknown, field: string): BinSchemaError {
  return new BinSchemaError(ErrorCode.INVALID_VALUE, `${value} does not fit in ${field}`);
}

/** Decoded varlengths are numbers where a number can hold them exactly, and bigints beyond. */
function numberIfSafe(value: bigint): number | bigint {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

/** The bytes of a float on their way in or out; nothing holds on to them. */
const floatScratch = new DataView(new ArrayBuffer(8));

// A byte order mark at the start is part of the text: it is what was encoded.
const utf8Decoder = new globalThis.TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** How many code units one call converts: each is an argument, and those go on the stack. */
const CODE_UNITS_PER_CALL = 8192;

/** The string with these UTF-16 code units, however many there are. */
function stringFromCodeUnits(units: Uint8Array | Uint16Array): string {
  if (units.length <= CODE_UNITS_PER_CALL) {
    return String.fromCharCode(...units);
  }
  let text = "";
  for (let start = 0; start < units.length; start += CODE_UNITS_PER_CALL) {
    text += String.fromCharCode(...units.subarray(start, start + CODE_UNITS_PER_CALL));
  }
  return text;
}

const utf8Encoder = new globalThis.TextEncoder();

const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

/**
 * Whether `text` has half of a surrogate pair without the other half: such a string is
 * no text in any encoding. The built-in check costs next to nothing, the expression more
 * than encoding the text does, so that is only for engines without the former.
 */
const hasUnpairedSurrogate: (text: string) => boolean =
  "isWellFormed" in String.prototype
    ? (text) => !(text as string & { isWellFormed(): boolean }).isWellFormed()
    : (text) => UNPAIRED_SURROGATE.test(text);

const MAX_CHARACTER = { ascii: 0x7f, latin1: 0xff };

/**
 * The bytes of `text` in an encoding. Fails if the encoding does not have all of its
 * characters. The endianness matters for UTF-16 only.
 */
export function encodeText(text: string, encoding: TextEncoding, endianness: Endianness): Uint8Array {
  if (encoding === "ascii" || encoding === "latin1") {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const character = text.charCodeAt(i);
      if (character > MAX_CHARACTER[encoding]) {
        throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Character ${i} of ${JSON.stringify(text)} does not exist in ${encoding}`);
      }
      bytes[i] = character;
    }
    return bytes;
  }
  if (hasUnpairedSurrogate(text)) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `${JSON.stringify(text)} contains an unpaired surrogate`);
  }
  if (encoding === "utf8") return utf8Encoder.encode(text);
  const bytes = new Uint8Array(2 * text.length);
  const high = endianness === "big_endian" ? 0 : 1;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    bytes[2 * i + high] = unit >> 8;
    bytes[2 * i + 1 - high] = unit & 0xff;
  }
  return bytes;
}

/** Fail if `text` contains a zero, for strings that are read up to the first one. */
function checkNoZero(text: string): void {
  if (text.includes("\0")) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `${JSON.stringify(text)} contains a zero, where it would end`);
  }
}

/**
 * BitStreamEncoder - Write bits to a byte stream
 */
export class BitStreamEncoder {
  private bytes: number[] = [];
  private currentByte: number = 0;
  private bitOffset: number = 0; // Bits used in currentByte (0-7)
  private paddingBits: number = 0; // Bits that finish() added to fill the last byte
  private startBit: number = 0; // Bits of the first byte that come before this encoder's output (0-7)
  private bitOrder: BitOrder;

  constructor(bitOrder: BitOrder = "msb_first") {
    this.bitOrder = bitOrder;
  }

  /**
   * Write bits to stream
   * @param value - Value to write; fails if it needs more than `size` bits
   * @param size - Number of bits to write (1-64)
   *
   * Note: bitOrder controls byte-level bit packing (via writeBit),
   * but multi-bit values are always written LSB-first (standard for bitfields)
   */
  writeBits(value: number | bigint, size: number): void {
    if (size < 1 || size > 64) {
      throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Invalid bit size: ${size} (must be 1-64)`);
    }

    // Optimization: Use Number operations for sizes <= 31 (much faster than BigInt)
    // Note: size=32 needs special handling because (1 << 32) overflows in JS
    if (size <= 31 && typeof value !== 'bigint') {
      const val = value & ((1 << size) - 1);
      if (val !== value) throw doesNotFit(value, `${size} bits`);

      if (this.bitOrder === "lsb_first") {
        for (let i = 0; i < size; i++) {
          this.writeBit((val >> i) & 1);
        }
      } else {
        for (let i = size - 1; i >= 0; i--) {
          this.writeBit((val >> i) & 1);
        }
      }
      return;
    }

    // Fast path for size=32 with Number input (common case)
    if (size === 32 && typeof value !== 'bigint') {
      const val = value >>> 0;
      if (val !== value) throw doesNotFit(value, "32 bits");

      if (this.bitOrder === "lsb_first") {
        for (let i = 0; i < 32; i++) {
          this.writeBit((val >>> i) & 1);
        }
      } else {
        for (let i = 31; i >= 0; i--) {
          this.writeBit((val >>> i) & 1);
        }
      }
      return;
    }

    // BigInt path for sizes > 32 or bigint input
    const val = checkedInteger(value, 0n, (1n << BigInt(size)) - 1n, `${size}-bit`);

    if (this.bitOrder === "lsb_first") {
      for (let i = 0; i < size; i++) {
        const bit = Number((val >> BigInt(i)) & 1n);
        this.writeBit(bit);
      }
    } else {
      for (let i = size - 1; i >= 0; i--) {
        const bit = Number((val >> BigInt(i)) & 1n);
        this.writeBit(bit);
      }
    }
  }

  /**
   * Write a two's complement number of `size` bits (1-64). Fails if such a
   * number cannot hold the value.
   */
  writeSignedBits(value: number | bigint, size: number): void {
    if (size >= 1 && size <= 32 && typeof value !== "bigint") {
      const unused = 32 - size;
      if ((value << unused) >> unused !== value) throw doesNotFit(value, `${size} signed bits`);
      this.writeBits((value << unused) >>> unused, size);
      return;
    }
    if (size < 1 || size > 64) {
      throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Invalid bit size: ${size} (must be 1-64)`);
    }
    const limit = 1n << BigInt(size - 1);
    this.writeBits(BigInt.asUintN(size, checkedInteger(value, -limit, limit - 1n, `Signed ${size}-bit`)), size);
  }

  /**
   * Write a single bit
   */
  private writeBit(bit: number): void {
    if (this.bitOrder === "msb_first") {
      // MSB first: fill from left to right
      // Bit 0 is leftmost (MSB), bit 7 is rightmost (LSB)
      this.currentByte |= (bit << (7 - this.bitOffset));
    } else {
      // LSB first: fill from right to left
      // Bit 0 is rightmost (LSB), bit 7 is leftmost (MSB)
      this.currentByte |= (bit << this.bitOffset);
    }

    this.bitOffset++;

    // Byte is full, flush it
    if (this.bitOffset === 8) {
      this.bytes.push(this.currentByte);
      this.currentByte = 0;
      this.bitOffset = 0;
    }
  }

  /**
   * Write uint8 (8 bits)
   * Optimized to write directly when byte-aligned
   */
  writeUint8(value: number): void {
    // The bitwise operators round to a 32-bit integer, so a fraction or NaN differs too
    if ((value & 0xFF) !== value) throw doesNotFit(value, "uint8");
    if (this.bitOffset === 0) {
      // Byte-aligned: write directly
      this.bytes.push(value);
    } else {
      // Not byte-aligned: write LSB-first (standard for byte values)
      for (let i = 0; i < 8; i++) {
        const bit = (value >> i) & 1;
        this.writeBit(bit);
      }
    }
  }

  /**
   * Write uint16
   */
  writeUint16(value: number, endianness: Endianness): void {
    if ((value & 0xFFFF) !== value) throw doesNotFit(value, "uint16");
    if (endianness === "big_endian") {
      this.writeUint8((value >> 8) & 0xFF);
      this.writeUint8(value & 0xFF);
    } else {
      this.writeUint8(value & 0xFF);
      this.writeUint8((value >> 8) & 0xFF);
    }
  }

  /**
   * Write uint32
   */
  writeUint32(value: number, endianness: Endianness): void {
    if ((value >>> 0) !== value) throw doesNotFit(value, "uint32");
    if (endianness === "big_endian") {
      this.writeUint8((value >>> 24) & 0xFF);
      this.writeUint8((value >>> 16) & 0xFF);
      this.writeUint8((value >>> 8) & 0xFF);
      this.writeUint8(value & 0xFF);
    } else {
      this.writeUint8(value & 0xFF);
      this.writeUint8((value >>> 8) & 0xFF);
      this.writeUint8((value >>> 16) & 0xFF);
      this.writeUint8((value >>> 24) & 0xFF);
    }
  }

  /**
   * Write uint64 (as bigint)
   */
  writeUint64(value: bigint, endianness: Endianness): void {
    if (BigInt.asUintN(64, value) !== value) throw doesNotFit(value, "uint64");
    if (endianness === "big_endian") {
      this.writeUint8(Number((value >> 56n) & 0xFFn));
      this.writeUint8(Number((value >> 48n) & 0xFFn));
      this.writeUint8(Number((value >> 40n) & 0xFFn));
      this.writeUint8(Number((value >> 32n) & 0xFFn));
      this.writeUint8(Number((value >> 24n) & 0xFFn));
      this.writeUint8(Number((value >> 16n) & 0xFFn));
      this.writeUint8(Number((value >> 8n) & 0xFFn));
      this.writeUint8(Number(value & 0xFFn));
    } else {
      this.writeUint8(Number(value & 0xFFn));
      this.writeUint8(Number((value >> 8n) & 0xFFn));
      this.writeUint8(Number((value >> 16n) & 0xFFn));
      this.writeUint8(Number((value >> 24n) & 0xFFn));
      this.writeUint8(Number((value >> 32n) & 0xFFn));
      this.writeUint8(Number((value >> 40n) & 0xFFn));
      this.writeUint8(Number((value >> 48n) & 0xFFn));
      this.writeUint8(Number((value >> 56n) & 0xFFn));
    }
  }

  /**
   * Write int8 (two's complement)
   */
  writeInt8(value: number): void {
    if ((value << 24) >> 24 !== value) throw doesNotFit(value, "int8");
    this.writeUint8(value & 0xFF);
  }

  /**
   * Write int16 (two's complement)
   */
  writeInt16(value: number, endianness: Endianness): void {
    if ((value << 16) >> 16 !== value) throw doesNotFit(value, "int16");
    this.writeUint16(value & 0xFFFF, endianness);
  }

  /**
   * Write int32 (two's complement)
   */
  writeInt32(value: number, endianness: Endianness): void {
    if ((value | 0) !== value) throw doesNotFit(value, "int32");
    this.writeUint32(value >>> 0, endianness);
  }

  /**
   * Write int64 (two's complement)
   */
  writeInt64(value: bigint, endianness: Endianness): void {
    if (BigInt.asIntN(64, value) !== value) throw doesNotFit(value, "int64");
    this.writeUint64(BigInt.asUintN(64, value), endianness);
  }

  /**
   * Write float32 (IEEE 754)
   */
  writeFloat32(value: number, endianness: Endianness): void {
    if (Number.isFinite(value) && !Number.isFinite(Math.fround(value))) throw doesNotFit(value, "float32");
    floatScratch.setFloat32(0, value, endianness === "little_endian");

    for (let i = 0; i < 4; i++) {
      this.writeUint8(floatScratch.getUint8(i));
    }
  }

  /**
   * Write float64 (IEEE 754)
   */
  writeFloat64(value: number, endianness: Endianness): void {
    floatScratch.setFloat64(0, value, endianness === "little_endian");

    for (let i = 0; i < 8; i++) {
      this.writeUint8(floatScratch.getUint8(i));
    }
  }

  /**
   * Write variable-length integer (DER encoding)
   * - Short form: 0x00-0x7F (values 0-127)
   * - Long form: 0x80+N followed by N bytes big-endian (values 128+)
   */
  writeVarlengthDER(value: number | bigint): void {
    const val = checkedInteger(value, 0n, MAX_UINT64, "DER length");

    if (val < 128n) {
      // Short form: single byte
      this.writeUint8(Number(val));
    } else {
      // Long form: determine number of bytes needed (BigInt avoids 32-bit shift truncation)
      let numBytes = 0;
      let temp = val;
      while (temp > 0n) {
        numBytes++;
        temp >>= 8n;
      }

      // Write length-of-length byte
      this.writeUint8(0x80 | numBytes);

      // Write length bytes in big-endian order
      for (let i = numBytes - 1; i >= 0; i--) {
        this.writeUint8(Number((val >> BigInt(i * 8)) & 0xFFn));
      }
    }
  }

  /**
   * Write variable-length integer (LEB128 encoding)
   * - MSB continuation bit, little-endian, 7 bits per byte
   * - Used in Protocol Buffers, WebAssembly, DWARF
   */
  writeVarlengthLEB128(value: number | bigint): void {
    let val = checkedInteger(value, 0n, MAX_UINT64, "LEB128");

    do {
      let byte = Number(val & 0x7Fn); // Get lower 7 bits
      val >>= 7n; // Shift right by 7 bits

      if (val !== 0n) {
        byte |= 0x80; // Set continuation bit
      }

      this.writeUint8(byte);
    } while (val !== 0n);
  }

  /**
   * Write zigzag-encoded signed varint (zigzag transform + unsigned LEB128).
   * Used by Protocol Buffers (sint32/sint64) and Apache Thrift compact protocol.
   * zigzag(n) = (n << 1) ^ (n >> 63)  [arithmetic shift], computed in 64-bit.
   */
  writeVarlengthZigZag(value: number | bigint): void {
    const val = checkedInteger(value, MIN_INT64, MAX_INT64, "ZigZag");
    // 64-bit zigzag: map signed -> unsigned. asUintN keeps it in the u64 domain.
    const zz = BigInt.asUintN(64, (val << 1n) ^ (val >> 63n));
    this.writeVarlengthLEB128(zz);
  }

  /**
   * Write signed LEB128 (SLEB128). Used by DWARF debug info and WebAssembly.
   * Sign-extension based; a distinct wire format from zigzag.
   */
  writeVarlengthSLEB128(value: number | bigint): void {
    let val = checkedInteger(value, MIN_INT64, MAX_INT64, "SLEB128");
    let more = true;
    while (more) {
      let byte = Number(val & 0x7Fn);
      val >>= 7n; // arithmetic shift (BigInt >> is arithmetic for negatives)
      // Sign bit of the 7-bit group:
      const signBitSet = (byte & 0x40) !== 0;
      if ((val === 0n && !signBitSet) || (val === -1n && signBitSet)) {
        more = false;
      } else {
        byte |= 0x80;
      }
      this.writeUint8(byte);
    }
  }

  /**
   * Write variable-length integer (EBML encoding)
   * - Leading zeros indicate width, self-synchronizing
   * - Used in Matroska/WebM
   */
  writeVarlengthEBML(value: number | bigint): void {
    // The all-ones value of each width is reserved.
    const val = checkedInteger(value, 0n, (1n << 56n) - 2n, "EBML VINT");

    // Determine width needed (including marker bit) using BigInt so widths 5..8
    // don't wrap JS's 32-bit shift count.
    let width = 1;
    let maxVal = (1n << 7n) - 2n; // -2 because all-ones is reserved

    while (val > maxVal && width < 8) {
      width++;
      maxVal = (1n << BigInt(width * 7)) - 2n;
    }

    const markerBit = 1n << BigInt(width * 7);
    const encoded = markerBit | val;

    // Write bytes in big-endian order
    for (let i = width - 1; i >= 0; i--) {
      this.writeUint8(Number((encoded >> BigInt(i * 8)) & 0xFFn));
    }
  }

  /**
   * Write variable-length integer (VLQ encoding - MIDI style)
   * - MSB-first (big-endian), 7 bits per byte, MSB is continuation bit
   * - Used in MIDI files, Git packfiles
   * - Max 4 bytes (28 bits), max value 0x0FFFFFFF
   */
  writeVarlengthVLQ(value: number | bigint): void {
    const val = Number(checkedInteger(value, 0n, 0x0FFFFFFFn, "VLQ"));

    // Collect bytes in reverse order (LSB first)
    const bytes: number[] = [];
    let remaining = val;

    // First byte (LSB) has continuation bit = 0
    bytes.push(remaining & 0x7F);
    remaining >>= 7;

    // Subsequent bytes have continuation bit = 1
    while (remaining > 0) {
      bytes.push((remaining & 0x7F) | 0x80);
      remaining >>= 7;
    }

    // Write bytes in reverse order (MSB first)
    for (let i = bytes.length - 1; i >= 0; i--) {
      this.writeUint8(bytes[i]);
    }
  }

  /**
   * Write array of bytes
   * Used for copying pre-encoded data (e.g., from temporary encoders)
   */
  writeBytes(bytes: Uint8Array): void {
    for (const byte of bytes) {
      this.writeUint8(byte);
    }
  }

  /** The bytes of text, for a string whose length goes in front of it. */
  encodeText(text: string, encoding: TextEncoding, endianness: Endianness): Uint8Array {
    return encodeText(text, encoding, endianness);
  }

  /** Write text without anything that tells where it ends. */
  writeText(text: string, encoding: TextEncoding, endianness: Endianness): void {
    this.writeBytes(encodeText(text, encoding, endianness));
  }

  /** Write text and the zero that ends it. */
  writeTerminatedText(text: string, encoding: TextEncoding, endianness: Endianness): void {
    checkNoZero(text);
    this.writeText(text, encoding, endianness);
    if (encoding === "utf16") this.writeUint8(0);
    this.writeUint8(0);
  }

  /** Write text that gets `byteLength` bytes, the rest of them zero. */
  writePaddedText(text: string, byteLength: number, encoding: TextEncoding, endianness: Endianness): void {
    checkNoZero(text);
    const bytes = encodeText(text, encoding, endianness);
    if (bytes.length > byteLength) {
      throw new BinSchemaError(ErrorCode.INVALID_VALUE, `${JSON.stringify(text)} takes ${bytes.length} bytes in ${encoding}, but there are ${byteLength}`);
    }
    this.writeBytes(bytes);
    for (let i = bytes.length; i < byteLength; i++) this.writeUint8(0);
  }

  /**
   * Get current byte offset (position in buffer)
   * Returns the number of complete bytes written (for compression dictionary tracking)
   */
  get byteOffset(): number {
    return this.bytes.length;
  }

  /** Where the next bit goes, counted in bits. */
  get bitPosition(): number {
    return this.bytes.length * 8 + this.bitOffset;
  }

  /** The bytes that the output takes, counting one that is only partly written. */
  get contentSize(): number {
    return Math.ceil((this.bitPosition - this.startBit) / 8);
  }

  /**
   * Bytes written so far, for use as a byte-length prefix. Throws when the last
   * byte is only partly written: no byte count describes that length.
   */
  wholeByteLength(): number {
    if (this.bitOffset !== this.startBit) {
      throw new BinSchemaError(
        ErrorCode.ALIGNMENT_REQUIRED,
        `Content of a byte-length-prefixed field must be a whole number of bytes, but it ends ${(this.bitOffset - this.startBit + 8) % 8} bits into a byte`
      );
    }
    return this.bytes.length;
  }

  /**
   * Write a length, count, size or position. Throws when `type` cannot hold it:
   * a wrapped length would decode, without any error, to different data.
   */
  writeLength(value: number | bigint, type: LengthType, endianness: Endianness): void {
    // Written so that NaN fails too.
    if (!(value >= 0 && value <= MAX_LENGTH[type])) {
      throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Length ${value} does not fit in ${type}`);
    }
    switch (type) {
      case "uint8": return this.writeUint8(Number(value));
      case "uint16": return this.writeUint16(Number(value), endianness);
      case "uint32": return this.writeUint32(Number(value), endianness);
      case "uint64": return this.writeUint64(BigInt(value), endianness);
    }
  }

  /**
   * Get current byte position (alias for byteOffset)
   * Used by alignment padding to calculate padding bytes needed
   */
  getBytePosition(): number {
    return this.bytes.length;
  }

  /** Forget everything written so far, for the encoders of whole messages: each one starts empty. */
  protected restart(): void {
    this.bytes = [];
    this.currentByte = 0;
    this.bitOffset = 0;
    this.paddingBits = 0;
    this.startBit = 0;
  }

  /**
   * Prepare `nested` to write a value that comes next in this stream. It goes on
   * from the bit this encoder is at, since that is where the value will be read
   * from. Offsets in `nested` count from the byte this encoder is in.
   */
  beginNested(nested: BitStreamEncoder): void {
    nested.bytes = [];
    nested.currentByte = this.currentByte;
    nested.bitOffset = this.bitOffset;
    nested.paddingBits = 0;
  }

  /**
   * Take over what `nested` wrote since `beginNested`, up to the bit it ended at.
   */
  endNested(nested: BitStreamEncoder): void {
    for (const byte of nested.bytes) {
      this.bytes.push(byte);
    }
    this.currentByte = nested.currentByte;
    this.bitOffset = nested.bitOffset;
  }

  /**
   * An encoder for content that goes behind its own length. It starts at the bit this
   * encoder is at, which is also where the content will start: the length in between
   * is a whole number of bytes. `appendContent` adds what it wrote.
   */
  newContent(): BitStreamEncoder {
    const content: BitStreamEncoder = new (this.constructor as any)();
    content.bitOffset = content.startBit = this.bitOffset;
    return content;
  }

  /**
   * Add what `content` wrote, behind the length that was written since `newContent`.
   */
  appendContent(content: BitStreamEncoder): void {
    // The byte that the length ends in is the one that the content starts in
    this.currentByte |= content.bytes[0] ?? content.currentByte;
    if (content.bytes.length > 0) {
      this.bytes.push(this.currentByte);
      for (let i = 1; i < content.bytes.length; i++) {
        this.bytes.push(content.bytes[i]);
      }
      this.currentByte = content.currentByte;
    }
    this.bitOffset = content.bitOffset;
  }

  /**
   * Get encoded bytes
   * Flushes any partial byte (pads with zeros)
   */
  finish(): Uint8Array {
    // Flush partial byte if any
    if (this.bitOffset > 0) {
      this.paddingBits = 8 - this.bitOffset;
      this.bytes.push(this.currentByte);
      this.currentByte = 0;
      this.bitOffset = 0;
    }

    return new Uint8Array(this.bytes);
  }

  /**
   * Debug logging: Log field start position
   */
  logFieldStart(fieldName: string, indent: string = ""): void {
    // Read `process` via globalThis so this stays browser/strict-tsc safe
    // (no `@types/node` required, no bare `process` reference).
    if ((globalThis as any).process?.env?.DEBUG_ENCODE) {
      console.log(`${indent}[${this.byteOffset}] ${fieldName}:`);
    }
  }

  /**
   * Debug logging: Log field end position with bytes written
   */
  logFieldEnd(fieldName: string, startPos: number, indent: string = ""): void {
    if ((globalThis as any).process?.env?.DEBUG_ENCODE) {
      const endPos = this.byteOffset;
      const size = endPos - startPos;
      const bytesWritten = this.bytes.slice(startPos, endPos);
      const bytesStr = bytesWritten.map(b => b.toString(16).padStart(2, '0')).join(' ');
      console.log(`${indent}  → ${fieldName}: ${size} bytes [${bytesStr}]`);
    }
  }

  /**
   * Get bits as array (for testing)
   * Returns only the exact bits that were written, not padded to byte boundary
   */
  finishBits(): number[] {
    const bytes = this.finish();
    const bitCount = bytes.length * 8 - this.paddingBits;
    const bits: number[] = [];

    // Extract only the bits that were actually written
    const bitOrder = this.bitOrder;
    for (let byteIndex = 0; byteIndex < bytes.length; byteIndex++) {
      const byte = bytes[byteIndex];
      const bitsInThisByte = Math.min(8, bitCount - byteIndex * 8);

      if (bitOrder === "msb_first") {
        // MSB first: bits are filled left to right
        for (let i = 7; i >= 8 - bitsInThisByte; i--) {
          bits.push((byte >> i) & 1);
        }
      } else {
        // LSB first: bits are filled right to left
        for (let i = 0; i < bitsInThisByte; i++) {
          bits.push((byte >> i) & 1);
        }
      }
    }

    return bits;
  }
}

/**
 * A run of input whose byte length was declared up front, being decoded item by
 * item. Made by `enterFrame`, passed back to `nextInFrame` and `leaveFrame`.
 */
export interface DecodeFrame {
  /** What was visible before the frame was entered. */
  readonly outerBytes: Uint8Array;
  /** Byte offset of the frame's end; the bit offset there equals `endBit`. */
  readonly endByte: number;
  readonly endBit: number;
  /** Cursor before the current item, -1 before the first one. */
  lastByte: number;
  lastBit: number;
}

let maxNestingDepth = 128;

/**
 * Set how deep values of types that contain themselves may be nested. Applies to
 * every decode from now on. The default is 128; a value nested deeper fails with
 * INVALID_VALUE. Each level takes some of the call stack, so a limit far above
 * the default needs a stack to match.
 */
export function setMaxNestingDepth(levels: number): void {
  if (!(levels >= 0)) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Invalid nesting limit: ${levels}`);
  }
  maxNestingDepth = levels;
}

/**
 * BitStreamDecoder - Read bits from a byte stream
 */
export class BitStreamDecoder {
  // The bytes reads may touch: the whole input, or, inside a frame, the input
  // up to the frame's end. Offsets are the same either way.
  protected _bytes: Uint8Array;
  private readonly _input: Uint8Array;
  private _dataView: DataView;
  // Public so generated sub-decoders can read/advance it across the class
  // hierarchy and across sibling decoder instances (e.g.
  // `this.byteOffset += childDecoder.byteOffset`). Mirrors the encoder, which
  // also exposes a public `byteOffset`.
  public byteOffset: number = 0;
  private bitOffset: number = 0; // Bits read from current byte (0-7)
  private bitOrder: BitOrder;
  /** Stack for push/popPosition: a byte offset and a bit offset for each saved position. */
  private savedPositions: number[] = [];
  /** Offsets of the back references being followed, to detect cycles. */
  protected visitedOffsets?: Set<number>;

  // Position stack depth limit (prevents DoS via deeply nested pointers)
  private static readonly MAX_POSITION_STACK_DEPTH = 128;

  /**
   * How many array items that take no input one decode accepts. Their count is
   * not limited by the input's size, so without a limit a few bytes could ask
   * for billions of them.
   */
  static readonly MAX_ZERO_WIDTH_ITEMS = 65536;
  private zeroWidthItems = 0;
  /** Bytes that `compressed` regions declared they expand to. */
  private decompressedBytes = 0;
  /** How many values of types that contain themselves are being decoded, one inside the other. */
  private nestingDepth = 0;

  constructor(bytes: Uint8Array | number[], bitOrder: BitOrder = "msb_first") {
    this._bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this._input = this._bytes;
    this._dataView = new DataView(this._bytes.buffer, this._bytes.byteOffset, this._bytes.byteLength);
    this.bitOrder = bitOrder;
  }

  /** The bytes reads may touch: inside a frame, the input up to the frame's end. */
  get bytes(): Uint8Array {
    return this._bytes;
  }

  /** The whole input, whatever frame is being decoded. Absolute positions address this. */
  get inputBytes(): Uint8Array {
    return this._input;
  }

  /** The error for a read that needs the input to be at least `needed` bytes long. */
  private incomplete(needed: number, message = "Unexpected end of stream"): BinSchemaError {
    return new BinSchemaError(ErrorCode.INCOMPLETE_DATA, message, { position: this.byteOffset, needed });
  }

  /**
   * Start decoding a run of `byteLength` bytes. Until `leaveFrame`, reads stop
   * at the end of the run as they would at the end of the input.
   */
  enterFrame(byteLength: number): DecodeFrame {
    if (!(byteLength >= 0)) {
      throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Invalid byte length: ${byteLength}`, { position: this.byteOffset });
    }
    const available = this._bytes.length - this.byteOffset - (this.bitOffset > 0 ? 1 : 0);
    if (byteLength > available) {
      throw this.incomplete(
        this._bytes.length + byteLength - available,
        `Unexpected end of stream: ${byteLength} bytes declared, ${available} left`
      );
    }
    const endByte = this.byteOffset + byteLength;
    const frame: DecodeFrame = {
      outerBytes: this._bytes,
      endByte,
      endBit: this.bitOffset,
      lastByte: -1,
      lastBit: 0,
    };
    this._bytes = this._bytes.subarray(0, this.bitOffset > 0 ? endByte + 1 : endByte);
    return frame;
  }

  /**
   * Whether another item follows in the frame. Throws if the previous item took
   * no input: nothing would ever fill the frame.
   */
  nextInFrame(frame: DecodeFrame): boolean {
    if (this.byteOffset > frame.endByte || (this.byteOffset === frame.endByte && this.bitOffset >= frame.endBit)) {
      return false;
    }
    if (this.byteOffset === frame.lastByte && this.bitOffset === frame.lastBit) {
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        "Item in a byte-length-prefixed array takes no input, so it can never fill the declared length",
        { position: this.byteOffset }
      );
    }
    frame.lastByte = this.byteOffset;
    frame.lastBit = this.bitOffset;
    return true;
  }

  /** End the frame. Throws unless its items filled it exactly. */
  leaveFrame(frame: DecodeFrame): void {
    if (this.byteOffset !== frame.endByte || this.bitOffset !== frame.endBit) {
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        `Items do not fill the declared byte length: ended at byte ${this.byteOffset} bit ${this.bitOffset}, frame ends at byte ${frame.endByte} bit ${frame.endBit}`,
        { position: this.byteOffset }
      );
    }
    this._bytes = frame.outerBytes;
  }

  /**
   * Decode part of the value from a run of `byteLength` bytes. All of them are
   * consumed, whether or not `decode` uses them; it cannot read past them.
   */
  decodeWithin<T>(byteLength: number, decode: () => T): T {
    const frame = this.enterFrame(byteLength);
    try {
      const value = decode();
      this.byteOffset = frame.endByte;
      this.bitOffset = frame.endBit;
      return value;
    } catch (error) {
      throw this.frameError(error);
    } finally {
      this._bytes = frame.outerBytes;
    }
  }

  /**
   * Decode a value at an absolute position of the input, which may lie outside
   * the current frame. Afterwards this decoder is where it was.
   */
  decodeAt<T>(position: number, decode: () => T): T {
    const view = this.viewInput();
    this.pushPosition();
    try {
      this.seek(position);
      return decode();
    } finally {
      this.popPosition();
      this.restoreView(view);
    }
  }

  /**
   * The error to report when decoding an item of a frame failed. The whole frame
   * was available when it was entered, so running out of bytes inside it means
   * the data is malformed; reported as INCOMPLETE_DATA, a streaming caller would
   * keep waiting for input that cannot help.
   */
  frameError(error: unknown): unknown {
    if (error instanceof BinSchemaError && error.code === ErrorCode.INCOMPLETE_DATA) {
      return new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        `Item runs past the declared byte length: ${error.message}`,
        { position: this.byteOffset }
      );
    }
    return error;
  }

  /**
   * Validate an item count read from the input before decoding any items.
   * `minItemBits` is the least input one item can take: more items than the rest
   * of the input can hold is an error. With 0 there is no such bound, and the
   * loop calls `nextItem` per item instead.
   */
  checkItemCount(count: number | bigint, minItemBits: number): number {
    const items = Number(count);
    if (!(items >= 0)) {
      throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Invalid item count: ${count}`, { position: this.byteOffset });
    }
    const available = this._bytes.length - this.byteOffset;
    if (items * minItemBits > available * 8) {
      throw this.incomplete(
        this.byteOffset + Math.ceil((items * minItemBits) / 8),
        `Unexpected end of stream: ${count} items declared, ${available} bytes left`
      );
    }
    return items;
  }

  /**
   * Called before each item of an array whose items may take no input, with the
   * result of the previous call (-1 before the first item). Throws once the
   * decode has seen more than `MAX_ZERO_WIDTH_ITEMS` items that took none.
   */
  nextItem(cursor: number): number {
    const position = this.byteOffset * 8 + this.bitOffset;
    if (position === cursor && ++this.zeroWidthItems > BitStreamDecoder.MAX_ZERO_WIDTH_ITEMS) {
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        "Too many array items that take no input",
        { position: this.byteOffset }
      );
    }
    return position;
  }

  /**
   * Count a region that expands to `size` bytes towards the `limit` for the
   * whole decode. Called before decompressing it.
   */
  chargeDecompressed(size: number, limit: number): void {
    if (size > limit - this.decompressedBytes) {
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        `Compressed regions expand to more than ${limit} bytes (see setMaxDecompressedSize)`,
        { position: this.byteOffset }
      );
    }
    this.decompressedBytes += size;
  }

  /**
   * Continue from what `other` has used of the limits that hold for a whole
   * decode. Part of a value may be decoded by a decoder of its own: it takes
   * over its parent's usage before it starts, and the parent takes over the
   * result, so that splitting up the input never gets it a fresh allowance.
   */
  adoptUsage(other: BitStreamDecoder): void {
    this.zeroWidthItems = other.zeroWidthItems;
    this.decompressedBytes = other.decompressedBytes;
    this.nestingDepth = other.nestingDepth;
  }

  /**
   * Decode part of the value with a decoder of its own, which must have been
   * made for this decoder's `inputBytes`. It reads from where this decoder is
   * and sees no more of the input; afterwards this decoder continues where it
   * stopped.
   */
  decodeWith<T>(decoder: BitStreamDecoder & { decode(): T }): T {
    decoder._bytes = this._bytes;
    decoder.byteOffset = this.byteOffset;
    decoder.bitOffset = this.bitOffset;
    decoder.adoptUsage(this);
    const value = decoder.decode();
    decoder._bytes = decoder._input;
    this.byteOffset = decoder.byteOffset;
    this.bitOffset = decoder.bitOffset;
    this.adoptUsage(decoder);
    return value;
  }

  /** Start decoding a value of a type that contains itself. Throws beyond the nesting limit. */
  enterNested(): void {
    if (this.nestingDepth >= maxNestingDepth) {
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        `Value is nested more than ${maxNestingDepth} levels deep (see setMaxNestingDepth)`,
        { position: this.byteOffset }
      );
    }
    this.nestingDepth++;
  }

  leaveNested(): void {
    this.nestingDepth--;
  }

  /** Make the whole input readable, for a read at an absolute position. Returns what `restoreView` needs. */
  viewInput(): Uint8Array {
    const view = this._bytes;
    this._bytes = this._input;
    return view;
  }

  restoreView(view: Uint8Array): void {
    this._bytes = view;
  }

  /**
   * Read bits from stream
   */
  readBits(size: number): bigint {
    if (size < 1 || size > 64) {
      throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Invalid bit size: ${size} (must be 1-64)`);
    }

    // Fast path: MSB-first reads of <=8 bits
    if (this.bitOrder === "msb_first" && size <= 8) {
      if (this.byteOffset >= this._bytes.length) {
        throw this.incomplete(this.byteOffset + 1);
      }
      const bitsAvailable = 8 - this.bitOffset;
      if (size <= bitsAvailable) {
        // All bits from current byte — single shift+mask
        const shift = bitsAvailable - size;
        const mask = (1 << size) - 1;
        const result = (this._bytes[this.byteOffset] >> shift) & mask;
        this.bitOffset += size;
        if (this.bitOffset === 8) {
          this.bitOffset = 0;
          this.byteOffset++;
        }
        return BigInt(result);
      }
      // Cross byte boundary — two bytes
      if (this.byteOffset + 1 >= this._bytes.length) {
        throw this.incomplete(this.byteOffset + 2);
      }
      const bitsFromFirst = bitsAvailable;
      const bitsFromSecond = size - bitsFromFirst;
      const maskFirst = (1 << bitsFromFirst) - 1;
      const highPart = (this._bytes[this.byteOffset] & maskFirst) << bitsFromSecond;
      const shift = 8 - bitsFromSecond;
      const maskSecond = (1 << bitsFromSecond) - 1;
      const lowPart = (this._bytes[this.byteOffset + 1] >> shift) & maskSecond;
      this.byteOffset++;
      this.bitOffset = bitsFromSecond;
      if (this.bitOffset === 8) {
        this.bitOffset = 0;
        this.byteOffset++;
      }
      return BigInt(highPart | lowPart);
    }

    // Optimization: Use Number operations for sizes <= 31 (much faster than BigInt)
    // Note: size=32 needs special handling because (1 << 32) overflows in JS
    if (size <= 31) {
      let result = 0;

      if (this.bitOrder === "lsb_first") {
        for (let i = 0; i < size; i++) {
          const bit = this.readBit();
          result = result | (bit << i);
        }
      } else {
        for (let i = size - 1; i >= 0; i--) {
          const bit = this.readBit();
          result = result | (bit << i);
        }
      }

      return BigInt(result >>> 0);
    }

    // Fast path for size=32 (common case)
    if (size === 32) {
      let result = 0;

      if (this.bitOrder === "lsb_first") {
        for (let i = 0; i < 32; i++) {
          const bit = this.readBit();
          result = (result | (bit << i)) >>> 0; // >>> 0 keeps it unsigned
        }
      } else {
        for (let i = 31; i >= 0; i--) {
          const bit = this.readBit();
          result = (result | (bit << i)) >>> 0;
        }
      }

      return BigInt(result >>> 0);
    }

    // BigInt path for sizes > 32
    let result = 0n;

    if (this.bitOrder === "lsb_first") {
      for (let i = 0; i < size; i++) {
        const bit = this.readBit();
        result = result | (BigInt(bit) << BigInt(i));
      }
    } else {
      for (let i = size - 1; i >= 0; i--) {
        const bit = this.readBit();
        result = result | (BigInt(bit) << BigInt(i));
      }
    }

    return result;
  }

  /**
   * Read a single bit
   * Public for testing bit-alignment behavior
   */
  readBit(): number {
    if (this.byteOffset >= this.bytes.length) {
      throw this.incomplete(this.byteOffset + 1);
    }

    const currentByte = this.bytes[this.byteOffset];
    let bit: number;

    if (this.bitOrder === "msb_first") {
      // MSB first: read from left to right
      bit = (currentByte >> (7 - this.bitOffset)) & 1;
    } else {
      // LSB first: read from right to left
      bit = (currentByte >> this.bitOffset) & 1;
    }

    this.bitOffset++;

    if (this.bitOffset === 8) {
      this.byteOffset++;
      this.bitOffset = 0;
    }

    return bit;
  }

  /**
   * Read uint8
   */
  readUint8(): number {
    if (this.bitOffset === 0) {
      // Byte-aligned: read directly
      if (this.byteOffset >= this.bytes.length) {
        throw this.incomplete(this.byteOffset + 1);
      }
      return this.bytes[this.byteOffset++];
    } else {
      // Not byte-aligned: read LSB-first (standard for byte values)
      let result = 0;
      for (let i = 0; i < 8; i++) {
        const bit = this.readBit();
        result = result | (bit << i);
      }
      return result;
    }
  }

  /**
   * The id of a `field_id_delta` field: `delta` past the last one. Fails if an
   * unsigned number of `bits` bits cannot hold it.
   */
  addFieldIdDelta(last: number | bigint, delta: number | bigint, bits: number): number | bigint {
    if (typeof last === "number" && typeof delta === "number") {
      const id = last + delta;
      if (id <= Number.MAX_SAFE_INTEGER && id < 2 ** bits) return id;
    }
    const id = BigInt(last) + BigInt(delta);
    if (id >> BigInt(bits) !== 0n) {
      throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Field id ${id} does not fit in ${bits} bits`, { position: this.byteOffset });
    }
    return id <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : id;
  }

  /**
   * Read N bytes as a Uint8Array subarray (zero-copy when byte-aligned).
   * The returned slice references the decoder's input buffer.
   */
  readBytesSlice(n: number): Uint8Array {
    if (this.bitOffset !== 0) {
      throw new BinSchemaError(ErrorCode.ALIGNMENT_REQUIRED, "readBytesSlice requires byte alignment", { position: this.byteOffset });
    }
    if (n < 0 || !Number.isInteger(n)) {
      throw new BinSchemaError(ErrorCode.INVALID_VALUE, `Invalid slice length: ${n}`, { position: this.byteOffset });
    }
    if (n > this._bytes.length - this.byteOffset) {
      throw this.incomplete(this.byteOffset + n);
    }
    const slice = this._bytes.subarray(this.byteOffset, this.byteOffset + n);
    this.byteOffset += n;
    return slice;
  }

  /**
   * Read uint16
   */
  readUint16(endianness: Endianness): number {
    if (this.bitOffset === 0) {
      if (this.byteOffset + 2 > this._bytes.length) {
        throw this.incomplete(this.byteOffset + 2);
      }
      const v = this._dataView.getUint16(this.byteOffset, endianness === "little_endian");
      this.byteOffset += 2;
      return v;
    }
    // Not byte-aligned: fallback
    if (endianness === "big_endian") {
      const high = this.readUint8();
      const low = this.readUint8();
      return (high << 8) | low;
    } else {
      const low = this.readUint8();
      const high = this.readUint8();
      return (high << 8) | low;
    }
  }

  /**
   * Read uint32
   */
  readUint32(endianness: Endianness): number {
    if (this.bitOffset === 0) {
      if (this.byteOffset + 4 > this._bytes.length) {
        throw this.incomplete(this.byteOffset + 4);
      }
      const v = this._dataView.getUint32(this.byteOffset, endianness === "little_endian");
      this.byteOffset += 4;
      return v;
    }
    // Not byte-aligned: fallback
    if (endianness === "big_endian") {
      const b0 = this.readUint8();
      const b1 = this.readUint8();
      const b2 = this.readUint8();
      const b3 = this.readUint8();
      return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
    } else {
      const b0 = this.readUint8();
      const b1 = this.readUint8();
      const b2 = this.readUint8();
      const b3 = this.readUint8();
      return ((b3 << 24) | (b2 << 16) | (b1 << 8) | b0) >>> 0;
    }
  }

  /**
   * Read uint64
   */
  readUint64(endianness: Endianness): bigint {
    if (endianness === "big_endian") {
      let result = 0n;
      for (let i = 0; i < 8; i++) {
        result = (result << 8n) | BigInt(this.readUint8());
      }
      return result;
    } else {
      let result = 0n;
      for (let i = 0; i < 8; i++) {
        result = result | (BigInt(this.readUint8()) << BigInt(i * 8));
      }
      return result;
    }
  }

  /**
   * Read int8 (two's complement)
   */
  readInt8(): number {
    const unsigned = this.readUint8();
    return unsigned > 127 ? unsigned - 256 : unsigned;
  }

  /**
   * Read int16 (two's complement)
   */
  readInt16(endianness: Endianness): number {
    const unsigned = this.readUint16(endianness);
    return unsigned > 32767 ? unsigned - 65536 : unsigned;
  }

  /**
   * Read int32 (two's complement)
   */
  readInt32(endianness: Endianness): number {
    const unsigned = this.readUint32(endianness);
    return unsigned > 2147483647 ? unsigned - 4294967296 : unsigned;
  }

  /**
   * Read int64 (two's complement)
   */
  readInt64(endianness: Endianness): bigint {
    const unsigned = this.readUint64(endianness);
    const max = 1n << 63n;
    return unsigned >= max ? unsigned - (1n << 64n) : unsigned;
  }

  /**
   * Read float32 (IEEE 754)
   */
  readFloat32(endianness: Endianness): number {
    if (this.bitOffset === 0) {
      if (this.byteOffset + 4 > this._bytes.length) {
        throw this.incomplete(this.byteOffset + 4);
      }
      const v = this._dataView.getFloat32(this.byteOffset, endianness === "little_endian");
      this.byteOffset += 4;
      return v;
    }
    // Not byte-aligned: fallback
    for (let i = 0; i < 4; i++) {
      floatScratch.setUint8(i, this.readUint8());
    }
    return floatScratch.getFloat32(0, endianness === "little_endian");
  }

  /**
   * Read float64 (IEEE 754)
   */
  readFloat64(endianness: Endianness): number {
    if (this.bitOffset === 0) {
      if (this.byteOffset + 8 > this._bytes.length) {
        throw this.incomplete(this.byteOffset + 8);
      }
      const v = this._dataView.getFloat64(this.byteOffset, endianness === "little_endian");
      this.byteOffset += 8;
      return v;
    }
    // Not byte-aligned: fallback
    for (let i = 0; i < 8; i++) {
      floatScratch.setUint8(i, this.readUint8());
    }
    return floatScratch.getFloat64(0, endianness === "little_endian");
  }

  /** The text in `bytes`. The endianness matters for UTF-16 only. */
  protected decodeText(bytes: Uint8Array, encoding: TextEncoding, endianness: Endianness): string {
    if (encoding === "utf8") {
      try {
        return utf8Decoder.decode(bytes);
      } catch (cause) {
        throw new BinSchemaError(ErrorCode.INVALID_UTF8, "Invalid UTF-8 in decoded string", { cause: cause as Error });
      }
    }
    if (encoding !== "utf16") {
      if (encoding === "ascii") {
        const wrong = bytes.findIndex((byte) => byte > MAX_CHARACTER.ascii);
        if (wrong >= 0) {
          throw new BinSchemaError(ErrorCode.INVALID_ENCODING, `Byte ${bytes[wrong]} at ${wrong} in a string is not ASCII`);
        }
      }
      return stringFromCodeUnits(bytes);
    }
    if (bytes.length % 2 !== 0) {
      throw new BinSchemaError(ErrorCode.INVALID_ENCODING, `${bytes.length} bytes are not a whole number of UTF-16 code units`);
    }
    const units = new Uint16Array(bytes.length >> 1);
    const high = endianness === "big_endian" ? 0 : 1;
    for (let i = 0; i < units.length; i++) {
      units[i] = (bytes[2 * i + high] << 8) | bytes[2 * i + 1 - high];
    }
    const text = stringFromCodeUnits(units);
    if (hasUnpairedSurrogate(text)) {
      throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "Unpaired surrogate in a UTF-16 string");
    }
    return text;
  }

  /** Read up to the first code unit that is zero, and skip that. */
  protected readTerminatedText(encoding: TextEncoding, endianness: Endianness): string {
    const bytes: number[] = [];
    while (true) {
      const first = this.readUint8();
      if (encoding !== "utf16") {
        if (first === 0) break;
        bytes.push(first);
        continue;
      }
      const second = this.readUint8();
      if (first === 0 && second === 0) break;
      bytes.push(first, second);
    }
    return this.decodeText(new Uint8Array(bytes), encoding, endianness);
  }

  /** Read text that takes `byteLength` bytes and ends at the first code unit that is zero, if any. */
  protected readPaddedText(byteLength: number, encoding: TextEncoding, endianness: Endianness): string {
    const bytes = this.readBytesSlice(byteLength);
    let end = 0;
    if (encoding === "utf16") {
      while (end + 1 < bytes.length && (bytes[end] !== 0 || bytes[end + 1] !== 0)) end += 2;
    } else {
      while (end < bytes.length && bytes[end] !== 0) end++;
    }
    return this.decodeText(bytes.subarray(0, end), encoding, endianness);
  }

  /** The logical value of a 64-bit running sum: a number where that is exact. */
  protected numberIfSafe(value: bigint): number | bigint {
    return numberIfSafe(value);
  }

  /**
   * Read variable-length integer (DER encoding)
   * - Short form: 0x00-0x7F (values 0-127)
   * - Long form: 0x80+N followed by N bytes big-endian (values 128+)
   */
  readVarlengthDER(): number | bigint {
    const firstByte = this.readUint8();

    if (firstByte < 0x80) {
      // Short form: single byte value
      return firstByte;
    }

    // Long form: 0x80 + number of length bytes
    const numBytes = firstByte & 0x7F;

    if (numBytes === 0) {
      throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "DER indefinite length (0x80) not supported", { position: this.byteOffset });
    }

    if (numBytes > 8) {
      throw new BinSchemaError(ErrorCode.INVALID_ENCODING, `DER length too large: ${numBytes} bytes (max 8 supported)`, { position: this.byteOffset });
    }

    // Read length bytes in big-endian order using BigInt so 4-byte high-bit
    // and 5..8-byte values don't overflow 32-bit signed shifts.
    let value = 0n;
    for (let i = 0; i < numBytes; i++) {
      value = (value << 8n) | BigInt(this.readUint8());
    }

    if (value < 128n || value >> BigInt(8 * (numBytes - 1)) === 0n) {
      throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "DER length encoding is not minimal", { position: this.byteOffset });
    }

    return numberIfSafe(value);
  }

  /**
   * Read variable-length integer (LEB128 encoding)
   * - MSB continuation bit, little-endian, 7 bits per byte
   * - Used in Protocol Buffers, WebAssembly, DWARF
   */
  readVarlengthLEB128(): number | bigint {
    return this.readLEB128(false);
  }

  /**
   * Read a canonical LEB128 integer: the bytes of minimal LEB128, and nothing
   * else. Rejects over-long forms (a multi-byte encoding whose last byte is
   * 0x00) and values above 64 bits, so each value has exactly one encoding.
   */
  readVarlengthLEB128Canonical(): number | bigint {
    return this.readLEB128(true);
  }

  /**
   * Unsigned LEB128 limited to 64 bits. Bytes past the tenth may only pad
   * (plain LEB128) and are an error in canonical form. Values above
   * Number.MAX_SAFE_INTEGER come back as a bigint rather than losing precision.
   */
  private readLEB128(canonical: boolean): number | bigint {
    let result = 0n;
    let index = 0;

    while (true) {
      const byte = this.readUint8();
      const payload = byte & 0x7F;
      // The tenth byte carries bit 63 only; later bytes carry nothing.
      const allowed = index < 9 ? 0x7F : index === 9 ? 0x01 : 0x00;
      if ((payload & ~allowed) !== 0 || (canonical && index === 9 && (byte & 0x80) !== 0)) {
        throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "LEB128 value too large (exceeds 64 bits)", { position: this.byteOffset });
      }
      if (index < 10) {
        result |= BigInt(payload) << BigInt(7 * index);
      }

      if ((byte & 0x80) === 0) {
        if (canonical && byte === 0 && index > 0) {
          throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "LEB128 encoding is not minimal (over-long form)", { position: this.byteOffset });
        }
        break;
      }
      index++;
    }

    return numberIfSafe(result);
  }

  /**
   * Read zigzag-encoded signed varint (unsigned LEB128 then zigzag-decode).
   */
  readVarlengthZigZag(): number | bigint {
    // Reuse the 64-bit LEB128 reader so bit-64 overflow is caught uniformly.
    const u = BigInt(this.readLEB128(false));
    // zigzag decode: (u >> 1) ^ -(u & 1)
    return numberIfSafe((u >> 1n) ^ -(u & 1n));
  }

  /**
   * Read signed LEB128 (SLEB128) limited to 64-bit signed range with sign extension.
   */
  readVarlengthSLEB128(): number | bigint {
    let result = 0n;
    let index = 0;
    while (true) {
      const byte = this.readUint8();
      const payload = byte & 0x7F;
      if (index === 9) {
        // Tenth byte carries only bit 63 (sign bit) + 6 sign-extension bits.
        if ((byte & 0x80) !== 0 || (payload !== 0x00 && payload !== 0x7F)) {
          throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "SLEB128 value too large (exceeds 64 bits)", { position: this.byteOffset });
        }
        if (payload === 0x7F) {
          result |= (~0n) << 63n;
        }
        break;
      }
      result |= BigInt(payload) << BigInt(7 * index);
      if ((byte & 0x80) === 0) {
        if ((byte & 0x40) !== 0) {
          result |= (~0n) << BigInt(7 * (index + 1));
        }
        break;
      }
      index++;
    }
    return numberIfSafe(result);
  }

  /**
   * Read variable-length integer (EBML encoding)
   * - Leading zeros indicate width, self-synchronizing
   * - Used in Matroska/WebM
   */
  readVarlengthEBML(): number | bigint {
    const firstByte = this.readUint8();

    // Find width by counting leading zeros
    let width = 1;
    let mask = 0x80;

    while (width <= 8 && (firstByte & mask) === 0) {
      width++;
      mask >>= 1;
    }

    if (width > 8) {
      throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "EBML VINT: no marker bit found in first byte", { position: this.byteOffset });
    }

    // Start with first byte, removing marker bit (BigInt avoids 32-bit shift truncation)
    let value = BigInt(firstByte & (mask - 1));

    // Read remaining bytes
    for (let i = 1; i < width; i++) {
      value = (value << 8n) | BigInt(this.readUint8());
    }

    return numberIfSafe(value);
  }

  /**
   * Read variable-length integer (VLQ encoding - MIDI style)
   * - MSB-first (big-endian), 7 bits per byte, MSB is continuation bit
   * - Used in MIDI files, Git packfiles
   * - Max 4 bytes (28 bits), max value 0x0FFFFFFF
   */
  readVarlengthVLQ(): number {
    let result = 0;
    let bytesRead = 0;

    while (true) {
      if (bytesRead >= 4) {
        throw new BinSchemaError(ErrorCode.INVALID_ENCODING, "VLQ value too large (exceeds 4 bytes)", { position: this.byteOffset });
      }

      const byte = this.readUint8();
      bytesRead++;

      // Add 7 bits of data (MSB-first, so shift existing bits left)
      result = (result << 7) | (byte & 0x7F);

      // Check continuation bit
      if ((byte & 0x80) === 0) {
        // No continuation bit, we're done
        break;
      }
    }

    return result;
  }

  /**
   * Get current byte offset (position in buffer)
   * Returns byte offset regardless of bit offset (DNS pointers are byte-aligned)
   */
  get position(): number {
    return this.byteOffset;
  }

  /**
   * Get current bit offset within the head byte (0-7).
   *
   * Exposed so callers (notably the streaming decoder) can track sub-byte
   * progress for items whose wire size is not a whole number of bytes.
   */
  get currentBitOffset(): number {
    return this.bitOffset;
  }

  /**
   * Seek to absolute byte offset
   * Resets bit offset to 0 (byte-aligned)
   */
  seek(offset: number): void {
    if (!Number.isInteger(offset) || offset < 0 || offset > this.bytes.length) {
      throw new BinSchemaError(
        ErrorCode.OUT_OF_BOUNDS,
        `Seek offset ${offset} out of bounds (valid range: 0-${this.bytes.length})`,
        { position: offset }
      );
    }
    this.byteOffset = offset;
    this.bitOffset = 0;
  }

  /**
   * Seek to absolute (byte, bit) position. Unlike `seek()`, this preserves a
   * sub-byte position — used by the streaming decoder to resume mid-byte
   * after a chunk refill.
   *
   * `bitOffset` must be 0-7. A `bitOffset` of 8 should be expressed as
   * `byteOffset+1, 0`.
   */
  seekBits(byteOffset: number, bitOffset: number): void {
    if (!Number.isInteger(bitOffset) || bitOffset < 0 || bitOffset > 7) {
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        `seekBits bitOffset ${bitOffset} out of range (must be 0-7)`
      );
    }
    // A bitOffset > 0 implies we must be able to read further bits from
    // byte[byteOffset], so byteOffset must point at a valid byte.
    const upper = bitOffset === 0 ? this.bytes.length : this.bytes.length - 1;
    if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset > upper) {
      throw new BinSchemaError(
        ErrorCode.OUT_OF_BOUNDS,
        `seekBits byteOffset ${byteOffset} out of bounds for bit offset ${bitOffset} (buffer size: ${this.bytes.length})`,
        { position: byteOffset }
      );
    }
    this.byteOffset = byteOffset;
    this.bitOffset = bitOffset;
  }

  /**
   * Save current position to stack (for pointer following)
   */
  pushPosition(): void {
    if (this.savedPositions.length >= 2 * BitStreamDecoder.MAX_POSITION_STACK_DEPTH) {
      throw new BinSchemaError(
        ErrorCode.STACK_OVERFLOW,
        `Position stack overflow: maximum depth of ${BitStreamDecoder.MAX_POSITION_STACK_DEPTH} exceeded`
      );
    }
    this.savedPositions.push(this.byteOffset, this.bitOffset);
  }

  /**
   * Go back to the last saved position, up to the bit
   */
  popPosition(): void {
    if (this.savedPositions.length === 0) {
      throw new BinSchemaError(ErrorCode.STACK_OVERFLOW, "Position stack underflow: attempted to pop from empty stack");
    }
    this.bitOffset = this.savedPositions.pop()!;
    this.byteOffset = this.savedPositions.pop()!;
  }

  /**
   * Peek uint8 without advancing position
   * Throws error if not byte-aligned
   */
  peekUint8(): number {
    if (this.bitOffset !== 0) {
      throw new BinSchemaError(
        ErrorCode.ALIGNMENT_REQUIRED,
        `Peek not byte-aligned: bit offset is ${this.bitOffset} (must be 0)`,
        { position: this.byteOffset }
      );
    }

    if (this.byteOffset >= this.bytes.length) {
      throw this.incomplete(
        this.byteOffset + 1,
        `Peek out of bounds: attempted to peek 1 byte at offset ${this.byteOffset} (buffer size: ${this.bytes.length})`
      );
    }

    return this.bytes[this.byteOffset];
  }

  /**
   * Peek uint16 without advancing position
   * Throws error if not byte-aligned or insufficient bytes
   */
  peekUint16(endianness: Endianness): number {
    if (this.bitOffset !== 0) {
      throw new BinSchemaError(
        ErrorCode.ALIGNMENT_REQUIRED,
        `Peek not byte-aligned: bit offset is ${this.bitOffset} (must be 0)`,
        { position: this.byteOffset }
      );
    }

    if (this.byteOffset + 2 > this.bytes.length) {
      throw this.incomplete(
        this.byteOffset + 2,
        `Peek out of bounds: attempted to peek 2 bytes at offset ${this.byteOffset} (buffer size: ${this.bytes.length})`
      );
    }

    if (endianness === "big_endian") {
      return (this.bytes[this.byteOffset] << 8) | this.bytes[this.byteOffset + 1];
    } else {
      return this.bytes[this.byteOffset] | (this.bytes[this.byteOffset + 1] << 8);
    }
  }

  /**
   * Peek uint32 without advancing position
   * Throws error if not byte-aligned or insufficient bytes
   */
  peekUint32(endianness: Endianness): number {
    if (this.bitOffset !== 0) {
      throw new BinSchemaError(
        ErrorCode.ALIGNMENT_REQUIRED,
        `Peek not byte-aligned: bit offset is ${this.bitOffset} (must be 0)`,
        { position: this.byteOffset }
      );
    }

    if (this.byteOffset + 4 > this.bytes.length) {
      throw this.incomplete(
        this.byteOffset + 4,
        `Peek out of bounds: attempted to peek 4 bytes at offset ${this.byteOffset} (buffer size: ${this.bytes.length})`
      );
    }

    if (endianness === "big_endian") {
      return (
        ((this.bytes[this.byteOffset] << 24) |
          (this.bytes[this.byteOffset + 1] << 16) |
          (this.bytes[this.byteOffset + 2] << 8) |
          this.bytes[this.byteOffset + 3]) >>>
        0
      );
    } else {
      return (
        ((this.bytes[this.byteOffset + 3] << 24) |
          (this.bytes[this.byteOffset + 2] << 16) |
          (this.bytes[this.byteOffset + 1] << 8) |
          this.bytes[this.byteOffset]) >>>
        0
      );
    }
  }

  /**
   * Check if there are more bytes to read
   */
  hasMore(): boolean {
    return this.byteOffset < this.bytes.length || this.bitOffset > 0;
  }
}
