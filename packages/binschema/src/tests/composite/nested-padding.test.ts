// ABOUTME: Padding in a struct that does not start at an aligned place in the message
// ABOUTME: Every encoder, decoder and length counts from the start of the message

import { defineTestSuite } from "../../schema/test-schema.js";

/** Takes 2 to 5 bytes, depending on where it is. */
const INNER = { sequence: [{ name: "x", type: "uint8" }, { name: "gap", type: "padding", align_to: 4 }, { name: "y", type: "uint8" }] };

const first = { name: "first", type: "uint8" };
const items = (more: object) => ({ type: "array", items: { type: "Inner" }, ...more });

/** A message of these fields, and other types that they use. */
function padded(name: string, description: string, sequence: object[], test_cases: object[], types: object = {}) {
  return defineTestSuite({
    name,
    description,
    schema: { config: { endianness: "big_endian" }, types: { "Outer": { sequence }, "Inner": INNER, ...types } } as any,
    test_type: "Outer",
    test_cases: test_cases as any,
  });
}

export const nestedPaddingTestSuite = padded("nested_padding", "A struct with padding behind one byte",
  [first, { name: "inner", type: "Inner" }],
  [{ description: "Two bytes of padding", value: { first: 1, inner: { x: 2, y: 3 } }, bytes: [1, 2, 0, 0, 3] }]);

export const nestedPaddingDeeperTestSuite = padded("nested_padding_deeper", "Padding two structs down, and behind it",
  [first, { name: "middle", type: "Middle" }, { name: "gap", type: "padding", align_to: 8 }, { name: "last", type: "uint8" }],
  [{
    description: "Each counts from the start of the message",
    value: { first: 1, middle: { second: 2, inner: { x: 3, y: 4 } }, last: 5 },
    bytes: [1, 2, 3, 0, 4, 0, 0, 0, 5],
  }],
  { "Middle": { sequence: [{ name: "second", type: "uint8" }, { name: "inner", type: "Inner" }] } });

export const nestedPaddingItemsTestSuite = padded("nested_padding_items", "Items that take different numbers of bytes",
  [first, { name: "items", ...items({ kind: "length_prefixed", length_type: "uint8" }) }],
  [{ description: "Two items", value: { first: 1, items: [{ x: 2, y: 3 }, { x: 4, y: 5 }] }, bytes: [1, 2, 2, 0, 3, 4, 0, 0, 5] }]);

export const nestedPaddingByteLengthTestSuite = padded("nested_padding_byte_length", "Items behind their length in bytes",
  [{ name: "items", ...items({ kind: "byte_length_prefixed", length_type: "uint8" }) }],
  [{ description: "Two items", value: { items: [{ x: 2, y: 3 }, { x: 4, y: 5 }] }, bytes: [8, 2, 0, 0, 3, 4, 0, 0, 5] }]);

