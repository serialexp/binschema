// ABOUTME: Tests that positions inside a union with a byte_budget count from the start of the message
// ABOUTME: As they do everywhere else: the budget limits what the variant reads in place, not where it can point

import { defineTestSuite } from "../../schema/test-schema.js";

const budgeted = (variants: any[]) => ({
  name: "body",
  type: "discriminated_union" as const,
  discriminator: { field: "tag" },
  byte_budget: { field: "size" },
  variants,
});
const rest = { name: "rest", type: "array" as const, kind: "eof_terminated" as const, items: { type: "uint8" as const } };

export const byteBudgetInstanceTestSuite = defineTestSuite({
  name: "byte_budget_instance",
  description: "A variant with a budget that has an instance elsewhere in the message",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Word": { sequence: [{ name: "word", type: "uint16" }] },
      "Elsewhere": { sequence: [{ name: "at", type: "uint8" }, rest], instances: [{ name: "target", type: "Word", position: "at" }] },
      "Message": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "size", type: "uint8" },
          budgeted([{ when: "value == 1", type: "Elsewhere" }]),
          { name: "after", type: "uint16" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Behind the budget",
      value: { tag: 1, size: 2, body: { type: "Elsewhere", value: { at: 4, rest: [7], target: { word: 0x0506 } } }, after: 0x0506 },
      bytes: [1, 2, 4, 7, 5, 6],
    },
    {
      description: "In front of the union",
      value: { tag: 1, size: 2, body: { type: "Elsewhere", value: { at: 0, rest: [7], target: { word: 0x0102 } } }, after: 0x0506 },
      bytes: [1, 2, 0, 7, 5, 6],
    },
    { description: "Past the end of the message", value: undefined, bytes: [1, 2, 5, 7, 5, 6], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const byteBudgetBackReferenceTestSuite = defineTestSuite({
  name: "byte_budget_back_reference",
  description: "A variant with a budget that points back to a name in front of it, like the RDATA of a DNS record",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Name": { sequence: [{ name: "text", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" }] },
      "NamePointer": {
        type: "back_reference", storage: "uint16", offset_mask: "0x3FFF", offset_from: "message_start", target_type: "Name", endianness: "big_endian",
      },
      "NameData": {
        sequence: [
          {
            name: "target",
            type: "discriminated_union",
            discriminator: { peek: "uint8" },
            variants: [{ when: "value >= 0xC0", type: "NamePointer" }, { when: "value < 0xC0", type: "Name" }],
          },
        ],
      },
      "Message": {
        sequence: [
          { name: "name", type: "Name" },
          { name: "tag", type: "uint8" },
          { name: "size", type: "uint8" },
          budgeted([{ when: "value == 1", type: "NameData" }]),
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "A name that was written before",
      value: { name: { text: "ab" }, tag: 1, size: 2, body: { type: "NameData", value: { target: { type: "NamePointer", value: { text: "ab" } } } } },
      bytes: [2, 0x61, 0x62, 1, 2, 0xc0, 0x00],
    },
    {
      description: "A name of its own",
      value: { name: { text: "ab" }, tag: 1, size: 2, body: { type: "NameData", value: { target: { type: "Name", value: { text: "c" } } } } },
      bytes: [2, 0x61, 0x62, 1, 2, 1, 0x63],
    },
  ],
});

export const byteBudgetNestedTestSuite = defineTestSuite({
  name: "byte_budget_nested",
  description: "Two unions with a budget in one struct, of which one holds another with an instance",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Word": { sequence: [{ name: "word", type: "uint16" }] },
      "Rest": { sequence: [rest] },
      "Inner": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "size", type: "uint8" },
          budgeted([{ when: "value == 1", type: "Rest" }]),
          { name: "at", type: "uint8" },
        ],
        instances: [{ name: "target", type: "Word", position: "at" }],
      },
      "Message": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "size", type: "uint8" },
          budgeted([{ when: "value == 1", type: "Rest" }, { when: "value == 2", type: "Inner" }]),
          { name: "last_tag", type: "uint8" },
          { name: "last_size", type: "uint8" },
          {
            name: "last",
            type: "discriminated_union",
            discriminator: { field: "last_tag" },
            byte_budget: { field: "last_size" },
            variants: [{ when: "value == 1", type: "Rest" }],
          },
        ],
        // Makes this a type that is only decoded: an encoder fills no budget up
        instances: [{ name: "first", type: "Word", position: 0 }],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "What a variant leaves of its budget is skipped",
      value: {
        tag: 2, size: 6,
        body: { type: "Inner", value: { tag: 1, size: 2, body: { type: "Rest", value: { rest: [7, 8] } }, at: 8, target: { word: 0x0103 } } },
        last_tag: 1, last_size: 3, last: { type: "Rest", value: { rest: [3, 5, 6] } }, first: { word: 0x0206 },
      },
      bytes: [2, 6, 1, 2, 7, 8, 8, 0xee, 1, 3, 3, 5, 6],
    },
    { description: "A budget larger than the one around it", value: undefined, bytes: [2, 4, 1, 3, 7, 8, 9, 1, 0], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const twoPeekingUnionsTestSuite = defineTestSuite({
  name: "two_peeking_unions",
  description: "Two unions in one struct that both peek at their variant",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Small": { sequence: [{ name: "small", type: "uint8" }] },
      "Large": { sequence: [{ name: "large", type: "uint16" }] },
      "Pair": {
        sequence: ["first", "second"].map((name) => ({
          name,
          type: "discriminated_union" as const,
          discriminator: { peek: "uint8" as const },
          variants: [{ when: "value < 0x80", type: "Small" }, { when: "value >= 0x80", type: "Large" }],
        })),
      },
    },
  },
  test_type: "Pair",
  test_cases: [
    {
      description: "One of each",
      value: { first: { type: "Large", value: { large: 0x8001 } }, second: { type: "Small", value: { small: 5 } } },
      bytes: [0x80, 0x01, 5],
    },
  ],
});

export const byteBudgetConditionalTestSuite = defineTestSuite({
  name: "byte_budget_conditional",
  description: "A union with a budget that is only there under a condition",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Word": { sequence: [{ name: "word", type: "uint16" }] },
      "Rest": { sequence: [rest] },
      "Message": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "size", type: "uint8" },
          { ...budgeted([{ when: "value == 1", type: "Word" }, { when: "value == 2", type: "Rest" }]), conditional: "tag != 0" },
          { name: "after", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "The variant ends where the budget does",
      value: { tag: 2, size: 3, body: { type: "Rest", value: { rest: [4, 5, 6] } }, after: 7 },
      bytes: [2, 3, 4, 5, 6, 7],
    },
    {
      description: "The variant leaves a byte of the budget",
      value: { tag: 1, size: 3, body: { type: "Word", value: { word: 0x0405 } }, after: 7 },
      bytes: [1, 3, 4, 5, 6, 7],
      decode_only: true,
    },
    { description: "Not there", value: { tag: 0, size: 0, after: 7 }, bytes: [0, 0, 7] },
  ],
});
