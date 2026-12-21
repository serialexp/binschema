// ABOUTME: Cross-language tests for `const` fixed-length primitive arrays (e.g. PNG/MIDI magic headers)
// ABOUTME: Verifies encode/decode round-trip and size calculation across TS, Go, Rust, Python, and Zig

import { defineTestSuite } from "../../schema/test-schema.js";

export const constFixedUint8ArrayTestSuite = defineTestSuite({
  name: "const_fixed_uint8_array",
  description: "Struct with a const fixed uint8 array field (PNG-style magic bytes)",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "FileHeader": {
        sequence: [
          {
            name: "magic",
            type: "array",
            kind: "fixed",
            length: 8,
            items: { type: "uint8" },
            const: [137, 80, 78, 71, 13, 10, 26, 10]
          },
          { name: "version", type: "uint16" }
        ]
      }
    }
  },
  test_type: "FileHeader",
  test_cases: [
    {
      description: "PNG 8-byte magic header followed by version",
      value: {
        version: 0x0102
      },
      decoded_value: {
        magic: [137, 80, 78, 71, 13, 10, 26, 10],
        version: 0x0102
      },
      bytes: [137, 80, 78, 71, 13, 10, 26, 10, 0x01, 0x02]
    }
  ]
});

export const constFixedUint16ArrayTestSuite = defineTestSuite({
  name: "const_fixed_uint16_array",
  description: "Struct with a const fixed uint16 array field",
  schema: {
    config: { endianness: "little_endian" },
    types: {
      "TaggedRecord": {
        sequence: [
          {
            name: "preamble",
            type: "array",
            kind: "fixed",
            length: 2,
            items: { type: "uint16" },
            const: [0x1234, 0x5678]
          },
          { name: "payload", type: "uint8" }
        ]
      }
    }
  },
  test_type: "TaggedRecord",
  test_cases: [
    {
      description: "Little-endian uint16 const preamble",
      value: {
        payload: 0xAA
      },
      decoded_value: {
        preamble: [0x1234, 0x5678],
        payload: 0xAA
      },
      bytes: [0x34, 0x12, 0x78, 0x56, 0xAA]
    }
  ]
});
