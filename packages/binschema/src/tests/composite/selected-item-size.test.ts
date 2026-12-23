import type { BinarySchema } from "../../schema/binary-schema.js";
import { defineTestSuite } from "../../schema/test-schema.js";

const bytes = (count: number) => Array.from({ length: count }, (_, i) => i % 251);

const itemsIndex = (path: string) => ({
  sequence: [
    { name: "total", type: "uint16" as const, computed: { type: "sum_of_type_sizes" as const, target: `${path}items`, element_type: "Entry" } },
    { name: "first", type: "uint16" as const, computed: { type: "length_of" as const, target: `${path}items[first<Entry>]` } },
    { name: "last", type: "uint16" as const, computed: { type: "length_of" as const, target: `${path}items[last<Entry>]` } },
  ],
});

/**
 * The size of an item depends on a field of the struct with the array. The structs that
 * ask for it are elsewhere, where the same `../` path leads somewhere else.
 */
export const selectedItemSizeParentTestSuite = defineTestSuite({
  name: "selected_item_size_parent",
  description: "The size of an array item that measures a field next to the array",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Entry: {
        sequence: [
          { name: "payload_size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../payload" } },
          { name: "id", type: "uint8" },
        ],
      },
      Index: itemsIndex("../../"),
      Header: { sequence: [{ name: "index", type: "Index" }, { name: "mark", type: "uint8" }] },
      Message: {
        sequence: [
          { name: "header", type: "Header" },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
          { name: "payload", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
          { name: "footer", type: "Header" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Items of two bytes",
      value: { header: { index: {}, mark: 9 }, items: [{ id: 1 }, { id: 2 }], payload: [7, 8, 9], footer: { index: {}, mark: 10 } },
      decoded_value: {
        header: { index: { total: 4, first: 2, last: 2 }, mark: 9 },
        items: [{ payload_size: 3, id: 1 }, { payload_size: 3, id: 2 }],
        payload: [7, 8, 9],
        footer: { index: { total: 4, first: 2, last: 2 }, mark: 10 },
      },
      bytes: [
        0, 4, 0, 2, 0, 2, 9,
        2, 3, 1, 3, 2,
        3, 7, 8, 9,
        0, 4, 0, 2, 0, 2, 10,
      ],
    },
    {
      description: "A longer payload makes them three bytes",
      value: { header: { index: {}, mark: 9 }, items: [{ id: 1 }, { id: 2 }], payload: bytes(200), footer: { index: {}, mark: 10 } },
      decoded_value: {
        header: { index: { total: 6, first: 3, last: 3 }, mark: 9 },
        items: [{ payload_size: 200, id: 1 }, { payload_size: 200, id: 2 }],
        payload: bytes(200),
        footer: { index: { total: 6, first: 3, last: 3 }, mark: 10 },
      },
      bytes: [
        0, 6, 0, 3, 0, 3, 9,
        2, 0xc8, 1, 1, 0xc8, 1, 2,
        200, ...bytes(200),
        0, 6, 0, 3, 0, 3, 10,
      ],
    },
  ],
});

const longName = "n".repeat(130);
const longNameBytes = Array.from(longName, () => 0x6e);

/** The size of an item depends on the item of another array with the same index. */
export const selectedItemSizeCorrespondingTestSuite = defineTestSuite({
  name: "selected_item_size_corresponding",
  description: "The size of an array item that measures the corresponding item of another array",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Name: { sequence: [{ name: "text", type: "string", kind: "null_terminated", encoding: "ascii" }] },
      Entry: {
        sequence: [
          { name: "name_size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../names[corresponding<Name>]" } },
          { name: "id", type: "uint8" },
        ],
      },
      Index: itemsIndex("../"),
      Message: {
        sequence: [
          { name: "index", type: "Index" },
          { name: "names", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Name" } },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
          { name: "after", type: "Index" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Items of three and two bytes",
      value: { index: {}, items: [{ id: 1 }, { id: 2 }], names: [{ text: longName }, { text: "b" }], after: {} },
      decoded_value: {
        index: { total: 5, first: 3, last: 2 },
        items: [{ name_size: 131, id: 1 }, { name_size: 2, id: 2 }],
        names: [{ text: longName }, { text: "b" }],
        after: { total: 5, first: 3, last: 2 },
      },
      bytes: [
        0, 5, 0, 3, 0, 2,
        2, ...longNameBytes, 0, 0x62, 0,
        2, 0x83, 1, 1, 2, 2,
        0, 5, 0, 3, 0, 2,
      ],
    },
    {
      description: "Items of two and three bytes",
      value: { index: {}, items: [{ id: 1 }, { id: 2 }], names: [{ text: "b" }, { text: longName }], after: {} },
      decoded_value: {
        index: { total: 5, first: 2, last: 3 },
        items: [{ name_size: 2, id: 1 }, { name_size: 131, id: 2 }],
        names: [{ text: "b" }, { text: longName }],
        after: { total: 5, first: 2, last: 3 },
      },
      bytes: [
        0, 5, 0, 2, 0, 3,
        2, 0x62, 0, ...longNameBytes, 0,
        2, 2, 1, 0x83, 1, 2,
        0, 5, 0, 2, 0, 3,
      ],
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
  "Entry": { sequence: [{ name: "id", type: "uint8" }, { name: "name", type: "Name" }] },
};

const label = (value: string) => ({ type: "Label", value });
const pointer = (value: string) => ({ type: "LabelPointer", value });
const ABC = [3, 0x61, 0x62, 0x63];

/** The size of an item depends on the names in the items before it. */
export const selectedItemSizeNamesTestSuite = defineTestSuite({
  name: "selected_item_size_names",
  description: "The sizes of array items that point back to names, asked for in front of the array and behind it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAME_TYPES,
      "Index": itemsIndex("../"),
      "Message": {
        sequence: [
          { name: "index", type: "Index" },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
          { name: "after", type: "Index" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "A name and a pointer to it",
      value: { index: {}, items: [{ id: 1, name: pointer("abc") }, { id: 2, name: pointer("abc") }], after: {} },
      decoded_value: {
        index: { total: 8, first: 5, last: 3 },
        items: [{ id: 1, name: label("abc") }, { id: 2, name: pointer("abc") }],
        after: { total: 8, first: 5, last: 3 },
      },
      bytes: [0, 8, 0, 5, 0, 3, 2, 1, ...ABC, 2, 0xc0, 0x08, 0, 8, 0, 5, 0, 3],
    },
  ],
});

/** The items are measured before a name is written that they then point to. */
export const selectedItemSizeNameBetweenTestSuite = defineTestSuite({
  name: "selected_item_size_name_between",
  description: "A size in front of an array that is not what its items turn out to take is an error",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAME_TYPES,
      "Index": { sequence: [itemsIndex("../").sequence[0]] },
      "Message": {
        sequence: [
          { name: "index", type: "Index" },
          { name: "name", type: "Name" },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Another name in between changes nothing",
      value: { index: {}, name: pointer("a"), items: [{ id: 1, name: pointer("abc") }] },
      decoded_value: { index: { total: 5 }, name: label("a"), items: [{ id: 1, name: label("abc") }] },
      bytes: [0, 5, 1, 0x61, 1, 1, ...ABC],
    },
  ],
});

/** The array is a type of its own, with items of a union that has the sums as a member. */
export const selectedItemSizeUnionTestSuite = defineTestSuite({
  name: "selected_item_size_union",
  description: "An item of a named array of a union with the sizes of the others, which depend on a field elsewhere",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...NAME_TYPES,
      "Data": {
        sequence: [
          { name: "tag", type: "uint8", const: 1 },
          { name: "body_size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../body" } },
          { name: "name", type: "Name" },
        ],
      },
      "End": {
        sequence: [
          { name: "tag", type: "uint8", const: 2 },
          { name: "name", type: "Name" },
          { name: "total", type: "uint16", computed: { type: "sum_of_type_sizes", target: "../items", element_type: "Data" } },
          { name: "last", type: "uint16", computed: { type: "length_of", target: "../items[last<Data>]" } },
          { name: "own", type: "uint16", computed: { type: "length_of", target: "../items[first<End>]", offset: -1 } },
          { name: "again", type: "Name" },
        ],
      },
      "List": {
        type: "array", kind: "length_prefixed", length_type: "uint8",
        items: { type: "choice", choices: [{ type: "Data" }, { type: "End" }] },
      },
      "Message": {
        sequence: [
          { name: "body", type: "bytes", kind: "length_prefixed", length_type: "uint8" },
          { name: "items", type: "List" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The sums between the items that they count",
      value: {
        body: [7],
        items: [
          { type: "Data", name: pointer("abc") },
          { type: "End", name: pointer("xy"), again: pointer("xy") },
          { type: "Data", name: pointer("xy") },
          { type: "Data", name: pointer("z") },
        ],
      },
      decoded_value: {
        body: [7],
        items: [
          { type: "Data", tag: 1, body_size: 1, name: label("abc") },
          { type: "End", tag: 2, name: label("xy"), total: 14, last: 4, own: 11, again: pointer("xy") },
          { type: "Data", tag: 1, body_size: 1, name: pointer("xy") },
          { type: "Data", tag: 1, body_size: 1, name: label("z") },
        ],
      },
      bytes: [
        1, 7,
        4,
        1, 1, ...ABC,
        2, 2, 0x78, 0x79, 0, 14, 0, 4, 0, 11, 0xc0, 0x0a,
        1, 1, 0xc0, 0x0a,
        1, 1, 1, 0x7a,
      ],
    },
  ],
});
