import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Test suite for float32 (32-bit IEEE 754 floating point)
 *
 * Wire format: 4 bytes, IEEE 754 single precision
 * Endianness applies to byte order
 */
export const float32BigEndianTestSuite = defineTestSuite({
  name: "float32_big_endian",
  description: "32-bit IEEE 754 float (big endian)",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "Float32Value": {
        sequence: [
          { name: "value", type: "float32" }
        ]
      }
    }
  },

  test_type: "Float32Value",

  test_cases: [
    {
      description: "Zero (0.0)",
      value: { value: 0.0 },
      decoded_value: { value: 0.0 },
      bytes: [0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "One (1.0)",
      value: { value: 1.0 },
      decoded_value: { value: 1.0 },
      bytes: [0x3F, 0x80, 0x00, 0x00], // IEEE 754: 0x3F800000
    },
    {
      description: "Negative one (-1.0)",
      value: { value: -1.0 },
      decoded_value: { value: -1.0 },
      bytes: [0xBF, 0x80, 0x00, 0x00], // IEEE 754: 0xBF800000
    },
    {
      description: "Pi (3.14159265359)",
      value: { value: 3.14159265359 },
      decoded_value: { value: 3.14159265359 },
      bytes: [0x40, 0x49, 0x0F, 0xDB], // IEEE 754: approximately pi
    },
    {
      description: "Very small number (0.000001)",
      value: { value: 0.000001 },
      decoded_value: { value: 0.000001 },
      bytes: [0x35, 0x86, 0x37, 0xBD],
    },
    {
      description: "Infinity",
      value: { value: Infinity },
      decoded_value: { value: Infinity },
      bytes: [0x7F, 0x80, 0x00, 0x00],
    },
    {
      description: "Negative infinity",
      value: { value: -Infinity },
      decoded_value: { value: -Infinity },
      bytes: [0xFF, 0x80, 0x00, 0x00],
    },
    {
      description: "NaN (the quiet NaN every language writes)",
      value: { value: NaN },
      bytes: [0x7F, 0xC0, 0x00, 0x00],
    },
    {
      description: "Negative zero keeps its sign",
      value: { value: -0.0 },
      bytes: [0x80, 0x00, 0x00, 0x00],
    },
    {
      description: "Smallest subnormal (2^-149)",
      value: { value: 2 ** -149 },
      bytes: [0x00, 0x00, 0x00, 0x01],
    },
    {
      description: "Smallest normal (2^-126)",
      value: { value: 2 ** -126 },
      bytes: [0x00, 0x80, 0x00, 0x00],
    },
    {
      description: "Largest finite value",
      value: { value: (2 - 2 ** -23) * 2 ** 127 },
      bytes: [0x7F, 0x7F, 0xFF, 0xFF],
    },
  ]
});

/**
 * Test suite for float64 (64-bit IEEE 754 floating point)
 *
 * Wire format: 8 bytes, IEEE 754 double precision
 * Endianness applies to byte order
 */
