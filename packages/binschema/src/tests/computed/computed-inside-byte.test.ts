import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * A position and a checksum that start inside a byte, of data that comes later: they
 * are filled in once that is written, without touching the bits around them.
 */
const DIGITS = [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39]; // their CRC-32 is cbf43926

/**
 * 1001, then the position 6 and the bytes cb f4 39 26, each from its lowest bit on, then 0101:
 * 1001 01100000 11010011 00101111 10011100 01100100 0101
 */
const HEAD_MSB = [0b10010110, 0b00001101, 0b00110010, 0b11111001, 0b11000110, 0b01000101];

/** The same with 9 and 5 from their lowest bit on, which gives 1001 and 1010, and each byte filled from its lowest bit */
const HEAD_LSB = [0b01101001, 0b10110000, 0b01001100, 0b10011111, 0b01100011, 0b01010010];

const headFields = (target: string) => [
  { name: "mode", type: "bit" as const, size: 4 },
  { name: "position", type: "uint8" as const, computed: { type: "position_of" as const, target } },
  { name: "checksum", type: "uint32" as const, computed: { type: "crc32_of" as const, target } },
  { name: "tail", type: "bit" as const, size: 4 },
];
const data = { name: "data", type: "array" as const, kind: "fixed" as const, length: 9, items: { type: "uint8" as const } };

const sameStruct = (bit_order: "msb_first" | "lsb_first") => ({
  config: { endianness: "big_endian" as const, bit_order },
  types: { Message: { sequence: [...headFields("data"), data] } },
});
const parentStruct = (bit_order: "msb_first" | "lsb_first") => ({
  config: { endianness: "big_endian" as const, bit_order },
  types: {
    Head: { sequence: headFields("../data") },
    Message: { sequence: [{ name: "head", type: "Head" }, data] },
  },
});

const head = { mode: 9, tail: 5 };
const decodedHead = { mode: 9, position: 6, checksum: 0xcbf43926, tail: 5 };
const sameStructCase = {
  description: "The check value of CRC-32: that of 123456789",
  value: { ...head, data: DIGITS },
  decoded_value: { ...decodedHead, data: DIGITS },
};
const parentCase = {
  description: "The check value of CRC-32: that of 123456789",
  value: { head, data: DIGITS },
  decoded_value: { head: decodedHead, data: DIGITS },
};

export const computedInsideByteTestSuite = defineTestSuite({
  name: "computed_inside_byte",
  description: "A position and a checksum that start inside a byte",
  schema: sameStruct("msb_first"),
  test_type: "Message",
  test_cases: [{ ...sameStructCase, bytes: [...HEAD_MSB, ...DIGITS] }],
});

export const computedInsideByteLsbTestSuite = defineTestSuite({
  name: "computed_inside_byte_lsb_first",
  description: "A position and a checksum that start inside a byte, least significant bit first",
  schema: sameStruct("lsb_first"),
  test_type: "Message",
  test_cases: [{ ...sameStructCase, bytes: [...HEAD_LSB, ...DIGITS] }],
});

export const parentReferenceInsideByteTestSuite = defineTestSuite({
  name: "parent_reference_inside_byte",
  description: "A position and a checksum of a field of the parent that start inside a byte",
  schema: parentStruct("msb_first"),
  test_type: "Message",
  test_cases: [{ ...parentCase, bytes: [...HEAD_MSB, ...DIGITS] }],
});

export const parentReferenceInsideByteLsbTestSuite = defineTestSuite({
  name: "parent_reference_inside_byte_lsb_first",
  description: "A position and a checksum of a field of the parent that start inside a byte, least significant bit first",
  schema: parentStruct("lsb_first"),
  test_type: "Message",
  test_cases: [{ ...parentCase, bytes: [...HEAD_LSB, ...DIGITS] }],
});
