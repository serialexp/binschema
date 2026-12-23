import { defineTestSuite } from "../../schema/test-schema.js";

/*
 * What a position_of can point to besides a field behind it or a field of a struct around
 * it: a field inside another struct, by a dotted path, and a field in front of it.
 */

const head = {
  sequence: [
    { name: "kind", type: "uint8" },
    { name: "name", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
    { name: "body", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
  ],
} as const;

const headValue = { kind: 1, name: "ab", body: [9, 8] };
const headBytes = [1, 2, 0x61, 0x62, 2, 9, 8];

export const positionOfNestedFieldTestSuite = defineTestSuite({
  name: "position_of_nested_field",
  description: "position_of a field inside a field of the struct around it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      BodyIndex: { sequence: [{ name: "at", type: "uint16", computed: { type: "position_of", target: "../head.body" } }] },
      Head: head,
      Message: {
        sequence: [
          { name: "before", type: "BodyIndex" },
          { name: "head", type: "Head" },
          { name: "after", type: "BodyIndex" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "From in front of it and from behind it",
      value: { before: {}, head: headValue, after: {} },
      decoded_value: { before: { at: 6 }, head: headValue, after: { at: 6 } },
      bytes: [0, 6, ...headBytes, 0, 6],
    },
    {
      description: "An empty name in front of it",
      value: { before: {}, head: { kind: 1, name: "", body: [] }, after: {} },
      decoded_value: { before: { at: 4 }, head: { kind: 1, name: "", body: [] }, after: { at: 4 } },
      bytes: [0, 4, 1, 0, 0, 0, 4],
    },
  ],
});

export const positionOfDeepFieldTestSuite = defineTestSuite({
  name: "position_of_deep_field",
  description: "position_of a field several structs down, in one that may be absent",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      DataIndex: {
        sequence: [
          { name: "inner_at", type: "uint16", computed: { type: "position_of", target: "../outer.inner" } },
          { name: "data_at", type: "uint16", computed: { type: "position_of", target: "../outer.inner.data" } },
        ],
      },
      Inner: {
        sequence: [
          { name: "label", type: "string", kind: "null_terminated", encoding: "ascii" },
          { name: "data", type: "uint16" },
        ],
      },
      Outer: { sequence: [{ name: "a", type: "uint8" }, { name: "inner", type: "Inner" }] },
      Message: {
        sequence: [
          { name: "has_outer", type: "uint8" },
          { name: "index", type: "DataIndex" },
          { name: "outer", type: "Outer", conditional: "has_outer == 1" },
          { name: "tail", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two structs down",
      value: { has_outer: 1, index: {}, outer: { a: 5, inner: { label: "x", data: 0x0102 } }, tail: 9 },
      decoded_value: { has_outer: 1, index: { inner_at: 6, data_at: 8 }, outer: { a: 5, inner: { label: "x", data: 0x0102 } }, tail: 9 },
      bytes: [1, 0, 6, 0, 8, 5, 0x78, 0, 1, 2, 9],
    },
    {
      description: "In a struct that is absent: where that would be",
      value: { has_outer: 0, index: {}, tail: 9 },
      decoded_value: { has_outer: 0, index: { inner_at: 5, data_at: 5 }, tail: 9 },
      bytes: [0, 0, 5, 0, 5, 9],
    },
  ],
});

export const positionOfNestedFieldInContentTestSuite = defineTestSuite({
  name: "position_of_nested_field_in_content",
  description: "position_of a field inside a struct that a length in front of it covers",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      BodyIndex: { sequence: [{ name: "at", type: "uint16", computed: { type: "position_of", target: "../head.body" } }] },
      Head: head,
      Message: {
        sequence: [
          { name: "before", type: "BodyIndex" },
          { name: "length", type: "uint16", computed: { type: "length_of", from_after_field: "before" } },
          { name: "head", type: "Head" },
          { name: "after", type: "BodyIndex" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The positions count from the start of the message",
      value: { before: {}, head: headValue, after: {} },
      decoded_value: { before: { at: 8 }, length: 9, head: headValue, after: { at: 8 } },
      bytes: [0, 8, 0, 9, ...headBytes, 0, 8],
    },
  ],
});

export const positionOfEarlierFieldTestSuite = defineTestSuite({
  name: "position_of_earlier_field",
  description: "position_of a field that comes earlier in the same struct",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Document: {
        sequence: [
          { name: "name", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
          { name: "body", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
          { name: "body_at", type: "uint16", computed: { type: "position_of", target: "body" } },
          { name: "name_at", type: "uint16", computed: { type: "position_of", target: "name" } },
        ],
      },
      Message: { sequence: [{ name: "id", type: "uint8" }, { name: "document", type: "Document" }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "A trailer with where the parts start",
      value: { id: 7, document: { name: "ab", body: [5, 6] } },
      decoded_value: { id: 7, document: { name: "ab", body: [5, 6], body_at: 4, name_at: 1 } },
      bytes: [7, 2, 0x61, 0x62, 2, 5, 6, 0, 4, 0, 1],
    },
  ],
});

export const positionOfFieldInSiblingTestSuite = defineTestSuite({
  name: "position_of_field_in_sibling",
  description: "position_of a field inside another field of the same struct",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Head: head,
      Message: {
        sequence: [
          { name: "has_head", type: "uint8" },
          { name: "body_at", type: "uint16", computed: { type: "position_of", target: "head.body" } },
          { name: "head", type: "Head", conditional: "has_head == 1" },
          { name: "name_at", type: "uint8", computed: { type: "position_of", target: "head.name" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "From in front of it and from behind it",
      value: { has_head: 1, head: headValue },
      decoded_value: { has_head: 1, body_at: 7, head: headValue, name_at: 4 },
      bytes: [1, 0, 7, ...headBytes, 4],
    },
    {
      description: "In a struct that is absent: where that would be",
      value: { has_head: 0 },
      decoded_value: { has_head: 0, body_at: 3, name_at: 3 },
      bytes: [0, 0, 3, 3],
    },
  ],
});

export const crc32OfNestedFieldTestSuite = defineTestSuite({
  name: "crc32_of_nested_field",
  description: "crc32_of a field inside a field of the struct around it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Checksum: { sequence: [{ name: "crc", type: "uint32", computed: { type: "crc32_of", target: "../packet.data" } }] },
      Packet: {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "data", type: "array", kind: "fixed", length: 9, items: { type: "uint8" } },
        ],
      },
      Message: {
        sequence: [
          { name: "before", type: "Checksum" },
          { name: "packet", type: "Packet" },
          { name: "after", type: "Checksum" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The check value of CRC-32: that of '123456789'",
      value: { before: {}, packet: { id: 7, data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] }, after: {} },
      decoded_value: {
        before: { crc: 0xcbf43926 },
        packet: { id: 7, data: [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39] },
        after: { crc: 0xcbf43926 },
      },
      bytes: [0xcb, 0xf4, 0x39, 0x26, 7, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0xcb, 0xf4, 0x39, 0x26],
    },
  ],
});

const unknownPath = (name: string, target: string) => defineTestSuite({
  name,
  description: `position_of '${target}', which leads nowhere`,
  schema: {
    config: { endianness: "big_endian" },
    types: {
      BodyIndex: { sequence: [{ name: "at", type: "uint16", computed: { type: "position_of", target } }, { name: "head", type: "Head" }] },
      Head: head,
      Message: { sequence: [{ name: "head", type: "Head" }, { name: "index", type: "BodyIndex" }] },
    },
  },
  test_type: "Message",
  schema_validation_error: true,
  error_message: "no struct has such a field",
  test_cases: [{ description: "Is refused", value: {}, bytes: [] }],
});

export const positionOfUnknownNestedFieldTestSuite = unknownPath("position_of_unknown_nested_field", "../head.nothing");
export const positionOfUnknownFieldInSiblingTestSuite = unknownPath("position_of_unknown_field_in_sibling", "head.nothing");

const digits = [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39];
const digitsCrc = [0xcb, 0xf4, 0x39, 0x26];

export const crc32OfPrefixedArrayTestSuite = defineTestSuite({
  name: "crc32_of_prefixed_array",
  description: "crc32_of an array counts its items, without the prefix or terminator around them",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Checksums: {
        sequence: [
          { name: "of_data", type: "uint32", computed: { type: "crc32_of", target: "../data" } },
          { name: "of_inner", type: "uint32", computed: { type: "crc32_of", target: "../packet.data" } },
        ],
      },
      Packet: {
        sequence: [
          { name: "crc", type: "uint32", computed: { type: "crc32_of", target: "data" } },
          { name: "data", type: "array", kind: "null_terminated", items: { type: "uint8" } },
        ],
      },
      Message: {
        sequence: [
          { name: "checksums", type: "Checksums" },
          { name: "data", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
          { name: "own", type: "uint32", computed: { type: "crc32_of", target: "data" } },
          { name: "packet", type: "Packet" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The check value of CRC-32 each time",
      value: { checksums: {}, data: digits, packet: { data: digits } },
      decoded_value: {
        checksums: { of_data: 0xcbf43926, of_inner: 0xcbf43926 },
        data: digits,
        own: 0xcbf43926,
        packet: { crc: 0xcbf43926, data: digits },
      },
      bytes: [...digitsCrc, ...digitsCrc, 9, ...digits, ...digitsCrc, ...digitsCrc, ...digits, 0],
    },
  ],
});
