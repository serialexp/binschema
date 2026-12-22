// ABOUTME: Tests named optionals (`Maybe: { type: "optional", … }`) wherever a type can be named
// ABOUTME: A value that is missing has to give the marker, exactly as for an optional written in place

import { defineTestSuite } from "../../schema/test-schema.js";

const config = { endianness: "big_endian" } as const;
const types: any = {
  Maybe: { type: "optional", value_type: "uint16" },
  Point: { sequence: [{ name: "x", type: "uint8" }, { name: "y", type: "uint8" }] },
  MaybePoint: { type: "optional", value_type: "Point", presence_type: "bit" },
  Alias: { type: "Maybe" },
};

export const namedOptionalFieldTestSuite = defineTestSuite({
  name: "named_optional_field",
  description: "A named optional as the type of a field, also through another name",
  schema: {
    config,
    types: {
      ...types,
      Message: { sequence: [{ name: "first", type: "Maybe" }, { name: "second", type: "Alias" }, { name: "after", type: "uint8" }] },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Values there", value: { first: 258, second: 3, after: 9 }, bytes: [1, 1, 2, 1, 0, 3, 9] },
    { description: "No values", value: { after: 9 }, bytes: [0, 0, 9] },
  ],
});

export const namedOptionalStructTestSuite = defineTestSuite({
  name: "named_optional_struct",
  description: "A named optional of a struct, with a presence bit",
  schema: { config, types: { ...types, Message: { sequence: [{ name: "point", type: "MaybePoint" }] } } },
  test_type: "Message",
  test_cases: [
    // 1 | 0100 0000 | 1100 0000: a byte that starts in the middle of one goes from its least significant bit
    { description: "Value there", value: { point: { x: 2, y: 3 } }, bytes: [0b10100000, 0b01100000, 0] },
    { description: "No value", value: {}, bytes: [0] },
  ],
});

export const namedOptionalConditionalTestSuite = defineTestSuite({
  name: "named_optional_conditional",
  description: "A conditional field whose type is a named optional",
  schema: {
    config,
    types: {
      ...types,
      Message: {
        sequence: [
          { name: "flag", type: "uint8" },
          { name: "value", type: "Maybe", conditional: "flag == 1" },
          { name: "after", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Condition holds, value there", value: { flag: 1, value: 258, after: 9 }, bytes: [1, 1, 1, 2, 9] },
    { description: "Condition holds, no value", value: { flag: 1, after: 9 }, bytes: [1, 0, 9] },
    { description: "Condition does not hold", value: { flag: 0, after: 9 }, bytes: [0, 9] },
  ],
});

export const namedOptionalItemsTestSuite = defineTestSuite({
  name: "named_optional_items",
  description: "A named optional as the type of array items",
  schema: {
    config,
    types: { ...types, Message: { sequence: [{ name: "values", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Maybe" } }] } },
  },
  test_type: "Message",
  test_cases: [
    { description: "All there", value: { values: [258, 3] }, bytes: [2, 1, 1, 2, 1, 0, 3] },
    { description: "None", value: { values: [] }, bytes: [0] },
  ],
});

export const namedOptionalRecursiveTestSuite = defineTestSuite({
  name: "named_optional_recursive",
  description: "A struct that ends in a named optional of itself",
  schema: {
    config,
    types: {
      Next: { type: "optional", value_type: "Node" },
      Node: { sequence: [{ name: "id", type: "uint8" }, { name: "next", type: "Next" }] },
    },
  },
  test_type: "Node",
  test_cases: [
    { description: "Two nodes", value: { id: 1, next: { id: 2 } }, bytes: [1, 1, 2, 0] },
  ],
});
