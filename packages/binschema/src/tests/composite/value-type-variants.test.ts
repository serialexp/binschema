// ABOUTME: Named types that are no struct, as the members of a union: aliases, numbers, bytes, arrays, enums
// ABOUTME: And a choice that is a type of its own, as a field, an array item and the message itself

import type { BinarySchema } from "../../schema/binary-schema.js";
import { defineTestSuite } from "../../schema/test-schema.js";

const VALUE_TYPES = {
  "Point": { sequence: [{ name: "x", type: "uint8" }, { name: "y", type: "uint8" }] },
  "Name": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
  "Position": { type: "Point" },
  "Title": { type: "Name" },
  "Count": { type: "uint16" },
  "Size": { type: "varlength", encoding: "leb128" },
  "Blob": { type: "bytes", kind: "length_prefixed", length_type: "uint8" },
  "Numbers": { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
};

export const valueTypeVariantsTestSuite = defineTestSuite({
  name: "value_type_variants",
  description: "A union whose variants are types that are no struct themselves",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...VALUE_TYPES,
      "Message": {
        sequence: [
          { name: "kind", type: "uint8" },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { field: "kind" },
            variants: Object.keys(VALUE_TYPES).map((type, index) => ({ type, when: `value == ${index}` })),
          },
          { name: "end", type: "uint8" },
        ],
      },
    },
  } as unknown as BinarySchema,
  test_type: "Message",
  test_cases: [
    { description: "Struct", value: { kind: 0, body: { type: "Point", value: { x: 1, y: 2 } }, end: 9 }, bytes: [0, 1, 2, 9] },
    { description: "String", value: { kind: 1, body: { type: "Name", value: "ab" }, end: 9 }, bytes: [1, 2, 0x61, 0x62, 9] },
    { description: "Alias of a struct", value: { kind: 2, body: { type: "Position", value: { x: 3, y: 4 } }, end: 9 }, bytes: [2, 3, 4, 9] },
    { description: "Alias of a string", value: { kind: 3, body: { type: "Title", value: "c" }, end: 9 }, bytes: [3, 1, 0x63, 9] },
    { description: "Number", value: { kind: 4, body: { type: "Count", value: 258 }, end: 9 }, bytes: [4, 1, 2, 9] },
    { description: "Varlength", value: { kind: 5, body: { type: "Size", value: 300 }, end: 9 }, bytes: [5, 0xac, 2, 9] },
    { description: "Bytes", value: { kind: 6, body: { type: "Blob", value: [7, 8] }, end: 9 }, bytes: [6, 2, 7, 8, 9] },
    { description: "Array", value: { kind: 7, body: { type: "Numbers", value: [1, 2] }, end: 9 }, bytes: [7, 2, 0, 1, 0, 2, 9] },
  ],
});

export const enumVariantTestSuite = defineTestSuite({
  name: "enum_variant",
  description: "A union with an enum as a variant",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Color": { type: "enum", repr: "uint16", variants: { red: 1, green: 2 } },
      "Point": VALUE_TYPES["Point"],
      "Message": {
        sequence: [
          { name: "kind", type: "uint8" },
          { name: "body", type: "discriminated_union", discriminator: { field: "kind" }, variants: [{ type: "Color", when: "value == 0" }, { type: "Point", when: "value == 1" }] },
        ],
      },
    },
  } as unknown as BinarySchema,
  test_type: "Message",
  test_cases: [
    { description: "Enum", value: { kind: 0, body: { type: "Color", value: 2 } }, bytes: [0, 0, 2] },
    { description: "Struct", value: { kind: 1, body: { type: "Point", value: { x: 1, y: 2 } } }, bytes: [1, 1, 2] },
  ],
});

