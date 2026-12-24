import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * What a `from_after_field` length covers is written like any other field: bit fields
 * share a byte with the ones next to them, and every kind of field can be in it.
 */
const bitFields = (bit_order: "msb_first" | "lsb_first") => ({
  config: { endianness: "big_endian" as const, bit_order },
  types: {
    Message: {
      sequence: [
        { name: "tag", type: "uint8" as const, const: 0x30 },
        { name: "size", type: "varlength" as const, encoding: "der" as const, computed: { type: "length_of" as const, from_after_field: "size" } },
        { name: "version", type: "bit" as const, size: 3 },
        { name: "kind", type: "bit" as const, size: 5 },
        { name: "id", type: "uint16" as const },
      ],
    },
  },
});

export const fromAfterFieldBitsMsbTestSuite = defineTestSuite({
  name: "from_after_field_bits_msb_first",
  description: "Bit fields next to each other after from_after_field, most significant bit first",
  schema: bitFields("msb_first"),
  test_type: "Message",
  test_cases: [
    {
      description: "101 00011 is one byte",
      value: { version: 5, kind: 3, id: 0x0102 },
      decoded_value: { tag: 0x30, size: 3, version: 5, kind: 3, id: 0x0102 },
      bytes: [0x30, 0x03, 0xa3, 0x01, 0x02],
    },
  ],
});

export const fromAfterFieldBitsLsbTestSuite = defineTestSuite({
  name: "from_after_field_bits_lsb_first",
  description: "Bit fields next to each other after from_after_field, least significant bit first",
  schema: bitFields("lsb_first"),
  test_type: "Message",
  test_cases: [
    {
      description: "00011 101 is one byte",
      value: { version: 5, kind: 3, id: 0x0102 },
      decoded_value: { tag: 0x30, size: 3, version: 5, kind: 3, id: 0x0102 },
      bytes: [0x30, 0x03, 0x1d, 0x01, 0x02],
    },
  ],
});

export const fromAfterFieldKindsTestSuite = defineTestSuite({
  name: "from_after_field_field_kinds",
  description: "A string, an array, an optional and a boolean after from_after_field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "size", type: "varlength", encoding: "der", computed: { type: "length_of", from_after_field: "size" } },
          { name: "urgent", type: "bool" },
          { name: "title", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "latin1" },
          { name: "values", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
          { name: "note", type: "optional", value_type: "uint8" },
          { name: "count", type: "uint8", computed: { type: "count_of", target: "values" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "All of them",
      value: { urgent: true, title: "aé", values: [1, 2], note: 7 },
      decoded_value: { size: 12, urgent: true, title: "aé", values: [1, 2], note: 7, count: 2 },
      bytes: [0x0c, 0x01, 0x02, 0x61, 0xe9, 0x02, 0x00, 0x01, 0x00, 0x02, 0x01, 0x07, 0x02],
    },
  ],
});

export const fromAfterFieldNestedBitsTestSuite = defineTestSuite({
  name: "from_after_field_nested_bits",
  description: "Bit fields before and after a from_after_field length inside of another",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "outer", type: "varlength", encoding: "der", computed: { type: "length_of", from_after_field: "outer" } },
          { name: "a", type: "bit", size: 4 },
          { name: "b", type: "bit", size: 4 },
          { name: "inner", type: "varlength", encoding: "der", computed: { type: "length_of", from_after_field: "inner" } },
          { name: "c", type: "bit", size: 2 },
          { name: "d", type: "bit", size: 6 },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Three bytes, the last of which the inner length covers",
      value: { a: 1, b: 2, c: 3, d: 4 },
      decoded_value: { outer: 3, a: 1, b: 2, inner: 1, c: 3, d: 4 },
      bytes: [0x03, 0x12, 0x01, 0xc4],
    },
  ],
});

export const fromAfterFieldFixedWidthTestSuite = defineTestSuite({
  name: "from_after_field_fixed_width",
  description: "A from_after_field length of a fixed width, in an endianness of its own",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "size", type: "uint16", endianness: "little_endian", computed: { type: "length_of", from_after_field: "size" } },
          { name: "a", type: "uint8" },
          { name: "b", type: "uint16" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Three bytes",
      value: { a: 1, b: 2 },
      decoded_value: { size: 3, a: 1, b: 2 },
      bytes: [0x03, 0x00, 0x01, 0x00, 0x02],
    },
  ],
});

