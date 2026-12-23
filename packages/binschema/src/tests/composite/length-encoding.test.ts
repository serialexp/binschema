// ABOUTME: length_of with an encoding: the bytes of the text in that encoding, whatever the string is written in
// ABOUTME: Covers strings of a named type and inline ones, next to the length, around it and in a selected item

import type { BinarySchema } from "../../schema/binary-schema.js";
import { defineTestSuite } from "../../schema/test-schema.js";

const lengthOf = (name: string, target: string, encoding: string) => ({ name, type: "uint8", computed: { type: "length_of", target, encoding } });

const NAME = { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" };
const TEXT = { name: "text", type: "string", kind: "null_terminated", encoding: "utf8" };

export const lengthEncodingSiblingTestSuite = defineTestSuite({
  name: "length_encoding_sibling",
  description: "length_of a string next to it, in the encoding it states: no prefix or terminator is counted",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Name": NAME,
      "Message": {
        sequence: [
          lengthOf("name_utf8", "name", "utf8"),
          lengthOf("name_utf16", "name", "utf16"),
          lengthOf("name_latin1", "name", "latin1"),
          { name: "name_var", type: "varlength", encoding: "der", computed: { type: "length_of", target: "name", encoding: "utf16" } },
          { name: "name", type: "Name" },
          lengthOf("text_utf16", "text", "utf16"),
          { name: "text_var", type: "varlength", encoding: "der", computed: { type: "length_of", target: "text", encoding: "utf16" } },
          TEXT,
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Letters of two bytes in utf8",
      value: { name: "éa", text: "aéb" },
      decoded_value: { name_utf8: 3, name_utf16: 4, name_latin1: 2, name_var: 4, name: "éa", text_utf16: 6, text_var: 6, text: "aéb" },
      bytes: [3, 4, 2, 4, 3, 0xc3, 0xa9, 0x61, 6, 6, 0x61, 0xc3, 0xa9, 0x62, 0],
    },
    {
      description: "Nothing in them",
      value: { name: "", text: "" },
      decoded_value: { name_utf8: 0, name_utf16: 0, name_latin1: 0, name_var: 0, name: "", text_utf16: 0, text_var: 0, text: "" },
      bytes: [0, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      description: "A length of two bytes in utf16, where utf8 would need one",
      value: { name: "a".repeat(64), text: "b".repeat(64) },
      decoded_value: { name_utf8: 64, name_utf16: 128, name_latin1: 64, name_var: 128, name: "a".repeat(64), text_utf16: 128, text_var: 128, text: "b".repeat(64) },
      bytes: [64, 128, 64, 0x81, 0x80, 64, ...Array(64).fill(0x61), 128, 0x81, 0x80, ...Array(64).fill(0x62), 0],
    },
  ],
});

export const lengthEncodingInlineVarlengthTestSuite = defineTestSuite({
  name: "length_encoding_inline_varlength",
  description: "The width of a varlength of an inline string follows the bytes of the text, not its letters",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [{ name: "size", type: "varlength", encoding: "der", computed: { type: "length_of", target: "text" } }, TEXT],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "64 letters of two bytes",
      value: { text: "é".repeat(64) },
      decoded_value: { size: 128, text: "é".repeat(64) },
      bytes: [0x81, 0x80, ...Array(64).fill([0xc3, 0xa9]).flat(), 0],
    },
  ],
});

