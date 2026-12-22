// ABOUTME: Bytes and larger numbers that start in the middle of a byte.
// ABOUTME: Covers what can leave a field there: what precedes it, and what it is nested in.

import { defineTestSuite } from "../../schema/test-schema.js";

/*
 * Bits fill a byte from its most significant one. A byte that does not start at a byte
 * boundary is written from its least significant bit, so 0x81 is 1000 0001 and 0x02 is 0100 0000.
 */

export const unalignedAfterBitPresenceTestSuite = defineTestSuite({
  name: "unaligned_after_bit_presence",
  description: "A number after an optional whose presence is a single bit",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "note", type: "optional", value_type: "uint8", presence_type: "bit" },
          { name: "code", type: "uint16" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "present",
      value: { note: 5, code: 0x0102 },
      // 1 | 1010 0000 | 1000 0000 0100 0000
      bytes: [0b11010000, 0b01000000, 0b00100000, 0],
    },
  ],
});

export const unalignedNestedStartTestSuite = defineTestSuite({
  name: "unaligned_nested_start",
  description: "A struct that starts in the middle of a byte, and holds another one",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Code": { sequence: [{ name: "value", type: "uint16" }] },
      "Body": { sequence: [{ name: "kind", type: "uint8" }, { name: "code", type: "Code" }] },
      "Message": {
        sequence: [
          { name: "flag", type: "bit", size: 1 },
          { name: "body", type: "Body" },
          { name: "rest", type: "bit", size: 7 },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "numbers of one and two bytes",
      value: { flag: 1, body: { kind: 0x81, code: { value: 0x0102 } }, rest: 0x7F },
      // 1 | 1000 0001 | 1000 0000 0100 0000 | 111 1111
      bytes: [0b11000000, 0b11000000, 0b00100000, 0b01111111],
    },
  ],
});

export const unalignedNestedEndTestSuite = defineTestSuite({
  name: "unaligned_nested_end",
  description: "Numbers after a struct and after an array that end in the middle of a byte",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Flags": { sequence: [{ name: "bits", type: "bit", size: 3 }] },
      "Message": {
        sequence: [
          { name: "flags", type: "Flags" },
          { name: "first", type: "uint8" },
          { name: "rest", type: "bit", size: 5 },
          { name: "switches", type: "array", kind: "fixed", length: 3, items: { type: "bit", size: 1 } },
          { name: "second", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "three bits each",
      value: { flags: { bits: 5 }, first: 0x81, rest: 0, switches: [1, 1, 0], second: 0x81 },
      // 101 | 1000 0001 | 0 0000 | 110 | 1000 0001
      bytes: [0b10110000, 0b00100000, 0b11010000, 0b00100000],
    },
  ],
});

export const unalignedItemsTestSuite = defineTestSuite({
  name: "unaligned_items",
  description: "Array items of one and a half bytes",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Pair": { sequence: [{ name: "low", type: "uint8" }, { name: "high", type: "bit", size: 4 }] },
      "Message": { sequence: [{ name: "pairs", type: "array", kind: "fixed", length: 2, items: { type: "Pair" } }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "every other item starts in the middle of a byte",
      value: { pairs: [{ low: 0x81, high: 5 }, { low: 0x07, high: 10 }] },
      // 0x81, aligned | 0101 | 1110 0000 | 1010
      bytes: [0x81, 0b01011110, 0b00001010],
    },
  ],
});

const unionArms = {
  "Pair": { sequence: [{ name: "low", type: "bit", size: 2 }, { name: "high", type: "bit", size: 4 }] },
  "Wide": { sequence: [{ name: "wide", type: "bit", size: 6 }] },
};

export const unalignedNestedBitsTestSuite = defineTestSuite({
  name: "unaligned_nested_bits",
  description: "Bit fields in structs that start in the middle of a byte, some of which cross into the next one",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Inner": { sequence: [{ name: "wide", type: "bit", size: 9 }] },
      "Outer": { sequence: [{ name: "low", type: "bit", size: 2 }, { name: "inner", type: "Inner" }] },
      "Message": {
        sequence: [
          { name: "flag", type: "bit", size: 3 },
          { name: "outer", type: "Outer" },
          { name: "rest", type: "bit", size: 2 },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "two levels deep",
      value: { flag: 5, outer: { low: 1, inner: { wide: 0b110010111 } }, rest: 2 },
      // 101 | 01 | 1 1001 0111 | 10
      bytes: [0b10101110, 0b01011110],
    },
  ],
});

export const unalignedNestedBitsLsbTestSuite = defineTestSuite({
  name: "unaligned_nested_bits_lsb",
  description: "Bit fields in a struct that starts in the middle of a byte that is filled from its lowest bit",
  schema: {
    config: { endianness: "little_endian", bit_order: "lsb_first" },
    types: {
      "Inner": { sequence: [{ name: "wide", type: "bit", size: 9 }] },
      "Message": {
        sequence: [
          { name: "flag", type: "bit", size: 3 },
          { name: "inner", type: "Inner" },
          { name: "rest", type: "bit", size: 4 },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "nine bits after three",
      value: { flag: 5, inner: { wide: 0b110010111 }, rest: 0b1010 },
      // 5 | 0x197 << 3 | 10 << 12 = 0xACBD
      bytes: [0xBD, 0xAC],
    },
  ],
});

export const unalignedUnionTestSuite = defineTestSuite({
  name: "unaligned_union",
  description: "Items of a union that take six bits each",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...unionArms,
      "Item": {
        sequence: [
          { name: "kind", type: "bit", size: 2 },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { field: "kind" },
            variants: [{ when: "value == 1", type: "Pair" }, { when: "value == 2", type: "Wide" }],
          },
          { name: "tail", type: "bit", size: 3 },
        ],
      },
      "Message": { sequence: [{ name: "items", type: "array", kind: "fixed", length: 2, items: { type: "Item" } }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "one of each",
      value: {
        items: [
          { kind: 1, body: { type: "Pair", value: { low: 2, high: 9 } }, tail: 5 },
          { kind: 2, body: { type: "Wide", value: { wide: 0b110011 } }, tail: 6 },
        ],
      },
      // 01 | 10 | 1001 | 101 | 10 | 110011 | 110 | padding
      bytes: [0b01101001, 0b10110110, 0b01111000],
    },
  ],
});
