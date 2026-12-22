// ABOUTME: Array items without a type of their own keep their framing and encoding.

import { defineTestSuite } from "../../schema/test-schema.js";

export const inlineItemFramingTestSuite = defineTestSuite({
  name: "inline_item_framing",
  description: "Items that are latin1 strings, and items that are arrays with a prefix or terminator",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          {
            name: "names",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "latin1" },
          },
          {
            name: "groups",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "array", kind: "byte_length_prefixed", length_type: "uint8", items: { type: "uint16" } },
          },
          {
            name: "runs",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "array", kind: "null_terminated", items: { type: "uint8" } },
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "a few of each",
      value: { names: ["é", "ab"], groups: [[1, 2], []], runs: [[5, 6], [7]] },
      bytes: [
        2, 1, 0xe9, 2, 0x61, 0x62,
        2, 4, 0, 1, 0, 2, 0,
        2, 5, 6, 0, 7, 0,
      ],
    },
  ],
});
