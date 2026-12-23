// ABOUTME: Computed fields about a field that has a value, but is not written because its condition does not hold
// ABOUTME: It counts as nothing, wherever the computed field is

import { defineTestSuite } from "../../schema/test-schema.js";

const about = (type: "length_of" | "count_of", name: string, target: string) => ({ name, type: "uint8" as const, computed: { type, target } });

// The CRC32 of the bytes 1, 2, 3
const CHECKSUM = [0x55, 0xbc, 0x80, 0x1d];

export const unwrittenFieldOfParentTestSuite = defineTestSuite({
  name: "unwritten_field_of_parent",
  description: "The length, count and checksum of fields of the struct around the one with the computed fields, of which the values may not be written",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Info: {
        sequence: [
          about("length_of", "name_length", "../name"),
          about("count_of", "data_count", "../data"),
          { name: "data_checksum", type: "uint32", computed: { type: "crc32_of", target: "../data" } },
        ],
      },
      Message: {
        sequence: [
          { name: "is_full", type: "uint8" },
          { name: "info", type: "Info" },
          { name: "name", type: "string", kind: "null_terminated", conditional: "is_full == 1" },
          { name: "data", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" }, conditional: "is_full == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Written",
      value: { is_full: 1, info: {}, name: "ab", data: [1, 2, 3] },
      decoded_value: { is_full: 1, info: { name_length: 2, data_count: 3, data_checksum: 0x55bc801d }, name: "ab", data: [1, 2, 3] },
      bytes: [1, 2, 3, ...CHECKSUM, 0x61, 0x62, 0, 3, 1, 2, 3],
    },
    {
      description: "Not there",
      value: { is_full: 0, info: {} },
      decoded_value: { is_full: 0, info: { name_length: 0, data_count: 0, data_checksum: 0 } },
      bytes: [0, 0, 0, 0, 0, 0, 0],
    },
    {
      description: "There, but not written",
      value: { is_full: 0, info: {}, name: "ab", data: [1, 2, 3] },
      decoded_value: { is_full: 0, info: { name_length: 0, data_count: 0, data_checksum: 0 } },
      bytes: [0, 0, 0, 0, 0, 0, 0],
    },
  ],
});

export const unwrittenFieldBesideParentTestSuite = defineTestSuite({
  name: "unwritten_field_beside_parent",
  description: "The same for a field inside another field of the struct around it, of which either may not be written",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Point: { sequence: [{ name: "x", type: "uint16" }] },
      Info: {
        sequence: [
          about("length_of", "point_length", "../head.point"),
          about("length_of", "name_length", "../head.name"),
          { name: "data_checksum", type: "uint32", computed: { type: "crc32_of", target: "../head.data" } },
        ],
      },
      Head: {
        sequence: [
          { name: "kind", type: "uint8", const: 9 },
          { name: "is_full", type: "uint8" },
          { name: "name", type: "string", kind: "null_terminated", conditional: "is_full == 1" },
          { name: "data", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" }, conditional: "is_full == 1" },
          { name: "point", type: "Point", conditional: "is_full == 1" },
        ],
      },
      Message: {
        sequence: [
          { name: "has_head", type: "uint8" },
          { name: "info", type: "Info" },
          { name: "head", type: "Head", conditional: "has_head == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Written",
      value: { has_head: 1, info: {}, head: { is_full: 1, name: "ab", data: [1, 2, 3], point: { x: 7 } } },
      decoded_value: { has_head: 1, info: { point_length: 2, name_length: 2, data_checksum: 0x55bc801d }, head: { kind: 9, is_full: 1, name: "ab", data: [1, 2, 3], point: { x: 7 } } },
      bytes: [1, 2, 2, ...CHECKSUM, 9, 1, 0x61, 0x62, 0, 3, 1, 2, 3, 0, 7],
    },
    {
      description: "The fields are there, but not written",
      value: { has_head: 1, info: {}, head: { is_full: 0, name: "ab", data: [1, 2, 3], point: { x: 7 } } },
      decoded_value: { has_head: 1, info: { point_length: 0, name_length: 0, data_checksum: 0 }, head: { kind: 9, is_full: 0 } },
      bytes: [1, 0, 0, 0, 0, 0, 0, 9, 0],
    },
    {
      description: "The struct is there, but not written",
      value: { has_head: 0, info: {}, head: { is_full: 1, name: "ab", data: [1, 2, 3], point: { x: 7 } } },
      decoded_value: { has_head: 0, info: { point_length: 0, name_length: 0, data_checksum: 0 } },
      bytes: [0, 0, 0, 0, 0, 0, 0],
    },
  ],
});

export const unwrittenFieldOfItemTestSuite = defineTestSuite({
  name: "unwritten_field_of_item",
  description: "The same for a field of an item that a selector picks",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Info: {
        sequence: [
          about("length_of", "name_length", "../items[first<Entry>].name"),
          { name: "data_checksum", type: "uint32", computed: { type: "crc32_of", target: "../items[first<Entry>].data" } },
        ],
      },
      Entry: {
        sequence: [
          { name: "kind", type: "uint8", const: 9 },
          { name: "is_full", type: "uint8" },
          { name: "name", type: "string", kind: "null_terminated", conditional: "is_full == 1" },
          { name: "data", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" }, conditional: "is_full == 1" },
        ],
      },
      Message: {
        sequence: [
          { name: "info", type: "Info" },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Written",
      value: { info: {}, items: [{ is_full: 1, name: "ab", data: [1, 2, 3] }] },
      decoded_value: { info: { name_length: 2, data_checksum: 0x55bc801d }, items: [{ kind: 9, is_full: 1, name: "ab", data: [1, 2, 3] }] },
      bytes: [2, ...CHECKSUM, 1, 9, 1, 0x61, 0x62, 0, 3, 1, 2, 3],
    },
    {
      description: "There, but not written",
      value: { info: {}, items: [{ is_full: 0, name: "ab", data: [1, 2, 3] }] },
      decoded_value: { info: { name_length: 0, data_checksum: 0 }, items: [{ kind: 9, is_full: 0 }] },
      bytes: [0, 0, 0, 0, 0, 1, 9, 0],
    },
  ],
});

export const unwrittenFieldInsideItemTestSuite = defineTestSuite({
  name: "unwritten_field_inside_item",
  description: "Fields of a struct inside an item that a selector picks",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Info: {
        sequence: [
          about("length_of", "name_length", "../items[first<Entry>].head.name"),
          about("length_of", "point_length", "../items[last<Entry>].head.point"),
          { name: "data_checksum", type: "uint32", computed: { type: "crc32_of", target: "../items[first<Entry>].head.data" } },
        ],
      },
      Point: { sequence: [{ name: "x", type: "uint16" }] },
      Head: {
        sequence: [
          { name: "marker", type: "uint8", const: 8 },
          { name: "name", type: "string", kind: "null_terminated" },
          { name: "point", type: "Point" },
          { name: "data", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
        ],
      },
      Entry: {
        sequence: [
          { name: "kind", type: "uint8", const: 9 },
          { name: "has_head", type: "uint8" },
          { name: "head", type: "Head", conditional: "has_head == 1" },
        ],
      },
      Message: {
        sequence: [
          { name: "info", type: "Info" },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Written",
      value: { info: {}, items: [{ has_head: 1, head: { name: "ab", point: { x: 7 }, data: [1, 2, 3] } }] },
      decoded_value: {
        info: { name_length: 2, point_length: 2, data_checksum: 0x55bc801d },
        items: [{ kind: 9, has_head: 1, head: { marker: 8, name: "ab", point: { x: 7 }, data: [1, 2, 3] } }],
      },
      bytes: [2, 2, ...CHECKSUM, 1, 9, 1, 8, 0x61, 0x62, 0, 0, 7, 3, 1, 2, 3],
    },
    {
      description: "The struct is written in the first item only",
      value: { info: {}, items: [{ has_head: 1, head: { name: "ab", point: { x: 7 }, data: [1, 2, 3] } }, { has_head: 0 }] },
      decoded_value: {
        info: { name_length: 2, point_length: 0, data_checksum: 0x55bc801d },
        items: [{ kind: 9, has_head: 1, head: { marker: 8, name: "ab", point: { x: 7 }, data: [1, 2, 3] } }, { kind: 9, has_head: 0 }],
      },
      bytes: [2, 0, ...CHECKSUM, 2, 9, 1, 8, 0x61, 0x62, 0, 0, 7, 3, 1, 2, 3, 9, 0],
    },
    {
      description: "The struct is there, but not written",
      value: { info: {}, items: [{ has_head: 0, head: { name: "ab", point: { x: 7 }, data: [1, 2, 3] } }] },
      decoded_value: { info: { name_length: 0, point_length: 0, data_checksum: 0 }, items: [{ kind: 9, has_head: 0 }] },
      bytes: [0, 0, 0, 0, 0, 0, 1, 9, 0],
    },
  ],
});
