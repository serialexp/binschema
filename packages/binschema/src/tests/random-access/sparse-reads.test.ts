// ABOUTME: Tests a file whose sections are found through positions, with gaps in between
// ABOUTME: The footer has a negative position and holds the position of the metadata

import { defineTestSuite } from "../../schema/test-schema.js";

export const largeFileSparseTestSuite = defineTestSuite({
  name: "large_file_sparse_reads",
  description: "Sections far apart are found by position, whatever lies between them",
  schema: {
    config: { endianness: "little_endian" },
    types: {
      "LargeFile": {
        sequence: [
          { name: "magic", type: "uint32" }
        ],
        instances: [
          // Footer at end
          {
            name: "footer",
            type: "Footer",
            position: -8,  // Last 8 bytes of file
            size: 8
          },
          // Metadata somewhere in middle
          {
            name: "metadata",
            type: "Metadata",
            position: "footer.metadata_offset"
          }
        ]
      },
      "Footer": {
        sequence: [
          { name: "signature", type: "uint32" },
          { name: "metadata_offset", type: "uint32" }
        ]
      },
      "Metadata": {
        sequence: [
          { name: "version", type: "uint16" },
          { name: "flags", type: "uint16" }
        ]
      }
    }
  },
  test_type: "LargeFile",
  test_cases: [
    {
      description: "Footer at the end says where the metadata is",
      bytes: [
        // Header (offset 0-3)
        0xDE, 0xAD, 0xBE, 0xEF,  // magic
        // Gap that nothing refers to
        ...new Array(100).fill(0x00),
        // Metadata at offset 104
        0x01, 0x00,              // version = 1
        0x02, 0x00,              // flags = 2
        // Another gap
        ...new Array(100).fill(0x00),
        // Footer at end (last 8 bytes)
        0x46, 0x4F, 0x4F, 0x54,  // signature = "FOOT"
        0x68, 0x00, 0x00, 0x00   // metadata_offset = 104
      ],
      value: {
        magic: 0xEFBEADDE,
        footer: {
          signature: 0x544F4F46,
          metadata_offset: 104
        },
        metadata: {
          version: 1,
          flags: 2
        }
      },
    }
  ]
});
