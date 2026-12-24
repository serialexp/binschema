// ABOUTME: length_of / crc32_of over an array item that does not exist must fail to encode.
// ABOUTME: Covers first<T>, last<T> and corresponding<T>, by sub-field and by whole item.

import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Unlike a position, which has an "absent" marker, a length or checksum of
 * nothing cannot be told from a real one: any value written for it is a lie the
 * reader has no way to notice.
 */

const metaChunk = {
  sequence: [
    { name: "type_tag", type: "uint8", const: 0x01 },
    { name: "marker", type: "uint8" },
  ],
} as const;

const dataChunk = {
  sequence: [
    { name: "type_tag", type: "uint8", const: 0x02 },
    { name: "payload_len", type: "uint8", computed: { type: "length_of", target: "payload" } },
    { name: "payload", type: "array", kind: "field_referenced", length_field: "payload_len", items: { type: "uint8" } },
  ],
} as const;

/** Container { items: (MetaChunk | DataChunk)[], summary: { result } } */
const schemaFor = (result: any): any => ({
  config: { endianness: "big_endian" },
  types: {
    "MetaChunk": metaChunk,
    "DataChunk": dataChunk,
    "Summary": { sequence: [{ name: "result", ...result }] },
    "Container": {
      sequence: [
        {
          name: "items", type: "array", kind: "length_prefixed", length_type: "uint8",
          items: { type: "choice", choices: [{ type: "MetaChunk" }, { type: "DataChunk" }] },
        },
        { name: "summary", type: "Summary" },
      ],
    },
  },
});

// "123456789", whose CRC-32 is the algorithm's published check value 0xCBF43926.
const CHECK = [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39];

const casesFor = (result: number, resultBytes: number[]) => [
  {
    description: "Matching items present",
    value: {
      items: [
        { type: "MetaChunk", marker: 0x55 },
        { type: "DataChunk", payload: [0xAA, 0xBB, 0xCC] },
        { type: "DataChunk", payload: CHECK },
      ],
      summary: {},
    },
    decoded_value: {
      items: [
        { type: "MetaChunk", type_tag: 1, marker: 0x55 },
        { type: "DataChunk", type_tag: 2, payload_len: 3, payload: [0xAA, 0xBB, 0xCC] },
        { type: "DataChunk", type_tag: 2, payload_len: 9, payload: CHECK },
      ],
      summary: { result },
    },
    bytes: [
      3,
      0x01, 0x55,
      0x02, 3, 0xAA, 0xBB, 0xCC,
      0x02, 9, ...CHECK,
      ...resultBytes,
    ],
  },
  {
    description: "Only items of another type",
    value: { items: [{ type: "MetaChunk", marker: 0x55 }], summary: {} },
    bytes: [],
    should_error_on_encode: true,
    error_code: "INVALID_VALUE" as const,
  },
  {
    description: "Empty array",
    value: { items: [], summary: {} },
    bytes: [],
    should_error_on_encode: true,
    error_code: "INVALID_VALUE" as const,
  },
];

export const selectorNoMatchLengthFirstTestSuite = defineTestSuite({
  name: "selector_no_match_length_first",
  description: "length_of a sub-field of first<T>",
  schema: schemaFor({ type: "uint16", computed: { type: "length_of", target: "../items[first<DataChunk>].payload" } }),
  test_type: "Container",
  test_cases: casesFor(3, [0, 3]),
});

export const selectorNoMatchLengthLastItemTestSuite = defineTestSuite({
  name: "selector_no_match_length_last_item",
  description: "length_of a whole last<T> item",
  schema: schemaFor({ type: "uint16", computed: { type: "length_of", target: "../items[last<DataChunk>]" } }),
  test_type: "Container",
  test_cases: casesFor(11, [0, 11]),
});

export const selectorNoMatchCrcFirstTestSuite = defineTestSuite({
  name: "selector_no_match_crc_first",
  description: "crc32_of a sub-field of first<T>",
  schema: schemaFor({ type: "uint32", computed: { type: "crc32_of", target: "../items[first<DataChunk>].payload" } }),
  test_type: "Container",
  test_cases: casesFor(0xBE4DF84C, [0xBE, 0x4D, 0xF8, 0x4C]),
});

export const selectorNoMatchCrcLastTestSuite = defineTestSuite({
  name: "selector_no_match_crc_last",
  description: "crc32_of a sub-field of last<T>",
  schema: schemaFor({ type: "uint32", computed: { type: "crc32_of", target: "../items[last<DataChunk>].payload" } }),
  test_type: "Container",
  test_cases: casesFor(0xCBF43926, [0xCB, 0xF4, 0x39, 0x26]),
});

// A length wide enough that any placeholder value would fit it.
export const selectorNoMatchLengthWideTestSuite = defineTestSuite({
  name: "selector_no_match_length_wide",
  description: "length_of a sub-field of last<T> in a uint32",
  schema: schemaFor({ type: "uint32", computed: { type: "length_of", target: "../items[last<DataChunk>].payload" } }),
  test_type: "Container",
  test_cases: casesFor(9, [0, 0, 0, 9]),
});

