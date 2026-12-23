// ABOUTME: Tests named types that are a plain number, used where a schema needs the number
// ABOUTME: The MIDI example's lengths have such a type; Go and Rust wrapped it and did not compile

import { defineTestSuite } from "../../schema/test-schema.js";

export const numericAliasReferencesTestSuite = defineTestSuite({
  name: "numeric_alias_references",
  description: "Lengths, counts and conditions that refer to fields of a named numeric type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Count: { type: "uint8" },
      Size: { type: "uint16" },
      Vlq: { type: "varlength", encoding: "vlq" },
      Message: {
        sequence: [
          { name: "count", type: "Count" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint16" } },
          { name: "size", type: "Size" },
          { name: "text", type: "string", kind: "field_referenced", length_field: "size", encoding: "ascii" },
          { name: "length", type: "Vlq" },
          { name: "data", type: "bytes", kind: "field_referenced", length_field: "length" },
          { name: "extra", type: "uint8", conditional: "count == 2 && length > 2" },
          { name: "tail", type: "array", kind: "computed_count", count_expr: "length - count", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Condition holds",
      value: { count: 2, items: [0x0102, 0x0304], size: 3, text: "abc", length: 3, data: [7, 8, 9], extra: 5, tail: [6] },
      bytes: [2, 1, 2, 3, 4, 0, 3, 0x61, 0x62, 0x63, 3, 7, 8, 9, 5, 6],
    },
    {
      description: "Condition does not hold, length of two bytes on the wire",
      value: { count: 127, items: Array(127).fill(0x0101), size: 0, text: "", length: 128, data: Array(128).fill(4), tail: [1] },
      bytes: [127, ...Array(254).fill(1), 0, 0, 0x81, 0x00, ...Array(128).fill(4), 1],
    },
  ],
});

export const numericAliasNestedTestSuite = defineTestSuite({
  name: "numeric_alias_nested",
  description: "The same numbers inside a header struct, and in a union tag",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Count: { type: "uint8" },
      Vlq: { type: "varlength", encoding: "vlq" },
      Header: { sequence: [{ name: "kind", type: "Count" }, { name: "length", type: "Vlq" }] },
      A: { sequence: [{ name: "a", type: "Count" }] },
      B: { sequence: [{ name: "b", type: "uint16" }] },
      Message: {
        sequence: [
          { name: "header", type: "Header" },
          { name: "data", type: "bytes", kind: "field_referenced", length_field: "header.length" },
          { name: "tag", type: "Count" },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { field: "tag" },
            variants: [
              { when: "value == 1", type: "A" },
              { when: "value == 2", type: "B" },
            ],
          },
          { name: "last", type: "uint8", conditional: "header.kind == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "First variant, condition holds",
      value: { header: { kind: 1, length: 2 }, data: [3, 4], tag: 1, body: { type: "A", value: { a: 5 } }, last: 6 },
      bytes: [1, 2, 3, 4, 1, 5, 6],
    },
    {
      description: "Second variant, condition does not hold",
      value: { header: { kind: 0, length: 0 }, data: [], tag: 2, body: { type: "B", value: { b: 0x0506 } } },
      bytes: [0, 0, 2, 5, 6],
    },
  ],
});

export const numericAliasItemsTestSuite = defineTestSuite({
  name: "numeric_alias_items",
  description: "Arrays, optionals and unions of a named numeric type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Size: { type: "uint16" },
      Vlq: { type: "varlength", encoding: "vlq" },
      Message: {
        sequence: [
          { name: "sizes", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Size" } },
          { name: "vlqs", type: "array", kind: "fixed", length: 2, items: { type: "Vlq" } },
          { name: "maybe", type: "optional", value_type: "Size" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Everything present",
      value: { sizes: [1, 0x0203], vlqs: [5, 200], maybe: 7 },
      bytes: [2, 0, 1, 2, 3, 5, 0x81, 0x48, 1, 0, 7],
    },
    {
      description: "Nothing optional",
      value: { sizes: [], vlqs: [0, 0] },
      bytes: [0, 0, 0, 0],
    },
  ],
});

export const numericAliasComputedTestSuite = defineTestSuite({
  name: "numeric_alias_computed",
  description: "Computed length, count and position with a named numeric type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Count: { type: "uint8" },
      Offset: { type: "Size" },
      Size: { type: "uint16" },
      Vlq: { type: "varlength", encoding: "vlq" },
      Message: {
        sequence: [
          { name: "length", type: "Vlq", computed: { type: "length_of", target: "text" } },
          { name: "count", type: "Count", computed: { type: "count_of", target: "items" } },
          { name: "at", type: "Offset", computed: { type: "position_of", target: "items" } },
          { name: "text", type: "string", kind: "field_referenced", length_field: "length", encoding: "ascii" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Length of one byte",
      value: { text: "abc", items: [7, 8] },
      decoded_value: { length: 3, count: 2, at: 7, text: "abc", items: [7, 8] },
      bytes: [3, 2, 0, 7, 0x61, 0x62, 0x63, 7, 8],
    },
    {
      description: "Length of two bytes",
      value: { text: "a".repeat(200), items: [9] },
      decoded_value: { length: 200, count: 1, at: 205, text: "a".repeat(200), items: [9] },
      bytes: [0x81, 0x48, 1, 0, 205, ...Array(200).fill(0x61), 9],
    },
  ],
});

export const numericAliasChecksumTestSuite = defineTestSuite({
  name: "numeric_alias_checksum",
  description: "Computed checksum and field ids with a named numeric type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Crc: { type: "uint32" },
      FieldId: { type: "varlength", encoding: "vlq" },
      Message: {
        sequence: [
          { name: "first", type: "FieldId", computed: { type: "field_id_delta", id: 5 } },
          { name: "data", type: "array", kind: "fixed", length: 9, items: { type: "uint8" } },
          { name: "second", type: "FieldId", computed: { type: "field_id_delta", id: 300 } },
          { name: "crc", type: "Crc", computed: { type: "crc32_of", target: "data" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      // The CRC-32 of "123456789" is its published check value; 300 - 5 = 2 * 128 + 39
      description: "Check value",
      value: { data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] },
      decoded_value: { first: 5, data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39], second: 300, crc: 0xcbf43926 },
      bytes: [5, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x82, 0x27, 0xcb, 0xf4, 0x39, 0x26],
    },
  ],
});
