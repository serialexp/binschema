// ABOUTME: length_of a struct whose own size depends on the message around it: a varlength in it has another length
// ABOUTME: Measuring such a struct on its own cannot find what its references point to

import type { BinarySchema } from "../../schema/binary-schema.js";
import { defineTestSuite } from "../../schema/test-schema.js";

const BYTES_200 = Array.from({ length: 200 }, (_, i) => i);

export const lengthInContextParentTestSuite = defineTestSuite({
  name: "length_in_context_parent",
  description: "length_of a struct with a varlength length_of ../field, in front of the struct and behind it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Trailer": {
        sequence: [
          { name: "size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../body" } },
          { name: "end", type: "uint8", const: 0xee },
        ],
      },
      "Message": {
        sequence: [
          { name: "before", type: "uint8", computed: { type: "length_of", target: "trailer" } },
          { name: "body", type: "bytes", kind: "length_prefixed", length_type: "uint8" },
          { name: "trailer", type: "Trailer" },
          { name: "after", type: "uint8", computed: { type: "length_of", target: "trailer" } },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "A size of one byte",
      value: { body: [1, 2, 3], trailer: {} },
      decoded_value: { before: 2, body: [1, 2, 3], trailer: { size: 3, end: 0xee }, after: 2 },
      bytes: [2, 3, 1, 2, 3, 3, 0xee, 2],
    },
    {
      description: "A size of two bytes",
      value: { body: BYTES_200, trailer: {} },
      decoded_value: { before: 3, body: BYTES_200, trailer: { size: 200, end: 0xee }, after: 3 },
      bytes: [3, 200, ...BYTES_200, 0xc8, 0x01, 0xee, 3], // 200 = 1 * 128 + 72
    },
  ],
});

export const lengthInContextSelectorTestSuite = defineTestSuite({
  name: "length_in_context_selector",
  description: "length_of a struct with varlength lengths of the items of an array around it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Chunk": {
        sequence: [{ name: "data", type: "bytes", kind: "length_prefixed", length_type: "uint8" }],
      },
      "Entry": {
        sequence: [
          {
            name: "size", type: "varlength", encoding: "leb128",
            computed: { type: "length_of", target: "../../chunks[corresponding<Chunk>]" },
          },
        ],
      },
      "Index": {
        sequence: [{ name: "entries", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } }],
      },
      "Message": {
        sequence: [
          { name: "chunks", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Chunk" } },
          { name: "index", type: "Index" },
          { name: "index_size", type: "uint8", computed: { type: "length_of", target: "index" } },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "A chunk of 4 bytes and one of 201",
      value: { chunks: [{ data: [1, 2, 3] }, { data: BYTES_200 }], index: { entries: [{}, {}] } },
      decoded_value: {
        chunks: [{ data: [1, 2, 3] }, { data: BYTES_200 }],
        index: { entries: [{ size: 4 }, { size: 201 }] },
        index_size: 4,
      },
      bytes: [2, 3, 1, 2, 3, 200, ...BYTES_200, 2, 4, 0xc9, 0x01, 4], // 201 = 1 * 128 + 73
    },
    {
      description: "An entry without a chunk",
      value: { chunks: [{ data: [1] }], index: { entries: [{}, {}] } },
      should_error_on_encode: true,
    },
  ],
});

const CONTEXT_UNIONS = {
  "choice": { type: "choice", choices: [{ type: "Sized" }, { type: "Plain" }] },
  "discriminated_union": {
    type: "discriminated_union",
    discriminator: { peek: "uint8" },
    variants: [{ type: "Sized", when: "value == 1" }, { type: "Plain", when: "value == 2" }],
  },
};

const unionSchema = (union: keyof typeof CONTEXT_UNIONS) => ({
  config: { endianness: "big_endian" },
  types: {
    "Sized": {
      sequence: [
        { name: "tag", type: "uint8", const: 1 },
        { name: "size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../body" } },
      ],
    },
    "Plain": { sequence: [{ name: "tag", type: "uint8", const: 2 }] },
    "Message": {
      sequence: [
        { name: "body", type: "bytes", kind: "length_prefixed", length_type: "uint8" },
        { name: "trailer", ...CONTEXT_UNIONS[union] },
        { name: "after", type: "uint8", computed: { type: "length_of", target: "trailer" } },
      ],
    },
  },
} as BinarySchema);

export const lengthInContextChoiceTestSuite = defineTestSuite({
  name: "length_in_context_choice",
  description: "length_of a choice with a variant whose size depends on the struct around it",
  schema: unionSchema("choice"),
  test_type: "Message",
  test_cases: [
    {
      description: "The variant with a size of two bytes",
      value: { body: BYTES_200, trailer: { type: "Sized" } },
      decoded_value: { body: BYTES_200, trailer: { type: "Sized", tag: 1, size: 200 }, after: 3 },
      bytes: [200, ...BYTES_200, 1, 0xc8, 0x01, 3],
    },
    {
      description: "The variant without a size",
      value: { body: [5], trailer: { type: "Plain" } },
      decoded_value: { body: [5], trailer: { type: "Plain", tag: 2 }, after: 1 },
      bytes: [1, 5, 2, 1],
    },
  ],
});

export const lengthInContextUnionTestSuite = defineTestSuite({
  name: "length_in_context_union",
  description: "length_of a discriminated_union with a variant whose size depends on the struct around it",
  schema: unionSchema("discriminated_union"),
  test_type: "Message",
  test_cases: [
    {
      description: "The variant with a size of two bytes",
      value: { body: BYTES_200, trailer: { type: "Sized", value: {} } },
      decoded_value: { body: BYTES_200, trailer: { type: "Sized", value: { tag: 1, size: 200 } }, after: 3 },
      bytes: [200, ...BYTES_200, 1, 0xc8, 0x01, 3],
    },
    {
      description: "The variant without a size",
      value: { body: [5], trailer: { type: "Plain", value: {} } },
      decoded_value: { body: [5], trailer: { type: "Plain", value: { tag: 2 } }, after: 1 },
      bytes: [1, 5, 2, 1],
    },
  ],
});
