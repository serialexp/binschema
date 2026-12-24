import { z } from "zod";
import { normalizeMessageCode } from "./protocol-schema.js";
import type { BuiltinFieldType } from "./field-types.js";

/**
 * Binary Schema Definition
 *
 * This schema defines the structure of binary format definitions.
 * It supports bit-level precision and generates encoders/decoders.
 */

// ============================================================================
// Metadata Extension for Self-Documentation
// ============================================================================

declare module "zod" {
  interface GlobalMeta {
    title?: string;           // Human-readable type name
    description?: string;     // Brief description (supports **bold** and *italic*)
    examples?: unknown[];     // Code examples showing usage
    use_for?: string;        // "Use for: X, Y, Z"
    wire_format?: string;    // Binary representation (for binary schemas)
    code_generation?: {      // How this type is represented in generated code (for tabbed view per language)
      typescript?: {
        type: string;        // TypeScript type (e.g., "number", "bigint")
        notes?: string[];    // TypeScript-specific notes
      };
      go?: {
        type: string;        // Go type (e.g., "uint8", "uint64")
        notes?: string[];    // Go-specific notes
      };
      rust?: {
        type: string;        // Rust type (e.g., "u8", "u64")
        notes?: string[];    // Rust-specific notes
      };
    };
    examples_values?: {      // Language-specific example values (what the data looks like)
      typescript?: string;   // TypeScript value example
      go?: string;           // Go value example
      rust?: string;         // Rust value example
    };
    notes?: string[];        // General notes (not language-specific)
    see_also?: string[];     // Related type names/links
    since?: string;          // Version when added
    deprecated?: string;     // Deprecation notice
  }
}

// ============================================================================
// Primitives and Basic Types
// ============================================================================

/**
 * Endianness for multi-byte numeric types
 */
export const EndiannessSchema = z.enum(["big_endian", "little_endian"]);
export type Endianness = z.infer<typeof EndiannessSchema>;

/**
 * Bit ordering within bytes
 */
export const BitOrderSchema = z.enum(["msb_first", "lsb_first"]);
export type BitOrder = z.infer<typeof BitOrderSchema>;

/**
 * Global configuration options
 */
export const ConfigSchema = z.strictObject({
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  bit_order: BitOrderSchema.optional(),
}).optional();
export type Config = z.infer<typeof ConfigSchema>;

/**
 * String encoding
 */
const StringEncodingSchema = z.enum([
  "ascii",  // 7-bit ASCII (one byte per character)
  "utf8",   // UTF-8 encoding (variable bytes per character)
  "latin1", // ISO-8859-1 (one byte per character, 0x00-0xFF maps to U+0000-U+00FF)
  "utf16",  // UTF-16 encoding (2 bytes per code unit, endianness from field/global config)
]);
export type StringEncoding = z.infer<typeof StringEncodingSchema>;

/**
 * Computed field specification
 *
 * Computed fields are automatically calculated by the encoder and cannot be set by users.
 * Phase 1: length_of - compute byte length of target field
 *          count_of - count the elements of a target array
 * Phase 2: crc32_of - compute CRC32 checksum of target field
 * Phase 3: position_of - compute byte position of target type
 * Phase 4: sum_of_sizes - sum the sizes of what multiple fields hold
 * Phase 5: sum_of_type_sizes - sum the encoded sizes of array elements of a specific type
 */
const ComputedFieldSchema = z.strictObject({
  type: z.enum(["length_of", "count_of", "crc32_of", "position_of", "sum_of_sizes", "sum_of_type_sizes", "field_id_delta"]).meta({
    description: "Type of computation to perform"
  }),
  id: z.number().int().optional().meta({
    description: "For field_id_delta: this field's absolute id. The encoded value is (id - last_emitted_id) where last_emitted_id is a struct-scoped accumulator that advances only for emitted fields. Used to model Thrift compact field headers."
  }),
  target: z.string().optional().meta({
    description: "Name of the field or type to compute from (supports dot notation like 'header.data'). Used by length_of, count_of, crc32_of, position_of, sum_of_type_sizes"
  }),
  from_after_field: z.string().optional().meta({
    description: "For length_of: compute byte length of all fields after the specified field. Used in ASN.1/DER for SEQUENCE/APPLICATION tag lengths. Mutually exclusive with 'target'."
  }),
  targets: z.array(z.string()).optional().meta({
    description: "Paths to fields of the structs around this one, like '../payload', to add up the sizes of. Used by sum_of_sizes. An inline string, bytes or array counts as what it holds, without prefix or terminator, an inline number as the bytes it takes, and a field of a named type or a union as all its bytes. A field that is not there counts as 0"
  }),
  element_type: z.string().optional().meta({
    description: "Type name of array elements to sum sizes of. Used by sum_of_type_sizes"
  }),
  encoding: StringEncodingSchema.optional().meta({
    description: "For length_of a string: count the bytes of its text in this encoding, without prefix or terminator, also if the string has a type of its own. By default an inline string counts in its own encoding, and one of a named type as its encoded size"
  }),
  offset: z.number().int().optional().meta({
    description: "For length_of: add this value to the computed length. Used for ASN.1 BIT STRING where length includes unused_bits byte (offset: 1)"
  }),
});
export type ComputedField = z.infer<typeof ComputedFieldSchema>;

// ============================================================================
// Field Types
// ============================================================================

/** The `conditional` that a field of any type can have. */
const ConditionSchema = z.string().optional().meta({
  description: "Expression over earlier fields, like \"flags.present == 1\". The field is only there if it is true."
});

/** Remarks for the generated documentation, on any type definition, field or element. */
const NotesSchema = z.union([z.string(), z.array(z.string())]).optional().meta({
  description: "Remarks for the documentation, one string or a list"
});

/** The name of a user-defined type, or a generic like "Optional<uint64>". */
const TypeReferenceSchema = z.string().regex(/^[A-Z]/, {
  // Otherwise a union takes this arm for the only one that nearly fits, and hides what is wrong with a built-in type
  abort: true,
  message: "Type references must start with uppercase letter (built-in types use specific field schemas)"
});

/**
 * Bit field (1-64 bits, unsigned integer)
 */
const BitFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("bit").meta({
    description: "Field type (always 'bit')"  
  }),
  size: z.number().int().min(1).max(64),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed. Only 'field_id_delta' fits in a bit field"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

/**
 * Signed integer field (1-64 bits)
 */
const SignedIntFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("int").meta({
    description: "Field type (always 'int')"  
  }),
  size: z.number().int().min(1).max(64),
  signed: z.literal(true),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

/**
 * Fixed-width unsigned integers (syntactic sugar for bit fields)
 */
const Uint8FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("uint8").meta({
    description: "Field type (always 'uint8')"
  }),
  const: z.number().int().min(0).max(0xFF).optional().meta({
    description: "Constant value for this field (used as discriminator in choice types). Mutually exclusive with 'computed'."
  }),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed (e.g., length_of, crc32_of). Mutually exclusive with 'const'."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "8-bit Unsigned Integer",
  description: "Fixed-width 8-bit unsigned integer (0-255). Single byte, no endianness concerns.",
  use_for: "Message type codes, flags, single-byte counters, status codes",
  wire_format: "1 byte (0x00-0xFF)",
  
  code_generation: {
    typescript: {
      type: "number",
      notes: ["JavaScript Number type", "Safe for all uint8 values"]
    },
    go: {
      type: "uint8",
      notes: ["Native Go uint8 type", "Also known as byte"]
    },
    rust: {
      type: "u8",
      notes: ["Native Rust u8 type"]
    }
  },
  examples: [
    { name: "version", type: "uint8" },
    { name: "flags", type: "uint8", description: "Feature flags" },
    { name: "message_type", type: "uint8" }
  ],
  examples_values: {
    typescript: `{
  version: 1,
  flags: 0x01,
  message_type: 0x20
}`,
    go: `Message{
  Version:     1,
  Flags:       0x01,
  MessageType: 0x20,
}`,
    rust: `Message {
  version: 1,
  flags: 0x01,
  message_type: 0x20,
}`
  }
});

/**
 * Boolean field (1 byte: 0x00 = false, 0x01 = true)
 */
const BoolFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("bool").meta({
    description: "Field type (always 'bool')"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "Boolean",
  description: "Boolean value encoded as a single byte. 0x00 = false, 0x01 = true.",
  use_for: "Feature flags, enabled/disabled states, presence indicators",
  wire_format: "1 byte (0x00 or 0x01)",

  code_generation: {
    typescript: {
      type: "boolean",
      notes: ["JavaScript boolean type", "true/false"]
    },
    go: {
      type: "bool",
      notes: ["Native Go bool type"]
    },
    rust: {
      type: "bool",
      notes: ["Native Rust bool type"]
    }
  },
  examples: [
    { name: "enabled", type: "bool" },
    { name: "visible", type: "bool", description: "Whether the item is visible" },
  ],
  examples_values: {
    typescript: `{
  enabled: true,
  visible: false,
}`,
    go: `Flags{
  Enabled: true,
  Visible: false,
}`,
    rust: `Flags {
  enabled: true,
  visible: false,
}`
  }
});

const Uint16FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("uint16").meta({
    description: "Field type (always 'uint16')"
  }),
  const: z.number().int().min(0).max(0xFFFF).optional().meta({
    description: "Constant value for this field (used as discriminator in choice types). Mutually exclusive with 'computed'."
  }),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed (e.g., length_of, crc32_of). Mutually exclusive with 'const'."
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "16-bit Unsigned Integer",
  description: "Fixed-width 16-bit unsigned integer (0-65535). Respects endianness configuration (big-endian or little-endian).",
  use_for: "Port numbers, message lengths, medium-range counters, message IDs",
  wire_format: "2 bytes, byte order depends on endianness setting",
  
  code_generation: {
    typescript: {
      type: "number",
      notes: ["JavaScript Number type", "Safe for all uint16 values"]
    },
    go: {
      type: "uint16",
      notes: ["Native Go uint16 type"]
    },
    rust: {
      type: "u16",
      notes: ["Native Rust u16 type"]
    }
  },
  notes: [
    "Default endianness is inherited from global config",
    "Can override with field-level `endianness` property",
    "Network protocols typically use big-endian"
  ],
  examples: [
    { name: "port", type: "uint16", endianness: "big_endian" },
    { name: "content_length", type: "uint16" },
    { name: "message_id", type: "uint16", endianness: "little_endian" }
  ]
});