export const fromAfterFieldOffsetTestSuite = defineTestSuite({
  name: "from_after_field_offset",
  description: "A from_after_field length that also counts itself, by an offset",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "size", type: "uint8", computed: { type: "length_of", from_after_field: "size", offset: 1 } },
          { name: "a", type: "uint8" },
          { name: "b", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two bytes and the length",
      value: { a: 7, b: 8 },
      decoded_value: { size: 3, a: 7, b: 8 },
      bytes: [0x03, 0x07, 0x08],
    },
  ],
});

export const fromAfterFieldConditionalTestSuite = defineTestSuite({
  name: "from_after_field_conditional_length",
  description: "What a from_after_field length covers is there whether the length is or not",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "has_size", type: "uint8" },
          { name: "size", type: "varlength", encoding: "der", conditional: "has_size == 1", computed: { type: "length_of", from_after_field: "size" } },
          { name: "a", type: "uint16" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "With the length",
      value: { has_size: 1, a: 7 },
      decoded_value: { has_size: 1, size: 2, a: 7 },
      bytes: [0x01, 0x02, 0x00, 0x07],
    },
    {
      description: "Without the length",
      value: { has_size: 0, a: 7 },
      bytes: [0x00, 0x00, 0x07],
    },
  ],
});

export const fromAfterFieldPartialByteTestSuite = defineTestSuite({
  name: "from_after_field_partial_byte",
  description: "A length in bytes cannot describe content that ends inside a byte",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "size", type: "varlength", encoding: "der", computed: { type: "length_of", from_after_field: "size" } },
          { name: "a", type: "bit", size: 3 },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Three bits", value: { a: 5 }, bytes: [], should_error_on_encode: true, error_code: "ALIGNMENT_REQUIRED" },
  ],
});

export const fromAfterFieldPositionTestSuite = defineTestSuite({
  name: "from_after_field_position",
  description: "Positions inside of what a from_after_field length covers count from the start of the message",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "size", type: "uint16", computed: { type: "length_of", from_after_field: "size" } },
          { name: "position", type: "uint16", computed: { type: "position_of", target: "data" } },
          { name: "flag", type: "uint8" },
          { name: "data", type: "array", kind: "fixed", length: 2, items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The data starts at byte 6",
      value: { tag: 9, flag: 1, data: [0xaa, 0xbb] },
      decoded_value: { tag: 9, size: 5, position: 6, flag: 1, data: [0xaa, 0xbb] },
      bytes: [0x09, 0x00, 0x05, 0x00, 0x06, 0x01, 0xaa, 0xbb],
    },
  ],
});

export const fromAfterFieldNestedPositionTestSuite = defineTestSuite({
  name: "from_after_field_nested_position",
  description: "A position behind two from_after_field lengths",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "outer", type: "uint8", computed: { type: "length_of", from_after_field: "outer" } },
          { name: "a", type: "uint8" },
          { name: "inner", type: "uint8", computed: { type: "length_of", from_after_field: "inner" } },
          { name: "position", type: "uint8", computed: { type: "position_of", target: "b" } },
          { name: "b", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "b is byte 4",
      value: { a: 7, b: 9 },
      decoded_value: { outer: 4, a: 7, inner: 2, position: 4, b: 9 },
      bytes: [0x04, 0x07, 0x02, 0x04, 0x09],
    },
  ],
});

export const fromAfterFieldCrc32TestSuite = defineTestSuite({
  name: "from_after_field_crc32",
  description: "A checksum inside of what a from_after_field length covers",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "size", type: "varlength", encoding: "der", computed: { type: "length_of", from_after_field: "size" } },
          { name: "checksum", type: "uint32", computed: { type: "crc32_of", target: "data" } },
          { name: "data", type: "array", kind: "fixed", length: 9, items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The check value of CRC-32: that of 123456789",
      value: { data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] },
      decoded_value: { size: 13, checksum: 0xcbf43926, data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] },
      bytes: [0x0d, 0xcb, 0xf4, 0x39, 0x26, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39],
    },
  ],
});

