// ABOUTME: A union or choice variant is encoded like the same struct anywhere else,
// ABOUTME: whatever its fields are: conditional, computed, bit-sized, framed arrays,
// ABOUTME: nested choices, or measured from the struct around the union.

import { defineTestSuite } from "../../schema/test-schema.js";

export const countInUnionVariantTestSuite = defineTestSuite({
  name: "count_in_union_variant",
  description: "count_of and length_of in a variant of a union, of arrays that are not always there",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Points": {
        sequence: [
          { name: "tag", type: "uint8", const: 1 },
          { name: "flags", type: "uint8" },
          { name: "count", type: "uint8", computed: { type: "count_of", target: "points" } },
          { name: "size", type: "uint8", computed: { type: "length_of", target: "blob" } },
          {
            name: "points",
            type: "array",
            kind: "field_referenced",
            length_field: "count",
            items: { type: "uint16" },
            conditional: "(flags & 1) == 1",
          },
          {
            name: "blob",
            type: "array",
            kind: "field_referenced",
            length_field: "size",
            items: { type: "uint8" },
            conditional: "(flags & 2) == 2",
          },
        ],
      },
      "Empty": { sequence: [{ name: "tag", type: "uint8", const: 2 }] },
      "Message": {
        sequence: [
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { peek: "uint8" },
            variants: [{ type: "Points", when: "value == 1" }, { type: "Empty", when: "value == 2" }],
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "both arrays",
      value: { body: { type: "Points", value: { flags: 3, points: [1, 2], blob: [9, 8, 7] } } },
      decoded_value: {
        body: { type: "Points", value: { tag: 1, flags: 3, count: 2, size: 3, points: [1, 2], blob: [9, 8, 7] } },
      },
      bytes: [1, 3, 2, 3, 0, 1, 0, 2, 9, 8, 7],
    },
    {
      description: "neither",
      value: { body: { type: "Points", value: { flags: 0 } } },
      decoded_value: { body: { type: "Points", value: { tag: 1, flags: 0, count: 0, size: 0 } } },
      bytes: [1, 0, 0, 0],
    },
  ],
});


const VARIANT_TYPES = {
  "Point": {
    sequence: [
      { name: "x", type: "uint8" },
      { name: "y", type: "uint8" },
    ],
  },
  "On": {
    sequence: [
      { name: "state", type: "uint8", const: 0x31 },
      { name: "level", type: "uint8" },
    ],
  },
  "Off": { sequence: [{ name: "state", type: "uint8", const: 0x30 }] },
  "Mixed": {
    sequence: [
      { name: "kind", type: "uint8", const: 1 },
      { name: "version", type: "bit", size: 4 },
      { name: "flags", type: "bit", size: 4 },
      { name: "title", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8", conditional: "version == 2" },
      { name: "label", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "latin1" },
      {
        name: "words",
        type: "array",
        kind: "byte_length_prefixed",
        length_type: "uint8",
        items: { type: "string", kind: "null_terminated", encoding: "utf8" },
      },
      {
        name: "points",
        type: "array",
        kind: "length_prefixed_items",
        length_type: "uint8",
        item_length_type: "uint8",
        items: { type: "Point" },
      },
      { name: "codes", type: "array", kind: "null_terminated", items: { type: "uint8" } },
      { name: "inner", type: "choice", choices: [{ type: "On" }, { type: "Off" }] },
    ],
  },
  "Plain": {
    sequence: [
      { name: "kind", type: "uint8", const: 2 },
      { name: "value", type: "uint16" },
    ],
  },
} as const;

const FULL = {
  version: 2,
  flags: 5,
  title: "hi",
  label: "é",
  words: ["a", "bc"],
  points: [{ x: 1, y: 2 }],
  codes: [5, 6],
  inner: { type: "On", level: 9 },
};
const FULL_DECODED = { ...FULL, kind: 1, inner: { type: "On", state: 0x31, level: 9 } };
const FULL_BYTES = [
  1, 0x25,
  2, 0x68, 0x69, // title
  1, 0xe9, // label
  5, 0x61, 0, 0x62, 0x63, 0, // words
  1, 2, 1, 2, // points
  5, 6, 0, // codes
  0x31, 9,
];

const EMPTY = { version: 1, flags: 0, label: "", words: [], points: [], codes: [], inner: { type: "Off" } };
const EMPTY_DECODED = { ...EMPTY, kind: 1, inner: { type: "Off", state: 0x30 } };
const EMPTY_BYTES = [1, 0x10, 0, 0, 0, 0, 0x30];

export const variantFieldsChoiceTestSuite = defineTestSuite({
  name: "variant_fields_choice",
  description: "A choice variant with every kind of field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...(VARIANT_TYPES as any),
      "Message": { sequence: [{ name: "body", type: "choice", choices: [{ type: "Mixed" }, { type: "Plain" }] }] },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "every field", value: { body: { type: "Mixed", ...FULL } }, decoded_value: { body: { type: "Mixed", ...FULL_DECODED } }, bytes: FULL_BYTES },
    { description: "nothing optional", value: { body: { type: "Mixed", ...EMPTY } }, decoded_value: { body: { type: "Mixed", ...EMPTY_DECODED } }, bytes: EMPTY_BYTES },
    { description: "the other variant", value: { body: { type: "Plain", value: 513 } }, decoded_value: { body: { type: "Plain", kind: 2, value: 513 } }, bytes: [2, 2, 1] },
  ],
});

