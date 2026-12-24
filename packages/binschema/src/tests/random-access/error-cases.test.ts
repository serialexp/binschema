// ABOUTME: Error handling tests for position-based field parsing
// ABOUTME: Validates proper error messages and boundary conditions

import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Position beyond EOF - should throw error
 */
export const positionBeyondEOFTestSuite = defineTestSuite({
  name: "position_beyond_eof",
  description: "Position field pointing beyond EOF should error",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "BadFile": {
        sequence: [
          { name: "bad_offset", type: "uint32" }
        ],
        instances: [
          {
            name: "data",
            type: "DataBlock",
            position: "bad_offset"
          }
        ]
      },
      "DataBlock": {
        sequence: [
          { name: "value", type: "uint16" }
        ]
      }
    }
  },
  test_type: "BadFile",
  test_cases: [
    {
      description: "Position beyond EOF should throw",
      bytes: [
        0x00, 0x00, 0x00, 0xFF  // bad_offset = 255 (but file is only 4 bytes)
      ],
      should_error: true,
      error_code: "OUT_OF_BOUNDS",
      error_message: "Seek offset 255 out of bounds (valid range: 0-4)"
    }
  ]
});

/**
 * Position + size exceeds EOF
 */
export const positionPlusSizeExceedsEOFTestSuite = defineTestSuite({
  name: "position_plus_size_exceeds_eof",
  description: "Position + size extending beyond EOF should error",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "PartialFile": {
        sequence: [
          { name: "data_offset", type: "uint32" }
        ],
        instances: [
          {
            name: "data",
            type: "LargeBlock",
            position: "data_offset"
          }
        ]
      },
      "LargeBlock": {
        sequence: [
          { name: "a", type: "uint32" },
          { name: "b", type: "uint32" },
          { name: "c", type: "uint32" }  // Needs 12 bytes total
        ]
      }
    }
  },
  test_type: "PartialFile",
  test_cases: [
    {
      description: "Position valid but not enough bytes remain",
      bytes: [
        0x00, 0x00, 0x00, 0x04,  // data_offset = 4
        0x12, 0x34              // Only 2 bytes available (need 12)
      ],
      should_error: true,
      error_code: "INCOMPLETE_DATA",
      error_message: "Unexpected end of stream"
    }
  ]
});

/**
 * Negative position beyond start of file
 */
export const negativePositionBeyondStartTestSuite = defineTestSuite({
  name: "negative_position_beyond_start",
  description: "Negative position extending before file start should error",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "TinyFile": {
        sequence: [
          { name: "magic", type: "uint16" }
        ],
        instances: [
          {
            name: "footer",
            type: "Footer",
            position: -100,  // File is only 2 bytes!
            size: 4
          }
        ]
      },
      "Footer": {
        sequence: [
          { name: "value", type: "uint32" }
        ]
      }
    }
  },
  test_type: "TinyFile",
  test_cases: [
    {
      description: "Negative position beyond file start",
      bytes: [
        0x12, 0x34  // File is only 2 bytes
      ],
      should_error: true,
      error_code: "OUT_OF_BOUNDS",
      error_message: "Seek offset -98 out of bounds (valid range: 0-2)"
    }
  ]
});

/**
 * Invalid field reference in position expression
 */
export const invalidFieldReferenceTestSuite = defineTestSuite({
  name: "invalid_field_reference",
  description: "Position referencing non-existent field should error at schema validation",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "BadSchema": {
        sequence: [
          { name: "magic", type: "uint32" }
        ],
        instances: [
          {
            name: "data",
            type: "DataBlock",
            position: "header.does_not_exist"  // Invalid reference!
          }
        ]
      },
      "DataBlock": {
        sequence: [
          { name: "value", type: "uint16" }
        ]
      }
    }
  },
  test_type: "BadSchema",
  schema_validation_error: true,
  error_message: "Position field reference 'header' not found in type 'BadSchema'"
});

/**
 * Circular position references: each block points at the other, so following
 * them never ends. Positions are data, so only the decoder can tell.
 */
