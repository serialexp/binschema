// ABOUTME: Fixed-length arrays and bytes that hold another number of items than their type says
// ABOUTME: Written as they are, the decoder would take the next field for an item, or an item for the next field

import { defineTestSuite } from "../../schema/test-schema.js";

const FITTING = {
  raw: [1, 2],
  numbers: [3, 4],
  points: [{ x: 5 }, { x: 6 }],
  named: [7, 8],
  blob: [9, 10],
  rows: [[11, 12]],
  maybe: [13, 14],
  perhaps: [15, 16],
  steps: [17, 19],
  end: 255,
};

export const fixedLengthMismatchTestSuite = defineTestSuite({
  name: "fixed_length_mismatch",
  description: "Encoding a fixed-length value with too few or too many items",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Point: { sequence: [{ name: "x", type: "uint8" }] },
      Numbers: { type: "array", kind: "fixed", length: 2, items: { type: "uint8" } },
      Blob: { type: "bytes", kind: "fixed", length: 2 },
      Message: {
        sequence: [
          { name: "raw", type: "bytes", kind: "fixed", length: 2 },
          { name: "numbers", type: "array", kind: "fixed", length: 2, items: { type: "uint16" } },
          { name: "points", type: "array", kind: "fixed", length: 2, items: { type: "Point" } },
          { name: "named", type: "Numbers" },
          { name: "blob", type: "Blob" },
          {
            name: "rows",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "array", kind: "fixed", length: 2, items: { type: "uint8" } },
          },
          { name: "maybe", type: "optional", value_type: { type: "bytes", kind: "fixed", length: 2 } },
          { name: "perhaps", type: "optional", value_type: { type: "array", kind: "fixed", length: 2, items: { type: "uint8" } } },
          { name: "steps", type: "array", kind: "fixed", length: 2, items: { type: "uint8" }, transform: "delta" },
          { name: "end", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "as many as they should have",
      value: FITTING,
      bytes: [1, 2, 0, 3, 0, 4, 5, 6, 7, 8, 9, 10, 1, 11, 12, 1, 13, 14, 1, 15, 16, 17, 2, 255],
    },
    ...[
      { description: "bytes", few: { raw: [1] }, many: { raw: [1, 2, 3] } },
      { description: "an array of numbers", few: { numbers: [] }, many: { numbers: [3, 4, 5] } },
      { description: "an array of structs", few: { points: [{ x: 5 }] }, many: { points: [{ x: 5 }, { x: 6 }, { x: 7 }] } },
      { description: "a named array", few: { named: [7] }, many: { named: [7, 8, 9] } },
      { description: "named bytes", few: { blob: [] }, many: { blob: [9, 10, 11] } },
      { description: "an array in an array", few: { rows: [[11, 12], [13]] }, many: { rows: [[11, 12, 13]] } },
      { description: "optional bytes", few: { maybe: [13] }, many: { maybe: [13, 14, 15] } },
      { description: "an optional array", few: { perhaps: [15] }, many: { perhaps: [15, 16, 17] } },
      { description: "an array of differences", few: { steps: [17] }, many: { steps: [17, 19, 21] } },
    ].flatMap(({ description, few, many }) => [
      { description: `${description}: too few`, value: { ...FITTING, ...few }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" as const, error_message: "must have exactly 2" },
      { description: `${description}: too many`, value: { ...FITTING, ...many }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" as const, error_message: "must have exactly 2" },
    ]),
  ],
});
