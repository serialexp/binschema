// ABOUTME: Selectors and sums of sizes that look at the items of an array inside an `optional`
// ABOUTME: An absent array has no items, like an empty one, and the mark of presence moves the items

import { defineTestSuite } from "../../schema/test-schema.js";

const optionalArrayOf = (items: any, array: any = { kind: "length_prefixed", length_type: "uint8" }) =>
  ({ type: "optional" as const, value_type: { type: "array", ...array, items } });

const PAYLOAD = { name: "payload", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } } as const;

const PLACES = {
  sequence: [
    { name: "first", type: "uint8", computed: { type: "position_of", target: "../chunks[first<Chunk>]" } },
    { name: "last", type: "uint8", computed: { type: "position_of", target: "../chunks[last<Chunk>]" } },
    { name: "total", type: "uint8", computed: { type: "sum_of_type_sizes", target: "../chunks", element_type: "Chunk" } },
  ],
} as const;

const chunks = [{ payload: [0xaa, 0xbb] }, { payload: [0xcc] }];

export const positionsInOptionalArrayTestSuite = defineTestSuite({
  name: "positions_in_optional_array",
  description: "position_of the first and last item of an optional array, and the size of its items together",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Chunk: { sequence: [PAYLOAD] },
      Places: PLACES,
      Message: { sequence: [{ name: "places", type: "Places" }, { name: "chunks", ...optionalArrayOf({ type: "Chunk" }) }] },
    },
  } as any,
  test_type: "Message",
  test_cases: [
    {
      description: "Two items, behind the mark of presence and the count",
      value: { places: {}, chunks },
      decoded_value: { places: { first: 5, last: 8, total: 5 }, chunks },
      bytes: [5, 8, 5, 1, 2, 2, 0xaa, 0xbb, 1, 0xcc],
    },
    {
      description: "There, but empty",
      value: { places: {}, chunks: [] },
      decoded_value: { places: { first: 255, last: 255, total: 0 }, chunks: [] },
      bytes: [255, 255, 0, 1, 0],
    },
    {
      description: "Not there",
      value: { places: {} },
      decoded_value: { places: { first: 255, last: 255, total: 0 } },
      bytes: [255, 255, 0, 0],
    },
  ],
});

export const positionsInOptionalNamedArrayTestSuite = defineTestSuite({
  name: "positions_in_optional_named_array",
  description: "position_of items of an optional array that has a type of its own",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Chunk: { sequence: [PAYLOAD] },
      Chunks: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Chunk" } },
      Places: PLACES,
      Message: { sequence: [{ name: "places", type: "Places" }, { name: "chunks", type: "optional", value_type: "Chunks" }] },
    },
  } as any,
  test_type: "Message",
  test_cases: [
    {
      description: "Two items",
      value: { places: {}, chunks },
      decoded_value: { places: { first: 5, last: 8, total: 5 }, chunks },
      bytes: [5, 8, 5, 1, 2, 2, 0xaa, 0xbb, 1, 0xcc],
    },
    {
      description: "Not there",
      value: { places: {} },
      decoded_value: { places: { first: 255, last: 255, total: 0 } },
      bytes: [255, 255, 0, 0],
    },
  ],
});

