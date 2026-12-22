// ABOUTME: Which item a corresponding<T> selector picks, when it is not the first.

import { defineTestSuite } from "../../schema/test-schema.js";

const LOCAL = {
  sequence: [
    { name: "kind", type: "uint8", const: 1 },
    { name: "size", type: "uint8", computed: { type: "length_of", target: "data" } },
    { name: "data", type: "array", kind: "field_referenced", length_field: "size", items: { type: "uint8" } },
  ],
} as any;

export const correspondingSameArrayTestSuite = defineTestSuite({
  name: "corresponding_same_array",
  description: "The second directory entry goes with the second local entry, though both locals come first",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Local": LOCAL,
      "Directory": {
        sequence: [
          { name: "kind", type: "uint8", const: 2 },
          { name: "at", type: "uint8", computed: { type: "position_of", target: "../sections[corresponding<Local>]" } },
          { name: "size", type: "uint8", computed: { type: "length_of", target: "../sections[corresponding<Local>].data" } },
        ],
      },
      "Archive": {
        sequence: [
          {
            name: "sections",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "choice", choices: [{ type: "Local" }, { type: "Directory" }] },
          },
        ],
      },
    },
  },
  test_type: "Archive",
  test_cases: [
    {
      description: "locals first, then the directory",
      value: {
        sections: [
          { type: "Local", data: [9] },
          { type: "Local", data: [8, 7] },
          { type: "Directory" },
          { type: "Directory" },
        ],
      },
      decoded_value: {
        sections: [
          { type: "Local", kind: 1, size: 1, data: [9] },
          { type: "Local", kind: 1, size: 2, data: [8, 7] },
          { type: "Directory", kind: 2, at: 1, size: 1 },
          { type: "Directory", kind: 2, at: 4, size: 2 },
        ],
      },
      bytes: [4, 1, 1, 9, 1, 2, 8, 7, 2, 1, 1, 2, 4, 2],
    },
  ],
});

export const correspondingOtherArrayTestSuite = defineTestSuite({
  name: "corresponding_other_array",
  description: "Record i holds the position of chunk i",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Local": LOCAL,
      "Record": {
        sequence: [{ name: "at", type: "uint8", computed: { type: "position_of", target: "../chunks[corresponding<Local>]" } }],
      },
      "Container": {
        sequence: [
          { name: "chunks", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Local" } },
          { name: "records", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Record" } },
        ],
      },
    },
  },
  test_type: "Container",
  test_cases: [
    {
      description: "two of each",
      value: { chunks: [{ data: [9] }, { data: [8, 7] }], records: [{}, {}] },
      decoded_value: {
        chunks: [{ kind: 1, size: 1, data: [9] }, { kind: 1, size: 2, data: [8, 7] }],
        records: [{ at: 1 }, { at: 4 }],
      },
      bytes: [2, 1, 1, 9, 1, 2, 8, 7, 2, 1, 4],
    },
  ],
});
