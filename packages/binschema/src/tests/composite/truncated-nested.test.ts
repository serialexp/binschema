import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Input that ends after values with their own memory were decoded: strings in
 * another encoding, arrays in arrays, a decompressed region. The Zig harness
 * decodes these with an allocator that reports what is not freed.
 */
export const truncatedNestedTestSuite = defineTestSuite({
  name: "truncated_nested",
  description: "Input that ends after nested arrays and transcoded strings were decoded",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Row": {
        sequence: [
          { name: "label", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf16" },
          { name: "cells", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
        ],
      },
      "Table": {
        sequence: [
          { name: "rows", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Row" } },
          { name: "note", type: "optional", value_type: "Row" },
          { name: "marker", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Table",
  test_cases: [
    {
      description: "Complete",
      value: { rows: [{ label: "a", cells: [1, 2] }], note: { label: "b", cells: [3] }, marker: 9 },
      bytes: [1, 2, 0, 0x61, 2, 0, 1, 0, 2, 1, 2, 0, 0x62, 1, 0, 3, 9],
    },
    {
      description: "Ends in the second row",
      bytes: [2, 2, 0, 0x61, 2, 0, 1, 0, 2, 2, 0, 0x62, 2, 0, 3],
      should_error: true,
      error_code: "INCOMPLETE_DATA",
    },
    {
      description: "Ends in the optional row",
      bytes: [1, 2, 0, 0x61, 2, 0, 1, 0, 2, 1, 2, 0, 0x62, 1, 0],
      should_error: true,
      error_code: "INCOMPLETE_DATA",
    },
    {
      description: "Ends before the marker",
      bytes: [1, 2, 0, 0x61, 2, 0, 1, 0, 2, 1, 2, 0, 0x62, 1, 0, 3],
      should_error: true,
      error_code: "INCOMPLETE_DATA",
    },
  ],
});
