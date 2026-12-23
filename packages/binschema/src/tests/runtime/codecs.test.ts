// ABOUTME: Tests that the deflate codec takes one whole stream and nothing else, also when it inflates in pieces
// ABOUTME: Streams of stored blocks, whose size is chosen to end on or next to a border between pieces

import { resolveCodec } from "../../runtime/codecs.js";
import { BinSchemaError } from "../../runtime/errors.js";
import { runChecks } from "../../test-runner/checks.js";

/** The codec hands more input than this to the inflater in pieces of this size. */
const PIECE = 16384;
const STORED_HEADER = 5;

/** A stream of one stored block, `size` bytes long in all. */
function storedStream(size: number): Uint8Array {
  const length = size - STORED_HEADER;
  const stream = new Uint8Array(size).fill(0x55);
  stream.set([0x01, length & 0xff, length >> 8, ~length & 0xff, (~length >> 8) & 0xff]);
  return stream;
}

function followedBy(stream: Uint8Array, extra: number): Uint8Array {
  const data = new Uint8Array(stream.length + extra);
  data.set(stream);
  return data;
}

/** The number of bytes that come out, or the code of the error. */
function inflatedSize(data: Uint8Array, expectedSize: number): number | string {
  try {
    return resolveCodec("deflate").decompress(data, expectedSize).length;
  } catch (error) {
    if (error instanceof BinSchemaError) return error.code;
    throw error;
  }
}

export function runDeflateWholeStreamTests() {
  const tests: Array<{ name: string; data: Uint8Array; size: number; expected: number | string }> = [];
  for (const streamSize of [100, PIECE - 1, PIECE, PIECE + 1, 2 * PIECE, 3 * PIECE + 7]) {
    const size = streamSize - STORED_HEADER;
    const stream = storedStream(streamSize);
    tests.push({ name: `A stream of ${streamSize} bytes`, data: stream, size, expected: size });
    for (const extra of [1, PIECE, 2 * PIECE]) {
      tests.push({
        name: `A stream of ${streamSize} bytes and ${extra} more`,
        data: followedBy(stream, extra),
        size,
        expected: "INVALID_ENCODING",
      });
    }
  }

  const zeros = new Uint8Array(20_000_000);
  const compressed = resolveCodec("deflate").compress(zeros);
  tests.push(
    { name: "Huffman blocks in pieces", data: compressed, size: zeros.length, expected: zeros.length },
    { name: "Huffman blocks in pieces and one byte more", data: followedBy(compressed, 1), size: zeros.length, expected: "INVALID_ENCODING" },
  );
  return runChecks(tests, ({ data, size }) => inflatedSize(data, size));
}
