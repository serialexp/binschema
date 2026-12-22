/**
 * Conditional fields that are not plain values: constants, computed lengths and
 * the content behind a from_after_field length. Each has to be left out, by the
 * encoder, the decoder and the size calculation alike, when its condition fails.
 */

import { defineTestSuite } from "../../schema/test-schema.js";

export const conditionalConstTestSuite = defineTestSuite({
  name: "conditional_const",
  description: "A constant that is only on the wire when its condition holds",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ConditionalConst: {
        sequence: [
          { name: "flags", type: "uint8" },
          { name: "magic", type: "uint16", const: 0xCAFE, conditional: "flags & 0x01" },
          { name: "body", type: "uint8" },
        ],
      },
    },
  },
  test_type: "ConditionalConst",
  test_cases: [
    {
      description: "Condition holds",
      value: { flags: 1, body: 7 },
      decoded_value: { flags: 1, magic: 0xCAFE, body: 7 },
      bytes: [0x01, 0xCA, 0xFE, 0x07],
    },
    {
      description: "Condition fails",
      value: { flags: 2, body: 7 },
      bytes: [0x02, 0x07],
    },
  ],
});

export const conditionalComputedLengthTestSuite = defineTestSuite({
  name: "conditional_computed_length",
  description: "A computed varlength and its target that share a condition",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ConditionalLength: {
        sequence: [
          { name: "flags", type: "uint8" },
          {
            name: "len",
            type: "varlength",
            encoding: "leb128",
            conditional: "flags & 0x01",
            computed: { type: "length_of", target: "data" },
          },
          {
            name: "data",
            type: "array",
            kind: "field_referenced",
            length_field: "len",
            items: { type: "uint8" },
            conditional: "flags & 0x01",
          },
          { name: "tail", type: "uint8" },
        ],
      },
    },
  },
  test_type: "ConditionalLength",
  test_cases: [
    {
      description: "Present",
      value: { flags: 1, data: [1, 2, 3], tail: 9 },
      decoded_value: { flags: 1, len: 3, data: [1, 2, 3], tail: 9 },
      bytes: [0x01, 0x03, 1, 2, 3, 0x09],
    },
    {
      description: "Absent",
      value: { flags: 0, tail: 9 },
      bytes: [0x00, 0x09],
    },
  ],
});

export const fromAfterFieldConditionalTestSuite = defineTestSuite({
  name: "from_after_field_conditional",
  description: "Conditions with operators on the fields that a from_after_field length covers",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ConditionalContent: {
        sequence: [
          { name: "flags", type: "uint8" },
          {
            name: "length",
            type: "varlength",
            encoding: "der",
            computed: { type: "length_of", from_after_field: "length" },
          },
          { name: "a", type: "uint16", conditional: "flags & 0x01" },
          { name: "b", type: "uint8", conditional: "flags >= 2" },
          { name: "tail", type: "uint8" },
        ],
      },
    },
  },
  test_type: "ConditionalContent",
  test_cases: [
    {
      description: "Neither",
      value: { flags: 0, tail: 9 },
      decoded_value: { flags: 0, length: 1, tail: 9 },
      bytes: [0x00, 0x01, 0x09],
    },
    {
      description: "First only",
      value: { flags: 1, a: 0x1234, tail: 9 },
      decoded_value: { flags: 1, length: 3, a: 0x1234, tail: 9 },
      bytes: [0x01, 0x03, 0x12, 0x34, 0x09],
    },
    {
      description: "Second only",
      value: { flags: 2, b: 5, tail: 9 },
      decoded_value: { flags: 2, length: 2, b: 5, tail: 9 },
      bytes: [0x02, 0x02, 0x05, 0x09],
    },
    {
      description: "Both",
      value: { flags: 3, a: 0x1234, b: 5, tail: 9 },
      decoded_value: { flags: 3, length: 4, a: 0x1234, b: 5, tail: 9 },
      bytes: [0x03, 0x04, 0x12, 0x34, 0x05, 0x09],
    },
  ],
});

export const conditionalComputedKindsTestSuite = defineTestSuite({
  name: "conditional_computed_kinds",
  description: "Computed fields that share a condition with a target that is not a plain list of bytes",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Pair: {
        sequence: [
          { name: "a", type: "uint8" },
          { name: "b", type: "uint16" },
        ],
      },
      ConditionalKinds: {
        sequence: [
          { name: "flags", type: "uint8" },
          { name: "pair_size", type: "uint8", conditional: "flags & 0x01", computed: { type: "length_of", target: "pair" } },
          { name: "pair", type: "Pair", conditional: "flags & 0x01" },
          { name: "tail_pos", type: "uint8", conditional: "flags & 0x02", computed: { type: "position_of", target: "tail" } },
          { name: "tail", type: "uint8" },
          { name: "body_crc", type: "uint32", conditional: "flags & 0x04", computed: { type: "crc32_of", target: "body" } },
          { name: "body", type: "array", kind: "fixed", length: 9, items: { type: "uint8" }, conditional: "flags & 0x04" },
        ],
      },
    },
  },
  test_type: "ConditionalKinds",
  test_cases: [
    {
      description: "None",
      value: { flags: 0, tail: 9 },
      bytes: [0x00, 0x09],
    },
    {
      description: "Length of a struct",
      value: { flags: 1, pair: { a: 1, b: 0x0203 }, tail: 9 },
      decoded_value: { flags: 1, pair_size: 3, pair: { a: 1, b: 0x0203 }, tail: 9 },
      bytes: [0x01, 0x03, 0x01, 0x02, 0x03, 0x09],
    },
    {
      description: "Position",
      value: { flags: 2, tail: 9 },
      decoded_value: { flags: 2, tail_pos: 2, tail: 9 },
      bytes: [0x02, 0x02, 0x09],
    },
    {
      // "123456789", the check value of CRC-32
      description: "Checksum",
      value: { flags: 4, tail: 9, body: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] },
      decoded_value: {
        flags: 4,
        tail: 9,
        body_crc: 0xCBF43926,
        body: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39],
      },
      bytes: [0x04, 0x09, 0xCB, 0xF4, 0x39, 0x26, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39],
    },
    {
      description: "All",
      value: { flags: 7, pair: { a: 1, b: 0x0203 }, tail: 9, body: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] },
      decoded_value: {
        flags: 7,
        pair_size: 3,
        pair: { a: 1, b: 0x0203 },
        tail_pos: 6,
        tail: 9,
        body_crc: 0xCBF43926,
        body: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39],
      },
      bytes: [
        0x07, 0x03, 0x01, 0x02, 0x03, 0x06, 0x09,
        0xCB, 0xF4, 0x39, 0x26, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
      ],
    },
  ],
});

