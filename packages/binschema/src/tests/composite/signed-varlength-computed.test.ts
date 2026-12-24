// ABOUTME: Computed lengths and counts in signed varlengths, as Thrift has them: its sizes are i32 values in zigzag
// ABOUTME: A signed varlength of 7 bits has a sign bit, so 64 is the first number that takes two bytes

import type { BinarySchema } from "../../schema/binary-schema.js";
import { defineTestSuite } from "../../schema/test-schema.js";

type SignedEncoding = "zigzag" | "leb128_signed";

const BYTES_64 = Array.from({ length: 64 }, (_, i) => i);
const BYTES_63 = BYTES_64.slice(0, 63);

/** A count, a length in a nested header, and a length around all of it, which needs the size of the other two. */
function sizesSchema(encoding: SignedEncoding): BinarySchema {
  return {
    config: { endianness: "big_endian" },
    types: {
      "Size": { type: "varlength", encoding },
      "Header": {
        sequence: [
          { name: "size", type: "varlength", encoding, computed: { type: "length_of", target: "../body" } },
        ],
      },
      "Page": {
        sequence: [
          { name: "count", type: "varlength", encoding, computed: { type: "count_of", target: "items" } },
          { name: "header", type: "Header" },
          { name: "items", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint16" } },
          { name: "body", type: "bytes", kind: "field_referenced", length_field: "header.size" },
        ],
      },
      "Message": {
        sequence: [
          { name: "total", type: "Size", computed: { type: "length_of", target: "page" } },
          { name: "page", type: "Page" },
        ],
      },
    },
  } as BinarySchema;
}

export const signedVarlengthComputedZigzagTestSuite = defineTestSuite({
  name: "signed_varlength_computed_zigzag",
  description: "Lengths and counts as zigzag varlengths",
  schema: sizesSchema("zigzag"),
  test_type: "Message",
  test_cases: [
    {
      description: "Sizes of one byte: n is written as 2n",
      value: { page: { header: {}, items: [7, 8], body: [1, 2, 3] } },
      decoded_value: { total: 9, page: { count: 2, header: { size: 3 }, items: [7, 8], body: [1, 2, 3] } },
      bytes: [18, 4, 6, 0, 7, 0, 8, 1, 2, 3],
    },
    {
      description: "Nothing in it",
      value: { page: { header: {}, items: [], body: [] } },
      decoded_value: { total: 2, page: { count: 0, header: { size: 0 }, items: [], body: [] } },
      bytes: [4, 0, 0],
    },
    {
      description: "63 is the last length of one byte",
      value: { page: { header: {}, items: [], body: BYTES_63 } },
      decoded_value: { total: 65, page: { count: 0, header: { size: 63 }, items: [], body: BYTES_63 } },
      bytes: [0x82, 0x01, 0, 126, ...BYTES_63], // 65 -> 130 = 1 * 128 + 2
    },
    {
      description: "64 takes two bytes",
      value: { page: { header: {}, items: [], body: BYTES_64 } },
      decoded_value: { total: 67, page: { count: 0, header: { size: 64 }, items: [], body: BYTES_64 } },
      bytes: [0x86, 0x01, 0, 0x80, 0x01, ...BYTES_64], // 67 -> 134 = 1 * 128 + 6, 64 -> 128
    },
    { description: "A negative count", value: undefined, bytes: [4, 1, 0], should_error: true, error_code: "INVALID_VALUE" },
    { description: "A negative length", value: undefined, bytes: [4, 0, 1], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const signedVarlengthComputedSlebTestSuite = defineTestSuite({
  name: "signed_varlength_computed_sleb",
  description: "Lengths and counts as signed LEB128 varlengths",
  schema: sizesSchema("leb128_signed"),
  test_type: "Message",
  test_cases: [
    {
      description: "Sizes of one byte",
      value: { page: { header: {}, items: [7, 8], body: [1, 2, 3] } },
      decoded_value: { total: 9, page: { count: 2, header: { size: 3 }, items: [7, 8], body: [1, 2, 3] } },
      bytes: [9, 2, 3, 0, 7, 0, 8, 1, 2, 3],
    },
    {
      description: "64 takes two bytes: in one, its highest bit would be the sign",
      value: { page: { header: {}, items: [], body: BYTES_64 } },
      decoded_value: { total: 67, page: { count: 0, header: { size: 64 }, items: [], body: BYTES_64 } },
      bytes: [0xc3, 0x00, 0, 0xc0, 0x00, ...BYTES_64],
    },
    { description: "A negative count", value: undefined, bytes: [2, 0x7f, 0], should_error: true, error_code: "INVALID_VALUE" },
    { description: "A negative length", value: undefined, bytes: [2, 0, 0x7f], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

/** The length of all that comes behind the field, which is only known once that is written. */
function followingSchema(encoding: SignedEncoding): BinarySchema {
  return {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "following", type: "varlength", encoding, computed: { type: "length_of", from_after_field: "following" } },
          { name: "a", type: "string", kind: "null_terminated" },
          { name: "b", type: "bytes", kind: "length_prefixed", length_type: "uint8" },
        ],
      },
    },
  } as BinarySchema;
}

export const signedVarlengthFollowingZigzagTestSuite = defineTestSuite({
  name: "signed_varlength_following_zigzag",
  description: "The length of what follows as zigzag varlengths",
  schema: followingSchema("zigzag"),
  test_type: "Message",
  test_cases: [
    {
      description: "One byte",
      value: { a: "hi", b: [9] },
      decoded_value: { following: 5, a: "hi", b: [9] },
      bytes: [10, 0x68, 0x69, 0, 1, 9],
    },
    {
      description: "Two bytes",
      value: { a: "hi", b: BYTES_64 },
      decoded_value: { following: 68, a: "hi", b: BYTES_64 },
      bytes: [0x88, 0x01, 0x68, 0x69, 0, 64, ...BYTES_64], // 68 -> 136 = 1 * 128 + 8
    },
  ],
});

export const signedVarlengthFollowingSlebTestSuite = defineTestSuite({
  name: "signed_varlength_following_sleb",
  description: "The length of what follows as signed LEB128 varlengths",
  schema: followingSchema("leb128_signed"),
  test_type: "Message",
  test_cases: [
    {
      description: "One byte",
      value: { a: "hi", b: [9] },
      decoded_value: { following: 5, a: "hi", b: [9] },
      bytes: [5, 0x68, 0x69, 0, 1, 9],
    },
    {
      description: "Two bytes",
      value: { a: "hi", b: BYTES_64 },
      decoded_value: { following: 68, a: "hi", b: BYTES_64 },
      bytes: [0xc4, 0x00, 0x68, 0x69, 0, 64, ...BYTES_64],
    },
  ],
});
