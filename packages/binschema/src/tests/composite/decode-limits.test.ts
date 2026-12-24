// ABOUTME: Decode-side limits on input that expands: compressed regions and items that take no input
// ABOUTME: The declared size must match the output, and limits must hold across nested decoders

import { defineTestSuite } from "../../schema/test-schema.js";

const FF = 0xff;

// DEFLATE stored block: final flag + type 0, LEN and NLEN little-endian, bytes.
const STORED_123456 = [0x01, 0x03, 0x00, 0xfc, FF, 0x12, 0x34, 0x56];
const STORED_1234 = [0x01, 0x02, 0x00, 0xfd, FF, 0x12, 0x34];

// The same two bytes in a block of fixed Huffman codes: 110 (final, type 1),
// 01000010, 01100100, 0000000 (end of block), and six bits of padding.
const FIXED_1234 = [0x13, 0x32, 0x01, 0x00];

const WORD = { sequence: [{ name: "a", type: "uint16" as const }] };

/**
 * The inner type reads two bytes, so an unchecked region of three or four bytes
 * would decode without complaint. Every error below is the region's own.
 */
export const compressedDeflateUntrustedTestSuite = defineTestSuite({
  name: "compressed_deflate_untrusted",
  description: "Deflate regions whose framing does not match their contents",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Word": WORD,
      "Wrapper": { sequence: [{ name: "payload", type: "compressed", codec: "deflate", value_type: "Word" }] },
    },
  },
  test_type: "Wrapper",
  test_cases: [
    { description: "Round trip", value: { payload: { a: 0x1234 } }, round_trip_only: true },
    {
      description: "Declared size smaller than the output",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 8, ...STORED_123456],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "Declared size larger than the output",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 4, 0, 0, 0, 8, ...STORED_123456],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "Largest declared size over a few bytes",
      value: { payload: { a: 0 } },
      bytes: [FF, FF, FF, FF, 0, 0, 0, 8, ...STORED_123456],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Stored block cut short, though the output so far has the declared size",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 7, 0x01, 0x03, 0x00, 0xfc, FF, 0x12, 0x34],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "No final block, though the output so far has the declared size",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 7, 0x00, 0x02, 0x00, 0xfd, FF, 0x12, 0x34],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "Invalid block type",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 3, 0x07, 0x12, 0x34],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "A byte after a stored block",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 8, ...STORED_1234, 0x00],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "A byte after a Huffman block",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 5, ...FIXED_1234, 0x00],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "A second stream after the first",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 14, ...STORED_1234, ...STORED_1234],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "A stored block whose length and its complement disagree",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 7, 0x01, 0x02, 0x00, 0xfc, FF, 0x12, 0x34],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
  ],
});

const GZIP_HEADER = [0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, FF];

export const compressedGzipUntrustedTestSuite = defineTestSuite({
  name: "compressed_gzip_untrusted",
  description: "Gzip regions with a missing or wrong trailer",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Word": WORD,
      "Wrapper": { sequence: [{ name: "payload", type: "compressed", codec: "gzip", value_type: "Word" }] },
    },
  },
  test_type: "Wrapper",
  test_cases: [
    { description: "Round trip", value: { payload: { a: 0x1234 } }, round_trip_only: true },
    {
      description: "No trailer",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 17, ...GZIP_HEADER, ...STORED_1234],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "Wrong checksum",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 25, ...GZIP_HEADER, ...STORED_1234, 0, 0, 0, 0, 2, 0, 0, 0],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "A byte between the compressed data and a correct trailer",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 26, ...GZIP_HEADER, ...STORED_1234, 0x00, 0x99, 0x96, 0x99, 0x18, 2, 0, 0, 0],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
    {
      description: "Not gzip at all",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 2, 0, 0, 0, 7, ...STORED_1234],
      should_error: true,
      error_code: "INVALID_ENCODING",
    },
  ],
});