/**
 * The computed field is always there but its target is not. Nothing is written
 * for an absent target, so its length and its checksum are those of no bytes.
 */
export const computedOfConditionalTargetTestSuite = defineTestSuite({
  name: "computed_of_conditional_target",
  description: "Unconditional length_of and crc32_of fields whose target is conditional",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Pair: {
        sequence: [
          { name: "a", type: "uint8" },
          { name: "b", type: "uint16" },
        ],
      },
      ConditionalTargets: {
        sequence: [
          { name: "flags", type: "uint8" },
          { name: "text_len", type: "uint8", computed: { type: "length_of", target: "text" } },
          { name: "text", type: "string", kind: "field_referenced", length_field: "text_len", conditional: "flags & 0x01" },
          { name: "pair_len", type: "uint8", computed: { type: "length_of", target: "pair" } },
          { name: "pair", type: "Pair", conditional: "flags & 0x02" },
          { name: "body_crc", type: "uint32", computed: { type: "crc32_of", target: "body" } },
          { name: "body", type: "array", kind: "fixed", length: 9, items: { type: "uint8" }, conditional: "flags & 0x04" },
        ],
      },
    },
  },
  test_type: "ConditionalTargets",
  test_cases: [
    {
      description: "All absent",
      value: { flags: 0 },
      decoded_value: { flags: 0, text_len: 0, pair_len: 0, body_crc: 0 },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      // The conditions decide what is written, not the values that were given
      description: "Values given for absent fields",
      value: { flags: 0, text: "hi", pair: { a: 1, b: 2 }, body: [1, 2, 3, 4, 5, 6, 7, 8, 9] },
      decoded_value: { flags: 0, text_len: 0, pair_len: 0, body_crc: 0 },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "All present",
      value: { flags: 7, text: "hi", pair: { a: 1, b: 0x0203 }, body: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] },
      decoded_value: {
        flags: 7,
        text_len: 2,
        text: "hi",
        pair_len: 3,
        pair: { a: 1, b: 0x0203 },
        body_crc: 0xCBF43926,
        body: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39],
      },
      bytes: [
        0x07, 0x02, 0x68, 0x69, 0x03, 0x01, 0x02, 0x03,
        0xCB, 0xF4, 0x39, 0x26, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
      ],
    },
  ],
});

/** The width of a varlength length depends on the length, so it is measured apart. */
export const varlengthOfConditionalTargetTestSuite = defineTestSuite({
  name: "varlength_of_conditional_target",
  description: "Unconditional varlength length_of fields whose target is conditional",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Pair: {
        sequence: [
          { name: "a", type: "uint8" },
          { name: "b", type: "uint16" },
        ],
      },
      ConditionalVarlengths: {
        sequence: [
          { name: "flags", type: "uint8" },
          { name: "pair_len", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "pair" } },
          { name: "pair", type: "Pair", conditional: "flags & 0x01" },
          { name: "data_len", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "data", offset: 126 } },
          { name: "data", type: "array", kind: "fixed", length: 2, items: { type: "uint8" }, conditional: "flags & 0x02" },
        ],
      },
    },
  },
  test_type: "ConditionalVarlengths",
  test_cases: [
    {
      description: "Absent",
      value: { flags: 0 },
      decoded_value: { flags: 0, pair_len: 0, data_len: 126 },
      bytes: [0x00, 0x00, 0x7E],
    },
    {
      description: "Values given for absent fields",
      value: { flags: 0, pair: { a: 1, b: 2 }, data: [8, 9] },
      decoded_value: { flags: 0, pair_len: 0, data_len: 126 },
      bytes: [0x00, 0x00, 0x7E],
    },
    {
      // 2 + 126 = 128 takes a second byte
      description: "Present",
      value: { flags: 3, pair: { a: 1, b: 0x0203 }, data: [8, 9] },
      decoded_value: { flags: 3, pair_len: 3, pair: { a: 1, b: 0x0203 }, data_len: 128, data: [8, 9] },
      bytes: [0x03, 0x03, 0x01, 0x02, 0x03, 0x80, 0x01, 0x08, 0x09],
    },
  ],
});
