import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Signed fields of any width in bits. The value is two's complement in exactly
 * `size` bits, so decoding has to extend the sign, and a value that needs more
 * bits cannot be written.
 */
export const signedBitFieldsTestSuite = defineTestSuite({
  name: "signed_bit_fields",
  description: "Signed integers of 4, 12 and 20 bits, most significant bit first",
  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      SignedParts: {
        sequence: [
          { name: "a", type: "int", size: 4, signed: true },
          { name: "b", type: "int", size: 4, signed: true },
          { name: "c", type: "int", size: 12, signed: true },
          { name: "d", type: "int", size: 20, signed: true },
        ],
      },
    },
  },
  test_type: "SignedParts",
  test_cases: [
    { description: "Zeros", value: { a: 0, b: 0, c: 0, d: 0 }, bytes: [0, 0, 0, 0, 0] },
    // 1000 0111, fff, 80000
    { description: "Lowest and highest of 4 bits", value: { a: -8, b: 7, c: -1, d: -524288 }, bytes: [0x87, 0xff, 0xf8, 0x00, 0x00] },
    // 1111 1110, 7ff, 7ffff
    { description: "Highest of 12 and 20 bits", value: { a: -1, b: -2, c: 2047, d: 524287 }, bytes: [0xfe, 0x7f, 0xf7, 0xff, 0xff] },
    // 5, 16 - 3 = d, 4096 - 1234 = b2e, 1048576 - 100000 = e7960
    { description: "Values in between", value: { a: 5, b: -3, c: -1234, d: -100000 }, bytes: [0x5d, 0xb2, 0xee, 0x79, 0x60] },
    { description: "One above the highest of 4 bits", value: { a: 8, b: 0, c: 0, d: 0 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "One below the lowest of 4 bits", value: { a: 0, b: -9, c: 0, d: 0 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "One above the highest of 12 bits", value: { a: 0, b: 0, c: 2048, d: 0 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "One below the lowest of 20 bits", value: { a: 0, b: 0, c: 0, d: -524289 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const signedBitFieldsLsbTestSuite = defineTestSuite({
  name: "signed_bit_fields_lsb",
  description: "Signed integers of 4, 12 and 20 bits, least significant bit first",
  schema: {
    config: { endianness: "little_endian", bit_order: "lsb_first" },
    types: {
      SignedParts: {
        sequence: [
          { name: "a", type: "int", size: 4, signed: true },
          { name: "b", type: "int", size: 4, signed: true },
          { name: "c", type: "int", size: 12, signed: true },
          { name: "d", type: "int", size: 20, signed: true },
        ],
      },
    },
  },
  test_type: "SignedParts",
  test_cases: [
    // a | b << 4, then c | d << 12 in four bytes: ffe | 1000
    { description: "Negative and positive values", value: { a: -8, b: 7, c: -2, d: 1 }, bytes: [0x78, 0xfe, 0x1f, 0x00, 0x00] },
    { description: "All bits set", value: { a: -1, b: -1, c: -1, d: -1 }, bytes: [0xff, 0xff, 0xff, 0xff, 0xff] },
    { description: "Too large", value: { a: 0, b: 8, c: 0, d: 0 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const signedWideBitFieldsTestSuite = defineTestSuite({
  name: "signed_wide_bit_fields",
  description: "Signed integers of 60 and 64 bits",
  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      SignedWide: {
        sequence: [
          { name: "wide", type: "int", size: 60, signed: true },
          { name: "small", type: "int", size: 4, signed: true },
          { name: "whole", type: "int", size: 64, signed: true },
        ],
      },
    },
  },
  test_type: "SignedWide",
  test_cases: [
    {
      description: "Minus one",
      value: { wide: -1n, small: 1, whole: -1n },
      bytes: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xf1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
    },
    {
      description: "Lowest values",
      value: { wide: -(2n ** 59n), small: -1, whole: -(2n ** 63n) },
      bytes: [0x80, 0, 0, 0, 0, 0, 0, 0x0f, 0x80, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      description: "Highest values",
      value: { wide: 2n ** 59n - 1n, small: 0, whole: 2n ** 63n - 1n },
      bytes: [0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xf0, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
    },
    { description: "One above the highest of 60 bits", value: { wide: 2n ** 59n, small: 0, whole: 0n }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "One below the lowest of 60 bits", value: { wide: -(2n ** 59n) - 1n, small: 0, whole: 0n }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const signedBitItemsTestSuite = defineTestSuite({
  name: "signed_bit_items",
  description: "Signed integers of a few bits as array items, in an optional and in a condition",
  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      SignedItems: {
        sequence: [
          { name: "samples", type: "array", kind: "fixed", length: 4, items: { type: "int", size: 4, signed: true } },
          { name: "level", type: "int", size: 8, signed: true },
          { name: "below", type: "uint8", conditional: "level < 0" },
          { name: "extra", type: "optional", value_type: { type: "int", size: 7, signed: true }, presence_type: "bit" },
        ],
      },
    },
  },
  test_type: "SignedItems",
  test_cases: [
    // 8 7 f 0, fe, 09, then 1 1111101
    { description: "Negative values everywhere", value: { samples: [-8, 7, -1, 0], level: -2, below: 9, extra: -3 }, bytes: [0x87, 0xf0, 0xfe, 0x09, 0xfd] },
    // 1 0111111
    { description: "A condition on a positive value", value: { samples: [1, 2, 3, 4], level: 2, extra: 63 }, bytes: [0x12, 0x34, 0x02, 0xbf] },
    { description: "An item too large", value: { samples: [0, 0, 8, 0], level: 2, extra: 0 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "An optional too low", value: { samples: [0, 0, 0, 0], level: 2, extra: -65 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});
