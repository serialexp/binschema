// ABOUTME: Compressed regions with contents that make deflate use its different kinds of blocks
// ABOUTME: `just test-interop` has every language decode what each of the encoders made of them

import { defineTestSuite } from "../../schema/test-schema.js";

/** Bytes without a pattern that deflate could use. */
function noise(length: number): number[] {
  let state = 1;
  return Array.from({ length }, () => (state = (state * 48271) % 0x7fffffff) & 0xff);
}

const contents: [description: string, data: number[]][] = [
  ["Nothing", []],
  ["One byte", [0x42]],
  ["One byte over and over, further than a back reference reaches", Array(40_000).fill(0x61)],
  ["A pattern", Array.from({ length: 5_000 }, (_, i) => i % 251)],
  ["Bytes that do not compress", noise(3_000)],
  ["Bytes that do not compress and then repeat", [...noise(1_000), ...noise(1_000)]],
];

const regionOf = (codec: "deflate" | "gzip") => defineTestSuite({
  name: `compressed_${codec}_contents`,
  description: `Contents of a ${codec} region, from nothing to more than one window`,
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Data": { sequence: [{ name: "data", type: "array", kind: "length_prefixed", length_type: "uint32", items: { type: "uint8" } }] },
      "Wrapper": { sequence: [
        { name: "payload", type: "compressed", codec, value_type: "Data" },
        { name: "after", type: "uint8" },
      ] },
    },
  },
  test_type: "Wrapper",
  test_cases: contents.map(([description, data]) => ({
    description,
    value: { payload: { data }, after: 0x7e },
    round_trip_only: true,
  })),
});

export const compressedDeflateContentsTestSuite = regionOf("deflate");
export const compressedGzipContentsTestSuite = regionOf("gzip");
