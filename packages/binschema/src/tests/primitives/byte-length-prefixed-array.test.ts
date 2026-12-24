/**
 * Test byte_length_prefixed arrays
 *
 * This array kind reads items until N bytes have been consumed.
 * Used in ASN.1 SEQUENCE structures where the length field specifies
 * the byte length of the contents, not the item count.
 */

import type { TestSuite } from "../../schema/test-schema.js";

export const byteLengthPrefixedSimpleTestSuite: TestSuite = {
  name: "byte_length_prefixed_simple",
  description: "Byte-length-prefixed array of simple uint8 values",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          {
            name: "items",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint8",
            items: { type: "uint8" }
          }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "3 bytes of data",
      value: {
        items: [0x0A, 0x0B, 0x0C]
      },
      bytes: [
        0x03,              // byte_length: 3 (auto-computed)
        0x0A, 0x0B, 0x0C   // items: 3 bytes
      ]
    },
    {
      description: "Empty (0 bytes)",
      value: {
        items: []
      },
      bytes: [
        0x00   // byte_length: 0 (auto-computed), no items
      ]
    },
    {
      description: "5 bytes of data",
      value: {
        items: [0x01, 0x02, 0x03, 0x04, 0x05]
      },
      bytes: [
        0x05,                          // byte_length: 5 (auto-computed)
        0x01, 0x02, 0x03, 0x04, 0x05  // items: 5 bytes
      ]
    }
  ]
};

/**
 * The byte length is a frame: items may neither read past it nor stop short of
 * it, whatever follows in the input. Every suite below puts a `marker` byte
 * after the array, so an item that overran the frame would swallow the marker
 * instead of failing at the end of the input.
 */
export const byteLengthPrefixedUint16TestSuite: TestSuite = {
  name: "byte_length_prefixed_uint16",
  description: "Two-byte items must exactly fill the declared byte length",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          {
            name: "items",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint8",
            items: { type: "uint16" }
          },
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Two items, then the marker",
      value: { items: [0x0102, 0x0304], marker: 0xEE },
      bytes: [0x04, 0x01, 0x02, 0x03, 0x04, 0xEE]
    },
    {
      description: "No items, then the marker",
      value: { items: [], marker: 0xEE },
      bytes: [0x00, 0xEE]
    },
    {
      description: "Second item crosses the end of the frame",
      value: { items: [], marker: 0 },
      bytes: [0x03, 0x01, 0x02, 0x03, 0x04, 0xEE],
      should_error: true,
      error_code: "INVALID_VALUE"
    },
    {
      description: "Byte length exceeds the input",
      value: { items: [], marker: 0 },
      bytes: [0x06, 0x01, 0x02, 0x03, 0x04],
      should_error: true,
      error_code: "INCOMPLETE_DATA"
    }
  ]
};

export const byteLengthPrefixedStructTestSuite: TestSuite = {
  name: "byte_length_prefixed_struct",
  description: "Variable-size struct items stay inside a uint16 byte length",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Entry": {
        sequence: [
          { name: "tag", type: "uint8" },
          { name: "data", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } }
        ]
      },
      "Container": {
        sequence: [
          {
            name: "entries",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint16",
            items: { type: "Entry" }
          },
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Two entries of different sizes",
      value: {
        entries: [{ tag: 1, data: [0xAA] }, { tag: 2, data: [] }],
        marker: 0xEE
      },
      bytes: [0x00, 0x05, 0x01, 0x01, 0xAA, 0x02, 0x00, 0xEE]
    },
    {
      description: "Entry data runs past the frame into the marker",
      value: { entries: [], marker: 0 },
      bytes: [0x00, 0x03, 0x01, 0x02, 0xAA, 0xBB, 0xEE],
      should_error: true,
      error_code: "INVALID_VALUE"
    },
    {
      description: "Frame ends after an entry's tag",
      value: { entries: [], marker: 0 },
      bytes: [0x00, 0x04, 0x01, 0x01, 0xAA, 0x02, 0x00, 0xEE],
      should_error: true,
      error_code: "INVALID_VALUE"
    }
  ]
};

export const byteLengthPrefixedNestedFramesTestSuite: TestSuite = {
  name: "byte_length_prefixed_nested_frames",
  description: "A frame inside a frame may not reach past the outer one",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Group": {
        sequence: [
          {
            name: "values",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint8",
            items: { type: "uint8" }
          }
        ]
      },
      "Container": {
        sequence: [
          {
            name: "groups",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "varlength",
            length_encoding: "der",
            items: { type: "Group" }
          },
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Two groups, the first of them empty",
      value: { groups: [{ values: [] }, { values: [7, 8] }], marker: 0xEE },
      bytes: [0x04, 0x00, 0x02, 0x07, 0x08, 0xEE]
    },
    {
      description: "Inner frame reaches past the outer frame",
      value: { groups: [], marker: 0 },
      bytes: [0x02, 0x02, 0x07, 0x08, 0xEE],
      should_error: true,
      error_code: "INVALID_VALUE"
    }
  ]
};

export const byteLengthPrefixedZeroWidthTestSuite: TestSuite = {
  name: "byte_length_prefixed_zero_width",
  description: "Items that take no bytes can never fill a frame, so decoding fails instead of looping",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Entry": {
        sequence: [
          { name: "body", type: "array", kind: "fixed", length: 0, items: { type: "uint8" } }
        ]
      },
      "Container": {
        sequence: [
          {
            name: "items",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint8",
            items: { type: "Entry" }
          },
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Empty frame",
      value: { items: [], marker: 0xEE },
      bytes: [0x00, 0xEE]
    },
    {
      description: "Frame of one byte that no item consumes",
      value: { items: [], marker: 0 },
      bytes: [0x01, 0xAA, 0xEE],
      should_error: true,
      error_code: "INVALID_VALUE"
    }
  ]
};

