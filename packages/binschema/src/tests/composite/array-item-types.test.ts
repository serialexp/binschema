// ABOUTME: Tests arrays whose items have each of the less common inline types
// ABOUTME: Go took every item that was not in a list of known types for a struct

import { defineTestSuite } from "../../schema/test-schema.js";

export const arrayItemTypesTestSuite = defineTestSuite({
  name: "array_item_types",
  description: "Arrays of varlengths, booleans, byte strings and optionals",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "ids", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "varlength", encoding: "leb128" } },
          { name: "deltas", type: "array", kind: "fixed", length: 2, items: { type: "varlength", encoding: "zigzag" } },
          { name: "flags", type: "array", kind: "fixed", length: 2, items: { type: "bool" } },
          {
            name: "blobs",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "bytes", kind: "length_prefixed", length_type: "uint8" },
          },
          { name: "maybes", type: "array", kind: "eof_terminated", items: { type: "optional", value_type: "uint16" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Every array filled",
      value: { ids: [1, 300], deltas: [-1, 2], flags: [true, false], blobs: [[1, 2], [], [3]], maybes: [5, 0x0102] },
      // 300 = 2 * 128 + 44; zigzag: -1 is 1, 2 is 4
      bytes: [2, 1, 0xac, 0x02, 1, 4, 1, 0, 3, 2, 1, 2, 0, 1, 3, 1, 0, 5, 1, 1, 2],
    },
    {
      description: "Empty where possible",
      value: { ids: [], deltas: [0, 0], flags: [false, true], blobs: [], maybes: [] },
      bytes: [0, 0, 0, 0, 1, 0],
    },
  ],
});
