// ABOUTME: corresponding<T> selectors that are not in the array's items themselves but
// ABOUTME: deeper inside them, and in arrays that frame their items.
// ABOUTME: Also selectors on items that have a field called "type".

import { defineTestSuite } from "../../schema/test-schema.js";

const data = { name: "data", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Data" } };
const Data = {
  sequence: [{ name: "value", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } }],
};

/** `data` twice, then entries whose `inner` looks up the data with the same index. */
const nestedSchema = (entries: Record<string, unknown>, computed: Record<string, unknown>) => ({
  config: { endianness: "big_endian" as const },
  types: {
    Data,
    Inner: { sequence: [{ name: "ref", type: "uint8", computed }] },
    Entry: { sequence: [{ name: "tag", type: "uint8" }, { name: "inner", type: "Inner" }] },
    Message: { sequence: [data, { name: "entries", type: "array", items: { type: "Entry" }, ...entries }] },
  },
});

const value = {
  data: [{ value: [0x61] }, { value: [0x62, 0x63] }],
  entries: [{ tag: 7, inner: {} }, { tag: 8, inner: {} }],
};
const decoded = (first: number, second: number) => ({
  data: value.data,
  entries: [{ tag: 7, inner: { ref: first } }, { tag: 8, inner: { ref: second } }],
});
const dataBytes = [2, 1, 0x61, 2, 0x62, 0x63];

export const correspondingInsideItemTestSuite = defineTestSuite({
  name: "corresponding_inside_item",
  description: "position_of a corresponding<T> item, from a struct inside the items of another array",
  schema: nestedSchema(
    { kind: "length_prefixed", length_type: "uint8" },
    { type: "position_of", target: "../../data[corresponding<Data>]" },
  ),
  test_type: "Message",
  test_cases: [
    {
      description: "Every entry points to its own data",
      value,
      decoded_value: decoded(1, 3),
      bytes: [...dataBytes, 2, 7, 1, 8, 3],
    },
  ],
});

export const correspondingInFramedArrayTestSuite = defineTestSuite({
  name: "corresponding_in_framed_array",
  description: "length_of a corresponding<T> item's field, from an array with its size in bytes in front",
  schema: nestedSchema(
    { kind: "byte_length_prefixed", length_type: "uint8" },
    { type: "length_of", target: "../../data[corresponding<Data>].value" },
  ),
  test_type: "Message",
  test_cases: [
    {
      description: "Every entry has the length of its own data",
      value,
      decoded_value: decoded(1, 2),
      bytes: [...dataBytes, 4, 7, 1, 8, 2],
    },
  ],
});

