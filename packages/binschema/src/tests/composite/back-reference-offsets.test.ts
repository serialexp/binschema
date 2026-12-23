import type { BinarySchema } from "../../schema/binary-schema.js";
import { defineTestSuite } from "../../schema/test-schema.js";

/** A name that is either a text or a pointer to one, told apart by the highest bits of its first byte. */
const nameTypes = (pointerType: Record<string, string>, firstPointerByte = "0xC0") => ({
  "Label": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
  "LabelPointer": { type: "back_reference", offset_from: "message_start", target_type: "Label", ...pointerType },
  "Name": {
    type: "discriminated_union",
    discriminator: { peek: "uint8" },
    variants: [
      { type: "Label", when: `value < ${firstPointerByte}` },
      { type: "LabelPointer", when: `value >= ${firstPointerByte}` },
    ],
  },
});

const GAP = { name: "gap", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } };

const label = (value: string) => ({ type: "Label", value });
const pointer = (value: string) => ({ type: "LabelPointer", value });
const ABC = [3, 0x61, 0x62, 0x63];
const zeros = (length: number): number[] => new Array(length).fill(0);

export const backReferenceMaskReachTestSuite = defineTestSuite({
  name: "back_reference_mask_reach",
  description: "A value whose offset does not fit offset_mask is written in full, however often it comes",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint16", endianness: "big_endian", offset_mask: "0x001F" }),
      "Message": {
        sequence: [GAP, { name: "first", type: "Name" }, { name: "second", type: "Name" }, { name: "third", type: "Name" }],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The highest offset that fits",
      value: { gap: zeros(30), first: pointer("abc"), second: pointer("abc"), third: pointer("abc") },
      decoded_value: { gap: zeros(30), first: label("abc"), second: pointer("abc"), third: pointer("abc") },
      bytes: [30, ...zeros(30), ...ABC, 0xc0, 0x1f, 0xc0, 0x1f],
    },
    {
      description: "One byte further",
      value: { gap: zeros(31), first: label("abc"), second: pointer("abc"), third: pointer("abc") },
      decoded_value: { gap: zeros(31), first: label("abc"), second: label("abc"), third: label("abc") },
      bytes: [31, ...zeros(31), ...ABC, ...ABC, ...ABC],
    },
  ],
});

export const backReferenceUint8ReachTestSuite = defineTestSuite({
  name: "back_reference_uint8_reach",
  description: "A pointer of one byte",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint8", offset_mask: "0x3F" }),
      "Message": { sequence: [GAP, { name: "first", type: "Name" }, { name: "second", type: "Name" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The highest offset that fits",
      value: { gap: zeros(62), first: label("abc"), second: pointer("abc") },
      bytes: [62, ...zeros(62), ...ABC, 0xff],
    },
    {
      description: "One byte further",
      value: { gap: zeros(63), first: label("abc"), second: pointer("abc") },
      decoded_value: { gap: zeros(63), first: label("abc"), second: label("abc") },
      bytes: [63, ...zeros(63), ...ABC, ...ABC],
    },
  ],
});

export const backReferenceUint32TestSuite = defineTestSuite({
  name: "back_reference_uint32",
  description: "A pointer of four bytes, with its highest bits set",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint32", endianness: "big_endian", offset_mask: "0x3FFFFFFF" }),
      "Message": { sequence: [GAP, { name: "first", type: "Name" }, { name: "second", type: "Name" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "An offset of one",
      value: { gap: [], first: label("abc"), second: pointer("abc") },
      bytes: [0, ...ABC, 0xc0, 0x00, 0x00, 0x01],
    },
  ],
});

export const backReferenceOneFlagBitTestSuite = defineTestSuite({
  name: "back_reference_one_flag_bit",
  description: "The second highest bit belongs to the offset if offset_mask has it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint16", endianness: "big_endian", offset_mask: "0x7FFF" }, "0x80"),
      "Message": { sequence: [GAP, { name: "first", type: "Name" }, { name: "second", type: "Name" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "An offset of one",
      value: { gap: [], first: label("abc"), second: pointer("abc") },
      bytes: [0, ...ABC, 0x80, 0x01],
    },
  ],
});

export const backReferenceFromCurrentPositionTestSuite = defineTestSuite({
  name: "back_reference_from_current_position",
  description: "offset_from current_position: how many bytes the target lies before the end of the pointer",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint8", offset_mask: "0x3F", offset_from: "current_position" }),
      "Message": {
        sequence: [{ name: "first", type: "Name" }, GAP, { name: "second", type: "Name" }, { name: "third", type: "Name" }],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Two pointers to the same place",
      value: { first: pointer("abc"), gap: [], second: pointer("abc"), third: pointer("abc") },
      decoded_value: { first: label("abc"), gap: [], second: pointer("abc"), third: pointer("abc") },
      bytes: [...ABC, 0, 0xc6, 0xc7],
    },
    {
      description: "The furthest that fits, and one byte more",
      value: { first: label("abc"), gap: zeros(57), second: pointer("abc"), third: pointer("abc") },
      decoded_value: { first: label("abc"), gap: zeros(57), second: pointer("abc"), third: label("abc") },
      bytes: [...ABC, 57, ...zeros(57), 0xff, ...ABC],
    },
    {
      description: "A value that had to be written again is pointed to from there",
      value: { first: label("abc"), gap: zeros(58), second: pointer("abc"), third: pointer("abc") },
      decoded_value: { first: label("abc"), gap: zeros(58), second: label("abc"), third: pointer("abc") },
      bytes: [...ABC, 58, ...zeros(58), ...ABC, 0xc5],
    },
    {
      description: "A pointer to before the start of the message",
      value: undefined,
      bytes: [...ABC, 0, 0xc7, 0xc7],
      should_error: true,
    },
  ],
});

