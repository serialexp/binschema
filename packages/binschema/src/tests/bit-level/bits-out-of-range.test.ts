import { defineTestSuite } from "../../schema/test-schema.js";

/** A value with more bits than its field has is an encode error: the bits that do not fit would be lost. */
export const bitsOutOfRangeTestSuite = defineTestSuite({
  name: "bits_out_of_range",
  description: "Unsigned fields of 3, 5, 12 and 36 bits given values that need one more bit",
  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      Parts: {
        sequence: [
          { name: "a", type: "bit", size: 3 },
          { name: "b", type: "bit", size: 5 },
          { name: "c", type: "bit", size: 12 },
          { name: "d", type: "bit", size: 36 },
        ],
      },
    },
  },
  test_type: "Parts",
  test_cases: [
    // 101 01001
    { description: "Values that fit", value: { a: 5, b: 9, c: 1, d: 2 }, bytes: [0xa9, 0x00, 0x10, 0x00, 0x00, 0x00, 0x02] },
    { description: "Highest values", value: { a: 7, b: 31, c: 4095, d: 2 ** 36 - 1 }, bytes: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff] },
    { description: "3 bits", value: { a: 8, b: 0, c: 0, d: 0 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "5 bits", value: { a: 0, b: 32, c: 0, d: 0 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "12 bits", value: { a: 0, b: 0, c: 4096, d: 0 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "36 bits", value: { a: 0, b: 0, c: 0, d: 2 ** 36 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const bitfieldOutOfRangeTestSuite = defineTestSuite({
  name: "bitfield_out_of_range",
  description: "Parts of a bitfield given values that need one more bit",
  schema: {
    config: { endianness: "little_endian", bit_order: "lsb_first" },
    types: {
      Flagged: {
        sequence: [
          {
            name: "flags",
            type: "bitfield",
            size: 16,
            fields: [
              { name: "low", offset: 0, size: 3 },
              { name: "high", offset: 3, size: 13 },
            ],
          },
        ],
      },
    },
  },
  test_type: "Flagged",
  test_cases: [
    // 5 | 1 << 3
    { description: "Values that fit", value: { flags: { low: 5, high: 1 } }, bytes: [0x0d, 0x00] },
    { description: "Highest values", value: { flags: { low: 7, high: 8191 } }, bytes: [0xff, 0xff] },
    { description: "3 bits", value: { flags: { low: 8, high: 0 } }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "13 bits", value: { flags: { low: 0, high: 8192 } }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});
