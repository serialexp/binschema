// ABOUTME: A length that the caller states, because it cannot be computed, has to be that of the data
// ABOUTME: An encoder fails on one that is not, since no decoder would read the message as it was meant

import { defineTestSuite } from "../../schema/test-schema.js";

const config = { endianness: "big_endian" } as const;
const contradicts = (description: string, value: unknown) =>
  ({ description, value, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" as const });

export const statedLengthSharedTestSuite = defineTestSuite({
  name: "stated_length_shared",
  description: "Two arrays with one count, of which one is only there under a condition",
  schema: {
    config,
    types: {
      "Message": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "count", type: "uint8" },
          { name: "small", type: "bytes", kind: "field_referenced", length_field: "count" },
          { name: "large", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint16" }, conditional: "tag == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Both have as many", value: { tag: 1, count: 2, small: [3, 4], large: [5, 6] }, bytes: [1, 2, 3, 4, 0, 5, 0, 6] },
    { description: "Only one is there", value: { tag: 0, count: 1, small: [3] }, bytes: [0, 1, 3] },
    contradicts("The first has one more", { tag: 1, count: 2, small: [3, 4, 5], large: [5, 6] }),
    contradicts("The second has one less", { tag: 1, count: 2, small: [3, 4], large: [5] }),
  ],
});

export const statedLengthTextTestSuite = defineTestSuite({
  name: "stated_length_text",
  description: "The length of a text, which a condition depends on, is in bytes",
  schema: {
    config,
    types: {
      "Message": {
        sequence: [
          { name: "size", type: "uint16" },
          { name: "text", type: "string", kind: "field_referenced", length_field: "size", encoding: "utf8" },
          { name: "end", type: "uint8", conditional: "size > 2" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "One character of two bytes", value: { size: 2, text: "é" }, bytes: [0, 2, 0xc3, 0xa9] },
    { description: "Three bytes", value: { size: 3, text: "abc", end: 9 }, bytes: [0, 3, 0x61, 0x62, 0x63, 9] },
    contradicts("The number of characters", { size: 1, text: "é" }),
    contradicts("Too long", { size: 3, text: "ab", end: 9 }),
  ],
});

export const statedLengthBudgetTestSuite = defineTestSuite({
  name: "stated_length_budget",
  description: "A byte budget that a condition depends on",
  schema: {
    config,
    types: {
      "Word": { sequence: [{ name: "word", type: "uint16" }] },
      "Rest": { sequence: [{ name: "rest", type: "bytes", kind: "eof_terminated" }] },
      "Message": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "size", type: "uint8" },
          {
            name: "body", type: "discriminated_union", discriminator: { field: "tag" }, byte_budget: { field: "size" },
            variants: [{ when: "value == 1", type: "Word" }, { when: "value == 2", type: "Rest" }],
          },
          { name: "end", type: "uint8", conditional: "size > 0" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Two bytes", value: { tag: 1, size: 2, body: { type: "Word", value: { word: 0x0304 } }, end: 5 }, bytes: [1, 2, 3, 4, 5] },
    { description: "Nothing", value: { tag: 2, size: 0, body: { type: "Rest", value: { rest: [] } } }, bytes: [2, 0] },
    contradicts("The variant takes less", { tag: 1, size: 3, body: { type: "Word", value: { word: 0x0304 } }, end: 5 }),
    contradicts("The variant takes more", { tag: 2, size: 1, body: { type: "Rest", value: { rest: [3, 4] } }, end: 5 }),
  ],
});

export const statedLengthMeasuredTestSuite = defineTestSuite({
  name: "stated_length_measured",
  description: "A byte budget in a struct that is measured for a length in front of it, of a variant that needs that struct",
  schema: {
    config,
    types: {
      "Tail": { sequence: [{ name: "a", type: "uint16" }, { name: "b", type: "uint8" }] },
      "Part": { sequence: [{ name: "tail_size", type: "uint8", computed: { type: "length_of", target: "../tail" } }, { name: "data", type: "uint16" }] },
      "Inner": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "room", type: "uint8" },
          {
            name: "body", type: "discriminated_union", discriminator: { field: "tag" }, byte_budget: { field: "room" },
            variants: [{ when: "value == 1", type: "Part" }, { when: "value == 2", type: "Tail" }],
          },
          { name: "extra", type: "uint8", conditional: "room > 3" },
          { name: "tail", type: "Tail" },
        ],
      },
      "Message": { sequence: [{ name: "size", type: "uint8", computed: { type: "length_of", target: "inner" } }, { name: "inner", type: "Inner" }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Three bytes",
      value: { inner: { tag: 1, room: 3, body: { type: "Part", value: { data: 0x0102 } }, tail: { a: 9, b: 8 } } },
      decoded_value: { size: 8, inner: { tag: 1, room: 3, body: { type: "Part", value: { tail_size: 3, data: 0x0102 } }, tail: { a: 9, b: 8 } } },
      bytes: [8, 1, 3, 3, 1, 2, 0, 9, 8],
    },
    contradicts("Room for one more", { inner: { tag: 1, room: 4, body: { type: "Part", value: { data: 0x0102 } }, extra: 7, tail: { a: 9, b: 8 } } }),
  ],
});

export const statedLengthHeaderTestSuite = defineTestSuite({
  name: "stated_length_header",
  description: "Counts in a header struct that a message has two of",
  schema: {
    config,
    types: {
      "Header": { sequence: [{ name: "count", type: "uint8" }] },
      "Message": {
        sequence: [
          { name: "first", type: "Header" },
          { name: "second", type: "Header" },
          { name: "ones", type: "bytes", kind: "field_referenced", length_field: "first.count" },
          { name: "twos", type: "bytes", kind: "field_referenced", length_field: "second.count" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "One and two", value: { first: { count: 1 }, second: { count: 2 }, ones: [7], twos: [8, 9] }, bytes: [1, 2, 7, 8, 9] },
    contradicts("The other way around", { first: { count: 2 }, second: { count: 1 }, ones: [7], twos: [8, 9] }),
  ],
});

export const statedLengthSignedTestSuite = defineTestSuite({
  name: "stated_length_signed",
  description: "A count of a type that can be negative",
  schema: {
    config,
    types: {
      "Message": {
        sequence: [
          { name: "count", type: "int32" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "One item", value: { count: 1, items: [7] }, bytes: [0, 0, 0, 1, 7] },
    contradicts("Two items", { count: 1, items: [7, 8] }),
    contradicts("A negative count", { count: -1, items: [] }),
  ],
});

export const statedLengthExpressionTestSuite = defineTestSuite({
  name: "stated_length_expression",
  description: "An array with as many items as an expression says",
  schema: {
    config,
    types: {
      "Message": {
        sequence: [
          { name: "width", type: "uint8" },
          { name: "height", type: "uint8" },
          { name: "cells", type: "array", kind: "computed_count", count_expr: "width * height", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Two by one", value: { width: 2, height: 1, cells: [3, 4] }, bytes: [2, 1, 3, 4] },
    contradicts("One cell is missing", { width: 2, height: 2, cells: [3, 4, 5] }),
  ],
});
