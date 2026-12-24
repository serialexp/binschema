import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * Stateful field-id deltas (the missing primitive for modelling Thrift compact
 * field headers in BinSchema).
 *
 * Each participating field carries a `computed: { type: "field_id_delta", id }`.
 * A single struct-scoped accumulator (`last emitted field id`, starting at 0)
 * advances ONLY for fields that are actually emitted. So when an optional field
 * is dropped, the next present field's delta grows to span the gap.
 *
 *   encode: delta = id - last_emitted;  last_emitted = id
 *   decode: id    = last_emitted + delta;  last_emitted = id   (decoded value is the id)
 *
 * The wire layout (here: a presence flag per field, then the delta byte, then the
 * value byte) is modelled entirely from existing BinSchema primitives — the only
 * new capability is the running accumulator.
 */
export const fieldIdDeltaTestSuite = defineTestSuite({
  name: "field_id_delta",
  description: "Stateful field-id delta accumulator across dropped optional fields",

  schema: {
    config: {
      endianness: "big_endian",
    },
    types: {
      "DeltaStruct": {
        sequence: [
          { name: "p1", type: "uint8" },
          { name: "p2", type: "uint8" },
          { name: "p5", type: "uint8" },
          { name: "d1", type: "uint8", computed: { type: "field_id_delta", id: 1 }, conditional: "p1 == 1" },
          { name: "v1", type: "uint8", conditional: "p1 == 1" },
          { name: "d2", type: "uint8", computed: { type: "field_id_delta", id: 2 }, conditional: "p2 == 1" },
          { name: "v2", type: "uint8", conditional: "p2 == 1" },
          { name: "d5", type: "uint8", computed: { type: "field_id_delta", id: 5 }, conditional: "p5 == 1" },
          { name: "v5", type: "uint8", conditional: "p5 == 1" },
        ],
      },
    },
  },

  test_type: "DeltaStruct",

  test_cases: [
    {
      description: "All present: deltas 1,1,3 (ids 1,2,5)",
      value: { p1: 1, p2: 1, p5: 1, v1: 0xAA, v2: 0xBB, v5: 0xCC },
      decoded_value: { p1: 1, p2: 1, p5: 1, d1: 1, v1: 0xAA, d2: 2, v2: 0xBB, d5: 5, v5: 0xCC },
      bytes: [0x01, 0x01, 0x01, 0x01, 0xAA, 0x01, 0xBB, 0x03, 0xCC],
    },
    {
      description: "Middle dropped: id 2 absent, so id 5's delta jumps to 4",
      value: { p1: 1, p2: 0, p5: 1, v1: 0xAA, v5: 0xCC },
      decoded_value: { p1: 1, p2: 0, p5: 1, d1: 1, v1: 0xAA, d5: 5, v5: 0xCC },
      bytes: [0x01, 0x00, 0x01, 0x01, 0xAA, 0x04, 0xCC],
    },
    {
      description: "Only last present: id 5's delta is the full 5 (accumulator still 0)",
      value: { p1: 0, p2: 0, p5: 1, v5: 0xCC },
      decoded_value: { p1: 0, p2: 0, p5: 1, d5: 5, v5: 0xCC },
      bytes: [0x00, 0x00, 0x01, 0x05, 0xCC],
    },
    {
      description: "First two present, last dropped: deltas 1,1",
      value: { p1: 1, p2: 1, p5: 0, v1: 0xAA, v2: 0xBB },
      decoded_value: { p1: 1, p2: 1, p5: 0, d1: 1, v1: 0xAA, d2: 2, v2: 0xBB },
      bytes: [0x01, 0x01, 0x00, 0x01, 0xAA, 0x01, 0xBB],
    },
    {
      description: "None present: only the presence flags",
      value: { p1: 0, p2: 0, p5: 0 },
      decoded_value: { p1: 0, p2: 0, p5: 0 },
      bytes: [0x00, 0x00, 0x00],
    },
  ],
});

/** A header of a 4-bit delta and a 4-bit type, then the value, for each field that is there. */
function shortHeaders(bitOrder: "msb_first" | "lsb_first"): any {
  return {
    config: { endianness: "big_endian", bit_order: bitOrder },
    types: {
      "Message": {
        sequence: [
          { name: "p1", type: "uint8" },
          { name: "p2", type: "uint8" },
          { name: "d1", type: "bit", size: 4, computed: { type: "field_id_delta", id: 10 }, conditional: "p1 == 1" },
          { name: "t1", type: "bit", size: 4, conditional: "p1 == 1" },
          { name: "v1", type: "uint8", conditional: "p1 == 1" },
          { name: "d2", type: "bit", size: 4, computed: { type: "field_id_delta", id: 20 }, conditional: "p2 == 1" },
          { name: "t2", type: "bit", size: 4, conditional: "p2 == 1" },
          { name: "v2", type: "uint8", conditional: "p2 == 1" },
        ],
      },
    },
  };
}