// The summary comes first on the wire, so the items it describes are not encoded yet.
export const selectorNoMatchForwardTestSuite = defineTestSuite({
  name: "selector_no_match_forward",
  description: "length_of and crc32_of selected items of a later array",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "MetaChunk": metaChunk as any,
      "DataChunk": dataChunk as any,
      "Summary": {
        sequence: [
          { name: "size", type: "uint32", computed: { type: "length_of", target: "../items[first<DataChunk>].payload" } },
          { name: "crc", type: "uint32", computed: { type: "crc32_of", target: "../items[last<DataChunk>].payload" } },
        ],
      },
      "Container": {
        sequence: [
          { name: "summary", type: "Summary" },
          {
            name: "items", type: "array", kind: "length_prefixed", length_type: "uint8",
            items: { type: "choice", choices: [{ type: "MetaChunk" }, { type: "DataChunk" }] },
          },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Two matching items",
      value: { summary: {}, items: [{ type: "DataChunk", payload: [0xAA, 0xBB, 0xCC] }, { type: "DataChunk", payload: CHECK }] },
      decoded_value: {
        summary: { size: 3, crc: 0xCBF43926 },
        items: [
          { type: "DataChunk", type_tag: 2, payload_len: 3, payload: [0xAA, 0xBB, 0xCC] },
          { type: "DataChunk", type_tag: 2, payload_len: 9, payload: CHECK },
        ],
      },
      bytes: [0, 0, 0, 3, 0xCB, 0xF4, 0x39, 0x26, 2, 0x02, 3, 0xAA, 0xBB, 0xCC, 0x02, 9, ...CHECK],
    },
    {
      description: "Only items of another type",
      value: { summary: {}, items: [{ type: "MetaChunk", marker: 0x55 }] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

// The computed fields sit in an item of the very array they look through.
export const selectorNoMatchInVariantTestSuite = defineTestSuite({
  name: "selector_no_match_in_variant",
  description: "length_of and crc32_of selected items from a sibling choice variant",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "DataChunk": dataChunk as any,
      "Trailer": {
        sequence: [
          { name: "type_tag", type: "uint8", const: 0x03 },
          { name: "size", type: "uint32", computed: { type: "length_of", target: "../items[first<DataChunk>].payload" } },
          { name: "crc", type: "uint32", computed: { type: "crc32_of", target: "../items[last<DataChunk>].payload" } },
        ],
      },
      "Container": {
        sequence: [
          {
            name: "items", type: "array", kind: "length_prefixed", length_type: "uint8",
            items: { type: "choice", choices: [{ type: "DataChunk" }, { type: "Trailer" }] },
          },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    {
      description: "Two matching items",
      value: {
        items: [{ type: "DataChunk", payload: [0xAA, 0xBB, 0xCC] }, { type: "DataChunk", payload: CHECK }, { type: "Trailer" }],
      },
      decoded_value: {
        items: [
          { type: "DataChunk", type_tag: 2, payload_len: 3, payload: [0xAA, 0xBB, 0xCC] },
          { type: "DataChunk", type_tag: 2, payload_len: 9, payload: CHECK },
          { type: "Trailer", type_tag: 3, size: 3, crc: 0xCBF43926 },
        ],
      },
      bytes: [3, 0x02, 3, 0xAA, 0xBB, 0xCC, 0x02, 9, ...CHECK, 0x03, 0, 0, 0, 3, 0xCB, 0xF4, 0x39, 0x26],
    },
    {
      description: "Only the item that refers to them",
      value: { items: [{ type: "Trailer" }] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

// An array of one item type: first<T> is simply element 0, if there is one.
export const selectorNoMatchHomogeneousTestSuite = defineTestSuite({
  name: "selector_no_match_homogeneous",
  description: "length_of a sub-field of first<T> over an array of only T",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "DataChunk": dataChunk as any,
      "Summary": {
        sequence: [
          { name: "result", type: "uint16", computed: { type: "length_of", target: "../chunks[first<DataChunk>].payload" } },
        ],
      },
      "Container": {
        sequence: [
          { name: "chunks", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "DataChunk" } },
          { name: "summary", type: "Summary" },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    {
      description: "One chunk",
      value: { chunks: [{ payload: [0xAA, 0xBB] }], summary: {} },
      decoded_value: { chunks: [{ type_tag: 2, payload_len: 2, payload: [0xAA, 0xBB] }], summary: { result: 2 } },
      bytes: [1, 0x02, 2, 0xAA, 0xBB, 0, 2],
    },
    {
      description: "Empty array",
      value: { chunks: [], summary: {} },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

// Record i carries the size and checksum of chunk i, so there have to be enough chunks.
export const selectorNoMatchCorrespondingTestSuite = defineTestSuite({
  name: "selector_no_match_corresponding",
  description: "length_of a corresponding<T> item of another array and crc32_of its sub-field",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "DataChunk": dataChunk as any,
      "Record": {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "size", type: "uint8", computed: { type: "length_of", target: "../chunks[corresponding<DataChunk>]" } },
          { name: "crc", type: "uint32", computed: { type: "crc32_of", target: "../chunks[corresponding<DataChunk>].payload" } },
        ],
      },
      "Container": {
        sequence: [
          { name: "chunks", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "DataChunk" } },
          { name: "records", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Record" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    {
      description: "A chunk for every record",
      value: { chunks: [{ payload: [0xAA, 0xBB, 0xCC] }, { payload: CHECK }], records: [{ id: 7 }, { id: 8 }] },
      decoded_value: {
        chunks: [
          { type_tag: 2, payload_len: 3, payload: [0xAA, 0xBB, 0xCC] },
          { type_tag: 2, payload_len: 9, payload: CHECK },
        ],
        records: [{ id: 7, size: 5, crc: 0xBE4DF84C }, { id: 8, size: 11, crc: 0xCBF43926 }],
      },
      bytes: [
        2, 0x02, 3, 0xAA, 0xBB, 0xCC, 0x02, 9, ...CHECK,
        2, 7, 5, 0xBE, 0x4D, 0xF8, 0x4C, 8, 11, 0xCB, 0xF4, 0x39, 0x26,
      ],
    },
    {
      description: "One record too many",
      value: { chunks: [{ payload: [0xAA] }], records: [{ id: 7 }, { id: 8 }] },
      bytes: [],
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});