export const float64BigEndianTestSuite = defineTestSuite({
  name: "float64_big_endian",
  description: "64-bit IEEE 754 double (big endian)",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "Float64Value": {
        sequence: [
          { name: "value", type: "float64" }
        ]
      }
    }
  },

  test_type: "Float64Value",

  test_cases: [
    {
      description: "Zero (0.0)",
      value: { value: 0.0 },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "One (1.0)",
      value: { value: 1.0 },
      bytes: [0x3F, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "Negative one (-1.0)",
      value: { value: -1.0 },
      bytes: [0xBF, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "Pi (3.141592653589793)",
      value: { value: Math.PI },
      bytes: [0x40, 0x09, 0x21, 0xFB, 0x54, 0x44, 0x2D, 0x18],
    },
    {
      description: "Euler's number (2.718281828459045)",
      value: { value: Math.E },
      bytes: [0x40, 0x05, 0xBF, 0x0A, 0x8B, 0x14, 0x57, 0x69],
    },
    {
      description: "Very small number (1e-10)",
      value: { value: 1e-10 },
      bytes: [0x3D, 0xDB, 0x7C, 0xDF, 0xD9, 0xD7, 0xBD, 0xBB],
    },
    {
      description: "Infinity",
      value: { value: Infinity },
      bytes: [0x7F, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "Negative infinity",
      value: { value: -Infinity },
      bytes: [0xFF, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "NaN (the quiet NaN every language writes)",
      value: { value: NaN },
      bytes: [0x7F, 0xF8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "Negative zero keeps its sign",
      value: { value: -0.0 },
      bytes: [0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "Smallest subnormal (2^-1074)",
      value: { value: Number.MIN_VALUE },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01],
    },
    {
      description: "Largest finite value",
      value: { value: Number.MAX_VALUE },
      bytes: [0x7F, 0xEF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF],
    },
  ]
});

/**
 * Test suite for float32 little endian
 *
 * Wire format: 4 bytes, IEEE 754 single precision, LSB first
 */
export const float32LittleEndianTestSuite = defineTestSuite({
  name: "float32_little_endian",
  description: "32-bit IEEE 754 float (little endian)",

  schema: {
    config: {
      endianness: "little_endian",
    },
    types: {
      "Float32Value": {
        sequence: [
          { name: "value", type: "float32" }
        ]
      }
    }
  },

  test_type: "Float32Value",

  test_cases: [
    {
      description: "Zero (0.0)",
      value: { value: 0.0 },
      bytes: [0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "One (1.0)",
      value: { value: 1.0 },
      bytes: [0x00, 0x00, 0x80, 0x3F], // Little endian
    },
    {
      description: "Pi (3.14159265359)",
      value: { value: 3.14159265359 },
      bytes: [0xDB, 0x0F, 0x49, 0x40], // Little endian
    },
    {
      description: "NaN",
      value: { value: NaN },
      bytes: [0x00, 0x00, 0xC0, 0x7F], // Little endian
    },
    {
      description: "Negative zero keeps its sign",
      value: { value: -0.0 },
      bytes: [0x00, 0x00, 0x00, 0x80], // Little endian
    },
  ]
});

/**
 * Test suite for float64 little endian
 *
 * Wire format: 8 bytes, IEEE 754 double precision, LSB first
 */
export const float64LittleEndianTestSuite = defineTestSuite({
  name: "float64_little_endian",
  description: "64-bit IEEE 754 float (little endian)",

  schema: {
    config: {
      endianness: "little_endian",
    },
    types: {
      "Float64Value": {
        sequence: [
          { name: "value", type: "float64" }
        ]
      }
    }
  },

  test_type: "Float64Value",

  test_cases: [
    {
      description: "Zero (0.0)",
      value: { value: 0.0 },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    },
    {
      description: "One (1.0)",
      value: { value: 1.0 },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF0, 0x3F], // Little endian
    },
    {
      description: "Negative one (-1.0)",
      value: { value: -1.0 },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF0, 0xBF], // Little endian
    },
    {
      description: "Pi (3.141592653589793)",
      value: { value: Math.PI },
      bytes: [0x18, 0x2D, 0x44, 0x54, 0xFB, 0x21, 0x09, 0x40], // Little endian
    },
    {
      description: "Euler's number (2.718281828459045)",
      value: { value: Math.E },
      bytes: [0x69, 0x57, 0x14, 0x8B, 0x0A, 0xBF, 0x05, 0x40], // Little endian
    },
    {
      description: "Very small number (1e-10)",
      value: { value: 1e-10 },
      bytes: [0xBB, 0xBD, 0xD7, 0xD9, 0xDF, 0x7C, 0xDB, 0x3D], // Little endian
    },
    {
      description: "Negative zero keeps its sign",
      value: { value: -0.0 },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80], // Little endian
    },
    {
      description: "NaN",
      value: { value: NaN },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF8, 0x7F], // Little endian
    },
    {
      description: "Infinity",
      value: { value: Infinity },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF0, 0x7F], // Little endian
    },
    {
      description: "Negative infinity",
      value: { value: -Infinity },
      bytes: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF0, 0xFF], // Little endian
    },
  ]
});

/**
 * The special values inside an array, an optional and a conditional field.
 */
export const floatContainersTestSuite = defineTestSuite({
  name: "float_containers",
  description: "NaN, infinities and negative zero in arrays, optionals and conditionals",

  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Readings": {
        sequence: [
          { name: "samples", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "float64" } },
          { name: "offset", type: "optional", value_type: "float32" },
          { name: "has_limit", type: "uint8" },
          { name: "limit", type: "float32", conditional: "has_limit == 1" },
        ]
      }
    }
  },

  test_type: "Readings",

  test_cases: [
    {
      description: "Special values everywhere",
      value: { samples: [NaN, -0.0, Infinity], offset: -0.0, has_limit: 1, limit: -Infinity },
      bytes: [
        0x03,
        0x7F, 0xF8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x7F, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x01, 0x80, 0x00, 0x00, 0x00,
        0x01, 0xFF, 0x80, 0x00, 0x00,
      ],
    },
    {
      description: "Ordinary values",
      value: { samples: [1, -2.5], offset: 0.5, has_limit: 1, limit: 2 },
      bytes: [
        0x02,
        0x3F, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0xC0, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x01, 0x3F, 0x00, 0x00, 0x00,
        0x01, 0x40, 0x00, 0x00, 0x00,
      ],
    },
  ]
});

/**
 * Floats that start in the middle of a byte. Each byte of the float is then
 * written least significant bit first, as any other byte value is.
 */
export const floatUnalignedTestSuite = defineTestSuite({
  name: "float_unaligned",
  description: "float32 and float64 after a 4-bit field",

  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      "Unaligned": {
        sequence: [
          { name: "a", type: "bit", size: 4 },
          { name: "single", type: "float32" },
          { name: "b", type: "bit", size: 4 },
          { name: "c", type: "bit", size: 4 },
          { name: "double", type: "float64" },
          { name: "d", type: "bit", size: 4 },
        ]
      }
    }
  },

  test_type: "Unaligned",

  test_cases: [
    {
      description: "One",
      value: { a: 10, single: 1, b: 5, c: 10, double: 1, d: 5 },
      bytes: [
        // 1010 | 3F: 11111100 | 80: 00000001 | 00 | 00 | 0101
        0xAF, 0xC0, 0x10, 0x00, 0x05,
        // 1010 | 3F: 11111100 | F0: 00001111 | 00 x6 | 0101
        0xAF, 0xC0, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05,
      ],
    },
    {
      description: "NaN and negative zero",
      value: { a: 10, single: NaN, b: 5, c: 10, double: -0.0, d: 5 },
      bytes: [
        // 1010 | 7F: 11111110 | C0: 00000011 | 00 | 00 | 0101
        0xAF, 0xE0, 0x30, 0x00, 0x05,
        // 1010 | 80: 00000001 | 00 x7 | 0101
        0xA0, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05,
      ],
    },
  ]
});
