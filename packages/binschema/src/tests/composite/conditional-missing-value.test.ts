// ABOUTME: Tests conditional fields whose condition holds while the value is missing
// ABOUTME: Bytes without the field would not decode, so encoding has to fail

import { defineTestSuite } from "../../schema/test-schema.js";

const conditionalTypes: any = {
  Point: { sequence: [{ name: "x", type: "uint8" }, { name: "y", type: "uint8" }] },
};

/** A struct that has `field` when its flag is 1. */
function withFlag(field: any): any {
  return {
    sequence: [
      { name: "flag", type: "uint8" },
      { name: "value", ...field, conditional: "flag == 1" },
      { name: "after", type: "uint8" },
    ],
  };
}

const missing = { description: "Condition holds, value missing", value: { flag: 1, after: 9 }, should_error_on_encode: true, error_code: "INVALID_VALUE", needs_absent_value: true, error_message: "Field 'value' is required when flag == 1", bytes: [] };
const absent = { description: "Condition does not hold", value: { flag: 0, after: 9 }, bytes: [0, 9] };

export const conditionalMissingNumberTestSuite = defineTestSuite({
  name: "conditional_missing_number",
  description: "A conditional number without a value",
  schema: { config: { endianness: "big_endian" }, types: { Message: withFlag({ type: "uint16" }) } },
  test_type: "Message",
  test_cases: [{ description: "Present", value: { flag: 1, value: 0, after: 9 }, bytes: [1, 0, 0, 9] }, absent, missing],
});

export const conditionalMissingStructTestSuite = defineTestSuite({
  name: "conditional_missing_struct",
  description: "A conditional struct without a value",
  schema: { config: { endianness: "big_endian" }, types: { ...conditionalTypes, Message: withFlag({ type: "Point" }) } },
  test_type: "Message",
  test_cases: [{ description: "Present", value: { flag: 1, value: { x: 2, y: 3 }, after: 9 }, bytes: [1, 2, 3, 9] }, absent, missing],
});

export const conditionalMissingStringTestSuite = defineTestSuite({
  name: "conditional_missing_string",
  description: "A conditional string without a value, next to one that is empty",
  schema: {
    config: { endianness: "big_endian" },
    types: { Message: withFlag({ type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" }) },
  },
  test_type: "Message",
  test_cases: [{ description: "Empty", value: { flag: 1, value: "", after: 9 }, bytes: [1, 0, 9] }, absent, missing],
});

export const conditionalMissingNestedTestSuite = defineTestSuite({
  name: "conditional_missing_nested",
  description: "A conditional value that is missing in an item of an array",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Item: withFlag({ type: "uint8" }),
      Message: { sequence: [{ name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Item" } }] },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Both kinds", value: { items: [{ flag: 1, value: 4, after: 5 }, { flag: 0, after: 6 }] }, bytes: [2, 1, 4, 5, 0, 6] },
    { description: "Missing in the second", value: { items: [{ flag: 0, after: 6 }, { flag: 1, after: 5 }] }, should_error_on_encode: true, error_code: "INVALID_VALUE", needs_absent_value: true, bytes: [] },
  ],
});

export const conditionalOptionalTestSuite = defineTestSuite({
  name: "conditional_optional",
  description: "A field that is conditional and optional: without a value it still has its marker",
  schema: { config: { endianness: "big_endian" }, types: { Message: withFlag({ type: "optional", value_type: "uint16" }) } },
  test_type: "Message",
  test_cases: [
    { description: "Condition holds, value there", value: { flag: 1, value: 258, after: 9 }, bytes: [1, 1, 1, 2, 9] },
    { description: "Condition holds, no value", value: { flag: 1, after: 9 }, bytes: [1, 0, 9] },
    { description: "Condition does not hold", value: { flag: 0, after: 9 }, bytes: [0, 9] },
  ],
});

export const conditionalOptionalStructTestSuite = defineTestSuite({
  name: "conditional_optional_struct",
  description: "A conditional and optional struct, with a presence bit",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...conditionalTypes,
      Message: {
        sequence: [
          { name: "flag", type: "uint8" },
          { name: "value", type: "optional", value_type: "Point", presence_type: "bit", conditional: "flag == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Condition holds, no value", value: { flag: 1 }, bytes: [1, 0] },
    { description: "Condition does not hold", value: { flag: 0 }, bytes: [0] },
  ],
});

export const conditionalPaddingTestSuite = defineTestSuite({
  name: "conditional_padding",
  description: "Padding that is only there when a condition holds",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "flag", type: "uint8" },
          { name: "pad", type: "padding", align_to: 4, conditional: "flag == 1" },
          { name: "after", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Condition holds", value: { flag: 1, after: 9 }, bytes: [1, 0, 0, 0, 9] },
    { description: "Condition does not hold", value: { flag: 0, after: 9 }, bytes: [0, 9] },
  ],
});

export const conditionalOptionalUsesTestSuite = defineTestSuite({
  name: "conditional_optional_uses",
  description: "Conditional optionals of a struct with a computed field, and one that another condition reads",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Blob: {
        sequence: [
          { name: "size", type: "uint8", computed: { type: "length_of", target: "data" } },
          { name: "data", type: "array", kind: "field_referenced", length_field: "size", items: { type: "uint8" } },
        ],
      },
      Message: {
        sequence: [
          { name: "flag", type: "uint8" },
          { name: "blob", type: "optional", value_type: "Blob", conditional: "flag == 1" },
          { name: "level", type: "optional", value_type: "uint8", conditional: "flag == 1" },
          { name: "extra", type: "uint8", conditional: "level == 5" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "All there",
      value: { flag: 1, blob: { data: [7, 8] }, level: 5, extra: 6 },
      decoded_value: { flag: 1, blob: { size: 2, data: [7, 8] }, level: 5, extra: 6 },
      bytes: [1, 1, 2, 7, 8, 1, 5, 6],
    },
    { description: "Another level", value: { flag: 1, level: 4 }, bytes: [1, 0, 1, 4] },
    { description: "Condition holds, no values", value: { flag: 1 }, bytes: [1, 0, 0] },
    { description: "Condition does not hold", value: { flag: 0 }, bytes: [0] },
  ],
});

export const conditionalOptionalRecursiveTestSuite = defineTestSuite({
  name: "conditional_optional_recursive",
  description: "A conditional optional of its own type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Node: {
        sequence: [
          { name: "flag", type: "uint8" },
          { name: "next", type: "optional", value_type: "Node", conditional: "flag == 1" },
        ],
      },
    },
  },
  test_type: "Node",
  test_cases: [
    { description: "Two levels", value: { flag: 1, next: { flag: 1 } }, bytes: [1, 1, 1, 0] },
    { description: "Ends at a condition", value: { flag: 1, next: { flag: 0 } }, bytes: [1, 1, 0] },
  ],
});