export const backReferenceNestedPositionTestSuite = defineTestSuite({
  name: "back_reference_from_current_position_nested",
  description: "offset_from current_position between structs in an array, with a 16-bit pointer",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint16", endianness: "big_endian", offset_mask: "0x3FFF", offset_from: "current_position" }),
      "Entry": { sequence: [{ name: "id", type: "uint8" }, { name: "name", type: "Name" }] },
      "Message": {
        sequence: [{ name: "entries", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } }],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The second and the third entry point to the first",
      value: { entries: [{ id: 1, name: label("abc") }, { id: 2, name: pointer("abc") }, { id: 3, name: pointer("abc") }] },
      // The text is at 2, the pointers end at 9 and 12
      bytes: [3, 1, ...ABC, 2, 0xc0, 0x07, 3, 0xc0, 0x0a],
    },
  ],
});

export const backReferenceToMidByteTestSuite = defineTestSuite({
  name: "back_reference_to_mid_byte",
  description: "A text that starts in the middle of a byte has no byte offset to point to",
  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      ...nameTypes({ storage: "uint16", endianness: "big_endian", offset_mask: "0x3FFF" }),
      "Label": { type: "string", kind: "null_terminated", encoding: "ascii" },
      "Number": { sequence: [{ name: "value", type: "uint8" }] },
      "Message": {
        sequence: [
          { name: "kind", type: "bit", size: 4 },
          {
            name: "first", type: "discriminated_union", discriminator: { field: "kind" },
            variants: [{ type: "Label", when: "value == 0" }, { type: "Number", when: "value == 1" }],
          },
          { name: "rest", type: "bit", size: 4 },
          { name: "second", type: "Name" },
          { name: "third", type: "Name" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The first text at a byte boundary is pointed to",
      value: { kind: 0, first: label("abc"), rest: 15, second: pointer("abc"), third: pointer("abc") },
      decoded_value: { kind: 0, first: label("abc"), rest: 15, second: label("abc"), third: pointer("abc") },
      // 0000, then 61 62 63 00 from their lowest bits, then 1111
      bytes: [0x08, 0x64, 0x6c, 0x60, 0x0f, 0x61, 0x62, 0x63, 0x00, 0xc0, 0x05],
    },
  ],
});

export const backReferenceRelativeLengthTestSuite = defineTestSuite({
  name: "back_reference_from_current_position_length",
  description: "length_of a name that is a pointer from current_position, in front of it and behind it",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint8", offset_mask: "0x3F", offset_from: "current_position" }),
      "Message": {
        sequence: [
          GAP,
          { name: "first", type: "Name" },
          { name: "size_before", type: "uint8", computed: { type: "length_of", target: "second" } },
          { name: "second", type: "Name" },
          { name: "size_after", type: "uint8", computed: { type: "length_of", target: "second" } },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "A pointer of one byte",
      value: { gap: [7, 7], first: label("abc"), second: pointer("abc") },
      decoded_value: { gap: [7, 7], first: label("abc"), size_before: 1, second: pointer("abc"), size_after: 1 },
      bytes: [2, 7, 7, ...ABC, 1, 0xc6, 1],
    },
    {
      description: "Another name",
      value: { gap: [], first: label("abc"), second: pointer("a") },
      decoded_value: { gap: [], first: label("abc"), size_before: 2, second: label("a"), size_after: 2 },
      bytes: [0, ...ABC, 2, 1, 0x61, 2],
    },
  ],
});

export const backReferenceToOtherUnionTestSuite = defineTestSuite({
  name: "back_reference_to_other_union",
  description: "A back reference to a text in a union that cannot hold a pointer itself",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint16", endianness: "big_endian", offset_mask: "0x3FFF" }),
      "Number": { sequence: [{ name: "value", type: "uint8" }] },
      "Message": {
        sequence: [
          { name: "kind", type: "uint8" },
          {
            name: "first", type: "discriminated_union", discriminator: { field: "kind" },
            variants: [{ type: "Label", when: "value == 0" }, { type: "Number", when: "value == 1" }],
          },
          { name: "second", type: "Name" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "A text that was there before",
      value: { kind: 0, first: label("abc"), second: pointer("abc") },
      bytes: [0, ...ABC, 0xc0, 0x01],
    },
    {
      description: "Nothing to point to",
      value: { kind: 1, first: { type: "Number", value: { value: 9 } }, second: pointer("abc") },
      decoded_value: { kind: 1, first: { type: "Number", value: { value: 9 } }, second: label("abc") },
      bytes: [1, 9, ...ABC],
    },
  ],
});
