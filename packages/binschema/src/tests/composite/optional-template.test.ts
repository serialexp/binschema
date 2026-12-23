// ABOUTME: Tests templates whose type parameter is the value of an optional or of a compressed region
// ABOUTME: And instantiated templates as such a value; both in the places where a type can be named

import { defineTestSuite } from "../../schema/test-schema.js";

const config = { endianness: "big_endian" } as const;
const types: any = {
  "Maybe<T>": { type: "optional", value_type: "T" },
  "Pair<T>": { sequence: [{ name: "left", type: "Maybe<T>" }, { name: "right", type: "T" }] },
  "Slot<T>": { sequence: [{ name: "value", type: "optional", value_type: "T" }] },
  Point: { sequence: [{ name: "x", type: "uint8" }, { name: "y", type: "uint8" }] },
};

export const optionalTemplateFieldTestSuite = defineTestSuite({
  name: "optional_template_field",
  description: "Fields whose type is an optional template, of a number, a struct and another template",
  schema: {
    config,
    types: {
      ...types,
      Message: {
        sequence: [
          { name: "number", type: "Maybe<uint16>" },
          { name: "point", type: "Maybe<Point>" },
          { name: "pair", type: "Maybe<Pair<uint8>>" },
          { name: "after", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Values there",
      value: { number: 258, point: { x: 2, y: 3 }, pair: { left: 4, right: 5 }, after: 9 },
      bytes: [1, 1, 2, 1, 2, 3, 1, 1, 4, 5, 9],
    },
    { description: "Only the innermost missing", value: { pair: { right: 5 }, after: 9 }, bytes: [0, 0, 1, 0, 5, 9] },
    { description: "No values", value: { after: 9 }, bytes: [0, 0, 0, 9] },
  ],
});

export const optionalTemplateInStructTestSuite = defineTestSuite({
  name: "optional_template_in_struct",
  description: "A struct template with an optional field of its parameter",
  schema: {
    config,
    types: {
      ...types,
      Message: {
        sequence: [
          { name: "point", type: "Slot<Point>" },
          { name: "slots", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Slot<uint16>" } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Some there",
      value: { point: { value: { x: 2, y: 3 } }, slots: [{ value: 258 }, {}] },
      bytes: [1, 2, 3, 2, 1, 1, 2, 0],
    },
    { description: "None there", value: { point: {}, slots: [] }, bytes: [0, 0] },
  ],
});

export const templateAsNestedValueTestSuite = defineTestSuite({
  name: "template_as_nested_value",
  description: "An instantiated template as the value of an optional and of a compressed region",
  schema: {
    config,
    types: {
      ...types,
      "Packed<T>": { sequence: [{ name: "body", type: "compressed", codec: "store", value_type: "T", size_type: "uint8", length_type: "uint8" }] },
      Message: {
        sequence: [
          { name: "pair", type: "optional", value_type: "Pair<uint8>" },
          { name: "region", type: "compressed", codec: "store", value_type: "Pair<uint16>", size_type: "uint8", length_type: "uint8" },
          { name: "packed", type: "Packed<Point>" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "All values there",
      value: { pair: { left: 4, right: 5 }, region: { left: 258, right: 3 }, packed: { body: { x: 6, y: 7 } } },
      bytes: [1, 1, 4, 5, 5, 5, 1, 1, 2, 0, 3, 2, 2, 6, 7],
    },
    {
      description: "Optionals missing",
      value: { region: { right: 3 }, packed: { body: { x: 6, y: 7 } } },
      bytes: [0, 3, 3, 0, 0, 3, 2, 2, 6, 7],
    },
  ],
});
