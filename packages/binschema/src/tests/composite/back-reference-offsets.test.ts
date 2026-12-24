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
      error_code: "OUT_OF_BOUNDS",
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

const pointerTo = (target_type: string) => ({
  type: "back_reference", storage: "uint16", endianness: "big_endian", offset_mask: "0x3FFF", offset_from: "message_start", target_type,
});
const orPointer = (type: string, pointerType: string) => ({
  type: "discriminated_union",
  discriminator: { peek: "uint8" },
  variants: [{ type, when: "value < 0xC0" }, { type: pointerType, when: "value >= 0xC0" }],
});

export const backReferenceEncodedValueTestSuite = defineTestSuite({
  name: "back_reference_encoded_value",
  description: "What a back reference can point to are the same bytes, whatever type wrote them",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Label": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
      "Text": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
      "Wide": { type: "string", kind: "length_prefixed", length_type: "uint16", encoding: "ascii" },
      "LabelPointer": pointerTo("Label"),
      "TextPointer": pointerTo("Text"),
      "WidePointer": pointerTo("Wide"),
      "LabelName": orPointer("Label", "LabelPointer"),
      "TextName": orPointer("Text", "TextPointer"),
      "WideName": orPointer("Wide", "WidePointer"),
      "Message": {
        sequence: [
          { name: "label", type: "LabelName" },
          { name: "text", type: "TextName" },
          { name: "wide", type: "WideName" },
          { name: "wide_again", type: "WideName" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The same text with another length prefix is not the same",
      value: {
        label: label("abc"), text: { type: "TextPointer", value: "abc" },
        wide: { type: "WidePointer", value: "abc" }, wide_again: { type: "WidePointer", value: "abc" },
      },
      decoded_value: {
        label: label("abc"), text: { type: "TextPointer", value: "abc" },
        wide: { type: "Wide", value: "abc" }, wide_again: { type: "WidePointer", value: "abc" },
      },
      bytes: [...ABC, 0xc0, 0x00, 0, ...ABC, 0xc0, 0x06],
    },
  ],
});

const pair = (id: number, first: unknown, second: unknown) => ({ id, first, second });

export const backReferenceInTargetTestSuite = defineTestSuite({
  name: "back_reference_in_target",
  description: "Back references to structs that hold back references themselves",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint16", endianness: "big_endian", offset_mask: "0x3FFF" }),
      "Pair": {
        sequence: [{ name: "id", type: "uint8" }, { name: "first", type: "Name" }, { name: "second", type: "Name" }],
      },
      "PairPointer": pointerTo("Pair"),
      "PairOrPointer": orPointer("Pair", "PairPointer"),
      "Message": {
        sequence: [
          { name: "start", type: "uint8" },
          { name: "first", type: "PairOrPointer" },
          { name: "second", type: "PairOrPointer" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The offsets in the target count from the start of the message",
      value: {
        start: 9,
        first: { type: "PairPointer", value: pair(1, label("abc"), pointer("abc")) },
        second: { type: "PairPointer", value: pair(1, label("abc"), pointer("abc")) },
      },
      decoded_value: {
        start: 9,
        first: { type: "Pair", value: pair(1, label("abc"), pointer("abc")) },
        second: { type: "PairPointer", value: pair(1, label("abc"), pointer("abc")) },
      },
      bytes: [9, 1, ...ABC, 0xc0, 0x02, 0xc0, 0x01],
    },
    {
      description: "Another target with names from the first one",
      value: {
        start: 9,
        first: { type: "PairPointer", value: pair(1, label("abc"), pointer("abc")) },
        second: { type: "PairPointer", value: pair(2, pointer("abc"), pointer("abc")) },
      },
      decoded_value: {
        start: 9,
        first: { type: "Pair", value: pair(1, label("abc"), pointer("abc")) },
        second: { type: "Pair", value: pair(2, pointer("abc"), pointer("abc")) },
      },
      bytes: [9, 1, ...ABC, 0xc0, 0x02, 2, 0xc0, 0x02, 0xc0, 0x02],
    },
  ],
});

/** Links with the numbers from 1 on, written in full: each one is a pointer in the value that has nothing to point to. */
const chain = (depth: number, type: string): any =>
  Array.from({ length: depth }, (_, i) => depth - i).reduce(
    (next, id) => ({ type, value: { id, next } }), { type: "End", value: {} } as any);

export const backReferenceDeepTargetTestSuite = defineTestSuite({
  name: "back_reference_deep_target",
  description: "A chain in which each link may be a pointer: encoding takes no 2^depth steps",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "End": { sequence: [{ name: "end", type: "uint8", const: 0 }] },
      "Link": { sequence: [{ name: "id", type: "uint8" }, { name: "next", type: "LinkOrPointer" }] },
      "LinkPointer": pointerTo("Link"),
      "LinkOrPointer": {
        type: "discriminated_union",
        discriminator: { peek: "uint8" },
        variants: [
          { type: "End", when: "value == 0" },
          { type: "Link", when: "value > 0 && value < 0xC0" },
          { type: "LinkPointer", when: "value >= 0xC0" },
        ],
      },
      "Message": { sequence: [{ name: "chain", type: "LinkOrPointer" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "Forty links",
      value: { chain: chain(40, "LinkPointer") },
      decoded_value: {
        chain: JSON.parse(JSON.stringify(chain(40, "Link")).replace('"End","value":{}', '"End","value":{"end":0}')),
      },
      bytes: [...Array.from({ length: 40 }, (_, i) => i + 1), 0],
    },
  ],
});

const nameAt = (value: unknown) => ({ type: "NamePointer", value });

export const backReferenceToUnionTestSuite = defineTestSuite({
  name: "back_reference_to_union",
  description: "A back reference to a name that may be a pointer itself finds the plain text",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Label": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
      "NamePointer": pointerTo("Name"),
      "Name": orPointer("Label", "NamePointer"),
      "Message": {
        sequence: [
          { name: "start", type: "uint8" },
          { name: "first", type: "Name" },
          { name: "second", type: "Name" },
          { name: "third", type: "Name" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "A text, a pointer to it, and a pointer to such a pointer",
      value: { start: 9, first: label("abc"), second: nameAt(label("abc")), third: nameAt(nameAt(label("abc"))) },
      decoded_value: { start: 9, first: label("abc"), second: nameAt(label("abc")), third: nameAt(label("abc")) },
      bytes: [9, ...ABC, 0xc0, 0x01, 0xc0, 0x01],
    },
    {
      description: "Nothing to point to",
      value: { start: 9, first: nameAt(label("abc")), second: nameAt(label("d")), third: nameAt(label("d")) },
      decoded_value: { start: 9, first: label("abc"), second: label("d"), third: nameAt(label("d")) },
      bytes: [9, ...ABC, 1, 0x64, 0xc0, 0x05],
    },
  ],
});

export const backReferenceAlwaysPointerTestSuite = defineTestSuite({
  name: "back_reference_always_pointer",
  description: "A pointer in a place where no value can stand in full",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nameTypes({ storage: "uint16", endianness: "big_endian", offset_mask: "0x3FFF" }),
      "Message": {
        sequence: [
          { name: "start", type: "uint8" },
          { name: "first", type: "Name" },
          { name: "second", type: "Pointer" },
          { name: "more", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Pointer" } },
        ],
      },
      "Pointer": pointerTo("Label"),
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "To a text before it",
      value: { start: 9, first: label("abc"), second: "abc", more: ["abc", "abc"] },
      bytes: [9, ...ABC, 0xc0, 0x01, 2, 0xc0, 0x01, 0xc0, 0x01],
    },
    {
      description: "Nothing to point to",
      value: { start: 9, first: label("abc"), second: "abd", more: [] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
      error_message: "point",
    },
    {
      description: "Nothing to point to from an array",
      value: { start: 9, first: label("abc"), second: "abc", more: ["abc", "ab"] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
      error_message: "point",
    },
  ],
});

export const backReferenceChosenPointerTestSuite = defineTestSuite({
  name: "back_reference_chosen_pointer",
  description: "A pointer that an earlier field announces, which a value in full would contradict",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Label": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
      "Pointer": pointerTo("Label"),
      "Entry": {
        sequence: [
          { name: "is_pointer", type: "uint8" },
          {
            name: "name", type: "discriminated_union", discriminator: { field: "is_pointer" },
            variants: [{ type: "Label", when: "value == 0" }, { type: "Pointer", when: "value == 1" }],
          },
        ],
      },
      "Message": { sequence: [{ name: "first", type: "Entry" }, { name: "second", type: "Entry" }] },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "To a text before it",
      value: { first: { is_pointer: 0, name: label("abc") }, second: { is_pointer: 1, name: { type: "Pointer", value: "abc" } } },
      bytes: [0, ...ABC, 1, 0xc0, 0x01],
    },
    {
      description: "Nothing to point to",
      value: { first: { is_pointer: 0, name: label("abc") }, second: { is_pointer: 1, name: { type: "Pointer", value: "a" } } },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
      error_message: "point",
    },
  ],
});

export const backReferenceToPlainFieldTestSuite = defineTestSuite({
  name: "back_reference_to_plain_field",
  description: "What a pointer points to can be any field or item before it, not only what a union holds",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Label": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
      "Pair": { sequence: [{ name: "a", type: "uint8" }, { name: "b", type: "uint8" }] },
      "LabelPointer": pointerTo("Label"),
      "PairPointer": pointerTo("Pair"),
      "Message": {
        sequence: [
          { name: "title", type: "Label" },
          { name: "labels", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Label" } },
          { name: "pair", type: "Pair" },
          { name: "inline_pointer", ...pointerTo("Label") },
          { name: "label_pointers", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "LabelPointer" } },
          { name: "pair_pointer", type: "PairPointer" },
          { name: "inline_pointers", type: "array", kind: "length_prefixed", length_type: "uint8", items: pointerTo("Pair") },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "To a field, an item and a struct",
      value: {
        title: "abc", labels: ["d", "abc", "ef"], pair: { a: 7, b: 8 },
        inline_pointer: "abc", label_pointers: ["ef", "d", "abc"], pair_pointer: { a: 7, b: 8 },
        inline_pointers: [{ a: 7, b: 8 }],
      },
      // The labels start at 0, 5, 7 and 11, the pair at 14
      bytes: [...ABC, 3, 1, 0x64, ...ABC, 2, 0x65, 0x66, 7, 8, 0xc0, 0x00, 3, 0xc0, 0x0b, 0xc0, 0x05, 0xc0, 0x00, 0xc0, 0x0e, 1, 0xc0, 0x0e],
    },
    {
      description: "A pair with other numbers",
      value: {
        title: "abc", labels: [], pair: { a: 7, b: 8 },
        inline_pointer: "abc", label_pointers: [], pair_pointer: { a: 7, b: 9 }, inline_pointers: [],
      },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
      error_message: "point",
    },
  ],
});

export const backReferenceMeasuredPointerTestSuite = defineTestSuite({
  name: "back_reference_measured_pointer",
  description: "A length in front of the text that the pointer it measures points to",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Label": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
      "LabelPointer": pointerTo("Label"),
      "Message": {
        sequence: [
          { name: "size", type: "uint8", computed: { type: "length_of", target: "pointer" } },
          { name: "title", type: "Label" },
          { name: "pointer", type: "LabelPointer" },
        ],
      },
    },
  } as BinarySchema,
  test_type: "Message",
  test_cases: [
    {
      description: "The size of the pointer, not of the text",
      value: { title: "abc", pointer: "abc" },
      decoded_value: { size: 2, title: "abc", pointer: "abc" },
      bytes: [2, ...ABC, 0xc0, 0x01],
    },
  ],
});