export const valueVariantInBudgetTestSuite = defineTestSuite({
  name: "value_variant_in_budget",
  description: "Variants that are no struct, in a union that may use a given number of bytes",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Rest": { type: "bytes", kind: "eof_terminated" },
      "Count": VALUE_TYPES["Count"],
      "Color": { type: "enum", repr: "uint8", variants: { red: 1, green: 2 } },
      "Message": {
        sequence: [
          { name: "kind", type: "uint8" },
          { name: "size", type: "uint8" },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { field: "kind" },
            byte_budget: { field: "size" },
            variants: [{ type: "Count", when: "value == 0" }, { type: "Color", when: "value == 1" }, { type: "Rest" }],
          },
          { name: "end", type: "uint8" },
        ],
      },
    },
  } as unknown as BinarySchema,
  test_type: "Message",
  test_cases: [
    { description: "Number", value: { kind: 0, size: 2, body: { type: "Count", value: 258 }, end: 9 }, bytes: [0, 2, 1, 2, 9] },
    { description: "Enum", value: { kind: 1, size: 1, body: { type: "Color", value: 2 }, end: 9 }, bytes: [1, 1, 2, 9] },
    { description: "Bytes up to the end of the budget", value: { kind: 2, size: 3, body: { type: "Rest", value: [1, 2, 3] }, end: 9 }, bytes: [2, 3, 1, 2, 3, 9] },
  ],
});

export const stringVariantInArrayTestSuite = defineTestSuite({
  name: "string_variant_in_array",
  description: "A string that is only a variant of the items of an array",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Name": VALUE_TYPES["Name"],
      "Escape": { sequence: [{ name: "marker", type: "uint8", const: 255 }, { name: "code", type: "uint8" }] },
      "Message": {
        sequence: [{
          name: "parts",
          type: "array",
          kind: "length_prefixed",
          length_type: "uint8",
          items: {
            type: "discriminated_union",
            discriminator: { peek: "uint8" },
            variants: [{ type: "Escape", when: "value == 255" }, { type: "Name" }],
          },
        }],
      },
    },
  } as unknown as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Both",
      value: { parts: [{ type: "Name", value: "a" }, { type: "Escape", value: { code: 7 } }] },
      decoded_value: { parts: [{ type: "Name", value: "a" }, { type: "Escape", value: { marker: 255, code: 7 } }] },
      bytes: [2, 1, 0x61, 255, 7],
    },
  ],
});

const CHOICE_TYPES = {
  "Ping": { sequence: [{ name: "tag", type: "uint8", const: 1 }, { name: "id", type: "uint8" }] },
  "Text": { sequence: [{ name: "tag", type: "uint8", const: 2 }, { name: "text", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" }] },
  "Command": { type: "choice", choices: [{ type: "Ping" }, { type: "Text" }] },
};

export const namedChoiceTestSuite = defineTestSuite({
  name: "named_choice",
  description: "A choice that is a type of its own, as a field, an array item and an optional value",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...CHOICE_TYPES,
      "Message": {
        sequence: [
          { name: "size", type: "uint8", computed: { type: "length_of", target: "first" } },
          { name: "first", type: "Command" },
          { name: "more", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Command" } },
          { name: "last", type: "optional", value_type: "Command" },
        ],
      },
    },
  } as unknown as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Both members, everywhere",
      value: {
        first: { type: "Text", text: "hi" },
        more: [{ type: "Ping", id: 5 }, { type: "Text", text: "" }],
        last: { type: "Ping", id: 6 },
      },
      decoded_value: {
        size: 4,
        first: { type: "Text", tag: 2, text: "hi" },
        more: [{ type: "Ping", tag: 1, id: 5 }, { type: "Text", tag: 2, text: "" }],
        last: { type: "Ping", tag: 1, id: 6 },
      },
      bytes: [4, 2, 2, 0x68, 0x69, 2, 1, 5, 2, 0, 1, 1, 6],
    },
    {
      description: "No others",
      value: { first: { type: "Ping", id: 1 }, more: [], last: undefined },
      decoded_value: { size: 2, first: { type: "Ping", tag: 1, id: 1 }, more: [], last: undefined },
      bytes: [2, 1, 1, 0, 0],
    },
  ],
});

export const choiceMessageTestSuite = defineTestSuite({
  name: "choice_message",
  description: "A choice as the message itself",
  schema: { config: { endianness: "big_endian" }, types: CHOICE_TYPES } as unknown as BinarySchema,
  test_type: "Command",
  test_cases: [
    { description: "The first", value: { type: "Ping", id: 5 }, decoded_value: { type: "Ping", tag: 1, id: 5 }, bytes: [1, 5] },
    { description: "The second", value: { type: "Text", text: "a" }, decoded_value: { type: "Text", tag: 2, text: "a" }, bytes: [2, 1, 0x61] },
  ],
});
