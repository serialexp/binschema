/**
 * Streaming decoder primitives for chunked input sources (network sockets,
 * fetch ReadableStream, etc.).
 *
 * The synchronous `BitStreamDecoder` requires the entire input upfront. The
 * primitives in this file wrap a `ReadableStreamDefaultReader<Uint8Array>` so
 * decoding can proceed as bytes arrive, yielding items one at a time without
 * buffering the whole array.
 *
 * Core mechanism: retry-on-INCOMPLETE_DATA. Each per-item decode is attempted
 * over the current accumulated buffer; if the decoder throws `BinSchemaError`
 * with `code === INCOMPLETE_DATA`, the streaming layer pulls chunks until it
 * has the bytes the failed read asked for (`needed`) and retries from the saved
 * position. Any other error is fatal and propagates to the caller.
 *
 * Two flavours are provided:
 *
 * - `decodeArrayStream` — for arrays with per-item length prefixes
 *   (`length_prefixed_items` schema kind). The streaming layer reads the
 *   prefix, calls `readExactly(reader, N)` to obtain a complete item slice,
 *   then runs the user's `decodeItem` over the slice. No speculation needed.
 *
 * - `decodeArrayGreedy` — for arrays without per-item prefixes
 *   (`length_prefixed` and similar). The streaming layer speculatively
 *   attempts `decodeItem` against the current buffer; on INCOMPLETE_DATA it
 *   refills and retries.
 *
 * Both flavours return `AsyncGenerator<T>`. Backpressure is natural: the
 * generator only pulls from the underlying reader when the consumer asks for
 * another item. The reader belongs to the generator while it runs: bytes that
 * arrived behind the array are not handed back.
 */

import { BitStreamDecoder, type Endianness } from "./bit-stream.js";
import { BinSchemaError, ErrorCode } from "./errors.js";

/** Length-prefix integer widths supported by the streaming primitives. */
export type LengthType = "uint8" | "uint16" | "uint32";

function lengthTypeBytes(t: LengthType): number {
  switch (t) {
    case "uint8":
      return 1;
    case "uint16":
      return 2;
    case "uint32":
      return 4;
  }
}

/**
 * Received but not yet consumed bytes of a `ReadableStreamDefaultReader<Uint8Array>`.
 *
 * The live bytes are `storage[start, end)`. A chunk that arrives while nothing is
 * buffered is used as the storage itself. Otherwise it is copied behind the live
 * bytes, and storage that has no room for it is replaced by storage twice the
 * size needed, so the copying adds up to a small multiple of the bytes received.
 * Bytes never move within storage: decoded items may hold views of it.
 *
 * `headBitOffset` (0-7) is the position of the next unread bit in `bytes[0]`.
 * Items need not be a whole number of bytes (an array of 3-bit fields packs them
 * densely), so a byte stays buffered until all its bits have been consumed.
 */
