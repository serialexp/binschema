// ABOUTME: A length_of a number is the value of that number, as when a header states a size that is set elsewhere
// ABOUTME: A negative number is no length: it fails the encode instead of turning into a large one

import { defineTestSuite } from "../../schema/test-schema.js";

const SIGNED = ["int8", "int16", "int32", "int64"] as const;

/** A message with a signed number, and its value as the length in a struct after it. */
const ofParent = (level: (typeof SIGNED)[number], size: object, offset?: number) => ({
  config: { endianness: "big_endian" as const },
  types: {
    "Message": { sequence: [{ name: "level", type: level }, { name: "tail", type: "Tail" }] },
    "Tail": { sequence: [{ name: "size", ...size, computed: { type: "length_of", target: "../level", ...(offset === undefined ? {} : { offset }) } }] },
  },
}) as any;

const zeros = (count: number): number[] => new Array(count).fill(0);
const number = (type: string, value: number) => (type === "int64" ? BigInt(value) : value);
const width = { int8: 1, int16: 2, int32: 4, int64: 8 };

const suites = Object.fromEntries(SIGNED.map((type) => [type, defineTestSuite({
  name: `length_of_number_${type}`,
  description: `length_of a ${type} of an enclosing struct`,
  schema: ofParent(type, { type: "uint64" }),
  test_type: "Message",
  test_cases: [
    {
      description: "A positive value",
      value: { level: number(type, 5), tail: {} },
      decoded_value: { level: number(type, 5), tail: { size: 5n } },
      bytes: [...zeros(width[type] - 1), 5, ...zeros(7), 5],
    },
    { description: "A negative value", value: { level: number(type, -3), tail: {} }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
})]));
export const lengthOfInt8TestSuite = suites.int8;
export const lengthOfInt16TestSuite = suites.int16;
export const lengthOfInt32TestSuite = suites.int32;
export const lengthOfInt64TestSuite = suites.int64;

export const lengthOfNumberSignedVarlengthTestSuite = defineTestSuite({
  name: "length_of_number_signed_varlength",
  description: "A negative value is no length in a field that can hold negative numbers either",
  schema: ofParent("int16", { type: "varlength", encoding: "zigzag" }),
  test_type: "Message",
  test_cases: [
    { description: "A positive value", value: { level: 5, tail: {} }, decoded_value: { level: 5, tail: { size: 5 } }, bytes: [0, 5, 10] },
    { description: "A negative value", value: { level: -3, tail: {} }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOfNumberOffsetTestSuite = defineTestSuite({
  name: "length_of_number_offset",
  description: "An offset does not make a length of a negative number",
  schema: ofParent("int16", { type: "uint64" }, 4),
  test_type: "Message",
  test_cases: [
    { description: "With the offset", value: { level: 3, tail: {} }, decoded_value: { level: 3, tail: { size: 7n } }, bytes: [0, 3, ...zeros(7), 7] },
    { description: "Negative, but not with the offset", value: { level: -3, tail: {} }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOfSiblingNumberTestSuite = defineTestSuite({
  name: "length_of_number_sibling",
  description: "length_of a signed number of the same struct",
  schema: {
    config: { endianness: "big_endian" },
    types: { "Message": { sequence: [{ name: "size", type: "uint64", computed: { type: "length_of", target: "level" } }, { name: "level", type: "int16" }] } },
  },
  test_type: "Message",
  test_cases: [
    { description: "A positive value", value: { level: 5 }, decoded_value: { size: 5n, level: 5 }, bytes: [...zeros(7), 5, 0, 5] },
    { description: "A negative value", value: { level: -3 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOfConditionalNumberTestSuite = defineTestSuite({
  name: "length_of_number_conditional",
  description: "A number that its condition leaves out has length zero",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "has_level", type: "uint8" },
          { name: "size", type: "uint8", computed: { type: "length_of", target: "level" } },
          { name: "level", type: "int8", conditional: "has_level == 1" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Written", value: { has_level: 1, level: 5 }, decoded_value: { has_level: 1, size: 5, level: 5 }, bytes: [1, 5, 5] },
    { description: "Left out", value: { has_level: 0 }, decoded_value: { has_level: 0, size: 0 }, bytes: [0, 0] },
    { description: "Written and negative", value: { has_level: 1, level: -1 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

/** Lengths of the numbers that have no whole bytes of their own, in the same struct and in one inside it. */
export const lengthOfNumberKindsTestSuite = defineTestSuite({
  name: "length_of_number_kinds",
  description: "length_of bit fields and varlengths",
  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      "Message": {
        sequence: [
          { name: "high", type: "int", size: 4, signed: true },
          { name: "low", type: "bit", size: 4 },
          { name: "change", type: "varlength", encoding: "zigzag" },
          { name: "high_size", type: "uint8", computed: { type: "length_of", target: "high" } },
          { name: "low_size", type: "uint8", computed: { type: "length_of", target: "low" } },
          { name: "change_size", type: "uint8", computed: { type: "length_of", target: "change" } },
          { name: "tail", type: "Tail" },
        ],
      },
      "Tail": {
        sequence: [
          { name: "high_size", type: "uint8", computed: { type: "length_of", target: "../high" } },
          { name: "low_size", type: "uint8", computed: { type: "length_of", target: "../low" } },
          { name: "change_size", type: "uint8", computed: { type: "length_of", target: "../change" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Positive values",
      value: { high: 5, low: 12, change: 7, tail: {} },
      decoded_value: { high: 5, low: 12, change: 7, high_size: 5, low_size: 12, change_size: 7, tail: { high_size: 5, low_size: 12, change_size: 7 } },
      bytes: [0x5C, 14, 5, 12, 7, 5, 12, 7],
    },
    { description: "A negative bit field", value: { high: -1, low: 12, change: 7, tail: {} }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "A negative varlength", value: { high: 5, low: 12, change: -7, tail: {} }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

/** Without a sibling that fails first. */
export const lengthOfParentBitsTestSuite = defineTestSuite({
  name: "length_of_number_parent_bits",
  description: "length_of a signed bit field of an enclosing struct",
  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      "Message": { sequence: [{ name: "level", type: "int", size: 8, signed: true }, { name: "tail", type: "Tail" }] },
      "Tail": { sequence: [{ name: "size", type: "uint64", computed: { type: "length_of", target: "../level" } }] },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "A positive value", value: { level: 5, tail: {} }, decoded_value: { level: 5, tail: { size: 5n } }, bytes: [5, ...zeros(7), 5] },
    { description: "A negative value", value: { level: -3, tail: {} }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOfFloatTestSuite = defineTestSuite({
  name: "length_of_float",
  description: "A fraction has no length",
  schema: {
    config: { endianness: "big_endian" },
    types: { "Message": { sequence: [{ name: "size", type: "uint8", computed: { type: "length_of", target: "level" } }, { name: "level", type: "float32" }] } },
  },
  test_type: "Message",
  schema_validation_error: true,
  error_message: "has no length",
});
