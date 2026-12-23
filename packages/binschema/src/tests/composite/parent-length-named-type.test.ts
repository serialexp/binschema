// ABOUTME: length_of ../field where the field has a named type, or is a union: its encoded size, as for a field next to it
// ABOUTME: An inline array counts its items and an inline string its text, wherever the length is

import type { BinarySchema } from "../../schema/binary-schema.js";
import { defineTestSuite } from "../../schema/test-schema.js";

const lengthOf = (name: string, target: string, type = "uint8") => ({ name, type, computed: { type: "length_of", target } });

const NAMED_TYPES = {
  "Name": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
  "Numbers": { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
  "Body": {
    sequence: [
      { name: "id", type: "uint16" },
      { name: "note", type: "string", kind: "null_terminated", encoding: "ascii" },
    ],
  },
};

export const parentLengthNamedTypeTestSuite = defineTestSuite({
  name: "parent_length_named_type",
  description: "length_of a string, an array and a struct that are types of their own, from a struct next to them and from their own struct",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAMED_TYPES,
      "Sizes": { sequence: [lengthOf("name_size", "../name"), lengthOf("items_size", "../items"), lengthOf("body_size", "../body")] },
      "Message": {
        sequence: [
          { name: "before", type: "Sizes" },
          lengthOf("name_size", "name"),
          lengthOf("items_size", "items"),
          lengthOf("body_size", "body"),
          { name: "name", type: "Name" },
          { name: "items", type: "Numbers" },
          { name: "body", type: "Body" },
          { name: "after", type: "Sizes" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The prefixes and the terminator are part of the sizes",
      value: { before: {}, name: "hé", items: [1, 2], body: { id: 7, note: "ab" }, after: {} },
      decoded_value: {
        before: { name_size: 4, items_size: 5, body_size: 5 },
        name_size: 4, items_size: 5, body_size: 5,
        name: "hé", items: [1, 2], body: { id: 7, note: "ab" },
        after: { name_size: 4, items_size: 5, body_size: 5 },
      },
      bytes: [
        4, 5, 5,
        4, 5, 5,
        3, 0x68, 0xc3, 0xa9,
        2, 0, 1, 0, 2,
        0, 7, 0x61, 0x62, 0,
        4, 5, 5,
      ],
    },
    {
      description: "Nothing in them",
      value: { before: {}, name: "", items: [], body: { id: 7, note: "" }, after: {} },
      decoded_value: {
        before: { name_size: 1, items_size: 1, body_size: 3 },
        name_size: 1, items_size: 1, body_size: 3,
        name: "", items: [], body: { id: 7, note: "" },
        after: { name_size: 1, items_size: 1, body_size: 3 },
      },
      bytes: [1, 1, 3, 1, 1, 3, 0, 0, 0, 7, 0, 1, 1, 3],
    },
  ],
});

export const parentLengthSharedHeaderTestSuite = defineTestSuite({
  name: "parent_length_shared_header",
  description: "One header in messages whose body has another type each: a struct, bytes, a string of its own type and a choice",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAMED_TYPES,
      "Header": { sequence: [lengthOf("size", "../body", "uint16")] },
      "WithStruct": { sequence: [{ name: "header", type: "Header" }, { name: "body", type: "Body" }] },
      "WithBytes": { sequence: [{ name: "header", type: "Header" }, { name: "body", type: "bytes", kind: "length_prefixed", length_type: "uint8" }] },
      "WithName": { sequence: [{ name: "header", type: "Header" }, { name: "body", type: "Name" }] },
      "Small": { sequence: [{ name: "tag", type: "uint8", const: 1 }] },
      "Large": { sequence: [{ name: "tag", type: "uint8", const: 2 }, { name: "value", type: "uint32" }] },
      "WithChoice": { sequence: [{ name: "header", type: "Header" }, { name: "body", type: "choice", choices: [{ type: "Small" }, { type: "Large" }] }] },
      "Message": {
        sequence: [
          { name: "a", type: "WithStruct" },
          { name: "b", type: "WithBytes" },
          { name: "c", type: "WithName" },
          { name: "d", type: "WithChoice" },
          { name: "e", type: "WithChoice" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The bytes are counted without their prefix, the string of its own type with it",
      value: {
        a: { header: {}, body: { id: 1, note: "abc" } },
        b: { header: {}, body: [9, 8] },
        c: { header: {}, body: "xyz" },
        d: { header: {}, body: { type: "Small" } },
        e: { header: {}, body: { type: "Large", value: 5 } },
      },
      decoded_value: {
        a: { header: { size: 6 }, body: { id: 1, note: "abc" } },
        b: { header: { size: 2 }, body: [9, 8] },
        c: { header: { size: 4 }, body: "xyz" },
        d: { header: { size: 1 }, body: { type: "Small", tag: 1 } },
        e: { header: { size: 5 }, body: { type: "Large", tag: 2, value: 5 } },
      },
      bytes: [
        0, 6, 0, 1, 0x61, 0x62, 0x63, 0,
        0, 2, 2, 9, 8,
        0, 4, 3, 0x78, 0x79, 0x7a,
        0, 1, 1,
        0, 5, 2, 0, 0, 0, 5,
      ],
    },
  ],
});

export const parentLengthOfItselfTestSuite = defineTestSuite({
  name: "parent_length_of_itself",
  description: "length_of the struct that the length is in, two levels up, whole and without the header",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Header": { sequence: [{ name: "kind", type: "uint8" }, lengthOf("size", "../../record", "uint16"), { name: "rest", type: "uint16", computed: { type: "length_of", target: "../../record", offset: -5 } }] },
      "Record": {
        sequence: [{ name: "header", type: "Header" }, { name: "data", type: "bytes", kind: "length_prefixed", length_type: "uint8" }],
      },
      "Message": { sequence: [{ name: "record", type: "Record" }, { name: "end", type: "uint8" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The size includes the header of 5 bytes, which the other one leaves out",
      value: { record: { header: { kind: 3 }, data: [1, 2, 3, 4] }, end: 0xee },
      decoded_value: { record: { header: { kind: 3, size: 10, rest: 5 }, data: [1, 2, 3, 4] }, end: 0xee },
      bytes: [3, 0, 10, 0, 5, 4, 1, 2, 3, 4, 0xee],
    },
  ],
});

export const parentLengthVarlengthTestSuite = defineTestSuite({
  name: "parent_length_varlength",
  description: "A length of variable width of a struct around it, which has a length of variable width itself",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Footer": { sequence: [{ name: "size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../body" } }] },
      "Inner": { sequence: [{ name: "size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../data" } }] },
      "Body": {
        sequence: [
          { name: "inner", type: "Inner" },
          { name: "data", type: "bytes", kind: "length_prefixed", length_type: "uint8" },
        ],
      },
      "Message": { sequence: [{ name: "body", type: "Body" }, { name: "footer", type: "Footer" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "One byte each",
      value: { body: { inner: {}, data: [1, 2] }, footer: {} },
      decoded_value: { body: { inner: { size: 2 }, data: [1, 2] }, footer: { size: 4 } },
      bytes: [2, 2, 1, 2, 4],
    },
    {
      description: "Two bytes each: 130 data bytes, their size of 2 bytes and prefix of 1",
      value: { body: { inner: {}, data: Array(130).fill(7) }, footer: {} },
      decoded_value: { body: { inner: { size: 130 }, data: Array(130).fill(7) }, footer: { size: 133 } },
      bytes: [0x82, 0x01, 130, ...Array(130).fill(7), 0x85, 0x01],
    },
  ],
});

export const selectedLengthNamedTypeTestSuite = defineTestSuite({
  name: "selected_length_named_type",
  description: "length_of a field of a selected item: the encoded size when the field has a named type, else its content",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAMED_TYPES,
      "Chunk": {
        sequence: [
          { name: "name", type: "Name" },
          { name: "body", type: "Body" },
          { name: "data", type: "bytes", kind: "length_prefixed", length_type: "uint8" },
        ],
      },
      "Index": {
        sequence: [
          lengthOf("name_size", "../chunks[first<Chunk>].name"),
          lengthOf("body_size", "../chunks[last<Chunk>].body"),
          lengthOf("data_size", "../chunks[last<Chunk>].data"),
        ],
      },
      "Message": {
        sequence: [
          { name: "chunks", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Chunk" } },
          { name: "index", type: "Index" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Of the first and the last of two",
      value: {
        chunks: [{ name: "abc", body: { id: 1, note: "" }, data: [1] }, { name: "d", body: { id: 2, note: "xy" }, data: [2, 3] }],
        index: {},
      },
      decoded_value: {
        chunks: [{ name: "abc", body: { id: 1, note: "" }, data: [1] }, { name: "d", body: { id: 2, note: "xy" }, data: [2, 3] }],
        index: { name_size: 4, body_size: 5, data_size: 2 },
      },
      bytes: [
        2,
        3, 0x61, 0x62, 0x63, 0, 1, 0, 1, 1,
        1, 0x64, 0, 2, 0x78, 0x79, 0, 2, 2, 3,
        4, 5, 2,
      ],
    },
  ],
});

export const parentLengthNestedPathTestSuite = defineTestSuite({
  name: "parent_length_nested_path",
  description: "length_of a field inside a struct next to the one with the length: a string of its own type and an inline one",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAMED_TYPES,
      "Sizes": { sequence: [lengthOf("name_size", "../head.name"), lengthOf("text_size", "../head.text")] },
      "Head": {
        sequence: [
          { name: "name", type: "Name" },
          { name: "text", type: "string", kind: "null_terminated", encoding: "ascii" },
        ],
      },
      "Message": { sequence: [{ name: "sizes", type: "Sizes" }, { name: "head", type: "Head" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "With its prefix, and without its terminator",
      value: { sizes: {}, head: { name: "ab", text: "xyz" } },
      decoded_value: { sizes: { name_size: 3, text_size: 3 }, head: { name: "ab", text: "xyz" } },
      bytes: [3, 3, 2, 0x61, 0x62, 0x78, 0x79, 0x7a, 0],
    },
  ],
});