class StreamingBuffer {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private storage: Uint8Array = new Uint8Array(0);
  private start = 0;
  private end = 0;
  private _headBitOffset = 0;
  private eof = false;
  /** A read that was started but whose chunk is not in the buffer yet. */
  private pendingRead: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> | null = null;

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader;
  }

  /** Number of bytes buffered. */
  get length(): number {
    return this.end - this.start;
  }

  /** Bytes currently buffered (zero-copy view; do not mutate). */
  get bytes(): Uint8Array {
    return this.storage.subarray(this.start, this.end);
  }

  /**
   * Bit offset within `bytes[0]` of the next unread bit. Always 0 after
   * byte-aligned operations; non-zero when the previous item ended mid-byte.
   */
  get headBitOffset(): number {
    return this._headBitOffset;
  }

  /**
   * Wait for the next chunk and buffer it. Returns false at the end of the
   * stream; a chunk may be empty, so true does not mean that bytes were added.
   *
   * Errors from `reader.read()` propagate unchanged — these are typically
   * network errors that the caller wants to surface as-is.
   */
  private async pullChunk(): Promise<boolean> {
    if (this.eof) return false;
    const read = this.pendingRead ?? this.reader.read();
    this.pendingRead = null;
    const { value, done } = await read;
    if (done) {
      this.eof = true;
      return false;
    }
    if (value && value.length > 0) this.append(value);
    return true;
  }

  private append(chunk: Uint8Array): void {
    const live = this.length;
    if (live === 0) {
      // The chunk leaves no room behind it, so nothing is ever written into it.
      this.storage = chunk;
      this.start = 0;
      this.end = chunk.length;
      return;
    }
    if (this.end + chunk.length > this.storage.length) {
      const grown = new Uint8Array(2 * (live + chunk.length));
      grown.set(this.bytes, 0);
      this.storage = grown;
      this.start = 0;
      this.end = live;
    }
    this.storage.set(chunk, this.end);
    this.end += chunk.length;
  }

  /**
   * Buffer at least `n` whole bytes (counted from `bytes[0]`, whatever the head
   * bit offset). Returns false if the stream ends first.
   */
  async fill(n: number): Promise<boolean> {
    while (this.length < n) {
      if (!(await this.pullChunk())) return false;
    }
    return true;
  }

  /** As `fill`, but throws `BinSchemaError(INCOMPLETE_DATA)` if the stream ends first. */
  async ensure(n: number): Promise<void> {
    if (!(await this.fill(n))) {
      throw new BinSchemaError(
        ErrorCode.INCOMPLETE_DATA,
        `Stream ended with ${this.length} buffered bytes, needed ${n}`
      );
    }
  }

  /**
   * Buffer chunks that have already arrived, up to `limit` bytes, without
   * waiting for the source to produce more. The read that finds nothing stays
   * pending and is what the next pull waits for; so does one that failed, which
   * leaves its error to that pull.
   */
  async takeArrived(limit: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const nothingArrived = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), 0);
    });
    try {
      while (this.length < limit && !this.eof) {
        this.pendingRead ??= this.reader.read();
        const arrived = this.pendingRead.then(() => true, () => false);
        if (!(await Promise.race([arrived, nothingArrived]))) return;
        await this.pullChunk();
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Drop the bytes before `(byteOffset, bitOffset)`, a decoder's position after
   * reading from `decoderAtHead()`. A byte with unread bits stays buffered.
   */
  advance(byteOffset: number, bitOffset: number): void {
    if (bitOffset < 0 || bitOffset > 7) {
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        `StreamingBuffer.advance bitOffset ${bitOffset} out of range`
      );
    }
    if (byteOffset < 0 || byteOffset + (bitOffset > 0 ? 1 : 0) > this.length) {
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        `StreamingBuffer.advance byteOffset ${byteOffset} out of range (buffered=${this.length})`
      );
    }
    this.start += byteOffset;
    this._headBitOffset = bitOffset;
  }

  /** A decoder over the buffered bytes, positioned at the next unread bit. */
  decoderAtHead(): BitStreamDecoder {
    const d = new BitStreamDecoder(this.bytes);
    if (this._headBitOffset > 0) d.seekBits(0, this._headBitOffset);
    return d;
  }
}

/**
 * Pull bytes from a reader until exactly `n` have been received, then return
 * them as a contiguous Uint8Array. The bytes are consumed (not peeked).
 *
 * Throws `BinSchemaError(INCOMPLETE_DATA)` if EOF arrives before `n` bytes
 * have been collected. Other errors from `reader.read()` propagate unchanged.
 *
 * Bytes behind the first `n` that arrived in the same chunk are discarded. To
 * decode a sequence of items, use the generators below.
 */
export async function readExactly(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  n: number
): Promise<Uint8Array> {
  if (n < 0) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `readExactly(n=${n}) requires non-negative n`);
  }
  // `n` may be a length someone else claims, so memory is only taken for bytes
  // that arrive.
  const buf = new StreamingBuffer(reader);
  if (!(await buf.fill(n))) {
    throw new BinSchemaError(
      ErrorCode.INCOMPLETE_DATA,
      `Stream ended after ${buf.length} bytes, expected ${n}`
    );
  }
  return buf.bytes.slice(0, n);
}

/**
 * Read a length-prefix integer from a StreamingBuffer.
 *
 * Internal helper; pulls additional chunks until enough bytes are buffered,
 * then decodes a uint8/uint16/uint32 of the given endianness, advances the
 * buffer past the prefix bytes (or bits, if the buffer was at a non-zero
 * headBitOffset due to a prior bit-level item).
 */
async function readLengthFromBuffer(
  buf: StreamingBuffer,
  type: LengthType,
  endianness: Endianness
): Promise<number> {
  const n = lengthTypeBytes(type);
  // Need n full bytes of payload past the head bit offset. If the head is
  // mid-byte, the head byte contributes only (8 - headBitOffset) bits, so
  // we still need n bytes of buffer (the head byte itself plus n-1 more)
  // when headBitOffset === 0, and one extra byte when headBitOffset > 0.
  const extra = buf.headBitOffset > 0 ? 1 : 0;
  await buf.ensure(n + extra);
  const d = buf.decoderAtHead();
  let value: number;
  switch (type) {
    case "uint8":
      value = d.readUint8();
      break;
    case "uint16":
      value = d.readUint16(endianness);
      break;
    case "uint32":
      value = d.readUint32(endianness);
      break;
  }
  buf.advance(d.position, d.currentBitOffset);
  return value;
}