export const positionsInOptionalFramedArrayTestSuite = defineTestSuite({
  name: "positions_in_optional_framed_array",
  description: "position_of items of an optional array whose items each have their size in front",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Chunk: { sequence: [PAYLOAD] },
      Places: PLACES,
      Message: {
        sequence: [
          { name: "places", type: "Places" },
          { name: "chunks", ...optionalArrayOf({ type: "Chunk" }, { kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint16" }) },
        ],
      },
    },
  } as any,
  test_type: "Message",
  test_cases: [
    {
      description: "The position is behind the size of the item",
      value: { places: {}, chunks },
      decoded_value: { places: { first: 7, last: 12, total: 5 }, chunks },
      bytes: [7, 12, 5, 1, 2, 0, 3, 2, 0xaa, 0xbb, 0, 2, 1, 0xcc],
    },
  ],
});

export const lengthsInOptionalArrayTestSuite = defineTestSuite({
  name: "lengths_in_optional_array",
  description: "length_of and crc32_of items of an optional array of a choice",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Chunk: { sequence: [{ name: "kind", type: "uint8", const: 1 }, PAYLOAD] },
      Mark: { sequence: [{ name: "kind", type: "uint8", const: 2 }] },
      Summary: {
        sequence: [
          { name: "size", type: "uint8", computed: { type: "length_of", target: "../entries[last<Chunk>]" } },
          { name: "count", type: "uint8", computed: { type: "length_of", target: "../entries[last<Chunk>].payload" } },
          { name: "crc", type: "uint32", computed: { type: "crc32_of", target: "../entries[last<Chunk>].payload" } },
        ],
      },
      Message: {
        sequence: [
          { name: "summary", type: "Summary" },
          { name: "entries", ...optionalArrayOf({ type: "choice", choices: [{ type: "Chunk" }, { type: "Mark" }] }) },
        ],
      },
    },
  } as any,
  test_type: "Message",
  test_cases: [
    {
      description: "The check value of CRC-32, of the last chunk",
      value: {
        summary: {},
        entries: [{ type: "Chunk", kind: 1, payload: [7] }, { type: "Chunk", kind: 1, payload: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] }, { type: "Mark", kind: 2 }],
      },
      decoded_value: {
        summary: { size: 11, count: 9, crc: 0xcbf43926 },
        entries: [{ type: "Chunk", kind: 1, payload: [7] }, { type: "Chunk", kind: 1, payload: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] }, { type: "Mark", kind: 2 }],
      },
      bytes: [11, 9, 0xcb, 0xf4, 0x39, 0x26, 1, 3, 1, 1, 7, 1, 9, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 2],
    },
    {
      description: "An absent array has no last chunk",
      value: { summary: {} },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const correspondingInOptionalArrayTestSuite = defineTestSuite({
  name: "corresponding_in_optional_array",
  description: "Items of one optional array that point to those of another",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Chunk: { sequence: [PAYLOAD] },
      Entry: { sequence: [{ name: "at", type: "uint8", computed: { type: "position_of", target: "../chunks[corresponding<Chunk>]" } }] },
      Message: {
        sequence: [
          { name: "chunks", ...optionalArrayOf({ type: "Chunk" }) },
          { name: "directory", ...optionalArrayOf({ type: "Entry" }) },
        ],
      },
    },
  } as any,
  test_type: "Message",
  test_cases: [
    {
      description: "One entry for each chunk",
      value: { chunks, directory: [{}, {}] },
      decoded_value: { chunks, directory: [{ at: 2 }, { at: 5 }] },
      bytes: [1, 2, 2, 0xaa, 0xbb, 1, 0xcc, 1, 2, 2, 5],
    },
    {
      description: "An entry without a chunk",
      value: { directory: [{}] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

const LONG_NAME = "n".repeat(130);

export const placedItemsInOptionalArrayTestSuite = defineTestSuite({
  name: "placed_items_in_optional_array",
  description: "The size of the items of an optional array, which depends on a field around it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Totals: {
        sequence: [
          { name: "rows_size", type: "uint8", computed: { type: "sum_of_type_sizes", target: "../rows", element_type: "Row" } },
          { name: "last_size", type: "uint8", computed: { type: "length_of", target: "../rows[last<Row>]" } },
        ],
      },
      Row: { sequence: [{ name: "name_length", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../name" } }, { name: "id", type: "uint8" }] },
      Message: {
        sequence: [
          { name: "totals", type: "Totals" },
          { name: "name", type: "string", kind: "length_prefixed", length_type: "uint8" },
          { name: "rows", ...optionalArrayOf({ type: "Row" }) },
        ],
      },
    },
  } as any,
  test_type: "Message",
  test_cases: [
    {
      description: "A length of one byte",
      value: { totals: {}, name: "ab", rows: [{ id: 9 }, { id: 8 }] },
      decoded_value: { totals: { rows_size: 4, last_size: 2 }, name: "ab", rows: [{ name_length: 2, id: 9 }, { name_length: 2, id: 8 }] },
      bytes: [4, 2, 2, 0x61, 0x62, 1, 2, 2, 9, 2, 8],
    },
    {
      description: "A length of two bytes",
      value: { totals: {}, name: LONG_NAME, rows: [{ id: 9 }, { id: 8 }] },
      decoded_value: { totals: { rows_size: 6, last_size: 3 }, name: LONG_NAME, rows: [{ name_length: 130, id: 9 }, { name_length: 130, id: 8 }] },
      bytes: [6, 3, 130, ...Array(130).fill(0x6e), 1, 2, 0x82, 1, 9, 0x82, 1, 8],
    },
  ],
});