export const nestedPaddingFramedItemsTestSuite = padded("nested_padding_framed_items", "Items that each have their length in front",
  [{ name: "items", ...items({ kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint8" }) }],
  [{ description: "Two items", value: { items: [{ x: 2, y: 3 }, { x: 4, y: 5 }] }, bytes: [2, 3, 2, 0, 3, 3, 4, 0, 5] }]);

export const nestedPaddingOptionalTestSuite = padded("nested_padding_optional", "An optional struct with padding",
  [first, { name: "maybe", type: "optional", value_type: "Inner" }, { name: "last", type: "uint8" }],
  [
    { description: "There", value: { first: 1, maybe: { x: 2, y: 3 }, last: 4 }, bytes: [1, 1, 2, 0, 3, 4] },
    { description: "Not there", value: { first: 1, last: 4 }, bytes: [1, 0, 4] },
  ]);

export const nestedPaddingChoiceTestSuite = padded("nested_padding_choice", "A variant with padding",
  [first, { name: "body", type: "choice", choices: [{ type: "Near" }, { type: "Far" }] }],
  [
    { description: "Up to a multiple of 2", value: { first: 9, body: { type: "Near", y: 3 } }, decoded_value: { first: 9, body: { type: "Near", tag: 1, y: 3 } }, bytes: [9, 1, 3] },
    { description: "Up to a multiple of 4", value: { first: 9, body: { type: "Far", y: 3 } }, decoded_value: { first: 9, body: { type: "Far", tag: 2, y: 3 } }, bytes: [9, 2, 0, 0, 3] },
  ],
  {
    "Near": { sequence: [{ name: "tag", type: "uint8", const: 1 }, { name: "gap", type: "padding", align_to: 2 }, { name: "y", type: "uint8" }] },
    "Far": { sequence: [{ name: "tag", type: "uint8", const: 2 }, { name: "gap", type: "padding", align_to: 4 }, { name: "y", type: "uint8" }] },
  });

export const nestedPaddingRegionTestSuite = padded("nested_padding_region", "Padding in a compressed region counts from the start of what is in it",
  [first, { name: "packed", type: "compressed", codec: "store", size_type: "uint8", length_type: "uint8", value_type: "Inner" }],
  [{ description: "Three bytes of padding", value: { first: 1, packed: { x: 2, y: 3 } }, bytes: [1, 5, 5, 2, 0, 0, 0, 3] }]);

export const nestedPaddingLengthTestSuite = padded("nested_padding_length", "The length of a struct with padding counts what it takes where it is",
  [first, { name: "size", type: "uint16", computed: { type: "length_of", target: "body" } }, { name: "body", type: "Inner" }],
  [{ description: "No padding needed", value: { first: 1, body: { x: 2, y: 3 } }, decoded_value: { first: 1, size: 2, body: { x: 2, y: 3 } }, bytes: [1, 0, 2, 2, 3] }]);

export const nestedPaddingLengthLaterTestSuite = padded("nested_padding_length_later", "With a text of any length between the length and the struct",
  [{ name: "size", type: "uint8", computed: { type: "length_of", target: "body" } }, { name: "text", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" }, { name: "body", type: "Inner" }],
  [
    { description: "Aligned", value: { text: "a", body: { x: 2, y: 3 } }, decoded_value: { size: 2, text: "a", body: { x: 2, y: 3 } }, bytes: [2, 1, 97, 2, 3] },
    { description: "Not aligned", value: { text: "ab", body: { x: 2, y: 3 } }, decoded_value: { size: 5, text: "ab", body: { x: 2, y: 3 } }, bytes: [5, 2, 97, 98, 2, 0, 0, 0, 3] },
  ]);

export const nestedPaddingLengthOutsideTestSuite = padded("nested_padding_length_outside", "The length is in a header in front of the struct",
  [{ name: "head", type: "Head" }, { name: "body", type: "Inner" }],
  [{ description: "Two bytes of padding", value: { head: {}, body: { x: 2, y: 3 } }, decoded_value: { head: { size: 4 }, body: { x: 2, y: 3 } }, bytes: [4, 2, 0, 0, 3] }],
  { "Head": { sequence: [{ name: "size", type: "uint8", computed: { type: "length_of", target: "../body" } }] } });

export const nestedPaddingLengthAfterTestSuite = padded("nested_padding_length_after", "A length of all that follows it, with padding in that",
  [first, { name: "size", type: "uint16", computed: { type: "length_of", from_after_field: "size" } }, { name: "inner", type: "Inner" }, { name: "gap", type: "padding", align_to: 4 }, { name: "last", type: "uint8" }],
  [{
    description: "In the struct and in the one inside it",
    value: { first: 1, inner: { x: 2, y: 3 }, last: 4 },
    decoded_value: { first: 1, size: 6, inner: { x: 2, y: 3 }, last: 4 },
    bytes: [1, 0, 6, 2, 3, 0, 0, 0, 4],
  }]);

export const nestedPaddingItemLengthTestSuite = padded("nested_padding_item_length", "The lengths of items with padding",
  [
    { name: "head", type: "Head" },
    { name: "items", ...items({ kind: "length_prefixed", length_type: "uint8" }) },
  ],
  [{
    description: "Of the last one, and of all",
    value: { head: {}, items: [{ x: 2, y: 3 }, { x: 4, y: 5 }] },
    decoded_value: { head: { last: 4, total: 6 }, items: [{ x: 2, y: 3 }, { x: 4, y: 5 }] },
    bytes: [4, 6, 2, 2, 3, 4, 0, 0, 5],
  }],
  { "Head": { sequence: [{ name: "last", type: "uint8", computed: { type: "length_of", target: "../items[last<Inner>]" } }, { name: "total", type: "uint8", computed: { type: "sum_of_type_sizes", target: "../items", element_type: "Inner" } }] } });

export const nestedPaddingPositionTestSuite = padded("nested_padding_position", "Positions of fields behind padding",
  [
    { name: "at", type: "uint8", computed: { type: "position_of", target: "tail" } },
    { name: "inner", type: "Inner" },
    { name: "gap", type: "padding", align_to: 4 },
    { name: "tail", type: "uint8" },
    { name: "foot", type: "Foot" },
  ],
  [{
    description: "From the same struct and from another one",
    value: { inner: { x: 2, y: 3 }, tail: 7, foot: {} },
    decoded_value: { at: 8, inner: { x: 2, y: 3 }, tail: 7, foot: { at: 8 } },
    bytes: [8, 2, 0, 0, 3, 0, 0, 0, 7, 8],
  }],
  { "Foot": { sequence: [{ name: "at", type: "uint8", computed: { type: "position_of", target: "../tail" } }] } });

export const nestedPaddingLengthBehindTestSuite = padded("nested_padding_length_behind", "A length behind the struct may be of any width",
  [first, { name: "body", type: "Inner" }, { name: "size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "body" } }],
  [{ description: "Two bytes of padding", value: { first: 1, body: { x: 2, y: 3 } }, decoded_value: { first: 1, body: { x: 2, y: 3 }, size: 4 }, bytes: [1, 2, 0, 0, 3, 4] }]);

const sized = (name: string, type: string) => [{ name: "size", type: "uint8", computed: { type: "length_of", target: name } }, { name, type }];

export const nestedPaddingLengthNestedTestSuite = padded("nested_padding_length_nested", "Lengths in structs that are measured themselves",
  [first, { name: "middle", type: "Middle" }],
  [{
    description: "Three bytes of padding",
    value: { first: 1, middle: { second: 9, wrap: { body: { x: 2, y: 3 } } } },
    decoded_value: { first: 1, middle: { second: 9, size: 6, wrap: { size: 5, body: { x: 2, y: 3 } } } },
    bytes: [1, 9, 6, 5, 2, 0, 0, 0, 3],
  }],
  {
    "Middle": { sequence: [{ name: "second", type: "uint8" }, ...sized("wrap", "Wrap")] },
    "Wrap": { sequence: sized("body", "Inner") },
  });

export const nestedPaddingLengthConditionalTestSuite = padded("nested_padding_length_conditional", "A length that is not always there moves the struct behind it",
  [first, { name: "size", type: "uint8", conditional: "first == 1", computed: { type: "length_of", target: "body" } }, { name: "body", type: "Inner" }],
  [
    { description: "There", value: { first: 1, body: { x: 2, y: 3 } }, decoded_value: { first: 1, size: 3, body: { x: 2, y: 3 } }, bytes: [1, 3, 2, 0, 3] },
    { description: "Not there", value: { first: 0, body: { x: 2, y: 3 } }, bytes: [0, 2, 0, 0, 3] },
  ]);
