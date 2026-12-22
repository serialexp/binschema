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