export const lengthEncodingParentTestSuite = defineTestSuite({
  name: "length_encoding_parent",
  description: "length_of a string of the struct around it, in the encoding it states",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Name": NAME,
      "Sizes": { sequence: [lengthOf("name_utf8", "../name", "utf8"), lengthOf("name_utf16", "../name", "utf16"), lengthOf("text_utf16", "../text", "utf16"), lengthOf("text_latin1", "../text", "latin1")] },
      "Message": { sequence: [{ name: "before", type: "Sizes" }, { name: "name", type: "Name" }, TEXT, { name: "after", type: "Sizes" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "In front of the strings and behind them",
      value: { before: {}, name: "éa", text: "aéb", after: {} },
      decoded_value: {
        before: { name_utf8: 3, name_utf16: 4, text_utf16: 6, text_latin1: 3 },
        name: "éa", text: "aéb",
        after: { name_utf8: 3, name_utf16: 4, text_utf16: 6, text_latin1: 3 },
      },
      bytes: [3, 4, 6, 3, 3, 0xc3, 0xa9, 0x61, 0x61, 0xc3, 0xa9, 0x62, 0, 3, 4, 6, 3],
    },
  ],
});

export const lengthEncodingSelectorTestSuite = defineTestSuite({
  name: "length_encoding_selector",
  description: "length_of a string of a selected item, in the encoding it states",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Name": NAME,
      "Entry": { sequence: [{ name: "name", type: "Name" }, TEXT] },
      "Sizes": { sequence: [lengthOf("name_utf8", "../entries[first<Entry>].name", "utf8"), lengthOf("name_utf16", "../entries[last<Entry>].name", "utf16"), lengthOf("text_utf16", "../entries[first<Entry>].text", "utf16")] },
      "Message": {
        sequence: [
          { name: "before", type: "Sizes" },
          { name: "entries", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
          { name: "after", type: "Sizes" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Of the first and the last of two",
      value: { before: {}, entries: [{ name: "é", text: "aé" }, { name: "xyz", text: "" }], after: {} },
      decoded_value: {
        before: { name_utf8: 2, name_utf16: 6, text_utf16: 4 },
        entries: [{ name: "é", text: "aé" }, { name: "xyz", text: "" }],
        after: { name_utf8: 2, name_utf16: 6, text_utf16: 4 },
      },
      bytes: [2, 6, 4, 2, 2, 0xc3, 0xa9, 0x61, 0xc3, 0xa9, 0, 3, 0x78, 0x79, 0x7a, 0, 2, 6, 4],
    },
  ],
});
export const lengthEncodingAliasTestSuite = defineTestSuite({
  name: "length_encoding_alias",
  description: "length_of a string whose type names another one, and of one that is only there under a condition",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Name": NAME,
      "Title": { type: "Name" },
      "Message": {
        sequence: [
          { name: "has_name", type: "uint8" },
          lengthOf("title_utf16", "title", "utf16"),
          lengthOf("name_utf16", "name", "utf16"),
          { name: "title", type: "Title" },
          { name: "name", type: "Name", conditional: "has_name == 1" },
        ],
      },
    },
  } as unknown as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Both there",
      value: { has_name: 1, title: "é", name: "ab" },
      decoded_value: { has_name: 1, title_utf16: 2, name_utf16: 4, title: "é", name: "ab" },
      bytes: [1, 2, 4, 2, 0xc3, 0xa9, 2, 0x61, 0x62],
    },
    {
      description: "No name",
      value: { has_name: 0, title: "abc" },
      decoded_value: { has_name: 0, title_utf16: 6, name_utf16: 0, title: "abc" },
      bytes: [0, 6, 0, 3, 0x61, 0x62, 0x63],
    },
  ],
});

export const lengthEncodingNestedPathTestSuite = defineTestSuite({
  name: "length_encoding_nested_path",
  description: "length_of a string in a struct next to the one with the length, in the encoding it states",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Name": NAME,
      "Head": { sequence: [{ name: "name", type: "Name" }, TEXT] },
      "Sizes": { sequence: [lengthOf("name_utf16", "../head.name", "utf16"), lengthOf("text_utf16", "../head.text", "utf16")] },
      "Message": { sequence: [{ name: "before", type: "Sizes" }, { name: "head", type: "Head" }, { name: "after", type: "Sizes" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "In front of the struct and behind it",
      value: { before: {}, head: { name: "é", text: "ab" }, after: {} },
      decoded_value: { before: { name_utf16: 2, text_utf16: 4 }, head: { name: "é", text: "ab" }, after: { name_utf16: 2, text_utf16: 4 } },
      bytes: [2, 4, 2, 0xc3, 0xa9, 0x61, 0x62, 0, 2, 4],
    },
  ],
});

export const lengthEncodingOfBytesTestSuite = defineTestSuite({
  name: "length_encoding_of_bytes",
  description: "Only a string has a length in an encoding",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": { sequence: [lengthOf("size", "data", "utf8"), { name: "data", type: "bytes", kind: "eof_terminated" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [{ description: "Not reached", value: { data: [1] }, bytes: [1, 1] }],
  schema_validation_error: true,
  error_message: "'encoding' is for the length of a string",
});
