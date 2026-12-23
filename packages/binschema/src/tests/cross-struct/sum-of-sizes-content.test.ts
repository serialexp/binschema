// ABOUTME: What a sum_of_sizes counts of each kind of target
// ABOUTME: The content of inline strings, bytes and arrays, and all bytes of numbers and of named types

import type { BinarySchema } from "../../schema/binary-schema.js";
import { defineTestSuite } from "../../schema/test-schema.js";

const sumOf = (name: string, ...targets: string[]) => ({
  name, type: "uint8" as const, computed: { type: "sum_of_sizes" as const, targets },
});

export const sumOfSizesContentTestSuite = defineTestSuite({
  name: "sum_of_sizes_content",
  description: "sum_of_sizes counts inline strings, bytes and arrays without their prefix or terminator",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Pair": { sequence: [{ name: "a", type: "uint8" }, { name: "b", type: "uint16" }] },
      "Label": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
      "Header": {
        sequence: [
          sumOf("words_size", "../words"),
          sumOf("text_size", "../text"),
          sumOf("wide_size", "../wide"),
          sumOf("raw_size", "../raw"),
          sumOf("pairs_size", "../pairs"),
          sumOf("number_size", "../number"),
          sumOf("small_size", "../small"),
          sumOf("pair_size", "../pair"),
          sumOf("label_size", "../label"),
          sumOf("total", "../words", "../text", "../wide", "../raw", "../pairs", "../number", "../small", "../pair", "../label"),
        ],
      },
      "Message": {
        sequence: [
          { name: "header", type: "Header" },
          { name: "words", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
          { name: "text", type: "string", kind: "null_terminated", encoding: "utf8" },
          { name: "wide", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf16" },
          { name: "raw", type: "bytes", kind: "length_prefixed", length_type: "uint16" },
          { name: "pairs", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Pair" } },
          { name: "number", type: "uint32" },
          { name: "small", type: "varlength", encoding: "leb128" },
          { name: "pair", type: "Pair" },
          { name: "label", type: "Label" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Every kind of target",
      value: {
        header: {},
        words: [1, 2],
        text: "hé",
        wide: "ab",
        raw: [1, 2, 3],
        pairs: [{ a: 1, b: 2 }, { a: 3, b: 4 }],
        number: 5,
        small: 300,
        pair: { a: 7, b: 8 },
        label: "abc",
      },
      decoded_value: {
        header: {
          words_size: 4, text_size: 3, wide_size: 4, raw_size: 3, pairs_size: 6,
          number_size: 4, small_size: 2, pair_size: 3, label_size: 4, total: 33,
        },
        words: [1, 2],
        text: "hé",
        wide: "ab",
        raw: [1, 2, 3],
        pairs: [{ a: 1, b: 2 }, { a: 3, b: 4 }],
        number: 5,
        small: 300,
        pair: { a: 7, b: 8 },
        label: "abc",
      },
      bytes: [
        4, 3, 4, 3, 6, 4, 2, 3, 4, 33,      // header
        2, 0, 1, 0, 2,                      // words: a count and two of 2 bytes
        0x68, 0xc3, 0xa9, 0,                // text and its terminator
        4, 0, 0x61, 0, 0x62,                // wide: UTF-16 behind its byte length
        0, 3, 1, 2, 3,                      // raw
        2, 1, 0, 2, 3, 0, 4,                // pairs
        0, 0, 0, 5,                         // number
        0xac, 0x02,                         // small
        7, 0, 8,                            // pair
        3, 0x61, 0x62, 0x63,                // label: a type of its own, so its prefix counts
      ],
    },
    {
      description: "Empty content",
      value: { header: {}, words: [], text: "", wide: "", raw: [], pairs: [], number: 0, small: 0, pair: { a: 0, b: 0 }, label: "" },
      decoded_value: {
        header: {
          words_size: 0, text_size: 0, wide_size: 0, raw_size: 0, pairs_size: 0,
          number_size: 4, small_size: 1, pair_size: 3, label_size: 1, total: 9,
        },
        words: [], text: "", wide: "", raw: [], pairs: [], number: 0, small: 0, pair: { a: 0, b: 0 }, label: "",
      },
      bytes: [
        0, 0, 0, 0, 0, 4, 1, 3, 1, 9,
        0,
        0,
        0,
        0, 0,
        0,
        0, 0, 0, 0,
        0,
        0, 0, 0,
        0,
      ],
    },
  ],
});

export const sumOfSizesArrayKindsTestSuite = defineTestSuite({
  name: "sum_of_sizes_array_kinds",
  description: "sum_of_sizes counts the items of an array of any kind, and nothing of what is around them",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Entry": {
        sequence: [
          { name: "name", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
        ],
      },
      "Tagged": { sequence: [{ name: "tag", type: "uint8" }] },
      "Header": {
        sequence: [
          sumOf("framed_size", "../framed"),
          sumOf("sized_size", "../sized"),
          sumOf("numbers_size", "../numbers"),
          sumOf("steps_size", "../steps"),
          sumOf("ended_size", "../ended"),
        ],
      },
      "Message": {
        sequence: [
          { name: "header", type: "Header" },
          { name: "framed", type: "array", kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint16", items: { type: "Entry" } },
          { name: "sized", type: "array", kind: "byte_length_prefixed", length_type: "varlength", length_encoding: "leb128", items: { type: "Entry" } },
          { name: "numbers", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "varlength", encoding: "leb128" } },
          { name: "steps", type: "array", kind: "length_prefixed", length_type: "uint8", transform: "delta", items: { type: "varlength", encoding: "leb128" } },
          { name: "ended", type: "array", kind: "null_terminated", items: { type: "Tagged" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The items of each",
      value: {
        header: {},
        framed: [{ name: "ab" }, { name: "c" }],
        sized: [{ name: "d" }],
        numbers: [1, 300],
        steps: [300, 301, 302],
        ended: [{ tag: 1 }, { tag: 2 }],
      },
      decoded_value: {
        header: { framed_size: 5, sized_size: 2, numbers_size: 3, steps_size: 4, ended_size: 2 },
        framed: [{ name: "ab" }, { name: "c" }],
        sized: [{ name: "d" }],
        numbers: [1, 300],
        steps: [300, 301, 302],
        ended: [{ tag: 1 }, { tag: 2 }],
      },
      bytes: [
        5, 2, 3, 4, 2,                                  // header
        2, 0, 3, 2, 0x61, 0x62, 0, 2, 1, 0x63,          // framed: 3 + 2 bytes of items
        2, 1, 0x64,                                     // sized
        2, 1, 0xac, 0x02,                               // numbers
        3, 0xac, 0x02, 1, 1,                            // steps: 300 and then 1 more, twice
        1, 2, 0,                                        // ended
      ],
    },
  ],
});

export const sumOfSizesAbsentTestSuite = defineTestSuite({
  name: "sum_of_sizes_absent",
  description: "A field that is not there adds nothing to a sum_of_sizes, and of an optional only the value counts",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Pair": { sequence: [{ name: "a", type: "uint8" }, { name: "b", type: "uint16" }] },
      "Header": {
        sequence: [
          sumOf("extra_size", "../extra"),
          sumOf("pair_size", "../pair"),
          sumOf("number_size", "../number"),
          sumOf("maybe_size", "../maybe"),
          sumOf("list_size", "../list"),
          sumOf("total", "../extra", "../pair", "../number", "../maybe", "../list"),
        ],
      },
      "Message": {
        sequence: [
          { name: "present", type: "uint8" },
          { name: "header", type: "Header" },
          { name: "extra", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" }, conditional: "present == 1" },
          { name: "pair", type: "Pair", conditional: "present == 1" },
          { name: "number", type: "uint32", conditional: "present == 1" },
          { name: "maybe", type: "optional", value_type: "uint32" },
          { name: "list", type: "optional", value_type: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "All there",
      value: { present: 1, header: {}, extra: [1, 2], pair: { a: 3, b: 4 }, number: 5, maybe: 6, list: [7] },
      decoded_value: {
        present: 1,
        header: { extra_size: 4, pair_size: 3, number_size: 4, maybe_size: 4, list_size: 2, total: 17 },
        extra: [1, 2], pair: { a: 3, b: 4 }, number: 5, maybe: 6, list: [7],
      },
      bytes: [
        1,
        4, 3, 4, 4, 2, 17,
        2, 0, 1, 0, 2,
        3, 0, 4,
        0, 0, 0, 5,
        1, 0, 0, 0, 6,
        1, 1, 0, 7,
      ],
    },
    {
      description: "None there",
      value: { present: 0, header: {} },
      decoded_value: {
        present: 0,
        header: { extra_size: 0, pair_size: 0, number_size: 0, maybe_size: 0, list_size: 0, total: 0 },
      },
      bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
  ],
});

export const sumOfSizesPlacesTestSuite = defineTestSuite({
  name: "sum_of_sizes_places",
  description: "sum_of_sizes of fields before it, further out, inside another field, of a constant and of what it is in",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Part": {
        sequence: [
          { name: "words", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
          { name: "mark", type: "uint8" },
        ],
      },
      "Inner": { sequence: [sumOf("size", "../../title", "../before", "../part.words")] },
      "Middle": {
        sequence: [
          { name: "before", type: "bytes", kind: "length_prefixed", length_type: "uint8" },
          { name: "part", type: "Part" },
          { name: "inner", type: "Inner" },
        ],
      },
      "Header": { sequence: [sumOf("fixed_part", "../magic", "../header"), { name: "version", type: "uint8" }] },
      "Message": {
        sequence: [
          { name: "magic", type: "uint32", const: 0x01020304 },
          { name: "header", type: "Header" },
          { name: "middle", type: "Middle" },
          { name: "title", type: "string", kind: "null_terminated", encoding: "utf8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Each at its own depth",
      value: {
        header: { version: 9 },
        middle: { before: [1, 2, 3], part: { words: [1, 2], mark: 7 }, inner: {} },
        title: "hi",
      },
      decoded_value: {
        magic: 0x01020304,
        header: { fixed_part: 6, version: 9 },
        middle: { before: [1, 2, 3], part: { words: [1, 2], mark: 7 }, inner: { size: 9 } },
        title: "hi",
      },
      bytes: [
        1, 2, 3, 4,
        6, 9,                       // 4 for the constant and 2 for the header itself
        3, 1, 2, 3,                 // before: 3
        2, 0, 1, 0, 2, 7,           // part.words: 4
        9,                          // with the 2 of the title
        0x68, 0x69, 0,
      ],
    },
  ],
});

export const sumOfSizesPlacedTestSuite = defineTestSuite({
  name: "sum_of_sizes_placed",
  description: "sum_of_sizes, in front and behind, of a field whose size depends on the names before it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Label": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
      "LabelPointer": { type: "back_reference", offset_from: "message_start", target_type: "Label", storage: "uint16", endianness: "big_endian", offset_mask: "0x3FFF" },
      "Name": {
        type: "discriminated_union",
        discriminator: { peek: "uint8" },
        variants: [
          { type: "Label", when: "value < 0xC0" },
          { type: "LabelPointer", when: "value >= 0xC0" },
        ],
      },
      "Header": { sequence: [sumOf("size", "../second", "../mark")] },
      "Footer": { sequence: [sumOf("size", "../first", "../second")] },
      "Message": {
        sequence: [
          { name: "first", type: "Name" },
          { name: "header", type: "Header" },
          { name: "second", type: "Name" },
          { name: "mark", type: "uint8" },
          { name: "footer", type: "Footer" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The second name is a pointer to the first",
      value: { first: { type: "Label", value: "abc" }, header: {}, second: { type: "LabelPointer", value: "abc" }, mark: 9, footer: {} },
      decoded_value: {
        first: { type: "Label", value: "abc" }, header: { size: 3 }, second: { type: "LabelPointer", value: "abc" }, mark: 9, footer: { size: 6 },
      },
      bytes: [3, 0x61, 0x62, 0x63, 3, 0xc0, 0, 9, 6],
    },
    {
      description: "Another name is written in full",
      value: { first: { type: "Label", value: "abc" }, header: {}, second: { type: "Label", value: "d" }, mark: 9, footer: {} },
      decoded_value: {
        first: { type: "Label", value: "abc" }, header: { size: 3 }, second: { type: "Label", value: "d" }, mark: 9, footer: { size: 6 },
      },
      bytes: [3, 0x61, 0x62, 0x63, 3, 1, 0x64, 9, 6],
    },
  ],
});

/** A schema that is refused for what this path leads to. */
const refused = (name: string, description: string, target: string, error_message: string) => defineTestSuite({
  name, description, schema_validation_error: true, error_message,
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Header": { sequence: [{ name: "own", type: "uint8" }, sumOf("size", target)] },
      "Message": {
        sequence: [
          { name: "header", type: "Header" },
          { name: "flag", type: "bit", size: 3 },
          { name: "gap", type: "padding", align_to: 4 },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [{ description: "Refused", value: {}, bytes: [] }],
});

export const sumOfSizesSameStructTestSuite = refused(
  "sum_of_sizes_same_struct", "A sum_of_sizes needs targets in a struct around it", "own",
  "Computed field 'size' cannot add up 'own': it is no path to a field of a struct around this one, like '../field'");

export const sumOfSizesUnknownFieldTestSuite = refused(
  "sum_of_sizes_unknown_field", "A sum_of_sizes of a field that does not exist", "../nothing",
  "Computed field 'size' cannot add up '../nothing': no type has such a field");

export const sumOfSizesPaddingTestSuite = refused(
  "sum_of_sizes_padding", "Padding has no content", "../gap",
  "Computed field 'size' cannot add up '../gap': a 'padding' field has no content of whole bytes to count");

export const sumOfSizesBitsTestSuite = refused(
  "sum_of_sizes_bits", "Some bits are no number of bytes", "../flag",
  "Computed field 'size' cannot add up '../flag': a 'bit' field has no content of whole bytes to count");
