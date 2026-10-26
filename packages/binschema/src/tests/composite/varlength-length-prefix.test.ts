// ABOUTME: Tests for `length_prefixed` arrays, strings and bytes whose count
// ABOUTME: (or byte-length) prefix is a varlength integer instead of a fixed
// ABOUTME: uint8..uint64 (`length_type: "varlength"` + `length_encoding`).
//
// Each suite crosses the one-byte/two-byte boundary of the varint (127 / 128)
// and goes past it (300), so a generator that writes the prefix as a fixed
// width, or reads only one byte, fails. The nested suites cover the shapes a
// real schema uses: arrays of structs, strings inside nested structs, arrays
// whose items are themselves varlength-prefixed, and both inside
// discriminated-union variants (field and peek discriminators).

import { defineTestSuite } from "../../schema/test-schema.js";

/** LEB128 bytes of `n` (little-endian base-128, high bit = continuation). */
function leb128(n: number): number[] {
  const out: number[] = [];
  do {
    let byte = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0);
  return out;
}

/** `count` bytes 0, 1, 2, ... wrapping at 256. */
function sequence(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i & 0xff);
}

const lebArrayField = (name: string, items: any) => ({
  name,
  type: "array",
  kind: "length_prefixed",
  length_type: "varlength",
  length_encoding: "leb128",
  items,
});

const lebStringField = (name: string) => ({
  name,
  type: "string",
  kind: "length_prefixed",
  length_type: "varlength",
  length_encoding: "leb128",
  encoding: "utf8",
});

const lebBytesField = (name: string) => ({
  name,
  type: "bytes",
  kind: "length_prefixed",
  length_type: "varlength",
  length_encoding: "leb128",
});

// ─────────────────────────────────────────────────────────────────────────────
// array<uint8> with a LEB128 count
// ─────────────────────────────────────────────────────────────────────────────
export const varlengthPrefixArrayTestSuite = defineTestSuite({
  name: "varlength_prefix_array",
  description: "length_prefixed array<uint8> with a LEB128 element-count prefix",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Values": { sequence: [lebArrayField("values", { type: "uint8" })] },
    },
  },
  test_type: "Values",
  test_cases: [0, 1, 127, 128, 300].map((count) => ({
    description: `${count} elements`,
    value: { values: sequence(count) },
    bytes: [...leb128(count), ...sequence(count)],
  })),
});

// ─────────────────────────────────────────────────────────────────────────────
// array<uint16>: the prefix counts elements, not bytes
// ─────────────────────────────────────────────────────────────────────────────
export const varlengthPrefixArrayUint16TestSuite = defineTestSuite({
  name: "varlength_prefix_array_uint16",
  description: "length_prefixed array<uint16> with a LEB128 element-count prefix",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Words": {
        sequence: [
          lebArrayField("words", { type: "uint16" }),
          { name: "trailer", type: "uint8" },
        ],
      },
    },
  },
  test_type: "Words",
  test_cases: [
    {
      description: "Two words then a trailer",
      value: { words: [0x1234, 0xabcd], trailer: 0x7e },
      bytes: [0x02, 0x12, 0x34, 0xab, 0xcd, 0x7e],
    },
    {
      description: "128 words: two-byte count",
      value: { words: Array.from({ length: 128 }, (_, i) => i * 257), trailer: 0x01 },
      bytes: [
        0x80, 0x01,
        ...Array.from({ length: 128 }, (_, i) => [((i * 257) >> 8) & 0xff, (i * 257) & 0xff]).flat(),
        0x01,
      ],
    },
  ],
});

// ─────────────────────────────────────────────────────────────────────────────
// Every varlength encoding the runtimes support, as a count prefix
// ─────────────────────────────────────────────────────────────────────────────
const prefixed = (name: string, encoding: string) => ({
  name,
  type: "array",
  kind: "length_prefixed",
  length_type: "varlength",
  length_encoding: encoding,
  items: { type: "uint8" },
});

const encodingPrefixes: Record<number, { der: number[]; leb128: number[]; ebml: number[]; vlq: number[] }> = {
  0: { der: [0x00], leb128: [0x00], ebml: [0x80], vlq: [0x00] },
  3: { der: [0x03], leb128: [0x03], ebml: [0x83], vlq: [0x03] },
  128: { der: [0x81, 0x80], leb128: [0x80, 0x01], ebml: [0x40, 0x80], vlq: [0x81, 0x00] },
  300: { der: [0x82, 0x01, 0x2c], leb128: [0xac, 0x02], ebml: [0x41, 0x2c], vlq: [0x82, 0x2c] },
};

