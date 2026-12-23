// ABOUTME: Optionals whose value is an array, bytes or a choice that is defined in place
// ABOUTME: Also with a length that is a field of the struct around the optional

import { defineTestSuite } from "../../schema/test-schema.js";

export const optionalInlineArraysTestSuite = defineTestSuite({
  name: "optional_inline_arrays",
  description: "Optional arrays and bytes that are defined in place, of several kinds",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Point": { sequence: [{ name: "x", type: "uint8" }, { name: "y", type: "uint8" }] },
      "Message": {
        sequence: [
          { name: "count", type: "uint8" },
          { name: "words", type: "optional", value_type: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } } },
          { name: "points", type: "optional", value_type: { type: "array", kind: "field_referenced", length_field: "count", items: { type: "Point" } } },
          { name: "raw", type: "optional", value_type: { type: "bytes", kind: "field_referenced", length_field: "count" } },
          { name: "ended", type: "optional", value_type: { type: "array", kind: "null_terminated", items: { type: "uint8" } } },
          { name: "after", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "All there",
      value: { count: 2, words: [1, 2], points: [{ x: 3, y: 4 }, { x: 5, y: 6 }], raw: [7, 8], ended: [9], after: 10 },
      bytes: [2, 1, 2, 0, 1, 0, 2, 1, 3, 4, 5, 6, 1, 7, 8, 1, 9, 0, 10],
    },
    {
      description: "None there",
      value: { count: 2, after: 10 },
      bytes: [2, 0, 0, 0, 0, 10],
    },
    {
      description: "There, but empty",
      value: { count: 0, words: [], points: [], raw: [], ended: [], after: 10 },
      bytes: [0, 1, 0, 1, 1, 1, 0, 10],
    },
  ],
});

export const optionalInlineChoiceTestSuite = defineTestSuite({
  name: "optional_inline_choice",
  description: "An optional choice that is defined in place",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Ping": { sequence: [{ name: "kind", type: "uint8", const: 1 }, { name: "id", type: "uint16" }] },
      "Pong": { sequence: [{ name: "kind", type: "uint8", const: 2 }] },
      "Message": {
        sequence: [
          { name: "body", type: "optional", value_type: { type: "choice", choices: [{ type: "Ping" }, { type: "Pong" }] } },
          { name: "after", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "The first", value: { body: { type: "Ping", kind: 1, id: 258 }, after: 9 }, bytes: [1, 1, 1, 2, 9] },
    { description: "The second", value: { body: { type: "Pong", kind: 2 }, after: 9 }, bytes: [1, 2, 9] },
    { description: "None", value: { after: 9 }, bytes: [0, 9] },
  ],
});
