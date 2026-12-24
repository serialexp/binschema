// ABOUTME: Tests for the `leb128_canonical` varlength encoding: the bytes of
// ABOUTME: minimal LEB128, with decoding that rejects every other form.
//
// Content-addressed formats hash encoded bytes, so a value with two encodings
// gets two identities. `leb128_canonical` encodes exactly like `leb128` and
// refuses on decode an over-long form (a multi-byte encoding ending in 0x00)
// and anything above 64 bits. Plain `leb128` keeps accepting padded forms but
// must not truncate past 64 bits either.

import { defineTestSuite } from "../../schema/test-schema.js";

/** Minimal LEB128 bytes of `n`. */
function leb128(n: bigint): number[] {
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return out;
}

/** `count` bytes 0, 1, 2, ... wrapping at 256. */
function sequence(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i & 0xff);
}

const U64_MAX = 18446744073709551615n;

const canonicalScalarSchema = {
  config: { endianness: "big_endian" as const },
  types: {
    "Canonical": {
      sequence: [
        { name: "value", type: "varlength", encoding: "leb128_canonical" },
        { name: "trailer", type: "uint8" },
      ],
    },
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Scalar field: minimal forms round-trip, across every width boundary
// ─────────────────────────────────────────────────────────────────────────────
export const leb128CanonicalScalarTestSuite = defineTestSuite({
  name: "leb128_canonical_scalar",
  description: "leb128_canonical varlength field encodes as minimal LEB128",
  schema: canonicalScalarSchema,
  test_type: "Canonical",
  test_cases: [0n, 127n, 128n, 16383n, 16384n, 9007199254740991n].map((value) => ({
    description: `Value ${value}`,
    value: { value: Number(value), trailer: 0x7e },
    bytes: [...leb128(value), 0x7e],
  })),
});

export const leb128CanonicalU64MaxTestSuite = defineTestSuite({
  name: "leb128_canonical_u64_max",
  description: "leb128_canonical carries the full 64-bit range in ten bytes",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Canonical": {
        sequence: [{ name: "value", type: "varlength", encoding: "leb128_canonical" }],
      },
    },
  },
  test_type: "Canonical",
  test_cases: [
    {
      description: "u64::MAX",
      value: { value: U64_MAX },
      decoded_value: { value: U64_MAX },
      bytes: leb128(U64_MAX),
    },
  ],
});

// ─────────────────────────────────────────────────────────────────────────────
// Length prefix: a bytes field and an array whose prefix is leb128_canonical
// ─────────────────────────────────────────────────────────────────────────────
export const leb128CanonicalPrefixTestSuite = defineTestSuite({
  name: "leb128_canonical_prefix",
  description: "length_prefixed bytes with a leb128_canonical byte-length prefix",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Blob": {
        sequence: [
          { name: "data", type: "bytes", kind: "length_prefixed", length_type: "varlength", length_encoding: "leb128_canonical" },
        ],
      },
    },
  },
  test_type: "Blob",
  test_cases: [0, 127, 128, 16383, 16384].map((count) => ({
    description: `${count} bytes`,
    value: { data: sequence(count) },
    bytes: [...leb128(BigInt(count)), ...sequence(count)],
  })),
});

export const leb128CanonicalArrayPrefixTestSuite = defineTestSuite({
  name: "leb128_canonical_array_prefix",
  description: "length_prefixed array<uint16> and string with leb128_canonical prefixes",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Record": {
        sequence: [
          { name: "words", type: "array", kind: "length_prefixed", length_type: "varlength", length_encoding: "leb128_canonical", items: { type: "uint16" } },
          { name: "name", type: "string", kind: "length_prefixed", length_type: "varlength", length_encoding: "leb128_canonical", encoding: "utf8" },
        ],
      },
    },
  },
  test_type: "Record",
  test_cases: [
    {
      description: "Empty array and string",
      value: { words: [], name: "" },
      bytes: [0x00, 0x00],
    },
    {
      description: "128 words: two-byte count",
      value: { words: Array.from({ length: 128 }, (_, i) => i), name: "ab" },
      bytes: [
        0x80, 0x01,
        ...Array.from({ length: 128 }, (_, i) => [0x00, i]).flat(),
        0x02, 0x61, 0x62,
      ],
    },
  ],
});

// ─────────────────────────────────────────────────────────────────────────────
// Decoding refuses every non-canonical form
// ─────────────────────────────────────────────────────────────────────────────
export const leb128CanonicalRejectsTestSuite = defineTestSuite({
  name: "leb128_canonical_rejects",
  description: "leb128_canonical decoding rejects over-long and over-64-bit forms",
  schema: canonicalScalarSchema,
  test_type: "Canonical",
  test_cases: [
    { description: "Over-long zero (80 00)", bytes: [0x80, 0x00, 0x7e], should_error: true, error_code: "INVALID_ENCODING", error_message: "not minimal" },
    { description: "Over-long 1 (81 00)", bytes: [0x81, 0x00, 0x7e], should_error: true, error_code: "INVALID_ENCODING", error_message: "not minimal" },
    { description: "Over-long 127 (ff 00)", bytes: [0xff, 0x00, 0x7e], should_error: true, error_code: "INVALID_ENCODING", error_message: "not minimal" },
    {
      description: "Tenth byte above bit 63",
      bytes: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02, 0x7e],
      should_error: true,
      error_code: "INVALID_ENCODING",
      error_message: "too large",
    },
    {
      description: "Eleven bytes",
      bytes: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x81, 0x00, 0x7e],
      should_error: true,
      error_code: "INVALID_ENCODING",
      error_message: "too large",
    },
  ],
});

export const leb128CanonicalPrefixRejectsTestSuite = defineTestSuite({
  name: "leb128_canonical_prefix_rejects",
  description: "a leb128_canonical length prefix rejects an over-long form",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Blob": {
        sequence: [
          { name: "data", type: "bytes", kind: "length_prefixed", length_type: "varlength", length_encoding: "leb128_canonical" },
        ],
      },
    },
  },
  test_type: "Blob",
  test_cases: [
    { description: "Over-long length 1 (81 00)", bytes: [0x81, 0x00, 0x2a], should_error: true, error_code: "INVALID_ENCODING", error_message: "not minimal" },
  ],
});

// ─────────────────────────────────────────────────────────────────────────────
// Plain leb128: bits past 64 are an error (padded forms are covered by the
// runtime unit tests, since a round-trip suite can only pin minimal bytes)
// ─────────────────────────────────────────────────────────────────────────────
const plainSchema = {
  config: { endianness: "big_endian" as const },
  types: {
    "Plain": {
      sequence: [{ name: "value", type: "varlength", encoding: "leb128" }],
    },
  },
};

export const leb128PlainOverflowTestSuite = defineTestSuite({
  name: "leb128_plain_overflow",
  description: "plain leb128 decoding rejects values above 64 bits instead of truncating",
  schema: plainSchema,
  test_type: "Plain",
  test_cases: [
    {
      description: "Tenth byte above bit 63",
      bytes: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02],
      should_error: true,
      error_code: "INVALID_ENCODING",
      error_message: "too large",
    },
    {
      description: "Bits past the tenth byte",
      bytes: [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01],
      should_error: true,
      error_code: "INVALID_ENCODING",
      error_message: "too large",
    },
  ],
});