export const fromAfterFieldParentReferencesTestSuite = defineTestSuite({
  name: "from_after_field_parent_references",
  description: "A struct inside of what a from_after_field length covers refers to a field next to it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Head: {
        sequence: [
          { name: "checksum", type: "uint32", computed: { type: "crc32_of", target: "../data" } },
          { name: "length", type: "uint8", computed: { type: "length_of", target: "../data" } },
        ],
      },
      Body: {
        sequence: [
          { name: "size", type: "varlength", encoding: "der", computed: { type: "length_of", from_after_field: "size" } },
          { name: "head", type: "Head" },
          { name: "data", type: "array", kind: "fixed", length: 9, items: { type: "uint8" } },
        ],
      },
      Message: { sequence: [{ name: "body", type: "Body" }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The check value of CRC-32: that of 123456789",
      value: { body: { head: {}, data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] } },
      decoded_value: {
        body: { size: 14, head: { checksum: 0xcbf43926, length: 9 }, data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] },
      },
      bytes: [0x0e, 0xcb, 0xf4, 0x39, 0x26, 0x09, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39],
    },
  ],
});

/** "123456789", the CRC-32 of which is cbf43926 */
const DIGITS = [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39];
const RECORD_BYTES = [0xcb, 0xf4, 0x39, 0x26, 0x09, ...DIGITS];

/** A struct with references that it answers itself. */
const recordTypes = {
  Head: {
    sequence: [
      { name: "checksum", type: "uint32" as const, computed: { type: "crc32_of" as const, target: "../data" } },
      { name: "length", type: "uint8" as const, computed: { type: "length_of" as const, target: "../data" } },
    ],
  },
  Record: {
    sequence: [
      { name: "head", type: "Head" },
      { name: "data", type: "array" as const, kind: "fixed" as const, length: 9, items: { type: "uint8" as const } },
    ],
  },
};
const recordInput = { head: {}, data: DIGITS };
const recordOutput = { head: { checksum: 0xcbf43926, length: 9 }, data: DIGITS };