const Uint32FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("uint32").meta({
    description: "Field type (always 'uint32')"
  }),
  const: z.number().int().min(0).max(0xFFFFFFFF).optional().meta({
    description: "Constant value for this field (used as discriminator in choice types). Mutually exclusive with 'computed'."
  }),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed (e.g., length_of, crc32_of). Mutually exclusive with 'const'."
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "32-bit Unsigned Integer",
  description: "Fixed-width 32-bit unsigned integer (0-4294967295). Respects endianness configuration.",
  use_for: "Timestamps, large counters, IP addresses, file sizes, CRCs",
  wire_format: "4 bytes, byte order depends on endianness setting",
  
  code_generation: {
    typescript: {
      type: "number",
      notes: ["JavaScript Number type", "Safe for all uint32 values"]
    },
    go: {
      type: "uint32",
      notes: ["Native Go uint32 type"]
    },
    rust: {
      type: "u32",
      notes: ["Native Rust u32 type"]
    }
  },
  notes: [
    "Common choice for Unix timestamps (seconds since epoch)",
    "IPv4 addresses are typically stored as uint32"
  ],
  examples: [
    { name: "timestamp", type: "uint32", endianness: "big_endian" },
    { name: "file_size", type: "uint32" },
    { name: "crc32", type: "uint32", endianness: "little_endian" }
  ],
  examples_values: {
    typescript: `{
  timestamp: 1704067200,
  file_size: 1048576,
  crc32: 0xDEADBEEF
}`,
    go: `Message{
  Timestamp: 1704067200,
  FileSize:  1048576,
  Crc32:     0xDEADBEEF,
}`,
    rust: `Message {
  timestamp: 1704067200,
  file_size: 1048576,
  crc32: 0xDEADBEEF,
}`
  }
});

const Uint64FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("uint64").meta({
    description: "Field type (always 'uint64')"
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed (e.g., length_of, crc32_of)"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "64-bit Unsigned Integer",
  description: "Fixed-width 64-bit unsigned integer (0-18446744073709551615). Respects endianness configuration.",
  use_for: "High-precision timestamps, very large counters, database IDs, file offsets",
  wire_format: "8 bytes, byte order depends on endianness setting",
  code_generation: {
    typescript: {
      type: "bigint",
      notes: [
        "JavaScript BigInt type (not Number!)",
        "Number can only safely represent up to 2^53-1",
        "Literal syntax: 123n"
      ]
    },
    go: {
      type: "uint64",
      notes: ["Native Go uint64 type"]
    },
    rust: {
      type: "u64",
      notes: ["Native Rust u64 type"]
    }
  },
  notes: [
    "Use for millisecond/microsecond timestamps",
    "Exceeds JavaScript Number's safe integer range"
  ],
  examples: [
    { name: "user_id", type: "uint64" },
    { name: "timestamp_ms", type: "uint64", endianness: "big_endian", description: "Milliseconds since epoch" },
    { name: "byte_offset", type: "uint64" }
  ],
  examples_values: {
    typescript: `{
  user_id: 123456789012345n,  // BigInt literal!
  timestamp_ms: 1704067200000n,
  byte_offset: 0n
}`,
    go: `Message{
  UserId:      123456789012345,
  TimestampMs: 1704067200000,
  ByteOffset:  0,
}`,
    rust: `Message {
  user_id: 123456789012345,
  timestamp_ms: 1704067200000,
  byte_offset: 0,
}`
  }
});

/**
 * Fixed-width signed integers
 */
const Int8FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("int8").meta({
    description: "Field type (always 'int8')"
  }),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed (e.g., length_of, crc32_of)"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "8-bit Signed Integer",
  description: "Fixed-width 8-bit signed integer (-128 to 127). Single byte, no endianness concerns.",
  use_for: "Small signed values, temperature readings, coordinate offsets",
  wire_format: "1 byte, two's complement encoding",
  code_generation: {
    typescript: {
      type: "number",
      notes: ["JavaScript Number type", "Safe for all int8 values"]
    },
    go: {
      type: "int8",
      notes: ["Native Go int8 type"]
    },
    rust: {
      type: "i8",
      notes: ["Native Rust i8 type"]
    }
  },
  examples: [
    { name: "temperature", type: "int8", description: "Temperature in Celsius" },
    { name: "offset", type: "int8" }
  ]
});

const Int16FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("int16").meta({
    description: "Field type (always 'int16')"
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed (e.g., length_of, crc32_of)"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "16-bit Signed Integer",
  description: "Fixed-width 16-bit signed integer (-32768 to 32767). Respects endianness configuration.",
  use_for: "Signed coordinates, altitude values, timezone offsets",
  wire_format: "2 bytes, two's complement encoding, byte order depends on endianness",
  code_generation: {
    typescript: {
      type: "number",
      notes: ["JavaScript Number type", "Safe for all int16 values"]
    },
    go: {
      type: "int16",
      notes: ["Native Go int16 type"]
    },
    rust: {
      type: "i16",
      notes: ["Native Rust i16 type"]
    }
  },
  examples: [
    { name: "altitude", type: "int16", endianness: "big_endian" },
    { name: "x_coord", type: "int16" }
  ]
});

const Int32FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("int32").meta({
    description: "Field type (always 'int32')"
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed (e.g., length_of, crc32_of)"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "32-bit Signed Integer",
  description: "Fixed-width 32-bit signed integer (-2147483648 to 2147483647). Respects endianness configuration.",
  use_for: "Large signed values, geographic coordinates, time differences",
  wire_format: "4 bytes, two's complement encoding, byte order depends on endianness",
  code_generation: {
    typescript: {
      type: "number",
      notes: ["JavaScript Number type", "Safe for all int32 values"]
    },
    go: {
      type: "int32",
      notes: ["Native Go int32 type", "Also known as rune"]
    },
    rust: {
      type: "i32",
      notes: ["Native Rust i32 type"]
    }
  },
  examples: [
    { name: "latitude", type: "int32", endianness: "big_endian" },
    { name: "time_delta", type: "int32" }
  ]
});

const Int64FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("int64").meta({
    description: "Field type (always 'int64')"
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed (e.g., length_of, crc32_of)"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "64-bit Signed Integer",
  description: "Fixed-width 64-bit signed integer (-9223372036854775808 to 9223372036854775807). Respects endianness configuration.",
  use_for: "High-precision signed timestamps, large signed offsets, financial calculations",
  wire_format: "8 bytes, two's complement encoding, byte order depends on endianness",
  code_generation: {
    typescript: {
      type: "bigint",
      notes: [
        "JavaScript BigInt type (not Number!)",
        "Number can only safely represent -(2^53-1) to (2^53-1)",
        "Literal syntax: -123n"
      ]
    },
    go: {
      type: "int64",
      notes: ["Native Go int64 type"]
    },
    rust: {
      type: "i64",
      notes: ["Native Rust i64 type"]
    }
  },
  notes: [
    "Exceeds JavaScript Number's safe integer range"
  ],
  examples: [
    { name: "account_balance", type: "int64", description: "Balance in cents" },
    { name: "time_offset_us", type: "int64", description: "Microsecond offset" }
  ]
});

/**
 * Variable-length integer encoding schemes
 */
export const VarlengthEncodingSchema = z.enum(["der", "leb128", "leb128_canonical", "ebml", "vlq", "zigzag", "leb128_signed"]);
export type VarlengthEncoding = z.infer<typeof VarlengthEncodingSchema>;

/**
 * Signed varlength encodings. Their decoded value can be negative, so the
 * generated field type is a signed integer (int64/i64) rather than unsigned.
 */
export const SIGNED_VARLENGTH_ENCODINGS: ReadonlySet<VarlengthEncoding> = new Set([
  "zigzag",
  "leb128_signed",
]);

export function isSignedVarlengthEncoding(encoding: string | undefined): boolean {
  return encoding === "zigzag" || encoding === "leb128_signed";
}

/**
 * Variable-length integer field
 *
 * Supports several encoding schemes commonly used in binary protocols:
 * - "der": ASN.1 DER/BER length encoding (Kerberos, X.509, LDAP, SNMP)
 * - "leb128": Little Endian Base 128, unsigned (Protocol Buffers, WebAssembly, DWARF).
 *   Decoding accepts over-long (padded) forms, as DWARF writes them.
 * - "leb128_canonical": the same bytes as minimal "leb128", but decoding rejects
 *   any over-long form (a multi-byte encoding ending in 0x00), so every value has
 *   exactly one encoding. For content-addressed data, where two byte forms of one
 *   value would give it two identities.
 * - "ebml": EBML variable-size integer (Matroska/WebM multimedia containers)
 * - "vlq": Variable Length Quantity - MSB-first, 7 bits/byte (MIDI, Git packfiles)
 * - "zigzag": zigzag transform then unsigned LEB128, signed (protobuf sint, Thrift compact)
 * - "leb128_signed": signed LEB128 / SLEB128 (DWARF, WebAssembly)
 */
const VarlengthFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("varlength").meta({
    description: "Field type (always 'varlength')"
  }),
  encoding: VarlengthEncodingSchema.meta({
    description: "Variable-length encoding scheme: 'der' (ASN.1 length), 'leb128' (protobuf-style), 'leb128_canonical' (LEB128 that rejects over-long forms), 'ebml' (Matroska-style), 'vlq', 'zigzag' or 'leb128_signed'"
  }),
  max_bytes: z.number().int().min(1).max(10).optional().meta({
    description: "Maximum number of bytes for the encoded value (default: 4 for der, 5 for leb128, 8 for ebml; up to 10 for full 64-bit leb128/zigzag)"
  }),
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed (e.g., length_of)"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "Variable-Length Integer",
  description: "Variable-length integer encoding that uses 1-N bytes depending on the value magnitude. Supports three encoding schemes: DER (ASN.1), LEB128 (protobuf), and EBML (Matroska/WebM).",
  use_for: "Length fields in TLV protocols, space-efficient integer encoding, protocol buffer varints, EBML element IDs",
  wire_format: "1-N bytes depending on value and encoding scheme",

  code_generation: {
    typescript: {
      type: "number | bigint",
      notes: [
        "number for values up to 2^53-1",
        "bigint for larger values",
        "Encoding/decoding handled by runtime library"
      ]
    },
    go: {
      type: "uint64",
      notes: [
        "Native Go uint64 type",
        "Encoding/decoding methods provided by runtime"
      ]
    },
    rust: {
      type: "u64",
      notes: [
        "Native Rust u64 type",
        "Encoding/decoding traits provided by runtime"
      ]
    }
  },

  notes: [
    "DER encoding: 0x00-0x7F = short form (1 byte), 0x80+N = long form (1+N bytes)",
    "LEB128 encoding: MSB continuation bit, little-endian, 7 bits per byte",
    "EBML encoding: Leading zeros indicate width, self-synchronizing",
    "Choose encoding based on protocol requirements, not personal preference",
    "max_bytes limits maximum encoded size (default depends on encoding)"
  ],

  examples: [
    { name: "content_length", type: "varlength", encoding: "der", description: "ASN.1 DER length field" },
    { name: "field_number", type: "varlength", encoding: "leb128", description: "Protocol buffer field number" },
    { name: "element_size", type: "varlength", encoding: "ebml", description: "EBML element data size" }
  ],

  examples_values: {
    typescript: `{
  content_length: 500,      // DER: 0x81 0xC8 (2 bytes)
  field_number: 150,        // LEB128: 0x96 0x01 (2 bytes)
  element_size: 1024        // EBML: varies by width marker
}`,
    go: `Message{
  ContentLength: 500,       // DER encoded
  FieldNumber:   150,       // LEB128 encoded
  ElementSize:   1024,      // EBML encoded
}`,
    rust: `Message {
  content_length: 500,      // DER encoded
  field_number: 150,        // LEB128 encoded
  element_size: 1024,       // EBML encoded
}`
  }
});

/**
 * Floating point types
 */
const Float32FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("float32").meta({
    description: "Field type (always 'float32')"  
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "32-bit Floating Point",
  description: "IEEE 754 single-precision floating point (32-bit). Provides ~7 decimal digits of precision.",
  use_for: "Measurements, sensor data, graphics coordinates, scientific values",
  wire_format: "4 bytes, IEEE 754 format, byte order depends on endianness",
  code_generation: {
    typescript: {
      type: "number",
      notes: [
        "JavaScript Number type",
        "Stored internally as float64, but represents float32 wire value"
      ]
    },
    go: {
      type: "float32",
      notes: ["Native Go float32 type"]
    },
    rust: {
      type: "f32",
      notes: ["Native Rust f32 type"]
    }
  },
  notes: [
    "Range: ±1.4E-45 to ±3.4E38",
    "Special values: NaN, +Infinity, -Infinity, -0",
    "Not all decimal values can be represented exactly"
  ],
  examples: [
    { name: "temperature", type: "float32", endianness: "big_endian" },
    { name: "sensor_value", type: "float32" }
  ]
});

const Float64FieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("float64").meta({
    description: "Field type (always 'float64')"  
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "64-bit Floating Point",
  description: "IEEE 754 double-precision floating point (64-bit). Provides ~15 decimal digits of precision.",
  use_for: "High-precision measurements, geographic coordinates, scientific calculations",
  wire_format: "8 bytes, IEEE 754 format, byte order depends on endianness",
  code_generation: {
    typescript: {
      type: "number",
      notes: [
        "JavaScript Number type (native representation)",
        "This is the default numeric type in JavaScript"
      ]
    },
    go: {
      type: "float64",
      notes: ["Native Go float64 type"]
    },
    rust: {
      type: "f64",
      notes: ["Native Rust f64 type"]
    }
  },
  notes: [
    "Range: ±5.0E-324 to ±1.7E308",
    "Special values: NaN, +Infinity, -Infinity, -0"
  ],
  examples: [
    { name: "latitude", type: "float64", endianness: "big_endian" },
    { name: "precise_measurement", type: "float64" }
  ]
});

/**
 * Array kinds
 */
const ArrayKindSchema = z.enum([
  "fixed",           // Fixed size array
  "length_prefixed", // Length prefix, then elements
  "length_prefixed_items", // Length prefix, then per-item length prefix + elements
  "byte_length_prefixed", // Byte-length prefix, then elements (read until N bytes consumed)
  "null_terminated", // Elements until null/zero terminator
  "signature_terminated", // Elements until specific multi-byte signature value
  "eof_terminated",  // Elements until end of stream
  "field_referenced", // Length comes from a field decoded earlier
  "variant_terminated", // Elements until a specific variant type is encountered (for choice/discriminated union items)
  "computed_count",  // Length is computed from an expression referencing earlier fields
  "packed_count",    // Thrift packed header: (count<<4)|element_type_tag, 0xF escape + LEB128
]);
export type ArrayKind = z.infer<typeof ArrayKindSchema>;

// ============================================================================
// Element Types (for array items - no 'name' field required)
// ============================================================================

/**
 * Element type schemas are like field schemas but without the 'name' property.
 * Used for array items where elements don't have individual names.
 */