export const byteLengthPrefixedToFrameEndTestSuite: TestSuite = {
  name: "byte_length_prefixed_eof_item",
  description: "An eof_terminated array inside an item ends at the frame, not at the end of the input",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Record": {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "words", type: "array", kind: "eof_terminated", items: { type: "uint16" } }
        ]
      },
      "Container": {
        sequence: [
          {
            name: "records",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint8",
            items: { type: "Record" }
          },
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "One record takes the whole frame",
      value: { records: [{ id: 9, words: [0x0102, 0x0304] }], marker: 0xEE },
      bytes: [0x05, 0x09, 0x01, 0x02, 0x03, 0x04, 0xEE]
    },
    {
      description: "Half a word is left at the end of the frame",
      value: { records: [], marker: 0 },
      bytes: [0x04, 0x09, 0x01, 0x02, 0x03, 0xEE],
      should_error: true,
      error_code: "INVALID_VALUE"
    }
  ]
};

export const byteLengthPrefixedNestedArrayTestSuite: TestSuite = {
  name: "byte_length_prefixed_array_items",
  description: "Items that are themselves count-prefixed arrays",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          {
            name: "rows",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint8",
            items: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } }
          },
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Rows of different lengths",
      value: { rows: [[1, 2], [], [3]], marker: 0xEE },
      bytes: [0x06, 0x02, 0x01, 0x02, 0x00, 0x01, 0x03, 0xEE]
    },
    {
      description: "Last row runs past the frame",
      value: { rows: [], marker: 0 },
      bytes: [0x02, 0x02, 0x01, 0x02, 0xEE],
      should_error: true,
      error_code: "INVALID_VALUE"
    }
  ]
};

export const byteLengthPrefixedInstanceItemTestSuite: TestSuite = {
  name: "byte_length_prefixed_instance_item",
  description: "A position field inside an item addresses the whole input, not just the frame",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Payload": {
        sequence: [
          { name: "value", type: "uint16" }
        ]
      },
      "Pointer": {
        sequence: [
          { name: "offset", type: "uint8" }
        ],
        instances: [
          { name: "payload", type: "Payload", position: "offset" }
        ]
      },
      "Container": {
        sequence: [
          {
            name: "pointers",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint8",
            items: { type: "Pointer" }
          },
          { name: "first", type: "uint16" },
          { name: "second", type: "uint16" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Both pointers lead past the frame",
      value: {
        pointers: [
          { offset: 5, payload: { value: 0x0304 } },
          { offset: 3, payload: { value: 0x0102 } }
        ],
        first: 0x0102,
        second: 0x0304
      },
      bytes: [0x02, 0x05, 0x03, 0x01, 0x02, 0x03, 0x04]
    }
  ]
};

export const byteLengthPrefixedStringItemsTestSuite: TestSuite = {
  name: "byte_length_prefixed_string_items",
  description: "Inline length-prefixed string items",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          {
            name: "names",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint16",
            items: { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" }
          },
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Two names, one of them with a two-byte character",
      value: { names: ["h2", "\u00e9"], marker: 0xEE },
      bytes: [0x00, 0x06, 0x02, 0x68, 0x32, 0x02, 0xC3, 0xA9, 0xEE]
    },
    {
      description: "Name runs past the frame",
      value: { names: [], marker: 0 },
      bytes: [0x00, 0x02, 0x02, 0x68, 0x32, 0xEE],
      should_error: true,
      error_code: "INVALID_VALUE"
    }
  ]
};

export const byteLengthPrefixedDeltaVarlengthTestSuite: TestSuite = {
  name: "byte_length_prefixed_delta_varlength",
  description: "The byte length counts the encoded deltas, not the absolute values",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Container": {
        sequence: [
          {
            name: "ids",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint8",
            transform: "delta",
            items: { type: "varlength", encoding: "leb128" }
          },
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Second id needs two bytes as an absolute, one as a delta",
      value: { ids: [100, 200], marker: 0xEE },
      bytes: [0x02, 0x64, 0x64, 0xEE]
    }
  ]
};

export const byteLengthPrefixedBitItemsTestSuite: TestSuite = {
  name: "byte_length_prefixed_bit_items",
  description: "Items smaller than a byte advance the bit cursor, which counts as progress",
  schema: {
    config: { endianness: "big_endian", bit_order: "msb_first" },
    types: {
      "Container": {
        sequence: [
          {
            name: "nibbles",
            type: "array",
            kind: "byte_length_prefixed",
            length_type: "uint8",
            items: { type: "bit", size: 4 }
          },
          { name: "marker", type: "uint8" }
        ]
      }
    }
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Four nibbles fill two bytes",
      value: { nibbles: [1, 2, 3, 4], marker: 0xEE },
      bytes: [0x02, 0x12, 0x34, 0xEE]
    },
    {
      description: "Three nibbles are not a whole number of bytes",
      value: { nibbles: [1, 2, 3], marker: 0xEE },
      bytes: [],
      should_error_on_encode: true,
      error_code: "ALIGNMENT_REQUIRED"
    }
  ]
};