export const fromAfterFieldNestedReferencesTestSuite = defineTestSuite({
  name: "from_after_field_nested_references",
  description: "A struct with a checksum that is filled in later, behind a length of one and of two bytes",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...recordTypes,
      Body: {
        sequence: [
          { name: "size", type: "varlength", encoding: "der", computed: { type: "length_of", from_after_field: "size" } },
          { name: "record", type: "Record" },
          { name: "fill", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
        ],
      },
      Message: { sequence: [{ name: "body", type: "Body" }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "15 bytes",
      value: { body: { record: recordInput, fill: [] } },
      decoded_value: { body: { size: 15, record: recordOutput, fill: [] } },
      bytes: [0x0f, ...RECORD_BYTES, 0x00],
    },
    {
      description: "215 bytes",
      value: { body: { record: recordInput, fill: Array(200).fill(1) } },
      decoded_value: { body: { size: 215, record: recordOutput, fill: Array(200).fill(1) } },
      bytes: [0x81, 0xd7, ...RECORD_BYTES, 0xc8, ...Array(200).fill(1)],
    },
  ],
});

export const varlengthSizeReferencesTestSuite = defineTestSuite({
  name: "varlength_size_references",
  description: "Structs with a checksum that is filled in later, in a field and in an array with a varlength size",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...recordTypes,
      Body: {
        sequence: [
          { name: "size", type: "varlength", encoding: "der", computed: { type: "length_of", target: "record" } },
          { name: "record", type: "Record" },
          { name: "records", type: "array", kind: "byte_length_prefixed", length_type: "varlength", length_encoding: "der", items: { type: "Record" } },
        ],
      },
      Message: { sequence: [{ name: "body", type: "Body" }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "One record, and two in the array",
      value: { body: { record: recordInput, records: [recordInput, recordInput] } },
      decoded_value: { body: { size: 14, record: recordOutput, records: [recordOutput, recordOutput] } },
      bytes: [0x0e, ...RECORD_BYTES, 0x1c, ...RECORD_BYTES, ...RECORD_BYTES],
    },
  ],
});

export const lengthPrefixedItemsLsbBitsTestSuite = defineTestSuite({
  name: "length_prefixed_items_bits_lsb_first",
  description: "Items with bit fields that have a size of their own, big endian and least significant bit first",
  schema: {
    config: { endianness: "big_endian", bit_order: "lsb_first" },
    types: {
      Item: { sequence: [{ name: "low", type: "bit", size: 3 }, { name: "high", type: "bit", size: 5 }] },
      Message: {
        sequence: [
          {
            name: "items", type: "array", kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint8",
            items: { type: "Item" },
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two items",
      value: { items: [{ low: 5, high: 3 }, { low: 0, high: 31 }] },
      bytes: [0x02, 0x01, 0x1d, 0x01, 0xf8],
    },
  ],
});

/**
 * A length that starts inside a byte, and bit fields in what it covers. The bits of
 * one byte: 101 for `mode`, then the length or a byte value from its lowest bit on, so
 * that bits run on from where the length ends.
 */
const lengthInsideByte = (bit_order: "msb_first" | "lsb_first", length: { type: "varlength", encoding: "der" } | { type: "uint8" }) => ({
  config: { endianness: "big_endian" as const, bit_order },
  types: {
    Message: {
      sequence: [
        { name: "mode", type: "bit" as const, size: 3 },
        { name: "size", ...length, computed: { type: "length_of" as const, from_after_field: "size" } },
        { name: "kind", type: "bit" as const, size: 3 },
        { name: "level", type: "bit" as const, size: 5 },
        { name: "id", type: "uint8" as const },
        { name: "rest", type: "bit" as const, size: 5 },
        { name: "last", type: "bit" as const, size: 3 },
      ],
    },
  },
});
const insideByteValue = { mode: 5, kind: 6, level: 9, id: 0x0b, rest: 17, last: 3 };
const insideByteOutput = { ...insideByteValue, size: 3 };

/** 101 11000000 110 01001 11010000 10001 011, then five bits of padding */
const INSIDE_BYTE_MSB = [0b10111000, 0b00011001, 0b00111010, 0b00010001, 0b01100000];

/** The bits in the order they are written, each byte from its lowest bit on: 101 11000000 011 10010 11010000 10001 110 */
const INSIDE_BYTE_LSB = [0b00011101, 0b01110000, 0b01011010, 0b10001000, 0b00000011];

export const fromAfterFieldInsideByteTestSuite = defineTestSuite({
  name: "from_after_field_inside_byte",
  description: "A varlength length that starts inside a byte, and the bit fields it covers",
  schema: lengthInsideByte("msb_first", { type: "varlength", encoding: "der" }),
  test_type: "Message",
  test_cases: [
    { description: "Three bytes", value: insideByteValue, decoded_value: insideByteOutput, bytes: INSIDE_BYTE_MSB },
  ],
});

export const fromAfterFieldInsideByteFixedTestSuite = defineTestSuite({
  name: "from_after_field_inside_byte_fixed_width",
  description: "A uint8 length that starts inside a byte, and the bit fields it covers",
  schema: lengthInsideByte("msb_first", { type: "uint8" }),
  test_type: "Message",
  test_cases: [
    { description: "Three bytes", value: insideByteValue, decoded_value: insideByteOutput, bytes: INSIDE_BYTE_MSB },
  ],
});

export const fromAfterFieldInsideByteLsbTestSuite = defineTestSuite({
  name: "from_after_field_inside_byte_lsb_first",
  description: "A varlength length that starts inside a byte, least significant bit first",
  schema: lengthInsideByte("lsb_first", { type: "varlength", encoding: "der" }),
  test_type: "Message",
  test_cases: [
    { description: "Three bytes", value: insideByteValue, decoded_value: insideByteOutput, bytes: INSIDE_BYTE_LSB },
  ],
});

export const byteLengthPrefixedInsideByteTestSuite = defineTestSuite({
  name: "byte_length_prefixed_inside_byte",
  description: "Byte lengths that start inside a byte, of an array and of its items, with bit fields in the items",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Item: { sequence: [{ name: "a", type: "bit", size: 3 }, { name: "b", type: "bit", size: 5 }] },
      Message: {
        sequence: [
          { name: "mode", type: "bit", size: 4 },
          { name: "whole", type: "array", kind: "byte_length_prefixed", length_type: "varlength", length_encoding: "der", items: { type: "Item" } },
          { name: "each", type: "array", kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint8", items: { type: "Item" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      // 1001 | 10000000 | 101 00011 | 10000000 | 10000000 | 001 11111, then four bits of padding
      description: "One item in each",
      value: { mode: 9, whole: [{ a: 5, b: 3 }], each: [{ a: 1, b: 31 }] },
      bytes: [0b10011000, 0b00001010, 0b00111000, 0b00001000, 0b00000011, 0b11110000],
    },
  ],
});
