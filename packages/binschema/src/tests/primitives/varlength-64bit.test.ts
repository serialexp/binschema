import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Varlength values up to the 64-bit limits. TypeScript returns a bigint for the
 * ones a number cannot hold. Bytes are worked out by hand.
 */

const field = (name: string, encoding: "der" | "leb128" | "ebml" | "zigzag" | "leb128_signed") =>
  ({ name, type: "varlength" as const, encoding });

export const varlength64BitTestSuite = defineTestSuite({
  name: "varlength_64bit",
  description: "Varlength values up to the limits of each encoding",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Var64": {
        sequence: [field("der", "der"), field("leb", "leb128"), field("ebml", "ebml"), field("zigzag", "zigzag"), field("sleb", "leb128_signed")],
      },
    },
  },
  test_type: "Var64",
  test_cases: [
    {
      description: "Largest values",
      value: {
        der: 18446744073709551615n, leb: 18446744073709551615n, ebml: 72057594037927934n,
        zigzag: 9223372036854775807n, sleb: 9223372036854775807n,
      },
      bytes: [
        0x88, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,       // 8 length bytes
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, // 9 x 7 bits, bit 63
        0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,             // 2^56 - 2 behind the marker
        0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, // zz = 2^64 - 2
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00, // 63 ones, sign bit 0
      ],
    },
    {
      description: "Smallest signed values, and 2^53 which no longer is a safe number",
      value: {
        der: 9007199254740992n, leb: 9007199254740992n, ebml: 9007199254740992n,
        zigzag: -9223372036854775808n, sleb: -9223372036854775808n,
      },
      bytes: [
        0x87, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,             // 2^53 = 0x20 << 48
        0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10,             // bit 53 = 7 x 7 + 4
        0x01, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, // zz = 2^64 - 1
        0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x7f, // 63 zeros, sign bit 1
      ],
    },
  ],
});

/** A length in a field that decodes to a bigint in TypeScript. */
export const wideLengthFieldTestSuite = defineTestSuite({
  name: "wide_length_field",
  description: "Strings and arrays whose length is in a uint64 or varlength field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "WideLength": {
        sequence: [
          { name: "text_length", type: "uint64" },
          { name: "text", type: "string", kind: "field_referenced", length_field: "text_length", encoding: "utf8" },
          { name: "count", type: "varlength", encoding: "leb128" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "WideLength",
  test_cases: [
    {
      description: "Two characters and three items",
      value: { text_length: 2n, text: "hi", count: 3, items: [7, 8, 9] },
      bytes: [0, 0, 0, 0, 0, 0, 0, 2, 0x68, 0x69, 3, 7, 8, 9],
    },
  ],
});

const single = (encoding: "der" | "ebml") => ({
  config: { endianness: "big_endian" as const },
  types: { "Single": { sequence: [field("value", encoding)] } },
});

/** DER allows one encoding per length: the shortest. */
export const derMinimalTestSuite = defineTestSuite({
  name: "varlength_der_minimal",
  description: "DER decoding rejects lengths that have a shorter encoding",
  schema: single("der"),
  test_type: "Single",
  test_cases: [
    { description: "128 needs the long form", value: { value: 128 }, bytes: [0x81, 0x80] },
    { description: "256 needs two bytes", value: { value: 256 }, bytes: [0x82, 0x01, 0x00] },
    { description: "Long form of 127", bytes: [0x81, 0x7f], should_error: true, error_code: "INVALID_ENCODING", error_message: "not minimal" },
    { description: "Long form of 0", bytes: [0x81, 0x00], should_error: true, error_code: "INVALID_ENCODING", error_message: "not minimal" },
    { description: "Leading zero byte", bytes: [0x82, 0x00, 0x80], should_error: true, error_code: "INVALID_ENCODING", error_message: "not minimal" },
    {
      description: "Leading zero in eight bytes",
      bytes: [0x88, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
      should_error: true,
      error_code: "INVALID_ENCODING",
      error_message: "not minimal",
    },
  ],
});

export const ebmlRangeTestSuite = defineTestSuite({
  name: "varlength_ebml_range",
  description: "EBML encoding rejects values that do not fit next to the width marker",
  schema: single("ebml"),
  test_type: "Single",
  test_cases: [
    {
      description: "2^56 - 2 is the largest value",
      value: { value: 72057594037927934n },
      bytes: [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe],
    },
    { description: "2^56 - 1 is reserved", value: { value: 72057594037927935n }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "2^56 would overwrite the marker", value: { value: 72057594037927936n }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});
