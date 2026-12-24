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
      error_code: "INVALID_VALUE",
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

const NAME_TYPES = {
  "Label": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
  "LabelPointer": {
    type: "back_reference", storage: "uint16", endianness: "big_endian",
    offset_mask: "0x3FFF", offset_from: "message_start", target_type: "Label",
  },
  "Name": {
    type: "discriminated_union",
    discriminator: { peek: "uint8" },
    variants: [{ type: "Label", when: "value < 0xC0" }, { type: "LabelPointer", when: "value >= 0xC0" }],
  },
};

const label = (value: string) => ({ type: "Label", value });
const pointer = (value: string) => ({ type: "LabelPointer", value });
const ABC = [3, 0x61, 0x62, 0x63];

export const lengthInContextWrittenBeforeTestSuite = defineTestSuite({
  name: "length_in_context_written_before",
  description: "length_of a field in front of it that wrote a name in full, which a back reference could point to by now",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAME_TYPES,
      "Message": {
        sequence: [
          { name: "first", type: "Name" },
          { name: "first_size", type: "uint8", computed: { type: "length_of", target: "first" } },
          { name: "second", type: "Name" },
          { name: "second_size", type: "uint8", computed: { type: "length_of", target: "second" } },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Nothing to point to yet, and then the first name",
      value: { first: pointer("abc"), second: pointer("abc") },
      decoded_value: { first: label("abc"), first_size: 4, second: pointer("abc"), second_size: 2 },
      bytes: [...ABC, 4, 0xc0, 0x00, 2],
    },
  ],
});

export const lengthInContextWrittenBeforeNestedTestSuite = defineTestSuite({
  name: "length_in_context_written_before_nested",
  description: "length_of ../field for fields that were written with names in between, some of them under a condition",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAME_TYPES,
      "Sizes": {
        sequence: [
          { name: "first", type: "uint8", computed: { type: "length_of", target: "../first" } },
          { name: "second", type: "uint8", computed: { type: "length_of", target: "../second" } },
          { name: "extra", type: "uint8", computed: { type: "length_of", target: "../extra" } },
        ],
      },
      "Message": {
        sequence: [
          { name: "has_extra", type: "uint8" },
          { name: "first", type: "Name" },
          { name: "second", type: "Name" },
          { name: "extra", type: "Name", conditional: "has_extra == 1" },
          { name: "extra_size", type: "uint8", computed: { type: "length_of", target: "extra" } },
          { name: "sizes", type: "Sizes" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The same name three times",
      value: { has_extra: 1, first: pointer("abc"), second: pointer("abc"), extra: pointer("abc"), sizes: {} },
      decoded_value: {
        has_extra: 1, first: label("abc"), second: pointer("abc"), extra: pointer("abc"), extra_size: 2,
        sizes: { first: 4, second: 2, extra: 2 },
      },
      bytes: [1, ...ABC, 0xc0, 0x01, 0xc0, 0x01, 2, 4, 2, 2],
    },
    {
      description: "Without the field under a condition",
      value: { has_extra: 0, first: label("abc"), second: pointer("abc"), sizes: {} },
      decoded_value: {
        has_extra: 0, first: label("abc"), second: pointer("abc"), extra_size: 0,
        sizes: { first: 4, second: 2, extra: 0 },
      },
      bytes: [0, ...ABC, 0xc0, 0x01, 0, 4, 2, 0],
    },
  ],
});

export const lengthInContextBeforeNamesTestSuite = defineTestSuite({
  name: "length_in_context_before_names",
  description: "length_of the field right behind it, where a name is a pointer to an earlier field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAME_TYPES,
      "Message": {
        sequence: [
          { name: "first", type: "Name" },
          { name: "second_size", type: "uint8", computed: { type: "length_of", target: "second" } },
          { name: "second", type: "Name" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "A name that is there already",
      value: { first: label("abc"), second: pointer("abc") },
      decoded_value: { first: label("abc"), second_size: 2, second: pointer("abc") },
      bytes: [...ABC, 2, 0xc0, 0x00],
    },
    {
      description: "Another name",
      value: { first: label("abc"), second: pointer("a") },
      decoded_value: { first: label("abc"), second_size: 2, second: label("a") },
      bytes: [...ABC, 2, 1, 0x61],
    },
  ],
});

export const backReferenceItemsTestSuite = defineTestSuite({
  name: "back_reference_length_prefixed_items",
  description: "Back references between the items of an array in which each has its size in front of it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAME_TYPES,
      "Message": {
        sequence: [
          {
            name: "names", type: "array", kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint8",
            items: { type: "Name" },
          },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The second item points into the first",
      value: { names: [pointer("abc"), pointer("abc")] },
      decoded_value: { names: [label("abc"), pointer("abc")] },
      bytes: [2, 4, ...ABC, 2, 0xc0, 0x02],
    },
    {
      description: "Of two equal texts, the first one is pointed to",
      value: { names: [label("abc"), label("abc"), pointer("abc")] },
      bytes: [3, 4, ...ABC, 4, ...ABC, 2, 0xc0, 0x02],
    },
  ],
});

export const lengthInContextOfItselfTestSuite = defineTestSuite({
  name: "length_in_context_of_itself",
  description: "length_of the struct that the length is in, behind a name in that struct",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAME_TYPES,
      "Body": {
        sequence: [
          { name: "name", type: "Name" },
          { name: "size", type: "uint8", computed: { type: "length_of", target: "../body" } },
          { name: "again", type: "Name" },
        ],
      },
      "Message": {
        sequence: [
          { name: "body", type: "Body" },
          { name: "after", type: "uint8", computed: { type: "length_of", target: "body" } },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "A new name, and a pointer to it",
      value: { body: { name: pointer("abc"), again: pointer("abc") } },
      decoded_value: { body: { name: label("abc"), size: 7, again: pointer("abc") }, after: 7 },
      bytes: [...ABC, 7, 0xc0, 0x00, 7],
    },
  ],
});