export const variantFieldsInlineUnionTestSuite = defineTestSuite({
  name: "variant_fields_inline_union",
  description: "A variant with every kind of field, of a union that a field of the struct discriminates",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...(VARIANT_TYPES as any),
      "Message": {
        sequence: [
          { name: "tag", type: "uint8" },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { field: "tag" },
            variants: [{ type: "Mixed", when: "value == 7" }, { type: "Plain", when: "value == 8" }],
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "every field",
      value: { tag: 7, body: { type: "Mixed", value: FULL } },
      decoded_value: { tag: 7, body: { type: "Mixed", value: FULL_DECODED } },
      bytes: [7, ...FULL_BYTES],
    },
    {
      description: "nothing optional",
      value: { tag: 7, body: { type: "Mixed", value: EMPTY } },
      decoded_value: { tag: 7, body: { type: "Mixed", value: EMPTY_DECODED } },
      bytes: [7, ...EMPTY_BYTES],
    },
  ],
});

export const variantFieldsNamedUnionTestSuite = defineTestSuite({
  name: "variant_fields_named_union",
  description: "A variant with every kind of field, of a union that is a type of its own",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...(VARIANT_TYPES as any),
      "Body": {
        type: "discriminated_union",
        discriminator: { peek: "uint8" },
        variants: [{ type: "Mixed", when: "value == 1" }, { type: "Plain", when: "value == 2" }],
      },
      "Message": { sequence: [{ name: "bodies", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Body" } }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "a few of them",
      value: {
        bodies: [{ type: "Mixed", value: FULL }, { type: "Plain", value: { value: 513 } }, { type: "Mixed", value: EMPTY }],
      },
      decoded_value: {
        bodies: [
          { type: "Mixed", value: FULL_DECODED },
          { type: "Plain", value: { kind: 2, value: 513 } },
          { type: "Mixed", value: EMPTY_DECODED },
        ],
      },
      bytes: [3, ...FULL_BYTES, 2, 2, 1, ...EMPTY_BYTES],
    },
  ],
});

export const variantParentReferenceTestSuite = defineTestSuite({
  name: "variant_parent_reference",
  description: "A choice variant that holds the length of a field next to the choice",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Sized": {
        sequence: [
          { name: "kind", type: "uint8", const: 1 },
          { name: "size", type: "uint8", computed: { type: "length_of", target: "../payload" } },
        ],
      },
      "Bare": { sequence: [{ name: "kind", type: "uint8", const: 2 }] },
      "Message": {
        sequence: [
          { name: "header", type: "choice", choices: [{ type: "Sized" }, { type: "Bare" }] },
          { name: "payload", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "with a length",
      value: { header: { type: "Sized" }, payload: [9, 8, 7] },
      decoded_value: { header: { type: "Sized", kind: 1, size: 3 }, payload: [9, 8, 7] },
      bytes: [1, 3, 3, 9, 8, 7],
    },
    {
      description: "without",
      value: { header: { type: "Bare" }, payload: [9] },
      decoded_value: { header: { type: "Bare", kind: 2 }, payload: [9] },
      bytes: [2, 1, 9],
    },
  ],
});

const SIZED = {
  sequence: [
    { name: "kind", type: "uint8", const: 1 },
    { name: "size", type: "uint8", computed: { type: "length_of", target: "../payload" } },
  ],
} as const;
const BARE = { sequence: [{ name: "kind", type: "uint8", const: 2 }] } as const;
const SIZED_OR_BARE = {
  type: "discriminated_union",
  discriminator: { peek: "uint8" },
  variants: [{ type: "Sized", when: "value == 1" }, { type: "Bare", when: "value == 2" }],
} as const;
const PAYLOAD = { name: "payload", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } } as const;

