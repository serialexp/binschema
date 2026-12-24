// ABOUTME: Tests for count_of, a computed field that holds the number of elements of an array
// ABOUTME: The elements take more than one byte, so a byte length would not pass for a count

import { defineTestSuite } from "../../schema/test-schema.js";

const fill = (count: number, byte: number): number[] => new Array(count).fill(byte);

export const countOfSiblingTestSuite = defineTestSuite({
  name: "count_of_sibling",
  description: "uint16 count of an array of uint32 next to it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "count", type: "uint16", computed: { type: "count_of", target: "values" } },
          { name: "values", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint32" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "no elements", value: { values: [] }, decoded_value: { count: 0, values: [] }, bytes: [0, 0] },
    {
      description: "three elements",
      value: { values: [1, 2, 3] },
      decoded_value: { count: 3, values: [1, 2, 3] },
      bytes: [0, 3, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3],
    },
  ],
});

export const countOfStringsTestSuite = defineTestSuite({
  name: "count_of_strings",
  description: "count of strings of different lengths",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "count", type: "uint8", computed: { type: "count_of", target: "names" } },
          {
            name: "names",
            type: "array",
            kind: "field_referenced",
            length_field: "count",
            items: { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "two strings",
      value: { names: ["ab", "c"] },
      decoded_value: { count: 2, names: ["ab", "c"] },
      bytes: [2, 2, 0x61, 0x62, 1, 0x63],
    },
  ],
});

export const countOfVarlengthTestSuite = defineTestSuite({
  name: "count_of_varlength",
  description: "LEB128 count, which takes a second byte from 128 elements",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "count", type: "varlength", encoding: "leb128", computed: { type: "count_of", target: "values" } },
          { name: "values", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint16" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "127 elements",
      value: { values: fill(127, 0x0101) },
      decoded_value: { count: 127, values: fill(127, 0x0101) },
      bytes: [0x7f, ...fill(254, 0x01)],
    },
    {
      description: "130 elements",
      value: { values: fill(130, 0x0101) },
      decoded_value: { count: 130, values: fill(130, 0x0101) },
      bytes: [0x82, 0x01, ...fill(260, 0x01)],
    },
  ],
});

export const countOfParentTestSuite = defineTestSuite({
  name: "count_of_parent",
  description: "count in a header, of an array of structs in the enclosing type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Header": {
        sequence: [
          { name: "version", type: "uint8" },
          { name: "count", type: "uint8", computed: { type: "count_of", target: "../points" } },
        ],
      },
      "Point": { sequence: [{ name: "x", type: "uint8" }, { name: "y", type: "uint8" }] },
      "Message": {
        sequence: [
          { name: "header", type: "Header" },
          { name: "points", type: "array", kind: "field_referenced", length_field: "header.count", items: { type: "Point" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "two points",
      value: { header: { version: 1 }, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] },
      decoded_value: { header: { version: 1, count: 2 }, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] },
      bytes: [1, 2, 1, 2, 3, 4],
    },
  ],
});

export const countOfConditionalTestSuite = defineTestSuite({
  name: "count_of_conditional",
  description: "count of an array that is not always there",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "present", type: "uint8" },
          { name: "count", type: "uint8", computed: { type: "count_of", target: "values" } },
          {
            name: "values",
            type: "array",
            kind: "field_referenced",
            length_field: "count",
            items: { type: "uint16" },
            conditional: "present == 1",
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "present",
      value: { present: 1, values: [5, 6] },
      decoded_value: { present: 1, count: 2, values: [5, 6] },
      bytes: [1, 2, 0, 5, 0, 6],
    },
    { description: "absent", value: { present: 0 }, decoded_value: { present: 0, count: 0 }, bytes: [0, 0] },
    {
      description: "supplied but not written",
      value: { present: 0, values: [5, 6] },
      decoded_value: { present: 0, count: 0 },
      bytes: [0, 0],
    },
  ],
});

export const countOfAliasTestSuite = defineTestSuite({
  name: "count_of_alias",
  description: "count of an array behind a type alias",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Samples": { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
      "Message": {
        sequence: [
          { name: "count", type: "uint8", computed: { type: "count_of", target: "samples" } },
          { name: "samples", type: "Samples" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "two samples",
      value: { samples: [7, 8] },
      decoded_value: { count: 2, samples: [7, 8] },
      bytes: [2, 2, 0, 7, 0, 8],
    },
  ],
});

export const countOfAliasChainTestSuite = defineTestSuite({
  name: "count_of_alias_chain",
  description: "count of an array behind an alias of an alias",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Samples": { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
      "Readings": { type: "Samples" },
      "Message": {
        sequence: [
          { name: "count", type: "uint8", computed: { type: "count_of", target: "readings" } },
          { name: "readings", type: "Readings" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "two readings",
      value: { readings: [7, 8] },
      decoded_value: { count: 2, readings: [7, 8] },
      bytes: [2, 2, 0, 7, 0, 8],
    },
  ],
});

export const countOfParentAliasTestSuite = defineTestSuite({
  name: "count_of_parent_alias",
  description: "count in a header, of an array behind an alias of an alias in the enclosing type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Samples": { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
      "Readings": { type: "Samples" },
      "Header": { sequence: [{ name: "total", type: "uint8", computed: { type: "count_of", target: "../readings" } }] },
      "Message": { sequence: [{ name: "header", type: "Header" }, { name: "readings", type: "Readings" }] },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "two readings",
      value: { header: {}, readings: [7, 8] },
      decoded_value: { header: { total: 2 }, readings: [7, 8] },
      bytes: [2, 2, 0, 7, 0, 8],
    },
  ],
});

export const countOfOverflowTestSuite = defineTestSuite({
  name: "count_of_overflow",
  description: "more elements than a uint8 count can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "count", type: "uint8", computed: { type: "count_of", target: "values" } },
          { name: "values", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "255 elements fit",
      value: { values: fill(255, 9) },
      decoded_value: { count: 255, values: fill(255, 9) },
      bytes: [255, ...fill(255, 9)],
    },
    { description: "256 elements do not", value: { values: fill(256, 9) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const countOfVarlengthOverParentTestSuite = defineTestSuite({
  name: "count_of_varlength_parent",
  description: "varlength count of an array of uint16 in the enclosing type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Header": {
        sequence: [
          { name: "count", type: "varlength", encoding: "vlq", computed: { type: "count_of", target: "../values" } },
        ],
      },
      "Message": {
        sequence: [
          { name: "header", type: "Header" },
          { name: "values", type: "array", kind: "field_referenced", length_field: "header.count", items: { type: "uint16" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "200 elements",
      value: { header: {}, values: fill(200, 0x0303) },
      decoded_value: { header: { count: 200 }, values: fill(200, 0x0303) },
      bytes: [0x81, 0x48, ...fill(400, 3)],
    },
  ],
});
