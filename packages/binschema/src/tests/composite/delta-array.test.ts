import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Delta-coded arrays via the general `transform: "delta"` slot.
 *
 * Delta is a PURE WIRE TRANSFORM on array elements: the logical values are
 * absolutes on BOTH sides. Encode receives [absolute...] and writes
 * value[i] - value[i-1] (accumulator starts at 0); decode reads the deltas and
 * reconstructs running += delta. So `value === decoded_value` — the deltas only
 * ever exist on the wire.
 *
 * Delta is orthogonal to the item's wire type: each delta is written/read using
 * the item's own declared encoding. A `varlength` item with `encoding: "zigzag"`
 * therefore yields zigzag-varint deltas — the right default, since deltas go
 * negative when the data dips.
 *
 * The arithmetic wraps around at the item's width (64 bits for a varlength), so
 * data that dips round-trips for unsigned items too. For an unsigned varlength
 * that costs ten bytes per dip.
 */

// --- Suite 1: signed deltas via zigzag varlength ---------------------------
// values   [100, 103, 101, 200]
// deltas   [100,   3,  -2,  99]   (100-0, 103-100, 101-103, 200-101)
// zigzag   [200,   6,   3, 198]   zz(n) = (n<<1) ^ (n>>63); zz(-2)=3
// LEB128: zz=200 > 127 ⇒ 0xC8 0x01; 6 ⇒ 0x06; 3 ⇒ 0x03; zz=198 > 127 ⇒ 0xC6 0x01
// count=4 as uint16 big-endian = 0x00 0x04
export const deltaArrayZigzagTestSuite = defineTestSuite({
  name: "delta_array_zigzag",
  description: "transform=delta over zigzag-varlength items (handles negative deltas)",

  schema: {
    config: { endianness: "big_endian" },
    types: {
      "DeltaZigzag": {
        sequence: [{
          name: "values",
          type: "array",
          kind: "length_prefixed",
          length_type: "uint16",
          transform: "delta",
          items: { type: "varlength", encoding: "zigzag" },
        }],
      },
    },
  },

  test_type: "DeltaZigzag",

  test_cases: [
    {
      description: "Four values, one negative delta: zigzag deltas 200,6,3,198",
      value: { values: [100, 103, 101, 200] },
      bytes: [0x00, 0x04, 0xC8, 0x01, 0x06, 0x03, 0xC6, 0x01],
    },
    {
      description: "Empty array: only the uint16 count prefix",
      value: { values: [] },
      bytes: [0x00, 0x00],
    },
    {
      description: "Single element: delta is the value itself (zigzag(42)=84=0x54)",
      value: { values: [42] },
      bytes: [0x00, 0x01, 0x54],
    },
  ],
});

// --- Suite 2: monotonic deltas via leb128 varlength ------------------------
// values [1700000000, 1700000001, 1700000003]
// deltas [1700000000,          1,          2]
// LEB128(1700000000) = 0x80 0xE2 0xCF 0xAA 0x06 (5 bytes), then 0x01, 0x02
// count=3 as uint16 big-endian = 0x00 0x03
export const deltaArrayLeb128TestSuite = defineTestSuite({
  name: "delta_array_leb128",
  description: "transform=delta over leb128-varlength items (monotonic, multi-byte first delta)",

  schema: {
    config: { endianness: "big_endian" },
    types: {
      "DeltaLeb": {
        sequence: [{
          name: "values",
          type: "array",
          kind: "length_prefixed",
          length_type: "uint16",
          transform: "delta",
          items: { type: "varlength", encoding: "leb128" },
        }],
      },
    },
  },

  test_type: "DeltaLeb",

  test_cases: [
    {
      description: "Monotonic timestamps: first delta is multi-byte LEB128, rest tiny",
      value: { values: [1700000000, 1700000001, 1700000003] },
      bytes: [0x00, 0x03, 0x80, 0xE2, 0xCF, 0xAA, 0x06, 0x01, 0x02],
    },
  ],
});

// --- Suite 3: fixed-count unsigned, monotonic ------------------------------
// kind: fixed, length 4, items uint8.
// values [5, 7, 10, 12] → deltas [5, 2, 3, 2] → bytes 5,2,3,2 (no count prefix)
export const deltaArrayFixedUint8TestSuite = defineTestSuite({
  name: "delta_array_fixed_uint8",
  description: "transform=delta over fixed-count uint8 items (monotonic)",

  schema: {
    config: { endianness: "big_endian" },
    types: {
      "DeltaFixed": {
        sequence: [{
          name: "values",
          type: "array",
          kind: "fixed",
          length: 4,
          transform: "delta",
          items: { type: "uint8" },
        }],
      },
    },
  },

  test_type: "DeltaFixed",

  test_cases: [
    {
      description: "Monotonic uint8: deltas 5,2,3,2",
      value: { values: [5, 7, 10, 12] },
      bytes: [5, 2, 3, 2],
    },
  ],
});

// --- Suite 4: deltas that wrap around at the item's width -------------------
const wrapping = (type: "uint8" | "int8" | "uint16" | "uint32" | "int32" | "uint64" | "int64") => ({
  name: type,
  type: "array" as const,
  kind: "length_prefixed" as const,
  length_type: "uint8" as const,
  transform: "delta" as const,
  items: { type },
});

