import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Test suite for length_prefixed_items arrays
 *
 * Wire format: [Array Length] [Item0 Length][Item0 Data] [Item1 Length][Item1 Data] ...
 *
 * This array kind includes a byte-length prefix before each item, enabling
 * efficient network streaming - you can read the item length, then wait for
 * exactly that many bytes before decoding.
 */

/**
 * Basic test: Array of uint32 with per-item lengths
 */
export const lengthPrefixedItemsBasicTestSuite = defineTestSuite({
  name: "length_prefixed_items_basic",
  description: "Array with per-item length prefixes (uint32 items)",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "NumberArray": {
        sequence: [
          {
            name: "values",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint16",        // Array length prefix
            item_length_type: "uint32",   // Per-item length prefix
            items: { type: "uint32" },
          }
        ]
      }
    }
  },

  test_type: "NumberArray",

  test_cases: [
    {
      description: "Empty array",
      value: { values: [] },
      decoded_value: { values: [] },
      bytes: [
        0x00, 0x00, // Array length = 0
      ],
    },
    {
      description: "Single uint32 item",
      value: { values: [0x12345678] },
      decoded_value: { values: [0x12345678] },
      bytes: [
        0x00, 0x01,             // Array length = 1
        0x00, 0x00, 0x00, 0x04, // Item 0 length = 4 bytes
        0x12, 0x34, 0x56, 0x78, // Item 0 data
      ],
    },
    {
      description: "Three uint32 items",
      value: { values: [0x11111111, 0x22222222, 0x33333333] },
      decoded_value: { values: [0x11111111, 0x22222222, 0x33333333] },
      bytes: [
        0x00, 0x03,             // Array length = 3
        0x00, 0x00, 0x00, 0x04, // Item 0 length = 4 bytes
        0x11, 0x11, 0x11, 0x11, // Item 0 data
        0x00, 0x00, 0x00, 0x04, // Item 1 length = 4 bytes
        0x22, 0x22, 0x22, 0x22, // Item 1 data
        0x00, 0x00, 0x00, 0x04, // Item 2 length = 4 bytes
        0x33, 0x33, 0x33, 0x33, // Item 2 data
      ],
    },
  ]
});

/**
 * Variable-length items: Strings (each string has different byte length)
 */
export const lengthPrefixedItemsStringsTestSuite = defineTestSuite({
  name: "length_prefixed_items_strings",
  description: "Array of strings with per-item length prefixes",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "StringType": {
        sequence: [
          {
            name: "value",
            type: "string",
            kind: "length_prefixed",
            length_type: "uint8",
            encoding: "utf8",
          }
        ]
      },
      "StringArray": {
        sequence: [
          {
            name: "strings",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint16",
            items: { type: "StringType" },
          }
        ]
      }
    }
  },

  test_type: "StringArray",

  test_cases: [
    {
      description: "Empty array",
      value: { strings: [] },
      bytes: [0x00], // Array length = 0
    },
    {
      description: "Single string 'hi'",
      value: { strings: [{ value: "hi" }] },
      bytes: [
        0x01,       // Array length = 1
        0x00, 0x03, // Item 0 length = 3 bytes (1 byte length prefix + 2 byte string)
        0x02,       // String length = 2
        0x68, 0x69, // "hi"
      ],
    },
    {
      description: "Two strings of different lengths",
      value: { strings: [{ value: "a" }, { value: "hello" }] },
      bytes: [
        0x02,       // Array length = 2
        0x00, 0x02, // Item 0 length = 2 bytes
        0x01,       // String length = 1
        0x61,       // "a"
        0x00, 0x06, // Item 1 length = 6 bytes
        0x05,       // String length = 5
        0x68, 0x65, 0x6c, 0x6c, 0x6f, // "hello"
      ],
    },
  ]
});

/**
 * Complex nested structures with variable sizes
 */
