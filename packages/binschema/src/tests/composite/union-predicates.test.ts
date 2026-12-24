// ABOUTME: Tests which variant a discriminated union picks: ranges, compound conditions, fallbacks
// ABOUTME: Covers unions in a sequence, in an array and in an instance, and payload types used twice

import { defineTestSuite } from "../../schema/test-schema.js";

const payloads = {
  Small: { sequence: [{ name: "a", type: "uint8" }] },
  Big: { sequence: [{ name: "b", type: "uint16" }] },
  Other: { sequence: [{ name: "c", type: "uint8" }, { name: "d", type: "uint8" }] },
};

/** 1 and 2 are both Small, 0x10-0x1F is Big, everything else is Other. */
const variants = [
  { when: "value == 1", type: "Small" },
  { when: "value == 2", type: "Small" },
  { when: "value >= 0x10 && value < 0x20", type: "Big" },
  { type: "Other" },
];

export const unionPredicatesFieldTestSuite = defineTestSuite({
  name: "union_predicates_field",
  description: "Inline union in a sequence with a repeated payload type, a range and a fallback",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...payloads,
      Message: {
        sequence: [
          { name: "kind", type: "uint8" },
          { name: "body", type: "discriminated_union", discriminator: { field: "kind" }, variants },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "First condition of the repeated type",
      value: { kind: 1, body: { type: "Small", value: { a: 7 } } },
      bytes: [0x01, 0x07],
    },
    {
      description: "Second condition of the repeated type",
      value: { kind: 2, body: { type: "Small", value: { a: 8 } } },
      bytes: [0x02, 0x08],
    },
    {
      description: "Start of the range",
      value: { kind: 0x10, body: { type: "Big", value: { b: 0x0102 } } },
      bytes: [0x10, 0x01, 0x02],
    },
    {
      description: "End of the range",
      value: { kind: 0x1F, body: { type: "Big", value: { b: 0x0304 } } },
      bytes: [0x1F, 0x03, 0x04],
    },
    {
      description: "Just past the range",
      value: { kind: 0x20, body: { type: "Other", value: { c: 5, d: 6 } } },
      bytes: [0x20, 0x05, 0x06],
    },
  ],
});

/** The first byte of an item is both the tag that is peeked at and part of its payload. */
const taggedPayloads = {
  Ping: { sequence: [{ name: "tag", type: "uint8" }] },
  Data: { sequence: [{ name: "tag", type: "uint8" }, { name: "b", type: "uint16" }] },
};

const taggedVariants = [
  { when: "value == 1 || value == 3", type: "Ping" },
  { when: "value == 2", type: "Ping" },
  { when: "value > 0x7F", type: "Data" },
];

export const unionPredicatesArrayTestSuite = defineTestSuite({
  name: "union_predicates_array",
  description: "Array of inline peek unions with a repeated payload type and compound conditions",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...taggedPayloads,
      Batch: {
        sequence: [
          {
            name: "items",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "discriminated_union", discriminator: { peek: "uint8" }, variants: taggedVariants },
          },
        ],
      },
    },
  },
  test_type: "Batch",
  test_cases: [
    {
      description: "Every condition once",
      value: {
        items: [
          { type: "Ping", value: { tag: 1 } },
          { type: "Ping", value: { tag: 2 } },
          { type: "Ping", value: { tag: 3 } },
          { type: "Data", value: { tag: 0x80, b: 0x0102 } },
        ],
      },
      bytes: [0x04, 0x01, 0x02, 0x03, 0x80, 0x01, 0x02],
    },
    {
      description: "No condition matches",
      bytes: [0x01, 0x04],
      should_error: true,
      error_code: "INVALID_VARIANT",
      value: undefined,
    },
  ],
});

export const unionPredicatesInstanceTestSuite = defineTestSuite({
  name: "union_predicates_instance",
  description: "Inline union in an instance with a repeated payload type, a range and a fallback",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...payloads,
      File: {
        sequence: [
          { name: "kind", type: "uint8" },
          { name: "offset", type: "uint8" },
        ],
        instances: [
          { name: "body", type: { discriminator: { field: "kind" }, variants }, position: "offset" },
        ],
      },
    },
  },
  test_type: "File",
  test_cases: [
    {
      description: "First condition of the repeated type",
      value: { kind: 1, offset: 2, body: { type: "Small", value: { a: 7 } } },
      bytes: [0x01, 0x02, 0x07],
    },
    {
      description: "Second condition of the repeated type",
      value: { kind: 2, offset: 3, body: { type: "Small", value: { a: 8 } } },
      bytes: [0x02, 0x03, 0xFF, 0x08],
    },
    {
      description: "Range",
      value: { kind: 0x1F, offset: 2, body: { type: "Big", value: { b: 0x0304 } } },
      bytes: [0x1F, 0x02, 0x03, 0x04],
    },
    {
      description: "Fallback",
      value: { kind: 0x20, offset: 2, body: { type: "Other", value: { c: 5, d: 6 } } },
      bytes: [0x20, 0x02, 0x05, 0x06],
    },
  ],
});

