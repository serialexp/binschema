// ABOUTME: length_of a field inside another field of the same struct, like `head.name`
// ABOUTME: Something absent on the way has no length

import { defineTestSuite } from "../../schema/test-schema.js";

const lengthOf = (name: string, target: string, computed: any = {}) => ({ name, type: "uint8" as const, computed: { type: "length_of" as const, target, ...computed } });

export const lengthOfFieldInSiblingTestSuite = defineTestSuite({
  name: "length_of_field_in_sibling",
  description: "length_of a string, an array and a value of a named type inside another field of the same struct",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Point: { sequence: [{ name: "x", type: "uint16" }, { name: "label", type: "string", kind: "null_terminated" }] },
      Head: {
        sequence: [
          { name: "name", type: "string", kind: "length_prefixed", length_type: "uint8" },
          { name: "words", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
          { name: "point", type: "Point" },
        ],
      },
      Message: {
        sequence: [
          lengthOf("name_length", "head.name"),
          { name: "head", type: "Head" },
          lengthOf("words_length", "head.words"),
          lengthOf("point_length", "head.point"),
          lengthOf("label_length", "head.point.label", { offset: 1 }),
          lengthOf("units_length", "head.name", { encoding: "utf16" }),
          lengthOf("number", "head.point.x"),
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The bytes of a text, the items of an array and the encoded size of a struct",
      value: { head: { name: "h\u00e9", words: [1, 2], point: { x: 5, label: "abc" } } },
      decoded_value: {
        name_length: 3,
        head: { name: "h\u00e9", words: [1, 2], point: { x: 5, label: "abc" } },
        words_length: 2, point_length: 6, label_length: 4, units_length: 4, number: 5,
      },
      bytes: [3, 3, 0x68, 0xc3, 0xa9, 2, 0, 1, 0, 2, 0, 5, 0x61, 0x62, 0x63, 0, 2, 6, 4, 4, 5],
    },
  ],
});

export const lengthOfAbsentFieldInSiblingTestSuite = defineTestSuite({
  name: "length_of_absent_field_in_sibling",
  description: "length_of a field inside another one of the same struct, of which either may be absent",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Head: {
        sequence: [
          { name: "kind", type: "uint8", const: 9 },
          { name: "has_name", type: "uint8" },
          { name: "name", type: "string", kind: "null_terminated", conditional: "has_name == 1" },
        ],
      },
      Message: {
        sequence: [
          { name: "has_head", type: "uint8" },
          lengthOf("name_length", "head.name"),
          { name: "head", type: "Head", conditional: "has_head == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Both are there",
      value: { has_head: 1, head: { has_name: 1, name: "ab" } },
      decoded_value: { has_head: 1, name_length: 2, head: { kind: 9, has_name: 1, name: "ab" } },
      bytes: [1, 2, 9, 1, 0x61, 0x62, 0],
    },
    {
      description: "The struct has no such field",
      value: { has_head: 1, head: { has_name: 0 } },
      decoded_value: { has_head: 1, name_length: 0, head: { kind: 9, has_name: 0 } },
      bytes: [1, 0, 9, 0],
    },
    {
      description: "A name that is there but not written",
      value: { has_head: 1, head: { has_name: 0, name: "ab" } },
      decoded_value: { has_head: 1, name_length: 0, head: { kind: 9, has_name: 0 } },
      bytes: [1, 0, 9, 0],
    },
    {
      description: "There is no such struct",
      value: { has_head: 0 },
      decoded_value: { has_head: 0, name_length: 0 },
      bytes: [0, 0],
    },
  ],
});

export const lengthOfUnionInSiblingTestSuite = defineTestSuite({
  name: "length_of_union_in_sibling",
  description: "length_of a union inside another field of the same struct, in front of it and behind it, and of a struct that may be absent",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Word: { sequence: [{ name: "kind", type: "uint8", const: 1 }, { name: "word", type: "uint16" }] },
      Text: { sequence: [{ name: "kind", type: "uint8", const: 2 }, { name: "text", type: "string", kind: "null_terminated" }] },
      Tail: { sequence: [{ name: "values", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } }] },
      Head: {
        sequence: [
          { name: "body", type: "choice", choices: [{ type: "Word" }, { type: "Text" }] },
          { name: "has_tail", type: "uint8" },
          { name: "tail", type: "Tail", conditional: "has_tail == 1" },
        ],
      },
      Message: {
        sequence: [
          lengthOf("before", "head.body"),
          { name: "head", type: "Head" },
          { name: "after", type: "varlength", encoding: "der", computed: { type: "length_of", target: "head.body" } },
          lengthOf("tail_length", "head.tail"),
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "A number, and a tail",
      value: { head: { body: { type: "Word", word: 7 }, has_tail: 1, tail: { values: [8, 9] } } },
      decoded_value: { before: 3, head: { body: { type: "Word", kind: 1, word: 7 }, has_tail: 1, tail: { values: [8, 9] } }, after: 3n, tail_length: 3 },
      bytes: [3, 1, 0, 7, 1, 2, 8, 9, 3, 3],
    },
    {
      description: "A text, and no tail",
      value: { head: { body: { type: "Text", text: "abc" }, has_tail: 0 } },
      decoded_value: { before: 5, head: { body: { type: "Text", kind: 2, text: "abc" }, has_tail: 0 }, after: 5n, tail_length: 0 },
      bytes: [5, 2, 0x61, 0x62, 0x63, 0, 0, 5, 0],
    },
  ],
});

export const lengthOfNothingInSiblingTestSuite = defineTestSuite({
  name: "length_of_nothing_in_sibling",
  description: "A path that leads to no field is an error in the schema",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Head: { sequence: [{ name: "name", type: "string", kind: "null_terminated" }] },
      Message: { sequence: [lengthOf("length", "head.title"), { name: "head", type: "Head" }] },
    },
  },
  test_type: "Message",
  schema_validation_error: true,
  error_message: "cannot have the length of 'head.title': no struct has such a field",
  test_cases: [{ description: "Never encoded", value: { head: { name: "" } }, bytes: [] }],
});