export const lengthPrefixedItemsStructsTestSuite = defineTestSuite({
  name: "length_prefixed_items_structs",
  description: "Array of complex structs with per-item length prefixes",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "Person": {
        sequence: [
          {
            name: "age",
            type: "uint8",
          },
          {
            name: "name",
            type: "string",
            kind: "length_prefixed",
            length_type: "uint8",
            encoding: "utf8",
          }
        ]
      },
      "PersonArray": {
        sequence: [
          {
            name: "people",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint16",
            item_length_type: "uint32",
            items: { type: "Person" },
          }
        ]
      }
    }
  },

  test_type: "PersonArray",

  test_cases: [
    {
      description: "Single person",
      value: { people: [{ age: 30, name: "Alice" }] },
      bytes: [
        0x00, 0x01,             // Array length = 1
        0x00, 0x00, 0x00, 0x07, // Item 0 length = 7 bytes
        0x1e,                   // age = 30
        0x05,                   // name length = 5
        0x41, 0x6c, 0x69, 0x63, 0x65, // "Alice"
      ],
    },
    {
      description: "Two people with different name lengths",
      value: {
        people: [
          { age: 25, name: "Bob" },
          { age: 40, name: "Charlotte" }
        ]
      },
      bytes: [
        0x00, 0x02,             // Array length = 2
        0x00, 0x00, 0x00, 0x05, // Item 0 length = 5 bytes
        0x19,                   // age = 25
        0x03,                   // name length = 3
        0x42, 0x6f, 0x62,       // "Bob"
        0x00, 0x00, 0x00, 0x0b, // Item 1 length = 11 bytes
        0x28,                   // age = 40
        0x09,                   // name length = 9
        0x43, 0x68, 0x61, 0x72, 0x6c, 0x6f, 0x74, 0x74, 0x65, // "Charlotte"
      ],
    },
  ]
});

/**
 * Edge case: Large array with many items (verify no overflow)
 */
export const lengthPrefixedItemsLargeArrayTestSuite = defineTestSuite({
  name: "length_prefixed_items_large",
  description: "Large array to test length prefix handling",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "ByteArray": {
        sequence: [
          {
            name: "bytes",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint16",
            item_length_type: "uint8",  // Small per-item length (uint8 only)
            items: { type: "uint8" },
          }
        ]
      }
    }
  },

  test_type: "ByteArray",

  test_cases: [
    {
      description: "100 uint8 items",
      value: {
        bytes: Array.from({ length: 100 }, (_, i) => i % 256)
      },
      bytes: [
        0x00, 0x64, // Array length = 100
        // Each item: [length=1][data]
        ...Array.from({ length: 100 }, (_, i) => [0x01, i % 256]).flat()
      ],
    },
  ]
});

/**
 * Different item_length_type sizes (uint8, uint16, uint32)
 */
export const lengthPrefixedItemsLengthTypesTestSuite = defineTestSuite({
  name: "length_prefixed_items_length_types",
  description: "Test different item_length_type configurations",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "Uint8ItemLength": {
        sequence: [
          {
            name: "values",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint8",
            items: { type: "uint16" },
          }
        ]
      },
      "Uint16ItemLength": {
        sequence: [
          {
            name: "values",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint16",
            items: { type: "uint32" },
          }
        ]
      },
      "Uint32ItemLength": {
        sequence: [
          {
            name: "values",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint32",
            items: { type: "uint64" },
          }
        ]
      }
    }
  },

  test_type: "Uint8ItemLength",

  test_cases: [
    {
      description: "uint8 item length prefix",
      value: { values: [0x1234] },
      bytes: [
        0x01,       // Array length = 1
        0x02,       // Item 0 length = 2 bytes (uint8)
        0x12, 0x34, // Item 0 data
      ],
    },
  ]
});

/**
 * Test with uint16 item length prefix
 */
export const lengthPrefixedItemsUint16LengthTestSuite = defineTestSuite({
  name: "length_prefixed_items_uint16_length",
  description: "Array with uint16 item length prefixes",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "Uint16ItemLength": {
        sequence: [
          {
            name: "values",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint16",
            items: { type: "uint32" },
          }
        ]
      }
    }
  },

  test_type: "Uint16ItemLength",

  test_cases: [
    {
      description: "uint16 item length prefix",
      value: { values: [0xAABBCCDD] },
      bytes: [
        0x01,             // Array length = 1
        0x00, 0x04,       // Item 0 length = 4 bytes (uint16)
        0xAA, 0xBB, 0xCC, 0xDD, // Item 0 data
      ],
    },
  ]
});

/**
 * Test with uint64 item length prefix
 */
export const lengthPrefixedItemsUint64LengthTestSuite = defineTestSuite({
  name: "length_prefixed_items_uint64_length",
  description: "Array with uint64 item length prefixes (for very large items)",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "Uint64ItemLength": {
        sequence: [
          {
            name: "values",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint64",
            items: { type: "uint32" },
          }
        ]
      }
    }
  },

  test_type: "Uint64ItemLength",

  test_cases: [
    {
      description: "uint64 item length prefix",
      value: { values: [0xFEEDFACE] },
      bytes: [
        0x01,             // Array length = 1
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, // Item 0 length = 4 bytes (uint64)
        0xFE, 0xED, 0xFA, 0xCE, // Item 0 data
      ],
    },
  ]
});