const BitElementSchema = z.strictObject({
  type: z.literal("bit").meta({
    description: "Field type (always 'bit')"  
  }),
  size: z.number().int().min(1).max(64),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const SignedIntElementSchema = z.strictObject({
  type: z.literal("int").meta({
    description: "Field type (always 'int')"  
  }),
  size: z.number().int().min(1).max(64),
  signed: z.literal(true),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Uint8ElementSchema = z.strictObject({
  type: z.literal("uint8").meta({
    description: "Field type (always 'uint8')"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const BoolElementSchema = z.strictObject({
  type: z.literal("bool").meta({
    description: "Field type (always 'bool')"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Uint16ElementSchema = z.strictObject({
  type: z.literal("uint16").meta({
    description: "Field type (always 'uint16')"
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Uint32ElementSchema = z.strictObject({
  type: z.literal("uint32").meta({
    description: "Field type (always 'uint32')"  
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Uint64ElementSchema = z.strictObject({
  type: z.literal("uint64").meta({
    description: "Field type (always 'uint64')"  
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Int8ElementSchema = z.strictObject({
  type: z.literal("int8").meta({
    description: "Field type (always 'int8')"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Int16ElementSchema = z.strictObject({
  type: z.literal("int16").meta({
    description: "Field type (always 'int16')"  
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Int32ElementSchema = z.strictObject({
  type: z.literal("int32").meta({
    description: "Field type (always 'int32')"  
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Int64ElementSchema = z.strictObject({
  type: z.literal("int64").meta({
    description: "Field type (always 'int64')"  
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Float32ElementSchema = z.strictObject({
  type: z.literal("float32").meta({
    description: "Field type (always 'float32')"  
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

const Float64ElementSchema = z.strictObject({
  type: z.literal("float64").meta({
    description: "Field type (always 'float64')"  
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte values (big_endian or little_endian). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

/**
 * Optional element schema (optional without name - for array items)
 */
const OptionalElementSchema = z.strictObject({
  type: z.literal("optional").meta({
    description: "Field type (always 'optional')"
  }),
  get value_type() {
    return z.union([z.string(), ElementTypeSchema]); // String type ref or inline type object
  },
  presence_type: z.enum(["uint8", "bit"]).optional().default("uint8"), // Type of presence indicator (uint8 = 1 byte, bit = 1 bit)
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

/**
 * Optional field schema (optional with name - for struct fields)
 */
const OptionalFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("optional").meta({
    description: "Field type (always 'optional')"
  }),
  get value_type() {
    return z.union([z.string(), ElementTypeSchema]); // String type ref or inline type object
  },
  presence_type: z.enum(["uint8", "bit"]).optional().default("uint8"), // Type of presence indicator (uint8 = 1 byte, bit = 1 bit)
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "Optional",
  description: "Field that may or may not be present. Uses a presence indicator (byte or bit) followed by the value if present.",
  use_for: "Optional data fields, nullable values, feature flags with associated data",
  wire_format: "Presence indicator (1 byte or 1 bit) + value (if present=1)",
  
  code_generation: {
    typescript: {
      type: "T | undefined",
      notes: ["TypeScript union with undefined", "Clean optional types", "Type T depends on value_type field"]
    },
    go: {
      type: "*T",
      notes: ["Go pointer type (nil for absent)", "Type T depends on value_type field"]
    },
    rust: {
      type: "Option<T>",
      notes: ["Rust Option enum", "Type T depends on value_type field"]
    }
  },
  notes: [
    "presence_type=uint8 uses 1 full byte (0=absent, 1=present)",
    "presence_type=bit uses 1 bit (more compact for multiple optional fields)",
    "Value is only encoded/decoded if presence indicator is 1"
  ],
  examples: [
    { name: "user_id", type: "optional", value_type: "uint64" },
    { name: "nickname", type: "optional", value_type: "String", presence_type: "uint8" },
    { name: "flags", type: "optional", value_type: "uint8", presence_type: "bit" }
  ]
});

/**
 * Compressed region field schema.
 *
 * A `compressed` field is a pure wire transform on a byte region: the inner
 * type (`value_type`) is encoded to a buffer, run through the named `codec`,
 * and written as `[uncompressed_size][compressed_length][compressed_bytes]`.
 * On decode the sizes and blob are consumed framing — the decoded value is just
 * the inner type, so `value === decoded_value`.
 *
 * v1: `value_type` is a named type reference; `store`/`deflate`/`gzip` are
 * built-in codecs, any other name resolves to a runtime-injected codec.
 */
const CompressedFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("compressed").meta({
    description: "Field type (always 'compressed')"
  }),
  codec: z.string().meta({
    description: "Codec name. Built-in: 'store' (identity passthrough), 'deflate', 'gzip'. Any other name resolves to a user-supplied (de)compress function injected via the encoding context — pluggable, with no forced dependency."
  }),
  value_type: z.string().meta({
    description: "Name of the inner type that is encoded, compressed, then framed. Decodes back to this type; the size fields and compressed bytes are consumed framing, not part of the decoded value."
  }),
  size_type: z.enum(["uint8", "uint16", "uint32", "uint64"]).optional().meta({
    description: "Width of the uncompressed-size field (default uint32). Lets the decoder pre-allocate the exact output buffer before decompressing."
  }),
  length_type: z.enum(["uint8", "uint16", "uint32", "uint64"]).optional().meta({
    description: "Width of the compressed-length prefix (default uint32)."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "Compressed",
  description: "A byte region whose contents are compressed on the wire. The inner type is encoded, compressed with the named codec, and written as [uncompressed_size][compressed_length][compressed_bytes]. Decodes back to the inner type.",
  use_for: "Compressed payloads: ZIP entries, PNG IDAT, Parquet/Avro blocks, gRPC frames, length-framed compressed protocol batches",
  wire_format: "[uncompressed_size: size_type][compressed_length: length_type][compressed_bytes]",
  code_generation: {
    typescript: {
      type: "T",
      notes: ["Decodes to the inner type T (value_type)", "store/deflate/gzip built in; custom codecs via context.codecs"]
    },
    go: {
      type: "T",
      notes: ["Decodes to the inner type T", "deflate/gzip from compress/flate; custom codecs via context"]
    },
    rust: {
      type: "T",
      notes: ["Decodes to the inner type T", "deflate/gzip via flate2; custom codecs via context"]
    }
  },
  notes: [
    "Pure wire transform: the decoded value is the inner type (size fields and blob are consumed framing)",
    "uncompressed_size lets the decoder pre-allocate the exact output buffer",
    "store is the identity codec (compressed bytes == inner bytes) — handy for deterministic tests and ZIP method 0"
  ],
  examples: [
    { name: "payload", type: "compressed", codec: "deflate", value_type: "SignalBatch" },
    { name: "page", type: "compressed", codec: "gzip", value_type: "PageBody", size_type: "uint32", length_type: "uint32" }
  ]
});

/**
 * Type reference without name (for array items and type aliases)
 * IMPORTANT: type must start with uppercase letter to avoid matching built-in type names
 * (e.g., "discriminated_union", "back_reference", "array", "string", etc.)
 * Without this check, a malformed built-in type silently falls through to this
 * catch-all schema, stripping all required fields and producing broken code.
 */
const TypeRefElementSchema = z.strictObject({
  type: TypeReferenceSchema,
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

/**
 * Discriminated union variant (define before use)
 */
const DiscriminatedUnionVariantSchema = z.strictObject({
  when: z.string().optional(), // Condition expression (e.g., "value >= 0xC0"), optional for fallback
  type: z.string(), // Type name to parse if condition matches
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

/**
 * Discriminator - either peek-based or field-based (mutually exclusive)
 */
const DiscriminatorSchema = z.union([
  // Peek-based: Read discriminator value at current position without consuming
  z.strictObject({
    peek: z.enum(["uint8", "uint16", "uint32"]).meta({
      description: "Type of integer to peek (read without consuming bytes)"
    }),
    endianness: EndiannessSchema.optional().meta({
      description: "Byte order for uint16/uint32 (required for multi-byte types)"
    }),
  }),
  // Field-based: Reference an earlier field's value
  z.strictObject({
    field: z.string().meta({
      description: "Name of earlier field to use as discriminator (supports dot notation like 'flags.type')"
    }),
  }),
]);

/**
 * Discriminated union element (without name - for type aliases)
 */
const DiscriminatedUnionElementSchema = z.strictObject({
  type: z.literal("discriminated_union").meta({
    description: "Field type (always 'discriminated_union')"
  }),
  discriminator: DiscriminatorSchema,
  variants: z.array(DiscriminatedUnionVariantSchema).min(1),
  byte_budget: z.strictObject({
    field: z.string()
  }).optional().meta({
    description: "Byte budget: limits variant decoding to the number of bytes specified by referenced field"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

/**
 * Choice element (without name - for array items)
 * Flat discriminated union where discriminator is a field within each variant type
 */
const ChoiceElementSchema = z.strictObject({
  type: z.literal("choice").meta({
    description: "Element type (always 'choice')"
  }),
  choices: z.array(z.strictObject({
    type: z.string().meta({
      description: "Name of the variant type"
    })
  })).min(2).meta({
    description: "List of possible types (must be at least 2)"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this choice"
  }),
});

/**
 * Choice field (with name - for sequence fields)
 * Flat discriminated union where discriminator is a field within each variant type
 */
const ChoiceFieldSchema = ChoiceElementSchema.extend({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
}).meta({
  title: "Choice",
  description: "Flat discriminated union where the first field of each variant type serves as the discriminator. Each variant must have a const value on its first field for auto-detection during decoding.",
  use_for: "Protocol sections with type tags, heterogeneous record types, tagged data blocks",
  wire_format: "Discriminator is peeked (read without consuming) to determine which variant type to decode. Each variant includes the discriminator field in its wire format.",
  notes: [
    "All variant types must have a first field with a const value (the discriminator)",
    "All variant discriminator fields must have the same name and type",
    "Discriminator values must be unique across all variants",
    "Unlike discriminated_union, choice auto-detects the discriminator from the variant type definitions"
  ],
  examples: [
    {
      name: "data",
      type: "choice",
      choices: [
        { type: "SparseFloor" },
        { type: "DenseFloor" }
      ]
    }
  ]
});

/**
 * Back reference element (without name - for type aliases)
 * Used for compression via backwards references (like DNS name compression)
 */
const BackReferenceElementSchema = z.strictObject({
  type: z.literal("back_reference").meta({
    description: "Type identifier (always 'back_reference')"
  }),
  storage: z.enum(["uint8", "uint16", "uint32"]).meta({
    description: "Integer type used to store the offset on the wire (uint8 = 1 byte, uint16 = 2 bytes, uint32 = 4 bytes)"
  }),
  offset_mask: z.string().regex(/^0x[0-9A-Fa-f]+$/, "Must be a valid hex mask (e.g., '0x3FFF')").meta({
    description: "Hex bitmask to extract offset bits from the storage integer (e.g., '0x3FFF' extracts lower 14 bits). Allows packing flags or type tags in unused bits."
  }),
  offset_from: z.enum(["message_start", "current_position"]).meta({
    description: "What the offset counts from. 'message_start' = position of the target in the message (from byte 0), 'current_position' = distance back from the end of the reference to the target"
  }),
  target_type: z.string().meta({
    description: "Name of the type to parse at the referenced offset location. When decoder jumps to the offset, it will decode this type."
  }),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte storage types (required for uint16/uint32, meaningless for uint8)"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this back reference field"
  }),
});

/**
 * Back reference field (with name - for struct fields)
 * Extends the element schema with a name field
 */
const BackReferenceFieldSchema = BackReferenceElementSchema.extend({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
}).meta({
  title: "Back Reference",
  description: "Backward reference to data at an earlier position in the message. Used for compression via backwards references (like DNS name compression).",
  use_for: "Message compression, duplicate data elimination, backwards references, deduplication",
  wire_format: "Storage integer with offset bits (extracted via mask). The offset is where the earlier data is in the message, or how far back it is (see offset_from).",

  code_generation: {
    typescript: {
      type: "T (resolved value)",
      notes: ["TypeScript uses resolved value, not pointer", "Encoder handles deduplication", "Type T depends on target_type field"]
    },
    go: {
      type: "T (resolved value)",
      notes: ["Go uses resolved value, not pointer", "Encoder handles deduplication", "Type T depends on target_type field"]
    },
    rust: {
      type: "T (resolved value)",
      notes: ["Rust uses resolved value, not pointer", "Encoder handles deduplication", "Type T depends on target_type field"]
    }
  },
  notes: [
    "offset_mask extracts offset bits (allows packing flags in unused bits)",
    "The encoder sets the two highest bits of the storage integer, except those in offset_mask, to mark a reference",
    "In a union that peeks and can also hold the target, the encoder writes a value in full if it was not written before, or at an offset that does not fit offset_mask",
    "Anywhere else only a reference can be read, so encoding such a value is an error. Declare a type of its own for such a reference",
    "The earlier value may be any field or array item, unless its length is in another field",
    "Cannot reference data that comes later (no forward references)",
    "Common in DNS (name compression) and other protocols with repeated data"
  ],
  examples: [
    {
      name: "domain_name_ref",
      type: "back_reference",
      storage: "uint16",
      offset_mask: "0x3FFF",
      offset_from: "message_start",
      target_type: "DomainName",
      endianness: "big_endian",
      description: "Compressed domain name (DNS-style)"
    }
  ]
});

/**
 * Alignment padding field
 * Inserts zero bytes to align the current position to a byte boundary
 */
const PaddingFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("padding").meta({
    description: "Field type (always 'padding')"
  }),
  align_to: z.number().int().min(1).meta({
    description: "Byte boundary to align to (must be power of 2: 2, 4, 8, etc.)"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).refine(
  (data) => {
    // Verify align_to is a power of 2
    return (data.align_to & (data.align_to - 1)) === 0;
  },
  {
    message: "align_to must be a power of 2 (1, 2, 4, 8, 16, ...)"
  }
).meta({
  title: "Alignment Padding",
  description: "Inserts zero bytes to align the current stream position to a byte boundary. Commonly used in binary formats like ELF, PE, PCF fonts, etc.",
  use_for: "Structure alignment, section padding, word-aligned access",
  wire_format: "0 to (align_to - 1) zero bytes, depending on current position",

  code_generation: {
    typescript: {
      type: "void (not represented in value)",
      notes: ["Padding is not stored in decoded value", "Automatically calculated during encoding"]
    },
    go: {
      type: "// not represented",
      notes: ["Padding is handled internally", "Not part of struct definition"]
    },
    rust: {
      type: "// not represented",
      notes: ["Padding is handled internally", "Not part of struct definition"]
    }
  },
  notes: [
    "Padding bytes are always zeros (0x00)",
    "Number of padding bytes = (align_to - (position % align_to)) % align_to",
    "If already aligned, zero bytes are inserted",
    "Common values: 2 (word), 4 (dword), 8 (qword), 16 (paragraph)"
  ],
  examples: [
    { name: "padding", type: "padding", align_to: 4, description: "Align to 4-byte boundary" },
    { name: "section_padding", type: "padding", align_to: 8, description: "Align to 8-byte boundary" }
  ]
});

/**
 * Array element schema (array without name - for nested arrays)
 */
const ArrayElementSchema = z.strictObject({
  type: z.literal("array").meta({
    description: "Field type (always 'array')"
  }),
  kind: ArrayKindSchema,
  get items() {
    return ElementTypeSchema; // Recursive reference
  },
  length: z.number().int().min(1).optional(),
  length_type: z.enum(["uint8", "uint16", "uint32", "uint64", "varlength"]).optional(),
  length_encoding: z.enum(["der", "leb128", "leb128_canonical", "ebml", "vlq"]).optional(), // For varlength length_type: encoding format
  item_length_type: z.enum(["uint8", "uint16", "uint32", "uint64"]).optional(), // For length_prefixed_items: per-item length prefix type
  length_field: z.string().optional(), // For field_referenced: field name to read length from (supports dot notation)
  count_expr: z.string().optional(), // For computed_count: expression to compute array length
  element_type_tag: z.number().int().min(0).max(15).optional(), // For packed_count: Thrift element type id (low nibble)
  terminator_value: z.number().int().optional(), // For signature_terminated: signature value to stop on
  terminator_type: z.enum(["uint8", "uint16", "uint32", "uint64"]).optional(), // For signature_terminated: type to peek for terminator
  terminator_endianness: EndiannessSchema.optional(), // For signature_terminated: endianness of terminator (required for uint16/uint32/uint64)
  variants: z.array(z.string()).optional(), // Optional: possible type names this could contain
  terminal_variants: z.array(z.string()).optional(), // Optional: variant types that terminate the array (no null terminator after)
  transform: z.enum(["delta"]).optional().meta({
    description: "Optional stateful wire transform applied to array elements. 'delta' stores value[i]-value[i-1] (accumulator starts at 0); logical values are absolute on both sides. The delta uses the item's own encoding (e.g. zigzag varlength handles negative deltas)."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).refine(
  (data) => {
    if (data.kind === "fixed") return data.length !== undefined;
    if (data.kind === "length_prefixed") return data.length_type !== undefined;
    if (data.kind === "length_prefixed_items") return data.length_type !== undefined && data.item_length_type !== undefined;
    if (data.kind === "field_referenced") return data.length_field !== undefined;
    if (data.kind === "signature_terminated") return data.terminator_value !== undefined && data.terminator_type !== undefined;
    if (data.kind === "variant_terminated") return data.terminal_variants !== undefined && data.terminal_variants.length > 0;
    if (data.kind === "computed_count") return data.count_expr !== undefined;
    if (data.kind === "packed_count") return data.element_type_tag !== undefined;
    return true;
  },
  {
    message: "Fixed arrays require 'length', length_prefixed arrays require 'length_type', length_prefixed_items arrays require 'length_type' and 'item_length_type', field_referenced arrays require 'length_field', signature_terminated arrays require 'terminator_value' and 'terminator_type', variant_terminated arrays require 'terminal_variants', computed_count arrays require 'count_expr', packed_count arrays require 'element_type_tag'",
  }
);

/**
 * String element schema (string without name - for array items)
 */
const StringElementSchema = z.strictObject({
  type: z.literal("string").meta({
    description: "Field type (always 'string')"
  }),
  kind: ArrayKindSchema,
  encoding: StringEncodingSchema.optional().default("utf8"),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte encodings (utf16). Overrides global config if specified."
  }),
  length: z.number().int().min(1).optional(), // For fixed length
  length_type: z.enum(["uint8", "uint16", "uint32", "uint64", "varlength"]).optional(), // For length_prefixed
  length_encoding: z.enum(["der", "leb128", "leb128_canonical", "ebml", "vlq"]).optional(), // For varlength length_type: encoding format
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).refine(
  (data) => {
    if (data.kind === "fixed") return data.length !== undefined;
    if (data.kind === "length_prefixed") return data.length_type !== undefined;
    return true;
  },
  {
    message: "Fixed strings require 'length', length_prefixed strings require 'length_type'",
  }
);

/**
 * Bytes element schema (raw byte array without name - for array items)
 * Sugar over array<uint8> without needing items: { type: "uint8" }
 */
const BytesElementSchema = z.strictObject({
  type: z.literal("bytes").meta({
    description: "Field type (always 'bytes')"
  }),
  kind: ArrayKindSchema,
  length: z.number().int().min(0).optional(),
  length_type: z.enum(["uint8", "uint16", "uint32", "uint64", "varlength"]).optional(),
  length_encoding: z.enum(["der", "leb128", "leb128_canonical", "ebml", "vlq"]).optional(),
  length_field: z.string().optional(),
  count_expr: z.string().optional(),
  terminator_value: z.number().int().optional(),
  terminator_type: z.enum(["uint8", "uint16", "uint32", "uint64"]).optional(),
  terminator_endianness: EndiannessSchema.optional(),
  terminal_variants: z.array(z.string()).optional(),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).refine(
  (data) => {
    if (data.kind === "fixed") return data.length !== undefined;
    if (data.kind === "length_prefixed") return data.length_type !== undefined;
    if (data.kind === "field_referenced") return data.length_field !== undefined;
    if (data.kind === "byte_length_prefixed") return data.length_type !== undefined;
    if (data.kind === "signature_terminated") return data.terminator_value !== undefined && data.terminator_type !== undefined;
    if (data.kind === "computed_count") return data.count_expr !== undefined;
    return true;
  },
  {
    message: "Fixed bytes require 'length', length_prefixed bytes require 'length_type', field_referenced bytes require 'length_field', byte_length_prefixed bytes require 'length_type', signature_terminated bytes require 'terminator_value' and 'terminator_type', computed_count bytes require 'count_expr'",
  }
);

/**
 * Element type union - all possible array element types
 * Note: Uses getter for recursive array elements (Zod 4 pattern)
 */
// Variable-length integer element (name-less form for use as an array item).
// Mirrors VarlengthFieldSchema without the required `name`.
const VarlengthElementSchema = z.strictObject({
  type: z.literal("varlength").meta({
    description: "Element type (always 'varlength')"
  }),
  encoding: VarlengthEncodingSchema.meta({
    description: "Variable-length encoding scheme (der, leb128, leb128_canonical, ebml, vlq, zigzag, leb128_signed)"
  }),
  max_bytes: z.number().int().min(1).max(10).optional().meta({
    description: "Maximum number of bytes for the encoded value"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this element"
  }),
});

const ElementTypeSchema: z.ZodType<any> = z.union([
  // Discriminated union for typed elements (includes nested arrays)
  z.discriminatedUnion("type", [
    BitElementSchema,
    SignedIntElementSchema,
    Uint8ElementSchema,
    BoolElementSchema,
    Uint16ElementSchema,
    Uint32ElementSchema,
    Uint64ElementSchema,
    Int8ElementSchema,
    Int16ElementSchema,
    Int32ElementSchema,
    Int64ElementSchema,
    Float32ElementSchema,
    Float64ElementSchema,
    VarlengthElementSchema, // Support varlength items (delta arrays, packed columns)
    OptionalElementSchema, // Support optional elements
    ArrayElementSchema, // Support nested arrays
    BytesElementSchema, // Support bytes (sugar for array<uint8>)
    StringElementSchema, // Support strings
    DiscriminatedUnionElementSchema, // Support discriminated unions
    ChoiceElementSchema, // Support choice (flat discriminated unions)
    BackReferenceElementSchema, // Support back references
  ]),
  // Type reference for user-defined types
  TypeRefElementSchema,
]);

/**
 * Array field (variable or fixed length)
 * Note: Uses getter for recursive 'items' reference (Zod 4 pattern)
 */
const ArrayFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("array").meta({
    description: "Field type (always 'array')"
  }),
  kind: ArrayKindSchema,
  get items() {
    return ElementTypeSchema; // Recursive: array of element types (no name required)
  },
  length: z.number().int().min(0).optional(), // For fixed arrays
  const: z.array(z.number()).optional().meta({
    description: "Constant array value for fixed arrays (e.g., magic byte signatures). Automatically written on encode and decoded into output."
  }),
  length_type: z.enum(["uint8", "uint16", "uint32", "uint64", "varlength"]).optional(), // For length_prefixed and byte_length_prefixed
  length_encoding: z.enum(["der", "leb128", "leb128_canonical", "ebml", "vlq"]).optional(), // For varlength length_type: encoding format
  item_length_type: z.enum(["uint8", "uint16", "uint32", "uint64"]).optional(), // For length_prefixed_items: per-item length prefix type
  length_field: z.string().optional(), // For field_referenced: field name to read item count from (supports dot notation like "flags.opcode")
  count_expr: z.string().optional(), // For computed_count: expression to compute array length (e.g., "(max - min + 1) * count")
  element_type_tag: z.number().int().min(0).max(15).optional(), // For packed_count: Thrift element type id (low nibble)
  terminator_value: z.number().int().optional(), // For signature_terminated: signature value to stop on
  terminator_type: z.enum(["uint8", "uint16", "uint32", "uint64"]).optional(), // For signature_terminated: type to peek for terminator
  terminator_endianness: EndiannessSchema.optional(), // For signature_terminated: endianness of terminator (required for uint16/uint32/uint64)
  variants: z.array(z.string()).optional(), // Optional: possible type names this could contain
  terminal_variants: z.array(z.string()).optional(), // Optional: variant types that terminate the array (no null terminator after)
  transform: z.enum(["delta"]).optional().meta({
    description: "Optional stateful wire transform applied to array elements. 'delta' stores value[i]-value[i-1] (accumulator starts at 0); logical values are absolute on both sides. The delta uses the item's own encoding (e.g. zigzag varlength handles negative deltas)."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).refine(
  (data) => {
    if (data.kind === "fixed") return data.length !== undefined;
    if (data.kind === "length_prefixed") return data.length_type !== undefined;
    if (data.kind === "length_prefixed_items") return data.length_type !== undefined && data.item_length_type !== undefined;
    if (data.kind === "field_referenced") return data.length_field !== undefined;
    if (data.kind === "byte_length_prefixed") return data.length_type !== undefined;
    if (data.kind === "signature_terminated") return data.terminator_value !== undefined && data.terminator_type !== undefined;
    if (data.kind === "variant_terminated") return data.terminal_variants !== undefined && data.terminal_variants.length > 0;
    if (data.kind === "computed_count") return data.count_expr !== undefined;
    if (data.kind === "packed_count") return data.element_type_tag !== undefined;
    return true;
  },
  {
    message: "Fixed arrays require 'length', length_prefixed arrays require 'length_type', length_prefixed_items arrays require 'length_type' and 'item_length_type', field_referenced arrays require 'length_field', byte_length_prefixed arrays require 'length_type', signature_terminated arrays require 'terminator_value' and 'terminator_type', variant_terminated arrays require 'terminal_variants', computed_count arrays require 'count_expr', packed_count arrays require 'element_type_tag'",
  }
).meta({
  title: "Array",
  description: "Collection of elements of the same type. Supports fixed-length, length-prefixed, byte-length-prefixed, field-referenced, and null-terminated arrays.",
  use_for: "Lists of items, message batches, repeated structures, variable-length data",
  wire_format: "Depends on kind: fixed (N items), length_prefixed (count + items), length_prefixed_items (count + per-item lengths + items), null_terminated (items + terminator), field_referenced (length from earlier field)",
  
  code_generation: {
    typescript: {
      type: "Array<T>",
      notes: ["JavaScript array", "Elements type T depends on items field"]
    },
    go: {
      type: "[]T",
      notes: ["Go slice", "Elements type T depends on items field"]
    },
    rust: {
      type: "Vec<T>",
      notes: ["Rust vector (heap-allocated)", "Elements type T depends on items field"]
    }
  },
  notes: [
    "length_prefixed is most common for variable-length arrays",
    "field_referenced takes its size from an earlier field. Encoders compute that field from the data, unless something else depends on it too",
    "null_terminated useful for variable-length lists with terminator value",
    "length_prefixed_items used when each item has individual length prefix (e.g., array of strings)"
  ],
  examples: [
    { name: "values", type: "array", kind: "fixed", items: { type: "uint32" }, length: 4 },
    { name: "items", type: "array", kind: "length_prefixed", items: { type: "uint64" }, length_type: "uint16" },
    { name: "data", type: "array", kind: "field_referenced", items: { type: "uint8" }, length_field: "data_length" }
  ]
});

/**
 * Bytes field (raw byte array - sugar for array<uint8>)
 * Same kind options as arrays, but items are implicitly uint8.
 */
const BytesFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("bytes").meta({
    description: "Field type (always 'bytes')"
  }),
  kind: ArrayKindSchema,
  length: z.number().int().min(0).optional(),
  length_type: z.enum(["uint8", "uint16", "uint32", "uint64", "varlength"]).optional(),
  length_encoding: z.enum(["der", "leb128", "leb128_canonical", "ebml", "vlq"]).optional(),
  length_field: z.string().optional(),
  count_expr: z.string().optional(),
  terminator_value: z.number().int().optional(),
  terminator_type: z.enum(["uint8", "uint16", "uint32", "uint64"]).optional(),
  terminator_endianness: EndiannessSchema.optional(),
  terminal_variants: z.array(z.string()).optional(),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).refine(
  (data) => {
    if (data.kind === "fixed") return data.length !== undefined;
    if (data.kind === "length_prefixed") return data.length_type !== undefined;
    if (data.kind === "field_referenced") return data.length_field !== undefined;
    if (data.kind === "byte_length_prefixed") return data.length_type !== undefined;
    if (data.kind === "signature_terminated") return data.terminator_value !== undefined && data.terminator_type !== undefined;
    if (data.kind === "computed_count") return data.count_expr !== undefined;
    return true;
  },
  {
    message: "Fixed bytes require 'length', length_prefixed bytes require 'length_type', field_referenced bytes require 'length_field', byte_length_prefixed bytes require 'length_type', signature_terminated bytes require 'terminator_value' and 'terminator_type', computed_count bytes require 'count_expr'",
  }
).meta({
  title: "Bytes",
  description: "Raw byte array. Sugar for array of uint8 — same wire format, simpler schema definition.",
  use_for: "Raw binary data, payloads, hashes, signatures, reserved bytes, binary blobs",
  wire_format: "Depends on kind: fixed (N bytes), length_prefixed (length + bytes), field_referenced (length from earlier field)",

  code_generation: {
    typescript: {
      type: "number[]",
      notes: ["JavaScript number array", "Each element is 0-255"]
    },
    go: {
      type: "[]byte",
      notes: ["Go byte slice"]
    },
    rust: {
      type: "Vec<u8>",
      notes: ["Rust byte vector"]
    }
  },
  examples: [
    { name: "hash", type: "bytes", kind: "fixed", length: 32 },
    { name: "payload", type: "bytes", kind: "length_prefixed", length_type: "uint16" },
    { name: "data", type: "bytes", kind: "field_referenced", length_field: "data_length" }
  ]
});

/**
 * String field (variable or fixed length)
 */
// Base string field properties shared by all kinds
const StringFieldBaseSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("string").meta({
    description: "Field type (always 'string')"
  }),
  encoding: StringEncodingSchema.optional().default("utf8"),
  endianness: EndiannessSchema.optional().meta({
    description: "Byte order for multi-byte encodings (utf16). Overrides global config if specified."
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

// Discriminated union for string field kinds
const StringFieldSchema = z.discriminatedUnion("kind", [
  // Fixed-length string
  StringFieldBaseSchema.extend({
    kind: z.literal("fixed"),
    length: z.number().int().min(1),
    const: z.string().optional(),
  }),

  // Length-prefixed string (encoder writes length automatically)
  StringFieldBaseSchema.extend({
    kind: z.literal("length_prefixed"),
    length_type: z.enum(["uint8", "uint16", "uint32", "uint64", "varlength"]),
    length_encoding: z.enum(["der", "leb128", "leb128_canonical", "ebml", "vlq"]).optional(), // For varlength length_type: encoding format
  }),

  // Field-referenced string (length comes from another field)
  StringFieldBaseSchema.extend({
    kind: z.literal("field_referenced"),
    length_field: z.string(),
  }),

  // Null-terminated string
  StringFieldBaseSchema.extend({
    kind: z.literal("null_terminated"),
  }),
]).meta({
  title: "String",
  description: "Variable or fixed-length text field with UTF-8 or ASCII encoding. Can be length-prefixed, fixed-length, or null-terminated.",
  use_for: "Usernames, messages, labels, text data, identifiers",
  wire_format: "Depends on kind: length-prefixed (length prefix + bytes), fixed (N bytes), or null-terminated (bytes + 0x00)",
  
  code_generation: {
    typescript: {
      type: "string",
      notes: ["JavaScript string type", "Automatically handles UTF-8 encoding"]
    },
    go: {
      type: "string",
      notes: ["Native Go string type", "UTF-8 by default"]
    },
    rust: {
      type: "String",
      notes: ["Rust String type (heap-allocated)", "Always UTF-8"]
    }
  },
  notes: [
    "Length-prefixed is most common for variable-length strings",
    "Fixed-length strings are padded/truncated to exact size",
    "Fixed-length strings support **const** for constant identifiers (e.g., RIFF chunk IDs). Const value byte length must not exceed the fixed length.",
    "Null-terminated strings read until 0x00 byte"
  ],
  examples: [
    { name: "nickname", type: "string", kind: "length_prefixed", length_type: "uint8" },
    { name: "username", type: "string", kind: "length_prefixed", length_type: "uint16", encoding: "utf8" },
    { name: "code", type: "string", kind: "fixed", length: 8, encoding: "ascii" },
    { name: "chunk_id", type: "string", kind: "fixed", length: 4, encoding: "ascii", const: "SIZE" }
  ]
});

/**
 * Discriminated union field
 * Choose type variant based on discriminator value (peek or field-based)
 */
const DiscriminatedUnionFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("discriminated_union").meta({
    description: "Field type (always 'discriminated_union')"
  }),
  discriminator: DiscriminatorSchema,
  variants: z.array(DiscriminatedUnionVariantSchema).min(1),
  byte_budget: z.strictObject({
    field: z.string()
  }).optional().meta({
    description: "Byte budget: limits variant decoding to the number of bytes specified by referenced field"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "Discriminated Union",
  description: "Type that can be one of several variants, chosen based on a discriminator value. Supports peek-based (read ahead) or field-based (reference earlier field) discrimination.",
  use_for: "Protocol messages, polymorphic data, variant types, message envelopes",
  wire_format: "Discriminator determines which variant type to parse. No additional type tag on wire (discriminator serves this purpose).",
  
  code_generation: {
    typescript: {
      type: "V1 | V2 | ...",
      notes: ["TypeScript union of variant types", "Requires type guards for access", "Variant types depend on variants array"]
    },
    go: {
      type: "interface{} (with type assertion)",
      notes: ["Go interface with concrete variant types", "Type assertion required for access", "Variant types depend on variants array"]
    },
    rust: {
      type: "enum { V1(...), V2(...), ... }",
      notes: ["Rust enum with named variants", "Pattern matching for access", "Variant types depend on variants array"]
    }
  },
  notes: [
    "Peek-based: Reads discriminator without consuming bytes (useful for tag-first protocols)",
    "Field-based: Uses value from earlier field (useful for header-based protocols)",
    "Each variant has a **when** condition (e.g., `value == 0x01`) that determines if it matches",
    "Conditions support **string literals** (e.g., `value == 'SIZE'`) for matching ASCII chunk IDs",
    "The last variant may omit **when** to act as a **fallback/default** for unrecognized discriminator values",
    "**byte_budget**: Limits variant decoding to N bytes from a referenced numeric field. The variant cannot read past them, and decoding goes on behind them even if it does not use them all. Essential for RIFF/IFF-style chunk formats.",
    "byte_budget pairs naturally with **eof_terminated** arrays in fallback variants — such an array ends where the budget does",
    "Encoders compute the field that byte_budget names from the encoded variant, unless something else depends on it too"
  ],
  examples: [
    {
      name: "message",
      type: "discriminated_union",
      discriminator: { peek: "uint8" },
      variants: [
        { when: "value == 0x01", type: "QueryMessage" },
        { when: "value == 0x02", type: "ResponseMessage" }
      ]
    },
    {
      name: "content",
      type: "discriminated_union",
      discriminator: { field: "chunk_id" },
      byte_budget: { field: "content_size" },
      variants: [
        { when: "value == 'SIZE'", type: "SizeData" },
        { type: "RawBytes" }
      ]
    }
  ]
});

/**
 * Bitfield container (pack multiple bit-level fields)
 */
const BitfieldFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: z.literal("bitfield").meta({
    description: "Field type (always 'bitfield')"  
  }),
  size: z.number().int().min(1), // Total bits
  bit_order: BitOrderSchema.optional(), // Override global
  fields: z.array(z.strictObject({
    name: z.string().meta({
      description: "Field name"
    }),
    offset: z.number().int().min(0), // Bit offset within bitfield
    size: z.number().int().min(1),   // Bits used
    description: z.string().optional().meta({
      description: "Human-readable description of this field"
    }),
  })),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "Bitfield",
  description: "Container for packing multiple bit-level fields into a compact byte-aligned structure. Allows precise bit-level control.",
  use_for: "Flags, compact headers, protocol opcodes, bit-packed data",
  wire_format: "Packed bits stored in bytes (size determines total bytes). Bit order (MSB/LSB first) determined by config.",
  
  code_generation: {
    typescript: {
      type: "object with number fields",
      notes: ["TypeScript object with numeric properties", "Each field is a number", "Bit manipulation handled by encoder/decoder"]
    },
    go: {
      type: "struct with uintN fields",
      notes: ["Go struct with appropriate uint types", "Bit manipulation handled by encoder/decoder"]
    },
    rust: {
      type: "struct with uN fields",
      notes: ["Rust struct with appropriate uint types", "Bit manipulation handled by encoder/decoder"]
    }
  },
  notes: [
    "Size must be multiple of 8 for byte alignment",
    "Field offsets specify bit position within the bitfield",
    "Bit order (MSB first vs LSB first) affects how bits are numbered"
  ],
  examples: [
    {
      name: "flags",
      type: "bitfield",
      size: 8,
      
    }
  ]
});

/**
 * Reference to another type (for composition)
 * Note: This MUST be last in the FieldSchema union to avoid matching built-in types
 */
const TypeRefFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  conditional: ConditionSchema,
  type: TypeReferenceSchema,
  computed: ComputedFieldSchema.optional().meta({
    description: "Marks this field as automatically computed. The type must be a named number, like `Length: { type: \"uint16\" }`"
  }),
  variants: z.array(z.string()).optional().meta({
    description: "For the documentation: names of the types that can be found here"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});

/**
 * The entry of the type reference about `conditional`, which every field schema has
 * as `ConditionSchema`.
 */
const ConditionalFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  type: z.string(),
  conditional: ConditionSchema.unwrap(),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).meta({
  title: "Conditional Field",
  description: "Field that is only present on the wire if a condition evaluates to true. Condition references earlier fields.",
  use_for: "Protocol extensions, optional sections, feature-flagged data",
  wire_format: "Field is only encoded/decoded if condition is true. No presence indicator on wire.",
  
  code_generation: {
    typescript: {
      type: "T | undefined",
      notes: ["TypeScript union with undefined", "Undefined if condition false", "Type T depends on type field"]
    },
    go: {
      type: "*T or separate bool",
      notes: ["Go pointer (nil if absent) or separate present flag", "Type T depends on type field"]
    },
    rust: {
      type: "Option<T>",
      notes: ["Rust Option enum", "None if condition false", "Type T depends on type field"]
    }
  },
  notes: [
    "Condition is evaluated during encoding/decoding",
    "Supports dot notation for nested field access (e.g., 'header.flags.extended')",
    "Unlike optional type, no presence indicator is stored on wire"
  ],
  examples: [
    {
      name: "extended_data",
      type: "uint32",
      conditional: "flags.has_extended == 1"
    },
    {
      name: "metadata",
      type: "Metadata",
      conditional: "version >= 2"
    }
  ]
});

/**
 * Every built-in field type, as a zod union.
 *
 * Named (rather than inlined into `FieldSchema`) so the
 * `BUILTIN_FIELD_TYPES` list in `field-types.js` can be checked against it.
 * The generators dispatch on that list, and a keyword present here but missing
 * there falls into a generator's type-reference path, where it is silently
 * turned into a bogus identifier instead of being rejected.
 */
export const BuiltinFieldSchema = z.union([
  BitFieldSchema,
  SignedIntFieldSchema,
  Uint8FieldSchema,
  BoolFieldSchema,
  Uint16FieldSchema,
  Uint32FieldSchema,
  Uint64FieldSchema,
  Int8FieldSchema,
  Int16FieldSchema,
  Int32FieldSchema,
  Int64FieldSchema,
  VarlengthFieldSchema,
  Float32FieldSchema,
  Float64FieldSchema,
  OptionalFieldSchema,
  ArrayFieldSchema,
  BytesFieldSchema,
  StringFieldSchema,
  BitfieldFieldSchema,
  DiscriminatedUnionFieldSchema,
  ChoiceFieldSchema,
  BackReferenceFieldSchema,
  PaddingFieldSchema,
  CompressedFieldSchema,
]);

/**
 * A field of any type: a built-in one, or else a reference to a user-defined one.
 */
export const FieldSchema: z.ZodType<any> = z.union([BuiltinFieldSchema, TypeRefFieldSchema]);
export type Field = z.infer<typeof FieldSchema>;

/** The kinds of field that have metadata, for the type reference. */
export const DocumentedFieldSchema = z.union([ConditionalFieldSchema, BuiltinFieldSchema]);

// ============================================================================
// Built-in field type list ↔ schema consistency
// ============================================================================

/**
 * The `type` literals actually accepted by the built-in field schemas above.
 *
 * Note this cannot be read off `Field`: one arm is `TypeRefFieldSchema`,
 * whose `type` is `z.string()` (the uppercase-initial rule is a runtime
 * `refine`, invisible to the type system). That `string` swallows every literal
 * when unioned, which is exactly why generators cannot switch exhaustively on a
 * raw field type and must call `isBuiltinFieldType` first.
 */
type ZodBuiltinFieldType = Extract<
  z.infer<typeof BuiltinFieldSchema>,
  { type: string }
>["type"];

/**
 * Compile-time proof that `BUILTIN_FIELD_TYPES` and the zod arms describe the
 * same set. If either grows a keyword the other lacks, one of these two
 * assignments stops typechecking and names the offender in the error.
 *
 * Without this, adding a field type is a two-file change with no reminder for
 * the second file — and forgetting the list half is precisely what routes a new
 * keyword into every generator's type-reference path.
 */
type MissingFromList = Exclude<ZodBuiltinFieldType, BuiltinFieldType>;
type MissingFromZodSchema = Exclude<BuiltinFieldType, ZodBuiltinFieldType>;

const _assertListCoversSchema: MissingFromList extends never ? true : MissingFromList = true;
const _assertSchemaCoversList: MissingFromZodSchema extends never
  ? true
  : MissingFromZodSchema = true;
void _assertListCoversSchema;
void _assertSchemaCoversList;

// ============================================================================
// Type Definitions
// ============================================================================

/**
 * Inline discriminated union for instance types
 * Allows instances to have their type determined by a discriminator
 * (useful when type info is in the header, but data is at an offset)
 */
const InlineDiscriminatedUnionSchema = z.strictObject({
  discriminator: DiscriminatorSchema.meta({
    description: "How to determine which variant to use (peek at data or reference earlier field)"
  }),
  variants: z.array(DiscriminatedUnionVariantSchema).min(1).meta({
    description: "List of possible types with conditions"
  }),
  byte_budget: z.strictObject({
    field: z.string()
  }).optional().meta({
    description: "Byte budget: limits variant decoding to the number of bytes specified by referenced field"
  }),
});

/**
 * Position field (lazy-evaluated, accessed via getter)
 * Used for random-access/seekable parsing (ZIP, ELF, databases, etc.)
 */
const PositionFieldSchema = z.strictObject({
  name: z.string().meta({
    description: "Field name"
  }),
  type: z.union([
    z.string(), // Simple type reference
    InlineDiscriminatedUnionSchema // Inline discriminated union (type determined by discriminator)
  ]).meta({
    description: "Type to decode at position. Can be a type name (string) or an inline discriminated union with discriminator and variants."
  }),
  position: z.union([
    z.number().int(),  // Absolute offset (positive) or offset from EOF (negative)
    z.string()   // Field reference (e.g., "header.offset")
  ]).meta({
    description: "Position to seek to before decoding. Number (positive=absolute offset, negative=from EOF), or field reference: a field of the same type (e.g., 'header.data_offset') or, with '_root.' in front, of the type that the decode started with"
  }),
  size: z.union([
    z.number().int().min(0),  // Fixed size
    z.string()   // Field reference
  ]).optional().meta({
    description: "Optional size hint for the data at this position"
  }),
  alignment: z.number().int().positive().optional().meta({
    description: "Required alignment in bytes (must be power of 2). Position will be validated: position % alignment == 0"
  }),
  notes: NotesSchema,
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
}).refine(
  (data) => {
    // If alignment is specified, verify it's a power of 2
    if (data.alignment !== undefined) {
      const isPowerOfTwo = (data.alignment & (data.alignment - 1)) === 0;
      return isPowerOfTwo;
    }
    return true;
  },
  {
    message: "Alignment must be a power of 2 (1, 2, 4, 8, 16, ...)"
  }
).meta({
  title: "Position Field (Instance)",
  description: "Lazy-evaluated field at an absolute or relative position in the file. Used for random-access formats like ZIP, ELF, databases. Only evaluated when accessed.",
  use_for: "ZIP central directory, ELF section headers, database indexes, table-of-contents structures",
  wire_format: "No bytes on wire for the field itself - position indicates where to seek and parse the target type",

  code_generation: {
    typescript: {
      type: "get accessor returning T",
      notes: [
        "TypeScript getter that parses on first access",
        "Cached after first read",
        "Type T depends on type field"
      ]
    },
    go: {
      type: "method returning (*T, error)",
      notes: [
        "Go method with sync.Once for thread-safe lazy init",
        "Cached after first call",
        "Type T depends on type field"
      ]
    }
  },
  notes: [
    "Position can be negative (from EOF): -22 means last 22 bytes",
    "Position can reference earlier field: 'header.offset', or '_root.header.offset' in the message around the type",
    "Alignment is validated at runtime: position % alignment == 0",
    "Size is optional hint for memory allocation"
  ],
  examples: [
    {
      name: "footer",
      type: "Footer",
      position: -22,
      size: 22,
      description: "Footer at end of file"
    },
    {
      name: "data",
      type: "DataBlock",
      position: "header.data_offset",
      alignment: 4,
      description: "Data block at offset from header"
    }
  ]
});

/**
 * Composite type with sequence of fields
 *
 * A composite type represents an ordered sequence of types on the wire.
 */
const CompositeTypeSchema = z.strictObject({
  sequence: z.array(FieldSchema),
  instances: z.array(PositionFieldSchema).optional().meta({
    description: "Position-based fields (lazy-evaluated when accessed). Requires seekable input."
  }),
  notes: NotesSchema,
  description: z.string().optional(),
});

/**
 * Enum type - named integer values
 *
 * An enum maps variant names to integer values, backed by a fixed-width unsigned integer
 * representation (repr). On the wire, the enum is just its repr integer. In generated code,
 * it becomes a proper language-native enum (TypeScript enum, Go typed const, Rust #[repr] enum).
 *
 * This is different from the `choice` type (tagged unions for polymorphic structs with payloads).
 * Enums are simple named integer values with no payload.
 */
const EnumTypeSchema = z.strictObject({
  type: z.literal("enum"),
  repr: z.enum(["uint8", "uint16", "uint32"]),
  variants: z.record(z.string(), z.number().int().min(0)),
  notes: NotesSchema,
  description: z.string().optional(),
});

/**
 * Check if a type definition is an enum type
 */
export function isEnumType(typeDef: any): boolean {
  return typeDef && typeof typeDef === 'object' && typeDef.type === 'enum' && 'variants' in typeDef;
}

/**
 * Type definition - composite, enum, or type alias
 *
 * A type can be:
 * 1. Composite type: Has a 'sequence' of named types that appear in order on the wire
 *    Example: AuthRequest is a sequence of [String nickname, String password]
 *
 * 2. Enum type: Has 'type: "enum"' with named integer variants
 *    Example: Direction has variants North=0, East=1, South=2, West=3
 *
 * 3. Type alias: Directly references a type/primitive without wrapping
 *    Example: String IS a length-prefixed array of uint8, not a struct containing one
 *
 * This distinction clarifies that binary schemas represent wire format (ordered byte sequences),
 * not TypeScript structure (nested objects).
 */
export const TypeDefSchema = z.union([
  CompositeTypeSchema,
  EnumTypeSchema,
  // Type alias - any element type (primitive, array, etc)
  ElementTypeSchema,
]);
export type TypeDef = z.infer<typeof TypeDefSchema>;

// ============================================================================
// Protocol Definition (Optional - for protocol schemas with headers)
// ============================================================================

/**
 * Protocol message group (for documentation)
 */
const MessageGroupSchema = z.strictObject({
  name: z.string(), // Group name (e.g., "Authentication", "Messaging")
  messages: z.array(z.union([z.string(), z.number()])).transform((values, ctx) => {
    const normalized: string[] = [];
    values.forEach((value, index) => {
      try {
        normalized.push(normalizeMessageCode(value as string | number));
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index],
          message: err instanceof Error ? err.message : "Invalid message code value",
        });
      }
    });
    return normalized;
  }), // Message codes in this group (normalized to hex)
  description: z.string().optional().meta({
    description: "Human-readable description of this field"
  }),
});
export type MessageGroup = z.infer<typeof MessageGroupSchema>;

/**
 * Protocol constant definition
 */
const ProtocolConstantSchema = z.strictObject({
  value: z.union([z.number(), z.string()]), // Constant value
  description: z.string(), // Description
  type: z.string().optional(), // Optional: Associated type
});
export type ProtocolConstant = z.infer<typeof ProtocolConstantSchema>;

/**
 * Protocol message definition
 */
const ProtocolMessageSchema = z.strictObject({
  code: z.union([z.string(), z.number()]).transform((value, ctx) => {
    try {
      return normalizeMessageCode(value as string | number);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : "Invalid message code value",
      });
      return z.NEVER;
    }
  }), // Message type code (normalized hex string, e.g., "0x00")
  name: z.string(), // Human-readable name (e.g., "Query", "Response")
  direction: z.enum(["client_to_server", "server_to_client", "bidirectional"]).optional(), // Message direction
  payload_type: z.string(), // Type name from schema.types
  description: z.string().optional(), // Short description
  notes: z.union([z.string(), z.array(z.string())]).optional(), // Longer notes about usage
  example: z.strictObject({
    description: z.string(),
    bytes: z.array(z.number()),
    decoded: z.any().optional(), // The decoded value
  }).optional(), // Wire format example
  since: z.string().optional(), // Protocol version when added
  deprecated: z.string().optional(), // Protocol version when deprecated
});
export type ProtocolMessage = z.infer<typeof ProtocolMessageSchema>;

/**
 * Protocol definition (optional field for schemas representing protocols with headers)
 */
const ProtocolDefinitionSchema = z.strictObject({
  name: z.string(), // Protocol name (e.g., "DNS", "SuperChat")
  version: z.string(), // Protocol version (e.g., "1.0", "2.1")
  description: z.string().optional(), // Overview/description
  header: z.string(), // Type name of the header (e.g., "DnsHeader")
  header_size_field: z.string().optional(), // Name of header field containing payload size
  header_example: z.strictObject({
    decoded: z.any(), // Decoded header values
  }).optional(), // Example header values for docs
  discriminator: z.string(), // Field in header that determines message type (supports dot notation for bitfields)
  field_descriptions: z.record(z.string(), z.string()).optional(), // Type.field -> description
  messages: z.array(ProtocolMessageSchema).min(1),
  message_groups: z.array(MessageGroupSchema).optional(), // Group messages into categories
  constants: z.record(z.string(), ProtocolConstantSchema).optional(), // Protocol constants/enums
  notes: z.array(z.string()).optional(), // General protocol notes
  frame_type_name: z.string().optional(), // Custom name for generated Frame type (default: "Frame")
  message_code_type_name: z.string().optional(), // Custom name for generated MessageCode enum (default: "MessageCode")
});
export type ProtocolDefinition = z.infer<typeof ProtocolDefinitionSchema>;

// ============================================================================
// Complete Binary Schema
// ============================================================================

/**
 * Helper function to get variants from a discriminated union type
 */
function getDiscriminatedUnionVariants(typeDef: any): string[] {
  if (typeDef && typeDef.type === "discriminated_union" && typeDef.variants) {
    return typeDef.variants.map((v: any) => v.type);
  }
  return [];
}

/**
 * Helper function to validate terminal_variants references
 */
function validateTerminalVariants(schema: any): { valid: boolean; error?: string } {
  // Walk through all types and find arrays with terminal_variants
  for (const [typeName, typeDef] of Object.entries(schema.types)) {
    // Check if this is an array type (either top-level or nested in sequence)
    const checkArray = (arrayDef: any, path: string) => {
      if (!arrayDef || arrayDef.type !== "array" || !arrayDef.terminal_variants) {
        return { valid: true };
      }

      // terminal_variants only makes sense for null_terminated or variant_terminated arrays
      if (arrayDef.kind !== "null_terminated" && arrayDef.kind !== "variant_terminated") {
        return {
          valid: false,
          error: `${path}: terminal_variants can only be used with null_terminated or variant_terminated arrays (current kind: ${arrayDef.kind})`
        };
      }

      // Get the items type
      const itemsType = arrayDef.items;
      if (!itemsType) {
        return {
          valid: false,
          error: `${path}: Array has terminal_variants but no items type defined`
        };
      }

      // If items is a type reference (string), resolve it
      let itemsTypeDef = itemsType;
      if (typeof itemsType === "string" || (itemsType.type && typeof itemsType.type === "string" && !["array", "discriminated_union", "back_reference"].includes(itemsType.type))) {
        const refTypeName = typeof itemsType === "string" ? itemsType : itemsType.type;
        itemsTypeDef = schema.types[refTypeName];
        if (!itemsTypeDef) {
          return {
            valid: false,
            error: `${path}: Array items type '${refTypeName}' not found in schema`
          };
        }
      }

      // Items must be a discriminated union to have variants
      if (itemsTypeDef.type !== "discriminated_union") {
        return {
          valid: false,
          error: `${path}: terminal_variants requires items to be a discriminated_union (current type: ${itemsTypeDef.type || "type reference"})`
        };
      }

      // Get available variant types
      const availableVariants = getDiscriminatedUnionVariants(itemsTypeDef);
      if (availableVariants.length === 0) {
        return {
          valid: false,
          error: `${path}: Items discriminated union has no variants defined`
        };
      }

      // Check each terminal_variant is actually a valid variant type
      for (const terminalVariant of arrayDef.terminal_variants) {
        if (!availableVariants.includes(terminalVariant)) {
          return {
            valid: false,
            error: `${path}: terminal_variant '${terminalVariant}' is not a valid variant of items type (available variants: ${availableVariants.join(", ")})`
          };
        }
      }

      return { valid: true };
    };

    // Check if typeDef is itself an array
    const result = checkArray(typeDef, `Type '${typeName}'`);
    if (!result.valid) {
      return result;
    }

    // Check sequence for array fields
    const fields = (typeDef as any).sequence;
    if (Array.isArray(fields)) {
      for (const field of fields) {
        if (field.type === "array") {
          const result = checkArray(field, `Type '${typeName}', field '${field.name}'`);
          if (!result.valid) {
            return result;
          }
        }
      }
    }
  }

  return { valid: true };
}

/**
 * Schema metadata - title, description, version for documentation
 */
export const MetaSchema = z.strictObject({
  title: z.string().optional().meta({
    description: "Human-readable title for the schema (e.g., 'PNG Image Format')"
  }),
  description: z.string().optional().meta({
    description: "Brief description of what this schema defines"
  }),
  version: z.string().optional().meta({
    description: "Version string (e.g., '1.0', 'RFC 2083')"
  }),
});
export type Meta = z.infer<typeof MetaSchema>;

/**
 * Complete binary schema definition
 *
 * A schema can be either:
 * 1. Types-only schema: Just type definitions for standalone encoding/decoding
 * 2. Protocol schema: Type definitions + protocol header and message definitions
 *
 * The optional 'protocol' field determines the mode:
 * - Without 'protocol': Validate field references within each type only
 * - With 'protocol': Allow field references to header fields from payload types
 */
export const BinarySchemaSchema = z.strictObject({
  $schema: z.string().optional().meta({ description: "JSON Schema that editors check this file with" }),
  meta: MetaSchema.optional(), // Optional: schema metadata for documentation
  config: ConfigSchema,
  types: z.record(z.string().regex(/^[A-Z]/, {
    message: "User-defined types must start with an uppercase letter (e.g., 'String', 'MyType'). This prevents conflicts with built-in types like 'string', 'uint8', 'array', etc.",
  }), TypeDefSchema), // Map of type name → definition
  protocol: ProtocolDefinitionSchema.optional(), // Optional: protocol header and messages
}).refine(
  (schema) => {
    // Validate terminal_variants references
    const result = validateTerminalVariants(schema);
    return result.valid;
  },
  {
    message: "Invalid terminal_variants configuration (check terminal_variant references)"
  }
);
export type BinarySchema = z.infer<typeof BinarySchemaSchema>;

/**
 * Alias for BinarySchema - supports both types-only and protocol schemas
 */
export type Schema = BinarySchema;

/**
 * Helper function to define a schema with type checking
 */
export function defineBinarySchema(schema: BinarySchema): BinarySchema {
  return BinarySchemaSchema.parse(schema);
}
