// ABOUTME: Generates Rust encoder/decoder code from BinSchema definitions
// ABOUTME: Produces byte-for-byte compatible code with TypeScript and Go runtimes

import { type BinarySchema, type Field, type Endianness, isEnumType, isSignedVarlengthEncoding } from "../schema/binary-schema.js";
import { assertNever, isBuiltinFieldType } from "../schema/field-types.js";

/**
 * Emit the encoder call for a varlength field. Signed encodings (zigzag,
 * leb128_signed) use the i64 `write_varlength_signed` dispatch; everything else
 * uses the u64 `write_varlength`.
 */
function emitRustVarlengthWrite(indent: string, valueExpr: string, encoding: string): string {
  const method = isSignedVarlengthEncoding(encoding) ? "write_varlength_signed" : "write_varlength";
  return `${indent}encoder.${method}(${valueExpr}, "${encoding}")?;`;
}

/** Emit the decoder call for a varlength field (signed-aware). */
function emitRustVarlengthRead(indent: string, varName: string, encoding: string): string {
  const method = isSignedVarlengthEncoding(encoding) ? "read_varlength_signed" : "read_varlength";
  return `${indent}let ${varName} = decoder.${method}("${encoding}")?;`;
}
import { monomorphizeTemplates } from "../schema/monomorphize.js";

/**
 * Options for Rust code generation
 */
export interface RustGeneratorOptions {
  crateName?: string; // default: "binschema_runtime"
}

/**
 * Generated Rust code result
 */
export interface GeneratedRustCode {
  code: string;
  typeName: string;
}

// ===== Inline encoders used by variant-arm inliners =====

/**
 * Generate inline encode lines for a `bytes` field at the given accessor.
 * Mirrors the regular `generateEncodeField` path (which transforms `bytes`
 * into `array<uint8>` and delegates to the array encoder) by synthesizing the
 * same array shape and forwarding to `generateInlineArrayEncode`. That path
 * handles every `kind`, picks the correct Rust cast type (`u8`/`u16`/`u32`/
 * `u64`), and threads the schema's endianness through `emitEncoderWrite` —
 * the hand-rolled version this replaces hardcoded `Endianness::BigEndian` and
 * emitted `as uint32` (not a Rust type), corrupting any non-uint8 length
 * prefix on bytes-in-variant-arm.
 */
function generateInlineBytesEncode(
  field: any,
  accessor: string,
  indent: string,
  endianness: string,
  rustEndianness: string,
  schema: BinarySchema | undefined,
): string[] {
  const synthetic = { ...field, type: "array", items: { type: "uint8" } };
  return generateInlineArrayEncode(synthetic, accessor, indent, endianness, rustEndianness, schema);
}

/**
 * Generate inline encode lines for an `array<T>` field at the given accessor.
 * Mirrors `generateInlineBytesEncode`: emits the length prefix per `kind`,
 * then iterates and delegates each item to `generateEncodeArrayItem` so we
 * pick up every primitive (uint*, int*, float*, bool, …) and named-type case
 * for free instead of reinventing the per-item-type switch in two places.
 *
 * Used by the discriminated_union and choice variant-arm inliners.
 */
function generateInlineArrayEncode(
  field: any,
  accessor: string,
  indent: string,
  endianness: string,
  rustEndianness: string,
  schema: BinarySchema | undefined,
): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const items = field.items;
  if (!items) return lines;

  // Length-prefix emission (mirrors the regular array path).
  if (kind === "length_prefixed") {
    lines.push(`${indent}${emitLengthPrefixWrite(field, `${accessor}.len()`, rustEndianness, false)}`);
  }
  // Other kinds (fixed / eof_terminated / signature_terminated) need no prefix.

  // Item iteration — delegate body to the shared array-item encoder so every
  // primitive type is covered. The synthetic Field gives the helper just the
  // shape it needs (type + any sub-fields like array items / kind).
  const itemField: Field = { name: "", type: items.type, ...(items as any) } as Field;
  lines.push(`${indent}for item in &${accessor} {`);
  const itemLines = generateEncodeArrayItem(itemField, "item", endianness, `${indent}    `, schema);
  lines.push(...itemLines);
  lines.push(`${indent}}`);

  return lines;
}


// ===== Byte-Alignment Analysis & Helpers =====

/**
 * Returns the fixed bit width for primitive/bit types, or null for variable-size types.
 * Variable-size types (string, array, varlength, named types) are byte-aligned and
 * preserve whatever alignment was present before them.
 */
function primitiveFieldBitWidth(field: Field | any): number | null {
  switch (field.type) {
    case "uint8": case "int8": case "bool": return 8;
    case "uint16": case "int16": return 16;
    case "uint32": case "int32": case "float32": return 32;
    case "uint64": case "int64": case "float64": return 64;
    case "bit": return (field as any).size || 1;
    case "int": return (field as any).size || 8;
    case "bitfield": {
      const subFields = (field as any).fields;
      if (subFields && Array.isArray(subFields)) {
        let total = 0;
        for (const sf of subFields) total += (sf as any).size || 1;
        return total;
      }
      return (field as any).size || 8;
    }
    default:
      return null; // Variable-size, named type, or complex type
  }
}

/**
 * Compute per-field byte-alignment for a sequence of fields.
 * Returns a boolean[] where each entry indicates whether the corresponding
 * field starts at a byte-aligned position in the stream.
 *
 * Tracking: maintains cumulative bitOffset. Fixed-bit fields add their width.
 * Variable-size byte-aligned fields (string, array, varlength, named types)
 * preserve alignment. Conditional/optional fields with non-byte-aligned inner
 * types set bitOffset to unknown (-1, treated as not byte-aligned).
 */
function computeFieldAlignments(fields: Field[]): boolean[] {
  const result: boolean[] = [];
  let bitOffset = 0; // -1 = unknown alignment

  for (const field of fields) {
    // Record whether this field starts at a byte-aligned position
    result.push(bitOffset >= 0 && bitOffset % 8 === 0);

    if (bitOffset < 0 || !field.type) continue;

    // Conditional fields: if inner type is not byte-aligned, alignment becomes unknown
    const fieldAny = field as any;
    if (isFieldConditional(field) || fieldAny.optional) {
      const width = primitiveFieldBitWidth(field);
      if (width !== null && width % 8 !== 0) {
        bitOffset = -1;
      }
      // For optional fields, presence indicator adds 1 or 8 bits
      if (fieldAny.optional && bitOffset >= 0) {
        const presenceType = fieldAny.presence || "uint8";
        bitOffset += presenceType === "bit" ? 1 : 8;
      }
      continue;
    }

    const width = primitiveFieldBitWidth(field);
    if (width !== null) {
      bitOffset += width;
    }
    // null width = variable-size byte-aligned → bitOffset unchanged
  }

  return result;
}

/**
 * Emit an encoder write call, using byte-aligned fast-path methods when possible.
 * Returns the complete statement (without indent or trailing newline).
 */
function emitEncoderWrite(type: string, value: string, rustEndianness: string, byteAligned: boolean): string {
  if (byteAligned) {
    const suffix = rustEndianness === "LittleEndian" ? "le" : "be";
    switch (type) {
      case "uint8": return `encoder.write_byte(${value});`;
      case "int8": return `encoder.write_byte(${value} as u8);`;
      case "uint16": return `encoder.write_u16_${suffix}(${value});`;
      case "int16": return `encoder.write_u16_${suffix}(${value} as u16);`;
      case "uint32": return `encoder.write_u32_${suffix}(${value});`;
      case "int32": return `encoder.write_u32_${suffix}(${value} as u32);`;
      // Parenthesize the value so `*item.to_bits()` doesn't get parsed as
      // `*(item.to_bits())` — Rust binds method-call tighter than unary `*`.
      case "float32": return `encoder.write_u32_${suffix}((${value}).to_bits());`;
      case "uint64": return `encoder.write_u64_${suffix}(${value});`;
      case "int64": return `encoder.write_u64_${suffix}(${value} as u64);`;
      case "float64": return `encoder.write_u64_${suffix}((${value}).to_bits());`;
    }
  }
  // Generic path
  switch (type) {
    case "uint8": return `encoder.write_uint8(${value});`;
    case "int8": return `encoder.write_int8(${value});`;
    case "uint16": return `encoder.write_uint16(${value}, Endianness::${rustEndianness});`;
    case "int16": return `encoder.write_int16(${value}, Endianness::${rustEndianness});`;
    case "uint32": return `encoder.write_uint32(${value}, Endianness::${rustEndianness});`;
    case "int32": return `encoder.write_int32(${value}, Endianness::${rustEndianness});`;
    case "float32": return `encoder.write_float32(${value}, Endianness::${rustEndianness});`;
    case "uint64": return `encoder.write_uint64(${value}, Endianness::${rustEndianness});`;
    case "int64": return `encoder.write_int64(${value}, Endianness::${rustEndianness});`;
    case "float64": return `encoder.write_float64(${value}, Endianness::${rustEndianness});`;
  }
  throw new Error(`Unsupported type for emitEncoderWrite: ${type}`);
}

/**
 * Emit a decoder read expression, using byte-aligned fast-path methods when possible.
 * Returns the read expression (e.g., "decoder.read_byte()?" or "decoder.read_uint8()?").
 */
function emitDecoderRead(type: string, rustEndianness: string, byteAligned: boolean): string {
  if (byteAligned) {
    const suffix = rustEndianness === "LittleEndian" ? "le" : "be";
    switch (type) {
      case "uint8": return `decoder.read_byte()?`;
      case "int8": return `decoder.read_byte()? as i8`;
      case "uint16": return `decoder.read_u16_${suffix}()?`;
      case "int16": return `decoder.read_u16_${suffix}()? as i16`;
      case "uint32": return `decoder.read_u32_${suffix}()?`;
      case "int32": return `decoder.read_u32_${suffix}()? as i32`;
      case "float32": return `f32::from_bits(decoder.read_u32_${suffix}()?)`;
      case "uint64": return `decoder.read_u64_${suffix}()?`;
      case "int64": return `decoder.read_u64_${suffix}()? as i64`;
      case "float64": return `f64::from_bits(decoder.read_u64_${suffix}()?)`;
    }
  }
  // Generic path
  switch (type) {
    case "uint8": return `decoder.read_uint8()?`;
    case "int8": return `decoder.read_int8()?`;
    case "uint16": return `decoder.read_uint16(Endianness::${rustEndianness})?`;
    case "int16": return `decoder.read_int16(Endianness::${rustEndianness})?`;
    case "uint32": return `decoder.read_uint32(Endianness::${rustEndianness})?`;
    case "int32": return `decoder.read_int32(Endianness::${rustEndianness})?`;
    case "float32": return `decoder.read_float32(Endianness::${rustEndianness})?`;
    case "uint64": return `decoder.read_uint64(Endianness::${rustEndianness})?`;
    case "int64": return `decoder.read_int64(Endianness::${rustEndianness})?`;
    case "float64": return `decoder.read_float64(Endianness::${rustEndianness})?`;
  }
  throw new Error(`Unsupported type for emitDecoderRead: ${type}`);
}

/**
 * Emit the statement writing a length prefix (an element count, or a byte
 * length for strings and bytes) of `field.length_type`: a fixed-width
 * uint8..uint64, or a varlength integer in `field.length_encoding` (default
 * DER). `lenExpr` is a usize expression.
 */
function emitLengthPrefixWrite(field: any, lenExpr: string, rustEndianness: string, byteAligned: boolean): string {
  const lengthType = field.length_type || "uint8";
  // Parenthesize compound expressions only, so simple `x.len()` casts read as before.
  const operand = /^[\w.()]+$/.test(lenExpr) ? lenExpr : `(${lenExpr})`;
  if (lengthType === "varlength") {
    return `encoder.write_varlength(${operand} as u64, "${field.length_encoding || "der"}")?;`;
  }
  const castType = lengthType === "uint8" ? "u8" : lengthType === "uint16" ? "u16" : lengthType === "uint32" ? "u32" : "u64";
  return emitEncoderWrite(lengthType, `${operand} as ${castType}`, rustEndianness, byteAligned);
}

/**
 * Emit the expression reading a length prefix of `field.length_type` (see
 * emitLengthPrefixWrite). Callers cast it with `as usize`.
 */
function emitLengthPrefixRead(field: any, rustEndianness: string, byteAligned: boolean): string {
  const lengthType = field.length_type || "uint8";
  if (lengthType === "varlength") {
    return `decoder.read_varlength("${field.length_encoding || "der"}")?`;
  }
  return emitDecoderRead(lengthType, rustEndianness, byteAligned);
}

/**
 * Rust expression for the encoded byte width of length prefix `lenExpr`
 * (a usize). Fixed widths are constants; a varlength prefix depends on the
 * value: DER is one byte below 128, else 0x80|N plus N bytes; LEB128 and VLQ
 * carry 7 bits per byte; EBML has 7·n − 1 usable bits in n bytes.
 */
function rustLengthPrefixSizeExpr(field: any, lenExpr: string): string {
  const lengthType = field.length_type || "uint8";
  switch (lengthType) {
    case "uint8": return "1";
    case "uint16": return "2";
    case "uint32": return "4";
    case "uint64": return "8";
  }
  const v = `((${lenExpr}) as u64)`;
  switch (field.length_encoding || "der") {
    case "der":
      return `(if ${v} < 128 { 1usize } else { 1 + ((64 - ${v}.leading_zeros() as usize) + 7) / 8 })`;
    case "leb128":
    case "leb128_canonical":
    case "vlq":
      return `(((64 - (${v} | 1).leading_zeros() as usize) + 6) / 7)`;
    case "ebml":
      return `({ let v = ${v}; let mut n = 1usize; while n < 8 && v >= (1u64 << (7 * n)) - 1 { n += 1; } n })`;
    default:
      throw new Error(`Unknown varlength length_encoding: ${field.length_encoding}`);
  }
}

/**
 * Generates Rust encoder/decoder code from a binary schema.
 *
 * Produces:
 * - Struct definition with public fields
 * - encode(&self) -> Vec<u8> method for serialization
 * - decode(bytes: &[u8]) -> Result<Self> associated function for deserialization
 *
 * @param schema - The binary schema definition
 * @param typeName - The type to generate code for
 * @param options - Optional generation options
 * @returns Generated Rust code
 */
export function generateRust(
  schemaInput: BinarySchema,
  typeName: string,
  options?: RustGeneratorOptions
): GeneratedRustCode {
  const crateName = options?.crateName || "binschema_runtime";

  // Pre-pass: monomorphize parameterized templates (e.g. Optional<T>) into
  // concrete types so the rest of the generator only deals with plain names.
  const schema = monomorphizeTemplates(schemaInput);

  // Verify the requested type exists
  if (!schema.types[typeName]) {
    throw new Error(`Type ${typeName} not found in schema`);
  }

  const lines: string[] = [];

  // Suppress common warnings for generated code. We blanket-allow clippy
  // because the generator emits a fixed set of patterns (parent_fields
  // mut HashMaps that may not get reassigned, redundant primitive casts in
  // write_uint8 paths, etc.) that aren't worth contorting the generator
  // to dodge. Consumers can still run -D warnings against their own crate.
  lines.push(`#![allow(non_camel_case_types)]`);
  lines.push(`#![allow(dead_code)]`);
  lines.push(`#![allow(unreachable_code)]`);
  lines.push(``);

  // Determine default endianness and bit order
  const defaultEndianness = schema.config?.endianness || "big_endian";
  const defaultBitOrder = schema.config?.bit_order || "msb_first";

  // Use statement - allow unused since different schemas need different imports
  lines.push(`#[allow(unused_imports)]`);
  lines.push(`use ${crateName}::{BitStreamEncoder, BitStreamDecoder, Endianness, BitOrder, Result, BinSchemaError, EncodeContext, FieldValue};`);
  lines.push(`#[allow(unused_imports)]`);
  lines.push(`use std::collections::HashMap;`);
  lines.push(``);

  // Collect inline union types (choice and discriminated_union) and generate enums for them
  const unionEnums = collectInlineUnionTypes(schema);
  for (const [enumName, variantTypes] of Object.entries(unionEnums)) {
    lines.push(...generateUnionEnum(enumName, variantTypes, defaultEndianness, defaultBitOrder, schema));
  }

  // Collect bitfield types with sub-fields and generate structs for them
  const bitfieldTypes = collectBitfieldTypes(schema);
  for (const [structName, bitfieldDef] of Object.entries(bitfieldTypes)) {
    lines.push(...generateBitfieldStruct(structName, bitfieldDef, defaultBitOrder));
  }

  // Generate all types in the schema
  for (const [name, typeDef] of Object.entries(schema.types)) {
    // Convert type name to Rust PascalCase convention
    const rustTypeName = toRustTypeName(name);

    // Check if this is a composite type (has sequence) or type alias
    // IMPORTANT: Check for "variants" before "type" because discriminated unions have both
    if ("sequence" in typeDef) {
      // Composite type with fields - generate struct(s) and impl
      const instances = (typeDef as any).instances || [];
      lines.push(...generateStructs(rustTypeName, name, typeDef.sequence, schema, instances));
      lines.push(...generateImpl(rustTypeName, name, typeDef.sequence, defaultEndianness, defaultBitOrder, schema, instances));
    } else if (isEnumType(typeDef)) {
      // Enum type - must check before "variants" since enum also has variants
      lines.push(...generateRustEnumType(rustTypeName, typeDef as any, defaultEndianness, defaultBitOrder));
    } else if ("variants" in typeDef) {
      // Discriminated union type - must check before "type" since it has both
      lines.push(...generateDiscriminatedUnion(rustTypeName, typeDef as any, defaultEndianness, defaultBitOrder, schema));
    } else if ("type" in typeDef) {
      // Type alias - generate wrapper struct
      lines.push(...generateTypeAlias(rustTypeName, name, typeDef as any, defaultEndianness, defaultBitOrder, schema));
    } else {
      // Unknown type definition
      throw new Error(`Unknown type definition for ${name}: ${JSON.stringify(typeDef)}`);
    }
  }

  return {
    code: lines.join("\n"),
    typeName,
  };
}

// ===== Selector Parsing Helpers =====

/**
 * Parse first/last selector pattern like "../sections[first<FileData>]"
 */
function parseFirstLastTarget(target: string): { levelsUp: number; arrayPath: string; filterType: string; selector: "first" | "last"; remainingPath: string } | null {
  // Allow an optional sub-field path suffix (e.g. ".payload") so we can target
  // sub-fields of the matched item, mirroring parseCorrespondingTarget.
  const match = target.match(/^((?:\.\.\/)+)([^\[]+)\[(first|last)<(\w+)>\](\..*)?$/);
  if (!match) return null;

  const parentPart = match[1];
  let levelsUp = 0;
  for (let i = 0; i < parentPart.length; i += 3) {
    if (parentPart.slice(i, i + 3) === "../") levelsUp++;
  }

  return {
    levelsUp,
    arrayPath: match[2],
    filterType: match[4],
    selector: match[3] as "first" | "last",
    remainingPath: match[5] || ""
  };
}

/**
 * Parse corresponding selector pattern like "../sections[corresponding<FileData>]"
 * or "../sections[corresponding<FileData>].payload"
 */
function parseCorrespondingTarget(target: string): { levelsUp: number; arrayPath: string; filterType: string; remainingPath: string } | null {
  const match = target.match(/^((?:\.\.\/)+)([^\[]+)\[corresponding<(\w+)>\](\..*)?$/);
  if (!match) return null;

  const parentPart = match[1];
  let levelsUp = 0;
  for (let i = 0; i < parentPart.length; i += 3) {
    if (parentPart.slice(i, i + 3) === "../") levelsUp++;
  }

  return {
    levelsUp,
    arrayPath: match[2],
    filterType: match[3],
    remainingPath: match[4] || ""
  };
}

/**
 * Detect which arrays in the schema need position tracking for first/last selectors
 * Returns a map of array field names to the set of types that need tracking
 */
function detectArraysNeedingPositionTracking(schema: BinarySchema): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();

  for (const typeName in schema.types) {
    const typeDef = schema.types[typeName];
    if (!("sequence" in typeDef)) continue;

    for (const field of typeDef.sequence) {
      const fieldAny = field as any;
      if (!fieldAny.computed) continue;

      const target = fieldAny.computed.target;
      if (!target) continue;

      const firstLastInfo = parseFirstLastTarget(target);
      if (firstLastInfo) {
        const existing = result.get(firstLastInfo.arrayPath) || new Set<string>();
        existing.add(firstLastInfo.filterType);
        result.set(firstLastInfo.arrayPath, existing);
      }

      const correspondingInfo = parseCorrespondingTarget(target);
      if (correspondingInfo) {
        const existing = result.get(correspondingInfo.arrayPath) || new Set<string>();
        existing.add(correspondingInfo.filterType);
        result.set(correspondingInfo.arrayPath, existing);
      }
    }
  }

  return result;
}

/**
 * Get the static (compile-time known) size of a field in bytes.
 * Returns 0 for variable-size fields.
 */
function getStaticFieldSize(field: Field, schema: BinarySchema): number {
  const fieldAny = field as any;
  if (fieldAny.computed) {
    // Computed fields still take up space based on their type
    switch (field.type) {
      case "uint8": case "int8": case "bool": return 1;
      case "uint16": case "int16": return 2;
      case "uint32": case "int32": case "float32": return 4;
      case "uint64": case "int64": case "float64": return 8;
      default: return 0;
    }
  }
  if (fieldAny.const !== undefined) {
    switch (field.type) {
      case "uint8": case "int8": case "bool": return 1;
      case "uint16": case "int16": return 2;
      case "uint32": case "int32": case "float32": return 4;
      case "uint64": case "int64": case "float64": return 8;
      case "string": return fieldAny.kind === "fixed" ? (fieldAny.length || 0) : 0;
      case "array": {
        const len = fieldAny.length ?? (Array.isArray(fieldAny.const) ? fieldAny.const.length : 0);
        const itemSizes: Record<string, number> = {
          uint8: 1, int8: 1, bool: 1,
          uint16: 2, int16: 2,
          uint32: 4, int32: 4, float32: 4,
          uint64: 8, int64: 8, float64: 8,
        };
        return len * (itemSizes[fieldAny.items?.type] || 0);
      }
      default: return 0;
    }
  }
  switch (field.type) {
    case "uint8": case "int8": case "bool": return 1;
    case "uint16": case "int16": return 2;
    case "uint32": case "int32": case "float32": return 4;
    case "uint64": case "int64": case "float64": return 8;
    case "padding": return fieldAny.align_to || 0;
    default: return 0; // Variable size (string, array, composite)
  }
}

const LENGTH_TYPE_BITS: Record<string, number> = {
  uint8: 8, uint16: 16, uint32: 32, uint64: 64, varlength: 8,
};
const PRIMITIVE_BITS: Record<string, number> = {
  uint8: 8, int8: 8, bool: 8,
  uint16: 16, int16: 16,
  uint32: 32, int32: 32, float32: 32,
  uint64: 64, int64: 64, float64: 64,
  varlength: 8,
};

/**
 * A lower bound on how many bits one value of `field` takes on the wire. It
 * only ever sizes a decode reservation, so anything it cannot work out is 0:
 * an underestimate merely reserves more, an overestimate would make the Vec
 * grow. `seen` breaks cycles through recursive types.
 */
function minEncodedBits(field: any, schema: BinarySchema, seen: Set<string> = new Set()): number {
  if (!field || field.conditional !== undefined) return 0;
  const type: string = field.type;
  if (PRIMITIVE_BITS[type] !== undefined) return PRIMITIVE_BITS[type];
  switch (type) {
    case "bit":
    case "int":
    case "bitfield":
      return typeof field.size === "number" ? field.size : 0;
    case "bytes":
    case "string":
      if (field.kind === "fixed") return (field.length || 0) * 8;
      if (field.kind === "length_prefixed") return LENGTH_TYPE_BITS[field.length_type || "uint8"] || 0;
      if (field.kind === "null_terminated") return 8;
      return 0;
    case "array":
      if (field.kind === "fixed") return (field.length || 0) * minEncodedBits(field.items, schema, seen);
      if (field.kind === "length_prefixed") return LENGTH_TYPE_BITS[field.length_type || "uint8"] || 0;
      return 0;
    case "optional":
      return (field.presence_type || "uint8") === "bit" ? 1 : 8;
  }
  const typeDef = (schema.types as any)?.[type];
  if (!typeDef || seen.has(type)) return 0;
  const inner = new Set(seen).add(type);
  if (Array.isArray(typeDef.sequence)) {
    return typeDef.sequence.reduce((sum: number, member: any) => sum + minEncodedBits(member, schema, inner), 0);
  }
  if (typeDef.type === "discriminated_union" && Array.isArray(typeDef.variants) && typeDef.variants.length > 0) {
    return Math.min(...typeDef.variants.map((variant: any) => minEncodedBits({ type: variant.type }, schema, inner)));
  }
  if (typeof typeDef.type === "string" && typeDef.type !== "discriminated_union") {
    return minEncodedBits(typeDef, schema, inner);
  }
  return 0;
}

/**
 * The reservation for `count` decoded items, where `count` comes from the
 * input: capped at the bytes left, and at how many items those bytes could
 * hold when each item takes at least two bytes.
 */
function capacityHint(count: string, items: any, schema: BinarySchema): string {
  const minItemBytes = Math.floor(minEncodedBits(items, schema) / 8);
  return minItemBytes > 1
    ? `decoder.capacity_hint_sized(${count}, ${minItemBytes})`
    : `decoder.capacity_hint(${count})`;
}

// ===== Parent Reference Helpers =====

/**
 * Parse a parent reference path like "../field" or "../../field"
 * Returns the number of levels up and the field name, or null if not a parent reference
 */
function parseParentPath(target: string): { levelsUp: number; fieldName: string } | null {
  if (!target.startsWith("../")) {
    return null;
  }

  let levelsUp = 0;
  let remaining = target;
  while (remaining.startsWith("../")) {
    levelsUp++;
    remaining = remaining.slice(3);
  }

  return { levelsUp, fieldName: remaining };
}

/**
 * Check if a type has any computed fields with parent references
 * Returns true if any computed field uses ../ syntax
 */
function typeHasParentReferences(fields: Field[]): boolean {
  for (const field of fields) {
    const fieldAny = field as any;
    if (fieldAny.computed) {
      const target = fieldAny.computed.target as string | undefined;
      const targets = fieldAny.computed.targets as string[] | undefined;

      // Check single target
      if (target && target.startsWith("../")) {
        return true;
      }

      // Check targets array (for sum_of_sizes)
      if (targets && Array.isArray(targets)) {
        for (const t of targets) {
          if (t.startsWith("../")) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Recursive-type detection (Box-insertion to break Rust E0072 "infinite size"
// errors).
//
// Rust requires indirection (Box, Rc, &, Vec) anywhere a type contains itself
// transitively through "rigid" (size-contributing) fields. The generator emits
// inline structs and inline-enum variants, so without help it produces
// `struct Expr { node: ExprNode } ... enum ExprNode { Binary(ExprBinaryOutput) }
// ... struct ExprBinaryOutput { lhs: Expr, rhs: Expr }` — three mutually
// recursive types of unbounded size. We need to insert a `Box<T>` at one edge
// of every cycle.
//
// Strategy:
//   1. Build a directed graph of rigid type→type edges. `Vec<T>` (array
//      fields) is heap-allocated and breaks cycles, so it's NOT a rigid edge.
//      Inline DUs and choices contribute one edge per variant target.
//   2. For each (containingType, field, fieldTargetType) edge, check whether
//      fieldTargetType can transitively reach containingType via rigid edges.
//      If yes, this field is on a cycle and must be Box-wrapped.
//
// The algorithm intentionally over-boxes (every back-reaching edge instead of
// one per SCC). Over-boxing is always correct, just slightly heavier on heap
// allocations. A minimum-feedback-vertex-set approach can come later.
// ---------------------------------------------------------------------------

/**
 * Collect the set of schema type names directly reachable from a field via a
 * "rigid" reference (one that contributes to the parent type's size in Rust).
 *
 * Returns the empty set when the field's representation provides indirection
 * (e.g. `Vec<T>` for arrays).
 */
function collectRigidFieldTargets(field: Field, schema: BinarySchema): Set<string> {
  const targets = new Set<string>();
  if (!field || !field.type) return targets;
  const fieldAny = field as any;
  const fieldType = field.type as string;

  // Arrays compile to Vec<T>, which is heap-allocated and breaks the cycle.
  if (fieldType === "array") return targets;
  // Padding fields don't reference user types.
  if (fieldType === "padding") return targets;

  // Inline discriminated unions: each variant target is a rigid edge.
  if (fieldType === "discriminated_union") {
    const variants = fieldAny.variants || [];
    for (const v of variants) {
      if (v?.type && schema.types?.[v.type]) targets.add(v.type);
    }
    return targets;
  }

  // Inline choice fields: each option target is a rigid edge.
  if (fieldType === "choice") {
    const choices = fieldAny.choices || fieldAny.types || [];
    for (const c of choices) {
      if (c?.type && schema.types?.[c.type]) targets.add(c.type);
    }
    return targets;
  }

  // Inline optional (`type: "optional"` shape): Option<T> is rigid.
  if (fieldType === "optional") {
    const innerType = fieldAny.value_type?.type ?? fieldAny.inner?.type;
    if (typeof innerType === "string" && schema.types?.[innerType]) {
      targets.add(innerType);
    }
    return targets;
  }

  // Generic Optional<T> (post-monomorphization should already be flattened,
  // but be defensive — Optional<T> is still rigid).
  const optMatch = typeof fieldType === "string"
    ? fieldType.match(/^Optional<(.+)>$/)
    : null;
  if (optMatch && schema.types?.[optMatch[1]]) {
    targets.add(optMatch[1]);
    return targets;
  }

  // Bitfields and primitives don't reference user types.
  if (fieldType === "bitfield") return targets;

  // Direct struct/type-alias reference.
  if (schema.types?.[fieldType]) {
    targets.add(fieldType);
  }
  return targets;
}

/**
 * Collect all rigid outgoing edges (target type names) for a schema type.
 */
function collectRigidOutgoingEdges(typeName: string, schema: BinarySchema): Set<string> {
  const targets = new Set<string>();
  const def = schema.types?.[typeName];
  if (!def) return targets;

  if ("sequence" in def) {
    const seq = (def as any).sequence as Field[];
    for (const field of seq) {
      for (const t of collectRigidFieldTargets(field, schema)) targets.add(t);
    }
    return targets;
  }
  const defAny = def as any;
  // Top-level discriminated union or choice
  if (defAny.type === "discriminated_union" || Array.isArray(defAny.variants)) {
    const variants = defAny.variants || [];
    for (const v of variants) {
      if (v?.type && schema.types?.[v.type]) targets.add(v.type);
    }
    return targets;
  }
  if (defAny.type === "choice") {
    const choices = defAny.choices || defAny.types || [];
    for (const c of choices) {
      if (c?.type && schema.types?.[c.type]) targets.add(c.type);
    }
    return targets;
  }
  // Type alias: `{ type: "<user type>" }` — rigid pass-through.
  if (typeof defAny.type === "string" && schema.types?.[defAny.type]) {
    targets.add(defAny.type);
  }
  return targets;
}

/**
 * Compute the rigid type graph for the entire schema.
 */
function buildRigidTypeGraph(schema: BinarySchema): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const typeName of Object.keys(schema.types || {})) {
    graph.set(typeName, collectRigidOutgoingEdges(typeName, schema));
  }
  return graph;
}

/**
 * Module-level cache keyed by the schema object identity. The generator runs
 * synchronously per schema so a WeakMap keyed on the schema works fine.
 */
const __rigidGraphCache = new WeakMap<BinarySchema, Map<string, Set<string>>>();

function getRigidGraph(schema: BinarySchema): Map<string, Set<string>> {
  let g = __rigidGraphCache.get(schema);
  if (!g) {
    g = buildRigidTypeGraph(schema);
    __rigidGraphCache.set(schema, g);
  }
  return g;
}

/**
 * Reachability via the rigid type graph: can `from` reach `to`?
 */
function rigidReaches(from: string, to: string, graph: Map<string, Set<string>>): boolean {
  if (!graph.has(from)) return false;
  const visited = new Set<string>();
  const stack: string[] = [from];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    if (node === to) return true;
    const edges = graph.get(node);
    if (!edges) continue;
    for (const next of edges) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return false;
}

/**
 * Decide whether a field's emission should be wrapped in `Box<...>` to break
 * a type cycle.
 *
 * A field is on a cycle when:
 *   - `containingType` is a schema type, AND
 *   - the field has at least one rigid target type that can reach back to
 *     `containingType` via the rigid type graph.
 *
 * For inline DU / choice fields with multiple targets, boxing the field once
 * is enough — Box wraps the whole inline-DU enum, which is correct since the
 * enum's variants are what create the cycle.
 */
function fieldIsRecursive(containingType: string | undefined, field: Field, schema: BinarySchema): boolean {
  if (!containingType) return false;
  if (!schema.types?.[containingType]) return false;
  const targets = collectRigidFieldTargets(field, schema);
  if (targets.size === 0) return false;
  const graph = getRigidGraph(schema);
  for (const target of targets) {
    if (target === containingType) return true;
    if (rigidReaches(target, containingType, graph)) return true;
  }
  return false;
}

/**
 * Check if a type has any nested struct fields
 * Returns true if any field references another struct type
 */
function hasNestedStructFields(
  fields: Field[],
  schema: BinarySchema,
  visited: Set<string> = new Set(),
): boolean {
  for (const field of fields) {
    const fieldType = field.type as string;
    // A nested struct only requires an encoding context when something below it
    // consumes one. Treating every structural nesting as context-dependent makes
    // ordinary generated encoders clone parent maps in their hot path.
    if (schema.types && schema.types[fieldType]) {
      const typeDef = schema.types[fieldType];
      if ("sequence" in typeDef && !visited.has(fieldType)) {
        const nestedFields = (typeDef as any).sequence as Field[];
        const nestedVisited = new Set(visited);
        nestedVisited.add(fieldType);
        if (
          typeHasParentReferences(nestedFields) ||
          hasNestedStructFields(nestedFields, schema, nestedVisited)
        ) {
          return true;
        }
      }
    }
    // Check array items - if they reference types that need context
    if (fieldType === "array") {
      const items = (field as any).items;
      if (items?.type && schema.types && schema.types[items.type]) {
        const itemTypeDef = schema.types[items.type];
        if ("sequence" in itemTypeDef) {
          const itemFields = (itemTypeDef as any).sequence as Field[];
          if (typeHasParentReferences(itemFields) || hasNestedStructFields(itemFields, schema)) {
            return true;
          }
        }
      }
      // Check if choice array variants need encode context (parent refs, selectors, corresponding)
      // If so, the parent needs to build Items context (requires parent_fields + child_ctx)
      if (items?.type === "choice" || items?.type === "discriminated_union") {
        if (arrayItemsUseCorrespondingSelectors(field as any, schema)) {
          return true;
        }
        // Also check if any variant has parent references or selectors that need context
        const choices = items.choices || items.types || [];
        for (const choice of choices) {
          if (variantTypeNeedsEncodeContext(choice.type, schema)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * Check if an array item type needs context (has parent references or nested structs that do)
 */
function arrayItemNeedsContext(field: any, schema: BinarySchema): boolean {
  const items = field.items;
  if (!items?.type || !schema.types) return false;
  const itemTypeDef = schema.types[items.type];
  if (!itemTypeDef) return false;
  if ("sequence" in itemTypeDef) {
    const itemFields = (itemTypeDef as any).sequence as Field[];
    return typeHasParentReferences(itemFields) || hasNestedStructFields(itemFields, schema);
  }
  return false;
}

/**
 * Check if items in a typed array use corresponding selectors (cross-array correlation).
 * If so, the encoding loop needs iteration index tracking via set_array_iteration.
 */
function arrayItemsUseCorrespondingSelectors(field: any, schema: BinarySchema): boolean {
  const items = field.items;
  if (!items?.type || !schema.types) return false;

  // For choice arrays, check each variant
  if (items.type === "choice" || items.type === "discriminated_union") {
    const choices = items.choices || items.types || [];
    for (const choice of choices) {
      if (variantUsesCorrespondingSelector(choice.type, schema)) return true;
    }
    return false;
  }

  // For single-type arrays, check the type directly
  return variantUsesCorrespondingSelector(items.type, schema);
}

function variantUsesCorrespondingSelector(typeName: string, schema: BinarySchema): boolean {
  const typeDef = schema.types?.[typeName];
  if (!typeDef || !("sequence" in typeDef)) return false;
  const sequence = (typeDef as any).sequence as Field[];
  for (const field of sequence) {
    const fieldAny = field as any;
    if (fieldAny.computed?.target) {
      const parsed = parseCorrespondingTarget(fieldAny.computed.target);
      if (parsed) return true;
    }
  }
  return false;
}

/**
 * Check if a variant type needs encode context (has computed fields with parent refs or selectors)
 * This means the variant's encode cannot work without an EncodeContext.
 */
function variantTypeNeedsEncodeContext(typeName: string, schema: BinarySchema): boolean {
  const typeDef = schema.types[typeName];
  if (!typeDef || !("sequence" in typeDef)) return false;
  const sequence = (typeDef as any).sequence as Field[];
  for (const field of sequence) {
    const fieldAny = field as any;
    if (fieldAny.computed) {
      const target = fieldAny.computed.target as string | undefined;
      const targets = fieldAny.computed.targets as string[] | undefined;
      // Check single target for parent refs or selectors
      if (target && (target.startsWith("../") || target.includes("[") || target.includes("<"))) {
        return true;
      }
      // Check targets array (for sum_of_sizes)
      if (targets && Array.isArray(targets)) {
        for (const t of targets) {
          if (t.startsWith("../") || t.includes("[") || t.includes("<")) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * Get the Rust type for a FieldValue conversion based on field type
 */
function getFieldValueConversion(field: Field): string {
  const fieldType = field.type;
  switch (fieldType) {
    case "uint8": return "FieldValue::U8";
    case "bool": return "FieldValue::U8";
    case "uint16": return "FieldValue::U16";
    case "uint32": return "FieldValue::U32";
    case "uint64": return "FieldValue::U64";
    case "int8": return "FieldValue::I8";
    case "int16": return "FieldValue::I16";
    case "int32": return "FieldValue::I32";
    case "int64": return "FieldValue::I64";
    case "float32": return "FieldValue::F32";
    case "float64": return "FieldValue::F64";
    case "string": return "FieldValue::String";
    case "array": return "FieldValue::Bytes";
    case "bytes": return "FieldValue::Bytes";
    default: return "FieldValue::Bytes"; // Fallback for complex types
  }
}

// ===== Decode Context Helpers =====

/**
 * Get all field names for a given type
 */
function getTypeFieldNames(typeName: string, schema: BinarySchema): Set<string> {
  const fieldNames = new Set<string>();
  const typeDef = schema.types[typeName];
  if (!typeDef) return fieldNames;

  if ("sequence" in typeDef) {
    for (const field of typeDef.sequence) {
      if (field.name) {
        fieldNames.add(field.name);
      }
    }
  }
  return fieldNames;
}

/**
 * Check if a type has field_referenced arrays with length fields not present in the type itself.
 * Such types need decode context passing to access parent fields.
 */
function typeNeedsDecodeContext(typeName: string, schema: BinarySchema): boolean {
  const typeDef = schema.types[typeName];
  if (!typeDef) return false;

  if (!("sequence" in typeDef)) return false;

  const localFields = getTypeFieldNames(typeName, schema);

  for (const field of typeDef.sequence) {
    const fieldAny = field as any;
    if (field.type === "array" && fieldAny.kind === "field_referenced") {
      const lengthField = fieldAny.length_field;
      if (!lengthField) continue;
      // `_root.X` is unconditionally non-local.
      if (typeof lengthField === "string" && lengthField.startsWith("_root.")) {
        return true;
      }
      if (!localFields.has(lengthField)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Get all types that need decode context (have external field references)
 */
function getTypesNeedingDecodeContext(schema: BinarySchema): Set<string> {
  const result = new Set<string>();
  for (const typeName of Object.keys(schema.types)) {
    if (typeNeedsDecodeContext(typeName, schema)) {
      result.add(typeName);
    }
  }
  return result;
}

// ===== Back-Reference Compression Helpers =====

/**
 * Check if a schema contains any back_reference type definitions.
 */
function schemaHasBackReferences(schema: BinarySchema): boolean {
  for (const typeName of Object.keys(schema.types)) {
    const typeDef = schema.types[typeName];
    if ("type" in typeDef && (typeDef as any).type === "back_reference") {
      return true;
    }
  }
  return false;
}

/**
 * Check if a type transitively contains back_reference types.
 * Returns true if the type is a back_reference, contains fields of back_reference types,
 * or contains arrays/unions with back_reference variants.
 * Used to determine which types need encode_with_context() for compression dict threading.
 */
function typeTransitivelyContainsBackReference(typeName: string, schema: BinarySchema, visited?: Set<string>): boolean {
  if (!visited) visited = new Set();
  if (visited.has(typeName)) return false;
  visited.add(typeName);

  const typeDef = schema.types[typeName];
  if (!typeDef) return false;

  // Enum types never contain back references
  if (isEnumType(typeDef)) return false;

  // Direct back_reference type
  if ("type" in typeDef && (typeDef as any).type === "back_reference") {
    return true;
  }

  // Type alias — check the referenced type
  if ("type" in typeDef && !("sequence" in typeDef) && !("variants" in typeDef)) {
    const innerType = (typeDef as any).type as string;
    if (innerType === "array") {
      const items = (typeDef as any).items;
      if (items?.type && schema.types[items.type]) {
        return typeTransitivelyContainsBackReference(items.type, schema, visited);
      }
      // Inline discriminated union in array items
      if (items?.type === "discriminated_union" || items?.type === "choice") {
        const choices = items.choices || items.types || [];
        for (const choice of choices) {
          if (typeTransitivelyContainsBackReference(choice.type, schema, visited)) return true;
        }
      }
      return false;
    }
    if (schema.types[innerType]) {
      return typeTransitivelyContainsBackReference(innerType, schema, visited);
    }
    return false;
  }

  // Discriminated union — check variants
  if ("variants" in typeDef) {
    const variants = (typeDef as any).variants || [];
    for (const variant of variants) {
      if (typeTransitivelyContainsBackReference(variant.type, schema, visited)) return true;
    }
    return false;
  }

  // Sequence type — check fields
  if ("sequence" in typeDef) {
    const sequence = (typeDef as any).sequence as Field[];
    for (const field of sequence) {
      const fieldType = field.type as string;
      if (fieldType === "array") {
        const items = (field as any).items;
        if (items?.type && schema.types[items.type]) {
          if (typeTransitivelyContainsBackReference(items.type, schema, visited)) return true;
        }
        if (items?.type === "discriminated_union" || items?.type === "choice") {
          const choices = items.choices || items.types || [];
          for (const choice of choices) {
            if (typeTransitivelyContainsBackReference(choice.type, schema, visited)) return true;
          }
        }
      } else if (schema.types[fieldType]) {
        if (typeTransitivelyContainsBackReference(fieldType, schema, visited)) return true;
      }
    }
    return false;
  }

  return false;
}

/**
 * Check if a discriminated union has any back_reference variants.
 */
function unionHasBackReferenceVariant(unionDef: any, schema: BinarySchema): boolean {
  const variants = unionDef.variants || [];
  for (const variant of variants) {
    const typeDef = schema.types[variant.type];
    if (typeDef && "type" in typeDef && (typeDef as any).type === "back_reference") {
      return true;
    }
  }
  return false;
}

/**
 * Get all back_reference type names in the schema, mapped to their definitions.
 */
function getBackReferenceTypes(schema: BinarySchema): Map<string, any> {
  const result = new Map<string, any>();
  for (const typeName of Object.keys(schema.types)) {
    const typeDef = schema.types[typeName];
    if ("type" in typeDef && (typeDef as any).type === "back_reference") {
      result.set(typeName, typeDef);
    }
  }
  return result;
}

/**
 * Generates ergonomic trait impls for a string newtype alias.
 *
 * The newtype is `pub struct ${name}(pub std::string::String)`. Without
 * these impls, every caller has to write `${name}("x".to_string())` and
 * reach through `.0` to compare. With them, `"x".into()` and
 * `assert_eq!(field, "x")` Just Work.
 */
function generateStringNewtypeErgonomicImpls(name: string): string[] {
  const lines: string[] = [];
  lines.push(`impl From<&str> for ${name} {`);
  lines.push(`    fn from(s: &str) -> Self { Self(s.to_string()) }`);
  lines.push(`}`);
  lines.push(`impl From<std::string::String> for ${name} {`);
  lines.push(`    fn from(s: std::string::String) -> Self { Self(s) }`);
  lines.push(`}`);
  lines.push(`impl From<${name}> for std::string::String {`);
  lines.push(`    fn from(w: ${name}) -> Self { w.0 }`);
  lines.push(`}`);
  lines.push(`impl std::ops::Deref for ${name} {`);
  lines.push(`    type Target = str;`);
  lines.push(`    fn deref(&self) -> &str { &self.0 }`);
  lines.push(`}`);
  lines.push(`impl AsRef<str> for ${name} {`);
  lines.push(`    fn as_ref(&self) -> &str { &self.0 }`);
  lines.push(`}`);
  lines.push(`impl std::fmt::Display for ${name} {`);
  lines.push(`    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {`);
  lines.push(`        std::fmt::Display::fmt(&self.0, f)`);
  lines.push(`    }`);
  lines.push(`}`);
  lines.push(`impl PartialEq<str> for ${name} {`);
  lines.push(`    fn eq(&self, other: &str) -> bool { self.0 == other }`);
  lines.push(`}`);
  lines.push(`impl PartialEq<&str> for ${name} {`);
  lines.push(`    fn eq(&self, other: &&str) -> bool { self.0 == *other }`);
  lines.push(`}`);
  lines.push(`impl PartialEq<std::string::String> for ${name} {`);
  lines.push(`    fn eq(&self, other: &std::string::String) -> bool { &self.0 == other }`);
  lines.push(`}`);
  lines.push(``);
  return lines;
}

/**
 * Generates ergonomic trait impls for a bytes newtype alias.
 *
 * Mirrors the string variant but for `Vec<u8>` / `&[u8]`. The bytes alias
 * is currently emitted as a named-field struct `pub struct Foo { pub value: Vec<u8> }`,
 * so all reach-throughs go via `self.value` (not `self.0`).
 */
function generateBytesNewtypeErgonomicImpls(name: string): string[] {
  const lines: string[] = [];
  lines.push(`impl From<&[u8]> for ${name} {`);
  lines.push(`    fn from(b: &[u8]) -> Self { Self { value: b.to_vec() } }`);
  lines.push(`}`);
  lines.push(`impl From<Vec<u8>> for ${name} {`);
  lines.push(`    fn from(b: Vec<u8>) -> Self { Self { value: b } }`);
  lines.push(`}`);
  lines.push(`impl From<${name}> for Vec<u8> {`);
  lines.push(`    fn from(w: ${name}) -> Self { w.value }`);
  lines.push(`}`);
  lines.push(`impl std::ops::Deref for ${name} {`);
  lines.push(`    type Target = [u8];`);
  lines.push(`    fn deref(&self) -> &[u8] { &self.value }`);
  lines.push(`}`);
  lines.push(`impl AsRef<[u8]> for ${name} {`);
  lines.push(`    fn as_ref(&self) -> &[u8] { &self.value }`);
  lines.push(`}`);
  lines.push(`impl PartialEq<[u8]> for ${name} {`);
  lines.push(`    fn eq(&self, other: &[u8]) -> bool { self.value == other }`);
  lines.push(`}`);
  lines.push(`impl PartialEq<&[u8]> for ${name} {`);
  lines.push(`    fn eq(&self, other: &&[u8]) -> bool { self.value == *other }`);
  lines.push(`}`);
  lines.push(`impl<const N: usize> PartialEq<[u8; N]> for ${name} {`);
  lines.push(`    fn eq(&self, other: &[u8; N]) -> bool { self.value == other }`);
  lines.push(`}`);
  lines.push(`impl PartialEq<Vec<u8>> for ${name} {`);
  lines.push(`    fn eq(&self, other: &Vec<u8>) -> bool { &self.value == other }`);
  lines.push(`}`);
  lines.push(``);
  return lines;
}

/**
 * Generates a type alias as a wrapper struct
 */
function generateTypeAlias(name: string, schemaTypeName: string, typeDef: any, defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema): string[] {
  const lines: string[] = [];
  const bitOrder = mapBitOrder(defaultBitOrder);

  // Special handling for string type aliases - don't create wrapper struct
  // Just generate encode/decode that handles the string with its specific options
  if (typeDef.type === "string") {
    // Generate a newtype wrapper for string
    lines.push(`#[derive(Debug, Clone, PartialEq)]`);
    lines.push(`pub struct ${name}(pub std::string::String);`);
    lines.push(``);
    lines.push(`impl ${name} {`);

    // Generate encode method
    // Create a temporary field to use generateEncodeString
    const stringField: Field = {
      name: "0",  // For tuple struct, access is self.0
      type: "string",
      ...typeDef
    };
    emitEncodeMeasuring(lines, false);
    lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into(&mut encoder)?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
    lines.push(...generateEncodeString(stringField, "self.0", defaultEndianness, "        "));
    lines.push(`        Ok(())`);
    lines.push(`    }`);
    lines.push(``);

    // Generate decode method
    lines.push(`    pub fn decode(bytes: &[u8]) -> Result<Self> {`);
    lines.push(`        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::${bitOrder});`);
    lines.push(`        Self::decode_with_decoder(&mut decoder)`);
    lines.push(`    }`);
    lines.push(``);

    // Generate decode_with_decoder method
    lines.push(`    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
    lines.push(...generateDecodeString(stringField, "value", defaultEndianness, "        ", true));
    lines.push(`        Ok(Self(value))`);
    lines.push(`    }`);
    lines.push(`}`);
    lines.push(``);

    // Ergonomic impls so callers don't have to write `Foo("x".to_string())`
    // and `assert_eq!(x.0, "y")` everywhere. The std namespace is
    // fully-qualified throughout because the alias may itself be named
    // `String` (shadowing std's String inside the module).
    lines.push(...generateStringNewtypeErgonomicImpls(name));

    return lines;
  }

  // Special handling for back_reference type aliases
  if (typeDef.type === "back_reference") {
    const targetType = typeDef.target_type;
    const storage = typeDef.storage || "uint16";
    const offsetMask = typeDef.offset_mask || "0x3FFF";
    const offsetFrom = typeDef.offset_from || "message_start";
    const backRefEndianness = typeDef.endianness || defaultEndianness;
    const rustEndianness = mapEndianness(backRefEndianness);

    // Get the Rust type name for the target type
    const targetRustTypeName = toRustTypeName(targetType);
    const targetTypeDef = schema.types[targetType];
    const targetIsComposite = targetTypeDef && "sequence" in targetTypeDef;
    const targetNeedsSplit = targetIsComposite && typeNeedsInputOutputSplit(targetType, schema);
    const targetDecodeName = targetNeedsSplit ? `${targetRustTypeName}Output` : targetRustTypeName;

    // Determine pointer marker bits based on storage type
    let markerBits: string;
    let writeMethod: string;
    switch (storage) {
      case "uint8":
        markerBits = "0xC0";
        writeMethod = `encoder.write_uint8(${markerBits}u8 | (offset as u8 & ${offsetMask}u8));`;
        break;
      case "uint32":
        markerBits = "0xC0000000";
        writeMethod = `encoder.write_uint32(${markerBits}u32 | (offset as u32 & ${offsetMask}u32), Endianness::${rustEndianness});`;
        break;
      case "uint16":
      default:
        markerBits = "0xC000";
        writeMethod = `encoder.write_uint16(${markerBits}u16 | (offset as u16 & ${offsetMask}u16), Endianness::${rustEndianness});`;
        break;
    }

    // Generate a newtype wrapper for back_reference
    lines.push(`#[derive(Debug, Clone, PartialEq)]`);
    lines.push(`pub struct ${name}(pub ${targetDecodeName});`);
    lines.push(``);
    lines.push(`impl ${name} {`);

    emitEncodeMeasuring(lines, true);
    // Generate encode method - delegates to encode_with_context
    lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
    lines.push(`        self.encode_with_context(&EncodeContext::new())`);
    lines.push(`    }`);
    lines.push(``);

    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
    lines.push(`        self.encode_into_with_context(encoder, &EncodeContext::new())`);
    lines.push(`    }`);
    lines.push(``);

    // Generate encode_with_context - uses compression dictionary for pointer encoding
    lines.push(`    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into_with_context(&mut encoder, ctx)?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);

    lines.push(`    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {`);
    lines.push(`        // Encode target value to get bytes for dict lookup`);
    lines.push(`        let target_bytes = self.0.encode()?;`);
    lines.push(``);
    lines.push(`        // Check compression dictionary for existing encoding`);
    lines.push(`        if let Some(dict) = ctx.compression_dict() {`);
    lines.push(`            if let Some(&offset) = dict.borrow().get(&target_bytes) {`);
    lines.push(`                // Found — write compression pointer`);
    lines.push(`                ${writeMethod}`);
    lines.push(`                return Ok(());`);
    lines.push(`            }`);
    lines.push(`        }`);
    lines.push(``);
    lines.push(`        // Not found — record in dict and encode inline`);
    lines.push(`        if let Some(dict) = ctx.compression_dict() {`);
    lines.push(`            dict.borrow_mut().entry(target_bytes.clone()).or_insert(encoder.byte_offset());`);
    lines.push(`        }`);
    lines.push(`        for b in &target_bytes { encoder.write_uint8(*b); }`);
    lines.push(`        Ok(())`);
    lines.push(`    }`);
    lines.push(``);

    // Generate decode method
    lines.push(`    pub fn decode(bytes: &[u8]) -> Result<Self> {`);
    lines.push(`        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::${bitOrder});`);
    lines.push(`        Self::decode_with_decoder(&mut decoder)`);
    lines.push(`    }`);
    lines.push(``);

    // Generate decode_with_decoder method
    lines.push(`    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
    lines.push(`        // Read the reference value (${storage})`);

    // Read the storage value
    switch (storage) {
      case "uint8":
        lines.push(`        let reference_value = decoder.read_uint8()?;`);
        break;
      case "uint16":
        lines.push(`        let reference_value = decoder.read_uint16(Endianness::${rustEndianness})?;`);
        break;
      case "uint32":
        lines.push(`        let reference_value = decoder.read_uint32(Endianness::${rustEndianness})?;`);
        break;
      default:
        lines.push(`        let reference_value = decoder.read_uint16(Endianness::${rustEndianness})?;`);
    }

    lines.push(`        let offset = (reference_value & ${offsetMask}) as usize;`);
    lines.push(``);
    lines.push(`        // Save current position and seek to the referenced offset`);
    lines.push(`        let saved_pos = decoder.position();`);

    if (offsetFrom === "current_position") {
      lines.push(`        decoder.seek(saved_pos + offset)?;`);
    } else {
      // message_start
      lines.push(`        decoder.seek(offset)?;`);
    }

    lines.push(``);
    lines.push(`        // Decode the target type at the referenced position`);
    lines.push(`        let value = ${targetDecodeName}::decode_with_decoder(decoder)?;`);
    lines.push(``);
    lines.push(`        // Restore position`);
    lines.push(`        decoder.seek(saved_pos)?;`);
    lines.push(``);
    lines.push(`        Ok(Self(value))`);
    lines.push(`    }`);
    lines.push(`}`);
    lines.push(``);

    return lines;
  }

  // For other type aliases, create a wrapper struct with a single field "value"
  const field: Field = {
    name: "value",
    type: typeDef.type,
    ...typeDef
  };

  // Check if the wrapped type is composite - if so, use Input/Output separation
  const wrappedTypeDef = schema.types[typeDef.type];
  const wrappedIsComposite = wrappedTypeDef && "sequence" in wrappedTypeDef;

  if (wrappedIsComposite) {
    // Use Input/Output separation for wrappers of composite types
    lines.push(...generateStructs(name, name, [field], schema));
    lines.push(...generateImpl(name, name, [field], defaultEndianness, defaultBitOrder, schema));
  } else {
    // Simple wrappers (primitives, other type aliases) don't need Input/Output
    lines.push(...generateSimpleStruct(name, [field], schemaTypeName));
    lines.push(...generateSimpleImpl(name, schemaTypeName, [field], defaultEndianness, defaultBitOrder, schema));

    // Ergonomic impls for bytes-kind aliases — see comment on the string
    // newtype path above. Reach-throughs are via `self.value` because this
    // path uses the named-field generateSimpleStruct.
    if (typeDef.type === "bytes") {
      lines.push(...generateBytesNewtypeErgonomicImpls(name));
    }
  }

  return lines;
}

/**
 * Check if a type needs Input/Output suffix (i.e., is composite or alias to composite)
 */
/**
 * Determines if a sequence type needs separate Input/Output structs.
 * Returns true only when the type's sequence contains fields with computed or const values,
 * meaning Input (for encoding, excludes computed/const) differs from Output (includes all).
 * Types without computed/const fields get a single unified struct.
 */
function typeNeedsInputOutputSplit(typeName: string, schema: BinarySchema): boolean {
  const typeDef = schema.types[typeName];
  if (!typeDef) return false;

  if ("sequence" in typeDef) {
    const sequence = (typeDef as any).sequence as Field[];
    return sequence.some((f: any) => {
      if (!f.name || !f.type || f.type === "padding") return false;
      return (f.computed != null) || (f.const != null);
    });
  }

  // Type alias - follow the chain
  if ("type" in typeDef) {
    const innerType = (typeDef as any).type;
    if (innerType === "string" || innerType === "back_reference" || innerType === "array") {
      return false;
    }
    return typeNeedsInputOutputSplit(innerType, schema);
  }

  return false;
}

function typeNeedsInputOutputSuffix(typeName: string, schema: BinarySchema): boolean {
  const typeDef = schema.types[typeName];
  if (!typeDef) return false;

  // Direct sequence type - needs suffix only if it needs the Input/Output split
  if ("sequence" in typeDef) return typeNeedsInputOutputSplit(typeName, schema);

  // Discriminated union - doesn't need suffix (uses its own type name)
  if ("variants" in typeDef) return false;

  // Type alias - check if it wraps a composite type that needs the split
  if ("type" in typeDef) {
    const innerType = (typeDef as any).type;
    // Special types that don't need suffix
    if (innerType === "string" || innerType === "back_reference" || innerType === "array") {
      return false;
    }
    // Check if it's a reference to another composite type that needs the split
    return typeNeedsInputOutputSuffix(innerType, schema);
  }

  return false;
}

/**
 * Generates a Rust enum type with repr and encode/decode support
 */
function generateRustEnumType(name: string, typeDef: any, defaultEndianness: string, defaultBitOrder: string): string[] {
  const lines: string[] = [];
  const variants = typeDef.variants as Record<string, number>;
  const repr = typeDef.repr as string;
  const bitOrder = mapBitOrder(defaultBitOrder);
  const rustRepr = repr === "uint8" ? "u8" : repr === "uint16" ? "u16" : "u32";

  // Determine read/write methods based on repr
  let writeExpr: string;
  let readExpr: string;
  if (repr === "uint8") {
    writeExpr = `encoder.write_uint8(*self as u8);`;
    readExpr = `decoder.read_uint8()?`;
  } else if (repr === "uint16") {
    const endianness = mapEndianness(defaultEndianness);
    writeExpr = `encoder.write_uint16(*self as u16, Endianness::${endianness});`;
    readExpr = `decoder.read_uint16(Endianness::${endianness})?`;
  } else {
    const endianness = mapEndianness(defaultEndianness);
    writeExpr = `encoder.write_uint32(*self as u32, Endianness::${endianness});`;
    readExpr = `decoder.read_uint32(Endianness::${endianness})?`;
  }

  // Enum definition
  lines.push(`#[derive(Debug, Clone, Copy, PartialEq, Eq)]`);
  lines.push(`#[repr(${rustRepr})]`);
  lines.push(`pub enum ${name} {`);
  for (const [variantName, value] of Object.entries(variants)) {
    lines.push(`    ${toRustTypeName(variantName)} = ${value},`);
  }
  lines.push(`}`);
  lines.push(``);

  // Impl block
  lines.push(`impl ${name} {`);

  // from_value constructor
  lines.push(`    pub fn from_value(val: ${rustRepr}) -> Result<Self> {`);
  lines.push(`        match val {`);
  for (const [variantName, value] of Object.entries(variants)) {
    lines.push(`            ${value} => Ok(${name}::${toRustTypeName(variantName)}),`);
  }
  lines.push(`            _ => Err(BinSchemaError::InvalidValue(format!("invalid ${name} value: {}", val))),`);
  lines.push(`        }`);
  lines.push(`    }`);
  lines.push(``);

  emitEncodeMeasuring(lines, false);
  // encode
  lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
  lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
  lines.push(`        self.encode_into(&mut encoder)?;`);
  lines.push(`        Ok(encoder.finish())`);
  lines.push(`    }`);
  lines.push(``);

  // encode_into
  lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
  lines.push(`        ${writeExpr}`);
  lines.push(`        Ok(())`);
  lines.push(`    }`);
  lines.push(``);

  // decode
  lines.push(`    pub fn decode(bytes: &[u8]) -> Result<Self> {`);
  lines.push(`        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::${bitOrder});`);
  lines.push(`        Self::decode_with_decoder(&mut decoder)`);
  lines.push(`    }`);
  lines.push(``);

  // decode_with_decoder
  lines.push(`    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
  lines.push(`        let val = ${readExpr};`);
  lines.push(`        Self::from_value(val)`);
  lines.push(`    }`);

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Generates a discriminated union as a Rust enum
 * Uses Output types for variants that have Input/Output separation
 */
/**
 * Post-emission helper: if the body of a match arm (or any block) doesn't
 * reference its bound variable name, rewrite the binding to `_` so rustc
 * doesn't warn about an unused variable.
 *
 * `headerIdx` is the index of the line containing `Variant(v) => {` (or
 * similar `fn from(v: T)` etc.). The body is `lines[headerIdx+1 ..]` —
 * we scan up to the current end of the buffer.
 *
 * `varName` defaults to `"v"`. Pattern: matches `\bvarName\b` in the body.
 */
function rewriteBindingIfUnused(
  lines: string[],
  headerIdx: number,
  varName: string = "v",
  bodyEndIdx?: number,
): void {
  const end = bodyEndIdx ?? lines.length;
  const body = lines.slice(headerIdx + 1, end).join("\n");
  const re = new RegExp(`\\b${varName}\\b`);
  if (!re.test(body)) {
    lines[headerIdx] = lines[headerIdx].replace(`(${varName})`, `(_)`);
    // Also handle `fn from(v: T) -> Self {` → `fn from(_: T) -> Self {`
    lines[headerIdx] = lines[headerIdx].replace(
      new RegExp(`\\b${varName}:`),
      `_${varName}:`,
    );
  }
}

/**
 * Post-emission helper: if a `let ${varName} = ...;` (or `let mut`)
 * binding is never referenced in the body that follows, prefix the
 * binding name with `_` to silence `unused variable`.
 */
function prefixLetBindingIfUnused(
  lines: string[],
  lineIdx: number,
  varName: string,
  bodyEndIdx?: number,
): void {
  const end = bodyEndIdx ?? lines.length;
  const body = lines.slice(lineIdx + 1, end).join("\n");
  const re = new RegExp(`\\b${varName}\\b`);
  if (!re.test(body)) {
    lines[lineIdx] = lines[lineIdx].replace(
      new RegExp(`(let(?:\\s+mut)?\\s+)${varName}\\b`),
      `$1_${varName}`,
    );
  }
}

/**
 * Post-emission helper: if the body after `lineIdx` never mutates the
 * variable bound on that line (via `.insert(`, `.entry(`, `.push(`,
 * `.remove(`, `.clear(`, `.extend(`, `= ...`), demote `let mut foo`
 * to `let foo` to silence the `variable does not need to be mutable`
 * lint.
 *
 * The line at `lineIdx` must contain `let mut ${varName}` for this to
 * do anything.
 */
function demoteLetMutIfNeverMutated(
  lines: string[],
  lineIdx: number,
  varName: string,
  bodyEndIdx?: number,
): void {
  const end = bodyEndIdx ?? lines.length;
  const body = lines.slice(lineIdx + 1, end).join("\n");
  // Mutation signatures we know the generator can emit for the typical
  // bindings (HashMap, Vec, BitStreamDecoder, etc).
  const mutators = [
    `${varName}.insert(`,
    `${varName}.entry(`,
    `${varName}.push(`,
    `${varName}.remove(`,
    `${varName}.clear(`,
    `${varName}.extend(`,
    `${varName} = `,
    `${varName} +=`,
    `${varName} -=`,
    `${varName} *=`,
    `${varName} /=`,
    `&mut ${varName}`,
  ];
  if (!mutators.some((m) => body.includes(m))) {
    lines[lineIdx] = lines[lineIdx].replace(
      `let mut ${varName}`,
      `let ${varName}`,
    );
  }
}

function generateDiscriminatedUnion(name: string, unionDef: any, defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema): string[] {
  const lines: string[] = [];
  const discriminator = unionDef.discriminator;
  const variants = unionDef.variants || [];
  const bitOrder = mapBitOrder(defaultBitOrder);

  // Deduplicate variants by target type (multiple discriminator values may map to the same variant type)
  const uniqueVariants: any[] = [];
  const seenVariantTypes = new Set<string>();
  for (const variant of variants) {
    if (seenVariantTypes.has(variant.type)) continue;
    seenVariantTypes.add(variant.type);
    uniqueVariants.push(variant);
  }

  // Generate enum definition - variants wrap Output types for composite types, plain types otherwise
  lines.push(`#[derive(Debug, Clone, PartialEq)]`);
  lines.push(`pub enum ${name} {`);
  for (const variant of uniqueVariants) {
    const variantTypeName = toRustTypeName(variant.type);
    const needsSuffix = typeNeedsInputOutputSuffix(variant.type, schema);
    const wrappedType = needsSuffix ? `${variantTypeName}Output` : variantTypeName;
    lines.push(`    ${variantTypeName}(${wrappedType}),`);
  }
  lines.push(`}`);
  lines.push(``);

  // Generate impl block
  lines.push(`impl ${name} {`);

  // Encoding needs a context not only for direct back-reference variants, but
  // also when a composite variant contains nested structs whose own encoders
  // consume parent context. Previously those arms emitted `ctx.extend_with_parent`
  // inside a context-free `encode_into`, producing uncompilable Rust.
  const hasBackRefVariants = unionHasBackReferenceVariant(unionDef, schema);
  const anyVariantHasNestedStructNeedingContext = variants.some((variant: any) => {
    const typeDef = schema.types[variant.type];
    if (!typeDef || !("sequence" in typeDef)) return false;
    return ((typeDef as any).sequence as Field[]).some((field: any) => {
      if (!field.name || field.type === "padding" || field.computed || field.const != null) return false;
      const nestedType = schema.types?.[field.type as string];
      if (!nestedType || !("sequence" in nestedType)) return false;
      const nestedSequence = (nestedType as any).sequence as Field[];
      return typeHasParentReferences(nestedSequence) || hasNestedStructFields(nestedSequence, schema);
    });
  });
  const anyVariantNeedsEncodeContext =
    hasBackRefVariants ||
    variants.some((variant: any) => variantTypeNeedsEncodeContext(variant.type, schema)) ||
    anyVariantHasNestedStructNeedingContext ||
    variants.some((variant: any) => typeTransitivelyContainsBackReference(variant.type, schema));

  // Generate encode method
  // For variants with simple types (no Input/Output separation), we can call encode() directly
  // For composite types wrapped in Output, encode all their fields inline
  emitEncodeMeasuring(lines, anyVariantNeedsEncodeContext);
  if (anyVariantNeedsEncodeContext) {
    lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into_with_context(&mut encoder, &EncodeContext::new())?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
    lines.push(`        self.encode_into_with_context(encoder, &EncodeContext::new())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into_with_context(&mut encoder, ctx)?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {`);
  } else {
    lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into(&mut encoder)?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
  }
  lines.push(`        match self {`);
  for (const variant of uniqueVariants) {
    const variantTypeName = toRustTypeName(variant.type);
    const needsSuffix = typeNeedsInputOutputSuffix(variant.type, schema);
    const typeDef = schema.types[variant.type];
    const variantIsBackRef = typeDef && "type" in typeDef && (typeDef as any).type === "back_reference";
    const variantIsString = typeDef && "type" in typeDef && (typeDef as any).type === "string";

    if (needsSuffix && typeDef && "sequence" in typeDef) {
      // Composite type wrapped in Output - encode all fields inline
      const sequence = (typeDef as any).sequence;
      const variantArmHeaderIdx = lines.length;
      lines.push(`            ${name}::${variantTypeName}(v) => {`);
      const rustEndianness = mapEndianness(defaultEndianness);

      // Check if any sub-field is a nested struct that needs parent context from this variant
      const variantHasNestedStructNeedingContext = sequence.some((f: any) => {
        if (!f.name || f.type === "padding" || (f as any).computed || (f as any).const != null) return false;
        const fTypeDef = schema.types?.[f.type as string];
        if (!fTypeDef || !("sequence" in fTypeDef)) return false;
        const fSeq = (fTypeDef as any).sequence as Field[];
        return typeHasParentReferences(fSeq) || hasNestedStructFields(fSeq, schema);
      });

      // Build per-variant context if needed
      let variantFieldsLineIdx = -1;
      let variantCtxLineIdx = -1;
      if (variantHasNestedStructNeedingContext) {
        lines.push(`                // Build per-variant context for nested struct sub-fields`);
        variantFieldsLineIdx = lines.length;
        lines.push(`                let mut variant_fields: HashMap<std::string::String, FieldValue> = HashMap::new();`);
        for (const vf of sequence) {
          const vfAny = vf as any;
          if (!vf.name || vf.type === "padding" || vfAny.computed || vfAny.const != null) continue;
          // Skip the nested struct fields themselves — they consume context, they don't provide it
          const vfTypeDef = schema.types?.[vf.type as string];
          const vfIsNestedStruct = vfTypeDef && "sequence" in vfTypeDef;
          if (vfIsNestedStruct) continue;

          const vfRustName = toRustFieldName(vf.name);
          const vfType = vf.type as string;
          if (vfType === "string") {
            lines.push(`                variant_fields.insert("${vf.name}".to_string(), FieldValue::String(v.${vfRustName}.clone()));`);
          } else if (vfType === "array" && (vf as any).items?.type === "uint8") {
            lines.push(`                variant_fields.insert("${vf.name}".to_string(), FieldValue::Bytes(v.${vfRustName}.clone()));`);
          } else if (["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64"].includes(vfType)) {
            const conversion = getFieldValueConversion(vf);
            lines.push(`                variant_fields.insert("${vf.name}".to_string(), ${conversion}(v.${vfRustName}));`);
          }
        }
        variantCtxLineIdx = lines.length;
        lines.push(`                let variant_ctx = ctx.extend_with_parent(variant_fields);`);
      }

      for (const field of sequence) {
        if (!field.name || field.type === "padding") continue;
        const fieldName = toRustFieldName(field.name);
        const fieldEndianness = field.endianness ? mapEndianness(field.endianness) : rustEndianness;

        // Handle computed fields - compute value inline rather than reading from struct
        // Only handle simple local targets (no parent refs or selectors)
        const fieldAny = field as any;
        if (fieldAny.computed) {
          const computed = fieldAny.computed;
          const target = computed.target as string | undefined;
          const isSimpleTarget = target && !target.startsWith("../") && !target.includes("[") && !target.includes("<");

          if (isSimpleTarget) {
            if (computed.type === "length_of") {
              const targetRust = toRustFieldName(target);
              const computedVarName = `${fieldName}_computed`;

              // Find the target field to determine what length calculation to use
              const targetField = sequence.find((f: any) => f.name === target);
              const targetType = targetField?.type as string | undefined;
              const isCompositeTarget = targetType && schema.types && schema.types[targetType] && targetType !== "array";

              if (isCompositeTarget) {
                // Composite type - convert Output to Input and encode to measure byte length
                const compositeRustName = toRustTypeName(targetType!);
                const compositeNeedsSuffix = typeNeedsInputOutputSuffix(targetType!, schema);
                if (compositeNeedsSuffix) {
                  lines.push(`                let ${computedVarName} = ${compositeRustName}Input::from(v.${targetRust}.clone()).encode_measuring()?.len();`);
                } else {
                  lines.push(`                let ${computedVarName} = v.${targetRust}.encode_measuring()?.len();`);
                }
              } else {
                // Array, string, or primitive - use .len()
                lines.push(`                let ${computedVarName} = v.${targetRust}.len();`);
              }

                if (computed.offset !== undefined && computed.offset !== 0) {
                  lines.push(`                let ${computedVarName} = ${computedVarName} + ${computed.offset};`);
                }
                lines.push(...generateComputedFieldWrite(field, computedVarName, fieldEndianness, "                "));
                continue;
            } else if (computed.type === "count_of") {
              const targetRust = toRustFieldName(target);
              const computedVarName = `${fieldName}_computed`;
              lines.push(`                let ${computedVarName} = v.${targetRust}.len();`);
              lines.push(...generateComputedFieldWrite(field, computedVarName, fieldEndianness, "                "));
              continue;
            } else if (computed.type === "crc32_of") {
              const targetRust = toRustFieldName(target);
              const crcInputVar = `${fieldName}_crc_input`;
              lines.push(`                let ${crcInputVar}: Vec<u8> = v.${targetRust}.iter().cloned().collect();`);
              lines.push(`                let ${fieldName}_computed = binschema_runtime::crc32(&${crcInputVar});`);
              lines.push(`                encoder.write_uint32(${fieldName}_computed, Endianness::${fieldEndianness});`);
              continue;
            }
          }
          // Fall through for complex targets or other computed types - encode the field value as-is
        }

        // Encode each field from the Output struct
        switch (field.type) {
          case "uint8":
            lines.push(`                encoder.write_uint8(v.${fieldName});`);
            break;
          case "uint16":
            lines.push(`                encoder.write_uint16(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "uint32":
            lines.push(`                encoder.write_uint32(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "uint64":
            lines.push(`                encoder.write_uint64(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "int8":
            lines.push(`                encoder.write_int8(v.${fieldName});`);
            break;
          case "int16":
            lines.push(`                encoder.write_int16(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "int32":
            lines.push(`                encoder.write_int32(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "int64":
            lines.push(`                encoder.write_int64(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "float32":
            lines.push(`                encoder.write_float32(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "float64":
            lines.push(`                encoder.write_float64(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "string": {
            const strLines = generateEncodeString(field, `v.${fieldName}`, defaultEndianness, "                ");
            lines.push(...strLines);
            break;
          }
          case "varlength": {
            const vlEnc = (field as any).encoding || "der";
            lines.push(emitRustVarlengthWrite("                ", `v.${fieldName}`, vlEnc));
            break;
          }
          case "bool":
            lines.push(`                encoder.write_uint8(if v.${fieldName} { 1 } else { 0 });`);
            break;
          case "bytes":
            // Delegate to the inliner's existing array<uint8> path by faking a synthetic array field.
            lines.push(...generateInlineBytesEncode(field as any, `v.${fieldName}`, "                ", defaultEndianness, fieldEndianness, schema));
            break;
          case "array": {
            // Delegate to the shared inline-array encoder so every primitive
            // item type (uint8…uint64, int8…int64, float32/64, bool, …) plus
            // length-prefix emission is handled once. The previous hand-rolled
            // switch silently NotImplemented'd anything beyond uint8/16/32 and
            // never wrote the length prefix.
            lines.push(...generateInlineArrayEncode(field as any, `v.${fieldName}`, "                ", defaultEndianness, fieldEndianness, schema));
            break;
          }
          case "optional":
            lines.push(...generateInlineOptionalEncode(field, `v.${fieldName}`, (field as any).endianness || defaultEndianness, "                ", schema));
            break;
          default: {
            const typeDef2 = schema.types[field.type];
            const needsSuffix2 = typeNeedsInputOutputSuffix(field.type, schema);
            if (typeDef2 && !needsSuffix2) {
              lines.push(`                v.${fieldName}.encode_into(encoder)?;`);
            } else if (typeDef2 && isCompositeType(field.type, schema)) {
              // Composite type that needs Input/Output split - convert Output to Input and call encode()
              const refTypeName = toRustTypeName(field.type);
              // Check if this nested struct type needs context from the variant
              const nestedTypeDef = schema.types[field.type];
              const nestedSeq = nestedTypeDef && "sequence" in nestedTypeDef ? (nestedTypeDef as any).sequence as Field[] : [];
              const nestedNeedsCtx = nestedSeq.length > 0 && (typeHasParentReferences(nestedSeq) || hasNestedStructFields(nestedSeq, schema));
              if (nestedNeedsCtx && variantHasNestedStructNeedingContext) {
                lines.push(`                ${refTypeName}Input::from(v.${fieldName}.clone()).encode_into_with_context(encoder, &variant_ctx)?;`);
              } else {
                lines.push(`                ${refTypeName}Input::from(v.${fieldName}.clone()).encode_into(encoder)?;`);
              }
            } else {
              lines.push(`                return Err(binschema_runtime::BinSchemaError::NotImplemented("encoding field '${field.name}' of type '${field.type}' in discriminated union variant".to_string()));`);
            }
            break;
          }
        }
      }
      lines.push(`            }`);
      // If the variant arm's body never references `v` (e.g. a tag-only
      // variant whose sole field is a const), rust would warn
      // `unused variable: v`. Rewrite the binding to `_`.
      rewriteBindingIfUnused(lines, variantArmHeaderIdx);
      // The `variant_fields` HashMap may have nothing to .insert() if the
      // variant's sequence is all const/computed/nested-struct fields, and
      // `variant_ctx` may go unused if no nested struct consumes it.
      if (variantFieldsLineIdx >= 0) {
        demoteLetMutIfNeverMutated(lines, variantFieldsLineIdx, "variant_fields");
        prefixLetBindingIfUnused(lines, variantCtxLineIdx, "variant_ctx");
      }
    } else if (needsSuffix) {
      // Composite type alias with Input/Output split - convert Output to Input and encode directly
      lines.push(`            ${name}::${variantTypeName}(v) => {`);
      lines.push(`                ${variantTypeName}Input::from(v.clone()).encode_into(encoder)?;`);
      lines.push(`            }`);
    } else if (hasBackRefVariants && variantIsBackRef) {
      // Back-reference variant with compression context — call encode_into_with_context
      lines.push(`            ${name}::${variantTypeName}(v) => {`);
      lines.push(`                let item_ctx = ctx.with_base_offset(encoder.byte_offset());`);
      lines.push(`                v.encode_into_with_context(encoder, &item_ctx)?;`);
      lines.push(`            }`);
    } else if (hasBackRefVariants && variantIsString) {
      // Non-reference string variant in union with back_references — register in compression dict
      // NOTE: Strings need materialized bytes for dict registration
      lines.push(`            ${name}::${variantTypeName}(v) => {`);
      lines.push(`                let bytes = v.encode()?;`);
      lines.push(`                // Register non-reference string in compression dict`);
      lines.push(`                if let Some(dict) = ctx.compression_dict() {`);
      lines.push(`                    dict.borrow_mut().entry(bytes.clone()).or_insert(encoder.byte_offset());`);
      lines.push(`                }`);
      lines.push(`                for b in bytes { encoder.write_uint8(b); }`);
      lines.push(`            }`);
    } else {
      // Simple type - encode directly into encoder
      lines.push(`            ${name}::${variantTypeName}(v) => {`);
      lines.push(`                v.encode_into(encoder)?;`);
      lines.push(`            }`);
    }
  }
  lines.push(`        }`);
  lines.push(`        Ok(())`);
  lines.push(`    }`);
  lines.push(``);

  // Check if any variant needs decode context
  const typesNeedingContext = getTypesNeedingDecodeContext(schema);
  const anyVariantNeedsContext = variants.some((v: any) => typesNeedingContext.has(v.type));

  // Generate decode method
  lines.push(`    pub fn decode(bytes: &[u8]) -> Result<Self> {`);
  lines.push(`        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::${bitOrder});`);
  if (anyVariantNeedsContext) {
    lines.push(`        Self::decode_with_decoder_and_context(&mut decoder, None)`);
  } else {
    lines.push(`        Self::decode_with_decoder(&mut decoder)`);
  }
  lines.push(`    }`);
  lines.push(``);

  // Generate decode_with_decoder method
  lines.push(`    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
  if (anyVariantNeedsContext) {
    lines.push(`        Self::decode_with_decoder_and_context(decoder, None)`);
    lines.push(`    }`);
    lines.push(``);

    // Context-aware version
    lines.push(`    pub fn decode_with_decoder_and_context(decoder: &mut BitStreamDecoder, ctx: Option<&HashMap<std::string::String, u64>>) -> Result<Self> {`);
  }

  // Handle peek-based discriminator
  if (discriminator.peek) {
    const peekType = discriminator.peek;
    const peekEndianness = discriminator.endianness || defaultEndianness;
    const rustEndianness = mapEndianness(peekEndianness);

    // Generate peek call
    switch (peekType) {
      case "uint8":
        lines.push(`        let value = decoder.peek_uint8()?;`);
        break;
      case "uint16":
        lines.push(`        let value = decoder.peek_uint16(Endianness::${rustEndianness})?;`);
        break;
      case "uint32":
        lines.push(`        let value = decoder.peek_uint32(Endianness::${rustEndianness})?;`);
        break;
    }

    // Generate match arms based on variant conditions
    lines.push(`        // Match on discriminator value`);

    // Find fallback variant (no 'when' condition)
    const fallbackVariant = variants.find((v: any) => !v.when);
    const conditionalVariants = variants.filter((v: any) => v.when);

    // Generate if/else chain for conditions
    for (let i = 0; i < conditionalVariants.length; i++) {
      const variant = conditionalVariants[i];
      const variantTypeName = toRustTypeName(variant.type);
      const needsSuffix = typeNeedsInputOutputSuffix(variant.type, schema);
      const decodeTypeName = needsSuffix ? `${variantTypeName}Output` : variantTypeName;
      const condition = translateConditionToRust(variant.when);
      const variantNeedsContext = typesNeedingContext.has(variant.type);

      if (i === 0) {
        lines.push(`        if ${condition} {`);
      } else {
        lines.push(`        } else if ${condition} {`);
      }
      if (variantNeedsContext && anyVariantNeedsContext) {
        lines.push(`            Ok(${name}::${variantTypeName}(${decodeTypeName}::decode_with_decoder_and_context(decoder, ctx)?))`);
      } else {
        lines.push(`            Ok(${name}::${variantTypeName}(${decodeTypeName}::decode_with_decoder(decoder)?))`);
      }
    }

    // Handle fallback or error
    if (fallbackVariant) {
      const variantTypeName = toRustTypeName(fallbackVariant.type);
      const needsSuffix = typeNeedsInputOutputSuffix(fallbackVariant.type, schema);
      const decodeTypeName = needsSuffix ? `${variantTypeName}Output` : variantTypeName;
      const variantNeedsContext = typesNeedingContext.has(fallbackVariant.type);

      if (conditionalVariants.length > 0) {
        lines.push(`        } else {`);
        if (variantNeedsContext && anyVariantNeedsContext) {
          lines.push(`            Ok(${name}::${variantTypeName}(${decodeTypeName}::decode_with_decoder_and_context(decoder, ctx)?))`);
        } else {
          lines.push(`            Ok(${name}::${variantTypeName}(${decodeTypeName}::decode_with_decoder(decoder)?))`);
        }
        lines.push(`        }`);
      } else {
        if (variantNeedsContext && anyVariantNeedsContext) {
          lines.push(`        Ok(${name}::${variantTypeName}(${decodeTypeName}::decode_with_decoder_and_context(decoder, ctx)?))`);
        } else {
          lines.push(`        Ok(${name}::${variantTypeName}(${decodeTypeName}::decode_with_decoder(decoder)?))`);
        }
      }
    } else {
      if (conditionalVariants.length > 0) {
        lines.push(`        } else {`);
        lines.push(`            Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("unknown discriminator value: {}", value)))`);
        lines.push(`        }`);
      } else {
        lines.push(`        Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("unknown discriminator value: {}", value)))`);
      }
    }
  } else if (discriminator.field) {
    // Field-based discriminator - would need context from parent
    lines.push(`        // Field-based discriminator not yet fully supported`);
    lines.push(`        Err(binschema_runtime::BinSchemaError::NotImplemented("field-based discriminator".to_string()))`);
  }

  lines.push(`    }`);
  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Translates a condition expression from schema format to Rust
 * e.g., "value == 0x01" -> "value == 0x01"
 * e.g., "value >= 0xC0" -> "value >= 0xC0"
 * e.g., "value !== 0xFF" -> "value != 0xFF"
 */
function translateConditionToRust(condition: string): string {
  // Replace JavaScript !== with Rust !=
  let rustCondition = condition.replace(/!==/g, '!=');
  // Replace JavaScript === with Rust ==
  rustCondition = rustCondition.replace(/===/g, '==');
  return rustCondition;
}

/**
 * Check if field is conditional
 * Note: padding fields are never considered conditional (they don't have values)
 */
function isFieldConditional(field: Field): boolean {
  // Padding fields are never conditional (they don't produce values)
  if (field.type === "padding") {
    return false;
  }
  const fieldAny = field as any;
  // Check for conditional property that is not null/undefined
  // (Rust serde serializes Option::None as null in JSON)
  return 'conditional' in fieldAny && fieldAny.conditional != null;
}

// Rust reserved keywords that need r# prefix in conditions (must be defined before usage)
const RUST_RESERVED_KEYWORDS = new Set([
  'as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern',
  'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
  'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct',
  'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while',
  'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final',
  'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try'
]);

/**
 * Convert conditional expression to Rust code
 * E.g., "flags & 0x01" -> "self.flags & 0x01 != 0"
 * E.g., "type == 0x01" -> "self.r#type == 0x01"
 * E.g., "header.flags & 0x01" -> "self.header.as_ref().map_or(false, |h| h.flags & 0x01 != 0)"
 *       (when header is a conditional field)
 *
 * For encoding, the base is "self." - accessing struct fields
 * For decoding, the base is just the variable name (empty string)
 *
 * @param condition - The condition expression from the schema
 * @param basePath - The base path prefix ("self." for encoding, "" for decoding)
 * @param allFields - All fields in the struct, to check which are conditional
 */
function convertConditionalToRust(condition: string | any, basePath: string, allFields?: Field[]): string {
  // Handle null/undefined conditions
  if (condition === null || condition === undefined) {
    return "true"; // Default to always true if no condition
  }

  // Handle non-string conditions (could be an object or other type)
  if (typeof condition !== 'string') {
    // Try to convert to string if possible
    condition = String(condition);
  }

  // First, translate JavaScript operators to Rust
  let rustCondition = translateConditionToRust(condition);

  // Check if this is a bitwise AND expression without comparison (e.g., "flags & 0x01")
  // In JavaScript, this is truthy if non-zero, but in Rust we need explicit comparison
  const isBitwiseOnly = /^[\w.]+\s*&\s*0x[0-9a-fA-F]+$/.test(rustCondition.trim()) ||
                        /^[\w.]+\s*&\s*\d+$/.test(rustCondition.trim());

  // Build a set of conditional field names for quick lookup
  const conditionalFields = new Set<string>();
  if (allFields) {
    for (const field of allFields) {
      if (field.name && isFieldConditional(field)) {
        conditionalFields.add(field.name);
      }
    }
  }

  // Replace field references with the base path and escape reserved keywords
  // Match field paths (including dotted paths like header.flags) as a single unit
  const withBasePath = rustCondition.replace(
    /\b([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*)\b(?!\s*\()/g,
    (match, fieldPath) => {
      // Don't replace hex prefixes, logical keywords, or operators
      if (['0x', 'and', 'or', 'not', 'true', 'false'].includes(fieldPath.toLowerCase())) {
        return match;
      }

      // Split the path into components
      const parts = fieldPath.split('.');

      // Escape reserved keywords in all parts
      const escapedParts = parts.map((part: string) =>
        RUST_RESERVED_KEYWORDS.has(part) ? `r#${part}` : part
      );

      // Check if the first component is a conditional field (Option type)
      const firstField = parts[0];
      if (parts.length > 1 && conditionalFields.has(firstField)) {
        // Generate Option-safe access: field.as_ref().map_or(false, |f| f.rest_of_path OP VALUE)
        // For now, we'll mark this for special handling by returning a placeholder
        // that will be processed later
        const restPath = escapedParts.slice(1).join('.');
        const escapedFirst = escapedParts[0];
        // Return a special marker that we'll process after the full expression is built
        return `__OPTION_ACCESS__${basePath}${escapedFirst}__SEP__${restPath}__END__`;
      }

      // Simple path - just add the base path prefix
      return `${basePath}${escapedParts.join('.')}`;
    }
  );

  // Process Option access markers
  // Pattern: __OPTION_ACCESS__self.header__SEP__flags__END__ & 0x01
  // Should become: self.header.as_ref().map_or(false, |h| h.flags & 0x01 != 0)
  const optionAccessPattern = /__OPTION_ACCESS__([^_]+)__SEP__([^_]+)__END__/;
  const optionMatch = withBasePath.match(optionAccessPattern);

  if (optionMatch) {
    const optionField = optionMatch[1]; // e.g., "self.header"
    const innerPath = optionMatch[2];   // e.g., "flags"

    // Extract the rest of the expression after the option access
    const afterOption = withBasePath.substring(optionMatch.index! + optionMatch[0].length);

    // Build the inner condition (what goes inside the closure)
    let innerCondition = `h.${innerPath}${afterOption}`;

    // Add != 0 for bitwise expressions if needed
    if (isBitwiseOnly) {
      innerCondition = `${innerCondition} != 0`;
    }

    // Generate Option-safe access
    return `${optionField}.as_ref().map_or(false, |h| ${innerCondition})`;
  }

  // For bitwise-only expressions, add "!= 0" to make it a boolean
  if (isBitwiseOnly) {
    return `${withBasePath} != 0`;
  }

  return withBasePath;
}

/**
 * Emits `encode_measuring`, for callers that encode a value only to learn its size (a
 * length_of target, the offsets preceding an array) and discard the bytes. It runs in a
 * measuring context, where a selector lookup that cannot resolve yet yields a placeholder
 * instead of an error. Every other encode is strict: see `EncodeContext::corresponding_position`.
 *
 * @param needsContext - the type has `encode_with_context`
 * @param delegate - expression that encodes in measuring mode, replacing the default body
 */
function emitEncodeMeasuring(lines: string[], needsContext: boolean, options: { ensureDict?: boolean; delegate?: string } = {}): void {
  lines.push(`    pub fn encode_measuring(&self) -> Result<Vec<u8>> {`);
  if (options.delegate) {
    lines.push(`        ${options.delegate}`);
  } else if (!needsContext) {
    lines.push(`        self.encode()`);
  } else if (options.ensureDict) {
    lines.push(`        let mut ctx = EncodeContext::measuring();`);
    lines.push(`        ctx.ensure_compression_dict();`);
    lines.push(`        self.encode_with_context(&ctx)`);
  } else {
    lines.push(`        self.encode_with_context(&EncodeContext::measuring())`);
  }
  lines.push(`    }`);
  lines.push(``);
}

/**
 * Arm for a corresponding<T> sub-field lookup (length_of, crc32_of) that found no array or
 * item. Only a measuring encode may continue, since the context is not filled yet; for the
 * real encode the target does not exist, so it fails as the TypeScript generator does.
 */
function correspondingMissingArm(ctxRef: string, arrayPath: string, filterType: string): string {
  return `if ${ctxRef}.is_measuring() { 0 } else { return Err(binschema_runtime::BinSchemaError::InvalidValue("corresponding<${filterType}> selector found no item in '${arrayPath}'".to_string())) }`;
}

/**
 * Collects all inline choice and discriminated_union types from the schema
 * Returns a map of enum name -> array of variant type names
 */
/**
 * Compute the inline enum name from parent type + field name.
 * E.g., parentType="FloorEntry", fieldName="data" → "FloorEntryData"
 */
function inlineEnumName(parentTypeName: string, fieldName: string): string {
  return `${toRustTypeName(parentTypeName)}${toRustTypeName(fieldName)}`;
}

function collectInlineUnionTypes(schema: BinarySchema): Record<string, string[]> {
  const unionEnums: Record<string, string[]> = {};

  function visitField(field: any, parentTypeName: string): void {
    if (!field) return;

    // Handle choice types
    if (field.type === "choice" && field.choices) {
      const choiceTypes = field.choices.map((c: any) => c.type);
      const enumName = inlineEnumName(parentTypeName, field.name || "");
      unionEnums[enumName] = choiceTypes;
    }

    // Handle inline discriminated_union fields
    if (field.type === "discriminated_union" && field.variants) {
      const variantTypes = field.variants.map((v: any) => v.type);
      const enumName = inlineEnumName(parentTypeName, field.name || "");
      unionEnums[enumName] = variantTypes;
    }

    // Recurse into array items — use the array field's name for the enum name
    if (field.type === "array" && field.items) {
      const items = { ...field.items, name: field.name };
      visitField(items, parentTypeName);
    }
  }

  for (const [typeName, typeDef] of Object.entries(schema.types)) {
    if ("sequence" in (typeDef as any)) {
      for (const field of (typeDef as any).sequence) {
        visitField(field, typeName);
      }
      // Inline discriminated union instances get an enum named after the parent and
      // the instance, the same shape as an inline union field
      for (const instance of (typeDef as any).instances || []) {
        if (typeof instance.type === "object" && Array.isArray(instance.type.variants)) {
          unionEnums[inlineEnumName(typeName, instance.name)] = instance.type.variants.map((v: any) => v.type);
        }
      }
    }
  }

  return unionEnums;
}

/**
 * Generates an enum for inline union types (choice or discriminated_union)
 * Uses Output types for variants since these are created during decoding
 */
function generateUnionEnum(enumName: string, variantTypes: string[], defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema): string[] {
  const lines: string[] = [];
  const bitOrder = mapBitOrder(defaultBitOrder);

  // Check if any variant needs decode context
  const typesNeedingContext = getTypesNeedingDecodeContext(schema);
  const anyVariantNeedsContext = variantTypes.some(t => typesNeedingContext.has(t));

  // Generate enum definition - variants wrap Output types for composite types, plain types otherwise
  lines.push(`#[derive(Debug, Clone, PartialEq)]`);
  lines.push(`pub enum ${enumName} {`);
  for (const typeName of variantTypes) {
    const rustTypeName = toRustTypeName(typeName);
    const needsSuffix = typeNeedsInputOutputSuffix(typeName, schema);
    const wrappedType = needsSuffix ? `${rustTypeName}Output` : rustTypeName;
    lines.push(`    ${rustTypeName}(${wrappedType}),`);
  }
  lines.push(`}`);
  lines.push(``);

  // Check if any variant needs encode context (parent refs or selectors in computed fields,
  // OR has nested struct sub-fields that need parent context from the variant)
  const anyVariantHasNestedStructNeedingContext = variantTypes.some(t => {
    const td = schema.types[t];
    if (!td || !("sequence" in td)) return false;
    return ((td as any).sequence as any[]).some((f: any) => {
      if (!f.name || f.type === "padding" || f.computed || f.const != null) return false;
      const fTypeDef = schema.types?.[f.type as string];
      if (!fTypeDef || !("sequence" in fTypeDef)) return false;
      const fSeq = (fTypeDef as any).sequence as Field[];
      return typeHasParentReferences(fSeq) || hasNestedStructFields(fSeq, schema);
    });
  });
  // Check if any variant transitively contains back_references
  const anyVariantContainsBackRef = variantTypes.some(t => typeTransitivelyContainsBackReference(t, schema));

  const anyVariantNeedsEncodeContext = variantTypes.some(t => variantTypeNeedsEncodeContext(t, schema)) || anyVariantHasNestedStructNeedingContext || anyVariantContainsBackRef;

  // Generate impl block
  lines.push(`impl ${enumName} {`);

  // Generate encode method - delegates to encode_with_context if any variant needs context
  emitEncodeMeasuring(lines, anyVariantNeedsEncodeContext);
  if (anyVariantNeedsEncodeContext) {
    lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into_with_context(&mut encoder, &EncodeContext::new())?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
    lines.push(`        self.encode_into_with_context(encoder, &EncodeContext::new())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into_with_context(&mut encoder, ctx)?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    var inlineDuEncodeIntoCtxSigIdx = lines.length;
    lines.push(`    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {`);
  } else {
    lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into(&mut encoder)?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
    var inlineDuEncodeIntoCtxSigIdx = -1;
  }
  lines.push(`        match self {`);
  for (const typeName of variantTypes) {
    const rustTypeName = toRustTypeName(typeName);
    const typeDef = schema.types[typeName];
    if (typeDef && "sequence" in typeDef) {
      const sequence = (typeDef as any).sequence;
      const inlineVariantArmHeaderIdx = lines.length;
      lines.push(`            ${enumName}::${rustTypeName}(v) => {`);
      const rustEndianness = mapEndianness(defaultEndianness);

      // Check if any sub-field is a nested struct that needs parent context from this variant
      const variantHasNestedStructNeedingContext = sequence.some((f: any) => {
        if (!f.name || f.type === "padding" || (f as any).computed || (f as any).const != null) return false;
        const fTypeDef = schema.types?.[f.type as string];
        if (!fTypeDef || !("sequence" in fTypeDef)) return false;
        const fSeq = (fTypeDef as any).sequence as Field[];
        return typeHasParentReferences(fSeq) || hasNestedStructFields(fSeq, schema);
      });

      // Build per-variant context if needed
      let inlineVariantFieldsLineIdx = -1;
      let inlineVariantCtxLineIdx = -1;
      if (variantHasNestedStructNeedingContext) {
        lines.push(`                // Build per-variant context for nested struct sub-fields`);
        inlineVariantFieldsLineIdx = lines.length;
        lines.push(`                let mut variant_fields: HashMap<std::string::String, FieldValue> = HashMap::new();`);
        for (const vf of sequence) {
          const vfAny = vf as any;
          if (!vf.name || vf.type === "padding" || vfAny.computed || vfAny.const != null) continue;
          const vfTypeDef = schema.types?.[vf.type as string];
          const vfIsNestedStruct = vfTypeDef && "sequence" in vfTypeDef;
          if (vfIsNestedStruct) continue;

          const vfRustName = toRustFieldName(vf.name);
          const vfType = vf.type as string;
          if (vfType === "string") {
            lines.push(`                variant_fields.insert("${vf.name}".to_string(), FieldValue::String(v.${vfRustName}.clone()));`);
          } else if (vfType === "array" && (vf as any).items?.type === "uint8") {
            lines.push(`                variant_fields.insert("${vf.name}".to_string(), FieldValue::Bytes(v.${vfRustName}.clone()));`);
          } else if (["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64"].includes(vfType)) {
            const conversion = getFieldValueConversion(vf);
            lines.push(`                variant_fields.insert("${vf.name}".to_string(), ${conversion}(v.${vfRustName}));`);
          }
        }
        inlineVariantCtxLineIdx = lines.length;
        lines.push(`                let variant_ctx = EncodeContext::new().extend_with_parent(variant_fields);`);
      }

      for (const field of sequence) {
        if (!field.name || field.type === "padding") continue;
        const fieldName = toRustFieldName(field.name);
        const fieldEndianness = field.endianness ? mapEndianness(field.endianness) : rustEndianness;

        // Handle const fields - write the constant value directly
        const fieldAny = field as any;
        if (fieldAny.const != null) {
          lines.push(...generateEncodeConstField(field, fieldAny.const, defaultEndianness, "                "));
          continue;
        }

        // Handle computed fields - compute value inline rather than reading from struct
        if (fieldAny.computed) {
          const computed = fieldAny.computed;
          const target = computed.target as string | undefined;
          const isSimpleTarget = target && !target.startsWith("../") && !target.includes("[") && !target.includes("<");

          if (isSimpleTarget) {
            // Simple local target - compute inline (no context needed)
            if (computed.type === "length_of") {
              const targetRust = toRustFieldName(target);
              const computedVarName = `${fieldName}_computed`;

              // Find the target field to determine what length calculation to use
              const targetField = sequence.find((f: any) => f.name === target);
              const targetType = targetField?.type as string | undefined;
              const isCompositeTarget = targetType && schema.types && schema.types[targetType] && targetType !== "array";

              if (targetType === "discriminated_union") {
                // Discriminated union - encode variant to get byte length
                lines.push(`                let ${computedVarName} = v.${targetRust}.encode_measuring()?.len();`);
              } else if (isCompositeTarget) {
                // Composite type - convert Output to Input and encode to measure byte length
                const compositeRustName = toRustTypeName(targetType!);
                const compositeNeedsSuffix = typeNeedsInputOutputSuffix(targetType!, schema);
                if (compositeNeedsSuffix) {
                  lines.push(`                let ${computedVarName} = ${compositeRustName}Input::from(v.${targetRust}.clone()).encode_measuring()?.len();`);
                } else {
                  lines.push(`                let ${computedVarName} = v.${targetRust}.encode_measuring()?.len();`);
                }
              } else {
                // Array, string, or primitive - use .len()
                lines.push(`                let ${computedVarName} = v.${targetRust}.len();`);
              }

                if (computed.offset !== undefined && computed.offset !== 0) {
                  lines.push(`                let ${computedVarName} = ${computedVarName} + ${computed.offset};`);
                }
                lines.push(...generateComputedFieldWrite(field, computedVarName, fieldEndianness, "                "));
                continue;
            } else if (computed.type === "count_of") {
              const targetRust = toRustFieldName(target);
              const computedVarName = `${fieldName}_computed`;
              lines.push(`                let ${computedVarName} = v.${targetRust}.len();`);
              lines.push(...generateComputedFieldWrite(field, computedVarName, fieldEndianness, "                "));
              continue;
            } else if (computed.type === "crc32_of") {
              const targetRust = toRustFieldName(target);
              const crcInputVar = `${fieldName}_crc_input`;
              lines.push(`                let ${crcInputVar}: Vec<u8> = v.${targetRust}.iter().cloned().collect();`);
              lines.push(`                let ${fieldName}_computed = binschema_runtime::crc32(&${crcInputVar});`);
              lines.push(`                encoder.write_uint32(${fieldName}_computed, Endianness::${fieldEndianness});`);
              continue;
            }
          } else if (anyVariantNeedsEncodeContext && target) {
            // Complex target with parent refs or selectors - use context to compute
            const computedVarName = `${fieldName}_computed`;

            // Handle position_of with first/last selector
            const firstLastInfo = parseFirstLastTarget(target);
            if (firstLastInfo) {
              const { arrayPath, filterType, selector } = firstLastInfo;
              const positionKey = `${arrayPath}_${filterType}`;
              lines.push(`                // Computed field '${field.name}': position_of with ${selector}<${filterType}> selector`);
              if (selector === "first") {
                lines.push(`                let ${computedVarName} = ctx.get_first_position("${positionKey}").unwrap_or(0xFFFFFFFF);`);
              } else {
                lines.push(`                let ${computedVarName} = ctx.get_last_position("${positionKey}").unwrap_or(0xFFFFFFFF);`);
              }
              lines.push(...generateComputedFieldWrite(field, computedVarName, fieldEndianness, "                "));
              continue;
            }

            // Handle position_of with corresponding selector
            const correspondingInfo = parseCorrespondingTarget(target);
            if (correspondingInfo) {
              const { arrayPath, filterType } = correspondingInfo;
              const positionKey = `${arrayPath}_${filterType}`;
              lines.push(`                // Computed field '${field.name}': ${computed.type} with corresponding<${filterType}> selector`);
              // Use the current variant type name for the type index key (not the field name)
              lines.push(`                let ${computedVarName}_type_idx = ctx.get_type_index("${arrayPath}_${typeName}");`);
              lines.push(`                let ${computedVarName}_corr_idx = if ${computedVarName}_type_idx > 0 { ${computedVarName}_type_idx - 1 } else { 0 };`);

              if (computed.type === "position_of") {
                lines.push(`                let ${computedVarName} = ctx.corresponding_position("${positionKey}", ${computedVarName}_corr_idx)?;`);
              } else if (computed.type === "length_of") {
                // length_of with corresponding selector: look up sub-field from Items in parent context
                const { remainingPath } = correspondingInfo;
                const fieldAccess = remainingPath ? remainingPath.slice(1) : ""; // Remove leading "."
                lines.push(`                let ${computedVarName} = match ctx.find_parent_field("${arrayPath}") {`);
                lines.push(`                    Some(array_val) => {`);
                lines.push(`                        match array_val.get_nth_item_of_type("${filterType}", ${computedVarName}_corr_idx) {`);
                if (fieldAccess) {
                  lines.push(`                            Some(item_fields) => {`);
                  lines.push(`                                item_fields.get("${fieldAccess}").map(|v| v.length_of_value()).unwrap_or(0)`);
                  lines.push(`                            },`);
                } else {
                  lines.push(`                            Some(item_fields) => {`);
                  lines.push(`                                item_fields.get("_encoded_size").map(|v| v.length_of_value()).unwrap_or(0)`);
                  lines.push(`                            },`);
                }
                lines.push(`                            None => ${correspondingMissingArm("ctx", arrayPath, filterType)},`);
                lines.push(`                        }`);
                lines.push(`                    },`);
                lines.push(`                    None => ${correspondingMissingArm("ctx", arrayPath, filterType)},`);
                lines.push(`                };`);
              } else if (computed.type === "crc32_of") {
                // crc32_of with corresponding selector: look up sub-field bytes from Items
                const { remainingPath } = correspondingInfo;
                const fieldAccess = remainingPath ? remainingPath.slice(1) : "";
                lines.push(`                let ${computedVarName} = match ctx.find_parent_field("${arrayPath}") {`);
                lines.push(`                    Some(array_val) => {`);
                lines.push(`                        match array_val.get_nth_item_of_type("${filterType}", ${computedVarName}_corr_idx) {`);
                if (fieldAccess) {
                  lines.push(`                            Some(item_fields) => {`);
                  lines.push(`                                item_fields.get("${fieldAccess}").map(|v| binschema_runtime::crc32(&v.to_bytes())).unwrap_or(0)`);
                  lines.push(`                            },`);
                } else {
                  lines.push(`                            Some(item_fields) => {`);
                  lines.push(`                                item_fields.get("_encoded_size").map(|v| binschema_runtime::crc32(&v.to_bytes())).unwrap_or(0)`);
                  lines.push(`                            },`);
                }
                lines.push(`                            None => ${correspondingMissingArm("ctx", arrayPath, filterType)},`);
                lines.push(`                        }`);
                lines.push(`                    },`);
                lines.push(`                    None => ${correspondingMissingArm("ctx", arrayPath, filterType)},`);
                lines.push(`                };`);
              } else if (computed.type === "sum_of_type_sizes") {
                // sum_of_type_sizes with corresponding selector
                const elementType = computed.element_type || filterType;
                lines.push(`                let ${computedVarName} = match ctx.find_parent_field("${arrayPath}") {`);
                lines.push(`                    Some(field_value) => field_value.sum_type_sizes("${elementType}"),`);
                lines.push(`                    None => 0,`);
                lines.push(`                };`);
              } else {
                lines.push(`                let ${computedVarName} = 0_usize; // ${computed.type} with corresponding not fully implemented`);
              }
              lines.push(...generateComputedFieldWrite(field, computedVarName, fieldEndianness, "                "));
              continue;
            }

            // Handle parent reference
            const parentRef = parseParentPath(target);
            if (parentRef) {
              const { levelsUp, fieldName: targetFieldName } = parentRef;
              lines.push(`                // Computed field '${field.name}': ${computed.type} '${target}' (parent reference)`);
              if (computed.type === "length_of") {
                lines.push(`                let ${computedVarName} = match ctx.get_parent_field(${levelsUp}, "${targetFieldName}") {`);
                lines.push(`                    Some(field_value) => field_value.length_of_value(),`);
                lines.push(`                    None => 0,`);
                lines.push(`                };`);
              } else if (computed.type === "count_of") {
                lines.push(`                let ${computedVarName} = match ctx.get_parent_field(${levelsUp}, "${targetFieldName}") {`);
                lines.push(`                    Some(field_value) => field_value.len(),`);
                lines.push(`                    None => 0,`);
                lines.push(`                };`);
              } else if (computed.type === "position_of") {
                const fieldSize = getFieldSize(field);
                lines.push(`                let ${computedVarName} = encoder.byte_offset() + ${fieldSize};`);
              } else if (computed.type === "sum_of_type_sizes") {
                const elementType = computed.element_type || "";
                lines.push(`                let ${computedVarName} = match ctx.get_parent_field(${levelsUp}, "${targetFieldName}") {`);
                lines.push(`                    Some(field_value) => field_value.sum_type_sizes("${elementType}"),`);
                lines.push(`                    None => 0,`);
                lines.push(`                };`);
              } else {
                lines.push(`                let ${computedVarName} = 0_usize; // ${computed.type} with parent ref not fully implemented in choice`);
              }
              if (computed.offset !== undefined && computed.offset !== 0) {
                lines.push(`                let ${computedVarName} = ${computedVarName} + ${computed.offset};`);
              }
              lines.push(...generateComputedFieldWrite(field, computedVarName, fieldEndianness, "                "));
              continue;
            }

            // Unrecognized complex target - fall through to write stored value
          }
          // Fall through for complex targets without context or other computed types - encode the field value as-is
        }

        // Encode each field from the Output struct
        switch (field.type) {
          case "uint8":
            lines.push(`                encoder.write_uint8(v.${fieldName});`);
            break;
          case "uint16":
            lines.push(`                encoder.write_uint16(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "uint32":
            lines.push(`                encoder.write_uint32(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "uint64":
            lines.push(`                encoder.write_uint64(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "int8":
            lines.push(`                encoder.write_int8(v.${fieldName});`);
            break;
          case "int16":
            lines.push(`                encoder.write_int16(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "int32":
            lines.push(`                encoder.write_int32(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "int64":
            lines.push(`                encoder.write_int64(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "float32":
            lines.push(`                encoder.write_float32(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "float64":
            lines.push(`                encoder.write_float64(v.${fieldName}, Endianness::${fieldEndianness});`);
            break;
          case "string": {
            const strLines = generateEncodeString(field, `v.${fieldName}`, defaultEndianness, "                ");
            lines.push(...strLines);
            break;
          }
          case "varlength": {
            const vlEnc = (field as any).encoding || "der";
            lines.push(emitRustVarlengthWrite("                ", `v.${fieldName}`, vlEnc));
            break;
          }
          case "bool":
            lines.push(`                encoder.write_uint8(if v.${fieldName} { 1 } else { 0 });`);
            break;
          case "bytes":
            lines.push(...generateInlineBytesEncode(field as any, `v.${fieldName}`, "                ", defaultEndianness, fieldEndianness, schema));
            break;
          case "array": {
            // Same delegation as the discriminated_union arm — see notes on
            // generateInlineArrayEncode. Covers length-prefix emission plus
            // every primitive item type, not just uint8/16/32.
            lines.push(...generateInlineArrayEncode(field as any, `v.${fieldName}`, "                ", defaultEndianness, fieldEndianness, schema));
            break;
          }
          case "optional":
            lines.push(...generateInlineOptionalEncode(field, `v.${fieldName}`, (field as any).endianness || defaultEndianness, "                ", schema));
            break;
          default: {
            // Check if it's a named type reference with encode method
            const typeDef2 = schema.types[field.type];
            const needsSuffix2 = typeNeedsInputOutputSuffix(field.type, schema);
            if (typeDef2 && !needsSuffix2) {
              // Type without Input/Output split - encode directly
              if (anyVariantContainsBackRef && typeTransitivelyContainsBackReference(field.type, schema)) {
                // Field transitively contains back_references — pass compression context
                lines.push(`                let field_ctx = ctx.with_base_offset(encoder.byte_offset());`);
                lines.push(`                v.${fieldName}.encode_into_with_context(encoder, &field_ctx)?;`);
              } else {
                lines.push(`                v.${fieldName}.encode_into(encoder)?;`);
              }
            } else if (typeDef2 && isCompositeType(field.type, schema)) {
              // Composite type that needs Input/Output split - convert Output to Input and call encode()
              const refTypeName = toRustTypeName(field.type);
              // Check if this nested struct type needs context from the variant
              const nestedTypeDef = schema.types[field.type];
              const nestedSeq = nestedTypeDef && "sequence" in nestedTypeDef ? (nestedTypeDef as any).sequence as Field[] : [];
              const nestedNeedsCtx = nestedSeq.length > 0 && (typeHasParentReferences(nestedSeq) || hasNestedStructFields(nestedSeq, schema));
              if (nestedNeedsCtx && variantHasNestedStructNeedingContext) {
                lines.push(`                ${refTypeName}Input::from(v.${fieldName}.clone()).encode_into_with_context(encoder, &variant_ctx)?;`);
              } else {
                lines.push(`                ${refTypeName}Input::from(v.${fieldName}.clone()).encode_into(encoder)?;`);
              }
            } else {
              // Unknown type - encoding not supported
              lines.push(`                return Err(binschema_runtime::BinSchemaError::NotImplemented("encoding field '${field.name}' of type '${field.type}' in choice variant".to_string()));`);
            }
            break;
          }
        }
      }
      lines.push(`            }`);
      rewriteBindingIfUnused(lines, inlineVariantArmHeaderIdx);
      if (inlineVariantFieldsLineIdx >= 0) {
        demoteLetMutIfNeverMutated(lines, inlineVariantFieldsLineIdx, "variant_fields");
        prefixLetBindingIfUnused(lines, inlineVariantCtxLineIdx, "variant_ctx");
      }
    } else {
      // Non-sequence type - try calling encode()
      if (anyVariantNeedsEncodeContext && typeTransitivelyContainsBackReference(typeName, schema)) {
        // Variant transitively contains back_references — pass compression context
        lines.push(`            ${enumName}::${rustTypeName}(v) => {`);
        lines.push(`                let variant_ctx = ctx.with_base_offset(encoder.byte_offset());`);
        lines.push(`                v.encode_into_with_context(encoder, &variant_ctx)?;`);
        lines.push(`            }`);
      } else {
        lines.push(`            ${enumName}::${rustTypeName}(v) => { v.encode_into(encoder)?; }`);
      }
    }
  }
  lines.push(`        }`);
  lines.push(`        Ok(())`);
  lines.push(`    }`);
  // If `ctx` was never threaded through (no variant references it), rename
  // the parameter so rustc doesn't warn — the API is still
  // `encode_into_with_context` because the caller path needs that name.
  if (inlineDuEncodeIntoCtxSigIdx >= 0) {
    rewriteBindingIfUnused(lines, inlineDuEncodeIntoCtxSigIdx, "ctx");
  }
  lines.push(``);

  // Generate type_name method - returns the original schema type name for sum_of_type_sizes
  lines.push(`    pub fn type_name(&self) -> &'static str {`);
  lines.push(`        match self {`);
  for (const typeName of variantTypes) {
    const rustTypeName = toRustTypeName(typeName);
    lines.push(`            ${enumName}::${rustTypeName}(_) => "${typeName}",`);
  }
  lines.push(`        }`);
  lines.push(`    }`);
  lines.push(``);

  // Generate decode method
  lines.push(`    pub fn decode(bytes: &[u8]) -> Result<Self> {`);
  lines.push(`        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::${bitOrder});`);
  if (anyVariantNeedsContext) {
    lines.push(`        Self::decode_with_decoder_and_context(&mut decoder, None)`);
  } else {
    lines.push(`        Self::decode_with_decoder(&mut decoder)`);
  }
  lines.push(`    }`);
  lines.push(``);

  // Generate decode_with_decoder method
  // Try each variant in order until one succeeds
  lines.push(`    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
  if (anyVariantNeedsContext) {
    lines.push(`        Self::decode_with_decoder_and_context(decoder, None)`);
    lines.push(`    }`);
    lines.push(``);

    // Context-aware version
    lines.push(`    pub fn decode_with_decoder_and_context(decoder: &mut BitStreamDecoder, ctx: Option<&HashMap<std::string::String, u64>>) -> Result<Self> {`);
  }
  lines.push(`        // Union type - try each variant in order until one succeeds`);

  // Generate try-each-variant pattern
  for (let i = 0; i < variantTypes.length; i++) {
    const typeName = variantTypes[i];
    const rustTypeName = toRustTypeName(typeName);
    const variantNeedsContext = typesNeedingContext.has(typeName);

    if (i === 0 && variantTypes.length > 1) {
      // Only needed when there's a follow-up variant to seek back for.
      lines.push(`        let start_pos = decoder.position();`);
    }
    const variantNeedsSplit = typeNeedsInputOutputSplit(typeName, schema);
    const decodeType = variantNeedsSplit ? `${rustTypeName}Output` : rustTypeName;
    if (variantNeedsContext && anyVariantNeedsContext) {
      lines.push(`        if let Ok(v) = ${decodeType}::decode_with_decoder_and_context(decoder, ctx) {`);
    } else {
      lines.push(`        if let Ok(v) = ${decodeType}::decode_with_decoder(decoder) {`);
    }
    lines.push(`            return Ok(${enumName}::${rustTypeName}(v));`);
    lines.push(`        }`);
    if (i < variantTypes.length - 1) {
      lines.push(`        decoder.seek(start_pos)?;`);
    }
  }
  lines.push(`        Err(binschema_runtime::BinSchemaError::InvalidVariant("no variant matched the input bytes".to_string()))`);
  lines.push(`    }`);
  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Bitfield sub-field definition
 */
interface BitfieldSubField {
  name: string;
  offset: number;
  size: number;
  description?: string;
}

/**
 * Bitfield type definition for code generation
 */
interface BitfieldDef {
  size: number;
  fields: BitfieldSubField[];
  containingType: string;
  fieldName: string;
}

/**
 * Collects all bitfield types with sub-fields from the schema
 * Returns a map of struct name -> bitfield definition
 */
function collectBitfieldTypes(schema: BinarySchema): Record<string, BitfieldDef> {
  const bitfieldTypes: Record<string, BitfieldDef> = {};

  for (const [typeName, typeDef] of Object.entries(schema.types)) {
    if ("sequence" in (typeDef as any)) {
      for (const field of (typeDef as any).sequence) {
        if (field.type === "bitfield" && field.fields && Array.isArray(field.fields) && field.fields.length > 0) {
          // Generate a unique struct name based on containing type and field name
          const structName = `${toRustTypeName(typeName)}${toRustTypeName(field.name)}`;
          bitfieldTypes[structName] = {
            size: field.size || 8,
            fields: field.fields,
            containingType: typeName,
            fieldName: field.name
          };
        }
      }
    }
  }

  return bitfieldTypes;
}

/**
 * Generates a struct for a bitfield type with sub-fields
 */
function generateBitfieldStruct(structName: string, bitfieldDef: BitfieldDef, defaultBitOrder: string): string[] {
  const lines: string[] = [];
  const bitOrder = mapBitOrder(defaultBitOrder);

  // Generate struct definition
  lines.push(`#[derive(Debug, Clone, PartialEq)]`);
  lines.push(`pub struct ${structName} {`);
  for (const subField of bitfieldDef.fields) {
    const rustType = getBitfieldSubFieldType(subField.size);
    const fieldName = toRustFieldName(subField.name);
    lines.push(`    pub ${fieldName}: ${rustType},`);
  }
  lines.push(`}`);
  lines.push(``);

  // Generate impl block
  lines.push(`impl ${structName} {`);

  // Generate encode method - writes each sub-field in order
  lines.push(`    pub fn encode(&self, encoder: &mut BitStreamEncoder) {`);
  for (const subField of bitfieldDef.fields) {
    const fieldName = toRustFieldName(subField.name);
    lines.push(`        encoder.write_bits(self.${fieldName} as u64, ${subField.size});`);
  }
  lines.push(`    }`);
  lines.push(``);

  // Generate decode method - reads each sub-field in order
  lines.push(`    pub fn decode(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
  for (const subField of bitfieldDef.fields) {
    const fieldName = toRustFieldName(subField.name);
    const rustType = getBitfieldSubFieldType(subField.size);
    lines.push(`        let ${fieldName} = decoder.read_bits(${subField.size})? as ${rustType};`);
  }
  // Construct the result
  lines.push(`        Ok(Self {`);
  for (const subField of bitfieldDef.fields) {
    const fieldName = toRustFieldName(subField.name);
    lines.push(`            ${fieldName},`);
  }
  lines.push(`        })`);
  lines.push(`    }`);

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Gets the Rust type for a bitfield sub-field based on its size
 */
function getBitfieldSubFieldType(size: number): string {
  if (size <= 8) return "u8";
  if (size <= 16) return "u16";
  if (size <= 32) return "u32";
  return "u64";
}

/**
 * Generates a Rust Input struct definition (for encoding)
 * Excludes computed and const fields
 * Uses Input types for nested composite types
 */
function generateInputStruct(name: string, schemaTypeName: string, fields: Field[], schema: BinarySchema): string[] {
  const lines: string[] = [];

  lines.push(`#[derive(Debug, Clone, PartialEq)]`);
  lines.push(`pub struct ${name}Input {`);

  for (const field of fields) {
    // Skip fields without names (e.g., conditional fields)
    // Skip fields without types (e.g., conditional markers)
    // Skip padding fields (computed at encode/decode time)
    if (!field.name || !field.type || field.type === "padding") {
      continue;
    }
    // Skip computed and const fields - they're not part of Input
    if (!isInputField(field)) {
      continue;
    }
    // Special handling for bitfields with sub-fields - use generated struct name
    let rustType: string;
    if (field.type === "bitfield" && (field as any).fields && Array.isArray((field as any).fields) && (field as any).fields.length > 0) {
      rustType = `${name}${toRustTypeName(field.name)}`;
    } else {
      rustType = mapFieldToRustTypeForInput(field, schema, schemaTypeName);
    }
    // Wrap conditional fields in Option<>
    if (isFieldConditional(field)) {
      rustType = `Option<${rustType}>`;
    }
    // Wrap in Box<> if this field is on a type cycle, otherwise Rust will
    // refuse to compile with E0072 "recursive type has infinite size".
    if (fieldIsRecursive(schemaTypeName, field, schema)) {
      rustType = `Box<${rustType}>`;
    }
    const fieldName = toRustFieldName(field.name);
    lines.push(`    pub ${fieldName}: ${rustType},`);
  }

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Generates a Rust Output struct definition (from decoding)
 * Includes ALL fields (computed, const, and regular)
 */
function generateOutputStruct(name: string, schemaTypeName: string, fields: Field[], schema: BinarySchema, instances?: any[]): string[] {
  const lines: string[] = [];

  lines.push(`#[derive(Debug, Clone, PartialEq)]`);
  lines.push(`pub struct ${name}Output {`);

  for (const field of fields) {
    // Skip fields without names (e.g., conditional fields)
    // Skip fields without types (e.g., conditional markers)
    // Skip padding fields (computed at encode/decode time)
    if (!field.name || !field.type || field.type === "padding") {
      continue;
    }
    // Include all fields in Output (isOutputField always returns true)
    if (!isOutputField(field)) {
      continue;
    }
    // Special handling for bitfields with sub-fields - use generated struct name
    let rustType: string;
    if (field.type === "bitfield" && (field as any).fields && Array.isArray((field as any).fields) && (field as any).fields.length > 0) {
      rustType = `${name}${toRustTypeName(field.name)}`;
    } else {
      rustType = mapFieldToRustType(field, schema, schemaTypeName);
    }
    // Wrap conditional fields in Option<>
    if (isFieldConditional(field)) {
      rustType = `Option<${rustType}>`;
    }
    // Wrap in Box<> if this field is on a type cycle (see fieldIsRecursive).
    if (fieldIsRecursive(schemaTypeName, field, schema)) {
      rustType = `Box<${rustType}>`;
    }
    const fieldName = toRustFieldName(field.name);
    lines.push(`    pub ${fieldName}: ${rustType},`);
  }

  // Add instance fields (position-based, decode-only)
  if (instances && instances.length > 0) {
    for (const instance of instances) {
      const fieldName = toRustFieldName(instance.name);
      const rustType = getInstanceFieldRustType(instance, schema, schemaTypeName);
      lines.push(`    pub ${fieldName}: ${rustType},`);
    }
  }

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Generates a backward-compatible type alias
 * The main type name refers to the Output struct
 */
function generateBackwardCompatAlias(name: string): string[] {
  return [
    `pub type ${name} = ${name}Output;`,
    ``
  ];
}

/**
 * Generates a unified Rust struct definition (no Input/Output split)
 * Used when the type has no computed or const fields, so Input and Output are identical.
 * The struct name has no suffix (just the type name).
 */
function generateUnifiedStruct(name: string, schemaTypeName: string, fields: Field[], schema: BinarySchema, instances?: any[]): string[] {
  const lines: string[] = [];

  lines.push(`#[derive(Debug, Clone, PartialEq)]`);
  lines.push(`pub struct ${name} {`);

  for (const field of fields) {
    if (!field.name || !field.type || field.type === "padding") {
      continue;
    }
    // Special handling for bitfields with sub-fields - use generated struct name
    let rustType: string;
    if (field.type === "bitfield" && (field as any).fields && Array.isArray((field as any).fields) && (field as any).fields.length > 0) {
      rustType = `${name}${toRustTypeName(field.name)}`;
    } else {
      rustType = mapFieldToRustType(field, schema, schemaTypeName);
    }
    // Wrap conditional fields in Option<>
    if (isFieldConditional(field)) {
      rustType = `Option<${rustType}>`;
    }
    // Wrap in Box<> if this field is on a type cycle (see fieldIsRecursive).
    if (fieldIsRecursive(schemaTypeName, field, schema)) {
      rustType = `Box<${rustType}>`;
    }
    const fieldName = toRustFieldName(field.name);
    lines.push(`    pub ${fieldName}: ${rustType},`);
  }

  // Add instance fields (position-based, decode-only)
  if (instances && instances.length > 0) {
    for (const instance of instances) {
      const fieldName = toRustFieldName(instance.name);
      const rustType = getInstanceFieldRustType(instance, schema, schemaTypeName);
      lines.push(`    pub ${fieldName}: ${rustType},`);
    }
  }

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Generates struct definitions for a sequence type.
 * If the type needs Input/Output split (has computed/const fields), generates both plus alias.
 * Otherwise generates a single unified struct.
 */
function generateStructs(name: string, schemaTypeName: string, fields: Field[], schema: BinarySchema, instances?: any[]): string[] {
  const lines: string[] = [];
  if (typeNeedsInputOutputSplit(schemaTypeName, schema)) {
    lines.push(...generateInputStruct(name, schemaTypeName, fields, schema));
    lines.push(...generateOutputStruct(name, schemaTypeName, fields, schema, instances));
    lines.push(...generateBackwardCompatAlias(name));
  } else {
    lines.push(...generateUnifiedStruct(name, schemaTypeName, fields, schema, instances));
  }
  return lines;
}

/**
 * Generates a simple Rust struct definition (for type aliases/wrappers)
 * This is used for wrapper structs that don't need Input/Output separation
 */
function generateSimpleStruct(name: string, fields: Field[], schemaTypeName?: string): string[] {
  const lines: string[] = [];

  lines.push(`#[derive(Debug, Clone, PartialEq)]`);
  lines.push(`pub struct ${name} {`);

  for (const field of fields) {
    if (!field.name || !field.type || field.type === "padding") {
      continue;
    }
    let rustType: string;
    if (field.type === "bitfield" && (field as any).fields && Array.isArray((field as any).fields) && (field as any).fields.length > 0) {
      rustType = `${name}${toRustTypeName(field.name)}`;
    } else {
      rustType = mapFieldToRustType(field, undefined, schemaTypeName);
    }
    const fieldName = toRustFieldName(field.name);
    lines.push(`    pub ${fieldName}: ${rustType},`);
  }

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * For every `length_of` field with `from_after_field`, emit a helper
 * `_post_<fieldName>_bytes(&self) -> Result<Vec<u8>>` on the Input impl. The
 * helper encodes all fields after `from_after_field` (excluding the computed
 * length field itself, and excluding any fields consumed by a nested
 * `from_after_field`) into a fresh BitStreamEncoder and returns the bytes.
 *
 * This mirrors the encode pipeline's content-first construction and reuses
 * the same per-field encode generators, so it handles nested computed
 * fields, arrays of every kind, conditional fields, and recursive
 * from_after_field with no special-casing.
 *
 * The `From<XInput> for XOutput` impl uses these helpers to fill computed
 * from_after_field-style length fields with their real values instead of
 * placeholder zeros.
 */
function generateFromAfterContentHelpers(
  fields: Field[],
  defaultEndianness: string,
  defaultBitOrder: string,
  schema: BinarySchema,
): string[] {
  const lines: string[] = [];
  const bitOrder = mapBitOrder(defaultBitOrder);

  for (const field of fields) {
    const fa: any = field;
    if (fa.computed?.type !== "length_of" || !fa.computed.from_after_field) continue;

    const fromAfter = fa.computed.from_after_field as string;
    const fromAfterIdx = fields.findIndex((f) => f.name === fromAfter);
    if (fromAfterIdx < 0) continue;

    const subsequent = fields.slice(fromAfterIdx + 1);

    // Replicate the encode pipeline's `fieldsConsumedByFromAfter` logic so
    // we don't double-emit fields that a *nested* from_after_field claims.
    // Skip the current field itself — its own from_after relationship is
    // what defines this helper, not a nested one.
    const consumedByNested = new Set<string>();
    for (const sf of subsequent) {
      if (sf.name === field.name) continue;
      const sfa: any = sf;
      if (sfa.computed?.type === "length_of" && sfa.computed.from_after_field) {
        const innerFromAfter = sfa.computed.from_after_field;
        const innerFromAfterIdx = fields.findIndex((f) => f.name === innerFromAfter);
        if (innerFromAfterIdx >= 0) {
          for (let j = innerFromAfterIdx + 1; j < fields.length; j++) {
            const nm = fields[j].name;
            if (nm && nm !== sf.name) consumedByNested.add(nm);
          }
        }
      }
    }

    const helperName = `_post_${toRustFieldName(field.name!)}_bytes`;
    const intoHelperName = `_post_${toRustFieldName(field.name!)}_into`;

    // Wrapper that constructs an encoder, delegates to the `_into` helper,
    // then returns the finished bytes.
    lines.push(``);
    lines.push(`    pub(crate) fn ${helperName}(&self) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.${intoHelperName}(&mut encoder)?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);

    // The `_into` helper accepts `&mut BitStreamEncoder` exactly like the
    // generated encode_into bodies, so the per-field encode generators
    // (which emit `encoder.write_*(...)`, `item.encode_into(encoder)`, etc.)
    // type-check without any adaptation.
    lines.push(``);
    lines.push(`    fn ${intoHelperName}(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);

    for (const sf of subsequent) {
      if (!sf.name) continue;
      if (sf.name === field.name) continue;
      if (consumedByNested.has(sf.name)) continue;

      const sfa: any = sf;
      if (sfa.const != null) {
        lines.push(...generateEncodeConstField(sf, sfa.const, defaultEndianness, "        ", true));
      } else if (sfa.computed != null) {
        lines.push(...generateEncodeComputedField(sf, fields, defaultEndianness, "        ", undefined, schema));
      } else if (isFieldConditional(sf)) {
        lines.push(...generateEncodeConditionalField(sf, fields, defaultEndianness, "        ", true));
      } else {
        lines.push(...generateEncodeField(sf, defaultEndianness, "        ", schema, false, undefined, true));
      }
    }

    lines.push(`        Ok(())`);
    lines.push(`    }`);
  }

  return lines;
}

/**
 * Generates impl blocks for a sequence type.
 * If the type needs Input/Output split, generates separate impls for Input (encode) and Output (decode)
 * plus a From conversion. Otherwise generates a single impl with both encode and decode.
 */
function generateImpl(name: string, schemaTypeName: string, fields: Field[], defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema, instances?: any[]): string[] {
  const lines: string[] = [];

  if (typeNeedsInputOutputSplit(schemaTypeName, schema)) {
    // Split mode: encode on Input, decode on Output, From conversion
    lines.push(`impl ${name}Input {`);
    lines.push(...generateEncodeMethod(fields, defaultEndianness, defaultBitOrder, schema, schemaTypeName));
    // For each from_after_field computed length field, also emit a helper
    // method that encodes the post-`from_after_field` content (excluding the
    // computed length field itself) and returns the resulting bytes. The
    // `From<Input> for Output` impl uses these to compute real values for
    // from_after_field-style lengths instead of placeholder zeros.
    lines.push(...generateFromAfterContentHelpers(fields, defaultEndianness, defaultBitOrder, schema));
    lines.push(`}`);
    lines.push(``);

    lines.push(`impl ${name}Output {`);
    lines.push(...generateDecodeMethod(name, fields, defaultEndianness, defaultBitOrder, schema, instances, schemaTypeName));
    // Also add encode delegation methods on Output so callers can call .encode()
    // on Output types without manually converting to Input first
    lines.push(...generateOutputEncodeDelegation(name, fields, schema));
    lines.push(`}`);
    lines.push(``);

    // Generate From<Output> for Input conversion (drops computed/const fields)
    // This enables encoding from Output structs (e.g., in choice variant encoding)
    lines.push(...generateFromOutputToInput(name, fields, schema));

    // Generate From<Input> for Output conversion (fills in const, placeholder
    // for computed). Lets callers construct discriminated_union / choice
    // variants directly from Input structs via `MyVariant(input.into())`.
    lines.push(...generateFromInputToOutput(name, schemaTypeName, fields, schema, defaultEndianness, defaultBitOrder));
  } else {
    // Unified mode: single impl with both encode and decode
    lines.push(`impl ${name} {`);
    lines.push(...generateEncodeMethod(fields, defaultEndianness, defaultBitOrder, schema, schemaTypeName));
    lines.push(...generateDecodeMethod(name, fields, defaultEndianness, defaultBitOrder, schema, instances, schemaTypeName));
    lines.push(`}`);
    lines.push(``);
  }

  return lines;
}

/**
 * Generates encode delegation methods on the Output struct.
 * These allow callers to call .encode() on Output types directly,
 * without manually converting to Input first.
 * The delegation methods simply convert to Input via From and call the Input's encode.
 */
function generateOutputEncodeDelegation(name: string, fields: Field[], schema: BinarySchema): string[] {
  const lines: string[] = [];

  // Detect if the encode method uses context (same logic as generateEncodeMethod)
  const hasParentRefs = typeHasParentReferences(fields);
  const hasNestedStructs = hasNestedStructFields(fields, schema);

  let fieldsContainBackRef = false;
  for (const field of fields) {
    const fieldType = field.type as string;
    if (fieldType === "array") {
      const items = (field as any).items;
      if (items?.type && schema.types?.[items.type]) {
        if (typeTransitivelyContainsBackReference(items.type, schema)) {
          fieldsContainBackRef = true;
          break;
        }
      }
      if (items?.type === "choice" || items?.type === "discriminated_union") {
        const choiceVariants: string[] = (items.choices || items.variants || []).map((c: any) => c.type);
        if (choiceVariants.some((t: string) => typeTransitivelyContainsBackReference(t, schema))) {
          fieldsContainBackRef = true;
          break;
        }
      }
    } else if (fieldType === "choice" || fieldType === "discriminated_union") {
      const fieldAny = field as any;
      const variantTypes: string[] = (fieldAny.choices || fieldAny.variants || []).map((c: any) => c.type);
      if (variantTypes.some((t: string) => typeTransitivelyContainsBackReference(t, schema))) {
        fieldsContainBackRef = true;
        break;
      }
    } else if (schema.types?.[fieldType]) {
      if (typeTransitivelyContainsBackReference(fieldType, schema)) {
        fieldsContainBackRef = true;
        break;
      }
    }
  }

  const needsContext = hasParentRefs || hasNestedStructs || fieldsContainBackRef;

  // Generate encode() delegation
  emitEncodeMeasuring(lines, needsContext, { delegate: `${name}Input::from(self.clone()).encode_measuring()` });
  lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
  lines.push(`        ${name}Input::from(self.clone()).encode()`);
  lines.push(`    }`);

  // Generate encode_into() delegation
  if (needsContext) {
    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
    lines.push(`        ${name}Input::from(self.clone()).encode_into(encoder)`);
    lines.push(`    }`);
    lines.push(`    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {`);
    lines.push(`        ${name}Input::from(self.clone()).encode_with_context(ctx)`);
    lines.push(`    }`);
    lines.push(`    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {`);
    lines.push(`        ${name}Input::from(self.clone()).encode_into_with_context(encoder, ctx)`);
    lines.push(`    }`);
  } else {
    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
    lines.push(`        ${name}Input::from(self.clone()).encode_into(encoder)`);
    lines.push(`    }`);
  }

  return lines;
}

/**
 * Determines if a field needs type conversion in From<Output> for Input impl.
 * Returns the conversion expression for the field value.
 * Composite types need .into(), arrays of composites need .into_iter().map().collect(), etc.
 */
function generateFromFieldConversion(fieldName: string, field: Field, schema: BinarySchema): string {
  const isConditional = isFieldConditional(field);

  // Helper: check if an array item type needs conversion. A type only
  // needs `.into()` when its Output and Input differ — i.e. when it has
  // an Input/Output split. Non-split composites (sequences with no
  // const/computed fields, type aliases, enums) emit the same Rust type
  // for both, so `.into()` would be a useless self-conversion (clippy
  // warns).
  function arrayItemNeedsConversion(items: any): boolean {
    if (!items || !items.type) return false;
    const itemType = items.type;
    // Primitive types don't need conversion
    if (["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64",
         "float32", "float64", "string", "bit", "bitfield", "varlength"].includes(itemType)) {
      return false;
    }
    // Choice and discriminated_union enums don't have Input/Output split
    if (itemType === "choice" || itemType === "discriminated_union") {
      return false;
    }
    // Array of arrays - check recursively
    if (itemType === "array") {
      return arrayItemNeedsConversion(items.items);
    }
    // Named type reference - only convert if it actually has a split.
    return typeNeedsInputOutputSuffix(itemType, schema);
  }

  // Helper: determine if the base (unwrapped) field type needs conversion
  function baseFieldNeedsConversion(): boolean {
    switch (field.type) {
      case "uint8": case "uint16": case "uint32": case "uint64":
      case "int8": case "int16": case "int32": case "int64":
      case "float32": case "float64":
      case "string": case "bit": case "bitfield": case "varlength":
        return false;
      case "choice":
      case "discriminated_union":
        // Enums don't have Input/Output split
        return false;
      case "array":
        return arrayItemNeedsConversion((field as any).items);
      case "optional": {
        const valueTypeName = (field as any).value_type;
        if (!valueTypeName || typeof valueTypeName === "object") return false;
        return typeNeedsInputOutputSuffix(valueTypeName, schema);
      }
      case "back_reference": {
        const targetType = (field as any).target_type;
        if (!targetType) return false;
        return typeNeedsInputOutputSuffix(targetType, schema);
      }
      default: {
        // Named type reference - convert only when there's an actual split.
        return typeNeedsInputOutputSuffix(field.type, schema);
      }
    }
  }

  // Helper: generate the conversion expression for a non-optional value
  function baseConversion(accessor: string): string {
    switch (field.type) {
      case "array": {
        if (arrayItemNeedsConversion((field as any).items)) {
          return `${accessor}.into_iter().map(|x| x.into()).collect()`;
        }
        return accessor;
      }
      case "optional": {
        const valueTypeName = (field as any).value_type;
        if (valueTypeName && typeof valueTypeName === "string" && isCompositeType(valueTypeName, schema)) {
          return `${accessor}.map(|x| x.into())`;
        }
        return accessor;
      }
      case "back_reference":
      default: {
        // For composite type references, use .into()
        if (baseFieldNeedsConversion()) {
          return `${accessor}.into()`;
        }
        return accessor;
      }
    }
  }

  const accessor = `o.${fieldName}`;

  if (!baseFieldNeedsConversion()) {
    // No conversion needed (including conditional wrapping, since Option<Primitive> = Option<Primitive>)
    return accessor;
  }

  // For conditional fields: the field is Option<T> in both Input and Output,
  // but the inner T differs. Need to .map() the conversion.
  if (isConditional) {
    switch (field.type) {
      case "array": {
        if (arrayItemNeedsConversion((field as any).items)) {
          return `${accessor}.map(|v| v.into_iter().map(|x| x.into()).collect())`;
        }
        return accessor;
      }
      case "optional": {
        // Optional + conditional = Option<Option<T>>, but let's handle the inner
        const valueTypeName = (field as any).value_type;
        if (valueTypeName && typeof valueTypeName === "string" && isCompositeType(valueTypeName, schema)) {
          return `${accessor}.map(|v| v.map(|x| x.into()))`;
        }
        return accessor;
      }
      default: {
        // Conditional composite type: Option<TypeOutput> -> Option<TypeInput>
        return `${accessor}.map(|x| x.into())`;
      }
    }
  }

  return baseConversion(accessor);
}

/**
 * Generates a From<XOutput> for XInput impl that copies only Input fields
 * Handles type conversion for composite types (Vec, Option, nested structs)
 */
function generateFromOutputToInput(name: string, fields: Field[], schema: BinarySchema): string[] {
  const lines: string[] = [];
  const inputFields = fields.filter(f => f.name && f.type && f.type !== "padding" && isInputField(f));

  lines.push(`impl From<${name}Output> for ${name}Input {`);
  const fromSigIdx = lines.length;
  lines.push(`    fn from(o: ${name}Output) -> Self {`);
  lines.push(`        Self {`);
  for (const field of inputFields) {
    const fieldName = toRustFieldName(field.name!);
    const conversion = generateFromFieldConversion(fieldName, field, schema);
    lines.push(`            ${fieldName}: ${conversion},`);
  }
  lines.push(`        }`);
  lines.push(`    }`);
  lines.push(`}`);
  lines.push(``);

  // If the body never references `o` (Input struct has no fields to forward
  // — e.g. all fields are const/computed and live only in Output), rust
  // warns `unused variable: o`. Rewrite the parameter to `_o`.
  rewriteBindingIfUnused(lines, fromSigIdx, "o");

  return lines;
}

/**
 * Generates a Rust expression for a const field's compile-time value.
 * Const fields live on Output but not Input; the From<Input> for Output
 * impl needs to materialize them.
 */
function generateConstFieldExpression(field: Field, defaultEndianness: string): string {
  const fieldAny = field as any;
  const constValue = fieldAny.const;
  const value = constValue === null || constValue === undefined ? 0 : constValue;
  switch (field.type) {
    case "uint8": return `${value}u8`;
    case "uint16": return `${value}u16`;
    case "uint32": return `${value}u32`;
    case "uint64": return `${value}u64`;
    case "int8": return `${value}i8`;
    case "int16": return `${value}i16`;
    case "int32": return `${value}i32`;
    case "int64": return `${value}i64`;
    case "float32": return `${value}f32`;
    case "float64": return `${value}f64`;
    case "bool": return value ? "true" : "false";
    case "string":
      // Const string materializes as an owned String for the Output struct.
      return `std::string::String::from(${JSON.stringify(value)})`;
    case "array": {
      if (Array.isArray(value)) {
        const itemType = fieldAny.items?.type as string | undefined;
        const suffixMap: Record<string, string> = {
          uint8: "u8", uint16: "u16", uint32: "u32", uint64: "u64",
          int8: "i8", int16: "i16", int32: "i32", int64: "i64",
          float32: "f32", float64: "f64",
        };
        const suffix = (itemType && suffixMap[itemType]) || "";
        const elems = value.map((v: any) =>
          itemType === "bool" ? (v ? "true" : "false") : `${v}${suffix}`
        ).join(", ");
        return `vec![${elems}]`;
      }
      return "Vec::new()";
    }
    default:
      // Fall back to Default::default() — encoder will write the schema-defined
      // bytes anyway; this value is only used to populate the Output struct.
      return "Default::default()";
  }
}

/**
 * Generates pure-compute Rust code for a computed field's value, suitable
 * for use in both encode() (then followed by a write) and From<Input> for
 * Output (then used as the field expression). Returns null when the
 * computation requires the encoder (e.g. `encoder.byte_offset()` for
 * position_of) or runtime context (parent refs, selectors,
 * from_after_field). The caller falls back to inline encoder-aware code
 * for null cases.
 *
 * The emitted code uses `${selfRef}.${field}` so it works whether the
 * surrounding scope binds `self` (encode methods on Input) or `i`
 * (From<Input> for Output).
 *
 * Returned `valueExpr` is a Rust expression yielding the computed value.
 * For multi-statement compute, callers should push `lines` first and use
 * `valueExpr` in the write/struct-field position.
 */
function generateComputeComputedValue(
  field: Field,
  allFields: Field[],
  defaultEndianness: string,
  defaultBitOrder: string,
  indent: string,
  selfRef: string,
  schema: BinarySchema,
): { lines: string[]; valueExpr: string } | null {
  const fieldAny = field as any;
  const computed = fieldAny.computed;
  if (!computed) return null;

  const fieldName = field.name!;
  const computedVarName = toRustFieldName(fieldName) + "_computed";

  // Helper: does this target use selectors, parent refs, or other context?
  const isContextDependentTarget = (target: any): boolean => {
    if (typeof target !== "string") return true;
    return target.includes("[") || target.includes("<") || target.startsWith("..") || target.includes("/");
  };

  if (computed.type === "length_of") {
    if (computed.from_after_field) {
      // The Input impl block emits a `_post_<fieldName>_bytes(&self) -> Result<Vec<u8>>`
      // helper for every from_after_field computed length field. The helper
      // reuses the full encode pipeline (handles nested computed fields,
      // arrays, conditional fields, recursive from_after_field, etc.) and
      // returns the encoded post-content bytes. We just take its length.
      const helperName = `_post_${toRustFieldName(fieldName)}_bytes`;
      const lines: string[] = [
        `${indent}let ${computedVarName}: usize = ${selfRef}.${helperName}().map(|b| b.len()).unwrap_or(0);`,
      ];
      return { lines, valueExpr: computedVarName };
    }
    const target = computed.target;
    if (isContextDependentTarget(target)) return null;

    const targetField = allFields.find((f) => f.name === target);
    if (!targetField) return null;

    const targetRust = toRustFieldName(target as string);
    const targetPath = `${selfRef}.${targetRust}`;
    const lines: string[] = [];

    if ((targetField.type as string) === "discriminated_union") {
      // Discriminated union — needs encoding to measure. Use unwrap_or_default
      // so the From<Input> for Output path is infallible. If encoding fails,
      // the Output's len field will be 0 — which is wrong, but the subsequent
      // encode() recomputes it correctly via the encoder path. The From path
      // is purely for inspection.
      lines.push(`${indent}let ${computedVarName}: usize = ${targetPath}.encode_measuring().map(|b| b.len()).unwrap_or(0);`);
    } else if ((targetField.type as string) === "string") {
      const encoding = (targetField as any).encoding || "utf8";
      if (encoding === "latin1" || encoding === "ascii") {
        lines.push(`${indent}let ${computedVarName}: usize = ${targetPath}.chars().count();`);
      } else {
        lines.push(`${indent}let ${computedVarName}: usize = ${targetPath}.len();`);
      }
    } else if (schema.types && schema.types[targetField.type as string]) {
      // Composite type — needs encode to measure. Use infallible map for From path.
      const targetTypeName = targetField.type as string;
      if (typeNeedsInputOutputSuffix(targetTypeName, schema) && selfRef !== "self") {
        // In From<Input> for Output, the input field is an Input type — has encode().
        lines.push(`${indent}let ${computedVarName}: usize = ${targetPath}.encode_measuring().map(|b| b.len()).unwrap_or(0);`);
      } else {
        lines.push(`${indent}let ${computedVarName}: usize = ${targetPath}.encode_measuring().map(|b| b.len()).unwrap_or(0);`);
      }
    } else if ((targetField.type as string) === "array") {
      lines.push(`${indent}let ${computedVarName}: usize = ${targetPath}.len();`);
    } else {
      // Primitive — .len() doesn't apply; fall back
      return null;
    }

    if (computed.offset != null && computed.offset !== 0) {
      lines.push(`${indent}let ${computedVarName}: usize = ${computedVarName} + ${computed.offset};`);
    }
    return { lines, valueExpr: computedVarName };
  }

  if (computed.type === "count_of") {
    const target = computed.target;
    if (isContextDependentTarget(target)) return null;
    const targetField = allFields.find((f) => f.name === target);
    if (!targetField) return null;
    const targetRust = toRustFieldName(target as string);
    return {
      lines: [`${indent}let ${computedVarName}: usize = ${selfRef}.${targetRust}.len();`],
      valueExpr: computedVarName,
    };
  }

  if (computed.type === "crc32_of") {
    const target = computed.target;
    if (isContextDependentTarget(target)) return null;
    const targetField = allFields.find((f) => f.name === target);
    if (!targetField) return null;
    const targetRust = toRustFieldName(target as string);
    const targetPath = `${selfRef}.${targetRust}`;
    const lines: string[] = [];

    if ((targetField.type as string) === "array") {
      const items = (targetField as any).items;
      if (items?.type === "uint8") {
        lines.push(`${indent}let ${computedVarName}: u32 = binschema_runtime::crc32(&${targetPath});`);
        return { lines, valueExpr: computedVarName };
      }
    }
    if (schema.types && schema.types[targetField.type as string]) {
      lines.push(`${indent}let ${computedVarName}: u32 = ${targetPath}.encode().map(|b| binschema_runtime::crc32(&b)).unwrap_or(0);`);
      return { lines, valueExpr: computedVarName };
    }
    return null;
  }

  if (computed.type === "position_of") {
    const target = computed.target;
    if (isContextDependentTarget(target)) return null;
    const targetIdx = allFields.findIndex((f) => f.name === target);
    if (targetIdx < 0) return null;

    // Sum byte sizes of fields preceding the target. Each piece must produce
    // a Rust usize expression we can add up.
    const fieldsBefore = allFields.slice(0, targetIdx);
    const sizePieces: string[] = [];
    for (const f of fieldsBefore) {
      if (!f.name) continue;
      const piece = generateFieldByteSizeExpr(f, schema, selfRef);
      if (piece === null) return null; // bail to placeholder
      sizePieces.push(piece);
    }
    const sumExpr = sizePieces.length === 0 ? "0usize" : sizePieces.join(" + ");
    return {
      lines: [`${indent}let ${computedVarName}: usize = ${sumExpr};`],
      valueExpr: computedVarName,
    };
  }

  // sum_of_type_sizes, sum_of_sizes — all require parent context. Skip.
  return null;
}

/**
 * Returns the static or dynamic byte size of one encoded field, as a Rust
 * usize expression, or null if the size can't be expressed without running
 * the encoder. Used by the position_of computer in the `From<Input> for
 * Output` impl.
 *
 * Const, computed and primitive value fields collapse to their static byte
 * size. Strings, arrays and composite type references emit a dynamic
 * expression that borrows from `selfRef`.
 */
function generateFieldByteSizeExpr(
  field: Field,
  schema: BinarySchema,
  selfRef: string,
): string | null {
  const fa: any = field;
  const t = field.type as string;
  const rustName = field.name ? toRustFieldName(field.name) : null;
  const accessor = rustName ? `${selfRef}.${rustName}` : null;

  const primSize = (tn: string): number | null => {
    switch (tn) {
      case "uint8": case "int8": case "bool": return 1;
      case "uint16": case "int16": return 2;
      case "uint32": case "int32": case "float32": return 4;
      case "uint64": case "int64": case "float64": return 8;
    }
    return null;
  };

  // Const fields encode their fixed value at their declared primitive size.
  if (fa.const != null) {
    const s = primSize(t);
    return s == null ? null : `${s}usize`;
  }

  // Computed fields encode at their declared primitive size (uint*, int*,
  // float*). varlength is value-dependent — bail.
  if (fa.computed != null) {
    const s = primSize(t);
    if (s != null) return `${s}usize`;
    return null;
  }

  // Plain primitive value.
  const ps = primSize(t);
  if (ps != null) return `${ps}usize`;

  if (!accessor) return null;

  switch (t) {
    case "string": {
      const encoding = fa.encoding || "utf8";
      if (encoding === "latin1" || encoding === "ascii") {
        return `${accessor}.chars().count()`;
      }
      return `${accessor}.len()`;
    }
    case "array": {
      const kind = fa.kind;
      const items = fa.items;
      if (kind === "fixed" && items?.type) {
        const itemPrim = primSize(items.type);
        if (itemPrim != null) {
          return `${(fa.length ?? 0) * itemPrim}usize`;
        }
      }
      // Other array kinds (field_referenced/byte_length_prefixed/...) plus
      // composite items: fall back to encoding the field to measure.
      return null;
    }
    case "varlength":
      return null;
    default: {
      if (schema.types && schema.types[t]) {
        // Composite — call .encode() on Input field.
        return `${accessor}.encode_measuring().map(|b| b.len()).unwrap_or(0)`;
      }
      return null;
    }
  }
}

/**
 * Generates a Rust expression for a computed/missing field's placeholder
 * value when constructing Output from Input. Computed fields are recomputed
 * by encode(), so any sentinel value works — we prefer Default::default()
 * for clarity, with explicit zeros for numeric primitives to avoid relying
 * on inference for non-Default-impl'd types.
 */
function generateComputedFieldPlaceholder(field: Field, schema: BinarySchema): string {
  switch (field.type) {
    case "uint8": case "uint16": case "uint32": case "uint64":
    case "int8": case "int16": case "int32": case "int64":
      return "0";
    case "float32": case "float64":
      return "0.0";
    case "bool":
      return "false";
    case "string":
      return "std::string::String::new()";
    case "bytes":
    case "array":
      return "Vec::new()";
    case "optional":
      return "None";
    default:
      return "Default::default()";
  }
}

/**
 * Generates a From<XInput> for XOutput impl. Input fields are copied across
 * (with the same composite-type `.into()` rules used by the reverse direction);
 * const fields are filled in from the schema; computed fields get a
 * placeholder that will be overwritten on the next .encode() call.
 *
 * The point is to make `Some(my_input.into())` work when assembling
 * discriminated_union / choice variants that hold Output structs.
 */
function generateFromInputToOutput(name: string, schemaTypeName: string, fields: Field[], schema: BinarySchema, defaultEndianness: string, defaultBitOrder: string): string[] {
  const lines: string[] = [];
  const outputFields = fields.filter(f => f.name && f.type && f.type !== "padding");

  // Precompute compute-lines for computed fields where we can produce the
  // real value from Input alone. Fields whose computation requires context
  // (parent refs, selectors, from_after_field) keep the placeholder.
  type ComputedPlan = { varName: string; lines: string[] };
  const computedPlans: Map<string, ComputedPlan> = new Map();
  for (const field of outputFields) {
    const fa = field as any;
    if (fa.computed == null) continue;
    const plan = generateComputeComputedValue(field, fields, defaultEndianness, defaultBitOrder, "        ", "i", schema);
    if (plan) {
      computedPlans.set(field.name!, { varName: plan.valueExpr, lines: plan.lines });
    }
  }

  lines.push(`impl From<${name}Input> for ${name}Output {`);
  const fromSigIdx = lines.length;
  lines.push(`    fn from(i: ${name}Input) -> Self {`);
  // Emit compute lines (let-bindings) BEFORE the struct literal so they're in scope.
  for (const plan of computedPlans.values()) {
    lines.push(...plan.lines);
  }
  lines.push(`        Self {`);
  for (const field of outputFields) {
    const fieldName = toRustFieldName(field.name!);
    const fieldAny = field as any;
    let expr: string;
    if (fieldAny.const != null) {
      expr = generateConstFieldExpression(field, defaultEndianness);
    } else if (fieldAny.computed != null) {
      if (fieldAny.computed.type === "field_id_delta") {
        // field_id_delta: the decoded value is the absolute id, which is known
        // statically. Reconstruct it directly so input.into() matches decode().
        const id = fieldAny.computed.id ?? 0;
        const baseRustType = mapFieldToRustType(field);
        const idExpr = `${id} as ${baseRustType}`;
        if (isFieldConditional(field)) {
          const cond = convertConditionalToRust(fieldAny.conditional, "i.", fields);
          expr = `if ${cond} { Some(${idExpr}) } else { None }`;
        } else {
          expr = idExpr;
        }
      } else {
        const plan = computedPlans.get(field.name!);
        if (plan) {
          // Cast the usize/u32 binding to the field's actual Rust integer type.
          expr = castComputedExprToFieldType(plan.varName, field);
          // Conditional computed fields are Option<T> in the Output struct.
          if (isFieldConditional(field)) expr = `Some(${expr})`;
        } else {
          // Context-dependent computed field — placeholder; encode() recomputes.
          // Conditional computed fields are Option<T>, so the placeholder is None.
          expr = isFieldConditional(field) ? "None" : generateComputedFieldPlaceholder(field, schema);
        }
      }
    } else {
      // Regular Input field — same conversion logic as Output→Input direction,
      // but with `i.` accessor. Both From directions exist for any split type,
      // so `.into()` resolves correctly in both directions.
      //
      // Special case: array of choice/discriminated_union whose variant
      // payload types have an Input/Output split. The variants wrap Output
      // structs by design; an identity copy of the Vec would leak the test
      // constructor's placeholder-zeroed computed fields into the result.
      // Emit an explicit per-variant `Output::from(Input::from(p))` refresh
      // so each variant's computed fields are recomputed from its Input data.
      const refreshExpr = generateArrayVariantRefresh(fieldName, schemaTypeName, field, schema, "i");
      if (refreshExpr !== null) {
        expr = refreshExpr;
      } else {
        expr = generateFromFieldConversion(fieldName, field, schema).replace(/\bo\./g, "i.");
      }
    }
    lines.push(`            ${fieldName}: ${expr},`);
  }
  lines.push(`        }`);
  lines.push(`    }`);
  lines.push(`}`);
  lines.push(``);

  // If the Input has no fields the body never references `i`; rewrite to `_i`.
  rewriteBindingIfUnused(lines, fromSigIdx, "i");

  return lines;
}

/**
 * For array fields whose items are an inline choice/discriminated_union with
 * variants that have Input/Output split payloads, generate a per-variant
 * refresh expression that maps each `Variant(p)` to
 * `Variant(<PayloadOutput>::from(<PayloadInput>::from(p)))`. This forces a
 * recomputation of the payload's computed fields when constructing the outer
 * Output via `From<Input>`.
 *
 * Returns null when the field is not an applicable array shape, or when no
 * variant payload has a split (identity copy is correct in that case).
 */
function generateArrayVariantRefresh(
  rustFieldName: string,
  containingSchemaTypeName: string,
  field: Field,
  schema: BinarySchema,
  selfRef: string,
): string | null {
  if ((field.type as string) !== "array") return null;
  const items: any = (field as any).items;
  if (!items) return null;
  if (items.type !== "choice" && items.type !== "discriminated_union") return null;

  const variantList: any[] = items.choices || items.variants || [];
  if (variantList.length === 0) return null;

  const variantNeedsSplit: boolean[] = variantList.map((v) =>
    typeNeedsInputOutputSuffix(v.type, schema),
  );
  if (!variantNeedsSplit.some((b) => b)) return null;

  // Inline enum names are derived from the parent type + the field name in
  // the schema. The Input/Output suffix is not part of the enum name.
  const schemaFieldName = field.name!;
  const enumName = inlineEnumName(containingSchemaTypeName, schemaFieldName);

  const arms: string[] = [];
  for (let idx = 0; idx < variantList.length; idx++) {
    const v = variantList[idx];
    const variantTypeName = v.type as string;
    const variantRustName = toRustTypeName(variantTypeName);
    if (variantNeedsSplit[idx]) {
      arms.push(
        `${enumName}::${variantRustName}(p) => ` +
        `${enumName}::${variantRustName}(` +
        `${variantRustName}Output::from(${variantRustName}Input::from(p))` +
        `),`,
      );
    } else {
      arms.push(
        `${enumName}::${variantRustName}(p) => ` +
        `${enumName}::${variantRustName}(p),`,
      );
    }
  }

  const accessor = `${selfRef}.${rustFieldName}`;
  let out = `${accessor}.into_iter().map(|v| match v {`;
  for (const arm of arms) {
    out += `\n                ${arm}`;
  }
  out += `\n            }).collect()`;
  return out;
}

/**
 * The compute helper emits `let X_computed: usize = ...;` for length-like
 * values and `: u32` for crc32. The Output field's actual Rust type may be
 * uint8/uint16/uint32/uint64/varlength — cast appropriately. For varlength
 * the Rust type is u64.
 */
function castComputedExprToFieldType(varName: string, field: Field): string {
  switch (field.type) {
    case "uint8": return `${varName} as u8`;
    case "uint16": return `${varName} as u16`;
    case "uint32": return `${varName} as u32`;
    case "uint64": return `${varName} as u64`;
    case "int8": return `${varName} as i8`;
    case "int16": return `${varName} as i16`;
    case "int32": return `${varName} as i32`;
    case "int64": return `${varName} as i64`;
    case "varlength": return `${varName} as u64`;
    default:
      return varName;
  }
}

/**
 * Generates a simple impl block with encode and decode methods (for type aliases)
 * This is used for wrapper structs that don't need Input/Output separation
 */
function generateSimpleImpl(name: string, schemaTypeName: string, fields: Field[], defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema): string[] {
  const lines: string[] = [];

  lines.push(`impl ${name} {`);

  // Generate encode method
  lines.push(...generateEncodeMethod(fields, defaultEndianness, defaultBitOrder, schema, schemaTypeName));

  // Generate decode methods
  lines.push(...generateDecodeMethod(name, fields, defaultEndianness, defaultBitOrder, schema, undefined, schemaTypeName));

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/** Integer/float field types -> their FieldValue scalar variant. */
const FIELD_VALUE_SCALAR: Record<string, string> = {
  uint8: "U8", uint16: "U16", uint32: "U32", uint64: "U64",
  int8: "I8", int16: "I16", int32: "I32", int64: "I64",
  float32: "F32", float64: "F64",
};

/**
 * Emit `item_fields.insert("<name>", FieldValue::...)` lines that snapshot each
 * extractable sub-field of an array element into the encode context, so a later
 * `length_of`/`crc32_of arr[first/last/corresponding<T>].subfield` selector can
 * read the value. `accessor` is the element binding (`v` for a choice variant's
 * inner value, `item` for a homogeneous element); `indent` is the leading
 * whitespace for each emitted line. Shared by the choice-array and
 * homogeneous-typed-array context-collection paths (previously the homogeneous
 * path stored only `_encoded_size`, so its sub-field selectors resolved to 0 —
 * the choice path populated sub-fields and worked).
 */
function emitItemFieldInserts(
  extractableFields: Field[],
  accessor: string,
  indent: string,
  schema: BinarySchema,
): string[] {
  const out: string[] = [];
  for (const sf of extractableFields) {
    if (!sf.name) continue;
    const sfName = sf.name;
    const sfRustName = toRustFieldName(sfName);
    const sfType = sf.type as string;
    const acc = `${accessor}.${sfRustName}`;
    if (sfType === "array" && (sf as any).items?.type === "uint8") {
      out.push(`${indent}item_fields.insert("${sfName}".to_string(), FieldValue::Bytes(${acc}.clone()));`);
    } else if (sfType === "string") {
      out.push(`${indent}item_fields.insert("${sfName}".to_string(), FieldValue::String(${acc}.clone()));`);
    } else if (sfType in FIELD_VALUE_SCALAR) {
      out.push(`${indent}item_fields.insert("${sfName}".to_string(), FieldValue::${FIELD_VALUE_SCALAR[sfType]}(${acc}));`);
    } else if (sfType === "array") {
      // Non-uint8 array — encode each element to bytes for size/crc computation.
      out.push(`${indent}{`);
      out.push(`${indent}    let mut sf_enc = BitStreamEncoder::new(BitOrder::MsbFirst);`);
      out.push(`${indent}    for sf_item in &${acc} { let sf_bytes = sf_item.encode()?; for b in sf_bytes { sf_enc.write_uint8(b); } }`);
      out.push(`${indent}    item_fields.insert("${sfName}".to_string(), FieldValue::Bytes(sf_enc.finish()));`);
      out.push(`${indent}}`);
    } else if (schema.types?.[sfType]) {
      // Named composite type — encode to bytes.
      const sfTypeName = toRustTypeName(sfType);
      const sfNeedsSuffix = typeNeedsInputOutputSuffix(sfType, schema);
      out.push(`${indent}{`);
      if (sfNeedsSuffix && isCompositeType(sfType, schema)) {
        out.push(`${indent}    let sf_bytes = ${sfTypeName}Input::from(${acc}.clone()).encode().unwrap_or_default();`);
      } else {
        out.push(`${indent}    let sf_bytes = ${acc}.encode()?;`);
      }
      out.push(`${indent}    item_fields.insert("${sfName}".to_string(), FieldValue::Bytes(sf_bytes));`);
      out.push(`${indent}}`);
    }
  }
  return out;
}

/**
 * Generates the encode method
 * Encodes input fields from self, writes const values directly, skips computed fields
 *
 * If the type has computed fields with parent references (../) or nested struct fields,
 * we generate encode_with_context() that accepts an EncodeContext parameter.
 * The encode() method creates an empty context and delegates to encode_with_context().
 */
function generateEncodeMethod(fields: Field[], defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema, containingTypeName?: string): string[] {
  const lines: string[] = [];
  const bitOrder = mapBitOrder(defaultBitOrder);

  // Check if this type has parent references or nested structs that might need context
  const hasParentRefs = typeHasParentReferences(fields);
  const hasNestedStructs = hasNestedStructFields(fields, schema);

  // Check if any field transitively contains back_reference types (needs compression dict)
  let fieldsContainBackRef = false;
  for (const field of fields) {
    const fieldType = field.type as string;
    if (fieldType === "array") {
      const items = (field as any).items;
      if (items?.type && schema.types?.[items.type]) {
        if (typeTransitivelyContainsBackReference(items.type, schema)) {
          fieldsContainBackRef = true;
          break;
        }
      }
      // Check inline choice/discriminated_union items
      if (items?.type === "choice" || items?.type === "discriminated_union") {
        const choiceVariants: string[] = (items.choices || items.variants || []).map((c: any) => c.type);
        if (choiceVariants.some(t => typeTransitivelyContainsBackReference(t, schema))) {
          fieldsContainBackRef = true;
          break;
        }
      }
    } else if (fieldType === "choice" || fieldType === "discriminated_union") {
      // Inline choice/discriminated_union field — check variants
      const fieldAny = field as any;
      const variantTypes: string[] = (fieldAny.choices || fieldAny.variants || []).map((c: any) => c.type);
      if (variantTypes.some(t => typeTransitivelyContainsBackReference(t, schema))) {
        fieldsContainBackRef = true;
        break;
      }
    } else if (schema.types?.[fieldType]) {
      if (typeTransitivelyContainsBackReference(fieldType, schema)) {
        fieldsContainBackRef = true;
        break;
      }
    }
  }

  const needsContext = hasParentRefs || hasNestedStructs || fieldsContainBackRef;

  emitEncodeMeasuring(lines, needsContext, { ensureDict: fieldsContainBackRef });
  if (needsContext) {
    // Generate encode() that delegates to encode_into_with_context()
    lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    if (fieldsContainBackRef) {
      // Ensure compression dict is created at the top-level encode boundary
      lines.push(`        let mut ctx = EncodeContext::new();`);
      lines.push(`        ctx.ensure_compression_dict();`);
      lines.push(`        self.encode_into_with_context(&mut encoder, &ctx)?;`);
    } else {
      lines.push(`        self.encode_into_with_context(&mut encoder, &EncodeContext::new())?;`);
    }
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
    lines.push(`        self.encode_into_with_context(encoder, &EncodeContext::new())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into_with_context(&mut encoder, ctx)?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {`);
  } else {
    lines.push(`    pub fn encode(&self) -> Result<Vec<u8>> {`);
    lines.push(`        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`);
    lines.push(`        self.encode_into(&mut encoder)?;`);
    lines.push(`        Ok(encoder.finish())`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
  }

  // If we have nested structs, build parent context for them
  let parentFieldsLineIdx = -1;
  if (hasNestedStructs) {
    lines.push(``);
    lines.push(`        // Build parent context for nested struct encoding`);
    parentFieldsLineIdx = lines.length;
    lines.push(`        let mut parent_fields: HashMap<std::string::String, FieldValue> = HashMap::new();`);
    for (const field of fields) {
      if (!field.name) continue;
      // Skip padding, const, and computed fields - they don't have input values
      const fieldAny = field as any;
      if (field.type === "padding") continue;
      if (fieldAny.const != null) continue;
      if (fieldAny.computed != null) continue;
      // Skip optional and conditional fields - they are Option<T> in Rust
      if (fieldAny.optional) continue;
      if (isFieldConditional(field)) continue;

      const rustFieldName = toRustFieldName(field.name);
      const fieldType = field.type as string;

      // Add field to parent context based on its type
      if (fieldType === "string") {
        lines.push(`        parent_fields.insert("${field.name}".to_string(), FieldValue::String(self.${rustFieldName}.clone()));`);
      } else if (fieldType === "array") {
        const items = (field as any).items;
        if (items?.type === "uint8") {
          lines.push(`        parent_fields.insert("${field.name}".to_string(), FieldValue::Bytes(self.${rustFieldName}.clone()));`);
        } else if (items?.type === "choice" || items?.type === "discriminated_union") {
          // Choice/discriminated union array: store as Items with sub-field values
          // This enables corresponding<Type> selectors to access sub-fields (like Go's reflect-based approach)
          const choices: Array<{type: string}> = items.choices || items.types || [];
          const choiceEnumName = inlineEnumName(containingTypeName || "", field.name);

          lines.push(`        // Collect items with sub-field values for choice array '${field.name}'`);
          lines.push(`        {`);
          lines.push(`            let mut items_data: Vec<(std::string::String, HashMap<std::string::String, FieldValue>)> = Vec::new();`);
          lines.push(`            for item in &self.${rustFieldName} {`);
          lines.push(`                let item_bytes = item.encode_measuring()?;`);
          lines.push(`                let mut item_fields: HashMap<std::string::String, FieldValue> = HashMap::new();`);
          lines.push(`                item_fields.insert("_encoded_size".to_string(), FieldValue::U64(item_bytes.len() as u64));`);
          // Match on the enum to extract sub-field values from each variant's Output struct
          lines.push(`                match item {`);
          for (const choice of choices) {
            const choiceTypeDef = schema.types?.[choice.type];
            const rustChoiceTypeName = toRustTypeName(choice.type);
            if (choiceTypeDef && "sequence" in choiceTypeDef) {
              const choiceFields = (choiceTypeDef as any).sequence as Field[];
              // Get extractable fields (non-padding, non-computed, non-const)
              const extractableFields = choiceFields.filter((f: any) =>
                f.name && f.type !== "padding" && !f.computed && f.const == null
              );
              lines.push(`                    ${choiceEnumName}::${rustChoiceTypeName}(v) => {`);
              // Variant inner value is bound to `v`; snapshot its sub-fields.
              lines.push(...emitItemFieldInserts(extractableFields, "v", "                        ", schema));
              lines.push(`                    },`);
            } else {
              // Non-sequence type (string alias, back_reference, etc.)
              lines.push(`                    ${choiceEnumName}::${rustChoiceTypeName}(_v) => {},`);
            }
          }
          lines.push(`                }`);
          lines.push(`                items_data.push((item.type_name().to_string(), item_fields));`);
          lines.push(`            }`);
          lines.push(`            parent_fields.insert("${field.name}".to_string(), FieldValue::Items(items_data));`);
          lines.push(`        }`);
        } else if (items?.type && schema.types && schema.types[items.type]) {
          // Named type array: store as Items with sub-field values
          const itemTypeDef = schema.types[items.type];
          const itemFields = (itemTypeDef && "sequence" in itemTypeDef) ? (itemTypeDef as any).sequence as Field[] : [];
          const itemsNeedCtx = itemFields.length > 0 && (typeHasParentReferences(itemFields) || hasNestedStructFields(itemFields, schema));
          const itemTypeName = items.type;

          lines.push(`        // Collect items with sub-field values for typed array '${field.name}'`);
          lines.push(`        {`);
          lines.push(`            let mut items_data: Vec<(std::string::String, HashMap<std::string::String, FieldValue>)> = Vec::new();`);
          // When items_need_ctx, we don't actually use `item` inside the loop
          // (we just push an empty placeholder), so bind to `_` to avoid the
          // `unused variable: item` lint.
          const itemBinding = itemsNeedCtx ? "_" : "item";
          lines.push(`            for ${itemBinding} in &self.${rustFieldName} {`);
          if (!itemsNeedCtx) {
            lines.push(`                let item_bytes = item.encode_measuring()?;`);
          } else {
            lines.push(`                let item_bytes = Vec::<u8>::new(); // Items need context, skip encoding for now`);
          }
          lines.push(`                let mut item_fields: HashMap<std::string::String, FieldValue> = HashMap::new();`);
          lines.push(`                item_fields.insert("_encoded_size".to_string(), FieldValue::U64(item_bytes.len() as u64));`);
          // Snapshot each element's sub-fields so `length_of`/`crc32_of
          // arr[first/last<T>].subfield` selectors can read them. Only when the
          // element encodes standalone (`item` is bound, not `_`); items that
          // need parent context fall back to the size-only record above.
          if (!itemsNeedCtx) {
            const extractable = itemFields.filter((f: any) =>
              f.name && f.type !== "padding" && !f.computed && f.const == null
            );
            lines.push(...emitItemFieldInserts(extractable, "item", "                ", schema));
          }
          lines.push(`                items_data.push(("${itemTypeName}".to_string(), item_fields));`);
          lines.push(`            }`);
          lines.push(`            parent_fields.insert("${field.name}".to_string(), FieldValue::Items(items_data));`);
          lines.push(`        }`);
        }
      } else if (["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64", "float32", "float64"].includes(fieldType)) {
        const conversion = getFieldValueConversion(field);
        lines.push(`        parent_fields.insert("${field.name}".to_string(), ${conversion}(self.${rustFieldName}));`);
      }
    }
    // Check if any array needs position tracking or iteration tracking to determine mutability of child_ctx
    const trackingTypesForMut = detectArraysNeedingPositionTracking(schema);
    const needsPositionTracking = fields.some(f => f.type === "array" && f.name && trackingTypesForMut.get(f.name)?.size);
    const needsIterationTracking = fields.some(f => f.type === "array" && f.name && arrayItemsUseCorrespondingSelectors(f as any, schema));
    if (needsPositionTracking || needsIterationTracking) {
      lines.push(`        let mut child_ctx = ctx.extend_with_parent(parent_fields);`);
    } else {
      lines.push(`        let child_ctx = ctx.extend_with_parent(parent_fields);`);
    }
    lines.push(`        let _ = &child_ctx; // Used by nested struct encoding`);
  }

  // Pre-pass for position tracking (first/last/corresponding selectors)
  {
    const trackingTypes = detectArraysNeedingPositionTracking(schema);

    for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex++) {
      const field = fields[fieldIndex];
      if (field.type !== "array") continue;
      const fieldAny = field as any;
      const items = fieldAny.items;
      if (!items) continue;

      const typesToTrack = trackingTypes.get(field.name!);
      if (!typesToTrack || typesToTrack.size === 0) continue;

      const rustFieldName = toRustFieldName(field.name!);
      const isChoiceArray = items.type === "choice";

      // We need a mutable context for position tracking
      // If we already have child_ctx, make it mutable
      const ctxVarName = hasNestedStructs ? "child_ctx" : "prepass_ctx";

      if (!hasNestedStructs) {
        // Create a temporary mutable context just for position tracking
        lines.push(``);
        lines.push(`        // Position tracking pre-pass for selectors`);
        lines.push(`        let mut ${ctxVarName} = ${needsContext ? "ctx.clone()" : "EncodeContext::new()"};`);
      } else {
        // child_ctx already exists, but it's immutable - we need to make it mutable
        // Actually, child_ctx is already a local owned value. We just need to redeclare it as mutable
      }

      // Calculate initial offset: sum of static sizes of all preceding fields
      let staticOffset = 0;
      const dynamicParts: string[] = [];
      for (let i = 0; i < fieldIndex; i++) {
        const precedingField = fields[i];
        const fieldSize = getStaticFieldSize(precedingField, schema);
        if (fieldSize > 0) {
          staticOffset += fieldSize;
        } else if (precedingField.name && precedingField.type !== "padding") {
          // Variable-size field - need to encode to measure
          const prustFieldName = toRustFieldName(precedingField.name);
          // Check if this is a nested struct type that needs context
          const pFieldType = precedingField.type as string;
          const pTypeDef = schema.types?.[pFieldType];
          const pNeedsContext = pTypeDef && "sequence" in pTypeDef &&
            (typeHasParentReferences((pTypeDef as any).sequence as Field[]) ||
             hasNestedStructFields((pTypeDef as any).sequence as Field[], schema));
          if (pNeedsContext && hasNestedStructs) {
            dynamicParts.push(`self.${prustFieldName}.encode_with_context(&child_ctx.as_measuring())?.len()`);
          } else {
            dynamicParts.push(`self.${prustFieldName}.encode_measuring()?.len()`);
          }
        }
      }

      let offsetExpr: string;
      if (staticOffset === 0 && dynamicParts.length === 0) {
        offsetExpr = "0";
      } else if (dynamicParts.length === 0) {
        offsetExpr = `${staticOffset}`;
      } else {
        const parts = staticOffset > 0 ? [`${staticOffset}`, ...dynamicParts] : dynamicParts;
        offsetExpr = parts.join(" + ");
      }

      lines.push(``);
      lines.push(`        // Pre-pass: compute positions for '${field.name}' array (first/last/corresponding selectors)`);
      lines.push(`        let mut ${rustFieldName}_offset: usize = ${offsetExpr};`);

      // Account for length prefix
      const kind = fieldAny.kind;
      if (kind === "length_prefixed" || kind === "length_prefixed_items") {
        const lengthSize = rustLengthPrefixSizeExpr(fieldAny, `self.${rustFieldName}.len()`);
        lines.push(`        ${rustFieldName}_offset += ${lengthSize}; // Account for length prefix`);
      }

      if (isChoiceArray) {
        lines.push(`        for prepass_item in &self.${rustFieldName} {`);
        for (const typeName of typesToTrack) {
          const rustTypeName = toRustTypeName(typeName);
          // Check item type using type_name() method
          lines.push(`            if prepass_item.type_name() == "${typeName}" {`);
          lines.push(`                ${hasNestedStructs ? "child_ctx" : ctxVarName}.track_position("${field.name}_${typeName}", ${rustFieldName}_offset);`);
          lines.push(`            }`);
        }
        lines.push(`            // Advance offset by item size`);
        lines.push(`            ${rustFieldName}_offset += prepass_item.encode_measuring()?.len();`);
        lines.push(`        }`);
      } else {
        // Single-type array
        const itemTypeName = items.type;
        if (typesToTrack.has(itemTypeName)) {
          lines.push(`        for prepass_item in &self.${rustFieldName} {`);
          lines.push(`            ${hasNestedStructs ? "child_ctx" : ctxVarName}.track_position("${field.name}_${itemTypeName}", ${rustFieldName}_offset);`);
          lines.push(`            ${rustFieldName}_offset += prepass_item.encode_measuring()?.len();`);
          lines.push(`        }`);
        }
      }
    }
  }

  // Determine which fields are consumed by from_after_field
  // When a computed field has from_after_field, it encodes ALL subsequent fields itself
  // So the outer loop must skip them
  const fieldsConsumedByFromAfter = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const fieldAny = fields[i] as any;
    if (fieldAny.computed?.type === "length_of" && fieldAny.computed?.from_after_field) {
      const fromAfterField = fieldAny.computed.from_after_field;
      const fromAfterIndex = fields.findIndex(f => f.name === fromAfterField);
      if (fromAfterIndex !== -1) {
        // Mark all fields after from_after_field as consumed (except the computed field itself)
        for (let j = fromAfterIndex + 1; j < fields.length; j++) {
          if (fields[j].name && fields[j].name !== fields[i].name) {
            fieldsConsumedByFromAfter.add(fields[j].name!);
          }
        }
      }
    }
  }

  // Compute per-field byte-alignment for optimized encode calls
  const fieldAlignments = computeFieldAlignments(fields);

  // Stateful accumulator for field_id_delta computed fields (Thrift-style field-id
  // deltas). One per struct, advances only for fields actually emitted.
  if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
    lines.push(`        let mut __field_id_acc: i64 = 0;`);
    lines.push(`        let _ = &mut __field_id_acc;`);
  }

  // Generate encoding logic for each field
  for (let fieldIdx = 0; fieldIdx < fields.length; fieldIdx++) {
    const field = fields[fieldIdx];
    const fieldByteAligned = fieldAlignments[fieldIdx];
    // Skip fields without names
    if (!field.name) {
      continue;
    }

    // Skip fields that are already encoded by from_after_field content-first encoding
    if (fieldsConsumedByFromAfter.has(field.name)) {
      continue;
    }

    const fieldAny = field as any;

    // Handle const fields - write the constant value directly
    // Note: Use loose equality (!=) to handle both undefined and null
    // (Rust serde serializes Option::None as null in JSON)
    if (fieldAny.const != null) {
      lines.push(...generateEncodeConstField(field, fieldAny.const, defaultEndianness, "        ", fieldByteAligned));
      continue;
    }

    // Handle computed fields - compute value and encode it
    if (fieldAny.computed != null) {
      // Use child_ctx if we have nested structs (it has parent fields + position tracking),
      // otherwise use ctx (the raw parameter). Tracking-based selectors need this.
      const ctxVarForComputed = hasNestedStructs ? "child_ctx" : (needsContext ? "ctx" : undefined);
      // `../` parent references must resolve against the INCOMING context (`ctx`),
      // never `child_ctx`. `child_ctx` has THIS struct's own frame pushed on top
      // (for its nested children), so resolving the struct's own `../foo` against
      // it would be off by one frame ("Parent field 'foo' not found at level 1").
      const parentRefCtxVar = ctxVarForComputed === undefined ? undefined : "ctx";
      lines.push(...generateEncodeComputedField(field, fields, defaultEndianness, "        ", ctxVarForComputed, schema, parentRefCtxVar));
      continue;
    }

    // Handle conditional fields - only encode if condition is true AND value is Some
    if (isFieldConditional(field)) {
      lines.push(...generateEncodeConditionalField(field, fields, defaultEndianness, "        ", fieldByteAligned));
      continue;
    }

    // Regular input field - encode from self
    // For nested structs, pass context if needed
    const fieldType = field.type as string;
    if (hasNestedStructs && schema.types && schema.types[fieldType] && "sequence" in schema.types[fieldType]) {
      lines.push(...generateEncodeNestedStructField(field, defaultEndianness, "        ", schema));
    } else {
      // Determine if this array field needs context for encoding
      let choiceCtxVarForField: string | undefined;
      if (fieldType === "array" && schema) {
        const fieldItems = (field as any).items;
        if (fieldItems?.type === "choice" || fieldItems?.type === "discriminated_union") {
          // Check if any variant in this choice needs encode context
          const choiceTypes: string[] = fieldItems.choices?.map((c: any) => c.type) || fieldItems.types?.map((t: any) => t.type) || [];
          const anyChoiceVariantNeedsCtx = choiceTypes.some(t => variantTypeNeedsEncodeContext(t, schema));
          if (anyChoiceVariantNeedsCtx) {
            const trackingTypes = detectArraysNeedingPositionTracking(schema);
            const hasTracking = (trackingTypes.get(field.name!)?.size ?? 0) > 0;
            if (hasTracking || hasNestedStructs) {
              choiceCtxVarForField = hasNestedStructs ? "child_ctx" : "prepass_ctx";
            }
          }
        } else if (fieldItems?.type && arrayItemsUseCorrespondingSelectors(field as any, schema)) {
          // Non-choice typed array whose items use corresponding selectors — need iteration tracking
          if (hasNestedStructs) {
            choiceCtxVarForField = "child_ctx";
          }
        }
      }
      lines.push(...generateEncodeField(field, defaultEndianness, "        ", schema, hasNestedStructs, choiceCtxVarForField, fieldByteAligned));
    }
  }

  lines.push(`        Ok(())`);
  lines.push(`    }`);
  lines.push(``);

  // If parent_fields has no .insert() calls (all fields were const/computed/
  // optional/conditional), drop the `mut` so rustc doesn't warn.
  if (parentFieldsLineIdx >= 0) {
    demoteLetMutIfNeverMutated(lines, parentFieldsLineIdx, "parent_fields");
  }

  return lines;
}

/**
 * Generates encoding code for a nested struct field with context passing
 */
function generateEncodeNestedStructField(field: Field, defaultEndianness: string, indent: string, schema: BinarySchema): string[] {
  const lines: string[] = [];
  const rustFieldName = toRustFieldName(field.name);
  const fieldType = field.type as string;

  // Check if the nested type needs context
  const typeDef = schema.types[fieldType];
  let nestedNeedsContext = false;
  if (typeDef && "sequence" in typeDef) {
    const nestedFields = typeDef.sequence;
    nestedNeedsContext = typeHasParentReferences(nestedFields) || hasNestedStructFields(nestedFields, schema);
  }
  // Also check if nested type transitively contains back_references
  const nestedContainsBackRef = typeTransitivelyContainsBackReference(fieldType, schema);

  if (nestedNeedsContext) {
    if (nestedContainsBackRef) {
      // Both parent context and compression context needed
      lines.push(`${indent}// Encode nested struct ${field.name} with parent + compression context`);
      lines.push(`${indent}let ${rustFieldName}_ctx = child_ctx.with_base_offset(encoder.byte_offset());`);
      lines.push(`${indent}self.${rustFieldName}.encode_into_with_context(encoder, &${rustFieldName}_ctx)?;`);
    } else {
      lines.push(`${indent}// Encode nested struct ${field.name} with context`);
      lines.push(`${indent}self.${rustFieldName}.encode_into_with_context(encoder, &child_ctx)?;`);
    }
  } else if (nestedContainsBackRef) {
    lines.push(`${indent}// Encode nested struct ${field.name} with compression context`);
    lines.push(`${indent}let ${rustFieldName}_ctx = ctx.with_base_offset(encoder.byte_offset());`);
    lines.push(`${indent}self.${rustFieldName}.encode_into_with_context(encoder, &${rustFieldName}_ctx)?;`);
  } else {
    lines.push(`${indent}// Encode nested struct ${field.name}`);
    lines.push(`${indent}self.${rustFieldName}.encode_into(encoder)?;`);
  }

  return lines;
}

/**
 * Generates encoding code for a conditional field
 * The field is Option<T> and only encoded if the condition is true
 */
function generateEncodeConditionalField(field: Field, allFields: Field[], defaultEndianness: string, indent: string, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const fieldAny = field as any;
  const condition = fieldAny.conditional;
  const rustFieldName = toRustFieldName(field.name);

  // Convert the condition expression to Rust (with self. prefix for field references)
  // Pass allFields so we can detect conditional parent fields for Option-safe access
  const rustCondition = convertConditionalToRust(condition, "self.", allFields);

  // Generate: if condition { if let Some(value) = self.field { encode(value) } }
  lines.push(`${indent}if ${rustCondition} {`);
  lines.push(`${indent}    if let Some(ref value) = self.${rustFieldName} {`);

  // Generate encoding for the value - we need to use "value" instead of "self.field"
  const encodeLines = generateEncodeFieldWithValue(field, "value", defaultEndianness, `${indent}        `, byteAligned);
  lines.push(...encodeLines);

  lines.push(`${indent}    }`);
  lines.push(`${indent}}`);

  return lines;
}

/**
 * Generates encoding code for a computed field
 * Computes the value from the target field and encodes it
 *
 * @param field - The computed field definition
 * @param allFields - All fields in the containing type
 * @param defaultEndianness - Default endianness for the schema
 * @param indent - Indentation string
 * @param ctxVar - Optional context variable name (e.g., "ctx") for parent references
 * @param schema - Optional schema for type lookups
 */
function generateEncodeComputedField(
  field: Field,
  allFields: Field[],
  defaultEndianness: string,
  indent: string,
  ctxVar?: string,
  schema?: BinarySchema,
  // Context to resolve `../` parent references against. This MUST be the
  // INCOMING context (the function's `ctx` parameter), not `child_ctx`.
  // `child_ctx` has THIS struct's own frame pushed on top (for its nested
  // children to reference), so resolving the struct's own `../foo` against it
  // would look one frame too shallow — the off-by-one that produced
  // "Parent field 'foo' not found at level 1". Tracking-based selectors
  // (first/last/corresponding/position) still use `ctxVar` (child_ctx) because
  // that is where their position/iteration state is recorded.
  parentRefCtxVar?: string
): string[] {
  const lines: string[] = [];
  const fieldAny = field as any;
  const computed = fieldAny.computed;
  const fieldName = field.name;
  const endianness = fieldAny.endianness || defaultEndianness;
  const rustEndianness = mapEndianness(endianness);

  // Context used for `../` parent-reference resolution. Falls back to ctxVar
  // for callers that don't distinguish (e.g. sub-field encoding without a
  // pushed child frame).
  const parentCtx = parentRefCtxVar ?? ctxVar;

  // Helper to convert computed variable name (avoid Rust reserved keywords)
  const computedVarName = toRustFieldName(fieldName) + "_computed";

  // field_id_delta: stateful accumulator (Thrift-style field-id deltas).
  // delta = id - last_emitted; last_emitted = id. Only emitted (conditional-true)
  // fields advance the accumulator.
  if (computed.type === "field_id_delta") {
    const id = computed.id ?? 0;
    const isConditional = isFieldConditional(field);
    const innerIndent = isConditional ? indent + "    " : indent;
    const body: string[] = [];
    body.push(`${innerIndent}// Computed field '${fieldName}': field_id_delta (id=${id})`);
    body.push(`${innerIndent}let ${computedVarName} = ${id}i64 - __field_id_acc;`);
    body.push(`${innerIndent}__field_id_acc = ${id}i64;`);
    body.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, innerIndent));
    if (isConditional) {
      const condition = convertConditionalToRust(fieldAny.conditional, "self.", allFields);
      lines.push(`${indent}if ${condition} {`);
      lines.push(...body);
      lines.push(`${indent}}`);
    } else {
      lines.push(...body);
    }
    return lines;
  }

  if (computed.type === "length_of") {
    // Check for from_after_field (ASN.1/DER style length calculation)
    const fromAfterField = computed.from_after_field;
    if (fromAfterField) {
      // Content-first encoding: encode all fields after from_after_field first,
      // then write the length, then write the encoded content.

      // Find the index of from_after_field in the containing sequence
      const fromAfterIndex = allFields.findIndex(f => f.name === fromAfterField);
      if (fromAfterIndex === -1) {
        throw new Error(`Computed field '${fieldName}' references from_after_field '${fromAfterField}' which doesn't exist in type`);
      }

      // Get all fields after the from_after_field
      const fieldsAfter = allFields.slice(fromAfterIndex + 1);

      const piecesVar = `${computedVarName}_pieces`;

      lines.push(`${indent}// Content-first encoding for from_after_field '${fromAfterField}'`);
      lines.push(`${indent}// Phase 1: Encode all content fields after '${fromAfterField}' to measure total size`);
      lines.push(`${indent}let mut ${piecesVar}: Vec<Vec<u8>> = Vec::new();`);
      lines.push(`${indent}let mut ${computedVarName}: usize = 0;`);

      // Track nested from_after_field - if a subsequent field also has from_after_field,
      // it will handle the remaining fields itself
      let skipRemainder = false;

      for (const afterField of fieldsAfter) {
        const afterFieldAny = afterField as any;
        if (!afterField.name) continue;
        if (afterField.name === fieldName) continue; // Skip self

        if (skipRemainder) continue;

        // Check if this field has its own from_after_field (nested)
        if (afterFieldAny.computed?.type === "length_of" && afterFieldAny.computed.from_after_field) {
          skipRemainder = true; // Nested from_after_field handles remaining fields
        }

        const afterRustName = toRustFieldName(afterField.name);
        const afterEndianness = afterFieldAny.endianness || defaultEndianness;
        const afterRustEndianness = mapEndianness(afterEndianness);

        // Encode field to temporary bytes
        if (afterFieldAny.const != null) {
          // Const field - encode the constant value
          lines.push(`${indent}{`);
          lines.push(`${indent}    let mut temp = BitStreamEncoder::new(BitOrder::MsbFirst);`);
          const constVal = afterFieldAny.const;
          switch (afterField.type) {
            case "uint8":
              lines.push(`${indent}    temp.write_uint8(${constVal}u8);`);
              break;
            case "uint16":
              lines.push(`${indent}    temp.write_uint16(${constVal}u16, Endianness::${afterRustEndianness});`);
              break;
            case "uint32":
              lines.push(`${indent}    temp.write_uint32(${constVal}u32, Endianness::${afterRustEndianness});`);
              break;
            case "uint64":
              lines.push(`${indent}    temp.write_uint64(${constVal}u64, Endianness::${afterRustEndianness});`);
              break;
            default:
              lines.push(`${indent}    temp.write_uint8(${constVal}u8);`);
              break;
          }
          lines.push(`${indent}    let bytes = temp.finish();`);
          lines.push(`${indent}    ${computedVarName} += bytes.len();`);
          lines.push(`${indent}    ${piecesVar}.push(bytes);`);
          lines.push(`${indent}}`);
        } else if (afterFieldAny.computed != null) {
          // Nested computed field within from_after_field content
          const nestedComputed = afterFieldAny.computed;

          if (nestedComputed.type === "length_of" && nestedComputed.target && !nestedComputed.from_after_field) {
            // Simple length_of with a target: compute length of target field, write as varlength
            const targetName = nestedComputed.target;
            const targetRustName = toRustFieldName(targetName);
            const targetField = fieldsAfter.find(f => f.name === targetName);
            const targetTypeDef = targetField && schema && schema.types ? schema.types[targetField.type as string] : null;

            lines.push(`${indent}{`);
            lines.push(`${indent}    // Computed length_of '${targetName}' — measure target then write length`);
            lines.push(`${indent}    let mut temp = BitStreamEncoder::new(BitOrder::MsbFirst);`);

            if (targetTypeDef) {
              // Composite target — encode to measure
              lines.push(`${indent}    let target_bytes = self.${targetRustName}.encode()?;`);
              lines.push(`${indent}    let target_len = target_bytes.len();`);
            } else if (targetField && targetField.type === "array") {
              // Array target — encode elements to measure
              const items = (targetField as any).items;
              if (items?.type === "uint8") {
                lines.push(`${indent}    let target_len = self.${targetRustName}.len();`);
              } else {
                lines.push(`${indent}    let mut arr_temp = BitStreamEncoder::new(BitOrder::MsbFirst);`);
                lines.push(`${indent}    for item in &self.${targetRustName} { let ib = item.encode()?; for b in ib { arr_temp.write_uint8(b); } }`);
                lines.push(`${indent}    let target_len = arr_temp.finish().len();`);
              }
            } else if (targetField && (targetField.type === "string" || targetField.type === "bytes")) {
              lines.push(`${indent}    let target_len = self.${targetRustName}.len();`);
            } else if (targetField && (targetField.type === "uint8" || targetField.type === "int8" || targetField.type === "bool")) {
              lines.push(`${indent}    let target_len = 1usize;`);
            } else if (targetField && (targetField.type === "uint16" || targetField.type === "int16")) {
              lines.push(`${indent}    let target_len = 2usize;`);
            } else if (targetField && (targetField.type === "uint32" || targetField.type === "int32" || targetField.type === "float32")) {
              lines.push(`${indent}    let target_len = 4usize;`);
            } else if (targetField && (targetField.type === "uint64" || targetField.type === "int64" || targetField.type === "float64")) {
              lines.push(`${indent}    let target_len = 8usize;`);
            } else {
              throw new Error(`Rust generator: unsupported target type '${targetField?.type}' for computed length_of '${targetName}'`);
            }

            // Write the varlength
            if (afterField.type === "varlength") {
              const encoding = afterFieldAny.encoding || "der";
              lines.push(`${indent}    temp.write_varlength(target_len as u64, "${encoding}")?;`);
            } else {
              // Fixed-size length type
              switch (afterField.type) {
                case "uint8":
                  lines.push(`${indent}    temp.write_uint8(target_len as u8);`);
                  break;
                case "uint16":
                  lines.push(`${indent}    temp.write_uint16(target_len as u16, Endianness::${afterRustEndianness});`);
                  break;
                case "uint32":
                  lines.push(`${indent}    temp.write_uint32(target_len as u32, Endianness::${afterRustEndianness});`);
                  break;
                default:
                  lines.push(`${indent}    temp.write_uint8(target_len as u8); // fallback`);
              }
            }

            lines.push(`${indent}    let bytes = temp.finish();`);
            lines.push(`${indent}    ${computedVarName} += bytes.len();`);
            lines.push(`${indent}    ${piecesVar}.push(bytes);`);
            lines.push(`${indent}}`);
          } else if (schema && schema.types && schema.types[afterField.type as string]) {
            // Composite computed field — encode the entire sub-struct
            lines.push(`${indent}{`);
            lines.push(`${indent}    let bytes = self.${afterRustName}.encode()?;`);
            lines.push(`${indent}    ${computedVarName} += bytes.len();`);
            lines.push(`${indent}    ${piecesVar}.push(bytes);`);
            lines.push(`${indent}}`);
          } else if (nestedComputed.type === "length_of" && nestedComputed.from_after_field) {
            // Nested from_after_field — recursively generate content-first encoding
            // This field measures everything after itself and the outer loop skips those fields
            const nestedFromAfterField = nestedComputed.from_after_field;
            const nestedFromAfterIndex = allFields.findIndex(f => f.name === nestedFromAfterField);
            const nestedFieldsAfter = allFields.slice(nestedFromAfterIndex + 1);
            const nestedPiecesVar = `${afterRustName}_pieces`;
            const nestedComputedVar = `${afterRustName}_computed`;

            lines.push(`${indent}// Nested from_after_field '${afterField.name}': content-first encoding`);
            lines.push(`${indent}{`);
            lines.push(`${indent}    let mut ${nestedPiecesVar}: Vec<Vec<u8>> = Vec::new();`);
            lines.push(`${indent}    let mut ${nestedComputedVar}: usize = 0;`);

            for (const nestedAfterField of nestedFieldsAfter) {
              const nestedAfterFieldAny = nestedAfterField as any;
              if (!nestedAfterField.name) continue;
              if (nestedAfterField.name === afterField.name) continue;

              const nAfterRustName = toRustFieldName(nestedAfterField.name);
              const nAfterEndianness = nestedAfterFieldAny.endianness || defaultEndianness;
              const nAfterRustEndianness = mapEndianness(nAfterEndianness);

              if (nestedAfterFieldAny.const != null) {
                lines.push(`${indent}    {`);
                lines.push(`${indent}        let mut temp = BitStreamEncoder::new(BitOrder::MsbFirst);`);
                switch (nestedAfterField.type) {
                  case "uint8":
                    lines.push(`${indent}        temp.write_uint8(${nestedAfterFieldAny.const}u8);`);
                    break;
                  default:
                    lines.push(`${indent}        temp.write_uint8(${nestedAfterFieldAny.const}u8);`);
                }
                lines.push(`${indent}        let bytes = temp.finish();`);
                lines.push(`${indent}        ${nestedComputedVar} += bytes.len();`);
                lines.push(`${indent}        ${nestedPiecesVar}.push(bytes);`);
                lines.push(`${indent}    }`);
              } else if (schema && schema.types && schema.types[nestedAfterField.type as string]) {
                lines.push(`${indent}    {`);
                lines.push(`${indent}        let bytes = self.${nAfterRustName}.encode()?;`);
                lines.push(`${indent}        ${nestedComputedVar} += bytes.len();`);
                lines.push(`${indent}        ${nestedPiecesVar}.push(bytes);`);
                lines.push(`${indent}    }`);
              } else if (nestedAfterField.type === "array") {
                const arrayItems = nestedAfterFieldAny.items;
                lines.push(`${indent}    {`);
                lines.push(`${indent}        let mut temp = BitStreamEncoder::new(BitOrder::MsbFirst);`);
                if (nestedAfterFieldAny.kind === "byte_length_prefixed" && nestedAfterFieldAny.length_encoding) {
                  // Byte-length-prefixed array with varlength length
                  lines.push(`${indent}        let mut arr_content = BitStreamEncoder::new(BitOrder::MsbFirst);`);
                  if (arrayItems?.type === "uint8") {
                    lines.push(`${indent}        for item in &self.${nAfterRustName} { arr_content.write_uint8(*item); }`);
                  } else if (schema && schema.types && schema.types[arrayItems?.type as string]) {
                    lines.push(`${indent}        for item in &self.${nAfterRustName} { let ib = item.encode()?; for b in ib { arr_content.write_uint8(b); } }`);
                  }
                  lines.push(`${indent}        let arr_bytes = arr_content.finish();`);
                  lines.push(`${indent}        let arr_len = arr_bytes.len();`);
                  lines.push(`${indent}        temp.write_varlength(arr_len as u64, "${nestedAfterFieldAny.length_encoding || "der"}")?;`);
                  lines.push(`${indent}        for b in &arr_bytes { temp.write_uint8(*b); }`);
                } else if (arrayItems?.type === "uint8") {
                  lines.push(`${indent}        for item in &self.${nAfterRustName} { temp.write_uint8(*item); }`);
                } else if (schema && schema.types && schema.types[arrayItems?.type as string]) {
                  lines.push(`${indent}        for item in &self.${nAfterRustName} { let ib = item.encode()?; for b in ib { temp.write_uint8(b); } }`);
                }
                lines.push(`${indent}        let bytes = temp.finish();`);
                lines.push(`${indent}        ${nestedComputedVar} += bytes.len();`);
                lines.push(`${indent}        ${nestedPiecesVar}.push(bytes);`);
                lines.push(`${indent}    }`);
              }
            }

            // Write the nested length
            lines.push(`${indent}    let mut temp = BitStreamEncoder::new(BitOrder::MsbFirst);`);
            const nestedEncoding = afterFieldAny.encoding || "der";
            lines.push(`${indent}    temp.write_varlength(${nestedComputedVar} as u64, "${nestedEncoding}")?;`);
            lines.push(`${indent}    let len_bytes = temp.finish();`);
            lines.push(`${indent}    ${computedVarName} += len_bytes.len();`);
            lines.push(`${indent}    ${piecesVar}.push(len_bytes);`);

            // Write the nested content
            lines.push(`${indent}    for piece in &${nestedPiecesVar} {`);
            lines.push(`${indent}        ${computedVarName} += piece.len();`);
            lines.push(`${indent}        ${piecesVar}.push(piece.clone());`);
            lines.push(`${indent}    }`);
            lines.push(`${indent}}`);
          } else {
            // Other primitive computed field
            lines.push(`${indent}// Skipping computed field '${afterField.name}' (type: ${afterField.type}, computed: ${JSON.stringify(nestedComputed)})`);
          }
        } else if (schema && schema.types && schema.types[afterField.type as string]) {
          // Composite type - call encode()
          lines.push(`${indent}{`);
          lines.push(`${indent}    let bytes = self.${afterRustName}.encode()?;`);
          lines.push(`${indent}    ${computedVarName} += bytes.len();`);
          lines.push(`${indent}    ${piecesVar}.push(bytes);`);
          lines.push(`${indent}}`);
        } else if (afterField.type === "string") {
          // String field
          const strEncoding = afterFieldAny.encoding || "utf8";
          const strKind = afterFieldAny.kind;
          lines.push(`${indent}{`);
          lines.push(`${indent}    let mut temp = BitStreamEncoder::new(BitOrder::MsbFirst);`);
          if (strEncoding === "latin1" || strEncoding === "ascii") {
            lines.push(`${indent}    for c in self.${afterRustName}.chars() { temp.write_uint8(c as u8); }`);
          } else {
            lines.push(`${indent}    for b in self.${afterRustName}.as_bytes() { temp.write_uint8(*b); }`);
          }
          if (strKind === "null_terminated") {
            lines.push(`${indent}    temp.write_uint8(0);`);
          }
          lines.push(`${indent}    let bytes = temp.finish();`);
          lines.push(`${indent}    ${computedVarName} += bytes.len();`);
          lines.push(`${indent}    ${piecesVar}.push(bytes);`);
          lines.push(`${indent}}`);
        } else if (afterField.type === "array") {
          // Array field
          const arrayItems = afterFieldAny.items;
          lines.push(`${indent}{`);
          lines.push(`${indent}    let mut temp = BitStreamEncoder::new(BitOrder::MsbFirst);`);
          if (afterFieldAny.kind === "byte_length_prefixed" && afterFieldAny.length_encoding) {
            // Byte-length-prefixed with varlength: encode content first, write length, then content
            lines.push(`${indent}    let mut arr_content = BitStreamEncoder::new(BitOrder::MsbFirst);`);
            if (arrayItems?.type === "uint8") {
              lines.push(`${indent}    for item in &self.${afterRustName} { arr_content.write_uint8(*item); }`);
            } else {
              lines.push(`${indent}    for item in &self.${afterRustName} {`);
              lines.push(`${indent}        let ib = item.encode()?;`);
              lines.push(`${indent}        for b in ib { arr_content.write_uint8(b); }`);
              lines.push(`${indent}    }`);
            }
            lines.push(`${indent}    let arr_bytes = arr_content.finish();`);
            const le = afterFieldAny.length_encoding || "der";
            lines.push(`${indent}    temp.write_varlength(arr_bytes.len() as u64, "${le}")?;`);
            lines.push(`${indent}    for b in &arr_bytes { temp.write_uint8(*b); }`);
          } else if (arrayItems?.type === "uint8") {
            lines.push(`${indent}    for item in &self.${afterRustName} { temp.write_uint8(*item); }`);
          } else {
            lines.push(`${indent}    for item in &self.${afterRustName} {`);
            lines.push(`${indent}        let ib = item.encode()?;`);
            lines.push(`${indent}        for b in ib { temp.write_uint8(b); }`);
            lines.push(`${indent}    }`);
          }
          lines.push(`${indent}    let bytes = temp.finish();`);
          lines.push(`${indent}    ${computedVarName} += bytes.len();`);
          lines.push(`${indent}    ${piecesVar}.push(bytes);`);
          lines.push(`${indent}}`);
        } else {
          // Primitive field
          lines.push(`${indent}{`);
          lines.push(`${indent}    let mut temp = BitStreamEncoder::new(BitOrder::MsbFirst);`);
          switch (afterField.type) {
            case "uint8":
              lines.push(`${indent}    temp.write_uint8(self.${afterRustName});`);
              break;
            case "uint16":
              lines.push(`${indent}    temp.write_uint16(self.${afterRustName}, Endianness::${afterRustEndianness});`);
              break;
            case "uint32":
              lines.push(`${indent}    temp.write_uint32(self.${afterRustName}, Endianness::${afterRustEndianness});`);
              break;
            case "uint64":
              lines.push(`${indent}    temp.write_uint64(self.${afterRustName}, Endianness::${afterRustEndianness});`);
              break;
            case "int8":
              lines.push(`${indent}    temp.write_int8(self.${afterRustName});`);
              break;
            case "int16":
              lines.push(`${indent}    temp.write_int16(self.${afterRustName}, Endianness::${afterRustEndianness});`);
              break;
            case "int32":
              lines.push(`${indent}    temp.write_int32(self.${afterRustName}, Endianness::${afterRustEndianness});`);
              break;
            case "int64":
              lines.push(`${indent}    temp.write_int64(self.${afterRustName}, Endianness::${afterRustEndianness});`);
              break;
            case "float32":
              lines.push(`${indent}    temp.write_float32(self.${afterRustName}, Endianness::${afterRustEndianness});`);
              break;
            case "float64":
              lines.push(`${indent}    temp.write_float64(self.${afterRustName}, Endianness::${afterRustEndianness});`);
              break;
            case "varlength": {
              const vlEnc = afterFieldAny.encoding || "der";
              lines.push(`${indent}    temp.write_varlength(self.${afterRustName}, "${vlEnc}")?;`);
              break;
            }
            default:
              lines.push(`${indent}    // Unknown primitive type: ${afterField.type}`);
              break;
          }
          lines.push(`${indent}    let bytes = temp.finish();`);
          lines.push(`${indent}    ${computedVarName} += bytes.len();`);
          lines.push(`${indent}    ${piecesVar}.push(bytes);`);
          lines.push(`${indent}}`);
        }
      }

      // Phase 2: Write the varlength length
      lines.push(`${indent}// Phase 2: Write the length (now we know the exact size)`);
      if (field.type === "varlength") {
        const encoding = fieldAny.encoding || "der";
        lines.push(`${indent}encoder.write_varlength(${computedVarName} as u64, "${encoding}")?;`);
      } else {
        lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
      }

      // Phase 3: Write the collected content
      lines.push(`${indent}// Phase 3: Write the collected content bytes`);
      lines.push(`${indent}for piece in &${piecesVar} {`);
      lines.push(`${indent}    for b in piece {`);
      lines.push(`${indent}        encoder.write_uint8(*b);`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}}`);

      return lines;
    }

    // Compute length of target field
    const target = computed.target as string;
    if (!target) {
      throw new Error(`Computed field '${fieldName}' (length_of) has no target specified`);
    }

    // Check for first/last selector in length_of target (MUST come before simple parent ref check)
    const firstLastInfoLen = parseFirstLastTarget(target);
    if (firstLastInfoLen) {
      // length_of with first/last selector - find the first/last item of the
      // given type in the parent array, then take either its `_encoded_size`
      // (no sub-field path) or the length of a named sub-field.
      const { arrayPath, filterType, selector } = firstLastInfoLen;
      const ctxRef = ctxVar || "child_ctx";
      const remainingPath = target.substring(target.indexOf(']') + 1);
      const fieldAccess = remainingPath ? remainingPath.slice(1) : ""; // strip leading "."
      const accessor = selector === "first" ? "first_item_of_type" : "last_item_of_type";

      lines.push(`${indent}// Computed field '${fieldName}': length_of '${target}' (${selector}<${filterType}>${remainingPath || ""})`);
      lines.push(`${indent}let ${computedVarName} = match ${ctxRef}.find_parent_field("${arrayPath}") {`);
      lines.push(`${indent}    Some(array_val) => {`);
      lines.push(`${indent}        match array_val.${accessor}("${filterType}") {`);
      if (fieldAccess) {
        lines.push(`${indent}            Some(item_fields) => item_fields.get("${fieldAccess}").map(|v| v.length_of_value()).unwrap_or(0),`);
      } else {
        lines.push(`${indent}            Some(item_fields) => item_fields.get("_encoded_size").map(|v| v.length_of_value()).unwrap_or(0),`);
      }
      lines.push(`${indent}            None => 0,`);
      lines.push(`${indent}        }`);
      lines.push(`${indent}    },`);
      lines.push(`${indent}    None => 0,`);
      lines.push(`${indent}};`);
      // Apply offset if specified
      if (computed.offset !== undefined && computed.offset !== 0) {
        lines.push(`${indent}let ${computedVarName} = ${computedVarName} + ${computed.offset};`);
      }
      lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
      return lines;
    }

    // Check for corresponding selector in length_of target (MUST come before simple parent ref check)
    const correspondingInfoLen = parseCorrespondingTarget(target);
    if (correspondingInfoLen) {
      const { levelsUp, arrayPath, filterType, remainingPath } = correspondingInfoLen;
      const ctxRef = ctxVar || "child_ctx";
      const fieldAccess = remainingPath ? remainingPath.slice(1) : ""; // Remove leading "."

      lines.push(`${indent}// Computed field '${fieldName}': length_of '${target}' (corresponding<${filterType}>${remainingPath || ""})`);
      // Determine correlation index: same-array (type index) vs cross-array (array index)
      lines.push(`${indent}let ${computedVarName}_corr_idx = {`);
      lines.push(`${indent}    if ${ctxRef}.is_current_array("${arrayPath}") {`);
      lines.push(`${indent}        // Same-array: use type occurrence index (counter incremented before encoding)`);
      lines.push(`${indent}        let ti = ${ctxRef}.get_type_index("${arrayPath}_${filterType}");`);
      lines.push(`${indent}        if ti > 0 { ti - 1 } else { 0 }`);
      lines.push(`${indent}    } else {`);
      lines.push(`${indent}        // Cross-array: use current array index from any containing array`);
      lines.push(`${indent}        ${ctxRef}.get_any_array_iteration().map(|(_, idx)| idx).unwrap_or(0)`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}};`);
      // Find the corresponding item and access its sub-field
      lines.push(`${indent}let ${computedVarName} = match ${ctxRef}.find_parent_field("${arrayPath}") {`);
      lines.push(`${indent}    Some(array_val) => {`);
      lines.push(`${indent}        match array_val.get_nth_item_of_type("${filterType}", ${computedVarName}_corr_idx) {`);
      if (fieldAccess) {
        lines.push(`${indent}            Some(item_fields) => {`);
        lines.push(`${indent}                item_fields.get("${fieldAccess}").map(|v| v.length_of_value()).unwrap_or(0)`);
        lines.push(`${indent}            },`);
      } else {
        lines.push(`${indent}            Some(item_fields) => {`);
        lines.push(`${indent}                item_fields.get("_encoded_size").map(|v| v.length_of_value()).unwrap_or(0)`);
        lines.push(`${indent}            },`);
      }
      lines.push(`${indent}            None => ${correspondingMissingArm(ctxRef, arrayPath, filterType)},`);
      lines.push(`${indent}        }`);
      lines.push(`${indent}    },`);
      lines.push(`${indent}    None => ${correspondingMissingArm(ctxRef, arrayPath, filterType)},`);
      lines.push(`${indent}};`);
      lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
      return lines;
    }

    // Check for simple parent reference (../) — no selectors
    const parentRef = parseParentPath(target);
    if (parentRef) {
      if (!parentCtx) {
        throw new Error(`Computed field '${fieldName}' has parent reference but no context available: ${target}`);
      }

      const { levelsUp, fieldName: targetFieldName } = parentRef;

      lines.push(`${indent}// Computed field '${fieldName}': length_of '${target}' (parent reference)`);
      lines.push(`${indent}let ${computedVarName} = match ${parentCtx}.get_parent_field(${levelsUp}, "${targetFieldName}") {`);
      lines.push(`${indent}    Some(field_value) => field_value.length_of_value(),`);
      lines.push(`${indent}    None => return Err(binschema_runtime::BinSchemaError::InvalidValue(`);
      lines.push(`${indent}        format!("Parent field '${targetFieldName}' not found at level ${levelsUp}")`);
      lines.push(`${indent}    )),`);
      lines.push(`${indent}};`);

      // Apply offset if specified
      if (computed.offset !== undefined && computed.offset !== 0) {
        lines.push(`${indent}let ${computedVarName} = ${computedVarName} + ${computed.offset};`);
      }

      // Write the computed value
      lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
      return lines;
    }

    // Check for other complex expressions
    if (target.includes("[") || target.includes("<")) {
      throw new Error(`Rust generator does not yet support complex computed field targets: ${target}`);
    }

    const targetRust = toRustFieldName(target);
    const targetPath = `self.${targetRust}`;

    // Check if target is a string with encoding (byte length) or array/other (element count)
    const targetField = allFields.find(f => f.name === target);
    const isString = targetField && targetField.type === "string";
    const stringEncoding = isString ? ((targetField as any).encoding || "utf8") : "utf8";

    lines.push(`${indent}// Computed field '${fieldName}': length_of '${target}'`);

    if (targetField && (targetField.type as string) === "discriminated_union") {
      // Discriminated union - encode variant to get byte length
      lines.push(`${indent}let ${computedVarName} = ${targetPath}.encode_measuring()?.len();`);
    } else if (isString && (stringEncoding === "latin1" || stringEncoding === "ascii")) {
      // Latin-1/ASCII: char count equals byte count
      lines.push(`${indent}let ${computedVarName} = ${targetPath}.chars().count();`);
    } else if (targetField && schema && schema.types && schema.types[targetField.type as string]) {
      // Composite type - encode to get byte length
      lines.push(`${indent}let ${computedVarName} = ${targetPath}.encode_measuring()?.len();`);
    } else {
      // UTF-8 strings: .len() gives byte count; arrays: .len() gives element count
      lines.push(`${indent}let ${computedVarName} = ${targetPath}.len();`);
    }

    // Apply offset if specified
    if (computed.offset !== undefined && computed.offset !== 0) {
      lines.push(`${indent}let ${computedVarName} = ${computedVarName} + ${computed.offset};`);
    }

    // Write the computed value
    lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
  } else if (computed.type === "count_of") {
    // Compute count of target array
    const target = computed.target as string;

    // Check for parent reference (../)
    const parentRef = parseParentPath(target);
    if (parentRef) {
      if (!parentCtx) {
        throw new Error(`Computed field '${fieldName}' has parent reference but no context available: ${target}`);
      }

      const { levelsUp, fieldName: targetFieldName } = parentRef;

      lines.push(`${indent}// Computed field '${fieldName}': count_of '${target}' (parent reference)`);
      lines.push(`${indent}let ${computedVarName} = match ${parentCtx}.get_parent_field(${levelsUp}, "${targetFieldName}") {`);
      lines.push(`${indent}    Some(field_value) => field_value.len(),`);
      lines.push(`${indent}    None => return Err(binschema_runtime::BinSchemaError::InvalidValue(`);
      lines.push(`${indent}        format!("Parent field '${targetFieldName}' not found at level ${levelsUp}")`);
      lines.push(`${indent}    )),`);
      lines.push(`${indent}};`);

      // Write the computed value
      lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
      return lines;
    }

    const targetRust = toRustFieldName(target);
    const targetPath = `self.${targetRust}`;

    lines.push(`${indent}// Computed field '${fieldName}': count_of '${target}'`);
    lines.push(`${indent}let ${computedVarName} = ${targetPath}.len();`);

    // Write the computed value
    lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
  } else if (computed.type === "crc32_of") {
    // Compute CRC32 checksum of target field
    const target = computed.target as string;

    // Check for corresponding selector FIRST (before simple parent ref)
    const correspondingInfoCrc = parseCorrespondingTarget(target);
    if (correspondingInfoCrc) {
      const { levelsUp, arrayPath, filterType, remainingPath } = correspondingInfoCrc;
      const ctxRef = ctxVar || "child_ctx";
      const fieldAccess = remainingPath ? remainingPath.slice(1) : ""; // Remove leading "."

      lines.push(`${indent}// Computed field '${fieldName}': crc32_of '${target}' (corresponding<${filterType}>${remainingPath || ""})`);
      // Determine correlation index: same-array vs cross-array
      lines.push(`${indent}let ${computedVarName}_corr_idx = {`);
      lines.push(`${indent}    if ${ctxRef}.is_current_array("${arrayPath}") {`);
      lines.push(`${indent}        let ti = ${ctxRef}.get_type_index("${arrayPath}_${filterType}");`);
      lines.push(`${indent}        if ti > 0 { ti - 1 } else { 0 }`);
      lines.push(`${indent}    } else {`);
      lines.push(`${indent}        ${ctxRef}.get_any_array_iteration().map(|(_, idx)| idx).unwrap_or(0)`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}};`);
      // Find corresponding item and compute CRC32 of its sub-field
      lines.push(`${indent}let ${computedVarName} = match ${ctxRef}.find_parent_field("${arrayPath}") {`);
      lines.push(`${indent}    Some(array_val) => {`);
      lines.push(`${indent}        match array_val.get_nth_item_of_type("${filterType}", ${computedVarName}_corr_idx) {`);
      if (fieldAccess) {
        lines.push(`${indent}            Some(item_fields) => {`);
        lines.push(`${indent}                item_fields.get("${fieldAccess}").map(|v| binschema_runtime::crc32(&v.to_bytes())).unwrap_or(0)`);
        lines.push(`${indent}            },`);
      } else {
        lines.push(`${indent}            Some(item_fields) => {`);
        lines.push(`${indent}                item_fields.get("_encoded_size").map(|v| binschema_runtime::crc32(&v.to_bytes())).unwrap_or(0)`);
        lines.push(`${indent}            },`);
      }
      lines.push(`${indent}            None => ${correspondingMissingArm(ctxRef, arrayPath, filterType)},`);
      lines.push(`${indent}        }`);
      lines.push(`${indent}    },`);
      lines.push(`${indent}    None => ${correspondingMissingArm(ctxRef, arrayPath, filterType)},`);
      lines.push(`${indent}};`);
      lines.push(`${indent}encoder.write_uint32(${computedVarName}, Endianness::${rustEndianness});`);
      return lines;
    }

    // Check for first/last selector in crc32_of target
    const firstLastInfoCrc = parseFirstLastTarget(target);
    if (firstLastInfoCrc) {
      const { arrayPath, filterType, selector } = firstLastInfoCrc;
      const ctxRef = ctxVar || "child_ctx";
      const remainingPath = target.substring(target.indexOf(']') + 1);
      const fieldAccess = remainingPath ? remainingPath.slice(1) : "";
      const accessor = selector === "first" ? "first_item_of_type" : "last_item_of_type";

      lines.push(`${indent}// Computed field '${fieldName}': crc32_of '${target}' (${selector}<${filterType}>${remainingPath || ""})`);
      lines.push(`${indent}let ${computedVarName} = match ${ctxRef}.find_parent_field("${arrayPath}") {`);
      lines.push(`${indent}    Some(array_val) => {`);
      lines.push(`${indent}        match array_val.${accessor}("${filterType}") {`);
      if (fieldAccess) {
        lines.push(`${indent}            Some(item_fields) => item_fields.get("${fieldAccess}").map(|v| binschema_runtime::crc32(&v.to_bytes())).unwrap_or(0),`);
      } else {
        lines.push(`${indent}            Some(item_fields) => item_fields.get("_encoded_size").map(|v| binschema_runtime::crc32(&v.to_bytes())).unwrap_or(0),`);
      }
      lines.push(`${indent}            None => 0,`);
      lines.push(`${indent}        }`);
      lines.push(`${indent}    },`);
      lines.push(`${indent}    None => 0,`);
      lines.push(`${indent}};`);
      lines.push(`${indent}encoder.write_uint32(${computedVarName}, Endianness::${rustEndianness});`);
      return lines;
    }

    // Check for parent reference (../)
    const parentRef = parseParentPath(target);
    if (parentRef) {
      if (!parentCtx) {
        throw new Error(`Computed field '${fieldName}' has parent reference but no context available: ${target}`);
      }

      const { levelsUp, fieldName: targetFieldName } = parentRef;

      lines.push(`${indent}// Computed field '${fieldName}': crc32_of '${target}' (parent reference)`);
      lines.push(`${indent}let ${computedVarName} = match ${parentCtx}.get_parent_field(${levelsUp}, "${targetFieldName}") {`);
      lines.push(`${indent}    Some(field_value) => binschema_runtime::crc32(&field_value.to_bytes()),`);
      lines.push(`${indent}    None => return Err(binschema_runtime::BinSchemaError::InvalidValue(`);
      lines.push(`${indent}        format!("Parent field '${targetFieldName}' not found at level ${levelsUp}")`);
      lines.push(`${indent}    )),`);
      lines.push(`${indent}};`);
      lines.push(`${indent}encoder.write_uint32(${computedVarName}, Endianness::${rustEndianness});`);
      return lines;
    }

    // Check for other selector expressions
    if (target.includes("[") || target.includes("<")) {
      throw new Error(`Rust generator does not yet support crc32_of with selector: ${target}`);
    }

    const targetRust = toRustFieldName(target);
    const targetPath = `self.${targetRust}`;
    const crcInputVar = toRustFieldName(fieldName) + "_crc_input";

    lines.push(`${indent}// Computed field '${fieldName}': crc32_of '${target}'`);
    // First, we need to encode the target field to bytes, then compute CRC32
    // For arrays of u8, we can use the slice directly
    lines.push(`${indent}let ${crcInputVar}: Vec<u8> = ${targetPath}.iter().cloned().collect();`);
    lines.push(`${indent}let ${computedVarName} = binschema_runtime::crc32(&${crcInputVar});`);
    lines.push(`${indent}encoder.write_uint32(${computedVarName}, Endianness::${rustEndianness});`);
  } else if (computed.type === "position_of") {
    // Compute position/offset of target field
    const target = computed.target as string;

    // Check for first/last selector
    const firstLastInfo = parseFirstLastTarget(target);
    if (firstLastInfo) {
      const { arrayPath, filterType, selector } = firstLastInfo;
      const positionKey = `${arrayPath}_${filterType}`;

      lines.push(`${indent}// Computed field '${fieldName}': position_of '${target}' (${selector}<${filterType}> selector)`);

      // Use sentinel value (0xFFFFFFFF) when position not found
      const ctxRef = ctxVar || "child_ctx";
      if (selector === "first") {
        lines.push(`${indent}let ${computedVarName} = ${ctxRef}.get_first_position("${positionKey}").unwrap_or(0xFFFFFFFF);`);
      } else {
        lines.push(`${indent}let ${computedVarName} = ${ctxRef}.get_last_position("${positionKey}").unwrap_or(0xFFFFFFFF);`);
      }

      lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
      return lines;
    }

    // Check for corresponding selector
    const correspondingInfo = parseCorrespondingTarget(target);
    if (correspondingInfo) {
      const { arrayPath, filterType } = correspondingInfo;
      const positionKey = `${arrayPath}_${filterType}`;

      lines.push(`${indent}// Computed field '${fieldName}': position_of '${target}' (corresponding<${filterType}> selector)`);
      const ctxRef = ctxVar || "child_ctx";

      // Get type occurrence index for correlation
      // The counter was incremented before encoding, so subtract 1
      lines.push(`${indent}let ${computedVarName}_type_idx = ${ctxRef}.get_type_index("${arrayPath}_${field.name}");`);
      lines.push(`${indent}let ${computedVarName}_corr_idx = if ${computedVarName}_type_idx > 0 { ${computedVarName}_type_idx - 1 } else { 0 };`);
      lines.push(`${indent}let ${computedVarName} = ${ctxRef}.corresponding_position("${positionKey}", ${computedVarName}_corr_idx)?;`);

      lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
      return lines;
    }

    // Check for parent reference (../)
    const parentRef = parseParentPath(target);
    if (parentRef) {
      if (!parentCtx) {
        throw new Error(`Computed field '${fieldName}' has parent reference but no context available: ${target}`);
      }

      const { levelsUp, fieldName: targetFieldName } = parentRef;

      lines.push(`${indent}// Computed field '${fieldName}': position_of '${target}' (parent reference)`);
      const fieldSize = getFieldSize(field);
      lines.push(`${indent}let ${computedVarName} = encoder.byte_offset() + ${fieldSize};`);
      lines.push(`${indent}let _ = ${parentCtx}.get_parent_field(${levelsUp}, "${targetFieldName}"); // Validate parent exists`);

      lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
      return lines;
    }

    // Check for complex expressions not handled above
    if (target.includes("[") || target.includes("<")) {
      throw new Error(`Rust generator does not yet support complex computed field targets: ${target}`);
    }

    lines.push(`${indent}// Computed field '${fieldName}': position_of '${target}'`);
    lines.push(`${indent}let ${computedVarName} = encoder.byte_offset();`);

    const fieldSize = getFieldSize(field);
    if (fieldSize > 0) {
      lines.push(`${indent}let ${computedVarName} = ${computedVarName} + ${fieldSize};`);
    }

    lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
  } else if (computed.type === "sum_of_type_sizes") {
    // Sum encoded sizes of array elements matching a specific type
    const target = computed.target as string;
    const elementType = computed.element_type || "";

    if (!target) {
      throw new Error(`Computed field '${fieldName}' (sum_of_type_sizes) has no target specified`);
    }

    // Must be a parent reference
    const parentRef = parseParentPath(target);
    if (!parentRef) {
      throw new Error(`sum_of_type_sizes target '${target}' must be a parent reference (../)`);
    }

    if (!parentCtx) {
      throw new Error(`Computed field '${fieldName}' (sum_of_type_sizes) has parent reference but no context available`);
    }

    const { levelsUp, fieldName: targetFieldName } = parentRef;

    lines.push(`${indent}// Computed field '${fieldName}': sum_of_type_sizes for '${elementType}' in '${target}'`);
    lines.push(`${indent}let ${computedVarName} = match ${parentCtx}.get_parent_field(${levelsUp}, "${targetFieldName}") {`);
    lines.push(`${indent}    Some(field_value) => field_value.sum_type_sizes("${elementType}"),`);
    lines.push(`${indent}    None => return Err(binschema_runtime::BinSchemaError::InvalidValue(`);
    lines.push(`${indent}        format!("Parent field '${targetFieldName}' not found at level ${levelsUp}")`);
    lines.push(`${indent}    )),`);
    lines.push(`${indent}};`);

    // Write the computed value
    lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
  } else if (computed.type === "sum_of_sizes") {
    // Sum encoded sizes of multiple specific fields
    const targets: string[] = computed.targets || [];

    if (!targets.length) {
      throw new Error(`Computed field '${fieldName}' (sum_of_sizes) has no targets specified`);
    }

    lines.push(`${indent}// Computed field '${fieldName}': sum_of_sizes for ${targets.length} target(s)`);
    lines.push(`${indent}let mut ${computedVarName}: usize = 0;`);

    for (const target of targets) {
      const parentRef = parseParentPath(target);
      if (!parentRef) {
        throw new Error(`sum_of_sizes target '${target}' must be a parent reference (../)`);
      }

      if (!parentCtx) {
        throw new Error(`Computed field '${fieldName}' (sum_of_sizes) has parent reference but no context available`);
      }

      const { levelsUp, fieldName: targetFieldName } = parentRef;

      lines.push(`${indent}${computedVarName} += match ${parentCtx}.get_parent_field(${levelsUp}, "${targetFieldName}") {`);
      lines.push(`${indent}    Some(field_value) => field_value.length_of_value(),`);
      lines.push(`${indent}    None => return Err(binschema_runtime::BinSchemaError::InvalidValue(`);
      lines.push(`${indent}        format!("Parent field '${targetFieldName}' not found at level ${levelsUp}")`);
      lines.push(`${indent}    )),`);
      lines.push(`${indent}};`);
    }

    // Write the computed value
    lines.push(...generateComputedFieldWrite(field, computedVarName, rustEndianness, indent));
  } else {
    throw new Error(`Rust generator does not yet support computed type '${computed.type}' (field: ${fieldName})`);
  }

  return lines;
}

/**
 * Generates code to write a computed field value to the encoder
 */
function generateComputedFieldWrite(field: Field, varName: string, rustEndianness: string, indent: string): string[] {
  const lines: string[] = [];

  switch (field.type) {
    case "uint8":
      lines.push(`${indent}encoder.write_uint8(${varName} as u8);`);
      break;
    case "uint16":
      lines.push(`${indent}encoder.write_uint16(${varName} as u16, Endianness::${rustEndianness});`);
      break;
    case "uint32":
      lines.push(`${indent}encoder.write_uint32(${varName} as u32, Endianness::${rustEndianness});`);
      break;
    case "uint64":
      lines.push(`${indent}encoder.write_uint64(${varName} as u64, Endianness::${rustEndianness});`);
      break;
    case "varlength": {
      const encoding = (field as any).encoding || "der";
      lines.push(`${indent}encoder.write_varlength(${varName} as u64, "${encoding}")?;`);
      break;
    }
    default:
      throw new Error(`Unsupported computed field type: ${field.type}`);
  }

  return lines;
}

/**
 * Get the byte size of a field type
 */
function getFieldSize(field: Field): number {
  switch (field.type) {
    case "uint8":
    case "int8":
      return 1;
    case "uint16":
    case "int16":
      return 2;
    case "uint32":
    case "int32":
    case "float32":
      return 4;
    case "uint64":
    case "int64":
    case "float64":
      return 8;
    default:
      return 0;
  }
}

/**
 * Generates encoding code for a field using a specific value variable
 * (used for conditional fields where the value is unwrapped from Option)
 */
function generateEncodeFieldWithValue(field: Field, valueVar: string, defaultEndianness: string, indent: string, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const endianness = (field as any).endianness || defaultEndianness;
  const rustEndianness = mapEndianness(endianness);
  const aligned = byteAligned === true;

  // User-defined type references resolve here so the switch stays exhaustive
  // over the built-in keywords (see schema/field-types.ts). Previously a
  // keyword with no case was assumed to be a nested struct and got
  // `.encode_into(encoder)?` — valid TypeScript producing Rust that does not
  // compile, with nothing pointing at the missing case.
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    // Type reference - nested struct, encode directly into encoder
    lines.push(`${indent}${valueVar}.encode_into(encoder)?;`);
    return lines;
  }

  switch (fieldType) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "float32":
    case "float64":
      lines.push(`${indent}${emitEncoderWrite(field.type, `*${valueVar}`, rustEndianness, aligned)}`);
      break;
    case "string":
      // For strings, call the encoding function
      // Note: value is already a reference from if-let binding
      lines.push(...generateEncodeStringWithRef(field as any, valueVar, endianness, indent));
      break;
    case "array":
      // For arrays, iterate and encode each item
      // Note: value is already a reference from if-let binding, use iter() to avoid double reference
      lines.push(...generateEncodeArrayWithRef(field as any, valueVar, endianness, rustEndianness, indent));
      break;
    case "bit":
    case "int": {
      // Bit-width integers, mirroring the unconditional encoder.
      const bitSize = (field as any).size || 1;
      lines.push(`${indent}encoder.write_bits(*${valueVar} as u64, ${bitSize});`);
      break;
    }
    case "bool":
      lines.push(`${indent}${aligned ? "encoder.write_byte" : "encoder.write_uint8"}(if *${valueVar} { 1 } else { 0 });`);
      break;
    case "varlength": {
      const encoding = (field as any).encoding || "vlq";
      lines.push(emitRustVarlengthWrite(indent, `*${valueVar}`, encoding));
      break;
    }

    case "bytes":
    case "optional":
    case "bitfield":
    case "discriminated_union":
    case "back_reference":
    case "choice":
    case "padding":
    case "compressed":
      // This helper encodes the *unwrapped* value of an optional or
      // conditional field and has no schema to resolve nested shapes with, so
      // these cannot be emitted here. Before, they fell into the type-reference
      // default and got `.encode_into(encoder)?` — Rust that does not compile,
      // with nothing pointing at the real cause.
      throw new Error(
        `generateEncodeFieldWithValue: unsupported field type '${fieldType}' (expected an unwrapped optional/conditional value)`,
      );

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Rust encoding of an unwrapped field value");
  }

  return lines;
}

/**
 * Generates encoding code for a const field (writes a fixed value)
 */
function generateEncodeConstField(field: Field, constValue: any, defaultEndianness: string, indent: string, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const endianness = (field as any).endianness || defaultEndianness;
  const rustEndianness = mapEndianness(endianness);
  const aligned = byteAligned === true;

  // Handle null/undefined const values - use 0 as default
  const value = constValue === null || constValue === undefined ? 0 : constValue;

  switch (field.type) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
      lines.push(`${indent}${emitEncoderWrite(field.type, `${value}`, rustEndianness, aligned)}`);
      break;
    case "string": {
      // String const - write the const string value as fixed-length bytes
      const fieldAny = field as any;
      const kind = fieldAny.kind || "fixed";
      const encoding = fieldAny.encoding || "utf8";
      const constStr = JSON.stringify(value); // Rust string literal

      if (kind === "fixed") {
        const length = fieldAny.length || 0;
        if (encoding === "latin1" || encoding === "ascii") {
          lines.push(`${indent}let const_str_bytes: Vec<u8> = ${constStr}.chars().map(|c| c as u8).collect();`);
        } else {
          lines.push(`${indent}let const_str_bytes: &[u8] = ${constStr}.as_bytes();`);
        }
        const writeByteCall = aligned ? "encoder.write_byte" : "encoder.write_uint8";
        lines.push(`${indent}for i in 0..${length} {`);
        lines.push(`${indent}    if i < const_str_bytes.len() {`);
        lines.push(`${indent}        ${writeByteCall}(const_str_bytes[i]);`);
        lines.push(`${indent}    } else {`);
        lines.push(`${indent}        ${writeByteCall}(0);`);
        lines.push(`${indent}    }`);
        lines.push(`${indent}}`);
      } else {
        throw new Error(`Unsupported string const kind: ${kind} (field: ${field.name})`);
      }
      break;
    }
    case "array": {
      if (!Array.isArray(value)) {
        throw new Error(`Const array field '${field.name}' must have an array value`);
      }
      const fieldAny = field as any;
      const itemType = fieldAny.items?.type;
      const itemEndian = mapEndianness(fieldAny.items?.endianness || defaultEndianness);
      const rustTypes: Record<string, string> = {
        uint8: "u8", int8: "i8", uint16: "u16", int16: "i16",
        uint32: "u32", int32: "i32", uint64: "u64", int64: "i64",
      };
      const rType = rustTypes[itemType];
      if (!rType) {
        throw new Error(`Unsupported const array item type '${itemType}' (field: ${field.name})`);
      }
      const literals = value.map((v: number) => `${v}${rType}`).join(", ");
      lines.push(`${indent}for &v in &[${literals}] {`);
      lines.push(`${indent}    ${emitEncoderWrite(itemType, "v", itemEndian, aligned)}`);
      lines.push(`${indent}}`);
      break;
    }
    default:
      throw new Error(`Unsupported const field type: ${field.type} (field: ${field.name})`);
  }

  return lines;
}

/**
 * Generates the decode methods
 * If the type needs decode context (has field_referenced arrays with external fields),
 * generates decode_with_decoder_and_context that accepts a HashMap<std::string::String, u64> context.
 */
function generateDecodeMethod(name: string, fields: Field[], defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema, instances?: any[], schemaTypeName?: string): string[] {
  const lines: string[] = [];
  const bitOrder = mapBitOrder(defaultBitOrder);
  const needsContext = typeNeedsDecodeContext(name, schema);
  const hasInstances = instances && instances.length > 0;

  // Public decode function
  lines.push(`    pub fn decode(bytes: &[u8]) -> Result<Self> {`);
  lines.push(`        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::${bitOrder});`);
  if (needsContext) {
    lines.push(`        Self::decode_with_decoder_and_context(&mut decoder, None)`);
  } else {
    lines.push(`        Self::decode_with_decoder(&mut decoder)`);
  }
  lines.push(`    }`);
  lines.push(``);

  // Helper function that accepts an existing decoder (for nested structs)
  lines.push(`    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
  if (needsContext) {
    lines.push(`        Self::decode_with_decoder_and_context(decoder, None)`);
    lines.push(`    }`);
    lines.push(``);

    // Context-aware version
    lines.push(`    pub fn decode_with_decoder_and_context(decoder: &mut BitStreamDecoder, ctx: Option<&HashMap<std::string::String, u64>>) -> Result<Self> {`);
  }

  // Compute per-field byte-alignment for optimized decode calls
  const fieldAlignments = computeFieldAlignments(fields);

  // Stateful accumulator for field_id_delta computed fields (mirrors encode).
  if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
    lines.push(`        let mut __field_id_acc: i64 = 0;`);
    lines.push(`        let _ = &mut __field_id_acc;`);
  }

  // Generate decoding logic for each field
  // Note: We decode ALL fields (including unnamed) because they may be referenced
  // by other fields (e.g., as length_field for arrays)
  for (let fieldIdx = 0; fieldIdx < fields.length; fieldIdx++) {
    const field = fields[fieldIdx];
    lines.push(...generateDecodeField(field, defaultEndianness, "        ", name, schema, fields, needsContext, fieldAlignments[fieldIdx]));
  }

  // Generate instance field decoding (position-based)
  if (hasInstances) {
    lines.push(...generateInstanceFieldDecoding(instances!, name, fields, schema, defaultEndianness, "        "));
  }

  // Construct the result - only include named, non-padding fields in the struct
  lines.push(`        Ok(Self {`);
  for (const field of fields) {
    // Skip fields without names or without types
    // Skip padding fields
    if (!field.name || !field.type || field.type === "padding") {
      continue;
    }
    const fieldName = toRustFieldName(field.name);
    // Box-wrap recursive fields so the struct has a fixed size (E0072).
    if (fieldIsRecursive(schemaTypeName, field, schema)) {
      lines.push(`            ${fieldName}: Box::new(${fieldName}),`);
    } else {
      lines.push(`            ${fieldName},`);
    }
  }
  // Include instance fields in the struct
  if (hasInstances) {
    for (const instance of instances!) {
      const fieldName = toRustFieldName(instance.name);
      lines.push(`            ${fieldName},`);
    }
  }
  lines.push(`        })`);
  lines.push(`    }`);

  return lines;
}

/**
 * Generates code to resolve a position expression for instance fields.
 * Position can be a number (absolute), negative number (from EOF), or string (field reference).
 */
function generatePositionResolution(position: number | string, indent: string): string[] {
  const lines: string[] = [];

  if (typeof position === "number") {
    if (position < 0) {
      // Negative position - from EOF
      lines.push(`${indent}let position = decoder.bytes_len() as i64 + (${position}i64);`);
      lines.push(`${indent}let position = position as usize;`);
    } else {
      // Positive position - absolute
      lines.push(`${indent}let position = ${position}usize;`);
    }
  } else {
    // Field reference - resolve from already-decoded fields
    const parts = position.split(".");
    if (parts.length === 1) {
      // Simple field reference like "data_offset"
      const fieldName = toRustFieldName(parts[0]);
      lines.push(`${indent}let position = ${fieldName} as usize;`);
    } else {
      // Nested path like "end_record.dir_offset" or "index.data_offset"
      // Build access path from decoded locals
      let accessPath = toRustFieldName(parts[0]);
      for (let i = 1; i < parts.length; i++) {
        accessPath += `.${toRustFieldName(parts[i])}`;
      }
      lines.push(`${indent}let position = ${accessPath} as usize;`);
    }
  }

  return lines;
}

/**
 * Generates code to decode instance fields by seeking to their positions.
 * Instance fields are decoded after all sequence fields.
 * Follows the same pattern as the Go generator.
 */
function generateInstanceFieldDecoding(
  instances: any[],
  containingTypeName: string,
  sequenceFields: Field[],
  schema: BinarySchema,
  defaultEndianness: string,
  indent: string
): string[] {
  const lines: string[] = [];

  if (!instances || instances.length === 0) {
    return lines;
  }

  lines.push(``);
  lines.push(`${indent}// Decode instance fields (position-based)`);
  lines.push(`${indent}let saved_position = decoder.position();`);
  lines.push(``);

  // Composite instances decoded so far, in order: a later instance may reference
  // their scalar fields as `<instance>.<field>` (e.g. `end_of_central_dir.total_entries`).
  const decodedInstances: { name: string; rustName: string; type: string }[] = [];

  for (const instance of instances) {
    const instanceType = instance.type;
    const fieldName = toRustFieldName(instance.name);

    lines.push(`${indent}// Instance field: ${instance.name}`);

    // Resolve position
    lines.push(...generatePositionResolution(instance.position, indent));

    // Validate alignment if specified
    if (instance.alignment && instance.alignment > 1) {
      const alignment = instance.alignment;
      lines.push(`${indent}if position % ${alignment} != 0 {`);
      lines.push(`${indent}    return Err(binschema_runtime::BinSchemaError::InvalidValue(format!("Position {} is not aligned to ${alignment} bytes", position)));`);
      lines.push(`${indent}}`);
    }

    // Seek to position
    lines.push(`${indent}decoder.seek(position)?;`);

    if (typeof instanceType === "object") {
      // Inline discriminated union: the variant is picked by the discriminator, as for an
      // inline union field, decoded from the position just sought to
      const unionField = {
        name: instance.name,
        type: "discriminated_union",
        discriminator: instanceType.discriminator,
        variants: instanceType.variants,
      } as Field;
      lines.push(...generateDecodeField(unionField, defaultEndianness, indent, containingTypeName, schema, sequenceFields));
      lines.push(``);
      continue;
    }

    // Decode the type at that position
    const rustTypeName = toRustTypeName(instanceType);
    const typeDef = schema.types[instanceType];

    if (typeDef && "sequence" in typeDef) {
      // Composite type - use appropriate decode_with_decoder (Output if split, plain if unified)
      const instNeedsSplit = typeNeedsInputOutputSplit(instanceType, schema);
      const instDecodeType = instNeedsSplit ? `${rustTypeName}Output` : rustTypeName;
      const instNeedsCtx = typeNeedsDecodeContext(instanceType, schema);
      if (instNeedsCtx) {
        // Build a context HashMap of the parent's already-decoded scalar
        // fields so the instance type can resolve `_root.X` references.
        lines.push(`${indent}let mut __instance_ctx: HashMap<std::string::String, u64> = HashMap::new();`);
        for (const sf of sequenceFields) {
          if (!sf.name) continue;
          const sfRust = toRustFieldName(sf.name);
          const sfType = sf.type as string;
          if (["uint8", "uint16", "uint32", "uint64"].includes(sfType)) {
            lines.push(`${indent}__instance_ctx.insert("${sf.name}".to_string(), ${sfRust} as u64);`);
          } else if (["int8", "int16", "int32", "int64"].includes(sfType)) {
            lines.push(`${indent}__instance_ctx.insert("${sf.name}".to_string(), ${sfRust} as u64);`);
          }
        }
        for (const prev of decodedInstances) {
          const prevSequence = schema.types[prev.type] && "sequence" in schema.types[prev.type]
            ? (schema.types[prev.type] as any).sequence as Field[]
            : [];
          for (const sub of prevSequence) {
            if (!sub.name) continue;
            const subType = sub.type as string;
            if (!["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64"].includes(subType)) continue;
            lines.push(`${indent}__instance_ctx.insert("${prev.name}.${sub.name}".to_string(), ${prev.rustName}.${toRustFieldName(sub.name)} as u64);`);
          }
        }
        lines.push(`${indent}let ${fieldName} = ${instDecodeType}::decode_with_decoder_and_context(decoder, Some(&__instance_ctx))?;`);
      } else {
        lines.push(`${indent}let ${fieldName} = ${instDecodeType}::decode_with_decoder(decoder)?;`);
      }
      decodedInstances.push({ name: instance.name, rustName: fieldName, type: instanceType });
    } else if (typeDef && "variants" in typeDef) {
      // Discriminated union
      lines.push(`${indent}let ${fieldName} = ${rustTypeName}::decode_with_decoder(decoder)?;`);
    } else {
      // Type alias or other
      lines.push(`${indent}let ${fieldName} = ${rustTypeName}::decode_with_decoder(decoder)?;`);
    }

    lines.push(``);
  }

  // Restore position
  lines.push(`${indent}decoder.seek(saved_position)?;`);

  return lines;
}

/**
 * Generates encoding code for a single field
 */
function generateEncodeField(field: Field, defaultEndianness: string, indent: string, schema?: BinarySchema, hasContext?: boolean, choiceEncodeCtxVar?: string, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const fieldName = `self.${toRustFieldName(field.name)}`;
  const endianness = (field as any).endianness || defaultEndianness;
  const rustEndianness = mapEndianness(endianness);
  const aligned = byteAligned === true;

  // Skip fields without a type (e.g., conditional markers)
  if (!field.type) {
    return lines;
  }

  switch (field.type) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "float32":
    case "float64":
      lines.push(`${indent}${emitEncoderWrite(field.type, fieldName, rustEndianness, aligned)}`);
      break;

    case "bit":
    case "int": {
      // Bitfield - write individual bits
      const bitSize = (field as any).size || 1;
      lines.push(`${indent}encoder.write_bits(${fieldName} as u64, ${bitSize});`);
      break;
    }

    case "varlength": {
      // Variable-length integer encoding (VLQ, LEB128, DER, zigzag, leb128_signed)
      const encoding = (field as any).encoding || "vlq";
      lines.push(emitRustVarlengthWrite(indent, fieldName, encoding));
      break;
    }

    case "bitfield": {
      // Check if this bitfield has sub-fields
      const subFields = (field as any).fields;
      if (subFields && Array.isArray(subFields) && subFields.length > 0) {
        // Bitfield with sub-fields - use the struct's encode method
        lines.push(`${indent}${fieldName}.encode(encoder);`);
      } else {
        // Bitfield without sub-fields - write as packed integer
        const bitSize = (field as any).size || 8;
        lines.push(`${indent}encoder.write_bits(${fieldName} as u64, ${bitSize});`);
      }
      break;
    }

    case "bool":
      lines.push(`${indent}${aligned ? "encoder.write_byte" : "encoder.write_uint8"}(if ${fieldName} { 1 } else { 0 });`);
      break;

    case "bytes":
      // Delegate to array encoding with synthetic array<uint8> field
      lines.push(...generateEncodeArray({ ...field, type: "array", items: { type: "uint8" } } as any, fieldName, endianness, rustEndianness, indent, schema, choiceEncodeCtxVar, aligned));
      break;

    case "string":
      lines.push(...generateEncodeString(field as any, fieldName, endianness, indent, aligned));
      break;

    case "array":
      lines.push(...generateEncodeArray(field as any, fieldName, endianness, rustEndianness, indent, schema, choiceEncodeCtxVar, aligned));
      break;

    case "optional":
      lines.push(...generateEncodeOptional(field as any, fieldName, endianness, indent));
      break;

    case "padding": {
      // Alignment padding: write zero bytes to align to the specified boundary
      const alignTo = (field as any).align_to || 4;
      lines.push(`${indent}// Alignment padding to ${alignTo}-byte boundary`);
      lines.push(`${indent}{`);
      lines.push(`${indent}    let current_pos = encoder.byte_offset();`);
      lines.push(`${indent}    let padding_bytes = (${alignTo} - (current_pos % ${alignTo})) % ${alignTo};`);
      lines.push(`${indent}    for _ in 0..padding_bytes {`);
      lines.push(`${indent}        encoder.write_byte(0);`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}}`);
      break;
    }

    case "back_reference":
      // Back reference - encode the target value directly
      lines.push(...generateEncodeBackReference(field as any, fieldName, indent));
      break;

    case "compressed":
      lines.push(...generateEncodeCompressed(field, fieldName, defaultEndianness, indent));
      break;

    case "choice":
    case "discriminated_union": {
      // Inline choice/discriminated_union — check if any variant transitively contains back_references
      const fieldAnyForChoice = field as any;
      const variantTypesForChoice: string[] = (fieldAnyForChoice.choices || fieldAnyForChoice.variants || []).map((c: any) => c.type);
      const anyVariantHasBackRef = schema ? variantTypesForChoice.some(t => typeTransitivelyContainsBackReference(t, schema)) : false;
      if (anyVariantHasBackRef) {
        lines.push(`${indent}${fieldName}.encode_into_with_context(encoder, ctx)?;`);
      } else {
        lines.push(`${indent}${fieldName}.encode_into(encoder)?;`);
      }
      break;
    }

    default: {
      // Type reference - nested struct or type alias
      // Check if type transitively contains back_references — if so, use encode_into_with_context
      const fieldTypeName = field.type as string;
      if (schema && typeTransitivelyContainsBackReference(fieldTypeName, schema)) {
        lines.push(`${indent}{`);
        lines.push(`${indent}    let field_ctx = ctx.with_base_offset(encoder.byte_offset());`);
        lines.push(`${indent}    ${fieldName}.encode_into_with_context(encoder, &field_ctx)?;`);
        lines.push(`${indent}}`);
      } else {
        lines.push(...generateEncodeNestedStruct(field, fieldName, indent));
      }
      break;
    }
  }

  return lines;
}

/**
 * Generates the Rust expression to convert a string to bytes based on encoding.
 * UTF-8: .as_bytes() gives the raw bytes directly
 * Latin-1/ASCII: iterate chars, each char's code point maps directly to a byte value
 */
function generateStringToBytes(fieldName: string, encoding: string, indent: string): string[] {
  const lines: string[] = [];
  if (encoding === "utf16") {
    // UTF-16: encode to u16 code units
    lines.push(`${indent}let code_units: Vec<u16> = ${fieldName}.encode_utf16().collect();`);
  } else if (encoding === "latin1" || encoding === "ascii") {
    // Latin-1/ASCII: each char maps directly to a byte value (charCode == byte value for 0-255)
    lines.push(`${indent}let string_bytes: Vec<u8> = ${fieldName}.chars().map(|c| c as u8).collect();`);
  } else {
    // UTF-8: use as_bytes() directly
    lines.push(`${indent}let string_bytes: &[u8] = ${fieldName}.as_bytes();`);
  }
  return lines;
}

/**
 * Generates the Rust expression to get string length (in encoded bytes) based on encoding.
 * UTF-8: .len() gives byte count (since Rust strings are UTF-8)
 * Latin-1/ASCII: .chars().count() gives char count, which equals byte count for Latin-1
 */
function generateStringLen(fieldName: string, encoding: string): string {
  if (encoding === "utf16") {
    // UTF-16 length in bytes = code_units * 2
    return `(${fieldName}.encode_utf16().count() * 2)`;
  }
  if (encoding === "latin1" || encoding === "ascii") {
    return `${fieldName}.chars().count()`;
  }
  return `${fieldName}.len()`;
}

/**
 * Generates encoding code for string field
 */
function generateEncodeString(field: any, fieldName: string, endianness: string, indent: string, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const rustEndianness = mapEndianness(endianness);
  const encoding = field.encoding || "utf8";
  const aligned = byteAligned === true;
  const writeByteCall = aligned ? "encoder.write_byte" : "encoder.write_uint8";

  // UTF-16: write code units as u16 values
  if (encoding === "utf16") {
    const stringEndianness = field.endianness || endianness;
    const stringRustEndianness = mapEndianness(stringEndianness);
    lines.push(...generateStringToBytes(fieldName, encoding, indent));

    switch (kind) {
      case "length_prefixed": {
        // Length is in bytes (code_units * 2)
        lines.push(`${indent}${emitLengthPrefixWrite(field, `code_units.len() * 2`, rustEndianness, aligned)}`);
        lines.push(`${indent}for &cu in code_units.iter() {`);
        lines.push(`${indent}    ${emitEncoderWrite("uint16", "cu", stringRustEndianness, aligned)}`);
        lines.push(`${indent}}`);
        break;
      }
      case "null_terminated":
        lines.push(`${indent}for &cu in code_units.iter() {`);
        lines.push(`${indent}    ${emitEncoderWrite("uint16", "cu", stringRustEndianness, aligned)}`);
        lines.push(`${indent}}`);
        lines.push(`${indent}${emitEncoderWrite("uint16", "0u16", stringRustEndianness, aligned)}`);
        break;
      case "fixed": {
        const length = field.length || 0;
        const numUnits = Math.floor(length / 2);
        lines.push(`${indent}for i in 0..${numUnits}usize {`);
        lines.push(`${indent}    if i < code_units.len() {`);
        lines.push(`${indent}        ${emitEncoderWrite("uint16", "code_units[i]", stringRustEndianness, aligned)}`);
        lines.push(`${indent}    } else {`);
        lines.push(`${indent}        ${emitEncoderWrite("uint16", "0u16", stringRustEndianness, aligned)}`);
        lines.push(`${indent}    }`);
        lines.push(`${indent}}`);
        break;
      }
      case "field_referenced":
        lines.push(`${indent}for &cu in code_units.iter() {`);
        lines.push(`${indent}    ${emitEncoderWrite("uint16", "cu", stringRustEndianness, aligned)}`);
        lines.push(`${indent}}`);
        break;
      default:
        throw new Error(`Unknown string kind: ${kind}`);
    }
    return lines;
  }

  switch (kind) {
    case "length_prefixed": {
      const lenExpr = generateStringLen(fieldName, encoding);
      // Write length prefix
      lines.push(`${indent}${emitLengthPrefixWrite(field, lenExpr, rustEndianness, aligned)}`);
      // Write bytes
      lines.push(...generateStringToBytes(fieldName, encoding, indent));
      lines.push(`${indent}for &b in string_bytes.iter() {`);
      lines.push(`${indent}    ${writeByteCall}(b);`);
      lines.push(`${indent}}`);
      break;
    }

    case "null_terminated":
      lines.push(...generateStringToBytes(fieldName, encoding, indent));
      lines.push(`${indent}for &b in string_bytes.iter() {`);
      lines.push(`${indent}    ${writeByteCall}(b);`);
      lines.push(`${indent}}`);
      lines.push(`${indent}${writeByteCall}(0);`);
      break;

    case "fixed": {
      const length = field.length || 0;
      lines.push(...generateStringToBytes(fieldName, encoding, indent));
      lines.push(`${indent}for i in 0..${length} {`);
      lines.push(`${indent}    if i < string_bytes.len() {`);
      lines.push(`${indent}        ${writeByteCall}(string_bytes[i]);`);
      lines.push(`${indent}    } else {`);
      lines.push(`${indent}        ${writeByteCall}(0);`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}}`);
      break;
    }

    case "field_referenced":
      // Length is determined by another field, just write the bytes
      lines.push(...generateStringToBytes(fieldName, encoding, indent));
      lines.push(`${indent}for &b in string_bytes.iter() {`);
      lines.push(`${indent}    ${writeByteCall}(b);`);
      lines.push(`${indent}}`);
      break;

    default:
      throw new Error(`Unknown string kind: ${kind}`);
  }

  return lines;
}

/**
 * Generates encoding code for string field when the value is already a reference
 * Used for conditional fields where if-let binds as ref
 */
function generateEncodeStringWithRef(field: any, valueVar: string, endianness: string, indent: string): string[] {
  // Delegate to the main generateEncodeString - both handle encoding-aware byte conversion
  return generateEncodeString(field, valueVar, endianness, indent);
}

/**
 * Generates encoding code for array field when the value is already a reference
 * Uses .iter() instead of & to avoid double reference
 */
function generateEncodeArrayWithRef(field: any, valueVar: string, endianness: string, rustEndianness: string, indent: string): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const items = field.items;

  // Write length prefix for length_prefixed and length_prefixed_items arrays
  if (kind === "length_prefixed" || kind === "length_prefixed_items") {
    lines.push(`${indent}${emitLengthPrefixWrite(field, `${valueVar}.len()`, rustEndianness, false)}`);
  }

  // Handle byte_length_prefixed arrays - need to write total byte length, not item count
  if (kind === "byte_length_prefixed") {
    const lengthType = field.length_type || "uint8";
    const itemType = items?.type;

    const lengthEncoding = field.length_encoding || "der";

    // For uint8 items, byte length = item count (optimization)
    if (itemType === "uint8") {
      switch (lengthType) {
        case "uint8":
          lines.push(`${indent}encoder.write_uint8(${valueVar}.len() as u8);`);
          break;
        case "uint16":
          lines.push(`${indent}encoder.write_uint16(${valueVar}.len() as u16, Endianness::${rustEndianness});`);
          break;
        case "uint32":
          lines.push(`${indent}encoder.write_uint32(${valueVar}.len() as u32, Endianness::${rustEndianness});`);
          break;
        case "uint64":
          lines.push(`${indent}encoder.write_uint64(${valueVar}.len() as u64, Endianness::${rustEndianness});`);
          break;
        case "varlength":
          lines.push(`${indent}encoder.write_varlength(${valueVar}.len() as u64, "${lengthEncoding}")?;`);
          break;
      }
    } else {
      // For other types, need to compute byte size
      // Get the fixed item size if possible
      const itemSize = getItemSizeForRust(items);
      if (itemSize !== null) {
        // Fixed-size items: byte_length = item_count * item_size
        switch (lengthType) {
          case "uint8":
            lines.push(`${indent}encoder.write_uint8((${valueVar}.len() * ${itemSize}) as u8);`);
            break;
          case "uint16":
            lines.push(`${indent}encoder.write_uint16((${valueVar}.len() * ${itemSize}) as u16, Endianness::${rustEndianness});`);
            break;
          case "uint32":
            lines.push(`${indent}encoder.write_uint32((${valueVar}.len() * ${itemSize}) as u32, Endianness::${rustEndianness});`);
            break;
          case "uint64":
            lines.push(`${indent}encoder.write_uint64((${valueVar}.len() * ${itemSize}) as u64, Endianness::${rustEndianness});`);
            break;
          case "varlength":
            lines.push(`${indent}encoder.write_varlength((${valueVar}.len() * ${itemSize}) as u64, "${lengthEncoding}")?;`);
            break;
        }
      } else {
        // Variable-size items: encode to temp buffer first to measure
        lines.push(`${indent}// Encode items to temp encoder to measure byte length`);
        lines.push(`${indent}let mut temp_encoder = BitStreamEncoder::new(BitOrder::MsbFirst);`);
        lines.push(`${indent}for item in ${valueVar}.iter() {`);
        lines.push(`${indent}    item.encode_into(&mut temp_encoder)?;`);
        lines.push(`${indent}}`);
        lines.push(`${indent}let byte_length = temp_encoder.finish().len();`);
        switch (lengthType) {
          case "uint8":
            lines.push(`${indent}encoder.write_uint8(byte_length as u8);`);
            break;
          case "uint16":
            lines.push(`${indent}encoder.write_uint16(byte_length as u16, Endianness::${rustEndianness});`);
            break;
          case "uint32":
            lines.push(`${indent}encoder.write_uint32(byte_length as u32, Endianness::${rustEndianness});`);
            break;
          case "uint64":
            lines.push(`${indent}encoder.write_uint64(byte_length as u64, Endianness::${rustEndianness});`);
            break;
          case "varlength":
            lines.push(`${indent}encoder.write_varlength(byte_length as u64, "${lengthEncoding}")?;`);
            break;
        }
      }
    }
  }

  // Generate loop for encoding items - use .iter() since value is already a reference
  lines.push(`${indent}for item in ${valueVar}.iter() {`);

  // For length_prefixed_items, write item length prefix before each item
  if (kind === "length_prefixed_items" && field.item_length_type) {
    const itemLengthType = field.item_length_type;
    const itemSize = getItemSizeForRust(items);

    if (itemSize !== null) {
      // Fixed-size item - write constant size
      switch (itemLengthType) {
        case "uint8":
          lines.push(`${indent}    encoder.write_uint8(${itemSize});`);
          break;
        case "uint16":
          lines.push(`${indent}    encoder.write_uint16(${itemSize}, Endianness::${rustEndianness});`);
          break;
        case "uint32":
          lines.push(`${indent}    encoder.write_uint32(${itemSize}, Endianness::${rustEndianness});`);
          break;
        case "uint64":
          lines.push(`${indent}    encoder.write_uint64(${itemSize}, Endianness::${rustEndianness});`);
          break;
      }
    } else {
      // Variable-size item - need to encode to temp buffer to measure size
      lines.push(`${indent}    // Encode item to measure size`);
      lines.push(`${indent}    let item_bytes = item.encode()?;`);
      switch (itemLengthType) {
        case "uint8":
          lines.push(`${indent}    encoder.write_uint8(item_bytes.len() as u8);`);
          break;
        case "uint16":
          lines.push(`${indent}    encoder.write_uint16(item_bytes.len() as u16, Endianness::${rustEndianness});`);
          break;
        case "uint32":
          lines.push(`${indent}    encoder.write_uint32(item_bytes.len() as u32, Endianness::${rustEndianness});`);
          break;
        case "uint64":
          lines.push(`${indent}    encoder.write_uint64(item_bytes.len() as u64, Endianness::${rustEndianness});`);
          break;
      }
      lines.push(`${indent}    for b in item_bytes {`);
      lines.push(`${indent}        encoder.write_uint8(b);`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}}`);

      // Write null terminator if needed
      if (kind === "null_terminated") {
        lines.push(`${indent}encoder.write_uint8(0);`);
      }

      return lines;
    }
  }

  const itemField: Field = {
    name: "",
    type: items.type,
    ...(items as any)
  };

  lines.push(...generateEncodeArrayItem(itemField, "item", endianness, `${indent}    `));
  lines.push(`${indent}}`);

  // Write null terminator if needed
  if (kind === "null_terminated") {
    lines.push(`${indent}encoder.write_uint8(0);`);
  }

  return lines;
}

/**
 * Generates encoding code for array field
 */
function generateEncodeArray(field: any, fieldName: string, endianness: string, rustEndianness: string, indent: string, schema?: BinarySchema, choiceEncodeCtxVar?: string, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const items = field.items;
  const aligned = byteAligned === true;

  // Write length prefix for length_prefixed and length_prefixed_items arrays
  if (kind === "length_prefixed" || kind === "length_prefixed_items") {
    lines.push(`${indent}${emitLengthPrefixWrite(field, `${fieldName}.len()`, rustEndianness, aligned)}`);
  }

  // Write Thrift packed collection header: (count<<4)|element_type_tag, with a
  // 0xF nibble escape + unsigned LEB128 count when count >= 15.
  if (kind === "packed_count") {
    const tag = ((field as any).element_type_tag ?? 0) & 0xF;
    lines.push(`${indent}// Thrift packed collection header (count<<4 | type_tag, 0xF escape)`);
    lines.push(`${indent}if ${fieldName}.len() < 15 {`);
    lines.push(`${indent}    ${emitEncoderWrite("uint8", `((${fieldName}.len() << 4) | ${tag}) as u8`, rustEndianness, aligned)}`);
    lines.push(`${indent}} else {`);
    lines.push(`${indent}    ${emitEncoderWrite("uint8", `(0xF0u8 | ${tag}u8)`, rustEndianness, aligned)}`);
    lines.push(`${indent}    encoder.write_varlength(${fieldName}.len() as u64, "leb128")?;`);
    lines.push(`${indent}}`);
  }

  // Handle byte_length_prefixed arrays - need to write total byte length, not item count
  if (kind === "byte_length_prefixed") {
    const lengthType = field.length_type || "uint8";
    const lengthEncoding = field.length_encoding || "der";
    const itemType = items?.type;

    // Helper to emit byte_length_prefixed length write
    const emitByteLenPrefix = (lenExpr: string) => {
      if (lengthType === "varlength") {
        lines.push(`${indent}encoder.write_varlength(${lenExpr} as u64, "${lengthEncoding}")?;`);
      } else {
        const castType = lengthType === "uint8" ? "u8" : lengthType === "uint16" ? "u16" : lengthType === "uint32" ? "u32" : "u64";
        lines.push(`${indent}${emitEncoderWrite(lengthType, `${lenExpr} as ${castType}`, rustEndianness, aligned)}`);
      }
    };

    // For uint8 items, byte length = item count (optimization)
    if (itemType === "uint8") {
      emitByteLenPrefix(`${fieldName}.len()`);
    } else {
      // For other types, need to compute byte size
      const itemSize = getItemSizeForRust(items);
      if (itemSize !== null) {
        // Fixed-size items: byte_length = item_count * item_size
        emitByteLenPrefix(`(${fieldName}.len() * ${itemSize})`);
      } else {
        // Variable-size items: encode to temp buffer first to measure
        lines.push(`${indent}// Encode items to temp encoder to measure byte length`);
        lines.push(`${indent}let mut temp_encoder = BitStreamEncoder::new(BitOrder::MsbFirst);`);
        lines.push(`${indent}for item in &${fieldName} {`);
        lines.push(`${indent}    item.encode_into(&mut temp_encoder)?;`);
        lines.push(`${indent}}`);
        lines.push(`${indent}let byte_length = temp_encoder.finish().len();`);
        emitByteLenPrefix("byte_length");
      }
    }
  }

  // Delta transform: loop-local i64 accumulator holding the previous absolute
  // value. Each element is written as value[i] - prev using the item's own
  // encoding; the logical array is absolutes on both sides.
  const isDeltaTransform = (field as any).transform === "delta";
  if (isDeltaTransform) {
    lines.push(`${indent}let mut item_delta_prev: i64 = 0;`);
  }

  // Generate loop for encoding items
  // If we have a context variable, use enumerate for iteration index tracking
  if (choiceEncodeCtxVar) {
    const arrayFieldName = field.name || "";
    lines.push(`${indent}for (${arrayFieldName}_idx, item) in ${fieldName}.iter().enumerate() {`);
    lines.push(`${indent}    // Track array iteration for corresponding<Type> correlation`);
    lines.push(`${indent}    ${choiceEncodeCtxVar}.set_array_iteration("${arrayFieldName}", ${arrayFieldName}_idx);`);
  } else {
    lines.push(`${indent}for item in &${fieldName} {`);
  }

  // For length_prefixed_items, write item length prefix before each item
  if (kind === "length_prefixed_items" && field.item_length_type) {
    const itemLengthType = field.item_length_type;
    const itemSize = getItemSizeForRust(items);

    if (itemSize !== null) {
      // Fixed-size item - write constant size
      const castType = itemLengthType === "uint8" ? "u8" : itemLengthType === "uint16" ? "u16" : itemLengthType === "uint32" ? "u32" : "u64";
      lines.push(`${indent}    ${emitEncoderWrite(itemLengthType, `${itemSize} as ${castType}`, rustEndianness, aligned)}`);
    } else {
      // Variable-size item - need to encode to temp buffer to measure size
      lines.push(`${indent}    // Encode item to measure size`);
      lines.push(`${indent}    let item_bytes = item.encode()?;`);
      const castType = itemLengthType === "uint8" ? "u8" : itemLengthType === "uint16" ? "u16" : itemLengthType === "uint32" ? "u32" : "u64";
      lines.push(`${indent}    ${emitEncoderWrite(itemLengthType, `item_bytes.len() as ${castType}`, rustEndianness, aligned)}`);
      lines.push(`${indent}    for b in item_bytes {`);
      lines.push(`${indent}        ${aligned ? "encoder.write_byte(b);" : "encoder.write_uint8(b);"}`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}}`);

      // Write null terminator for null_terminated arrays
      if (kind === "null_terminated") {
        lines.push(`${indent}${aligned ? "encoder.write_byte(0);" : "encoder.write_uint8(0);"}`);
      }

      return lines;
    }
  }

  const itemField: Field = {
    name: "",
    type: items.type,
    ...(items as any)
  };

  // For choice arrays with context, increment type index before encoding each item
  // This enables corresponding<Type> selectors to work
  if (choiceEncodeCtxVar && items.type === "choice" && items.choices) {
    const arrayFieldName = field.name || "";
    lines.push(`${indent}    // Increment type index for corresponding selector tracking`);
    lines.push(`${indent}    ${choiceEncodeCtxVar}.increment_type_index(&format!("{}_{}", "${arrayFieldName}", item.type_name()));`);
  }

  // Check if array items need context (for parent reference resolution)
  const itemsNeedContext = schema ? arrayItemNeedsContext(field, schema) : false;

  // Check if array items contain back_reference types (need compression context)
  const itemsContainBackRef = schema && items?.type ? typeTransitivelyContainsBackReference(items.type, schema) : false;

  if (itemsContainBackRef && !choiceEncodeCtxVar) {
    // Generate per-item compression context with updated base_offset
    lines.push(`${indent}    let item_ctx = ctx.with_base_offset(encoder.byte_offset());`);
  }

  let encodeItemVar = "item";
  if (isDeltaTransform) {
    // Compute the delta (cast to the item's Rust type), advance the accumulator,
    // and bind a reference so the item encoder's `*itemVar` deref still applies.
    const itemRustType = mapFieldToRustTypeForInput(itemField, schema as BinarySchema);
    lines.push(`${indent}    let item_delta = ((*item as i64) - item_delta_prev) as ${itemRustType};`);
    lines.push(`${indent}    item_delta_prev = *item as i64;`);
    lines.push(`${indent}    let item_delta_ref = &item_delta;`);
    encodeItemVar = "item_delta_ref";
  }
  const innerLines = generateEncodeArrayItem(itemField, encodeItemVar, endianness, `${indent}    `, schema, itemsNeedContext, choiceEncodeCtxVar, itemsContainBackRef, aligned);
  lines.push(...innerLines);

  lines.push(`${indent}}`);

  // Write null terminator for null_terminated arrays (skip if last item was a terminal variant)
  if (kind === "null_terminated") {
    const terminalVariants = field.terminal_variants as string[] | undefined;
    if (terminalVariants && terminalVariants.length > 0 && items?.type) {
      // Check if the last item could be a terminal variant — if so, conditionally skip null byte
      const itemTypeDef = schema?.types?.[items.type];
      const isDiscriminatedUnion = itemTypeDef && "variants" in itemTypeDef;
      if (isDiscriminatedUnion) {
        const enumName = toRustTypeName(items.type);
        lines.push(`${indent}// Skip null terminator if last item was a terminal variant`);
        lines.push(`${indent}let is_terminal = ${fieldName}.last().map_or(false, |last| {`);
        lines.push(`${indent}    match last {`);
        for (const tv of terminalVariants) {
          const tvRust = toRustTypeName(tv);
          lines.push(`${indent}        ${enumName}::${tvRust}(_) => true,`);
        }
        lines.push(`${indent}        _ => false,`);
        lines.push(`${indent}    }`);
        lines.push(`${indent}});`);
        lines.push(`${indent}if !is_terminal {`);
        lines.push(`${indent}    ${aligned ? "encoder.write_byte(0);" : "encoder.write_uint8(0);"}`);
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}${aligned ? "encoder.write_byte(0);" : "encoder.write_uint8(0);"}`);
      }
    } else {
      lines.push(`${indent}${aligned ? "encoder.write_byte(0);" : "encoder.write_uint8(0);"}`);
    }
  }

  return lines;
}

/**
 * Get the fixed size of an item type, or null if variable-size
 */
function getItemSizeForRust(items: any): number | null {
  const itemType = items.type;
  switch (itemType) {
    case "uint8":
    case "int8":
      return 1;
    case "uint16":
    case "int16":
      return 2;
    case "uint32":
    case "int32":
    case "float32":
      return 4;
    case "uint64":
    case "int64":
    case "float64":
      return 8;
    default:
      // Variable-size or complex type
      return null;
  }
}

/**
 * Generates encoding code for a single array item
 */
function generateEncodeArrayItem(field: Field, itemVar: string, endianness: string, indent: string, schema?: BinarySchema, hasContext?: boolean, choiceEncodeCtxVar?: string, hasCompressionCtx?: boolean, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const rustEndianness = mapEndianness(endianness);
  const aligned = byteAligned === true;

  switch (field.type) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "float32":
    case "float64":
      lines.push(`${indent}${emitEncoderWrite(field.type as string, `*${itemVar}`, rustEndianness, aligned)}`);
      break;
    case "bool":
      // Single byte: 1 if true, 0 if false. Mirrors the regular field encoder.
      lines.push(`${indent}encoder.write_uint8(if *${itemVar} { 1 } else { 0 });`);
      break;
    case "bit":
    case "int": {
      const bitSize = (field as any).size || 1;
      lines.push(`${indent}encoder.write_bits(*${itemVar} as u64, ${bitSize});`);
      break;
    }
    case "varlength": {
      // Variable-length integer item: signed encodings dispatch to the i64
      // signed writer, unsigned to the u64 writer.
      const encoding = (field as any).encoding || "der";
      lines.push(emitRustVarlengthWrite(indent, `*${itemVar}`, encoding));
      break;
    }
    case "string": {
      // Inline string encoding for array items
      const kind = (field as any).kind;
      const writeByteCall = aligned ? "encoder.write_byte" : "encoder.write_uint8";
      switch (kind) {
        case "length_prefixed": {
          lines.push(`${indent}${emitLengthPrefixWrite(field, `${itemVar}.len()`, rustEndianness, aligned)}`);
          lines.push(`${indent}for b in ${itemVar}.as_bytes() {`);
          lines.push(`${indent}    ${writeByteCall}(*b);`);
          lines.push(`${indent}}`);
          break;
        }
        case "null_terminated":
          lines.push(`${indent}for b in ${itemVar}.as_bytes() {`);
          lines.push(`${indent}    ${writeByteCall}(*b);`);
          lines.push(`${indent}}`);
          lines.push(`${indent}${writeByteCall}(0);`);
          break;
        case "fixed": {
          const length = (field as any).length || 0;
          lines.push(`${indent}let bytes = ${itemVar}.as_bytes();`);
          lines.push(`${indent}for i in 0..${length} {`);
          lines.push(`${indent}    if i < bytes.len() {`);
          lines.push(`${indent}        ${writeByteCall}(bytes[i]);`);
          lines.push(`${indent}    } else {`);
          lines.push(`${indent}        ${writeByteCall}(0);`);
          lines.push(`${indent}    }`);
          lines.push(`${indent}}`);
          break;
        }
        default:
          // Default to null-terminated for unknown string kinds
          lines.push(`${indent}for b in ${itemVar}.as_bytes() {`);
          lines.push(`${indent}    ${writeByteCall}(*b);`);
          lines.push(`${indent}}`);
          lines.push(`${indent}${writeByteCall}(0);`);
          break;
      }
      break;
    }
    case "array": {
      // Nested array - inline encoding
      const innerItems = (field as any).items;
      const innerKind = (field as any).kind;
      // Write length prefix if length_prefixed
      if (innerKind === "length_prefixed") {
        lines.push(`${indent}${emitLengthPrefixWrite(field, `${itemVar}.len()`, rustEndianness, aligned)}`);
      }

      // Encode inner items
      const innerItemField: Field = {
        name: "",
        type: innerItems.type,
        ...(innerItems as any)
      };
      lines.push(`${indent}for inner_item in ${itemVar} {`);
      const innerLines = generateEncodeArrayItem(innerItemField, "inner_item", endianness, `${indent}    `);
      lines.push(...innerLines);
      lines.push(`${indent}}`);
      break;
    }
    default: {
      // Type reference - nested struct, type alias, or choice enum
      // Check if the item type needs context (has parent references or nested structs that do)
      let itemNeedsContext = false;
      if (hasContext && schema && field.type) {
        const fieldType = field.type as string;
        const typeDef = schema.types?.[fieldType];
        if (typeDef && "sequence" in typeDef) {
          const itemFields = (typeDef as any).sequence as Field[];
          itemNeedsContext = typeHasParentReferences(itemFields) || hasNestedStructFields(itemFields, schema);
        }
      }
      if (choiceEncodeCtxVar) {
        // Choice enum with encode context - call encode_into_with_context
        lines.push(`${indent}${itemVar}.encode_into_with_context(encoder, &${choiceEncodeCtxVar})?;`);
      } else if (hasCompressionCtx) {
        // Back-reference compression context — pass per-item context
        lines.push(`${indent}${itemVar}.encode_into_with_context(encoder, &item_ctx)?;`);
      } else if (itemNeedsContext) {
        lines.push(`${indent}${itemVar}.encode_into_with_context(encoder, &child_ctx)?;`);
      } else {
        lines.push(`${indent}${itemVar}.encode_into(encoder)?;`);
      }
      break;
    }
  }

  return lines;
}

/**
 * Generates encoding code for nested struct
 */
function generateEncodeNestedStruct(field: Field, fieldName: string, indent: string): string[] {
  const lines: string[] = [];

  lines.push(`${indent}${fieldName}.encode_into(encoder)?;`);

  return lines;
}

/**
 * Emit a statement writing a length value (`lenExpr` is a usize expression)
 * using the given size type and endianness.
 */
function rustWriteSizeStmt(sizeType: string, lenExpr: string, rustEndianness: string, indent: string): string {
  switch (sizeType) {
    case "uint8":
      return `${indent}encoder.write_uint8(${lenExpr} as u8);`;
    case "uint16":
      return `${indent}encoder.write_uint16(${lenExpr} as u16, Endianness::${rustEndianness});`;
    case "uint64":
      return `${indent}encoder.write_uint64(${lenExpr} as u64, Endianness::${rustEndianness});`;
    case "uint32":
    default:
      return `${indent}encoder.write_uint32(${lenExpr} as u32, Endianness::${rustEndianness});`;
  }
}

/**
 * Emit a `let <target> = decoder.read_*()?;` statement reading a length value.
 */
function rustReadSizeStmt(sizeType: string, target: string, rustEndianness: string, indent: string): string {
  switch (sizeType) {
    case "uint8":
      return `${indent}let ${target} = decoder.read_uint8()?;`;
    case "uint16":
      return `${indent}let ${target} = decoder.read_uint16(Endianness::${rustEndianness})?;`;
    case "uint64":
      return `${indent}let ${target} = decoder.read_uint64(Endianness::${rustEndianness})?;`;
    case "uint32":
    default:
      return `${indent}let ${target} = decoder.read_uint32(Endianness::${rustEndianness})?;`;
  }
}

/**
 * Generates encoding code for a compressed field. `fieldName` is the access
 * path (e.g. `self.payload`).
 */
function generateEncodeCompressed(field: Field, fieldName: string, defaultEndianness: string, indent: string): string[] {
  const f = field as any;
  const codec: string = f.codec;
  const sizeType: string = f.size_type || "uint32";
  const lengthType: string = f.length_type || "uint32";
  const rustEndianness = mapEndianness(defaultEndianness);
  const clean = toRustFieldName(field.name || "compressed");
  const innerVar = `inner_${clean}`;
  const codecVar = `codec_${clean}`;
  const compVar = `comp_${clean}`;

  const lines: string[] = [];
  lines.push(`${indent}// Compressed region: encode inner type, compress, frame`);
  lines.push(`${indent}let ${innerVar} = ${fieldName}.encode()?;`);
  lines.push(`${indent}let ${codecVar} = binschema_runtime::resolve_codec("${codec}")?;`);
  lines.push(`${indent}let ${compVar} = ${codecVar}.compress(&${innerVar})?;`);
  lines.push(rustWriteSizeStmt(sizeType, `${innerVar}.len()`, rustEndianness, indent));
  lines.push(rustWriteSizeStmt(lengthType, `${compVar}.len()`, rustEndianness, indent));
  lines.push(`${indent}for b in &${compVar} { encoder.write_uint8(*b); }`);
  return lines;
}

/**
 * Rewrites a `count_expr` so each field reference is widened to i64 before the
 * arithmetic. Integer literals and operators are left as they are.
 */
function widenCountExpr(countExpr: string): string {
  return countExpr.replace(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g, (path) => {
    const rustPath = path.split(".").map(toRustFieldName).join(".");
    return `(${rustPath} as i64)`;
  });
}

/**
 * Generates decoding code for a compressed field, binding `let <varName> = ...`.
 */
function generateDecodeCompressed(field: Field, varName: string, defaultEndianness: string, indent: string, schema: BinarySchema): string[] {
  const f = field as any;
  const vt = f.value_type;
  const innerTypeName = toRustTypeName(vt);
  const typeDef = schema.types[vt];
  const isComposite = typeDef && "sequence" in typeDef;
  const needsSplit = isComposite && typeNeedsInputOutputSplit(vt, schema);
  const decodeName = needsSplit ? `${innerTypeName}Output` : innerTypeName;
  const codec: string = f.codec;
  const sizeType: string = f.size_type || "uint32";
  const lengthType: string = f.length_type || "uint32";
  const rustEndianness = mapEndianness(defaultEndianness);
  const bitOrder = mapBitOrder(schema.config?.bit_order || "msb_first");
  const uSizeVar = `usize_${varName}`;
  const cLenVar = `clen_${varName}`;
  const sliceVar = `cslice_${varName}`;
  const codecVar = `codec_${varName}`;
  const decompVar = `decomp_${varName}`;
  const innerDecoderVar = `inner_decoder_${varName}`;
  const nm = field.name || varName;

  const lines: string[] = [];
  lines.push(`${indent}// Compressed region: read framing, decompress, decode inner type`);
  lines.push(rustReadSizeStmt(sizeType, uSizeVar, rustEndianness, indent));
  lines.push(rustReadSizeStmt(lengthType, cLenVar, rustEndianness, indent));
  lines.push(`${indent}let ${sliceVar} = decoder.read_bytes_vec(${cLenVar} as usize)?;`);
  lines.push(`${indent}let ${codecVar} = binschema_runtime::resolve_codec("${codec}")?;`);
  lines.push(`${indent}let ${decompVar} = ${codecVar}.decompress(&${sliceVar}, ${uSizeVar} as usize)?;`);
  lines.push(`${indent}if ${decompVar}.len() != ${uSizeVar} as usize {`);
  lines.push(`${indent}    return Err(binschema_runtime::BinSchemaError::InvalidEncoding(format!("decompressed size mismatch for ${nm}: expected {}, got {}", ${uSizeVar}, ${decompVar}.len())));`);
  lines.push(`${indent}}`);
  lines.push(`${indent}let mut ${innerDecoderVar} = BitStreamDecoder::new(&${decompVar}, BitOrder::${bitOrder});`);
  lines.push(`${indent}let ${varName} = ${decodeName}::decode_with_decoder(&mut ${innerDecoderVar})?;`);
  return lines;
}

/**
 * Inline optional value types with a primitive wire shape. Such a value type
 * carries its own endianness, length prefix and encoding, so it is coded as the
 * synthetic field it describes (the TypeScript generator does the same).
 */
const INLINE_OPTIONAL_PRIMITIVE_TYPES = new Set([
  "uint8", "uint16", "uint32", "uint64",
  "int8", "int16", "int32", "int64",
  "float32", "float64", "bool", "bit", "int", "varlength", "string",
]);

function isInlinePrimitiveOptional(rawValueType: any): boolean {
  return typeof rawValueType === "object" && rawValueType !== null && INLINE_OPTIONAL_PRIMITIVE_TYPES.has(rawValueType.type);
}

/** The field an inline optional value type describes, named after the optional. */
function inlineOptionalSyntheticField(field: any): Field {
  return { ...field.value_type, name: field.name, endianness: field.value_type.endianness ?? field.endianness } as Field;
}

/**
 * Encodes an optional whose inline value type is a primitive (see
 * INLINE_OPTIONAL_PRIMITIVE_TYPES).
 */
function generateEncodeOptionalInlinePrimitive(field: any, fieldName: string, endianness: string, indent: string): string[] {
  const presenceType = field.presence_type || "uint8";
  const lines: string[] = [];
  lines.push(`${indent}if let Some(ref v) = ${fieldName} {`);
  lines.push(presenceType === "bit" ? `${indent}    encoder.write_bits(1, 1);` : `${indent}    encoder.write_uint8(1);`);
  lines.push(...generateEncodeFieldWithValue(inlineOptionalSyntheticField(field), "v", endianness, `${indent}    `));
  lines.push(`${indent}} else {`);
  lines.push(presenceType === "bit" ? `${indent}    encoder.write_bits(0, 1);` : `${indent}    encoder.write_uint8(0);`);
  lines.push(`${indent}}`);
  return lines;
}

/**
 * Encodes a built-in `optional` field of a union variant arm, where the arm's
 * struct is an Output type. A value type with an Input/Output split is held as
 * its Output type there, so it is converted to Input before encoding (the
 * plain optional encoder would call `encode_into` on the Output, which has
 * none); every other value type encodes exactly as it does outside a union.
 */
function generateInlineOptionalEncode(field: any, accessor: string, endianness: string, indent: string, schema: BinarySchema): string[] {
  const valueType = field.value_type;
  if (typeof valueType === "string" && schema.types[valueType] && typeNeedsInputOutputSuffix(valueType, schema)) {
    const presenceType = field.presence_type || "uint8";
    const rustName = toRustTypeName(valueType);
    return [
      `${indent}if let Some(ref inner) = ${accessor} {`,
      presenceType === "bit" ? `${indent}    encoder.write_bits(1, 1);` : `${indent}    encoder.write_uint8(1);`,
      `${indent}    ${rustName}Input::from(inner.clone()).encode_into(encoder)?;`,
      `${indent}} else {`,
      presenceType === "bit" ? `${indent}    encoder.write_bits(0, 1);` : `${indent}    encoder.write_uint8(0);`,
      `${indent}}`,
    ];
  }
  return generateEncodeOptional(field, accessor, endianness, indent);
}

/**
 * Generates encoding code for optional field
 */
function generateEncodeOptional(field: any, fieldName: string, endianness: string, indent: string): string[] {
  if (isInlinePrimitiveOptional(field.value_type)) {
    return generateEncodeOptionalInlinePrimitive(field, fieldName, endianness, indent);
  }
  const lines: string[] = [];
  const rawValueType = field.value_type;
  // Support inline type objects: resolve to the effective type string
  const valueType = typeof rawValueType === "object" ? rawValueType.type : rawValueType;
  const presenceType = field.presence_type || "uint8";
  const rustEndianness = mapEndianness(endianness);

  lines.push(`${indent}if let Some(ref v) = ${fieldName} {`);
  if (presenceType === "bit") {
    lines.push(`${indent}    encoder.write_bits(1, 1);`);
  } else {
    lines.push(`${indent}    encoder.write_uint8(1);`);
  }

  // Encode the value based on its type
  // Note: v is a reference due to `if let Some(ref v)`, so primitives need *v to dereference
  switch (valueType) {
    case "uint8":
      lines.push(`${indent}    encoder.write_uint8(*v);`);
      break;
    case "uint16":
      lines.push(`${indent}    encoder.write_uint16(*v, Endianness::${rustEndianness});`);
      break;
    case "uint32":
      lines.push(`${indent}    encoder.write_uint32(*v, Endianness::${rustEndianness});`);
      break;
    case "uint64":
      lines.push(`${indent}    encoder.write_uint64(*v, Endianness::${rustEndianness});`);
      break;
    case "int8":
      lines.push(`${indent}    encoder.write_int8(*v);`);
      break;
    case "int16":
      lines.push(`${indent}    encoder.write_int16(*v, Endianness::${rustEndianness});`);
      break;
    case "int32":
      lines.push(`${indent}    encoder.write_int32(*v, Endianness::${rustEndianness});`);
      break;
    case "int64":
      lines.push(`${indent}    encoder.write_int64(*v, Endianness::${rustEndianness});`);
      break;
    case "float32":
      lines.push(`${indent}    encoder.write_float32(*v, Endianness::${rustEndianness});`);
      break;
    case "float64":
      lines.push(`${indent}    encoder.write_float64(*v, Endianness::${rustEndianness});`);
      break;
    case "bool":
      lines.push(`${indent}    encoder.write_uint8(if *v { 1 } else { 0 });`);
      break;
    case "string":
      // For strings in optional, we need to know the string kind
      // Default to null-terminated for simplicity
      lines.push(`${indent}    for b in v.as_bytes() {`);
      lines.push(`${indent}        encoder.write_uint8(*b);`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}    encoder.write_uint8(0);`);
      break;
    case "bytes": {
      // For bytes in optional, inline the byte encoding based on kind.
      // `v` is &Vec<u8>.
      const kind = (typeof rawValueType === "object" ? rawValueType.kind : undefined) || "fixed";
      const innerInd = `${indent}    `;
      if (kind === "length_prefixed") {
        lines.push(`${innerInd}${emitLengthPrefixWrite(rawValueType, "v.len()", rustEndianness, false)}`);
      }
      lines.push(`${innerInd}for b in v.iter() {`);
      lines.push(`${innerInd}    encoder.write_byte(*b);`);
      lines.push(`${innerInd}}`);
      if (kind === "null_terminated") {
        lines.push(`${innerInd}encoder.write_byte(0);`);
      }
      break;
    }
    default:
      // Type reference - nested struct
      lines.push(`${indent}    v.encode_into(encoder)?;`);
      break;
  }

  lines.push(`${indent}} else {`);
  if (presenceType === "bit") {
    lines.push(`${indent}    encoder.write_bits(0, 1);`);
  } else {
    lines.push(`${indent}    encoder.write_uint8(0);`);
  }
  lines.push(`${indent}}`);

  return lines;
}

/**
 * Generates decoding code for a single field
 */
/**
 * Generate decode code for a field_id_delta computed field.
 * Reads the wire delta, then reconstructs the absolute id by adding the running
 * `__field_id_acc` accumulator. The decoded value is the absolute id; the
 * accumulator advances to that id.
 */
function generateDecodeFieldIdDelta(field: Field, varName: string, rustEndianness: string, indent: string, aligned: boolean): string[] {
  const lines: string[] = [];
  const rustType = mapFieldToRustType(field);
  const deltaVar = `${varName}_delta`;
  switch (field.type) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
      lines.push(`${indent}let ${deltaVar} = ${emitDecoderRead(field.type, rustEndianness, aligned)};`);
      break;
    case "varlength": {
      const encoding = (field as any).encoding || "leb128";
      lines.push(emitRustVarlengthRead(indent, deltaVar, encoding));
      break;
    }
    default:
      throw new Error(`field_id_delta unsupported field type '${field.type}'`);
  }
  lines.push(`${indent}let ${varName} = (__field_id_acc + ${deltaVar} as i64) as ${rustType};`);
  lines.push(`${indent}__field_id_acc = ${varName} as i64;`);
  return lines;
}

function generateDecodeField(field: Field, defaultEndianness: string, indent: string, containingTypeName: string, schema: BinarySchema, allFields?: Field[], hasContext?: boolean, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const varName = toRustFieldName(field.name);
  const endianness = (field as any).endianness || defaultEndianness;
  const rustEndianness = mapEndianness(endianness);
  const aligned = byteAligned === true;

  // Skip fields without a type (e.g., conditional markers)
  if (!field.type) {
    return lines;
  }

  // Handle conditional fields
  if (isFieldConditional(field)) {
    const fieldAny = field as any;
    const condition = fieldAny.conditional;

    // Convert condition to Rust - for decoding, we use plain variable names (no self.)
    // Pass allFields so we can detect conditional parent fields for Option-safe access
    const rustCondition = convertConditionalToRust(condition, "", allFields);

    // Generate: let field = if condition { Some(decode_value) } else { None };
    lines.push(`${indent}let ${varName} = if ${rustCondition} {`);

    // Generate the decode for the inner value
    const innerLines = generateDecodeFieldInner(field, defaultEndianness, `${indent}    `, containingTypeName, schema, aligned);
    lines.push(...innerLines);
    lines.push(`${indent}    Some(${varName}_inner)`);
    lines.push(`${indent}} else {`);
    lines.push(`${indent}    None`);
    lines.push(`${indent}};`);

    return lines;
  }

  // field_id_delta: read wire delta, reconstruct absolute id via accumulator.
  if ((field as any).computed?.type === "field_id_delta") {
    lines.push(...generateDecodeFieldIdDelta(field, varName, rustEndianness, indent, aligned));
    return lines;
  }

  switch (field.type) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "float32":
    case "float64":
      lines.push(`${indent}let ${varName} = ${emitDecoderRead(field.type, rustEndianness, aligned)};`);
      break;

    case "bit": {
      const bitSize = (field as any).size || 1;
      const rustType = mapFieldToRustType(field);
      lines.push(`${indent}let ${varName} = decoder.read_bits(${bitSize})? as ${rustType};`);
      break;
    }

    case "int": {
      const bitSize = (field as any).size || 8;
      const rustType = mapFieldToRustType(field);
      lines.push(`${indent}let ${varName} = decoder.read_bits(${bitSize})? as ${rustType};`);
      break;
    }

    case "varlength": {
      // Variable-length integer decoding (VLQ, LEB128, DER, zigzag, leb128_signed)
      const encoding = (field as any).encoding || "vlq";
      lines.push(emitRustVarlengthRead(indent, varName, encoding));
      break;
    }

    case "bitfield": {
      // Check if this bitfield has sub-fields
      const subFields = (field as any).fields;
      if (subFields && Array.isArray(subFields) && subFields.length > 0 && containingTypeName) {
        // Bitfield with sub-fields - use the struct's decode method
        // Note: decoder is already &mut, so pass it directly without additional &mut
        const bitfieldStructName = `${containingTypeName}${toRustTypeName(field.name)}`;
        lines.push(`${indent}let ${varName} = ${bitfieldStructName}::decode(decoder)?;`);
      } else {
        // Bitfield without sub-fields - read as packed integer
        const bitSize = (field as any).size || 8;
        const rustType = mapFieldToRustType(field);
        lines.push(`${indent}let ${varName} = decoder.read_bits(${bitSize})? as ${rustType};`);
      }
      break;
    }

    case "bool":
      lines.push(`${indent}let ${varName} = ${emitDecoderRead("uint8", rustEndianness, aligned)} != 0;`);
      break;

    case "bytes":
      // Delegate to array decoding with synthetic array<uint8> field
      lines.push(...generateDecodeArray({ ...field, type: "array", items: { type: "uint8" } } as any, varName, endianness, rustEndianness, indent, schema, containingTypeName, hasContext, aligned));
      break;

    case "string":
      lines.push(...generateDecodeString(field as any, varName, endianness, indent, aligned));
      break;

    case "array":
      lines.push(...generateDecodeArray(field as any, varName, endianness, rustEndianness, indent, schema, containingTypeName, hasContext, aligned));
      break;

    case "optional":
      lines.push(...generateDecodeOptional(field as any, varName, endianness, indent, schema));
      break;

    case "compressed":
      lines.push(...generateDecodeCompressed(field, varName, defaultEndianness, indent, schema));
      break;

    case "padding": {
      // Alignment padding: skip bytes to align to the specified boundary
      const alignTo = (field as any).align_to || 4;
      lines.push(`${indent}// Skip alignment padding to ${alignTo}-byte boundary`);
      lines.push(`${indent}{`);
      lines.push(`${indent}    let current_pos = decoder.position();`);
      lines.push(`${indent}    let padding_bytes = (${alignTo} - (current_pos % ${alignTo})) % ${alignTo};`);
      lines.push(`${indent}    decoder.seek(current_pos + padding_bytes)?;`);
      lines.push(`${indent}}`);
      break;
    }

    case "choice": {
      // Inline choice type - generate the choice enum name from choices
      const choiceFieldAny = field as any;
      const choices = choiceFieldAny.choices || [];
      if (choices.length === 0) {
        throw new Error(`Inline choice field '${field.name}' has no choices`);
      }
      const choiceEnumName = inlineEnumName(containingTypeName, field.name || "");
      lines.push(`${indent}let ${varName} = ${choiceEnumName}::decode_with_decoder(decoder)?;`);
      break;
    }

    case "discriminated_union": {
      // Inline discriminated union - generate the union enum name from variants
      const fieldAny = field as any;
      const variants = fieldAny.variants || [];
      if (variants.length === 0) {
        throw new Error(`Inline discriminated union field '${field.name}' has no variants`);
      }
      const enumName = inlineEnumName(containingTypeName, field.name || "");
      const discriminator = fieldAny.discriminator || {};
      const byteBudget = fieldAny.byte_budget;

      // Check if any variant needs context
      const typesNeedingContext = getTypesNeedingDecodeContext(schema);
      const needsCtx = variants.some((v: any) => typesNeedingContext.has(v.type));

      // If byte_budget, create a sub-decoder from budget-sized slice
      const decoderVarForVariants = byteBudget ? "sub_decoder" : "decoder";
      if (byteBudget) {
        const budgetFieldName = toRustFieldName(byteBudget.field);
        lines.push(`${indent}// byte_budget: read exactly ${byteBudget.field} bytes for variant decoding`);
        lines.push(`${indent}let budget_slice = decoder.read_bytes_vec(${budgetFieldName} as usize)?;`);
        lines.push(`${indent}let mut sub_decoder = BitStreamDecoder::new(&budget_slice, BitOrder::${mapBitOrder(fieldAny.bit_order || schema.config?.bit_order || "msb_first")});`);
      }

      if (discriminator.field) {
        // Field-based discriminator - generate inline if-else chain
        // Generates: let varName = if cond { Enum::Variant(decode...) } else { ... };
        const discriminatorFieldName = toRustFieldName(discriminator.field);
        const fallbackVariant = variants.find((v: any) => !v.when);
        const conditionalVariants = variants.filter((v: any) => v.when);

        // Helper to generate variant decode expression
        function rustVariantDecodeExpr(variant: any, vi: string): string[] {
          const vTypeName = toRustTypeName(variant.type);
          const vNeedsSuffix = typeNeedsInputOutputSuffix(variant.type, schema);
          const vDecodeTypeName = vNeedsSuffix ? `${vTypeName}Output` : vTypeName;
          const vNeedsCtx = typesNeedingContext.has(variant.type);

          if (needsCtx && vNeedsCtx) {
            // Need context for this variant
            const ctxLines: string[] = [];
            ctxLines.push(`${vi}let mut union_ctx: HashMap<std::string::String, u64> = HashMap::new();`);
            if (allFields) {
              for (const prevField of allFields) {
                if (prevField.name === field.name) break;
                if (!prevField.name) continue;
                const rustPrevFieldName = toRustFieldName(prevField.name);
                if (["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64"].includes(prevField.type as string)) {
                  ctxLines.push(`${vi}union_ctx.insert("${prevField.name}".to_string(), ${rustPrevFieldName} as u64);`);
                }
              }
            }
            const decoderArg = byteBudget ? `&mut ${decoderVarForVariants}` : decoderVarForVariants;
            ctxLines.push(`${vi}${enumName}::${vTypeName}(${vDecodeTypeName}::decode_with_decoder_and_context(${decoderArg}, Some(&union_ctx))?)`);
            return ctxLines;
          } else {
            const decoderArg = byteBudget ? `&mut ${decoderVarForVariants}` : decoderVarForVariants;
            return [`${vi}${enumName}::${vTypeName}(${vDecodeTypeName}::decode_with_decoder(${decoderArg})?)`];
          }
        }

        // Generate the if-else expression
        for (let i = 0; i < conditionalVariants.length; i++) {
          const variant = conditionalVariants[i];

          // Convert condition: replace 'value' with discriminator variable, fix JS operators
          let condition = variant.when.replace(/\bvalue\b/g, discriminatorFieldName);
          condition = condition.replace(/===/g, '==').replace(/!==/g, '!=');
          // Convert single-quoted strings to Rust string literals
          condition = condition.replace(/'([^']*)'/g, '"$1"');

          // If discriminator field type is an enum, replace integer literals with enum variant paths
          // (Rust enums can't be compared to raw integers)
          if (allFields) {
            const rootFieldName = discriminator.field.split('.')[0];
            const discField = allFields.find((f: any) => f.name === rootFieldName);
            if (discField && !discriminator.field.includes('.') && typeof discField.type === 'string') {
              const discTypeDef = schema.types?.[discField.type];
              if (discTypeDef && isEnumType(discTypeDef)) {
                const enumVariants = (discTypeDef as any).variants as Record<string, number>;
                const reverseMap = new Map<number, string>();
                for (const [name, value] of Object.entries(enumVariants)) {
                  reverseMap.set(value, name);
                }
                const rustEnumName = toRustTypeName(discField.type);
                condition = condition.replace(/(==|!=)\s*(0x[0-9a-fA-F]+|\d+)/g, (_match: string, op: string, numStr: string) => {
                  const num = Number(numStr);
                  const variantName = reverseMap.get(num);
                  if (variantName !== undefined) {
                    return `${op} ${rustEnumName}::${toRustTypeName(variantName)}`;
                  }
                  return _match;
                });
              }
            }
          }

          if (i === 0) {
            lines.push(`${indent}let ${varName} = if ${condition} {`);
          } else {
            lines.push(`${indent}} else if ${condition} {`);
          }
          lines.push(...rustVariantDecodeExpr(variant, indent + "    "));
        }

        // Handle fallback or error in the else branch
        if (fallbackVariant) {
          if (conditionalVariants.length > 0) {
            lines.push(`${indent}} else {`);
          } else {
            // Only fallback, no conditions - just decode directly
            lines.push(...rustVariantDecodeExpr(fallbackVariant, indent));
            // No closing brace needed
          }
          if (conditionalVariants.length > 0) {
            lines.push(...rustVariantDecodeExpr(fallbackVariant, indent + "    "));
            lines.push(`${indent}};`);
          }
        } else {
          if (conditionalVariants.length > 0) {
            lines.push(`${indent}} else {`);
            lines.push(`${indent}    return Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("unknown discriminator value: {:?}", ${discriminatorFieldName})));`);
            lines.push(`${indent}};`);
          }
        }
      } else if (needsCtx) {
        // Peek-based with context - delegate to enum
        lines.push(`${indent}// Build context for discriminated union variants`);
        lines.push(`${indent}let mut union_ctx: HashMap<std::string::String, u64> = HashMap::new();`);
        if (allFields) {
          for (const prevField of allFields) {
            if (prevField.name === field.name) break;
            if (!prevField.name) continue;
            const rustFieldName = toRustFieldName(prevField.name);
            if (["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64"].includes(prevField.type as string)) {
              lines.push(`${indent}union_ctx.insert("${prevField.name}".to_string(), ${rustFieldName} as u64);`);
            }
          }
        }
        lines.push(`${indent}let ${varName} = ${enumName}::decode_with_decoder_and_context(decoder, Some(&union_ctx))?;`);
      } else {
        // Peek-based without context - delegate to enum
        lines.push(`${indent}let ${varName} = ${enumName}::decode_with_decoder(decoder)?;`);
      }
      break;
    }

    default: {
      // Type reference. Special-case standalone discriminated_union types
      // with a FIELD-based discriminator: the DU's own decode_with_decoder
      // can't run (no access to the parent's tag), so TS inlines the dispatch
      // at the call site. We do the same — match the previously-decoded
      // sibling discriminator field against each variant's `when` and emit
      // the correct variant's decode directly, wrapping in the DU enum.
      const refTypeDef = schema.types[field.type as string];
      if (
        refTypeDef &&
        (refTypeDef as any).type === "discriminated_union" &&
        (refTypeDef as any).discriminator?.field
      ) {
        const duName = toRustTypeName(field.type);
        const discriminatorRustField = toRustFieldName((refTypeDef as any).discriminator.field);
        const variants = ((refTypeDef as any).variants ?? []) as any[];
        const fallback = variants.find((v) => !v.when);
        const conditional = variants.filter((v) => v.when);

        const wrapVariantDecode = (variant: any) => {
          const vt = toRustTypeName(variant.type);
          const vd = typeNeedsInputOutputSuffix(variant.type, schema) ? `${vt}Output` : vt;
          return `${duName}::${vt}(${vd}::decode_with_decoder(decoder)?)`;
        };

        if (conditional.length === 0 && fallback) {
          lines.push(`${indent}let ${varName} = ${wrapVariantDecode(fallback)};`);
        } else {
          for (let i = 0; i < conditional.length; i++) {
            const variant = conditional[i];
            const cond = translateConditionToRust(variant.when).replace(/\bvalue\b/g, discriminatorRustField);
            const head = i === 0
              ? `${indent}let ${varName} = if ${cond} {`
              : `${indent}} else if ${cond} {`;
            lines.push(head);
            lines.push(`${indent}    ${wrapVariantDecode(variant)}`);
          }
          lines.push(`${indent}} else {`);
          if (fallback) {
            lines.push(`${indent}    ${wrapVariantDecode(fallback)}`);
          } else {
            lines.push(`${indent}    return Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("unknown discriminator value: {:?}", ${discriminatorRustField})));`);
          }
          lines.push(`${indent}};`);
        }
        break;
      }

      // Type reference - nested struct
      lines.push(...generateDecodeNestedStruct(field, varName, indent, schema));
      break;
    }
  }

  // Add const field validation - if the decoded value doesn't match the expected const,
  // return an error. This is critical for choice decoder try-each-variant to work.
  const fieldAny2 = field as any;
  if (fieldAny2.const != null) {
    const constVal = fieldAny2.const;
    const expectedType = field.type as string;

    if (expectedType === "string") {
      // String const validation - compare decoded string to expected value
      const rustStrLiteral = JSON.stringify(constVal);
      lines.push(`${indent}if ${varName} != ${rustStrLiteral} {`);
      lines.push(`${indent}    return Err(binschema_runtime::BinSchemaError::InvalidValue(format!("const string mismatch: expected ${constVal}, got {}", ${varName})));`);
      lines.push(`${indent}}`);
    } else if (expectedType === "array" && Array.isArray(constVal)) {
      const itemType = fieldAny2.items?.type as string | undefined;
      const suffixMap: Record<string, string> = {
        uint8: "u8", uint16: "u16", uint32: "u32", uint64: "u64",
        int8: "i8", int16: "i16", int32: "i32", int64: "i64",
        float32: "f32", float64: "f64",
      };
      const suffix = (itemType && suffixMap[itemType]) || "";
      const elems = constVal.map((v: any) =>
        itemType === "bool" ? (v ? "true" : "false") : `${v}${suffix}`
      ).join(", ");
      lines.push(`${indent}if ${varName}.as_slice() != &[${elems}] {`);
      lines.push(`${indent}    return Err(binschema_runtime::BinSchemaError::InvalidValue(format!("const array mismatch: expected {:?}, got {:?}", &[${elems}], &${varName})));`);
      lines.push(`${indent}}`);
    } else {
      // Generate appropriate literal suffix for the comparison
      let rustConstExpr: string;
      switch (expectedType) {
        case "uint8": rustConstExpr = `${constVal}u8`; break;
        case "uint16": rustConstExpr = `${constVal}u16`; break;
        case "uint32": rustConstExpr = `${constVal}u32`; break;
        case "uint64": rustConstExpr = `${constVal}u64`; break;
        case "int8": rustConstExpr = `${constVal}i8`; break;
        case "int16": rustConstExpr = `${constVal}i16`; break;
        case "int32": rustConstExpr = `${constVal}i32`; break;
        case "int64": rustConstExpr = `${constVal}i64`; break;
        default: rustConstExpr = `${constVal}`; break;
      }
      lines.push(`${indent}if ${varName} != ${rustConstExpr} {`);
      lines.push(`${indent}    return Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("expected ${constVal}, got {}", ${varName})));`);
      lines.push(`${indent}}`);
    }
  }

  return lines;
}

/**
 * Decode a field whose type is a reference to a user-defined type.
 *
 * Split out of the field-decode switch's `default:` arm so that arm could be
 * made exhaustive. A `default:` that means both "user type" and "built-in
 * keyword with no case" silently routes the second into type lookup, where it
 * becomes a confusing "unknown type" (or worse, a plausible-looking identifier
 * for a type that does not exist). See schema/field-types.ts.
 */
function generateDecodeTypeReferenceField(
  field: any,
  varName: string,
  indent: string,
  schema: BinarySchema,
): string[] {
  const lines: string[] = [];
  // Type reference - nested struct
  const typeName = toRustTypeName(field.type);
  const typeDef = schema.types[field.type as string];

  // Special case: the referenced type is a standalone discriminated_union
  // with a FIELD-based discriminator. The DU's own decode_with_decoder
  // can't run (it has no access to the parent's tag) — TS handles this by
  // inlining the dispatch at the call site, so we do the same. The sibling
  // discriminator field is already decoded into a local variable named
  // after the field; we match it against each variant's `when`.
  if (
    typeDef &&
    (typeDef as any).type === "discriminated_union" &&
    (typeDef as any).discriminator?.field
  ) {
    const duName = typeName;
    const discriminatorRustField = toRustFieldName((typeDef as any).discriminator.field);
    const variants = ((typeDef as any).variants ?? []) as any[];
    const fallback = variants.find((v) => !v.when);
    const conditional = variants.filter((v) => v.when);

    if (conditional.length === 0 && fallback) {
      // Single fallback — emit the single decode directly, wrapped.
      const vt = toRustTypeName(fallback.type);
      const vd = typeNeedsInputOutputSuffix(fallback.type, schema) ? `${vt}Output` : vt;
      lines.push(`${indent}let ${varName} = ${duName}::${vt}(${vd}::decode_with_decoder(decoder)?);`);
    } else {
      // if/else if chain on the parent's discriminator, then fallback or error.
      for (let i = 0; i < conditional.length; i++) {
        const variant = conditional[i];
        const vt = toRustTypeName(variant.type);
        const vd = typeNeedsInputOutputSuffix(variant.type, schema) ? `${vt}Output` : vt;
        const cond = translateConditionToRust(variant.when).replace(/\bvalue\b/g, discriminatorRustField);
        const head = i === 0
          ? `${indent}let ${varName} = if ${cond} {`
          : `${indent}} else if ${cond} {`;
        lines.push(head);
        lines.push(`${indent}    ${duName}::${vt}(${vd}::decode_with_decoder(decoder)?)`);
      }
      if (fallback) {
        const vt = toRustTypeName(fallback.type);
        const vd = typeNeedsInputOutputSuffix(fallback.type, schema) ? `${vt}Output` : vt;
        lines.push(`${indent}} else {`);
        lines.push(`${indent}    ${duName}::${vt}(${vd}::decode_with_decoder(decoder)?)`);
        lines.push(`${indent}};`);
      } else {
        lines.push(`${indent}} else {`);
        lines.push(`${indent}    return Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("unknown discriminator value: {:?}", ${discriminatorRustField})));`);
        lines.push(`${indent}};`);
      }
    }
    return lines;
  }

  const isComposite = typeDef && "sequence" in typeDef;
  const needsSplit = isComposite && typeNeedsInputOutputSplit(field.type, schema);
  const decodeName = needsSplit ? `${typeName}Output` : typeName;
  lines.push(`${indent}let ${varName} = ${decodeName}::decode_with_decoder(decoder)?;`);
  return lines;
}

/**
 * Generates decoding code for a field's inner value (used for conditional fields)
 * Uses a _inner suffix for the variable name to avoid conflicts
 */
function generateDecodeFieldInner(field: Field, defaultEndianness: string, indent: string, containingTypeName: string, schema: BinarySchema, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const varName = `${toRustFieldName(field.name)}_inner`;
  const endianness = (field as any).endianness || defaultEndianness;
  const rustEndianness = mapEndianness(endianness);
  const aligned = byteAligned === true;

  // field_id_delta: read wire delta, reconstruct absolute id via accumulator.
  if ((field as any).computed?.type === "field_id_delta") {
    lines.push(...generateDecodeFieldIdDelta(field, varName, rustEndianness, indent, aligned));
    return lines;
  }

  // User-defined type references resolve here so the switch below stays
  // exhaustive over the built-in keywords (see schema/field-types.ts).
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    return generateDecodeTypeReferenceField(field, varName, indent, schema);
  }

  switch (fieldType) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "float32":
    case "float64":
      lines.push(`${indent}let ${varName} = ${emitDecoderRead(field.type, rustEndianness, aligned)};`);
      break;
    case "bit": {
      const bitSize = (field as any).size || 1;
      const rustType = mapFieldToRustType(field);
      lines.push(`${indent}let ${varName} = decoder.read_bits(${bitSize})? as ${rustType};`);
      break;
    }
    case "int": {
      const bitSize = (field as any).size || 8;
      const rustType = mapFieldToRustType(field);
      lines.push(`${indent}let ${varName} = decoder.read_bits(${bitSize})? as ${rustType};`);
      break;
    }
    case "varlength": {
      const encoding = (field as any).encoding || "vlq";
      lines.push(emitRustVarlengthRead(indent, varName, encoding));
      break;
    }
    case "bitfield": {
      const subFields = (field as any).fields;
      if (subFields && Array.isArray(subFields) && subFields.length > 0 && containingTypeName) {
        const bitfieldStructName = `${containingTypeName}${toRustTypeName(field.name)}`;
        lines.push(`${indent}let ${varName} = ${bitfieldStructName}::decode(decoder)?;`);
      } else {
        const bitSize = (field as any).size || 8;
        const rustType = mapFieldToRustType(field);
        lines.push(`${indent}let ${varName} = decoder.read_bits(${bitSize})? as ${rustType};`);
      }
      break;
    }
    case "bool":
      lines.push(`${indent}let ${varName} = ${emitDecoderRead("uint8", rustEndianness, aligned)} != 0;`);
      break;
    case "bytes":
      lines.push(...generateDecodeArray({ ...field, type: "array", items: { type: "uint8" } } as any, varName, endianness, rustEndianness, indent, schema, containingTypeName, false, aligned));
      break;
    case "string":
      lines.push(...generateDecodeString(field as any, varName, endianness, indent, aligned));
      break;
    case "array":
      // In conditional fields, we don't have context - these arrays should have local field refs
      lines.push(...generateDecodeArray(field as any, varName, endianness, rustEndianness, indent, schema, containingTypeName, false, aligned));
      break;
    case "optional":
      lines.push(...generateDecodeOptional(field as any, varName, endianness, indent, schema));
      break;
    case "padding": {
      const alignTo2 = (field as any).align_to || 4;
      lines.push(`${indent}// Skip alignment padding to ${alignTo2}-byte boundary`);
      lines.push(`${indent}{`);
      lines.push(`${indent}    let current_pos = decoder.position();`);
      lines.push(`${indent}    let padding_bytes = (${alignTo2} - (current_pos % ${alignTo2})) % ${alignTo2};`);
      lines.push(`${indent}    decoder.seek(current_pos + padding_bytes)?;`);
      lines.push(`${indent}}`);
      break;
    }
    case "back_reference":
      lines.push(...generateDecodeBackReference(field as any, varName, endianness, indent, schema));
      break;
    case "choice": {
      // Inline choice type - generate the choice enum name from choices
      const innerChoices = (field as any).choices || [];
      if (innerChoices.length === 0) {
        throw new Error(`Inline choice field '${field.name}' has no choices`);
      }
      const innerChoiceEnumName = inlineEnumName(containingTypeName, field.name || "");
      lines.push(`${indent}let ${varName} = ${innerChoiceEnumName}::decode_with_decoder(decoder)?;`);
      break;
    }
    case "discriminated_union": {
      // Inline discriminated union - generate the union enum name from variants
      const innerVariants = (field as any).variants || [];
      if (innerVariants.length === 0) {
        throw new Error(`Inline discriminated union field '${field.name}' has no variants`);
      }
      const innerEnumName = inlineEnumName(containingTypeName, field.name || "");
      lines.push(`${indent}let ${varName} = ${innerEnumName}::decode_with_decoder(decoder)?;`);
      break;
    }
    case "compressed":
      // The full field decoder handles `compressed`; this conditional-field
      // variant never grew a case, and used to fall into the type-reference
      // default where it would look up a schema type named "compressed".
      throw new Error(
        "Rust generator does not support a conditional `compressed` field (only unconditional ones)",
      );

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Rust conditional field decoding");
  }

  return lines;
}

/**
 * Generates encoding code for back_reference field
 * Back references encode the target value directly (compression dictionary support would need context)
 */
function generateEncodeBackReference(field: any, fieldName: string, indent: string): string[] {
  const lines: string[] = [];
  // For encoding, we just encode the target value directly
  // Full compression dictionary support would require more complex state tracking
  lines.push(`${indent}// Encode back_reference target value`);
  lines.push(`${indent}${fieldName}.encode_into(encoder)?;`);
  return lines;
}

/**
 * Generates decoding code for back_reference field
 * Back references point to previously decoded data and require seekable streams
 */
function generateDecodeBackReference(field: any, varName: string, endianness: string, indent: string, schema: BinarySchema): string[] {
  const lines: string[] = [];
  const storage = field.storage || "uint16";
  const offsetMask = field.offset_mask || "0x3FFF";
  const offsetFrom = field.offset_from || "message_start";
  const targetType = field.target_type;
  const storageEndianness = field.endianness || endianness;
  const rustEndianness = mapEndianness(storageEndianness);

  // Get the Rust type name for the target type
  const targetRustTypeName = toRustTypeName(targetType);
  const targetTypeDef = schema.types[targetType];
  const targetIsComposite = targetTypeDef && "sequence" in targetTypeDef;
  const targetNeedsSplit = targetIsComposite && typeNeedsInputOutputSplit(targetType, schema);
  const targetDecodeName = targetNeedsSplit ? `${targetRustTypeName}Output` : targetRustTypeName;

  // Read the reference value
  lines.push(`${indent}// Read back_reference storage value (${storage})`);
  switch (storage) {
    case "uint8":
      lines.push(`${indent}let reference_value = decoder.read_uint8()?;`);
      break;
    case "uint16":
      lines.push(`${indent}let reference_value = decoder.read_uint16(Endianness::${rustEndianness})?;`);
      break;
    case "uint32":
      lines.push(`${indent}let reference_value = decoder.read_uint32(Endianness::${rustEndianness})?;`);
      break;
    default:
      lines.push(`${indent}let reference_value = decoder.read_uint16(Endianness::${rustEndianness})?;`);
  }

  lines.push(`${indent}let offset = (reference_value & ${offsetMask}) as usize;`);
  lines.push(``);
  lines.push(`${indent}// Save current position and seek to the referenced offset`);
  lines.push(`${indent}let saved_pos = decoder.position();`);

  if (offsetFrom === "current_position") {
    lines.push(`${indent}decoder.seek(saved_pos + offset)?;`);
  } else {
    // message_start
    lines.push(`${indent}decoder.seek(offset)?;`);
  }

  lines.push(``);
  lines.push(`${indent}// Decode the target type at the referenced position`);
  lines.push(`${indent}let ${varName} = ${targetDecodeName}::decode_with_decoder(decoder)?;`);
  lines.push(``);
  lines.push(`${indent}// Restore position`);
  lines.push(`${indent}decoder.seek(saved_pos)?;`);

  return lines;
}

/**
 * Generates decoding code for optional field
 */
/**
 * Decodes an optional whose inline value type is a primitive (see
 * INLINE_OPTIONAL_PRIMITIVE_TYPES): the value is read as the synthetic field.
 */
function generateDecodeOptionalInlinePrimitive(field: any, varName: string, endianness: string, indent: string, schema: BinarySchema): string[] {
  const presenceType = field.presence_type || "uint8";
  const lines: string[] = [];
  lines.push(presenceType === "bit" ? `${indent}let has_value = decoder.read_bits(1)? != 0;` : `${indent}let has_value = decoder.read_uint8()? != 0;`);
  lines.push(`${indent}let ${varName} = if has_value {`);
  // The synthetic field binds `${varName}` inside the branch; the outer binding
  // only exists after the `if`, so the shadowing is local to this branch.
  const syntheticField = inlineOptionalSyntheticField(field);
  lines.push(...generateDecodeField(syntheticField, endianness, `${indent}    `, "", schema));
  lines.push(`${indent}    Some(${varName})`);
  lines.push(`${indent}} else {`);
  lines.push(`${indent}    None`);
  lines.push(`${indent}};`);
  return lines;
}

function generateDecodeOptional(field: any, varName: string, endianness: string, indent: string, schema: BinarySchema): string[] {
  if (isInlinePrimitiveOptional(field.value_type)) {
    return generateDecodeOptionalInlinePrimitive(field, varName, endianness, indent, schema);
  }
  const lines: string[] = [];
  const rawValueType = field.value_type;
  // Support inline type objects: resolve to the effective type string
  const valueType = typeof rawValueType === "object" ? rawValueType.type : rawValueType;
  const presenceType = field.presence_type || "uint8";
  const rustEndianness = mapEndianness(endianness);

  if (presenceType === "bit") {
    lines.push(`${indent}let has_value = decoder.read_bits(1)? != 0;`);
  } else {
    lines.push(`${indent}let has_value = decoder.read_uint8()? != 0;`);
  }
  lines.push(`${indent}let ${varName} = if has_value {`);

  // Decode the value based on its type
  switch (valueType) {
    case "uint8":
      lines.push(`${indent}    Some(decoder.read_uint8()?)`);
      break;
    case "uint16":
      lines.push(`${indent}    Some(decoder.read_uint16(Endianness::${rustEndianness})?)`);
      break;
    case "uint32":
      lines.push(`${indent}    Some(decoder.read_uint32(Endianness::${rustEndianness})?)`);
      break;
    case "uint64":
      lines.push(`${indent}    Some(decoder.read_uint64(Endianness::${rustEndianness})?)`);
      break;
    case "int8":
      lines.push(`${indent}    Some(decoder.read_int8()?)`);
      break;
    case "int16":
      lines.push(`${indent}    Some(decoder.read_int16(Endianness::${rustEndianness})?)`);
      break;
    case "int32":
      lines.push(`${indent}    Some(decoder.read_int32(Endianness::${rustEndianness})?)`);
      break;
    case "int64":
      lines.push(`${indent}    Some(decoder.read_int64(Endianness::${rustEndianness})?)`);
      break;
    case "float32":
      lines.push(`${indent}    Some(decoder.read_float32(Endianness::${rustEndianness})?)`);
      break;
    case "float64":
      lines.push(`${indent}    Some(decoder.read_float64(Endianness::${rustEndianness})?)`);
      break;
    case "bool":
      lines.push(`${indent}    Some(decoder.read_uint8()? != 0)`);
      break;
    case "string":
      // For strings in optional, decode as null-terminated
      lines.push(`${indent}    let mut bytes = Vec::new();`);
      lines.push(`${indent}    loop {`);
      lines.push(`${indent}        let b = decoder.read_uint8()?;`);
      lines.push(`${indent}        if b == 0 { break; }`);
      lines.push(`${indent}        bytes.push(b);`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}    Some(std::string::String::from_utf8(bytes).map_err(|_| binschema_runtime::BinSchemaError::InvalidUtf8)?)`);
      break;
    case "bytes": {
      // For bytes in optional, inline the byte decoding based on kind.
      const kind = (typeof rawValueType === "object" ? rawValueType.kind : undefined) || "fixed";
      const innerInd = `${indent}    `;
      lines.push(`${innerInd}{`);
      if (kind === "fixed") {
        const length = (typeof rawValueType === "object" ? rawValueType.length : 0) || 0;
        lines.push(`${innerInd}    Some(decoder.read_bytes_vec(${length})?)`);
      } else if (kind === "length_prefixed") {
        const readLen = `${emitLengthPrefixRead(rawValueType, rustEndianness, false)} as usize`;
        lines.push(`${innerInd}    let len = ${readLen};`);
        // One bounds-checked read: the length is checked against the input
        // before anything is allocated.
        lines.push(`${innerInd}    Some(decoder.read_bytes_vec(len)?)`);
      } else if (kind === "null_terminated") {
        lines.push(`${innerInd}    let mut buf: Vec<u8> = Vec::new();`);
        lines.push(`${innerInd}    loop {`);
        lines.push(`${innerInd}        let b = decoder.read_byte()?;`);
        lines.push(`${innerInd}        if b == 0 { break; }`);
        lines.push(`${innerInd}        buf.push(b);`);
        lines.push(`${innerInd}    }`);
        lines.push(`${innerInd}    Some(buf)`);
      } else {
        // Unknown kind; fall back to empty vec to keep compilation
        lines.push(`${innerInd}    Some(Vec::<u8>::new())`);
      }
      lines.push(`${innerInd}}`);
      break;
    }
    default: {
      // Type reference - nested struct
      const typeName = toRustTypeName(valueType);
      // Check if the referenced type is composite (has sequence) or a type alias
      const typeDef = schema.types[valueType];
      const isComposite = typeDef && "sequence" in typeDef;
      // Use Output suffix only for composite types that need the split
      const needsSplit = isComposite && typeNeedsInputOutputSplit(valueType, schema);
      const decodeName = needsSplit ? `${typeName}Output` : typeName;
      lines.push(`${indent}    Some(${decodeName}::decode_with_decoder(decoder)?)`);
      break;
    }
  }

  lines.push(`${indent}} else {`);
  lines.push(`${indent}    None`);
  lines.push(`${indent}};`);

  return lines;
}

/**
 * Generates the Rust expression to convert a Vec<u8> of bytes into a String based on encoding.
 * UTF-8: String::from_utf8 (validates UTF-8)
 * Latin-1/ASCII: direct char mapping (each byte maps to its Unicode code point)
 */
function generateBytesToString(varName: string, bytesExpr: string, encoding: string, indent: string): string {
  if (encoding === "utf16") {
    // UTF-16: decode from u16 code units
    return `${indent}let ${varName} = std::string::String::from_utf16(&${bytesExpr}).map_err(|_| binschema_runtime::BinSchemaError::InvalidUtf8)?;`;
  }
  if (encoding === "latin1" || encoding === "ascii") {
    // Latin-1/ASCII: each byte maps directly to a Unicode code point (0x00-0xFF -> U+0000-U+00FF)
    // Use fully qualified std::string::String to avoid prefix_type_names rewriting
    return `${indent}let ${varName}: std::string::String = ${bytesExpr}.iter().map(|&b| b as char).collect();`;
  }
  // UTF-8: use standard conversion with validation
  return `${indent}let ${varName} = std::string::String::from_utf8(${bytesExpr}).map_err(|_| binschema_runtime::BinSchemaError::InvalidUtf8)?;`;
}

/**
 * Generates decoding code for string field
 */
function generateDecodeString(field: any, varName: string, endianness: string, indent: string, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const rustEndianness = mapEndianness(endianness);
  const encoding = field.encoding || "utf8";
  const aligned = byteAligned === true;

  // UTF-16: read code units (u16), then decode to string
  if (encoding === "utf16") {
    const stringEndianness = field.endianness || endianness;
    const stringRustEndianness = mapEndianness(stringEndianness);

    switch (kind) {
      case "length_prefixed": {
        // Read byte count, then read code_units = byte_count / 2
        lines.push(`${indent}let byte_length = ${emitLengthPrefixRead(field, rustEndianness, aligned)} as usize;`);
        lines.push(`${indent}let num_units = byte_length / 2;`);
        lines.push(`${indent}let mut code_units = Vec::with_capacity(decoder.capacity_hint(num_units));`);
        lines.push(`${indent}for _ in 0..num_units {`);
        lines.push(`${indent}    code_units.push(${emitDecoderRead("uint16", stringRustEndianness, aligned)});`);
        lines.push(`${indent}}`);
        lines.push(generateBytesToString(varName, "code_units", encoding, indent));
        break;
      }
      case "null_terminated": {
        lines.push(`${indent}let mut code_units = Vec::new();`);
        lines.push(`${indent}loop {`);
        lines.push(`${indent}    let cu = ${emitDecoderRead("uint16", stringRustEndianness, aligned)};`);
        lines.push(`${indent}    if cu == 0 {`);
        lines.push(`${indent}        break;`);
        lines.push(`${indent}    }`);
        lines.push(`${indent}    code_units.push(cu);`);
        lines.push(`${indent}}`);
        lines.push(generateBytesToString(varName, "code_units", encoding, indent));
        break;
      }
      case "fixed": {
        const length = field.length || 0;
        const numUnits = Math.floor(length / 2);
        lines.push(`${indent}let mut code_units = Vec::with_capacity(${numUnits});`);
        lines.push(`${indent}for i in 0..${numUnits}usize {`);
        lines.push(`${indent}    let cu = ${emitDecoderRead("uint16", stringRustEndianness, aligned)};`);
        lines.push(`${indent}    if cu == 0 {`);
        // Read remaining padding code units
        lines.push(`${indent}        for _ in (i + 1)..${numUnits} {`);
        lines.push(`${indent}            let _ = ${emitDecoderRead("uint16", stringRustEndianness, aligned)};`);
        lines.push(`${indent}        }`);
        lines.push(`${indent}        break;`);
        lines.push(`${indent}    }`);
        lines.push(`${indent}    code_units.push(cu);`);
        lines.push(`${indent}}`);
        lines.push(generateBytesToString(varName, "code_units", encoding, indent));
        break;
      }
      case "field_referenced": {
        const lengthField = field.length_field;
        const lengthFieldRust = toRustFieldName(lengthField);
        lines.push(`${indent}let num_units = ${lengthFieldRust} as usize / 2;`);
        lines.push(`${indent}let mut code_units = Vec::with_capacity(decoder.capacity_hint(num_units));`);
        lines.push(`${indent}for _ in 0..num_units {`);
        lines.push(`${indent}    code_units.push(${emitDecoderRead("uint16", stringRustEndianness, aligned)});`);
        lines.push(`${indent}}`);
        lines.push(generateBytesToString(varName, "code_units", encoding, indent));
        break;
      }
      default:
        throw new Error(`Unknown string kind: ${kind}`);
    }
    return lines;
  }

  switch (kind) {
    case "length_prefixed": {
      // Read length prefix
      lines.push(`${indent}let length = ${emitLengthPrefixRead(field, rustEndianness, aligned)} as usize;`);
      // Read bytes (bulk read)
      lines.push(`${indent}let bytes = decoder.read_bytes_vec(length)?;`);
      lines.push(generateBytesToString(varName, "bytes", encoding, indent));
      break;
    }

    case "null_terminated": {
      const readByteExpr = aligned ? "decoder.read_byte()?" : "decoder.read_uint8()?";
      lines.push(`${indent}let mut bytes = Vec::new();`);
      lines.push(`${indent}loop {`);
      lines.push(`${indent}    let b = ${readByteExpr};`);
      lines.push(`${indent}    if b == 0 {`);
      lines.push(`${indent}        break;`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}    bytes.push(b);`);
      lines.push(`${indent}}`);
      lines.push(generateBytesToString(varName, "bytes", encoding, indent));
      break;
    }

    case "fixed": {
      const length = field.length || 0;
      // Bulk read, then filter null bytes
      lines.push(`${indent}let raw_bytes = decoder.read_bytes_vec(${length})?;`);
      lines.push(`${indent}let bytes: Vec<u8> = raw_bytes.into_iter().filter(|&b| b != 0).collect();`);
      lines.push(generateBytesToString(varName, "bytes", encoding, indent));
      break;
    }

    case "field_referenced": {
      // Length is determined by another field that was already decoded
      const lengthField = field.length_field;
      const lengthFieldRust = toRustFieldName(lengthField);
      lines.push(`${indent}let bytes = decoder.read_bytes_vec(${lengthFieldRust} as usize)?;`);
      lines.push(generateBytesToString(varName, "bytes", encoding, indent));
      break;
    }

    default:
      throw new Error(`Unknown string kind: ${kind}`);
  }

  return lines;
}

/**
 * Generates decoding code for array field
 * @param containingTypeName - The name of the type containing this field (for context checking)
 * @param hasContext - Whether the decode function has access to a context parameter
 */
function generateDecodeArray(field: any, varName: string, endianness: string, rustEndianness: string, indent: string, schema: BinarySchema, containingTypeName?: string, hasContext?: boolean, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const items = field.items;

  if (!items) {
    throw new Error(`Array field ${field.name} missing items definition`);
  }

  // Add array field's name to items so inline enum names resolve correctly
  const itemsWithName = { ...items, name: field.name };
  const itemType = mapFieldToRustType(itemsWithName, schema, containingTypeName);

  const aligned = byteAligned === true;

  // Delta transform: loop-local i64 running accumulator. Each wire value is a
  // delta; the decoded element is the running sum (absolute). The validator
  // restricts delta to numeric/varlength items, so this never collides with the
  // nested-array / choice item paths.
  const isDeltaTransform = (field as any).transform === "delta";
  if (isDeltaTransform) {
    lines.push(`${indent}let mut item_delta_run: i64 = 0;`);
  }

  // A byte-aligned run of plain bytes with a known count is one bounds-checked
  // read_bytes_vec instead of a push per byte. It also checks the count against
  // the input before allocating anything. Delta-transformed bytes still need
  // the per-item running sum.
  const bulkBytes = items.type === "uint8" && aligned && !isDeltaTransform;
  const readBulkBytes = (count: string): string[] => [
    `${indent}let ${varName} = decoder.read_bytes_vec(${count})?;`,
  ];

  // Counts read from the input are untrusted, so reservations go through
  // capacityHint, which caps them at the bytes left in the input and, for
  // items of two bytes or more, at how many items those bytes could hold.
  if (kind === "length_prefixed") {
    lines.push(`${indent}let length = ${emitLengthPrefixRead(field, rustEndianness, aligned)} as usize;`);
    if (bulkBytes) {
      return [...lines, ...readBulkBytes("length")];
    }
    lines.push(`${indent}let mut ${varName} = Vec::with_capacity(${capacityHint("length", items, schema)});`);
    lines.push(`${indent}for _ in 0..length {`);
  } else if (kind === "field_referenced") {
    const lengthField = field.length_field;

    // Check if the length field is local to the current type. `_root.X` is by
    // definition non-local — it walks up to the root struct.
    let fieldIsLocal = true;
    const isRootRef = typeof lengthField === "string" && lengthField.startsWith("_root.");
    if (containingTypeName && schema) {
      const localFields = getTypeFieldNames(containingTypeName, schema);
      const firstPart = lengthField.split('.')[0];
      fieldIsLocal = !isRootRef && localFields.has(firstPart);
    }

    if (fieldIsLocal) {
      // Field is local - access directly. Safe to compute the Rust identifier
      // here because _root references take the parent-context branch below.
      const lengthFieldRust = toRustFieldName(lengthField);
      if (bulkBytes) {
        return [...lines, ...readBulkBytes(`${lengthFieldRust} as usize`)];
      }
      lines.push(`${indent}let mut ${varName} = Vec::with_capacity(${capacityHint(`${lengthFieldRust} as usize`, items, schema)});`);
      lines.push(`${indent}for _ in 0..${lengthFieldRust} {`);
    } else {
      // Field is in parent context - look it up from ctx. Strip the `_root.`
      // prefix when present so the lookup key is just the leaf field name; the
      // root struct's instance dispatcher inserts its own scalar fields under
      // those bare names.
      const ctxKey = isRootRef ? lengthField.slice("_root.".length) : lengthField;
      lines.push(`${indent}// Length field "${lengthField}" is from parent context`);
      lines.push(`${indent}let ${varName}_length = ctx`);
      lines.push(`${indent}    .and_then(|c| c.get("${ctxKey}"))`);
      lines.push(`${indent}    .copied()`);
      lines.push(`${indent}    .ok_or_else(|| binschema_runtime::BinSchemaError::ContextMissing("${ctxKey}".to_string()))? as usize;`);
      if (bulkBytes) {
        return [...lines, ...readBulkBytes(`${varName}_length`)];
      }
      lines.push(`${indent}let mut ${varName} = Vec::with_capacity(${capacityHint(`${varName}_length`, items, schema)});`);
      lines.push(`${indent}for _ in 0..${varName}_length {`);
    }
  } else if (kind === "fixed") {
    const length = field.length || 0;
    if (bulkBytes) {
      return [...lines, ...readBulkBytes(`${length}`)];
    }
    // The length is a schema constant, not input, so it is reserved as is.
    lines.push(`${indent}let mut ${varName} = Vec::with_capacity(${length});`);
    lines.push(`${indent}for _ in 0..${length} {`);
  } else if (kind === "null_terminated") {
    // For null-terminated arrays, we need to check for null terminator BEFORE pushing
    const itemType2 = items.type;

    if (itemType2 === "uint8") {
      // Optimized path for byte arrays (like c_string)
      // Read byte, check if 0, break if so, push if not
      const readByteExpr = aligned ? "decoder.read_byte()?" : "decoder.read_uint8()?";
      lines.push(`${indent}let mut ${varName}: Vec<u8> = Vec::new();`);
      lines.push(`${indent}loop {`);
      lines.push(`${indent}    let byte = ${readByteExpr};`);
      lines.push(`${indent}    if byte == 0 { break; }`);
      lines.push(`${indent}    ${varName}.push(byte);`);
      lines.push(`${indent}}`);
      return lines; // Complete - don't go through the generic item decode path
    }

    // For other item types, peek at first byte to check for null terminator before decoding
    const consumeNullExpr = aligned ? "decoder.read_byte()?;" : "decoder.read_uint8()?;";
    lines.push(`${indent}let mut ${varName}: Vec<${itemType}> = Vec::new();`);
    lines.push(`${indent}loop {`);
    lines.push(`${indent}    // Check for null terminator before decoding item`);
    lines.push(`${indent}    if decoder.peek_uint8()? == 0 {`);
    lines.push(`${indent}        ${consumeNullExpr} // Consume the null byte`);
    lines.push(`${indent}        break;`);
    lines.push(`${indent}    }`);
  } else if (kind === "byte_length_prefixed") {
    // Read length in bytes, then decode items until we've consumed that many bytes
    lines.push(`${indent}let byte_length = ${emitLengthPrefixRead(field, rustEndianness, aligned)} as usize;`);
    lines.push(`${indent}let start_pos = decoder.position();`);
    lines.push(`${indent}let mut ${varName}: Vec<${itemType}> = Vec::new();`);
    lines.push(`${indent}while decoder.position() < start_pos + byte_length {`);
  } else if (kind === "length_prefixed_items") {
    // Each item has a length prefix
    lines.push(`${indent}let count = ${emitLengthPrefixRead(field, rustEndianness, aligned)} as usize;`);
    lines.push(`${indent}let mut ${varName} = Vec::with_capacity(decoder.capacity_hint(count));`);
    lines.push(`${indent}for _ in 0..count {`);
  } else if (kind === "computed_count") {
    // Count is computed from another expression, evaluated in i64 so that
    // `max - min + 1` over uint8 fields does not wrap at the field width.
    const countExpr = field.count_expr || "0";
    lines.push(`${indent}let count = usize::try_from(${widenCountExpr(countExpr)}).map_err(|_| binschema_runtime::BinSchemaError::InvalidValue("computed count is negative".to_string()))?;`);
    lines.push(`${indent}let mut ${varName} = Vec::with_capacity(${capacityHint("count", items, schema)});`);
    lines.push(`${indent}for _ in 0..count {`);
  } else if (kind === "packed_count") {
    // Thrift packed collection header: high nibble is the count (low nibble is
    // the element type tag, ignored on decode); 0xF high nibble escapes to a
    // following unsigned LEB128 count.
    const readHeader = aligned ? "decoder.read_byte()?" : "decoder.read_uint8()?";
    lines.push(`${indent}let packed_header = ${readHeader};`);
    lines.push(`${indent}let count = if ((packed_header >> 4) & 0x0F) == 0x0F {`);
    lines.push(`${indent}    decoder.read_varlength("leb128")? as usize`);
    lines.push(`${indent}} else {`);
    lines.push(`${indent}    ((packed_header >> 4) & 0x0F) as usize`);
    lines.push(`${indent}};`);
    lines.push(`${indent}let mut ${varName} = Vec::with_capacity(${capacityHint("count", items, schema)});`);
    lines.push(`${indent}for _ in 0..count {`);
  } else if (kind === "signature_terminated") {
    // Read until a specific signature value is encountered by peeking ahead
    const terminatorValue = field.terminator_value;
    const terminatorType = field.terminator_type || "uint32";
    const terminatorEndianness = field.terminator_endianness || endianness;
    const terminatorRustEndianness = mapEndianness(terminatorEndianness);

    if (terminatorValue === undefined || terminatorValue === null) {
      throw new Error(`signature_terminated array '${field.name}' requires terminator_value`);
    }

    lines.push(`${indent}let mut ${varName}: Vec<${itemType}> = Vec::new();`);
    lines.push(`${indent}loop {`);

    // Format the terminator value with proper Rust type suffix
    let rustTermValue: string;
    switch (terminatorType) {
      case "uint8":
        rustTermValue = `${terminatorValue}u8`;
        lines.push(`${indent}    if decoder.peek_uint8()? == ${rustTermValue} { break; }`);
        break;
      case "uint16":
        rustTermValue = `${terminatorValue}u16`;
        lines.push(`${indent}    if decoder.peek_uint16(Endianness::${terminatorRustEndianness})? == ${rustTermValue} { break; }`);
        break;
      case "uint32":
        rustTermValue = `${terminatorValue}u32`;
        lines.push(`${indent}    if decoder.peek_uint32(Endianness::${terminatorRustEndianness})? == ${rustTermValue} { break; }`);
        break;
      default:
        throw new Error(`Unsupported terminator type: ${terminatorType}`);
    }
  } else if (kind === "variant_terminated") {
    // Read until a specific variant is encountered
    lines.push(`${indent}let mut ${varName}: Vec<${itemType}> = Vec::new();`);
    lines.push(`${indent}loop {`);
    // The termination check will happen after decoding the item
  } else if (kind === "eof_terminated") {
    // Read items until end of stream
    lines.push(`${indent}let mut ${varName}: Vec<${itemType}> = Vec::new();`);
    lines.push(`${indent}while decoder.position() < decoder.bytes_len() {`);
  } else {
    throw new Error(`Unknown array kind: ${kind}`);
  }

  // For length_prefixed_items, read item length prefix before decoding each item
  if (kind === "length_prefixed_items" && field.item_length_type) {
    const itemLengthType = field.item_length_type;
    lines.push(`${indent}    let _item_length = ${emitDecoderRead(itemLengthType, rustEndianness, aligned)} as usize;`);
  }

  // Decode item
  const itemLines = generateDecodeArrayItem(items, endianness, rustEndianness, `${indent}    `, schema, containingTypeName, field.name, byteAligned);
  lines.push(...itemLines);
  if (isDeltaTransform) {
    // The decoded value is a delta; reconstruct the absolute via a running i64
    // sum, then cast back to the item's Rust type.
    lines.push(`${indent}    item_delta_run += item as i64;`);
    lines.push(`${indent}    ${varName}.push(item_delta_run as ${itemType});`);
  } else {
    lines.push(`${indent}    ${varName}.push(item);`);
  }

  // For variant_terminated arrays, check if the decoded item is a terminal variant and break
  if (kind === "variant_terminated" && field.terminal_variants && Array.isArray(field.terminal_variants)) {
    const terminalVariants = field.terminal_variants as string[];
    const itemTypeName = items.type;
    // The item type should be a discriminated union - get its prefixed enum name
    // We need to match on the last pushed item
    const lastItem = `${varName}[${varName}.len() - 1]`;
    lines.push(`${indent}    // Check if item is a terminal variant`);
    lines.push(`${indent}    match &${lastItem} {`);
    for (const tv of terminalVariants) {
      const rustVariantName = toRustTypeName(tv);
      lines.push(`${indent}        ${itemTypeName}::${rustVariantName}(_) => break,`);
    }
    lines.push(`${indent}        _ => {}`);
    lines.push(`${indent}    }`);
  }

  // For null_terminated arrays with terminal_variants, also check if the decoded item is a terminal
  // variant and break (the null byte check at the start of the loop handles the normal case, but
  // terminal variants like LabelPointer end the array without a null byte)
  if (kind === "null_terminated" && field.terminal_variants && Array.isArray(field.terminal_variants)) {
    const terminalVariants = field.terminal_variants as string[];
    const itemTypeName = items.type;
    const lastItem = `${varName}[${varName}.len() - 1]`;
    lines.push(`${indent}    // Check if item is a terminal variant (ends array without null byte)`);
    lines.push(`${indent}    match &${lastItem} {`);
    for (const tv of terminalVariants) {
      const rustVariantName = toRustTypeName(tv);
      lines.push(`${indent}        ${itemTypeName}::${rustVariantName}(_) => break,`);
    }
    lines.push(`${indent}        _ => {}`);
    lines.push(`${indent}    }`);
  }

  lines.push(`${indent}}`);

  return lines;
}

/**
 * Generates decoding code for a single array item
 */
function generateDecodeArrayItem(items: any, endianness: string, rustEndianness: string, indent: string, schema: BinarySchema, containingTypeName?: string, arrayFieldName?: string, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const aligned = byteAligned === true;

  switch (items.type) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "float32":
    case "float64":
      lines.push(`${indent}let item = ${emitDecoderRead(items.type, rustEndianness, aligned)};`);
      break;
    case "bool":
      // Wire format: single byte; non-zero = true.
      lines.push(`${indent}let item = decoder.read_uint8()? != 0;`);
      break;
    case "bit":
    case "int": {
      const bitSize = items.size || 1;
      const rustType = mapFieldToRustType(items);
      lines.push(`${indent}let item = decoder.read_bits(${bitSize})? as ${rustType};`);
      break;
    }
    case "varlength": {
      // Variable-length integer item: signed encodings dispatch to the i64
      // signed reader, unsigned to the u64 reader.
      const encoding = (items as any).encoding || "der";
      lines.push(emitRustVarlengthRead(indent, "item", encoding));
      break;
    }
    case "choice": {
      // Choice type - use generated enum name
      const enumName = inlineEnumName(containingTypeName || "", arrayFieldName || "");
      lines.push(`${indent}let item = ${enumName}::decode_with_decoder(decoder)?;`);
      break;
    }
    case "discriminated_union": {
      // Discriminated union - use generated enum name
      const enumName = inlineEnumName(containingTypeName || "", arrayFieldName || "");
      lines.push(`${indent}let item = ${enumName}::decode_with_decoder(decoder)?;`);
      break;
    }
    case "string": {
      // Inline string decoding for array items
      const kind = items.kind;
      const readByteExpr = aligned ? "decoder.read_byte()?" : "decoder.read_uint8()?";
      switch (kind) {
        case "length_prefixed": {
          lines.push(`${indent}let str_len = ${emitLengthPrefixRead(items, rustEndianness, aligned)} as usize;`);
          lines.push(`${indent}let str_bytes = decoder.read_bytes_vec(str_len)?;`);
          lines.push(`${indent}let item = std::string::String::from_utf8(str_bytes).map_err(|_| binschema_runtime::BinSchemaError::InvalidUtf8)?;`);
          break;
        }
        case "null_terminated":
          lines.push(`${indent}let mut str_bytes = Vec::new();`);
          lines.push(`${indent}loop {`);
          lines.push(`${indent}    let b = ${readByteExpr};`);
          lines.push(`${indent}    if b == 0 { break; }`);
          lines.push(`${indent}    str_bytes.push(b);`);
          lines.push(`${indent}}`);
          lines.push(`${indent}let item = std::string::String::from_utf8(str_bytes).map_err(|_| binschema_runtime::BinSchemaError::InvalidUtf8)?;`);
          break;
        case "fixed": {
          const length = items.length || 0;
          lines.push(`${indent}let raw_bytes = decoder.read_bytes_vec(${length})?;`);
          lines.push(`${indent}let str_bytes: Vec<u8> = raw_bytes.into_iter().filter(|&b| b != 0).collect();`);
          lines.push(`${indent}let item = std::string::String::from_utf8(str_bytes).map_err(|_| binschema_runtime::BinSchemaError::InvalidUtf8)?;`);
          break;
        }
        default:
          // Default to null-terminated for unknown string kinds
          lines.push(`${indent}let mut str_bytes = Vec::new();`);
          lines.push(`${indent}loop {`);
          lines.push(`${indent}    let b = ${readByteExpr};`);
          lines.push(`${indent}    if b == 0 { break; }`);
          lines.push(`${indent}    str_bytes.push(b);`);
          lines.push(`${indent}}`);
          lines.push(`${indent}let item = std::string::String::from_utf8(str_bytes).map_err(|_| binschema_runtime::BinSchemaError::InvalidUtf8)?;`);
          break;
      }
      break;
    }
    case "array": {
      // Nested array - inline decoding
      const innerItems = items.items;
      const innerKind = items.kind;
      // Read length prefix if length_prefixed
      if (innerKind === "length_prefixed") {
        lines.push(`${indent}let inner_len = ${emitLengthPrefixRead(items, rustEndianness, aligned)} as usize;`);
      } else {
        // For fixed arrays, use the length directly
        const fixedLen = items.length || 0;
        lines.push(`${indent}let inner_len = ${fixedLen};`);
      }

      // Decode inner items
      lines.push(`${indent}let mut item = Vec::with_capacity(decoder.capacity_hint(inner_len));`);
      lines.push(`${indent}for _ in 0..inner_len {`);
      const innerLines = generateDecodeArrayItem(innerItems, endianness, rustEndianness, `${indent}    `, schema, containingTypeName, arrayFieldName, byteAligned);
      // Rename 'item' to 'inner_item' in the inner lines to avoid shadowing
      for (const line of innerLines) {
        lines.push(line.replace(/let item = /, 'let inner_item = '));
      }
      lines.push(`${indent}    item.push(inner_item);`);
      lines.push(`${indent}}`);
      break;
    }
    default:
      // Type reference - nested struct
      const typeName = toRustTypeName(items.type);
      // Check if the referenced type is composite (has sequence) or a type alias
      const typeDef = schema.types[items.type];
      const isComposite = typeDef && "sequence" in typeDef;
      // Use Output suffix only for composite types that need the split
      const needsSplit = isComposite && typeNeedsInputOutputSplit(items.type, schema);
      const decodeName = needsSplit ? `${typeName}Output` : typeName;
      lines.push(`${indent}let item = ${decodeName}::decode_with_decoder(decoder)?;`);
      break;
  }

  return lines;
}

/**
 * Generates decoding code for nested struct
 * Uses Output suffix only for composite types that need the Input/Output split
 */
function generateDecodeNestedStruct(field: Field, varName: string, indent: string, schema: BinarySchema): string[] {
  const lines: string[] = [];
  const typeName = toRustTypeName(field.type);

  // Check if the referenced type is composite (has sequence) or a type alias
  const typeDef = schema.types[field.type];
  const isComposite = typeDef && "sequence" in typeDef;

  // Use Output suffix only for composite types that need the split
  const needsSplit = isComposite && typeNeedsInputOutputSplit(field.type, schema);
  const decodeName = needsSplit ? `${typeName}Output` : typeName;
  lines.push(`${indent}let ${varName} = ${decodeName}::decode_with_decoder(decoder)?;`);

  return lines;
}

/**
 * Maps a field to its Rust type for Input structs
 * Composite types get Input suffix, type aliases stay as-is
 */
function mapFieldToRustTypeForInput(field: Field, schema: BinarySchema, containingTypeName?: string): string {
  // User-defined type references resolve before the switch; see the note in
  // mapFieldToRustType.
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    // Type reference - check if composite or type alias
    const typeName = toRustTypeName(fieldType);
    const isComposite = isCompositeType(fieldType, schema);
    // Only use Input suffix if the type needs the Input/Output split
    const needsSplit = isComposite && typeNeedsInputOutputSplit(fieldType, schema);
    return needsSplit ? `${typeName}Input` : typeName;
  }

  // Handle primitive types first
  switch (fieldType) {
    case "uint8": return "u8";
    case "uint16": return "u16";
    case "uint32": return "u32";
    case "uint64": return "u64";
    case "int8": return "i8";
    case "int16": return "i16";
    case "int32": return "i32";
    case "int64": return "i64";
    case "float32": return "f32";
    case "float64": return "f64";
    case "bool": return "bool";
    case "bytes": return "Vec<u8>";
    case "varlength": return isSignedVarlengthEncoding((field as any).encoding) ? "i64" : "u64";
    case "string": return "std::string::String";
    case "bit": {
      const size = (field as any).size || 1;
      if (size <= 8) return "u8";
      if (size <= 16) return "u16";
      if (size <= 32) return "u32";
      return "u64";
    }
    case "bitfield": {
      // Bitfields without sub-fields are packed integers
      const size = (field as any).size || 8;
      if (size <= 8) return "u8";
      if (size <= 16) return "u16";
      if (size <= 32) return "u32";
      return "u64";
    }
    case "array": {
      const items = (field as any).items;
      if (!items) {
        throw new Error(`Array field ${field.name || 'unknown'} missing items definition`);
      }
      // Give items the array field's name so choice/union items get the right enum name
      const itemsWithName = { ...items, name: field.name };
      const itemsType = mapFieldToRustTypeForInput(itemsWithName, schema, containingTypeName);
      return `Vec<${itemsType}>`;
    }
    case "choice": {
      // Choice type - enum name from parent type + field name
      const choices = (field as any).choices || [];
      if (choices.length === 0) {
        throw new Error(`Choice field has no choices`);
      }
      return inlineEnumName(containingTypeName || "", field.name || "");
    }
    case "discriminated_union": {
      // Discriminated union - enum name from parent type + field name
      const variants = (field as any).variants || [];
      if (variants.length === 0) {
        throw new Error(`Discriminated union field has no variants`);
      }
      return inlineEnumName(containingTypeName || "", field.name || "");
    }
    case "optional": {
      const rawVt = (field as any).value_type;
      if (!rawVt) {
        throw new Error(`Optional field ${field.name} missing value_type`);
      }
      if (typeof rawVt === "object") {
        // Inline type object — map directly to Rust type
        const innerType = mapPrimitiveToRustType(rawVt.type);
        return `Option<${innerType}>`;
      }
      // Check if the value type is composite (including through type aliases)
      const optIsComposite = isCompositeType(rawVt, schema);
      const rustTypeName = toRustTypeName(rawVt);
      // Only use Input suffix if the type actually needs the Input/Output split
      const optNeedsSplit = optIsComposite && typeNeedsInputOutputSplit(rawVt, schema);
      const valueType = optNeedsSplit ? `${rustTypeName}Input` : (optIsComposite ? rustTypeName : mapPrimitiveToRustType(rawVt));
      return `Option<${valueType}>`;
    }
    case "back_reference": {
      // Back reference - use the target type (with Input suffix only if it needs the split)
      const targetType = (field as any).target_type;
      if (!targetType) {
        throw new Error(`back_reference field ${field.name} missing target_type`);
      }
      const typeName = toRustTypeName(targetType);
      const backRefIsComposite = isCompositeType(targetType, schema);
      const backRefNeedsSplit = backRefIsComposite && typeNeedsInputOutputSplit(targetType, schema);
      return backRefNeedsSplit ? `${typeName}Input` : typeName;
    }
    case "compressed": {
      // Compressed region: the input is the inner type (Input flavour if split).
      const vt = (field as any).value_type;
      const typeName = toRustTypeName(vt);
      const isComposite = isCompositeType(vt, schema);
      const needsSplit = isComposite && typeNeedsInputOutputSplit(vt, schema);
      return needsSplit ? `${typeName}Input` : (isComposite ? typeName : mapPrimitiveToRustType(vt));
    }
    case "int": {
      // Arbitrary-width *signed* integer — the signed counterpart of `bit`.
      // Mirrors mapFieldToRustType so the Input and Output structs agree.
      const intSize = (field as any).size || 8;
      if (intSize <= 8) return "i8";
      if (intSize <= 16) return "i16";
      if (intSize <= 32) return "i32";
      return "i64";
    }
    case "padding":
      // Structural: no value, filtered out before the Input struct is emitted.
      throw new Error(
        "mapFieldToRustTypeForInput: alignment padding has no Rust type and must be filtered out by the caller",
      );
    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Rust Input type mapping");
  }
}

/**
 * Checks if a type is composite (has sequence) or is a type alias to a composite type.
 * Follows type alias chains to determine if the ultimate type is composite.
 */
function isCompositeType(typeName: string, schema: BinarySchema): boolean {
  const visited = new Set<string>();
  let currentType = typeName;

  while (currentType && !visited.has(currentType)) {
    visited.add(currentType);
    const typeDef = schema.types[currentType];

    if (!typeDef) {
      // Not defined in schema - must be a primitive
      return false;
    }

    if (isEnumType(typeDef)) {
      // Enum types are not composite
      return false;
    }

    if ("sequence" in typeDef) {
      // Direct composite type with sequence
      return true;
    }

    if ("type" in typeDef && typeof typeDef.type === "string") {
      // Type alias - follow the reference
      currentType = typeDef.type;
    } else {
      // Not a type alias, not a sequence - not composite
      return false;
    }
  }

  return false;
}

/**
 * Gets the Rust type for an instance field.
 * Instance fields can be simple type references or inline discriminated unions
 * (whose enum is named after the parent type and the instance).
 */
function getInstanceFieldRustType(instance: any, schema: BinarySchema, parentTypeName: string): string {
  const instanceType = instance.type;

  if (typeof instanceType === "object") {
    return inlineEnumName(parentTypeName, instance.name);
  }

  // Named type reference
  const rustName = toRustTypeName(instanceType);
  const typeDef = schema.types[instanceType];
  if (!typeDef) {
    // Unknown type - assume it needs Output suffix for safety
    return `${rustName}Output`;
  }

  if ("sequence" in typeDef) {
    const needsSplit = typeNeedsInputOutputSplit(instanceType, schema);
    return needsSplit ? `${rustName}Output` : rustName;
  } else if ("variants" in typeDef) {
    // Discriminated union - these are enums
    return rustName;
  } else if ("type" in typeDef) {
    // Type alias
    return rustName;
  }

  return rustName;
}

/**
 * Maps a field to its Rust type
 * The schema parameter is optional - when provided, composite types get Output suffix
 */
function mapFieldToRustType(field: Field, schema?: BinarySchema, containingTypeName?: string): string {
  // User-defined type references resolve before the switch so the switch stays
  // exhaustive over the built-in keywords (see schema/field-types.ts): sharing
  // a `default:` between "user type" and "keyword I forgot" hides the second.
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    // Type reference (nested struct or type alias)
    const typeName = toRustTypeName(fieldType);
    if (schema) {
      const typeDef = schema.types[fieldType];
      const isComposite = typeDef && "sequence" in typeDef;
      // Use Output suffix only for composite types that need the Input/Output split
      const needsSplit = isComposite && typeNeedsInputOutputSplit(fieldType, schema);
      return needsSplit ? `${typeName}Output` : typeName;
    }
    return typeName;
  }

  switch (fieldType) {
    case "uint8":
      return "u8";
    case "uint16":
      return "u16";
    case "uint32":
      return "u32";
    case "uint64":
      return "u64";
    case "int8":
      return "i8";
    case "int16":
      return "i16";
    case "int32":
      return "i32";
    case "int64":
      return "i64";
    case "float32":
      return "f32";
    case "float64":
      return "f64";
    case "bool":
      return "bool";
    case "bytes":
      return "Vec<u8>";
    case "varlength":
      // Signed encodings decode to i64; unsigned encodings to u64.
      return isSignedVarlengthEncoding((field as any).encoding) ? "i64" : "u64";
    case "bitfield": {
      // Bitfields without sub-fields are packed integers - use appropriate size
      // Note: Bitfields WITH sub-fields are handled specially in generateStruct
      const size = (field as any).size || 8;
      if (size <= 8) return "u8";
      if (size <= 16) return "u16";
      if (size <= 32) return "u32";
      return "u64";
    }
    case "string":
      return "std::string::String";
    case "bit": {
      const size = (field as any).size || 1;
      if (size <= 8) return "u8";
      if (size <= 16) return "u16";
      if (size <= 32) return "u32";
      return "u64";
    }
    case "int": {
      const intSize = (field as any).size || 8;
      if (intSize <= 8) return "i8";
      if (intSize <= 16) return "i16";
      if (intSize <= 32) return "i32";
      return "i64";
    }
    case "array": {
      const items = (field as any).items;
      // Give items the array field's name so choice/union items get the right enum name
      const itemsWithName = { ...items, name: field.name };
      const itemsType = mapFieldToRustType(itemsWithName, schema, containingTypeName);
      return `Vec<${itemsType}>`;
    }
    case "choice": {
      // Choice type - enum name from parent type + field name
      const choices = (field as any).choices || [];
      if (choices.length === 0) {
        throw new Error(`Choice field has no choices`);
      }
      return inlineEnumName(containingTypeName || "", field.name || "");
    }
    case "discriminated_union": {
      // Discriminated union - enum name from parent type + field name
      const variants = (field as any).variants || [];
      if (variants.length === 0) {
        throw new Error(`Discriminated union field has no variants`);
      }
      return inlineEnumName(containingTypeName || "", field.name || "");
    }
    case "optional": {
      const rawVt = (field as any).value_type;
      if (!rawVt) {
        throw new Error(`Optional field ${field.name} missing value_type`);
      }
      const vtName = typeof rawVt === "object" ? rawVt.type : rawVt;
      const valueType = mapPrimitiveToRustType(vtName);
      return `Option<${valueType}>`;
    }
    case "back_reference": {
      // Back reference - use the target type (with Output suffix only if it needs the split)
      const targetType = (field as any).target_type;
      if (!targetType) {
        throw new Error(`back_reference field ${field.name} missing target_type`);
      }
      const typeName = toRustTypeName(targetType);
      if (schema) {
        const typeDef = schema.types[targetType];
        const isComposite = typeDef && "sequence" in typeDef;
        const needsSplit = isComposite && typeNeedsInputOutputSplit(targetType, schema);
        return needsSplit ? `${typeName}Output` : typeName;
      }
      return typeName;
    }
    case "compressed": {
      // Compressed region decodes to its inner type (Output flavour if split).
      const vt = (field as any).value_type;
      const typeName = toRustTypeName(vt);
      if (schema) {
        const typeDef = schema.types[vt];
        const isComposite = typeDef && "sequence" in typeDef;
        const needsSplit = isComposite && typeNeedsInputOutputSplit(vt, schema);
        return needsSplit ? `${typeName}Output` : typeName;
      }
      return typeName;
    }
    case "padding":
      // Alignment padding occupies wire space but has no value in the struct;
      // it is filtered out before the struct is emitted.
      throw new Error(
        "mapFieldToRustType: alignment padding has no Rust type and must be filtered out by the caller",
      );
    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Rust type mapping");
  }
}

/**
 * Maps a primitive type name to Rust type
 */
function mapPrimitiveToRustType(typeName: string): string {
  switch (typeName) {
    case "uint8": return "u8";
    case "uint16": return "u16";
    case "uint32": return "u32";
    case "uint64": return "u64";
    case "int8": return "i8";
    case "int16": return "i16";
    case "int32": return "i32";
    case "int64": return "i64";
    case "float32": return "f32";
    case "float64": return "f64";
    case "bool": return "bool";
    case "bytes": return "Vec<u8>";
    case "string": return "std::string::String";
    default: return toRustTypeName(typeName);
  }
}

/**
 * Determines if a field should be included in the Input struct (for encoding)
 * Input excludes computed and const fields - they are calculated during encoding
 */
function isInputField(field: Field): boolean {
  const fieldAny = field as any;

  // Exclude computed fields - they are calculated during encoding
  // Note: Use loose equality (!=) to handle both undefined and null
  // (Rust serde serializes Option::None as null in JSON)
  if (fieldAny.computed != null) {
    return false;
  }

  // Exclude const fields - they use schema-defined values
  // Note: Use loose equality (!=) to handle both undefined and null
  if (fieldAny.const != null) {
    return false;
  }

  return true;
}

/**
 * Determines if a field should be included in the Output struct (from decoding)
 * Output includes ALL fields (const, computed, and regular)
 */
function isOutputField(_field: Field): boolean {
  return true;
}

// Rust reserved keywords that need r# prefix
const RUST_KEYWORDS = new Set([
  'as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern',
  'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
  'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct',
  'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while',
  'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final',
  'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try'
]);

/**
 * Converts a field name to Rust field name (snake_case)
 */
function toRustFieldName(name: string | undefined): string {
  if (!name) {
    return "_unnamed";
  }

  // Handle _root references (e.g., "_root.end_of_central_dir.total_entries")
  if (name.startsWith('_root.')) {
    // For now, Rust generator doesn't support context/root references
    // This is a complex feature that requires passing context through decoders
    throw new Error(`Rust generator does not yet support _root references: ${name}. ` +
      `This requires context threading which is not implemented.`);
  }

  // Handle dotted references (e.g., "header.body_length" or "flags.count")
  // For parent struct field references, convert to Rust field access
  // Note: Bitfield sub-field references (e.g., "flags.count" where flags is a bitfield)
  // will produce invalid Rust code and fail at compile time - this is a known limitation
  if (name.includes('.')) {
    const parts = name.split('.');
    const rustParts = parts.map(part => {
      let result = part
        .replace(/([A-Z])/g, '_$1')
        .toLowerCase()
        .replace(/^_/, '');
      if (RUST_KEYWORDS.has(result)) {
        return `r#${result}`;
      }
      return result;
    });
    return rustParts.join('.');
  }

  // Already snake_case in schema, just ensure valid Rust identifier
  // Handle camelCase to snake_case conversion if needed
  let result = name
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/^_/, '');

  // Escape Rust reserved keywords with r# prefix
  if (RUST_KEYWORDS.has(result)) {
    return `r#${result}`;
  }
  return result;
}

/**
 * Converts a type name to Rust type name (PascalCase)
 */
function toRustTypeName(name: string): string {
  if (!name) return name;
  // Convert snake_case to PascalCase
  return name
    .split('_')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/**
 * Maps endianness string to Rust enum variant
 */
function mapEndianness(endianness: string): string {
  if (endianness === "little_endian") {
    return "LittleEndian";
  }
  return "BigEndian";
}

/**
 * Maps bit order string to Rust enum variant
 */
function mapBitOrder(bitOrder: string): string {
  if (bitOrder === "lsb_first") {
    return "LsbFirst";
  }
  return "MsbFirst";
}