/**
 * Test item_length_type constraints
 *
 * This test validates that the encoder checks item size against item_length_type max:
 * - uint8: max 255 bytes per item
 * - uint16: max 65,535 bytes per item
 * - uint32: max 4,294,967,295 bytes per item
 * - uint64: max 2^64-1 bytes per item
 */
export const lengthPrefixedItemsSizeConstraintsTestSuite = defineTestSuite({
  name: "length_prefixed_items_size_constraints",
  description: "Validate item size fits within item_length_type",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "LargeString": {
        sequence: [
          {
            name: "data",
            type: "string",
            kind: "length_prefixed",
            length_type: "uint16",
            encoding: "utf8",
          }
        ]
      },
      "TinyItemLengthArray": {
        sequence: [
          {
            name: "items",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint8",  // Max 255 bytes per item
            items: { type: "LargeString" },
          }
        ]
      }
    }
  },

  test_type: "TinyItemLengthArray",

  test_cases: [
    {
      description: "Item at max size for uint8 (253 bytes data + 2 bytes length prefix = 255 total)",
      value: { items: [{ data: "a".repeat(253) }] },
      bytes: [
        0x01,       // Array length = 1
        0xFF,       // Item 0 length = 255 bytes (max for uint8)
        0x00, 0xFD, // String length = 253
        ...Array(253).fill(0x61), // "aaa...aaa" (253 times)
      ],
    },
  ]
});

/**
 * Nested arrays (array of arrays)
 */
export const lengthPrefixedItemsNestedTestSuite = defineTestSuite({
  name: "length_prefixed_items_nested",
  description: "Nested arrays with per-item length prefixes",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "InnerArray": {
        sequence: [
          {
            name: "values",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "uint8" },
          }
        ]
      },
      "OuterArray": {
        sequence: [
          {
            name: "arrays",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint16",
            items: { type: "InnerArray" },
          }
        ]
      }
    }
  },

  test_type: "OuterArray",

  test_cases: [
    {
      description: "Array of two inner arrays",
      value: {
        arrays: [
          { values: [1, 2, 3] },
          { values: [4, 5] }
        ]
      },
      bytes: [
        0x02,       // Outer array length = 2
        0x00, 0x04, // Item 0 length = 4 bytes
        0x03,       // Inner array length = 3
        0x01, 0x02, 0x03, // Inner array data
        0x00, 0x03, // Item 1 length = 3 bytes
        0x02,       // Inner array length = 2
        0x04, 0x05, // Inner array data
      ],
    },
  ]
});

/**
 * Optional fields inside array items
 */
export const lengthPrefixedItemsOptionalTestSuite = defineTestSuite({
  name: "length_prefixed_items_optional",
  description: "Array items with optional fields",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "OptionalItem": {
        sequence: [
          {
            name: "id",
            type: "uint16",
          },
          {
            name: "data",
            type: "optional",
            value_type: "uint32",
          }
        ]
      },
      "OptionalArray": {
        sequence: [
          {
            name: "items",
            type: "array",
            kind: "length_prefixed_items",
            length_type: "uint8",
            item_length_type: "uint8",
            items: { type: "OptionalItem" },
          }
        ]
      }
    }
  },

  test_type: "OptionalArray",

  test_cases: [
    {
      description: "Item without optional field",
      value: { items: [{ id: 100, data: undefined }] },
      bytes: [
        0x01,       // Array length = 1
        0x03,       // Item 0 length = 3 bytes
        0x00, 0x64, // id = 100
        0x00,       // data not present
      ],
    },
    {
      description: "Item with optional field",
      value: { items: [{ id: 200, data: 0xDEADBEEF }] },
      bytes: [
        0x01,       // Array length = 1
        0x07,       // Item 0 length = 7 bytes
        0x00, 0xC8, // id = 200
        0x01,       // data present
        0xDE, 0xAD, 0xBE, 0xEF, // data = 0xDEADBEEF
      ],
    },
    {
      description: "Mix of items with and without optional",
      value: {
        items: [
          { id: 1, data: undefined },
          { id: 2, data: 0x12345678 }
        ]
      },
      bytes: [
        0x02,       // Array length = 2
        0x03,       // Item 0 length = 3 bytes
        0x00, 0x01, // id = 1
        0x00,       // data not present
        0x07,       // Item 1 length = 7 bytes
        0x00, 0x02, // id = 2
        0x01,       // data present
        0x12, 0x34, 0x56, 0x78, // data
      ],
    },
  ]
});