export const fieldIdDeltaBitsTestSuite = defineTestSuite({
  name: "field_id_delta_bits",
  description: "4-bit deltas, as in the short form of a Thrift field header. An id can be larger than a delta",
  schema: shortHeaders("msb_first"),
  test_type: "Message",
  test_cases: [
    {
      description: "Both there: deltas 10, 10",
      value: { p1: 1, p2: 1, t1: 5, v1: 7, t2: 6, v2: 8 },
      decoded_value: { p1: 1, p2: 1, d1: 10, t1: 5, v1: 7, d2: 20, t2: 6, v2: 8 },
      bytes: [1, 1, 0xA5, 7, 0xA6, 8],
    },
    {
      description: "Only the first",
      value: { p1: 1, p2: 0, t1: 5, v1: 7 },
      decoded_value: { p1: 1, p2: 0, d1: 10, t1: 5, v1: 7 },
      bytes: [1, 0, 0xA5, 7],
    },
    {
      description: "Only the second: a delta of 20 does not fit",
      value: { p1: 0, p2: 1, t2: 6, v2: 8 },
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const fieldIdDeltaBitsLsbTestSuite = defineTestSuite({
  name: "field_id_delta_bits_lsb",
  description: "4-bit deltas that fill a byte from its least significant bit",
  schema: shortHeaders("lsb_first"),
  test_type: "Message",
  test_cases: [
    {
      description: "Both there",
      value: { p1: 1, p2: 1, t1: 5, v1: 7, t2: 6, v2: 8 },
      decoded_value: { p1: 1, p2: 1, d1: 10, t1: 5, v1: 7, d2: 20, t2: 6, v2: 8 },
      bytes: [1, 1, 0x5A, 7, 0x6A, 8],
    },
  ],
});

export const fieldIdDeltaVarlengthTestSuite = defineTestSuite({
  name: "field_id_delta_varlength",
  description: "Deltas that are varlengths",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "p", type: "uint8" },
          { name: "d1", type: "varlength", encoding: "leb128", computed: { type: "field_id_delta", id: 1 }, conditional: "p == 1" },
          { name: "d2", type: "varlength", encoding: "leb128", computed: { type: "field_id_delta", id: 300 } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Both there: 1, 299", value: { p: 1 }, decoded_value: { p: 1, d1: 1, d2: 300 }, bytes: [1, 1, 0xAB, 0x02] },
    { description: "Only the second: 300", value: { p: 0 }, decoded_value: { p: 0, d2: 300 }, bytes: [0, 0xAC, 0x02] },
  ],
});

export const fieldIdDeltaOverflowTestSuite = defineTestSuite({
  name: "field_id_delta_overflow",
  description: "Deltas that add up to an id the type cannot hold",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "d1", type: "uint8", computed: { type: "field_id_delta", id: 1 } },
          { name: "d2", type: "uint8", computed: { type: "field_id_delta", id: 255 } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "The largest id", value: {}, decoded_value: { d1: 1, d2: 255 }, bytes: [1, 254] },
    { description: "One too large", value: undefined, bytes: [1, 255], should_error: true, error_code: "INVALID_VALUE" },
  ],
});

export const fieldIdDeltaBackwardsTestSuite = defineTestSuite({
  name: "field_id_delta_backwards",
  description: "Ids that go backwards have no delta, in types wide enough to hide a wrapped one",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "p1", type: "uint8" },
          { name: "p2", type: "uint8" },
          { name: "d1", type: "uint64", computed: { type: "field_id_delta", id: 5 }, conditional: "p1 == 1" },
          { name: "d2", type: "uint64", computed: { type: "field_id_delta", id: 3 }, conditional: "p2 == 1" },
          { name: "d3", type: "varlength", encoding: "leb128", computed: { type: "field_id_delta", id: 4 } },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "3, then 4",
      value: { p1: 0, p2: 1 },
      decoded_value: { p1: 0, p2: 1, d2: 3n, d3: 4 },
      bytes: [0, 1, 0, 0, 0, 0, 0, 0, 0, 3, 1],
    },
    { description: "5, then 3 in a uint64", value: { p1: 1, p2: 1 }, should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "5, then 4 in a varlength", value: { p1: 1, p2: 0 }, should_error_on_encode: true, error_code: "INVALID_VALUE" },
  ],
});

export const fieldIdDeltaWideOverflowTestSuite = defineTestSuite({
  name: "field_id_delta_wide_overflow",
  description: "Deltas that add up to more than 64 bits, or more than the 8 that a 4-bit delta decodes to",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Message": {
        sequence: [
          { name: "d1", type: "uint64", computed: { type: "field_id_delta", id: 250 } },
          { name: "d2", type: "bit", size: 4, computed: { type: "field_id_delta", id: 255 } },
          { name: "rest", type: "bit", size: 4 },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    { description: "Up to 255", value: { rest: 1 }, decoded_value: { d1: 250n, d2: 255, rest: 1 }, bytes: [0, 0, 0, 0, 0, 0, 0, 250, 0x51] },
    { description: "256 in 8 bits", value: undefined, bytes: [0, 0, 0, 0, 0, 0, 0, 250, 0x61], should_error: true, error_code: "INVALID_VALUE" },
    { description: "2^64 and more", value: undefined, bytes: [255, 255, 255, 255, 255, 255, 255, 255, 0x11], should_error: true, error_code: "INVALID_VALUE" },
  ],
});
