// ABOUTME: Encoding must fail when a length does not fit the integer type that carries it.
// ABOUTME: Covers every length prefix kind and every computed length/size/position field.

import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Each suite pins both sides of the boundary: 255 still fits a uint8 and must
 * encode, 256 does not and must be rejected. A wrapped length (256 -> 0,
 * 300 -> 44) is the worst outcome: the message decodes without an error, but to
 * different data.
 */

const FILL = 0xab;
const fill = (count: number, byte: number = FILL): number[] => new Array(count).fill(byte);
const uint8Array = (prefix: string) =>
  ({ type: "array", kind: "length_prefixed", length_type: prefix, items: { type: "uint8" } }) as const;

// Prefix = number of elements.
export const lengthOverflowArrayCountTestSuite = defineTestSuite({
  name: "length_overflow_array_count",
  description: "length_prefixed array with more elements than its uint8 count can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "items", ...uint8Array("uint8") },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "255 elements fit", value: { items: fill(255) }, bytes: [255, ...fill(255)] },
    { description: "256 elements would wrap to 0", value: { items: fill(256) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "300 elements would wrap to 44", value: { items: fill(300) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

// Prefix = encoded bytes of all elements; 128 elements are 256 bytes.
export const lengthOverflowArrayBytesTestSuite = defineTestSuite({
  name: "length_overflow_array_bytes",
  description: "byte_length_prefixed array of fixed-width items with more bytes than its uint8 prefix can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "items", type: "array", kind: "byte_length_prefixed", length_type: "uint8", items: { type: "uint16" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "127 uint16 (254 bytes) fit", value: { items: fill(127, 0x0101) }, bytes: [254, ...fill(254, 0x01)] },
    { description: "128 uint16 (256 bytes) do not", value: { items: fill(128, 0x0101) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOverflowStructArrayBytesTestSuite = defineTestSuite({
  name: "length_overflow_struct_array_bytes",
  description: "byte_length_prefixed array of structs with more bytes than its uint8 prefix can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Chunk": { sequence: [{ name: "data", ...uint8Array("uint16") }] },
      "Message": {
        sequence: [
          { name: "chunks", type: "array", kind: "byte_length_prefixed", length_type: "uint8", items: { type: "Chunk" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "255 bytes fit",
      value: { chunks: [{ data: fill(253) }] },
      bytes: [255, 0, 253, ...fill(253)],
    },
    {
      description: "256 bytes do not",
      value: { chunks: [{ data: fill(200) }, { data: fill(52) }] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

// Two prefixes: the number of items, and the byte length of each item.
export const lengthOverflowPrefixedItemsTestSuite = defineTestSuite({
  name: "length_overflow_prefixed_items",
  description: "length_prefixed_items array whose count or item length does not fit in uint8",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Chunk": { sequence: [{ name: "data", ...uint8Array("uint16") }] },
      "Message": {
        sequence: [
          {
            name: "chunks",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint8",
            items: { type: "Chunk" },
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Item of 255 bytes fits",
      value: { chunks: [{ data: fill(253) }] },
      bytes: [1, 255, 0, 253, ...fill(253)],
    },
    {
      description: "Item of 256 bytes does not",
      value: { chunks: [{ data: fill(254) }] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "256 items do not",
      value: { chunks: Array.from({ length: 256 }, () => ({ data: [] })) },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

// Prefix = encoded bytes, not characters.
export const lengthOverflowStringTestSuite = defineTestSuite({
  name: "length_overflow_string",
  description: "length_prefixed utf8 string with more bytes than its uint8 prefix can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "text", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "255 ASCII characters fit", value: { text: "a".repeat(255) }, bytes: [255, ...fill(255, 0x61)] },
    { description: "256 ASCII characters do not", value: { text: "a".repeat(256) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "128 two-byte characters (256 bytes) do not", value: { text: "é".repeat(128) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOverflowBytesTestSuite = defineTestSuite({
  name: "length_overflow_bytes",
  description: "length_prefixed bytes field longer than its uint8 prefix can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "data", type: "bytes", kind: "length_prefixed", length_type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "255 bytes fit", value: { data: fill(255) }, bytes: [255, ...fill(255)] },
    { description: "256 bytes do not", value: { data: fill(256) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

// Array items that carry a prefix of their own go through separate item encoders.
export const lengthOverflowStringItemsTestSuite = defineTestSuite({
  name: "length_overflow_string_items",
  description: "Array of length_prefixed strings where one item is longer than its uint8 prefix can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          {
            name: "names",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "255-byte item fits", value: { names: ["a".repeat(255)] }, bytes: [1, 255, ...fill(255, 0x61)] },
    { description: "256-byte item does not", value: { names: ["b", "a".repeat(256)] }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

// `store` leaves the content unchanged, so both framing fields equal its size.
export const lengthOverflowCompressedSizeTestSuite = defineTestSuite({
  name: "length_overflow_compressed_size",
  description: "compressed region whose uncompressed size does not fit in size_type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Inner": { sequence: [{ name: "data", ...uint8Array("uint16") }] },
      "Message": {
        sequence: [
          { name: "payload", type: "compressed", codec: "store", value_type: "Inner", size_type: "uint8", length_type: "uint16" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "255 bytes fit",
      value: { payload: { data: fill(253) } },
      bytes: [255, 0, 255, 0, 253, ...fill(253)],
    },
    { description: "256 bytes do not", value: { payload: { data: fill(254) } }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOverflowCompressedLengthTestSuite = defineTestSuite({
  name: "length_overflow_compressed_length",
  description: "compressed region whose compressed length does not fit in length_type",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Inner": { sequence: [{ name: "data", ...uint8Array("uint16") }] },
      "Message": {
        sequence: [
          { name: "payload", type: "compressed", codec: "store", value_type: "Inner", size_type: "uint16", length_type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "255 bytes fit",
      value: { payload: { data: fill(253) } },
      bytes: [0, 255, 255, 0, 253, ...fill(253)],
    },
    { description: "256 bytes do not", value: { payload: { data: fill(254) } }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOverflowComputedLengthTestSuite = defineTestSuite({
  name: "length_overflow_computed_length",
  description: "length_of a sibling that is longer than the computed uint8 field can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "len", type: "uint8", computed: { type: "length_of", target: "data" } },
          { name: "data", type: "array", kind: "field_referenced", length_field: "len", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "255 bytes fit",
      value: { data: fill(255) },
      decoded_value: { len: 255, data: fill(255) },
      bytes: [255, ...fill(255)],
    },
    { description: "256 bytes do not", value: { data: fill(256) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

// The offset is part of the length on the wire, so it counts towards the limit.
export const lengthOverflowComputedOffsetTestSuite = defineTestSuite({
  name: "length_overflow_computed_offset",
  description: "length_of plus an offset that takes the length past uint8",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "len", type: "uint8", computed: { type: "length_of", target: "data", offset: 1 } },
          { name: "unused_bits", type: "uint8" },
          { name: "data", type: "array", kind: "eof_terminated", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "254 + 1 fits",
      value: { unused_bits: 0, data: fill(254) },
      decoded_value: { len: 255, unused_bits: 0, data: fill(254) },
      bytes: [255, 0, ...fill(254)],
    },
    { description: "255 + 1 does not", value: { unused_bits: 0, data: fill(255) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOverflowNegativeOffsetTestSuite = defineTestSuite({
  name: "length_overflow_negative_offset",
  description: "length_of minus an offset that takes the length below zero",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "extra", type: "uint64", computed: { type: "length_of", target: "data", offset: -2 } },
          { name: "data", type: "array", kind: "eof_terminated", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "3 - 2 is a valid length",
      value: { data: fill(3) },
      decoded_value: { extra: 1n, data: fill(3) },
      bytes: [0, 0, 0, 0, 0, 0, 0, 1, ...fill(3)],
    },
    { description: "1 - 2 is not", value: { data: fill(1) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOverflowComputedStructTestSuite = defineTestSuite({
  name: "length_overflow_computed_struct",
  description: "length_of a struct sibling that encodes to more bytes than the computed uint8 field can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Body": { sequence: [{ name: "data", ...uint8Array("uint16") }] },
      "Message": {
        sequence: [
          { name: "len", type: "uint8", computed: { type: "length_of", target: "body" } },
          { name: "body", type: "Body" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "255 bytes fit",
      value: { body: { data: fill(253) } },
      decoded_value: { len: 255, body: { data: fill(253) } },
      bytes: [255, 0, 253, ...fill(253)],
    },
    { description: "256 bytes do not", value: { body: { data: fill(254) } }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOverflowPositionTestSuite = defineTestSuite({
  name: "length_overflow_position",
  description: "position_of a sibling that lies further in than the computed uint8 field can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "lead", ...uint8Array("uint16") },
          { name: "tail_pos", type: "uint8", computed: { type: "position_of", target: "tail" } },
          { name: "tail", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      // 2 (count) + 252 + 1 (tail_pos) = 255
      description: "Position 255 fits",
      value: { lead: fill(252), tail: 7 },
      decoded_value: { lead: fill(252), tail_pos: 255, tail: 7 },
      bytes: [0, 252, ...fill(252), 255, 7],
    },
    { description: "Position 256 does not", value: { lead: fill(253), tail: 7 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

// `../` targets are resolved through the encode context, in some generators as
// a patch applied after the parent has been written.
export const lengthOverflowParentLengthTestSuite = defineTestSuite({
  name: "length_overflow_parent_length",
  description: "length_of a parent field that is longer than the header's uint8 can state",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Header": {
        sequence: [
          { name: "len", type: "uint8", computed: { type: "length_of", target: "../data" } },
        ],
      },
      "Message": {
        sequence: [
          { name: "header", type: "Header" },
          { name: "data", type: "array", kind: "field_referenced", length_field: "header.len", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "255 bytes fit",
      value: { header: {}, data: fill(255) },
      decoded_value: { header: { len: 255 }, data: fill(255) },
      bytes: [255, ...fill(255)],
    },
    { description: "256 bytes do not", value: { header: {}, data: fill(256) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOverflowSumOfSizesTestSuite = defineTestSuite({
  name: "length_overflow_sum_of_sizes",
  description: "sum_of_sizes over parent fields that each fit in uint8 but together do not",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Header": {
        sequence: [
          { name: "total", type: "uint8", computed: { type: "sum_of_sizes", targets: ["../first", "../second"] } },
        ],
      },
      "Message": {
        sequence: [
          { name: "header", type: "Header" },
          { name: "first", type: "array", kind: "fixed", length: 200, items: { type: "uint8" } },
          { name: "second", type: "array", kind: "eof_terminated", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "200 + 55 fits",
      value: { header: {}, first: fill(200), second: fill(55) },
      decoded_value: { header: { total: 255 }, first: fill(200), second: fill(55) },
      bytes: [255, ...fill(255)],
    },
    {
      description: "An empty field adds nothing",
      value: { header: {}, first: fill(200), second: [] },
      decoded_value: { header: { total: 200 }, first: fill(200), second: [] },
      bytes: [200, ...fill(200)],
    },
    { description: "200 + 56 does not", value: { header: {}, first: fill(200), second: fill(56) }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthOverflowSumOfTypeSizesTestSuite = defineTestSuite({
  name: "length_overflow_sum_of_type_sizes",
  description: "sum_of_type_sizes over items that each fit in uint8 but together do not",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Chunk": { sequence: [{ name: "data", ...uint8Array("uint8") }] },
      "Footer": {
        sequence: [
          { name: "total", type: "uint8", computed: { type: "sum_of_type_sizes", target: "../chunks", element_type: "Chunk" } },
        ],
      },
      "Message": {
        sequence: [
          { name: "chunks", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Chunk" } },
          { name: "footer", type: "Footer" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "201 + 54 fits",
      value: { chunks: [{ data: fill(200) }, { data: fill(53) }], footer: {} },
      decoded_value: { chunks: [{ data: fill(200) }, { data: fill(53) }], footer: { total: 255 } },
      bytes: [2, 200, ...fill(200), 53, ...fill(53), 255],
    },
    {
      description: "201 + 55 does not",
      value: { chunks: [{ data: fill(200) }, { data: fill(54) }], footer: {} },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

// first<T> selectors: a length and a position looked up from an encoded array.
const selectorTypes = (footerField: object) => ({
  "Chunk": { sequence: [{ name: "data", ...uint8Array("uint16") }] },
  "Footer": { sequence: [footerField] },
  "Message": {
    sequence: [
      { name: "lead", ...uint8Array("uint16") },
      { name: "chunks", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Chunk" } },
      { name: "footer", type: "Footer" },
    ],
  },
}) as any;

export const lengthOverflowSelectorLengthTestSuite = defineTestSuite({
  name: "length_overflow_selector_length",
  description: "length_of a first<T> item's field that is longer than the computed uint8 can state",
  schema: {
    config: { endianness: "big_endian" },
    types: selectorTypes({
      name: "first_len",
      type: "uint8",
      computed: { type: "length_of", target: "../chunks[first<Chunk>].data" },
    }),
  },
  test_type: "Message",
  test_cases: [
    {
      description: "255 bytes fit",
      value: { lead: [], chunks: [{ data: fill(255) }], footer: {} },
      decoded_value: { lead: [], chunks: [{ data: fill(255) }], footer: { first_len: 255 } },
      bytes: [0, 0, 1, 0, 255, ...fill(255), 255],
    },
    {
      description: "256 bytes do not",
      value: { lead: [], chunks: [{ data: fill(256) }], footer: {} },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const lengthOverflowSelectorPositionTestSuite = defineTestSuite({
  name: "length_overflow_selector_position",
  description: "position_of a first<T> item that lies further in than the computed uint8 can state",
  schema: {
    config: { endianness: "big_endian" },
    types: selectorTypes({
      name: "first_pos",
      type: "uint8",
      computed: { type: "position_of", target: "../chunks[first<Chunk>]" },
    }),
  },
  test_type: "Message",
  test_cases: [
    {
      // 2 (lead count) + 251 + 1 (chunk count) = 254
      description: "Position 254 fits",
      value: { lead: fill(251), chunks: [{ data: [9] }], footer: {} },
      decoded_value: { lead: fill(251), chunks: [{ data: [9] }], footer: { first_pos: 254 } },
      bytes: [0, 251, ...fill(251), 1, 0, 1, 9, 254],
    },
    {
      description: "Position 256 does not",
      value: { lead: fill(253), chunks: [{ data: [9] }], footer: {} },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
    {
      // "No such item" is all ones in the field's own width, not a position.
      description: "No matching item writes the not-found marker",
      value: { lead: [], chunks: [], footer: {} },
      decoded_value: { lead: [], chunks: [], footer: { first_pos: 0xff } },
      bytes: [0, 0, 0, 0xff],
    },
  ],
});

// `offset` applies to every length_of, whatever its target is resolved through.
export const lengthOffsetSelectorTestSuite = defineTestSuite({
  name: "length_offset_selector",
  description: "length_of a first<T> item's field, plus an offset",
  schema: {
    config: { endianness: "big_endian" },
    types: selectorTypes({
      name: "first_len",
      type: "uint8",
      computed: { type: "length_of", target: "../chunks[first<Chunk>].data", offset: 1 },
    }),
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Two bytes, stated as three",
      value: { lead: [], chunks: [{ data: [7, 8] }], footer: {} },
      decoded_value: { lead: [], chunks: [{ data: [7, 8] }], footer: { first_len: 3 } },
      bytes: [0, 0, 1, 0, 2, 7, 8, 3],
    },
    {
      description: "The offset takes 255 bytes over the limit",
      value: { lead: [], chunks: [{ data: fill(255) }], footer: {} },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const lengthOffsetEncodedStringTestSuite = defineTestSuite({
  name: "length_offset_encoded_string",
  description: "Encoded length_of a string, plus an offset for its terminator",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "len", type: "uint8", computed: { type: "length_of", target: "text", encoding: "utf8", offset: 1 } },
          { name: "text", type: "string", kind: "null_terminated", encoding: "utf8" },
        ],
      },
    },
  } as any,
  test_type: "Message",
  test_cases: [
    {
      description: "One two-byte character and its terminator",
      value: { text: "é" },
      decoded_value: { len: 3, text: "é" },
      bytes: [3, 0xc3, 0xa9, 0],
    },
  ],
});

// Some generators inline variant structs into the union encoder.
export const lengthOverflowUnionVariantTestSuite = defineTestSuite({
  name: "length_overflow_union_variant",
  description: "Length prefix and length_of inside a discriminated_union variant that overflow uint8",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Computed": {
        sequence: [
          { name: "len", type: "uint8", computed: { type: "length_of", target: "data" } },
          { name: "data", type: "array", kind: "field_referenced", length_field: "len", items: { type: "uint8" } },
        ],
      },
      "Prefixed": { sequence: [{ name: "data", ...uint8Array("uint8") }] },
      "Message": {
        sequence: [
          { name: "tag", type: "uint8" },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { field: "tag" },
            variants: [
              { when: "value == 1", type: "Computed" },
              { when: "value == 2", type: "Prefixed" },
            ],
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "255 bytes fit in the computed length",
      value: { tag: 1, body: { type: "Computed", value: { data: fill(255) } } },
      decoded_value: { tag: 1, body: { type: "Computed", value: { len: 255, data: fill(255) } } },
      bytes: [1, 255, ...fill(255)],
    },
    {
      description: "256 bytes do not fit in the computed length",
      value: { tag: 1, body: { type: "Computed", value: { data: fill(256) } } },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "256 elements do not fit in the prefix",
      value: { tag: 2, body: { type: "Prefixed", value: { data: fill(256) } } },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});