/** An array of `items`, each with its size in a uint8 in front; `options` go on the array. */
function sizedItems(items: any, types: any = {}, options: any = {}): any {
  return {
    config: { endianness: "big_endian" },
    types: {
      ...types,
      "Message": {
        sequence: [
          { name: "values", type: "array", kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint8", items, ...options },
          { name: "after", type: "uint8" },
        ],
      },
    },
  };
}

export const lengthPrefixedItemsWrongNumberSizeTestSuite = defineTestSuite({
  name: "length_prefixed_items_wrong_number_size",
  description: "The size in front of a number has to be the size of that number",
  schema: sizedItems({ type: "uint16" }),
  test_type: "Message",
  test_cases: [
    { description: "Right sizes", value: { values: [0x0102, 0x0304], after: 9 }, bytes: [2, 2, 1, 2, 2, 3, 4, 9] },
    { description: "One byte short", value: undefined, bytes: [1, 1, 1, 2, 9], should_error: true, error_code: "INVALID_VALUE" },
    { description: "One byte over", value: undefined, bytes: [1, 3, 1, 2, 3, 9], should_error: true, error_code: "INVALID_VALUE" },
    { description: "Zero", value: undefined, bytes: [1, 0, 1, 2, 9], should_error: true, error_code: "INVALID_VALUE" },
    { description: "More than there is", value: undefined, bytes: [1, 200, 1, 2, 9], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const lengthPrefixedItemsWrongStructSizeTestSuite = defineTestSuite({
  name: "length_prefixed_items_wrong_struct_size",
  description: "A struct has to take exactly the bytes its size says",
  schema: sizedItems({ type: "Named" }, {
    "Named": {
      sequence: [
        { name: "id", type: "uint8" },
        { name: "name", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
      ],
    },
  }),
  test_type: "Message",
  test_cases: [
    { description: "Right size", value: { values: [{ id: 1, name: "ab" }], after: 9 }, bytes: [1, 4, 1, 2, 0x61, 0x62, 9] },
    { description: "The name runs past the item", value: undefined, bytes: [1, 3, 1, 2, 0x61, 0x62, 9], should_error: true, error_code: "INVALID_VALUE" },
    { description: "A byte is left over", value: undefined, bytes: [1, 5, 1, 2, 0x61, 0x62, 0x63, 9], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthPrefixedItemsInlineStringsTestSuite = defineTestSuite({
  name: "length_prefixed_items_inline_strings",
  description: "Items that are strings without a type of their own",
  schema: sizedItems({ type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" }),
  test_type: "Message",
  test_cases: [
    { description: "Two strings", value: { values: ["ab", ""], after: 9 }, bytes: [2, 3, 2, 0x61, 0x62, 1, 0, 9] },
    { description: "A string that runs past its item", value: undefined, bytes: [1, 2, 2, 0x61, 0x62, 9], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthPrefixedItemsInstanceTestSuite = defineTestSuite({
  name: "length_prefixed_items_instance",
  description: "A position in an item counts from the start of the message, and may lead outside the item",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Payload": { sequence: [{ name: "value", type: "uint16" }] },
      "Pointer": {
        sequence: [{ name: "offset", type: "uint8" }],
        instances: [{ name: "payload", type: "Payload", position: "offset" }],
      },
      "Message": {
        sequence: [
          { name: "pointers", type: "array", kind: "length_prefixed_items", length_type: "uint8", item_length_type: "uint8", items: { type: "Pointer" } },
          { name: "first", type: "uint16" },
          { name: "second", type: "uint16" },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Both lead past the array",
      value: {
        pointers: [{ offset: 7, payload: { value: 0x0304 } }, { offset: 5, payload: { value: 0x0102 } }],
        first: 0x0102,
        second: 0x0304,
      },
      bytes: [2, 1, 7, 1, 5, 1, 2, 3, 4],
    },
  ],
});

export const lengthPrefixedItemsNamedStringsTestSuite = defineTestSuite({
  name: "length_prefixed_items_named_strings",
  description: "Items of a named string type have their size in front too",
  schema: sizedItems({ type: "Name" }, {
    "Name": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
  }),
  test_type: "Message",
  test_cases: [
    { description: "Two strings", value: { values: ["ab", ""], after: 9 }, bytes: [2, 3, 2, 0x61, 0x62, 1, 0, 9] },
    { description: "A string that runs past its item", value: undefined, bytes: [1, 2, 2, 0x61, 0x62, 9], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthPrefixedItemsVarlengthTestSuite = defineTestSuite({
  name: "length_prefixed_items_varlength",
  description: "Items whose size depends on their value",
  schema: sizedItems({ type: "varlength", encoding: "leb128" }),
  test_type: "Message",
  test_cases: [
    { description: "One and two bytes", value: { values: [1, 300], after: 9 }, bytes: [2, 1, 1, 2, 0xAC, 2, 9] },
    { description: "The number ends before the item", value: undefined, bytes: [1, 2, 1, 1, 9], should_error: true, error_code: "INVALID_VALUE" },
    { description: "The number goes on past the item", value: undefined, bytes: [1, 1, 0xAC, 2, 9], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const lengthPrefixedItemsDeltaTestSuite = defineTestSuite({
  name: "length_prefixed_items_delta",
  description: "Each item is written as what it adds to the one before it",
  schema: sizedItems({ type: "uint16" }, {}, { transform: "delta" }),
  test_type: "Message",
  test_cases: [
    { description: "Up and down", value: { values: [100, 90, 300], after: 9 }, bytes: [3, 2, 0, 100, 2, 0xFF, 0xF6, 2, 0, 210, 9] },
  ],
});

export const lengthPrefixedItemsVarlengthDeltaTestSuite = defineTestSuite({
  name: "length_prefixed_items_varlength_delta",
  description: "The size of an item is that of the difference, not that of the value",
  schema: sizedItems({ type: "varlength", encoding: "leb128" }, {}, { transform: "delta" }),
  test_type: "Message",
  test_cases: [
    { description: "Differences 1, 299 and 1", value: { values: [1, 300, 301], after: 9 }, bytes: [3, 1, 1, 2, 0xAB, 2, 1, 1, 9] },
  ],
});

const FLAGS = { "Flags": { sequence: [{ name: "a", type: "bit", size: 3 }, { name: "b", type: "bit", size: 5 }] } };

export const lengthPrefixedItemsBitOrderTestSuite = defineTestSuite({
  name: "length_prefixed_items_bit_order",
  description: "The bit order of the items does not follow from the endianness",
  schema: { ...sizedItems({ type: "Flags" }, FLAGS), config: { endianness: "little_endian" } },
  test_type: "Message",
  test_cases: [
    { description: "First field in the high bits", value: { values: [{ a: 5, b: 3 }], after: 9 }, bytes: [1, 1, 0xA3, 9] },
  ],
});

export const lengthPrefixedItemsBitsTestSuite = defineTestSuite({
  name: "length_prefixed_items_bits",
  description: "Items that are bits without a type of their own",
  schema: { ...sizedItems({ type: "bit", size: 16 }), config: { endianness: "little_endian" } },
  test_type: "Message",
  test_cases: [
    { description: "High bits first", value: { values: [0x0102, 0x0304], after: 9 }, bytes: [2, 2, 1, 2, 2, 3, 4, 9] },
  ],
});

export const lengthPrefixedItemsLsbFirstTestSuite = defineTestSuite({
  name: "length_prefixed_items_lsb_first",
  description: "The items have the bit order of the schema",
  schema: { ...sizedItems({ type: "Flags" }, FLAGS), config: { endianness: "big_endian", bit_order: "lsb_first" } },
  test_type: "Message",
  test_cases: [
    { description: "First field in the low bits", value: { values: [{ a: 5, b: 3 }], after: 9 }, bytes: [1, 1, 0x1D, 9] },
  ],
});

export const lengthPrefixedItemsPartialByteTestSuite = defineTestSuite({
  name: "length_prefixed_items_partial_byte",
  description: "No size says how long an item is that ends in the middle of a byte",
  schema: sizedItems({ type: "Nibble" }, { "Nibble": { sequence: [{ name: "low", type: "bit", size: 4 }] } }),
  test_type: "Message",
  test_cases: [
    { description: "No items", value: { values: [], after: 9 }, bytes: [0, 9] },
    { description: "An item of four bits", value: { values: [{ low: 5 }], after: 9 }, bytes: [], should_error_on_encode: true, error_code: "ALIGNMENT_REQUIRED" },
    { description: "Four bits of a byte", value: undefined, bytes: [1, 1, 0x50, 9], should_error: true, error_code: "INVALID_VALUE" },
  ],
});
