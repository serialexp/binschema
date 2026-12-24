// ABOUTME: A field that another one takes its length from is computed, without saying so in the schema
// ABOUTME: Counts of items, bytes of text and unions, and lengths in a header; and which ones stay a value of the caller

import type { BinarySchema } from "../../schema/binary-schema.js";
import { impliedLengths } from "../../schema/implied-lengths.js";
import { defineTestSuite } from "../../schema/test-schema.js";
import { runChecks } from "../../test-runner/checks.js";

const config = { endianness: "big_endian" } as const;

export const impliedLengthsTestSuite = defineTestSuite({
  name: "implied_lengths",
  description: "Lengths of an array, a text and bytes in the same struct",
  schema: {
    config,
    types: {
      "Message": {
        sequence: [
          { name: "count", type: "uint8" },
          { name: "text_size", type: "uint16" },
          { name: "blob_size", type: "varlength", encoding: "leb128" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint16" } },
          { name: "text", type: "string", kind: "field_referenced", length_field: "text_size", encoding: "utf16" },
          { name: "blob", type: "bytes", kind: "field_referenced", length_field: "blob_size" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Items count, text and blob have their size in bytes",
      value: { items: [7, 8, 9], text: "hé", blob: [5] },
      decoded_value: { count: 3, text_size: 4, blob_size: 1, items: [7, 8, 9], text: "hé", blob: [5] },
      bytes: [3, 0, 4, 1, 0, 7, 0, 8, 0, 9, 0, 0x68, 0, 0xe9, 5],
    },
    {
      description: "Nothing of any",
      value: { items: [], text: "", blob: [] },
      decoded_value: { count: 0, text_size: 0, blob_size: 0, items: [], text: "", blob: [] },
      bytes: [0, 0, 0, 0],
    },
    {
      description: "A count is not for the caller to give",
      value: { count: 3, items: [7, 8, 9], text: "", blob: [] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "More items than the count can hold",
      value: { items: new Array(256).fill(0), text: "", blob: [] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const impliedByteBudgetTestSuite = defineTestSuite({
  name: "implied_byte_budget",
  description: "The byte budget of a union is the size of its variant",
  schema: {
    config,
    types: {
      "One": { sequence: [{ name: "value", type: "uint8" }] },
      "Many": { sequence: [{ name: "count", type: "uint8" }, { name: "values", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint8" } }] },
      "Message": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "size", type: "uint16" },
          {
            name: "body", type: "discriminated_union", discriminator: { field: "tag" }, byte_budget: { field: "size" },
            variants: [{ when: "value == 1", type: "One" }, { when: "value == 2", type: "Many" }],
          },
          { name: "end", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "One byte",
      value: { tag: 1, body: { type: "One", value: { value: 9 } }, end: 0xff },
      decoded_value: { tag: 1, size: 1, body: { type: "One", value: { value: 9 } }, end: 0xff },
      bytes: [1, 0, 1, 9, 0xff],
    },
    {
      description: "A variant with a count of its own",
      value: { tag: 2, body: { type: "Many", value: { values: [4, 5] } }, end: 0xff },
      decoded_value: { tag: 2, size: 3, body: { type: "Many", value: { count: 2, values: [4, 5] } }, end: 0xff },
      bytes: [2, 0, 3, 2, 4, 5, 0xff],
    },
  ],
});

export const impliedHeaderLengthsTestSuite = defineTestSuite({
  name: "implied_header_lengths",
  description: "Lengths in a header, one struct deeper than what they measure",
  schema: {
    config,
    types: {
      "Sizes": { sequence: [{ name: "name", type: "uint8" }, { name: "items", type: "uint8" }] },
      "Header": { sequence: [{ name: "version", type: "uint8" }, { name: "sizes", type: "Sizes" }] },
      "Message": {
        sequence: [
          { name: "header", type: "Header" },
          { name: "name", type: "string", kind: "field_referenced", length_field: "header.sizes.name", encoding: "utf8" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "header.sizes.items", items: { type: "uint16" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Bytes of the name, number of items",
      value: { header: { version: 1, sizes: {} }, name: "é", items: [7] },
      decoded_value: { header: { version: 1, sizes: { name: 2, items: 1 } }, name: "é", items: [7] },
      bytes: [1, 2, 1, 0xc3, 0xa9, 0, 7],
    },
  ],
});

export const impliedLengthConditionalTestSuite = defineTestSuite({
  name: "implied_length_conditional",
  description: "The length and the text share a condition",
  schema: {
    config,
    types: {
      "Message": {
        sequence: [
          { name: "has_note", type: "uint8" },
          { name: "size", type: "uint8", conditional: "has_note == 1" },
          { name: "note", type: "string", kind: "field_referenced", length_field: "size", encoding: "utf8", conditional: "has_note == 1" },
          { name: "end", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "With a note", value: { has_note: 1, note: "abc", end: 9 }, decoded_value: { has_note: 1, size: 3, note: "abc", end: 9 }, bytes: [1, 3, 0x61, 0x62, 0x63, 9] },
    { description: "Without", value: { has_note: 0, end: 9 }, bytes: [0, 9] },
  ],
});

export const impliedLengthsInVariantsTestSuite = defineTestSuite({
  name: "implied_lengths_in_variants",
  description: "Variants with a count of their own, in unions that are conditional, in an array, or hold the struct itself",
  schema: {
    config,
    types: {
      "Leaf": { sequence: [{ name: "count", type: "uint8" }, { name: "values", type: "bytes", kind: "field_referenced", length_field: "count" }] },
      "Node": {
        sequence: [
          { name: "size", type: "uint8" },
          { name: "name", type: "string", kind: "field_referenced", length_field: "size", encoding: "utf8" },
          { name: "tag", type: "uint8" },
          {
            name: "child", type: "discriminated_union", discriminator: { field: "tag" }, conditional: "tag != 0",
            variants: [{ when: "value == 1", type: "Leaf" }, { when: "value == 2", type: "Node" }],
          },
          { name: "leaves", type: "array", kind: "fixed", length: 1, conditional: "tag == 1", items: {
            type: "discriminated_union", discriminator: { peek: "uint8" }, variants: [{ when: "value >= 0", type: "Leaf" }],
          } },
        ],
      },
    },
  },
  test_type: "Node",
  test_cases: [
    {
      description: "A node in a node, with leaves",
      value: {
        name: "ab", tag: 2,
        child: { type: "Node", value: {
          name: "c", tag: 1,
          child: { type: "Leaf", value: { values: [7, 8] } },
          leaves: [{ type: "Leaf", value: { values: [9] } }],
        } },
      },
      decoded_value: {
        size: 2, name: "ab", tag: 2,
        child: { type: "Node", value: {
          size: 1, name: "c", tag: 1,
          child: { type: "Leaf", value: { count: 2, values: [7, 8] } },
          leaves: [{ type: "Leaf", value: { count: 1, values: [9] } }],
        } },
      },
      bytes: [2, 0x61, 0x62, 2, 1, 0x63, 1, 2, 7, 8, 1, 9],
    },
    { description: "Nothing below it", value: { name: "", tag: 0 }, decoded_value: { size: 0, name: "", tag: 0 }, bytes: [0, 0] },
  ],
});

/** Which fields of `Message` and `Header` get a `computed`, as `field=type target`. */
function impliedIn(types: Record<string, unknown>): string {
  const { types: marked } = impliedLengths({ config, types } as unknown as BinarySchema);
  return Object.values(marked as Record<string, any>).flatMap((type) => type.sequence ?? [])
    .filter((field) => field.computed)
    .map((field) => `${field.name}=${field.computed.type} ${field.computed.target}`)
    .join(", ");
}

const count = { name: "count", type: "uint8" };
const items = { name: "items", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint8" } };
const header = { "Header": { sequence: [count] } };
const inHeader = { ...items, length_field: "header.count" };

const IMPLIED: [description: string, types: Record<string, unknown>, expected: string][] = [
  ["The count of an array", { "Message": { sequence: [count, items] } }, "count=count_of items"],
  ["A named number", { "Count": { type: "uint16" }, "Message": { sequence: [{ ...count, type: "Count" }, items] } }, "count=count_of items"],
  ["A count in a header", { ...header, "Message": { sequence: [{ name: "header", type: "Header" }, inHeader] } }, "count=count_of ../items"],
  ["What the schema computes already stays", { "Message": { sequence: [{ ...count, computed: { type: "length_of", target: "items", offset: 1 } }, items] } }, "count=length_of items"],
  ["A constant is no count", { "Message": { sequence: [{ ...count, const: 2 }, items] } }, ""],
  ["Two arrays with one count may disagree", { "Message": { sequence: [count, items, { ...items, name: "others" }] } }, ""],
  ["Rows that all have the same length", { "Message": { sequence: [count, { name: "rows", type: "array", kind: "fixed", length: 2, items }] } }, ""],
  ["An encoder needs the count for a condition", { "Message": { sequence: [count, items, { name: "end", type: "uint8", conditional: "count > 2" }] } }, ""],
  ["The count is the tag of a union", {
    "Empty": { sequence: [] },
    "Message": { sequence: [count, items, { name: "body", type: "discriminated_union", discriminator: { field: "count" }, variants: [{ when: "value == 1", type: "Empty" }] }] },
  }, ""],
  ["A type that can be negative", { "Message": { sequence: [{ ...count, type: "int32" }, items] } }, ""],
  ["A header that two structs have", {
    ...header,
    "Other": { sequence: [{ name: "header", type: "Header" }] },
    "Message": { sequence: [{ name: "header", type: "Header" }, inHeader] },
  }, ""],
  ["A header with a condition", { ...header, "Message": { sequence: [{ name: "flag", type: "uint8" }, { name: "header", type: "Header", conditional: "flag == 1" }, inHeader] } }, ""],
  ["A count further out", { "Message": { sequence: [count, { name: "inner", type: "Inner" }] }, "Inner": { sequence: [{ ...items, length_field: "_root.count" }] } }, ""],
];

export function runImpliedLengthsTests() {
  return runChecks(IMPLIED.map(([name, types, expected]) => ({ name, types, expected })), ({ types }) => impliedIn(types));
}
