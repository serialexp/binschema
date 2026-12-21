// ABOUTME: Cross-language tests for compound conditional expressions (&&, ||, !, field-to-field)
// ABOUTME: Regression tests for Go/Zig/Python conditional expression translation

import { defineTestSuite } from "../../schema/test-schema.js";

export const conditionalCompoundOrTestSuite = defineTestSuite({
  name: "conditional_compound_or",
  description: "Conditional field with logical OR expression (status == 1 || status == 2)",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "OrPacket": {
        sequence: [
          { name: "status", type: "uint8" },
          { name: "extra", type: "uint16", conditional: "status == 1 || status == 2" }
        ]
      }
    }
  },
  test_type: "OrPacket",
  test_cases: [
    {
      description: "First branch matches (status == 1)",
      value: { status: 1, extra: 0x1234 },
      bytes: [0x01, 0x12, 0x34]
    },
    {
      description: "Second branch matches (status == 2)",
      value: { status: 2, extra: 0xABCD },
      bytes: [0x02, 0xAB, 0xCD]
    },
    {
      description: "Neither branch matches (status == 3)",
      value: { status: 3 },
      bytes: [0x03]
    }
  ]
});

export const conditionalCompoundAndNegationTestSuite = defineTestSuite({
  name: "conditional_compound_and_not",
  description: "Conditional field with logical AND, negation, and field-to-field comparison",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "AndNotPacket": {
        sequence: [
          { name: "enabled", type: "bool" },
          { name: "suppressed", type: "bool" },
          { name: "a", type: "uint8" },
          { name: "b", type: "uint8" },
          { name: "active_payload", type: "uint8", conditional: "enabled && !suppressed" },
          { name: "match_payload", type: "uint8", conditional: "a == b" }
        ]
      }
    }
  },
  test_type: "AndNotPacket",
  test_cases: [
    {
      description: "enabled && !suppressed true, a == b true",
      value: { enabled: true, suppressed: false, a: 7, b: 7, active_payload: 0x42, match_payload: 0x99 },
      bytes: [0x01, 0x00, 0x07, 0x07, 0x42, 0x99]
    },
    {
      description: "suppressed true disables active_payload; a != b disables match_payload",
      value: { enabled: true, suppressed: true, a: 7, b: 8 },
      bytes: [0x01, 0x01, 0x07, 0x08]
    }
  ]
});
