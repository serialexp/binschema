import { defineTestSuite } from "../../schema/test-schema.js";

export const fieldUnionItemsParentReferenceTestSuite = defineTestSuite({
  name: "field_union_items_parent_reference",
  description: "The selected variant takes its length from the struct around the array",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Fixed": { sequence: [{ name: "a", type: "uint8" }] },
      "Sized": {
        sequence: [
          { name: "data", type: "array", kind: "field_referenced", length_field: "_root.width", items: { type: "uint8" } },
        ],
      },
      "Message": {
        sequence: [
          { name: "kind", type: "uint8" },
          { name: "width", type: "uint8" },
          {
            name: "items", type: "array", kind: "length_prefixed", length_type: "uint8",
            items: {
              type: "discriminated_union",
              discriminator: { field: "kind" },
              variants: [
                { when: "value == 1", type: "Fixed" },
                { when: "value == 2", type: "Sized" },
              ],
            },
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Variant without a reference",
      value: { kind: 1, width: 9, items: [{ type: "Fixed", value: { a: 7 } }] },
      bytes: [1, 9, 1, 7],
    },
    {
      description: "Two items of the width in the message",
      value: {
        kind: 2, width: 2,
        items: [{ type: "Sized", value: { data: [1, 2] } }, { type: "Sized", value: { data: [3, 4] } }],
      },
      bytes: [2, 2, 2, 1, 2, 3, 4],
    },
  ],
});

export const structItemsParentReferenceTestSuite = defineTestSuite({
  name: "struct_items_parent_reference",
  description: "Struct items that take their length from the struct around the array",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Sized": {
        sequence: [
          { name: "data", type: "array", kind: "field_referenced", length_field: "_root.width", items: { type: "uint8" } },
        ],
      },
      "Message": {
        sequence: [
          { name: "width", type: "uint8" },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Sized" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two items of the width in the message",
      value: { width: 2, items: [{ data: [1, 2] }, { data: [3, 4] }] },
      bytes: [2, 2, 1, 2, 3, 4],
    },
  ],
});

/** Fields of a nested struct that measure themselves by the header of the message. */
export const rootLengthNestedTestSuite = defineTestSuite({
  name: "root_length_nested",
  description: "Lengths from a struct in the message, used one and two structs down",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Header": {
        sequence: [
          { name: "count", type: "uint8" },
          { name: "width", type: "uint8" },
        ],
      },
      "Inner": {
        sequence: [
          { name: "name", type: "string", kind: "field_referenced", length_field: "_root.header.width", encoding: "ascii" },
        ],
      },
      "Body": {
        sequence: [
          { name: "values", type: "array", kind: "field_referenced", length_field: "_root.header.count", items: { type: "uint8" } },
          { name: "inner", type: "Inner" },
        ],
      },
      "Message": {
        sequence: [
          { name: "header", type: "Header" },
          { name: "body", type: "Body" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two values and a name of three characters",
      value: { header: { count: 2, width: 3 }, body: { values: [1, 2], inner: { name: "abc" } } },
      bytes: [2, 3, 1, 2, 0x61, 0x62, 0x63],
    },
    {
      description: "Nothing of either",
      value: { header: { count: 0, width: 0 }, body: { values: [], inner: { name: "" } } },
      bytes: [0, 0],
    },
  ],
});

/** The struct in between has a field with the name of the root's field. */
export const rootLengthShadowedTestSuite = defineTestSuite({
  name: "root_length_shadowed",
  description: "_root. means the message, also where a closer struct has a field of that name",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Inner": {
        sequence: [
          { name: "data", type: "array", kind: "field_referenced", length_field: "_root.width", items: { type: "uint8" } },
        ],
      },
      "Middle": {
        sequence: [
          { name: "width", type: "uint8" },
          { name: "inner", type: "Inner" },
        ],
      },
      "Message": {
        sequence: [
          { name: "width", type: "uint8" },
          { name: "middle", type: "Middle" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The message says two, the struct in between nine",
      value: { width: 2, middle: { width: 9, inner: { data: [5, 6] } } },
      bytes: [2, 9, 5, 6],
    },
  ],
});