export const varlengthPrefixEncodingsTestSuite = defineTestSuite({
  name: "varlength_prefix_encodings",
  description: "length_prefixed arrays whose count prefix is DER, LEB128, EBML or VLQ",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Encodings": {
        sequence: [
          prefixed("der", "der"),
          prefixed("leb", "leb128"),
          prefixed("ebml", "ebml"),
          prefixed("vlq", "vlq"),
        ],
      },
    },
  },
  test_type: "Encodings",
  test_cases: [0, 3, 128, 300].map((count) => {
    const p = encodingPrefixes[count];
    const items = sequence(count);
    return {
      description: `${count} elements in each`,
      value: { der: items, leb: items, ebml: items, vlq: items },
      bytes: [...p.der, ...items, ...p.leb128, ...items, ...p.ebml, ...items, ...p.vlq, ...items],
    };
  }),
});

// ─────────────────────────────────────────────────────────────────────────────
// string: the prefix counts encoded bytes
// ─────────────────────────────────────────────────────────────────────────────
const utf8 = (s: string) => Array.from(new TextEncoder().encode(s));

export const varlengthPrefixStringTestSuite = defineTestSuite({
  name: "varlength_prefix_string",
  description: "length_prefixed utf8 string with a LEB128 byte-length prefix",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Caption": { sequence: [lebStringField("text"), { name: "trailer", type: "uint8" }] },
    },
  },
  test_type: "Caption",
  test_cases: [
    "",
    "abc",
    "héllo",
    "a".repeat(127),
    "a".repeat(128),
    "é".repeat(64),
    "x".repeat(300),
  ].map((text) => ({
    description: `${utf8(text).length}-byte string (${text.length} chars)`,
    value: { text, trailer: 0x2a },
    bytes: [...leb128(utf8(text).length), ...utf8(text), 0x2a],
  })),
});

// ─────────────────────────────────────────────────────────────────────────────
// bytes
// ─────────────────────────────────────────────────────────────────────────────
export const varlengthPrefixBytesTestSuite = defineTestSuite({
  name: "varlength_prefix_bytes",
  description: "length_prefixed bytes with a LEB128 byte-length prefix",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Blob": { sequence: [lebBytesField("data"), { name: "trailer", type: "uint8" }] },
    },
  },
  test_type: "Blob",
  test_cases: [0, 1, 127, 128, 300].map((count) => ({
    description: `${count} bytes`,
    value: { data: sequence(count), trailer: 0x55 },
    bytes: [...leb128(count), ...sequence(count), 0x55],
  })),
});

// ─────────────────────────────────────────────────────────────────────────────
// Nested: arrays of structs holding varlength strings, bytes and arrays,
// and arrays whose items are themselves varlength-prefixed arrays and strings
// ─────────────────────────────────────────────────────────────────────────────
const nestedTypes = {
  "Entry": {
    sequence: [
      lebStringField("name"),
      lebBytesField("data"),
      lebArrayField("tags", { type: "uint16" }),
    ],
  },
  "Directory": {
    sequence: [
      lebArrayField("entries", { type: "Entry" }),
      lebArrayField("groups", {
        type: "array",
        kind: "length_prefixed",
        length_type: "varlength",
        length_encoding: "leb128",
        items: { type: "uint8" },
      }),
      lebArrayField("labels", {
        type: "string",
        kind: "length_prefixed",
        length_type: "varlength",
        length_encoding: "leb128",
        encoding: "utf8",
      }),
    ],
  },
};

export const varlengthPrefixNestedTestSuite = defineTestSuite({
  name: "varlength_prefix_nested",
  description:
    "Arrays of structs with varlength-prefixed fields, and arrays whose items " +
    "are varlength-prefixed arrays and strings",
  schema: {
    config: { endianness: "big_endian" },
    types: nestedTypes,
  },
  test_type: "Directory",
  test_cases: [
    {
      description: "Empty directory",
      value: { entries: [], groups: [], labels: [] },
      bytes: [0x00, 0x00, 0x00],
    },
    {
      description: "Two entries, two groups, two labels",
      value: {
        entries: [
          { name: "a", data: [0xff], tags: [0x0102] },
          { name: "bc", data: [], tags: [] },
        ],
        groups: [[1, 2, 3], []],
        labels: ["x", ""],
      },
      bytes: [
        0x02, // entries
        0x01, 0x61, 0x01, 0xff, 0x01, 0x01, 0x02, // "a", [ff], [0x0102]
        0x02, 0x62, 0x63, 0x00, 0x00, // "bc", [], []
        0x02, // groups
        0x03, 0x01, 0x02, 0x03,
        0x00,
        0x02, // labels
        0x01, 0x78,
        0x00,
      ],
    },
    {
      description: "Multi-byte counts at every level",
      value: {
        entries: [{ name: "n".repeat(130), data: sequence(200), tags: Array.from({ length: 129 }, () => 7) }],
        groups: [sequence(128)],
        labels: ["L".repeat(128)],
      },
      bytes: [
        0x01,
        ...leb128(130), ...utf8("n".repeat(130)),
        ...leb128(200), ...sequence(200),
        ...leb128(129), ...Array.from({ length: 129 }, () => [0x00, 0x07]).flat(),
        0x01, ...leb128(128), ...sequence(128),
        0x01, ...leb128(128), ...utf8("L".repeat(128)),
      ],
    },
  ],
});