export const compressedWideFramingTestSuite = defineTestSuite({
  name: "compressed_uint64_size",
  description: "A uint64 uncompressed size does not wrap or lose its high bits",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Word": WORD,
      "Wrapper": {
        sequence: [
          { name: "payload", type: "compressed", codec: "store", value_type: "Word", size_type: "uint64", length_type: "uint8" },
        ],
      },
    },
  },
  test_type: "Wrapper",
  test_cases: [
    { description: "Two bytes", value: { payload: { a: 0x1234 } }, bytes: [0, 0, 0, 0, 0, 0, 0, 2, 2, 0x12, 0x34] },
    {
      description: "Largest size",
      value: { payload: { a: 0 } },
      bytes: [FF, FF, FF, FF, FF, FF, FF, FF, 2, 0x12, 0x34],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Right only in its low 32 bits",
      value: { payload: { a: 0 } },
      bytes: [0, 0, 0, 1, 0, 0, 0, 2, 2, 0x12, 0x34],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

const EMPTY = { sequence: [] };
const EMPTIES = { name: "items", type: "array" as const, kind: "length_prefixed" as const, length_type: "uint16" as const, items: { type: "Empty" } };

// 0x9C40 = 40000 items that take no input: allowed once, not twice (limit 65536).
export const zeroWidthCompressedTestSuite = defineTestSuite({
  name: "zero_width_items_compressed",
  description: "Compressed regions share the outer decoder's budget for items that take no input",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Empty": EMPTY,
      "Many": { sequence: [EMPTIES] },
      "Wrapper": {
        sequence: [
          { name: "first", type: "compressed", codec: "store", value_type: "Many", size_type: "uint8", length_type: "uint8" },
          { name: "second", type: "compressed", codec: "store", value_type: "Many", size_type: "uint8", length_type: "uint8" },
        ],
      },
    },
  },
  test_type: "Wrapper",
  test_cases: [
    {
      description: "Two and one",
      value: { first: { items: [{}, {}] }, second: { items: [{}] } },
      bytes: [2, 2, 0, 2, 2, 2, 0, 1],
    },
    {
      description: "Two regions that only together exceed it",
      value: { first: { items: [] }, second: { items: [] } },
      bytes: [2, 2, 0x9c, 0x40, 2, 2, 0x9c, 0x40],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const zeroWidthChoiceTestSuite = defineTestSuite({
  name: "zero_width_items_choice",
  description: "Choice arms share the outer decoder's budget for items that take no input",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Empty": EMPTY,
      "Left": { sequence: [{ name: "tag", type: "uint8", const: 1 }, EMPTIES] },
      "Right": { sequence: [{ name: "tag", type: "uint8", const: 2 }, EMPTIES] },
      "Wrapper": {
        sequence: [
          {
            name: "arms",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "choice", choices: [{ type: "Left" }, { type: "Right" }] },
          },
        ],
      },
    },
  },
  test_type: "Wrapper",
  test_cases: [
    {
      description: "One of each",
      value: { arms: [{ type: "Left", tag: 1, items: [{}, {}] }, { type: "Right", tag: 2, items: [{}] }] },
      bytes: [2, 1, 0, 2, 2, 0, 1],
    },
    {
      description: "Two arms that only together exceed it",
      value: { arms: [] },
      bytes: [2, 1, 0x9c, 0x40, 2, 0x9c, 0x40],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const zeroWidthByteBudgetTestSuite = defineTestSuite({
  name: "zero_width_items_byte_budget",
  description: "Union arms with a byte budget share the outer decoder's budget for items that take no input",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Empty": EMPTY,
      "Many": { sequence: [EMPTIES] },
      "Few": { sequence: [{ name: "n", type: "uint8" }] },
      "Chunk": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "size", type: "uint8" },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { field: "tag" },
            byte_budget: { field: "size" },
            variants: [{ type: "Many", when: "value == 1" }, { type: "Few", when: "value == 2" }],
          },
        ],
      },
      "Wrapper": {
        sequence: [{ name: "chunks", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Chunk" } }],
      },
    },
  },
  test_type: "Wrapper",
  test_cases: [
    {
      description: "One of each",
      value: {
        chunks: [
          { tag: 1, size: 2, body: { type: "Many", value: { items: [{}, {}] } } },
          { tag: 2, size: 1, body: { type: "Few", value: { n: 7 } } },
        ],
      },
      bytes: [2, 1, 2, 0, 2, 2, 1, 7],
    },
    {
      description: "Two arms that only together exceed it",
      value: { chunks: [] },
      bytes: [2, 1, 2, 0x9c, 0x40, 1, 2, 0x9c, 0x40],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Budget larger than the rest of the input",
      value: { chunks: [] },
      bytes: [1, 1, 9, 0, 1],
      should_error: true,
      error_code: "INCOMPLETE_DATA",
    },
  ],
});

export const peekByteBudgetTestSuite = defineTestSuite({
  name: "peek_union_byte_budget",
  description: "A union that peeks its discriminator from inside its byte budget",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "One": { sequence: [{ name: "tag", type: "uint8" }, { name: "n", type: "uint8" }] },
      "Rest": { sequence: [{ name: "tag", type: "uint8" }, { name: "data", type: "array", kind: "eof_terminated", items: { type: "uint8" } }] },
      "Wrapper": {
        sequence: [
          { name: "size", type: "uint8" },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { peek: "uint8" },
            byte_budget: { field: "size" },
            variants: [{ type: "One", when: "value == 1" }, { type: "Rest", when: "value == 2" }],
          },
          { name: "after", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Wrapper",
  test_cases: [
    { description: "First arm", value: { size: 2, body: { type: "One", value: { tag: 1, n: 7 } }, after: 9 }, bytes: [2, 1, 7, 9] },
    { description: "An arm that reads to the end stops at the budget", value: { size: 3, body: { type: "Rest", value: { tag: 2, data: [5, 6] } }, after: 9 }, bytes: [3, 2, 5, 6, 9] },
  ],
});