/** Budgeted and recursive values have a decoder of their own. */
export const rootLengthRegionsTestSuite = defineTestSuite({
  name: "root_length_regions",
  description: "The message stays the root inside a union with a byte budget and in nested values of a recursive type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Sized": {
        sequence: [
          { name: "data", type: "array", kind: "field_referenced", length_field: "_root.width", items: { type: "uint8" } },
        ],
      },
      "Node": {
        sequence: [
          { name: "width", type: "uint8" },
          { name: "data", type: "array", kind: "field_referenced", length_field: "_root.width", items: { type: "uint8" } },
          { name: "children", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Node" } },
        ],
      },
      "Message": {
        sequence: [
          { name: "width", type: "uint8" },
          { name: "size", type: "uint8" },
          {
            name: "body", type: "discriminated_union",
            discriminator: { peek: "uint8" },
            byte_budget: { field: "size" },
            variants: [{ when: "value > 0", type: "Sized" }],
          },
          { name: "tree", type: "Node" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two bytes everywhere, whatever a node says",
      value: {
        width: 2, size: 2,
        body: { type: "Sized", value: { data: [1, 2] } },
        tree: { width: 7, data: [3, 4], children: [{ width: 0, data: [5, 6], children: [] }] },
      },
      bytes: [2, 2, 1, 2, 7, 3, 4, 1, 0, 5, 6, 0],
    },
  ],
});

/** Without a message around it, a struct is the root itself. */
export const rootLengthOwnTestSuite = defineTestSuite({
  name: "root_length_own",
  description: "A struct that is the message finds its own fields under _root.",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Flags": {
        sequence: [
          { name: "has_width", type: "uint8" },
          { name: "width", type: "uint8", conditional: "has_width == 1" },
        ],
      },
      "Node": {
        sequence: [
          { name: "flags", type: "Flags" },
          { name: "text", type: "string", kind: "field_referenced", length_field: "_root.flags.width", encoding: "utf16" },
        ],
      },
    },
  },
  test_type: "Node",
  test_cases: [
    {
      description: "Four bytes of text",
      value: { flags: { has_width: 1, width: 4 }, text: "hi" },
      bytes: [1, 4, 0, 0x68, 0, 0x69],
    },
    {
      description: "The length is not there",
      value: undefined,
      bytes: [0, 0, 0x68],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const rootLengthCompressedTestSuite = defineTestSuite({
  name: "root_length_compressed",
  description: "The message stays the root inside a compressed region",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Sized": {
        sequence: [
          { name: "data", type: "array", kind: "field_referenced", length_field: "_root.width", items: { type: "uint8" } },
        ],
      },
      "Message": {
        sequence: [
          { name: "width", type: "uint8" },
          { name: "packed", type: "compressed", codec: "store", value_type: "Sized", size_type: "uint8", length_type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Expanded and stored size, then the two bytes",
      value: { width: 2, packed: { data: [8, 9] } },
      bytes: [2, 2, 2, 8, 9],
    },
  ],
});

/** The length and what it counts have different conditions, so the bytes can lack the length. */
export const conditionalLengthMissingTestSuite = defineTestSuite({
  name: "conditional_length_missing",
  description: "A text whose length field its own condition leaves out",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Note": {
        sequence: [
          { name: "has_size", type: "uint8" },
          { name: "size", type: "uint8", conditional: "has_size == 1" },
          { name: "text", type: "string", kind: "field_referenced", length_field: "size", encoding: "utf8" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "size", items: { type: "uint16" } },
        ],
      },
    },
  },
  test_type: "Note",
  test_cases: [
    { description: "Two of each", value: { has_size: 1, size: 2, text: "hi", items: [7, 8] }, bytes: [1, 2, 0x68, 0x69, 0, 7, 0, 8] },
    { description: "The length is not there", value: undefined, bytes: [0, 0x68, 0x69], should_error: true, error_code: "INVALID_VALUE" },
  ],
});
