// ABOUTME: Tests arrays of unions that a field of the struct around the array selects
// ABOUTME: Rust tried the variants in order and took the first that decoded, whatever the field said

import { defineTestSuite, type TestCase } from "../../schema/test-schema.js";

const variantTypes = {
  "A": { sequence: [{ name: "a", type: "uint8" }] },
  "B": { sequence: [{ name: "b", type: "uint16" }] },
} as const;

const testCases: TestCase[] = [
  {
    description: "Two items of the first variant",
    value: { kind: 1, items: [{ type: "A", value: { a: 5 } }, { type: "A", value: { a: 6 } }] },
    bytes: [1, 2, 5, 6],
  },
  {
    description: "One item of the second variant",
    value: { kind: 2, items: [{ type: "B", value: { b: 258 } }] },
    bytes: [2, 1, 1, 2],
  },
  {
    description: "A field value without a variant",
    value: undefined,
    bytes: [3, 1, 1, 2],
    should_error: true,
    error_code: "INVALID_VARIANT",
  },
];

export const inlineFieldUnionItemsTestSuite = defineTestSuite({
  name: "field_union_items_inline",
  description: "Array of inline unions selected by a field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...variantTypes,
      "Message": {
        sequence: [
          { name: "kind", type: "uint8" },
          {
            name: "items", type: "array", kind: "length_prefixed", length_type: "uint8",
            items: {
              type: "discriminated_union",
              discriminator: { field: "kind" },
              variants: [
                { when: "value == 1", type: "A" },
                { when: "value == 2", type: "B" },
              ],
            },
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: testCases,
});

export const namedFieldUnionItemsTestSuite = defineTestSuite({
  name: "field_union_items_named",
  description: "Array of a named union selected by a field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...variantTypes,
      "Item": {
        type: "discriminated_union",
        discriminator: { field: "kind" },
        variants: [
          { when: "value == 1", type: "A" },
          { when: "value == 2", type: "B" },
        ],
      },
      "Message": {
        sequence: [
          { name: "kind", type: "uint8" },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Item" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: testCases,
});