export const deltaArrayWrappingTestSuite = defineTestSuite({
  name: "delta_array_wrapping",
  description: "transform=delta wraps around at the width of the item",

  schema: {
    config: { endianness: "big_endian" },
    types: {
      "DeltaWrapping": {
        sequence: [
          wrapping("uint8"), wrapping("int8"), wrapping("uint16"), wrapping("uint32"),
          wrapping("int32"), wrapping("uint64"), wrapping("int64"),
        ],
      },
    },
  },

  test_type: "DeltaWrapping",

  test_cases: [
    {
      description: "Largest steps up and down",
      value: {
        uint8: [200, 100],                   // 200, -100 = 156
        int8: [-128, 127],                   // -128, 255 = -1
        uint16: [1, 0],                      // 1, -1 = 0xffff
        uint32: [0xffffffff, 0],             // 0xffffffff, -0xffffffff = 1
        int32: [2147483647, -2147483648],    // 0x7fffffff, -0xffffffff = 1
        uint64: [18446744073709551615n, 0n], // 2^64 - 1, 1
        int64: [-9223372036854775808n, 9223372036854775807n], // -2^63, 2^64 - 1 = -1
      },
      bytes: [
        2, 0xc8, 0x9c,
        2, 0x80, 0xff,
        2, 0x00, 0x01, 0xff, 0xff,
        2, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01,
        2, 0x7f, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01,
        2, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
        2, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      ],
    },
  ],
});

// --- Suite 5: 64-bit varlength items ----------------------------------------
// leb128 [5, 3]: -2 mod 2^64 = 0xfffffffffffffffe: 7 bits 0x7e, eight times 0x7f, 1
// leb128 [2^53, 2^53 + 1]: 2^53 is bit 4 of the eighth group (49 + 4): 7 x 0x80, 0x10
// zigzag [2^63 - 1, -2^63]: zz = 2^64 - 2 (0xfe, 8 x 0xff, 0x01), then 1 - 2^64 + ... = 1, zz 2
export const deltaArrayVarlength64TestSuite = defineTestSuite({
  name: "delta_array_varlength_64bit",
  description: "transform=delta over varlength items across the 64-bit range",

  schema: {
    config: { endianness: "big_endian" },
    types: {
      "DeltaVar64": {
        sequence: [
          { name: "up", type: "array", kind: "length_prefixed", length_type: "uint8", transform: "delta", items: { type: "varlength", encoding: "leb128" } },
          { name: "signed", type: "array", kind: "byte_length_prefixed", length_type: "uint8", transform: "delta", items: { type: "varlength", encoding: "zigzag" } },
        ],
      },
    },
  },

  test_type: "DeltaVar64",

  test_cases: [
    {
      description: "Values beyond 2^53, and the whole signed range in one step",
      value: { up: [9007199254740992n, 9007199254740993n], signed: [9223372036854775807n, -9223372036854775808n] },
      bytes: [
        2, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10, 0x01,
        11, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0x02,
      ],
    },
    {
      description: "A dip in unsigned items wraps around at 64 bits",
      value: { up: [5, 3], signed: [-1, -3] }, // zz(-1) = 1, zz(-2) = 3
      bytes: [
        2, 0x05, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
        2, 0x01, 0x03,
      ],
    },
  ],
});

// --- Suites 6 and on: every way to end an array -----------------------------
// uint16 items: 258, 770, 515 are written as 0x0102, 0x0200 and -255 = 0xff01

const VALUES = [258, 770, 515];
const DIFFERENCES = [0x01, 0x02, 0x02, 0x00, 0xff, 0x01];

/** A delta array of this kind, between the fields that say where it ends. */
function deltaSuite(
  name: string,
  array: Record<string, unknown>,
  [before, after]: [before: any[], after: any[]],
  value: Record<string, unknown>,
  bytes: number[],
) {
  return defineTestSuite({
    name: `delta_array_${name}`,
    description: `transform=delta in a ${array.kind} array of ${(array.items as any)?.type ?? "uint16"}`,
    schema: {
      config: { endianness: "big_endian" },
      types: {
        "Deltas": {
          sequence: [...before, { name: "values", type: "array", transform: "delta", items: { type: "uint16" }, ...array } as any, ...after],
        },
      },
    },
    test_type: "Deltas",
    test_cases: [{ description: "Up and down", value: { values: VALUES, ...value }, bytes }],
  });
}

const COUNT = { name: "count", type: "uint8" };

export const deltaArrayPackedCountTestSuite = deltaSuite("packed_count",
  { kind: "packed_count", element_type_tag: 5 }, [[], []], {}, [0x35, ...DIFFERENCES]);

export const deltaArrayEofTestSuite = deltaSuite("eof_terminated",
  { kind: "eof_terminated" }, [[], []], {}, DIFFERENCES);

export const deltaArrayNullTerminatedTestSuite = deltaSuite("null_terminated",
  { kind: "null_terminated" }, [[], []], {}, [...DIFFERENCES, 0]);

// 5, 7, 4 are written as 5, 2 and -3 = 0xfd
export const deltaArrayNullTerminatedBytesTestSuite = deltaSuite("null_terminated_uint8",
  { kind: "null_terminated", items: { type: "uint8" } }, [[], []], { values: [5, 7, 4] }, [5, 2, 0xfd, 0]);

export const deltaArraySignatureTerminatedTestSuite = deltaSuite("signature_terminated",
  { kind: "signature_terminated", terminator_type: "uint16", terminator_value: 0xeeee, terminator_endianness: "big_endian" },
  [[], [{ name: "end", type: "uint16" }]], { end: 0xeeee }, [...DIFFERENCES, 0xee, 0xee]);

export const deltaArrayFieldReferencedTestSuite = deltaSuite("field_referenced",
  { kind: "field_referenced", length_field: "count" }, [[COUNT], []], { count: 3 }, [3, ...DIFFERENCES]);

export const deltaArrayComputedCountTestSuite = deltaSuite("computed_count",
  { kind: "computed_count", count_expr: "count + 1" }, [[COUNT], []], { count: 2 }, [2, ...DIFFERENCES]);