export const circularPositionReferencesTestSuite = defineTestSuite({
  name: "circular_position_references",
  description: "Following positions that lead back to where they started is an error",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "BlockA": {
        sequence: [
          { name: "offset_b", type: "uint8" }
        ],
        instances: [
          { name: "block_b", type: "BlockB", position: "offset_b" }
        ]
      },
      "BlockB": {
        sequence: [
          { name: "offset_a", type: "uint8" }
        ],
        instances: [
          { name: "block_a", type: "BlockA", position: "offset_a" }
        ]
      }
    }
  },
  test_type: "BlockA",
  test_cases: [
    {
      description: "Two blocks that point at each other",
      bytes: [0x01, 0x00],
      should_error: true,
      error_code: "INVALID_VALUE"
    }
  ]
});

/**
 * A list whose nodes say where the next one is
 */
export const linkedListPositionsTestSuite = defineTestSuite({
  name: "linked_list_positions",
  description: "A type that contains itself through a position field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Node": {
        sequence: [
          { name: "value", type: "uint8" },
          { name: "has_next", type: "uint8" },
          { name: "next_offset", type: "uint8" }
        ],
        instances: [
          {
            name: "next",
            position: "next_offset",
            type: {
              discriminator: { field: "has_next" },
              variants: [
                { when: "value == 1", type: "Node" },
                { when: "value == 0", type: "End" }
              ]
            }
          }
        ]
      },
      "End": {
        sequence: [
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Node",
  test_cases: [
    {
      description: "Two nodes, the second stored after the end marker",
      bytes: [
        0x0A, 0x01, 0x04,  // first node, next at 4
        0xEE,              // end marker at 3
        0x0B, 0x00, 0x03   // second node, end at 3
      ],
      value: {
        value: 10,
        has_next: 1,
        next_offset: 4,
        next: {
          type: "Node",
          value: {
            value: 11,
            has_next: 0,
            next_offset: 3,
            next: { type: "End", value: { marker: 0xEE } }
          }
        }
      }
    },
    {
      description: "A node that is its own successor",
      bytes: [0x0A, 0x01, 0x00],
      should_error: true,
      error_code: "INVALID_VALUE"
    }
  ]
});

/**
 * Zero-size position field
 */
export const zeroSizePositionFieldTestSuite = defineTestSuite({
  name: "zero_size_position_field",
  description: "Position field with zero size should work (empty struct)",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "FileWithEmpty": {
        sequence: [
          { name: "empty_offset", type: "uint32" }
        ],
        instances: [
          {
            name: "empty_block",
            type: "EmptyBlock",
            position: "empty_offset"
          }
        ]
      },
      "EmptyBlock": {
        sequence: []  // Empty type
      }
    }
  },
  test_type: "FileWithEmpty",
  test_cases: [
    {
      description: "Zero-size position field should succeed",
      bytes: [
        0x00, 0x00, 0x00, 0x04  // empty_offset = 4
        // No bytes at position 4 - that's ok!
      ],
      value: {
        empty_offset: 4,
        empty_block: {}
      }
    }
  ]
});

/**
 * Position field at exact EOF boundary
 */
export const positionAtEOFBoundaryTestSuite = defineTestSuite({
  name: "position_at_eof_boundary",
  description: "Position pointing to exact EOF should work for zero-size reads",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "BoundaryFile": {
        sequence: [
          { name: "offset", type: "uint32" }
        ],
        instances: [
          {
            name: "boundary_block",
            type: "EmptyBlock",
            position: "offset"
          }
        ]
      },
      "EmptyBlock": {
        sequence: []
      }
    }
  },
  test_type: "BoundaryFile",
  test_cases: [
    {
      description: "Position at EOF with zero-size type should succeed",
      bytes: [
        0x00, 0x00, 0x00, 0x04  // offset = 4 (exactly at EOF)
      ],
      value: {
        offset: 4,
        boundary_block: {}
      }
    }
  ]
});

/**
 * Multiple instances accessing same position (should cache)
 */
export const samePositionMultipleTimesTestSuite = defineTestSuite({
  name: "same_position_multiple_times",
  description: "Multiple position fields at same offset should share cached data",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "SharedPositionFile": {
        sequence: [
          { name: "shared_offset", type: "uint32" }
        ],
        instances: [
          {
            name: "view_a",
            type: "DataView",
            position: "shared_offset"
          },
          {
            name: "view_b",
            type: "DataView",
            position: "shared_offset"  // Same position!
          }
        ]
      },
      "DataView": {
        sequence: [
          { name: "value", type: "uint16" }
        ]
      }
    }
  },
  test_type: "SharedPositionFile",
  test_cases: [
    {
      description: "Two position fields at same offset should parse successfully",
      bytes: [
        0x00, 0x00, 0x00, 0x04,  // shared_offset = 4
        0x12, 0x34               // value
      ],
      value: {
        shared_offset: 4,
        view_a: { value: 0x1234 },
        view_b: { value: 0x1234 }
      }
      // TODO: Runtime test that they share the same cached data
      // expect(result.view_a).toBe(result.view_b)  // Same object reference
    }
  ]
});