/**
 * Options shared by both streaming generators.
 *
 * The array length is supplied either as a literal (caller already knows it,
 * e.g. fixed-size arrays) or as a wire-format prefix that the generator will
 * read for you (the common case for `length_prefixed` / `length_prefixed_items`).
 *
 * Exactly one of `arrayLength` and `arrayLengthType` must be set.
 */
export interface ArrayStreamOptionsBase<T> {
  /** Literal item count (when known statically). Mutually exclusive with arrayLengthType. */
  arrayLength?: number;
  /** Type of the wire-format length prefix at the start of the array. */
  arrayLengthType?: LengthType;
  /** Endianness for length prefixes (and item length prefixes, where applicable). */
  endianness: Endianness;
  /**
   * Per-item decoder. Called with a freshly constructed BitStreamDecoder over
   * the current buffer (or item slice). Must consume exactly the bytes of one
   * item; the streaming layer uses `decoder.position` to figure out how many
   * bytes were consumed.
   *
   * For incomplete data the function should let the underlying BitStreamDecoder
   * throw BinSchemaError(INCOMPLETE_DATA) — do not catch it.
   */
  decodeItem: (decoder: BitStreamDecoder) => T;
}

/**
 * Options for `decodeArrayStream` — used with arrays that have per-item
 * length prefixes (`length_prefixed_items` schema kind).
 *
 * Each item is preceded by a uint8/uint16/uint32 prefix giving its byte
 * length. The streaming layer reads the prefix, slices off that many bytes,
 * and hands them to `decodeItem`. No speculative decoding needed; this is
 * the fast path.
 */
export interface LengthPrefixedItemsStreamOptions<T> extends ArrayStreamOptionsBase<T> {
  /** Type of the per-item length prefix that precedes each item's payload. */
  itemLengthType: LengthType;
}

/**
 * Options for `decodeArrayGreedy` — used with arrays that have no per-item
 * length prefix.
 *
 * The streaming layer speculatively runs `decodeItem` against the current
 * buffer. On INCOMPLETE_DATA it refills and retries; any other error is fatal.
 * `decodeItem` can therefore run several times for one item.
 */
export type GreedyStreamOptions<T> = ArrayStreamOptionsBase<T>;

/**
 * How many bytes failed attempts at an item may have gone over, relative to the
 * bytes buffered, before chunks are collected instead of tried one by one.
 */
const RETRY_BUDGET_FACTOR = 4;
const RETRY_BUDGET_BYTES = 4096;

/**
 * Resolve the array length from options. Validates that exactly one source
 * is provided.
 */
async function resolveArrayLength<T>(
  buf: StreamingBuffer,
  opts: ArrayStreamOptionsBase<T>
): Promise<number> {
  const hasLiteral = opts.arrayLength !== undefined;
  const hasType = opts.arrayLengthType !== undefined;
  if (hasLiteral === hasType) {
    throw new BinSchemaError(
      ErrorCode.INVALID_VALUE,
      "Streaming options require exactly one of arrayLength or arrayLengthType"
    );
  }
  if (hasLiteral) {
    if (!Number.isInteger(opts.arrayLength!) || opts.arrayLength! < 0) {
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        `arrayLength must be a non-negative integer, got ${opts.arrayLength}`
      );
    }
    return opts.arrayLength!;
  }
  return readLengthFromBuffer(buf, opts.arrayLengthType!, opts.endianness);
}

/**
 * Stream-decode an array with per-item length prefixes
 * (`length_prefixed_items` schema kind).
 *
 * For each item: read the item-length prefix, accumulate exactly that many
 * bytes from the underlying reader, then call `decodeItem` over the slice.
 * Items are yielded one at a time; the caller drives backpressure by pacing
 * its `for await` loop.
 *
 * @example
 * ```ts
 * for await (const message of decodeArrayStream(reader, {
 *   arrayLengthType: "uint16",
 *   itemLengthType: "uint16",
 *   endianness: "big_endian",
 *   decodeItem: (d) => ({ id: d.readUint32("big_endian"), text: readString(d) }),
 * })) {
 *   handle(message);
 * }
 * ```
 */
