/**
 * Array counts come from the input and cannot be trusted: a few bytes can claim
 * billions of items. Every decoder has to reject a count the rest of the input
 * cannot hold before it reserves memory for it, and has to limit items that take
 * no input at all, which no amount of input bounds.
 */

import { defineTestSuite } from "../../schema/test-schema.js";

const FF = 0xff;

export const untrustedCountUint32TestSuite = defineTestSuite({
  name: "untrusted_count_uint32",
  description: "uint32 count of single-byte items",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint32", items: { type: "int8" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "Exactly as many items as the input holds", value: { items: [1, -1] }, bytes: [0, 0, 0, 2, 1, FF] },
    { description: "One item too many", value: { items: [] }, bytes: [0, 0, 0, 3, 1, 2], should_error: true, error_code: "INCOMPLETE_DATA" },
    { description: "Largest count", value: { items: [] }, bytes: [FF, FF, FF, FF, 1, 2], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountUint64TestSuite = defineTestSuite({
  name: "untrusted_count_uint64",
  description: "uint64 count: must not go negative or wrap when multiplied by the item size",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint64", items: { type: "uint32" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "One item", value: { items: [7] }, bytes: [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 7] },
    { description: "Largest count", value: { items: [] }, bytes: [FF, FF, FF, FF, FF, FF, FF, FF, 0, 0, 0, 7], should_error: true, error_code: "INCOMPLETE_DATA" },
    { description: "Count with only the sign bit set", value: { items: [] }, bytes: [0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7], should_error: true, error_code: "INCOMPLETE_DATA" },
    // 0x4000000000000001 * 4 bytes is 4 in 64-bit arithmetic
    { description: "Count whose byte size wraps to one item", value: { items: [] }, bytes: [0x40, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 7], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountVarlengthTestSuite = defineTestSuite({
  name: "untrusted_count_varlength",
  description: "LEB128 count of struct items",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Entry": { sequence: [{ name: "id", type: "uint16" }, { name: "flag", type: "uint8" }] },
      "Container": {
        sequence: [
          { name: "items", type: "array", kind: "length_prefixed", length_type: "varlength", length_encoding: "leb128", items: { type: "Entry" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "One item", value: { items: [{ id: 0x0102, flag: 3 }] }, bytes: [1, 1, 2, 3] },
    { description: "0x7FFFFFFF items", value: { items: [] }, bytes: [FF, FF, FF, FF, 0x07, 1, 2, 3], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountBitsTestSuite = defineTestSuite({
  name: "untrusted_count_bits",
  description: "Items smaller than a byte: more of them than bytes left is fine",
  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      "Container": {
        sequence: [
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "bit", size: 3 } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    // 001 010 011 100 101 + one padding bit
    { description: "Five 3-bit items in two bytes", value: { items: [1, 2, 3, 4, 5] }, bytes: [5, 0x29, 0xca] },
    { description: "A sixth does not fit", value: { items: [] }, bytes: [6, 0x29, 0xca], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountSignedFieldTestSuite = defineTestSuite({
  name: "untrusted_count_signed_field",
  description: "The count is a signed field, so it can be negative",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          { name: "count", type: "int32" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint16" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "One item", value: { count: 1, items: [0x0102] }, bytes: [0, 0, 0, 1, 1, 2] },
    { description: "Negative count", value: { count: 0, items: [] }, bytes: [FF, FF, FF, FF, 1, 2], should_error: true, error_code: "INVALID_VALUE" },
    { description: "Largest positive count", value: { count: 0, items: [] }, bytes: [0x7f, FF, FF, FF, 1, 2], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountComputedTestSuite = defineTestSuite({
  name: "untrusted_count_computed",
  description: "The count is the product of two fields",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Grid": {
        sequence: [
          { name: "width", type: "uint16" },
          { name: "height", type: "uint16" },
          { name: "cells", type: "array", kind: "computed_count", count_expr: "width * height", items: { type: "uint16" } },
        ],
      },
    },
  },
  test_type: "Grid",
  test_cases: [
    { description: "2x1", value: { width: 2, height: 1, cells: [3, 4] }, bytes: [0, 2, 0, 1, 0, 3, 0, 4] },
    { description: "65535x65535", value: { width: 0, height: 0, cells: [] }, bytes: [FF, FF, FF, FF, 0, 3], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountPackedTestSuite = defineTestSuite({
  name: "untrusted_count_packed",
  description: "Escaped count in a Thrift packed collection header",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          { name: "items", type: "array", kind: "packed_count", element_type_tag: 5, items: { type: "uint16" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "One item", value: { items: [0x0102] }, bytes: [0x15, 1, 2] },
    { description: "0x7FFFFFFF items", value: { items: [] }, bytes: [0xf5, FF, FF, FF, FF, 0x07, 1, 2], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountNestedTestSuite = defineTestSuite({
  name: "untrusted_count_nested",
  description: "Both counts of a nested array are untrusted",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          {
            name: "rows",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint32",
            items: { type: "array", kind: "length_prefixed", length_type: "uint32", items: { type: "uint16" } },
          },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "One row of one", value: { rows: [[0x0102]] }, bytes: [0, 0, 0, 1, 0, 0, 0, 1, 1, 2] },
    { description: "Outer count too large", value: { rows: [] }, bytes: [FF, FF, FF, FF, 0, 0, 0, 1, 1, 2], should_error: true, error_code: "INCOMPLETE_DATA" },
    { description: "Inner count too large", value: { rows: [] }, bytes: [0, 0, 0, 1, FF, FF, FF, FF, 1, 2], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountPrefixedItemsTestSuite = defineTestSuite({
  name: "untrusted_count_prefixed_items",
  description: "Count of items that each carry a length prefix",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Entry": { sequence: [{ name: "id", type: "uint8" }] },
      "Container": {
        sequence: [
          { name: "items", type: "array", kind: "length_prefixed_items", length_type: "uint32", item_length_type: "uint16", items: { type: "Entry" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "One item", value: { items: [{ id: 9 }] }, bytes: [0, 0, 0, 1, 0, 1, 9] },
    { description: "Largest count", value: { items: [] }, bytes: [FF, FF, FF, FF, 0, 1, 9], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountUtf16TestSuite = defineTestSuite({
  name: "untrusted_count_utf16",
  description: "Byte length of a UTF-16 string",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          { name: "text", type: "string", kind: "length_prefixed", length_type: "uint32", encoding: "utf16" },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "One code unit", value: { text: "A" }, bytes: [0, 0, 0, 2, 0, 0x41] },
    { description: "Largest even length", value: { text: "" }, bytes: [FF, FF, FF, 0xfe, 0, 0x41], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const untrustedCountOptionalBytesTestSuite = defineTestSuite({
  name: "untrusted_count_optional_bytes",
  description: "Length of bytes inside an optional",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          { name: "data", type: "optional", value_type: { type: "bytes", kind: "length_prefixed", length_type: "uint32" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "Two bytes", value: { data: [1, 2] }, bytes: [1, 0, 0, 0, 2, 1, 2] },
    { description: "Largest length", value: {}, bytes: [1, FF, FF, FF, FF, 1, 2], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const zeroWidthItemsTestSuite = defineTestSuite({
  name: "zero_width_items",
  description: "Items that take no input: a count is only limited by the decoder's budget",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Empty": { sequence: [] },
      "Container": {
        sequence: [
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint32", items: { type: "Empty" } },
          { name: "marker", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "Three items", value: { items: [{}, {}, {}], marker: 0xee }, bytes: [0, 0, 0, 3, 0xee] },
    { description: "Largest count", value: { items: [], marker: 0 }, bytes: [FF, FF, FF, FF, 0xee], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const zeroWidthNestedItemsTestSuite = defineTestSuite({
  name: "zero_width_nested_items",
  description: "The budget is per decoder, not per array",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Empty": { sequence: [] },
      "Container": {
        sequence: [
          {
            name: "rows",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "array", kind: "length_prefixed", length_type: "uint32", items: { type: "Empty" } },
          },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "Rows of two and one", value: { rows: [[{}, {}], [{}]] }, bytes: [2, 0, 0, 0, 2, 0, 0, 0, 1] },
    // 0x9C40 = 40000 per row, 80000 in all
    { description: "Two rows that only together exceed it", value: { rows: [] }, bytes: [2, 0, 0, 0x9c, 0x40, 0, 0, 0x9c, 0x40], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const zeroWidthReferencedItemsTestSuite = defineTestSuite({
  name: "zero_width_referenced_items",
  description: "Zero-width items counted by another field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Empty": { sequence: [] },
      "Container": {
        sequence: [
          { name: "count", type: "int32" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "count", items: { type: "Empty" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "Two items", value: { count: 2, items: [{}, {}] }, bytes: [0, 0, 0, 2] },
    { description: "Largest positive count", value: { count: 0, items: [] }, bytes: [0x7f, FF, FF, FF], should_error: true, error_code: "INVALID_VALUE" },
    { description: "Negative count", value: { count: 0, items: [] }, bytes: [FF, FF, FF, FF], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const zeroWidthEofItemsTestSuite = defineTestSuite({
  name: "zero_width_eof_items",
  description: "Zero-width items never reach the end of the input",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Empty": { sequence: [] },
      "Container": {
        sequence: [
          { name: "items", type: "array", kind: "eof_terminated", items: { type: "Empty" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    { description: "No input, no items", value: { items: [] }, bytes: [] },
    { description: "One byte that no item takes", value: { items: [] }, bytes: [1], should_error: true, error_code: "INVALID_VALUE" },
  ],
});
