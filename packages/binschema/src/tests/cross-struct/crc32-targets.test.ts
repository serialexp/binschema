// ABOUTME: What a crc32_of can cover: a byte array or `bytes`, in the same struct, one around it or one inside it
// ABOUTME: Anything else is refused by the validator, wherever the path leads

import { defineTestSuite } from "../../schema/test-schema.js";

const digits = [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39];
const digitsCrc = [0xcb, 0xf4, 0x39, 0x26];
const crcOf = (name: string, target: string) => ({ name, type: "uint32" as const, computed: { type: "crc32_of" as const, target } });

export const crc32OfBytesTestSuite = defineTestSuite({
  name: "crc32_of_bytes",
  description: "crc32_of a field of type bytes, from the same struct, from inside and from behind it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Checksum: { sequence: [crcOf("crc", "../data")] },
      Message: {
        sequence: [
          { name: "before", type: "Checksum" },
          crcOf("own", "data"),
          { name: "data", type: "bytes", kind: "length_prefixed", length_type: "uint8" },
          { name: "after", type: "Checksum" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The check value of CRC-32 each time",
      value: { before: {}, data: digits, after: {} },
      decoded_value: { before: { crc: 0xcbf43926 }, own: 0xcbf43926, data: digits, after: { crc: 0xcbf43926 } },
      bytes: [...digitsCrc, ...digitsCrc, 9, ...digits, ...digitsCrc],
    },
    {
      description: "No bytes",
      value: { before: {}, data: [], after: {} },
      decoded_value: { before: { crc: 0 }, own: 0, data: [], after: { crc: 0 } },
      bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
  ],
});

export const crc32OfFieldInSiblingTestSuite = defineTestSuite({
  name: "crc32_of_field_in_sibling",
  description: "crc32_of a field inside another field of the same struct",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Packet: {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "data", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
          { name: "raw", type: "bytes", kind: "fixed", length: 9 },
        ],
      },
      Outer: { sequence: [{ name: "packet", type: "Packet" }] },
      Message: {
        sequence: [
          crcOf("before", "packet.data"),
          { name: "packet", type: "Packet" },
          crcOf("after", "packet.raw"),
          { name: "outer", type: "Outer" },
          crcOf("deep", "outer.packet.data"),
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The check value of CRC-32, and 0 for no bytes",
      value: { packet: { id: 7, data: digits, raw: digits }, outer: { packet: { id: 8, data: [], raw: digits } } },
      decoded_value: {
        before: 0xcbf43926,
        packet: { id: 7, data: digits, raw: digits },
        after: 0xcbf43926,
        outer: { packet: { id: 8, data: [], raw: digits } },
        deep: 0,
      },
      bytes: [...digitsCrc, 7, 9, ...digits, ...digits, ...digitsCrc, 8, 0, ...digits, 0, 0, 0, 0],
    },
  ],
});

export const crc32OfAbsentFieldTestSuite = defineTestSuite({
  name: "crc32_of_absent_field",
  description: "crc32_of a field inside another one, of which either may be absent",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Packet: {
        sequence: [
          { name: "has_data", type: "uint8" },
          { name: "data", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" }, conditional: "has_data == 1" },
        ],
      },
      Checksum: { sequence: [crcOf("crc", "../packet.data")] },
      Message: {
        sequence: [
          { name: "has_packet", type: "uint8" },
          crcOf("own", "packet.data"),
          { name: "checksum", type: "Checksum" },
          { name: "packet", type: "Packet", conditional: "has_packet == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Both are there",
      value: { has_packet: 1, checksum: {}, packet: { has_data: 1, data: digits } },
      decoded_value: { has_packet: 1, own: 0xcbf43926, checksum: { crc: 0xcbf43926 }, packet: { has_data: 1, data: digits } },
      bytes: [1, ...digitsCrc, ...digitsCrc, 1, 9, ...digits],
    },
    {
      description: "The struct has no such field: no bytes",
      value: { has_packet: 1, checksum: {}, packet: { has_data: 0 } },
      decoded_value: { has_packet: 1, own: 0, checksum: { crc: 0 }, packet: { has_data: 0 } },
      bytes: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      description: "There is no such struct: no bytes",
      value: { has_packet: 0, checksum: {} },
      decoded_value: { has_packet: 0, own: 0, checksum: { crc: 0 } },
      bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
  ],
});

const refused = (name: string, target: string, error_message: string) => defineTestSuite({
  name,
  description: `crc32_of '${target}', which is no byte array`,
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Packet: {
        sequence: [
          { name: "text", type: "string", kind: "length_prefixed", length_type: "uint8" },
          { name: "words", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
        ],
      },
      Checksum: { sequence: [crcOf("crc", target), { name: "own", type: "Packet" }] },
      Message: {
        sequence: [
          { name: "checksum", type: "Checksum" },
          { name: "text", type: "string", kind: "length_prefixed", length_type: "uint8" },
          { name: "packet", type: "Packet" },
          { name: "packets", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Packet" } },
        ],
      },
    },
  },
  test_type: "Message",
  schema_validation_error: true,
  error_message,
  test_cases: [{ description: "Is refused", value: {}, bytes: [] }],
});

export const crc32OfOuterStringTestSuite = refused("crc32_of_outer_string", "../text", "must be a byte array, got 'string'");
export const crc32OfOuterWordsTestSuite = refused("crc32_of_outer_words", "../packet.words", "must be a byte array, got array of 'uint16'");
export const crc32OfOuterStructTestSuite = refused("crc32_of_outer_struct", "../packet", "must be a byte array, got 'Packet'");
export const crc32OfOuterUnknownTestSuite = refused("crc32_of_outer_unknown", "../packet.nothing", "no struct has such a field");
export const crc32OfStringInItemTestSuite = refused("crc32_of_string_in_item", "../packets[first<Packet>].text", "must be a byte array, got 'string'");
export const crc32OfWholeItemTestSuite = refused("crc32_of_whole_item", "../packets[first<Packet>]", "must be a byte array, got a whole item");
export const crc32OfStringInSiblingTestSuite = refused("crc32_of_string_in_sibling", "own.text", "must be a byte array, got 'string'");