export async function* decodeArrayStream<T>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  opts: LengthPrefixedItemsStreamOptions<T>
): AsyncGenerator<T, void, void> {
  const buf = new StreamingBuffer(reader);
  const total = await resolveArrayLength(buf, opts);

  for (let i = 0; i < total; i++) {
    let itemLen: number;
    try {
      itemLen = await readLengthFromBuffer(buf, opts.itemLengthType, opts.endianness);
    } catch (e) {
      if (e instanceof BinSchemaError && e.code === ErrorCode.INCOMPLETE_DATA) {
        throw new BinSchemaError(
          ErrorCode.INCOMPLETE_DATA,
          `Stream ended while reading item-length prefix for item ${i}/${total}`,
          { context: `item ${i}/${total}`, cause: e }
        );
      }
      throw e;
    }

    try {
      await buf.ensure(itemLen);
    } catch (e) {
      if (e instanceof BinSchemaError && e.code === ErrorCode.INCOMPLETE_DATA) {
        throw new BinSchemaError(
          ErrorCode.INCOMPLETE_DATA,
          `Stream ended while reading item ${i}/${total} (expected ${itemLen} bytes)`,
          { context: `item ${i}/${total}`, cause: e }
        );
      }
      throw e;
    }

    const itemSlice = buf.bytes.subarray(0, itemLen);
    const d = new BitStreamDecoder(itemSlice);
    let item: T;
    try {
      const frame = d.enterFrame(itemLen);
      item = opts.decodeItem(d);
      d.leaveFrame(frame);
    } catch (error) {
      const e = d.frameError(error);
      // Annotate the item index for caller diagnostics.
      if (e instanceof BinSchemaError) {
        throw new BinSchemaError(
          e.code,
          `Failed to decode item ${i}/${total}: ${e.message}`,
          { context: `item ${i}/${total}`, cause: e, position: e.position }
        );
      }
      throw e;
    }
    buf.advance(itemLen, 0);
    yield item;
  }
}

/**
 * Stream-decode an array without per-item length prefixes
 * (`length_prefixed` schema kind, fixed arrays, etc.).
 *
 * For each item: speculatively run `decodeItem` against the current buffer.
 * If it throws `BinSchemaError(INCOMPLETE_DATA)`, refill from the reader and
 * retry. Any other error is fatal.
 *
 * A large item can arrive in many chunks without the decoder knowing its size
 * (many small fields). Trying it on every chunk would take quadratic time, so
 * once the failed attempts have cost several times the bytes buffered, chunks
 * that have already arrived are collected until the buffer has doubled. An item
 * is still tried as soon as the source pauses.
 *
 * Works for variable-length items (e.g. structs containing length-prefixed
 * strings) because the per-attempt decoder consumes the item's own framing.
 */
export async function* decodeArrayGreedy<T>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  opts: GreedyStreamOptions<T>
): AsyncGenerator<T, void, void> {
  const buf = new StreamingBuffer(reader);
  const total = await resolveArrayLength(buf, opts);

  for (let i = 0; i < total; i++) {
    let item: T;
    let endByte: number;
    let endBit: number;

    let wasted = 0;

    while (true) {
      const d = buf.decoderAtHead();
      try {
        item = opts.decodeItem(d);
        endByte = d.position;
        endBit = d.currentBitOffset;
        break;
      } catch (e) {
        if (!(e instanceof BinSchemaError)) throw e;
        if (e.code !== ErrorCode.INCOMPLETE_DATA) {
          // Fatal decode error — annotate and rethrow.
          throw new BinSchemaError(
            e.code,
            `Failed to decode item ${i}/${total}: ${e.message}`,
            { context: `item ${i}/${total}`, cause: e, position: e.position }
          );
        }
        wasted += buf.length;
        if (!(await buf.fill(Math.max(e.needed ?? 0, buf.length + 1)))) {
          throw new BinSchemaError(
            ErrorCode.INCOMPLETE_DATA,
            `Stream ended mid-item (item ${i}/${total}, ${buf.length} bytes buffered, head bit ${buf.headBitOffset})`,
            { context: `item ${i}/${total}`, cause: e }
          );
        }
        if (wasted > RETRY_BUDGET_FACTOR * buf.length + RETRY_BUDGET_BYTES) {
          await buf.takeArrived(2 * buf.length);
        }
      }
    }

    buf.advance(endByte, endBit);
    yield item;
  }
}