export const unionParentReferenceTestSuite = defineTestSuite({
  name: "union_parent_reference",
  description: "`../` in a variant starts from the struct the union is in, named union or not",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Sized": SIZED as any,
      "Bare": BARE as any,
      "Header": SIZED_OR_BARE as any,
      "Message": {
        sequence: [
          { name: "inline", ...SIZED_OR_BARE } as any,
          { name: "named", type: "Header" },
          PAYLOAD as any,
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "with a length",
      value: { inline: { type: "Sized", value: {} }, named: { type: "Sized", value: {} }, payload: [9, 8, 7] },
      decoded_value: {
        inline: { type: "Sized", value: { kind: 1, size: 3 } },
        named: { type: "Sized", value: { kind: 1, size: 3 } },
        payload: [9, 8, 7],
      },
      bytes: [1, 3, 1, 3, 3, 9, 8, 7],
    },
    {
      description: "without",
      value: { inline: { type: "Bare", value: {} }, named: { type: "Bare", value: {} }, payload: [9] },
      decoded_value: { inline: { type: "Bare", value: { kind: 2 } }, named: { type: "Bare", value: { kind: 2 } }, payload: [9] },
      bytes: [2, 2, 1, 9],
    },
  ],
});

export const itemParentReferenceTestSuite = defineTestSuite({
  name: "item_parent_reference",
  description: "`../` in an array item starts from the struct the array is in, whatever the items and their framing",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Sized": SIZED as any,
      "Bare": BARE as any,
      "Header": SIZED_OR_BARE as any,
      "Message": {
        sequence: [
          { name: "choices", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "choice", choices: [{ type: "Sized" }, { type: "Bare" }] } },
          { name: "unions", type: "array", kind: "length_prefixed", length_type: "uint8", items: SIZED_OR_BARE as any },
          { name: "named", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Header" } },
          { name: "sized", type: "array", kind: "byte_length_prefixed", length_type: "uint8", items: { type: "Sized" } },
          { name: "framed", type: "array", kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint8", items: { type: "Sized" } },
          PAYLOAD as any,
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "some of each",
      value: {
        choices: [{ type: "Sized" }, { type: "Bare" }],
        unions: [{ type: "Bare", value: {} }, { type: "Sized", value: {} }],
        named: [{ type: "Sized", value: {} }],
        sized: [{}, {}],
        framed: [{}],
        payload: [9, 8, 7],
      },
      decoded_value: {
        choices: [{ type: "Sized", kind: 1, size: 3 }, { type: "Bare", kind: 2 }],
        unions: [{ type: "Bare", value: { kind: 2 } }, { type: "Sized", value: { kind: 1, size: 3 } }],
        named: [{ type: "Sized", value: { kind: 1, size: 3 } }],
        sized: [{ kind: 1, size: 3 }, { kind: 1, size: 3 }],
        framed: [{ kind: 1, size: 3 }],
        payload: [9, 8, 7],
      },
      bytes: [2, 1, 3, 2, 2, 2, 1, 3, 1, 1, 3, 4, 1, 3, 1, 3, 1, 2, 1, 3, 3, 9, 8, 7],
    },
  ],
});

export const conditionalChoiceTestSuite = defineTestSuite({
  name: "conditional_choice",
  description: "A choice that is not always there",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "On": VARIANT_TYPES.On as any,
      "Off": VARIANT_TYPES.Off as any,
      "Message": {
        sequence: [
          { name: "flag", type: "uint8" },
          { name: "state", type: "choice", choices: [{ type: "On" }, { type: "Off" }], conditional: "flag == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "there",
      value: { flag: 1, state: { type: "On", level: 4 } },
      decoded_value: { flag: 1, state: { type: "On", state: 0x31, level: 4 } },
      bytes: [1, 0x31, 4],
    },
    { description: "not there", value: { flag: 0 }, bytes: [0] },
  ],
});
