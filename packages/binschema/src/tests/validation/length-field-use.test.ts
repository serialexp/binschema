// ABOUTME: Validation tests for `length_field` on kinds that do not read it
// ABOUTME: A prefixed array next to its own length field wrote the length twice without any error

import { defineTestSuite } from "../../schema/test-schema.js";

export const lengthFieldOnPrefixedArrayTestSuite = defineTestSuite({
  name: "error_length_field_on_length_prefixed_array",
  description: "A length-prefixed array writes its own length, so it cannot also name a length field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Record: {
        sequence: [
          { name: "size", type: "uint16" },
          {
            name: "data",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint16",
            length_field: "size",
            items: { type: "uint8" },
          },
        ],
      },
    },
  },
  test_type: "Record",
  schema_validation_error: true,
  error_message: "'length_field' has no effect with kind 'length_prefixed'",
});

export const lengthFieldOnPrefixedItemTestSuite = defineTestSuite({
  name: "error_length_field_on_byte_length_prefixed_item",
  description: "The same inside array items",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Record: {
        sequence: [
          { name: "size", type: "uint8" },
          {
            name: "rows",
            type: "array",
            kind: "fixed",
            length: 2,
            items: {
              type: "array",
              kind: "byte_length_prefixed",
              length_type: "uint8",
              length_field: "size",
              items: { type: "uint8" },
            },
          },
        ],
      },
    },
  },
  test_type: "Record",
  schema_validation_error: true,
  error_message: "'length_field' has no effect with kind 'byte_length_prefixed'",
});
