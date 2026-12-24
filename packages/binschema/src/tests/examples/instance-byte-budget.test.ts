// ABOUTME: Tests that the byte_budget of an inline union in an instance limits what its variant reads
// ABOUTME: A variant that reads to the end stops at the budget, and one cannot read past it

import { defineTestSuite } from "../../schema/test-schema.js";

const rest = { name: "data", type: "array" as const, kind: "eof_terminated" as const, items: { type: "uint8" as const } };

export const instanceByteBudgetTestSuite = defineTestSuite({
  name: "instance_byte_budget",
  description: "An instance union by a field, limited to the bytes that another field states",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Rest": { sequence: [rest] },
      "Word": { sequence: [{ name: "word", type: "uint16" }] },
      "Container": {
        sequence: [{ name: "tag", type: "uint8" }, { name: "at", type: "uint8" }, { name: "size", type: "uint8" }],
        instances: [
          {
            name: "body",
            position: "at",
            type: {
              discriminator: { field: "tag" },
              byte_budget: { field: "size" },
              variants: [{ when: "value == 1", type: "Rest" }, { when: "value == 2", type: "Word" }],
            },
          },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    {
      description: "A variant that reads to the end stops at the budget",
      value: { tag: 1, at: 4, size: 2, body: { type: "Rest", value: { data: [5, 6] } } },
      bytes: [1, 4, 2, 0xee, 5, 6, 9],
    },
    {
      description: "A budget of nothing",
      value: { tag: 1, at: 4, size: 0, body: { type: "Rest", value: { data: [] } } },
      bytes: [1, 4, 0, 0xee, 5, 6, 9],
    },
    {
      description: "A variant within its budget",
      value: { tag: 2, at: 3, size: 2, body: { type: "Word", value: { word: 0x0506 } } },
      bytes: [2, 3, 2, 5, 6, 9],
    },
    { description: "A variant larger than its budget", value: undefined, bytes: [2, 3, 1, 5, 6, 9], should_error: true, error_code: "INVALID_VALUE" },
    { description: "A budget past the end of the input", value: undefined, bytes: [1, 4, 4, 0xee, 5, 6, 9], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const instanceByteBudgetPeekTestSuite = defineTestSuite({
  name: "instance_byte_budget_peek",
  description: "An instance union that peeks at its variant inside the budget",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Rest": { sequence: [{ name: "tag", type: "uint8" }, rest] },
      "Word": { sequence: [{ name: "tag", type: "uint8" }, { name: "word", type: "uint16" }] },
      "Container": {
        sequence: [{ name: "size", type: "uint8" }],
        instances: [
          {
            name: "body",
            position: 1,
            type: {
              discriminator: { peek: "uint8" },
              byte_budget: { field: "size" },
              variants: [{ when: "value == 1", type: "Rest" }, { when: "value == 2", type: "Word" }],
            },
          },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    {
      description: "A variant that reads to the end stops at the budget",
      value: { size: 3, body: { type: "Rest", value: { tag: 1, data: [5, 6] } } },
      bytes: [3, 1, 5, 6, 9],
    },
    { description: "A variant larger than its budget", value: undefined, bytes: [2, 2, 5, 6, 9], should_error: true, error_code: "INVALID_VALUE" },
    { description: "No room to peek", value: undefined, bytes: [0, 1, 5, 6, 9], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

const budgetFieldProblem = (name: string, sequence: any[], error_message: string) =>
  defineTestSuite({
    name,
    description: "The byte_budget of an instance union names a field that holds no number of bytes",
    schema_validation_error: true,
    error_message,
    schema: {
      config: { endianness: "big_endian" },
      types: {
        "Rest": { sequence: [rest] },
        "Container": {
          sequence: [{ name: "tag", type: "uint8" }, ...sequence],
          instances: [
            {
              name: "body",
              position: 1,
              type: { discriminator: { field: "tag" }, byte_budget: { field: "size" }, variants: [{ when: "value == 1", type: "Rest" }] },
            },
          ],
        },
      },
    },
    test_type: "Container",
  });

export const instanceByteBudgetMissingTestSuite = budgetFieldProblem(
  "instance_byte_budget_missing", [], "byte_budget.field 'size' not found in sequence fields");

export const instanceByteBudgetTextTestSuite = budgetFieldProblem(
  "instance_byte_budget_text",
  [{ name: "size", type: "string", kind: "fixed", length: 2, encoding: "ascii" }],
  "byte_budget.field 'size' must be a numeric type");