export const unionPredicatesInstancePeekTestSuite = defineTestSuite({
  name: "union_predicates_instance_peek",
  description: "Inline union in an instance that peeks at a single byte, with compound conditions",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...taggedPayloads,
      File: {
        sequence: [{ name: "offset", type: "uint8" }],
        instances: [
          { name: "body", type: { discriminator: { peek: "uint8" }, variants: taggedVariants }, position: "offset" },
        ],
      },
    },
  },
  test_type: "File",
  test_cases: [
    {
      description: "Second half of an or",
      value: { offset: 1, body: { type: "Ping", value: { tag: 3 } } },
      bytes: [0x01, 0x03],
    },
    {
      description: "Second condition of the repeated type",
      value: { offset: 1, body: { type: "Ping", value: { tag: 2 } } },
      bytes: [0x01, 0x02],
    },
    {
      description: "Greater than",
      value: { offset: 2, body: { type: "Data", value: { tag: 0x80, b: 0x0102 } } },
      bytes: [0x02, 0xFF, 0x80, 0x01, 0x02],
    },
  ],
});

const wideTagged = {
  Short: { sequence: [{ name: "tag", type: "uint16" }] },
  Long: { sequence: [{ name: "tag", type: "uint16" }, { name: "b", type: "uint8" }] },
};

const wideVariants = [
  { when: "value < 0x0100", type: "Short" },
  { type: "Long" },
];

export const unionPredicatesInstancePeekWideTestSuite = defineTestSuite({
  name: "union_predicates_instance_peek_wide",
  description: "Inline union in an instance that peeks at two bytes, with a fallback",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...wideTagged,
      File: {
        sequence: [{ name: "offset", type: "uint8" }],
        instances: [
          { name: "body", type: { discriminator: { peek: "uint16", endianness: "big_endian" }, variants: wideVariants }, position: "offset" },
        ],
      },
    },
  },
  test_type: "File",
  test_cases: [
    {
      description: "Condition",
      value: { offset: 1, body: { type: "Short", value: { tag: 0x00FF } } },
      bytes: [0x01, 0x00, 0xFF],
    },
    {
      description: "Fallback",
      value: { offset: 1, body: { type: "Long", value: { tag: 0x0100, b: 9 } } },
      bytes: [0x01, 0x01, 0x00, 0x09],
    },
  ],
});

export const unionPredicatesStandaloneTestSuite = defineTestSuite({
  name: "union_predicates_standalone",
  description: "Named peek union with a fallback, as a field and as array items",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...wideTagged,
      Item: { type: "discriminated_union", discriminator: { peek: "uint16", endianness: "big_endian" }, variants: wideVariants },
      Batch: {
        sequence: [
          { name: "first", type: "Item" },
          { name: "rest", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Item" } },
        ],
      },
    },
  },
  test_type: "Batch",
  test_cases: [
    {
      description: "Condition as the field, both as items",
      value: {
        first: { type: "Short", value: { tag: 1 } },
        rest: [
          { type: "Long", value: { tag: 0x0200, b: 3 } },
          { type: "Short", value: { tag: 4 } },
        ],
      },
      bytes: [0x00, 0x01, 0x02, 0x02, 0x00, 0x03, 0x00, 0x04],
    },
    {
      description: "Fallback as the field",
      value: { first: { type: "Long", value: { tag: 0x0100, b: 9 } }, rest: [] },
      bytes: [0x01, 0x00, 0x09, 0x00],
    },
  ],
});

const enumVariants = [
  { when: "value == 1 || value == 2", type: "Small" },
  { when: "value == 3", type: "Big" },
  { type: "Other" },
];

export const unionPredicatesEnumTestSuite = defineTestSuite({
  name: "union_predicates_enum",
  description: "Inline and named unions that go by a field whose type is an enum",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...payloads,
      Kind: { type: "enum", repr: "uint8", variants: { tiny: 1, small: 2, large: 3, other: 4 } },
      Body: { type: "discriminated_union", discriminator: { field: "kind" }, variants: enumVariants },
      Message: {
        sequence: [
          { name: "kind", type: "Kind" },
          { name: "inline", type: "discriminated_union", discriminator: { field: "kind" }, variants: enumVariants },
          { name: "named", type: "Body" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Second half of an or",
      value: { kind: 2, inline: { type: "Small", value: { a: 7 } }, named: { type: "Small", value: { a: 8 } } },
      bytes: [0x02, 0x07, 0x08],
    },
    {
      description: "Equality",
      value: { kind: 3, inline: { type: "Big", value: { b: 0x0102 } }, named: { type: "Big", value: { b: 0x0304 } } },
      bytes: [0x03, 0x01, 0x02, 0x03, 0x04],
    },
    {
      description: "Fallback",
      value: { kind: 4, inline: { type: "Other", value: { c: 1, d: 2 } }, named: { type: "Other", value: { c: 3, d: 4 } } },
      bytes: [0x04, 0x01, 0x02, 0x03, 0x04],
    },
  ],
});