// ─────────────────────────────────────────────────────────────────────────────
// Inside discriminated-union variants (field discriminator)
// ─────────────────────────────────────────────────────────────────────────────
export const varlengthPrefixUnionTestSuite = defineTestSuite({
  name: "varlength_prefix_union",
  description: "varlength-prefixed fields inside discriminated_union variants (field discriminator)",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nestedTypes,
      "Numbers": { sequence: [lebArrayField("values", { type: "uint32" })] },
      "Message": {
        sequence: [
          { name: "tag", type: "uint8" },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { field: "tag" },
            variants: [
              { when: "value == 1", type: "Numbers" },
              { when: "value == 2", type: "Entry" },
            ],
          },
        ],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "Numbers variant with 128 values",
      value: {
        tag: 1,
        body: { type: "Numbers", value: { values: Array.from({ length: 128 }, (_, i) => i) } },
      },
      bytes: [0x01, 0x80, 0x01, ...Array.from({ length: 128 }, (_, i) => [0, 0, 0, i]).flat()],
    },
    {
      description: "Entry variant",
      value: {
        tag: 2,
        body: { type: "Entry", value: { name: "hi", data: [9, 8], tags: [0xbeef] } },
      },
      bytes: [0x02, 0x02, 0x68, 0x69, 0x02, 0x09, 0x08, 0x01, 0xbe, 0xef],
    },
  ],
});

// ─────────────────────────────────────────────────────────────────────────────
// Peek-discriminated union whose variants hold varlength prefixes (the
// union is a named type, held by a struct so every harness can build values)
// ─────────────────────────────────────────────────────────────────────────────
export const varlengthPrefixPeekUnionTestSuite = defineTestSuite({
  name: "varlength_prefix_peek_union",
  description: "Named peek discriminated_union whose variants hold varlength-prefixed fields",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nestedTypes,
      "AnyRecord": {
        type: "discriminated_union",
        discriminator: { peek: "uint16", endianness: "big_endian" },
        variants: [
          { type: "TreeRecord", when: "value == 0x0101" },
          { type: "NoteRecord", when: "value == 0x0201" },
        ],
      },
      "TreeRecord": {
        sequence: [
          { name: "wire_tag", type: "uint16", const: 0x0101 },
          lebArrayField("entries", { type: "Entry" }),
        ],
      },
      "NoteRecord": {
        sequence: [
          { name: "wire_tag", type: "uint16", const: 0x0201 },
          lebStringField("text"),
          lebBytesField("blob"),
        ],
      },
      "Holder": { sequence: [{ name: "record", type: "AnyRecord" }] },
    },
  },
  test_type: "Holder",
  test_cases: [
    {
      description: "Tree with one entry",
      value: {
        record: {
          type: "TreeRecord",
          value: { wire_tag: 0x0101, entries: [{ name: "f", data: [1], tags: [] }] },
        },
      },
      bytes: [0x01, 0x01, 0x01, 0x01, 0x66, 0x01, 0x01, 0x00],
    },
    {
      description: "Note with a 128-byte text and empty blob",
      value: {
        record: {
          type: "NoteRecord",
          value: { wire_tag: 0x0201, text: "t".repeat(128), blob: [] },
        },
      },
      bytes: [0x02, 0x01, 0x80, 0x01, ...utf8("t".repeat(128)), 0x00],
    },
  ],
});
// ─────────────────────────────────────────────────────────────────────────────
// Size calculation: a computed length_of over a struct holding varlength
// prefixes must count each prefix at its encoded width
// ─────────────────────────────────────────────────────────────────────────────
export const varlengthPrefixSizedTestSuite = defineTestSuite({
  name: "varlength_prefix_sized",
  description: "length_of a struct whose fields have varlength prefixes (exercises size calculation)",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      ...nestedTypes,
      "Framed": {
        sequence: [
          { name: "body_len", type: "uint16", computed: { type: "length_of", target: "body" } },
          { name: "body", type: "Entry" },
        ],
      },
    },
  },
  test_type: "Framed",
  test_cases: [
    {
      description: "Short fields: one-byte prefixes",
      value: { body: { name: "ab", data: [1], tags: [2] } },
      decoded_value: { body_len: 8, body: { name: "ab", data: [1], tags: [2] } },
      bytes: [0x00, 0x08, 0x02, 0x61, 0x62, 0x01, 0x01, 0x01, 0x00, 0x02],
    },
    {
      description: "128-byte name and 300 tags: two-byte prefixes",
      value: { body: { name: "q".repeat(128), data: [], tags: Array.from({ length: 300 }, () => 1) } },
      decoded_value: {
        body_len: 2 + 128 + 1 + 2 + 600,
        body: { name: "q".repeat(128), data: [], tags: Array.from({ length: 300 }, () => 1) },
      },
      bytes: [
        0x02, 0xdd, // 733
        0x80, 0x01, ...utf8("q".repeat(128)),
        0x00,
        0xac, 0x02, ...Array.from({ length: 300 }, () => [0x00, 0x01]).flat(),
      ],
    },
  ],
});