/**
 * Overlapping position fields
 */
export const overlappingPositionFieldsTestSuite = defineTestSuite({
  name: "overlapping_position_fields",
  description: "Overlapping position fields should parse independently",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "OverlappingFile": {
        sequence: [
          { name: "offset_a", type: "uint32" },
          { name: "offset_b", type: "uint32" }
        ],
        instances: [
          {
            name: "block_a",
            type: "LargeBlock",  // 8 bytes
            position: "offset_a"
          },
          {
            name: "block_b",
            type: "SmallBlock",  // 2 bytes, overlaps with block_a
            position: "offset_b"
          }
        ]
      },
      "LargeBlock": {
        sequence: [
          { name: "a", type: "uint32" },
          { name: "b", type: "uint32" }
        ]
      },
      "SmallBlock": {
        sequence: [
          { name: "value", type: "uint16" }
        ]
      }
    }
  },
  test_type: "OverlappingFile",
  test_cases: [
    {
      description: "Overlapping reads should work (both read same bytes)",
      bytes: [
        0x00, 0x00, 0x00, 0x08,  // offset_a = 8
        0x00, 0x00, 0x00, 0x0A,  // offset_b = 10 (inside block_a!)
        // Data at offset 8
        0x11, 0x11, 0x22, 0x22,
        0x33, 0x33, 0x44, 0x44
      ],
      value: {
        offset_a: 8,
        offset_b: 10,
        block_a: { a: 0x11112222, b: 0x33334444 },
        block_b: { value: 0x2222 }  // Overlaps with block_a.a
      }
    }
  ]
});

/**
 * Deep nesting of position references
 */
export const deepPositionNestingTestSuite = defineTestSuite({
  name: "deep_position_nesting",
  description: "Deeply nested position field references should work",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Level0": {
        sequence: [
          { name: "level1_offset", type: "uint16" }
        ],
        instances: [
          {
            name: "level1",
            type: "Level1",
            position: "level1_offset"
          }
        ]
      },
      "Level1": {
        sequence: [
          { name: "level2_offset", type: "uint16" }
        ],
        instances: [
          {
            name: "level2",
            type: "Level2",
            position: "level2_offset"
          }
        ]
      },
      "Level2": {
        sequence: [
          { name: "level3_offset", type: "uint16" }
        ],
        instances: [
          {
            name: "level3",
            type: "Level3",
            position: "level3_offset"
          }
        ]
      },
      "Level3": {
        sequence: [
          { name: "value", type: "uint16" }
        ]
      }
    }
  },
  test_type: "Level0",
  test_cases: [
    {
      description: "Nested position references (4 levels deep)",
      bytes: [
        0x00, 0x02,  // level1_offset = 2
        0x00, 0x04,  // level2_offset = 4
        0x00, 0x06,  // level3_offset = 6
        0xAB, 0xCD   // value
      ],
      value: {
        level1_offset: 2,
        level1: {
          level2_offset: 4,
          level2: {
            level3_offset: 6,
            level3: {
              value: 0xABCD
            }
          }
        }
      }
    }
  ]
});

/**
 * Position field with wrong type (not a number)
 */
export const positionFieldWrongTypeTestSuite = defineTestSuite({
  name: "position_field_wrong_type",
  description: "Position referencing non-numeric field should error",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "BadTypeFile": {
        sequence: [
          {
            name: "not_a_number",
            type: "string",
            kind: "fixed",
            length: 4,
            encoding: "ascii"
          }
        ],
        instances: [
          {
            name: "data",
            type: "DataBlock",
            position: "not_a_number"  // String, not number!
          }
        ]
      },
      "DataBlock": {
        sequence: [
          { name: "value", type: "uint16" }
        ]
      }
    }
  },
  test_type: "BadTypeFile",
  schema_validation_error: true,
  error_message: "Position field 'data' references non-numeric field 'not_a_number' (type: string)"
});
