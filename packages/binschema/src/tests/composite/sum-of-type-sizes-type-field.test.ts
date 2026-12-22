import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * The items of an array of one type are all of that type, also if they have a
 * field that is called `type`.
 */
export const sumOfTypeSizesTypeFieldTestSuite = defineTestSuite({
  name: "sum_of_type_sizes_type_field",
  description: "sum_of_type_sizes over items with a field called 'type'",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Record: { sequence: [{ name: "type", type: "uint8" }, { name: "value", type: "uint16" }] },
      Footer: {
        sequence: [
          { name: "size", type: "uint16", computed: { type: "sum_of_type_sizes", target: "../records", element_type: "Record" } },
        ],
      },
      File: {
        sequence: [
          { name: "records", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Record" } },
          { name: "footer", type: "Footer" },
        ],
      },
    },
  },
  test_type: "File",
  test_cases: [
    {
      description: "Two records of three bytes",
      value: { records: [{ type: 5, value: 1 }, { type: 0, value: 2 }], footer: {} },
      decoded_value: { records: [{ type: 5, value: 1 }, { type: 0, value: 2 }], footer: { size: 6 } },
      bytes: [0x02, 0x05, 0x00, 0x01, 0x00, 0x00, 0x02, 0x00, 0x06],
    },
  ],
});