export const correspondingInFramedItemsTestSuite = defineTestSuite({
  name: "corresponding_in_framed_items",
  description: "length_of a corresponding<T> item's field, from items that each have their size in front",
  schema: nestedSchema(
    { kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint8" },
    { type: "length_of", target: "../../data[corresponding<Data>].value" },
  ),
  test_type: "Message",
  test_cases: [
    {
      description: "Every entry has the length of its own data",
      value,
      decoded_value: decoded(1, 2),
      bytes: [...dataBytes, 2, 2, 7, 1, 2, 8, 2],
    },
  ],
});

/** Entries that point to the first and last item of an array before them, and to their own. */
const framedPositions = (framing: Record<string, unknown>) => ({
  config: { endianness: "big_endian" as const },
  types: {
    Data,
    Index: {
      sequence: [
        { name: "first_at", type: "uint8", computed: { type: "position_of", target: "../data[first<Data>]" } },
        { name: "last_at", type: "uint8", computed: { type: "position_of", target: "../data[last<Data>]" } },
      ],
    },
    Entry: {
      sequence: [{ name: "at", type: "uint8", computed: { type: "position_of", target: "../data[corresponding<Data>]" } }],
    },
    Message: {
      sequence: [
        { ...data, ...framing },
        { name: "entries", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
        { name: "index", type: "Index" },
      ],
    },
  },
});

export const positionInFramedArrayTestSuite = defineTestSuite({
  name: "position_in_framed_array",
  description: "position_of the items of an array with its size in bytes in front",
  schema: framedPositions({ kind: "byte_length_prefixed", length_type: "uint16" }),
  test_type: "Message",
  test_cases: [
    {
      description: "The items start after the size",
      value: { data: value.data, entries: [{}, {}], index: {} },
      decoded_value: { data: value.data, entries: [{ at: 2 }, { at: 4 }], index: { first_at: 2, last_at: 4 } },
      bytes: [0, 5, 1, 0x61, 2, 0x62, 0x63, 2, 2, 4, 2, 4],
    },
  ],
});

export const positionInFramedItemsTestSuite = defineTestSuite({
  name: "position_in_framed_items",
  description: "position_of items that each have their size in front",
  schema: framedPositions({ kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint16" }),
  test_type: "Message",
  test_cases: [
    {
      description: "An item starts after its size",
      value: { data: value.data, entries: [{}, {}], index: {} },
      decoded_value: { data: value.data, entries: [{ at: 3 }, { at: 7 }], index: { first_at: 3, last_at: 7 } },
      bytes: [2, 0, 2, 1, 0x61, 0, 3, 2, 0x62, 0x63, 2, 3, 7, 3, 7],
    },
  ],
});

/** An index in front of what it points to: other fields, and an array of a union. */
export const positionAfterFieldsTestSuite = defineTestSuite({
  name: "position_after_fields",
  description: "position_of first<T>, last<T> and an own item in an array that comes after fields of different sizes",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Short: { sequence: [{ name: "tag", type: "uint8", const: 1 }, { name: "x", type: "uint8" }] },
      Long: { sequence: [{ name: "tag", type: "uint8", const: 2 }, { name: "x", type: "uint32" }] },
      Index: {
        sequence: [
          { name: "first_short", type: "uint8", computed: { type: "position_of", target: "../items[first<Short>]" } },
          { name: "last_short", type: "uint8", computed: { type: "position_of", target: "../items[last<Short>]" } },
          { name: "last_long", type: "uint8", computed: { type: "position_of", target: "../items[last<Long>]" } },
        ],
      },
      Message: {
        sequence: [
          { name: "version", type: "uint16" },
          { name: "index", type: "Index" },
          { name: "title", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
          {
            name: "items",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint16",
            items: { type: "choice", choices: [{ type: "Short" }, { type: "Long" }] },
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Three items",
      value: {
        version: 7,
        index: {},
        title: "\u00e9",
        items: [{ type: "Long", x: 5 }, { type: "Short", x: 6 }, { type: "Short", x: 7 }],
      },
      decoded_value: {
        version: 7,
        index: { first_short: 15, last_short: 17, last_long: 10 },
        title: "\u00e9",
        items: [{ type: "Long", tag: 2, x: 5 }, { type: "Short", tag: 1, x: 6 }, { type: "Short", tag: 1, x: 7 }],
      },
      bytes: [0, 7, 15, 17, 10, 2, 0xc3, 0xa9, 0, 3, 2, 0, 0, 0, 5, 1, 6, 1, 7],
    },
  ],
});

export const selectorItemsWithTypeFieldTestSuite = defineTestSuite({
  name: "selector_items_with_type_field",
  description: "The items of an array of one type may have a field called 'type', which does not say what they are",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Record: { sequence: [{ name: "type", type: "uint8" }, { name: "level", type: "uint8" }] },
      Index: {
        sequence: [
          { name: "first_at", type: "uint8", computed: { type: "position_of", target: "../records[first<Record>]" } },
          { name: "last_at", type: "uint8", computed: { type: "position_of", target: "../records[last<Record>]" } },
        ],
      },
      Entry: {
        sequence: [{ name: "at", type: "uint8", computed: { type: "position_of", target: "../records[corresponding<Record>]" } }],
      },
      Message: {
        sequence: [
          { name: "index", type: "Index" },
          { name: "records", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Record" } },
          { name: "entries", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two records",
      value: { index: {}, records: [{ type: 5, level: 6 }, { type: 7, level: 8 }], entries: [{}, {}] },
      decoded_value: {
        index: { first_at: 3, last_at: 5 },
        records: [{ type: 5, level: 6 }, { type: 7, level: 8 }],
        entries: [{ at: 3 }, { at: 5 }],
      },
      bytes: [3, 5, 2, 5, 6, 7, 8, 2, 3, 5],
    },
  ],
});

const LastBlob = {
  sequence: [{ name: "last_at", type: "uint8", computed: { type: "position_of", target: "../items[last<Blob>]" } }],
};
const Blob = Data;

export const selectorArrayPerGroupTestSuite = defineTestSuite({
  name: "selector_array_per_group",
  description: "A selector picks from the array of its own group, also when an earlier group had one of the same name",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Blob,
      Index: LastBlob,
      Ref: {
        sequence: [{ name: "at", type: "uint8", computed: { type: "position_of", target: "../items[corresponding<Blob>]" } }],
      },
      Group: {
        sequence: [
          { name: "index", type: "Index" },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Blob" } },
          { name: "refs", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Ref" } },
        ],
      },
      Message: {
        sequence: [{ name: "groups", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Group" } }],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two groups",
      value: {
        groups: [
          { index: {}, items: [{ value: [0x61] }, { value: [0x62, 0x63] }], refs: [{}, {}] },
          { index: {}, items: [{ value: [0x64] }], refs: [{}] },
        ],
      },
      decoded_value: {
        groups: [
          { index: { last_at: 5 }, items: [{ value: [0x61] }, { value: [0x62, 0x63] }], refs: [{ at: 3 }, { at: 5 }] },
          { index: { last_at: 13 }, items: [{ value: [0x64] }], refs: [{ at: 13 }] },
        ],
      },
      bytes: [2, 5, 2, 1, 0x61, 2, 0x62, 0x63, 2, 3, 5, 13, 1, 1, 0x64, 1, 13],
    },
  ],
});

export const selectorInNamedArrayTestSuite = defineTestSuite({
  name: "selector_in_named_array",
  description: "The array that a selector looks into is a type of its own",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Blob,
      Blobs: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Blob" } },
      Index: LastBlob,
      Message: { sequence: [{ name: "index", type: "Index" }, { name: "items", type: "Blobs" }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two items",
      value: { index: {}, items: [{ value: [0x61] }, { value: [0x62] }] },
      decoded_value: { index: { last_at: 4 }, items: [{ value: [0x61] }, { value: [0x62] }] },
      bytes: [4, 2, 1, 0x61, 1, 0x62],
    },
  ],
});

export const selectorArrayInsideSameNameTestSuite = defineTestSuite({
  name: "selector_array_inside_same_name",
  description: "The items of an array hold an array with the same name; a selector outside them picks from the outer one",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Blob,
      Box: { sequence: [{ name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Blob" } }] },
      Index: {
        sequence: [{ name: "last_at", type: "uint8", computed: { type: "position_of", target: "../items[last<Box>]" } }],
      },
      Message: {
        sequence: [
          { name: "head", type: "Index" },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Box" } },
          { name: "tail", type: "Index" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two boxes",
      value: { head: {}, items: [{ items: [{ value: [0x61] }] }, { items: [{ value: [0x62] }] }], tail: {} },
      decoded_value: {
        head: { last_at: 5 },
        items: [{ items: [{ value: [0x61] }] }, { items: [{ value: [0x62] }] }],
        tail: { last_at: 5 },
      },
      bytes: [5, 2, 1, 1, 0x61, 1, 1, 0x62, 5],
    },
  ],
});

export const positionFromMessageStartTestSuite = defineTestSuite({
  name: "position_from_message_start",
  description: "Positions in a nested struct count from the start of the message, whether the field is next to it or around it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Head: { sequence: [{ name: "at", type: "uint8", computed: { type: "position_of", target: "../body" } }] },
      Group: {
        sequence: [
          { name: "at", type: "uint8", computed: { type: "position_of", target: "body" } },
          { name: "head", type: "Head" },
          { name: "title", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
          { name: "body", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
        ],
      },
      Message: {
        sequence: [{ name: "groups", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Group" } }],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two groups",
      value: { groups: [{ head: {}, title: "a", body: [9] }, { head: {}, title: "", body: [9] }] },
      decoded_value: {
        groups: [
          { at: 5, head: { at: 5 }, title: "a", body: [9] },
          { at: 10, head: { at: 10 }, title: "", body: [9] },
        ],
      },
      bytes: [2, 5, 5, 1, 0x61, 1, 9, 10, 10, 0, 1, 9],
    },
  ],
});

export const crc32OfEarlierParentFieldTestSuite = defineTestSuite({
  name: "crc32_of_earlier_parent_field",
  description: "crc32_of a field of the struct around it that is written before it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Tail: { sequence: [{ name: "crc", type: "uint32", computed: { type: "crc32_of", target: "../data" } }] },
      Message: {
        sequence: [
          { name: "version", type: "uint8" },
          { name: "data", type: "array", kind: "fixed", length: 9, items: { type: "uint8" } },
          { name: "tail", type: "Tail" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The check value of CRC-32",
      value: { version: 1, data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39], tail: {} },
      decoded_value: { version: 1, data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39], tail: { crc: 0xcbf43926 } },
      bytes: [1, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0xcb, 0xf4, 0x39, 0x26],
    },
  ],
});

export const correspondingInNamedArrayTestSuite = defineTestSuite({
  name: "corresponding_in_named_array",
  description: "The items of an array that is a type of its own point to each other, backwards and forwards",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Block: { sequence: [{ name: "tag", type: "uint8", const: 1 }, { name: "x", type: "uint8" }] },
      Ref: {
        sequence: [
          { name: "tag", type: "uint8", const: 2 },
          { name: "at", type: "uint8", computed: { type: "position_of", target: "../sections[corresponding<Block>]" } },
        ],
      },
      Sections: {
        type: "array",
        kind: "length_prefixed",
        length_type: "uint8",
        items: { type: "choice", choices: [{ type: "Block" }, { type: "Ref" }] },
      },
      Message: { sequence: [{ name: "sections", type: "Sections" }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "References after the blocks",
      value: { sections: [{ type: "Block", x: 9 }, { type: "Block", x: 8 }, { type: "Ref" }, { type: "Ref" }] },
      decoded_value: {
        sections: [{ type: "Block", tag: 1, x: 9 }, { type: "Block", tag: 1, x: 8 }, { type: "Ref", tag: 2, at: 1 }, { type: "Ref", tag: 2, at: 3 }],
      },
      bytes: [4, 1, 9, 1, 8, 2, 1, 2, 3],
    },
    {
      description: "A reference before its block",
      value: { sections: [{ type: "Ref" }, { type: "Block", x: 9 }] },
      decoded_value: { sections: [{ type: "Ref", tag: 2, at: 3 }, { type: "Block", tag: 1, x: 9 }] },
      bytes: [2, 2, 3, 1, 9],
    },
  ],
});
