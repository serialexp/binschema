import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * A `length_of` a string counts the bytes it takes in the message, for a field next to
 * the string, inside a struct next to it, and inside an item that a selector picks.
 */
const lengthOfString = (encoding: "utf8" | "latin1" | "utf16") => ({
  config: { endianness: "big_endian" as const },
  types: {
    Header: { sequence: [{ name: "size", type: "uint8" as const, computed: { type: "length_of" as const, target: "../text" } }] },
    Footer: {
      sequence: [
        { name: "size", type: "uint8" as const, computed: { type: "length_of" as const, target: "../lines[last<Line>].words", offset: 1 } },
      ],
    },
    Line: {
      sequence: [
        { name: "words_size", type: "uint8" as const, computed: { type: "length_of" as const, target: "words" } },
        { name: "words", type: "string" as const, kind: "field_referenced" as const, length_field: "words_size", encoding },
      ],
    },
    Message: {
      sequence: [
        { name: "header", type: "Header" },
        { name: "text", type: "string" as const, kind: "length_prefixed" as const, length_type: "uint8" as const, encoding },
        { name: "lines", type: "array" as const, kind: "length_prefixed" as const, length_type: "uint8" as const, items: { type: "Line" } },
        { name: "footer", type: "Footer" },
      ],
    },
  },
});

export const lengthOfUtf8StringTestSuite = defineTestSuite({
  name: "length_of_utf8_string",
  description: "length_of strings with UTF-8 characters of two and three bytes",
  schema: lengthOfString("utf8"),
  test_type: "Message",
  test_cases: [
    {
      description: "é€ is five bytes, aé three",
      value: { header: {}, text: "é€", lines: [{ words: "aé" }], footer: {} },
      decoded_value: { header: { size: 5 }, text: "é€", lines: [{ words_size: 3, words: "aé" }], footer: { size: 4 } },
      bytes: [0x05, 0x05, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0x01, 0x03, 0x61, 0xc3, 0xa9, 0x04],
    },
  ],
});

export const lengthOfLatin1StringTestSuite = defineTestSuite({
  name: "length_of_latin1_string",
  description: "length_of latin1 strings, which take one byte per character",
  schema: lengthOfString("latin1"),
  test_type: "Message",
  test_cases: [
    {
      description: "éü is two bytes, aé too",
      value: { header: {}, text: "éü", lines: [{ words: "aé" }], footer: {} },
      decoded_value: { header: { size: 2 }, text: "éü", lines: [{ words_size: 2, words: "aé" }], footer: { size: 3 } },
      bytes: [0x02, 0x02, 0xe9, 0xfc, 0x01, 0x02, 0x61, 0xe9, 0x03],
    },
  ],
});

export const lengthOfUtf16StringTestSuite = defineTestSuite({
  name: "length_of_utf16_string",
  description: "length_of utf16 strings, which take two bytes per code unit",
  schema: lengthOfString("utf16"),
  test_type: "Message",
  test_cases: [
    {
      description: "é€ is four bytes, and a character outside of the basic plane too",
      value: { header: {}, text: "é€", lines: [{ words: "😀" }], footer: {} },
      decoded_value: { header: { size: 4 }, text: "é€", lines: [{ words_size: 4, words: "😀" }], footer: { size: 5 } },
      bytes: [0x04, 0x04, 0x00, 0xe9, 0x20, 0xac, 0x01, 0x04, 0xd8, 0x3d, 0xde, 0x00, 0x05],
    },
  ],
});

export const lengthOfStringAliasTestSuite = defineTestSuite({
  name: "length_of_string_alias",
  description: "length_of a field of a named type is the encoded size of that type, with a terminator or a prefix",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Name: { type: "string", kind: "null_terminated", encoding: "latin1" },
      Title: { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf16" },
      Message: {
        sequence: [
          { name: "name_size", type: "uint8", computed: { type: "length_of", target: "name" } },
          { name: "title_size", type: "uint8", computed: { type: "length_of", target: "title" } },
          { name: "name", type: "Name" },
          { name: "title", type: "Title" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "two latin1 characters, two of utf16",
      value: { name: "aé", title: "é€" },
      decoded_value: { name_size: 3, title_size: 5, name: "aé", title: "é€" },
      bytes: [0x03, 0x05, 0x61, 0xe9, 0x00, 0x04, 0x00, 0xe9, 0x20, 0xac],
    },
  ],
});

export const lengthOfConditionalStringTestSuite = defineTestSuite({
  name: "length_of_conditional_string",
  description: "length_of a utf16 string that is only there when a flag is set",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [
          { name: "has_text", type: "uint8" },
          { name: "size", type: "uint8", computed: { type: "length_of", target: "text" } },
          { name: "text", type: "string", kind: "field_referenced", length_field: "size", encoding: "utf16", conditional: "has_text == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "With the string",
      value: { has_text: 1, text: "aé" },
      decoded_value: { has_text: 1, size: 4, text: "aé" },
      bytes: [0x01, 0x04, 0x00, 0x61, 0x00, 0xe9],
    },
    {
      description: "Without the string",
      value: { has_text: 0 },
      decoded_value: { has_text: 0, size: 0 },
      bytes: [0x00, 0x00],
    },
  ],
});
