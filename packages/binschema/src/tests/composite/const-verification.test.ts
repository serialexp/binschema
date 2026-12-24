// ABOUTME: A decoder rejects bytes that contradict a `const`: scalars, arrays and strings
// ABOUTME: Also covers wide and signed const arrays, utf16 consts, and consts inside a measured region

import { defineTestSuite } from "../../schema/test-schema.js";

export const constScalarMismatchTestSuite = defineTestSuite({
  name: "const_scalar_mismatch",
  description: "Scalar constants of every width are checked when decoding",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Scalars: {
        sequence: [
          { name: "tag", type: "uint8", const: 0x7F },
          { name: "magic", type: "uint16", const: 0xCAFE },
          { name: "wide", type: "uint32", const: 0xDEADBEEF },
          { name: "body", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Scalars",
  test_cases: [
    {
      description: "All constants match",
      value: { body: 5 },
      decoded_value: { tag: 0x7F, magic: 0xCAFE, wide: 0xDEADBEEF, body: 5 },
      bytes: [0x7F, 0xCA, 0xFE, 0xDE, 0xAD, 0xBE, 0xEF, 0x05],
    },
    {
      description: "Wrong uint8",
      value: undefined,
      bytes: [0x7E, 0xCA, 0xFE, 0xDE, 0xAD, 0xBE, 0xEF, 0x05],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Wrong uint16",
      value: undefined,
      bytes: [0x7F, 0xCA, 0xFF, 0xDE, 0xAD, 0xBE, 0xEF, 0x05],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Wrong uint32",
      value: undefined,
      bytes: [0x7F, 0xCA, 0xFE, 0x5E, 0xAD, 0xBE, 0xEF, 0x05],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const constArrayMismatchTestSuite = defineTestSuite({
  name: "const_array_mismatch",
  description: "Constant arrays of narrow, signed and 64-bit items are checked when decoding",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Arrays: {
        sequence: [
          { name: "bytes", type: "array", kind: "fixed", length: 3, items: { type: "uint8" }, const: [1, 2, 255] },
          { name: "signed", type: "array", kind: "fixed", length: 2, items: { type: "int16" }, const: [-2, 300] },
          { name: "wide", type: "array", kind: "fixed", length: 2, items: { type: "uint64" }, const: [1, 2] },
          { name: "body", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Arrays",
  test_cases: [
    {
      description: "All constants match",
      value: { body: 5 },
      decoded_value: { bytes: [1, 2, 255], signed: [-2, 300], wide: [1n, 2n], body: 5 },
      bytes: [
        1, 2, 255,
        0xFF, 0xFE, 0x01, 0x2C,
        0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2,
        5,
      ],
    },
    {
      description: "Wrong last uint8",
      value: undefined,
      bytes: [
        1, 2, 254,
        0xFF, 0xFE, 0x01, 0x2C,
        0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2,
        5,
      ],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Wrong first int16",
      value: undefined,
      bytes: [
        1, 2, 255,
        0x7F, 0xFE, 0x01, 0x2C,
        0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2,
        5,
      ],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Wrong uint64 in its high half",
      value: undefined,
      bytes: [
        1, 2, 255,
        0xFF, 0xFE, 0x01, 0x2C,
        0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2,
        5,
      ],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const constStringMismatchTestSuite = defineTestSuite({
  name: "const_string_mismatch",
  description: "A constant string whose text needs escaping in every target language",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Text: {
        sequence: [
          { name: "tag", type: "string", kind: "fixed", length: 10, encoding: "ascii", const: "a\"\\{}$`'" },
          { name: "control", type: "string", kind: "fixed", length: 2, encoding: "ascii", const: "\u0001\b" },
          { name: "body", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Text",
  test_cases: [
    {
      description: "The text matches, padded with zeros",
      value: { body: 5 },
      decoded_value: { tag: "a\"\\{}$`'", control: "\u0001\b", body: 5 },
      bytes: [0x61, 0x22, 0x5C, 0x7B, 0x7D, 0x24, 0x60, 0x27, 0, 0, 0x01, 0x08, 5],
    },
    {
      description: "One wrong character",
      value: undefined,
      bytes: [0x62, 0x22, 0x5C, 0x7B, 0x7D, 0x24, 0x60, 0x27, 0, 0, 0x01, 0x08, 5],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "More text where the padding should be",
      value: undefined,
      bytes: [0x61, 0x22, 0x5C, 0x7B, 0x7D, 0x24, 0x60, 0x27, 0x61, 0, 0x01, 0x08, 5],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const constUtf16TestSuite = defineTestSuite({
  name: "const_utf16_string",
  description: "Constant utf16 strings in both byte orders",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Wide: {
        sequence: [
          { name: "big", type: "string", kind: "fixed", length: 6, encoding: "utf16", const: "Hi" },
          { name: "little", type: "string", kind: "fixed", length: 6, encoding: "utf16", endianness: "little_endian", const: "Hi" },
          { name: "body", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Wide",
  test_cases: [
    {
      description: "Both match",
      value: { body: 5 },
      decoded_value: { big: "Hi", little: "Hi", body: 5 },
      bytes: [0x00, 0x48, 0x00, 0x69, 0, 0, 0x48, 0x00, 0x69, 0x00, 0, 0, 5],
    },
    {
      description: "The second one has its bytes swapped",
      value: undefined,
      bytes: [0x00, 0x48, 0x00, 0x69, 0, 0, 0x00, 0x48, 0x00, 0x69, 0, 0, 5],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const constConditionalMismatchTestSuite = defineTestSuite({
  name: "const_conditional_mismatch",
  description: "Conditional constants are checked only when they are on the wire",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      MaybeConst: {
        sequence: [
          { name: "flags", type: "uint8" },
          { name: "magic", type: "uint16", const: 0xCAFE, conditional: "flags & 0x01" },
          { name: "list", type: "array", kind: "fixed", length: 2, items: { type: "uint8" }, const: [1, 2], conditional: "flags & 0x02" },
          { name: "text", type: "string", kind: "fixed", length: 2, encoding: "ascii", const: "OK", conditional: "flags & 0x04" },
          { name: "body", type: "uint8" },
        ],
      },
    },
  },
  test_type: "MaybeConst",
  test_cases: [
    {
      description: "All present",
      value: { flags: 7, body: 5 },
      decoded_value: { flags: 7, magic: 0xCAFE, list: [1, 2], text: "OK", body: 5 },
      bytes: [7, 0xCA, 0xFE, 1, 2, 0x4F, 0x4B, 5],
    },
    {
      description: "All absent",
      value: { flags: 0, body: 5 },
      bytes: [0, 5],
    },
    {
      description: "Wrong scalar",
      value: undefined,
      bytes: [1, 0xCA, 0xFD, 5],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Wrong array",
      value: undefined,
      bytes: [2, 2, 2, 5],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Wrong string",
      value: undefined,
      bytes: [4, 0x4F, 0x4A, 5],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const constMeasuredTestSuite = defineTestSuite({
  name: "const_in_measured_content",
  description: "Constants inside the content that a from_after_field length measures",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Measured: {
        sequence: [
          { name: "len", type: "varlength", encoding: "der", computed: { type: "length_of", from_after_field: "len" } },
          { name: "magic", type: "array", kind: "fixed", length: 2, items: { type: "uint16" }, const: [0xDEAD, 0xBEEF] },
          { name: "name", type: "string", kind: "fixed", length: 6, encoding: "utf16", const: "Hi" },
          { name: "flags", type: "uint8" },
          { name: "tag", type: "uint16", const: 0xCAFE, conditional: "flags & 0x01" },
        ],
      },
    },
  },
  test_type: "Measured",
  test_cases: [
    {
      // 4 (magic) + 6 (name) + 1 (flags) + 2 (tag) = 13
      description: "With the conditional constant",
      value: { flags: 1 },
      decoded_value: { len: 13, magic: [0xDEAD, 0xBEEF], name: "Hi", flags: 1, tag: 0xCAFE },
      bytes: [13, 0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x48, 0x00, 0x69, 0, 0, 1, 0xCA, 0xFE],
    },
    {
      description: "Without the conditional constant",
      value: { flags: 0 },
      decoded_value: { len: 11, magic: [0xDEAD, 0xBEEF], name: "Hi", flags: 0 },
      bytes: [11, 0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x48, 0x00, 0x69, 0, 0, 0],
    },
  ],
});
