// ABOUTME: Generates Rust encoder/decoder code from BinSchema definitions
// ABOUTME: Produces byte-for-byte compatible code with TypeScript and Go runtimes

import { type BinarySchema, type Field, isEnumType, isSignedVarlengthEncoding } from "../schema/binary-schema.js";
import { assertNever, isBuiltinFieldType } from "../schema/field-types.js";
import { fieldIdBits } from "../schema/field-id.js";
import { inlineNumbers } from "../schema/inline-numbers.js";
import { inlineOptionals } from "../schema/inline-optionals.js";
import { monomorphizeTemplates } from "../schema/monomorphize.js";
import { peekedType } from "../schema/expression.js";
import { constMismatchMessage } from "./const-message.js";
import {
  countOfTarget, callOnTarget, itemField, optionalValue,
  rustLengthPrefixSizeExpr,
} from "./rust-common.js";
import {
  generateBackReferenceEncoder, generateFromAfterContentHelpers, generateNumberEnumEncoder, generateStringNewtypeEncoder,
  generateStructEncoder, generateUnionEncoder, stringLengthCall,
} from "./rust-encode.js";
import { fieldAlignments, itemsAligned, startsAligned } from "./rust-alignment.js";
import { unionMembers } from "./rust-encode-context.js";
import { convertConditionalToRust, convertWhenToRust, isFieldConditional, isOptionByCondition, rustCount, rustDiscriminator } from "./rust-expression.js";
import {
  inlineEnumName, mapBitOrder, mapEndianness, mapPrimitiveToRustType, rustConstItems, rustStringLiteral, toRustFieldName,
  toRustLocalName, toRustTypeName,
} from "./rust-names.js";
import { joinBitRuns } from "./measurable-size.js";
import { minArrayItemBits, minEncodedBits } from "./min-encoded-bits.js";
import { nestingTypes } from "./recursion.js";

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

/** Emit the decoder call for a varlength field (signed-aware). */
function emitRustVarlengthRead(indent: string, varName: string, encoding: string): string {
  const method = isSignedVarlengthEncoding(encoding) ? "read_varlength_signed" : "read_varlength";
  return `${indent}let ${varName} = decoder.${method}("${encoding}")?;`;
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
  const schema = inlineNumbers(inlineOptionals(monomorphizeTemplates(schemaInput)));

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
  for (const [enumName, union] of Object.entries(unionEnums)) {
    lines.push(...generateUnionEnum(enumName, union, defaultEndianness, defaultBitOrder, schema));
  }

  // Collect bitfield types with sub-fields and generate structs for them
  const bitfieldTypes = collectBitfieldTypes(schema);
  for (const [structName, bitfieldDef] of Object.entries(bitfieldTypes)) {
    lines.push(...generateBitfieldStruct(structName, bitfieldDef));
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
      lines.push(...generateRustEnumType(rustTypeName, typeDef as any, defaultEndianness, defaultBitOrder, schema));
    } else if ("variants" in typeDef) {
      // Discriminated union type - must check before "type" since it has both
      lines.push(...generateDiscriminatedUnion(rustTypeName, name, typeDef as any, defaultEndianness, defaultBitOrder, schema));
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
    const innerType = typeof fieldAny.value_type === "string" ? fieldAny.value_type : fieldAny.value_type?.type;
    if (typeof innerType === "string" && schema.types?.[innerType]) {
      targets.add(innerType);
    }
    return targets;
  }

  // A decompressed region and the target of a back reference are held as they are.
  if (fieldType === "compressed" || fieldType === "back_reference") {
    const heldType = fieldType === "compressed" ? fieldAny.value_type : fieldAny.target_type;
    if (typeof heldType === "string" && schema.types?.[heldType]) targets.add(heldType);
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

/** An instance as the field that holds it: its type is a name or an inline union. */
function instanceAsField(instance: any): Field {
  return typeof instance.type === "object"
    ? { ...instance.type, type: "discriminated_union", name: instance.name }
    : { name: instance.name, type: instance.type };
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
    for (const field of [...seq, ...((def as any).instances ?? []).map(instanceAsField)]) {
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
  // The newtype of a back reference holds the value it refers to.
  if (defAny.type === "back_reference" && schema.types?.[defAny.target_type]) {
    targets.add(defAny.target_type);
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
 *   - `containingType` is a struct of the schema, AND
 *   - the field has at least one rigid target type that can reach back to
 *     `containingType` via the rigid type graph.
 *
 * For inline DU / choice fields with multiple targets, boxing the field once
 * is enough — Box wraps the whole inline-DU enum, which is correct since the
 * enum's variants are what create the cycle.
 */
function fieldIsRecursive(containingType: string | undefined, field: Field, schema: BinarySchema): boolean {
  if (!containingType) return false;
  // The wrapper of an alias holds its value as it is: a cycle through it also
  // passes through the field of a struct.
  if (!(schema.types?.[containingType] as any)?.sequence) return false;
  const targets = collectRigidFieldTargets(field, schema);
  if (targets.size === 0) return false;
  const graph = getRigidGraph(schema);
  for (const target of targets) {
    if (target === containingType) return true;
    if (rigidReaches(target, containingType, graph)) return true;
  }
  return false;
}

/** Written in full, since a schema may have a type of its own named `Box`. */
const BOX = "std::boxed::Box";

/** Whether a struct holds the field as `Option<…>`. */
function fieldIsOption(field: Field): boolean {
  return isFieldConditional(field) || field.type === "optional";
}

/**
 * The type of a struct field, given that of its value: `Option` around a
 * conditional one, and a `Box` around one on a type cycle, which would otherwise
 * give the struct an infinite size (E0072). The box goes inside the `Option`, so
 * a value that is absent takes no allocation.
 */
function structFieldType(valueType: string, containingType: string | undefined, field: Field, schema: BinarySchema): string {
  const boxed = fieldIsRecursive(containingType, field, schema);
  if (isOptionByCondition(field)) return boxed ? `Option<${BOX}<${valueType}>>` : `Option<${valueType}>`;
  if (!boxed) return valueType;
  return field.type === "optional" ? valueType.replace(/^Option<(.*)>$/, `Option<${BOX}<$1>>`) : `${BOX}<${valueType}>`;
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

    const stringField: Field = { name: "0", type: "string", ...typeDef };
    lines.push(...generateStringNewtypeEncoder(stringField, schemaTypeName, schema));

    // Generate decode method
    lines.push(`    pub fn decode(bytes: &[u8]) -> Result<Self> {`);
    lines.push(`        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::${bitOrder});`);
    lines.push(`        Self::decode_with_decoder(&mut decoder)`);
    lines.push(`    }`);
    lines.push(``);

    // Generate decode_with_decoder method
    lines.push(`    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
    lines.push(...generateDecodeString(stringField, "value", defaultEndianness, "        ", startsAligned(schemaTypeName, schema)));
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

    // Generate a newtype wrapper for back_reference
    lines.push(`#[derive(Debug, Clone, PartialEq)]`);
    // Boxed on a cycle that no struct is part of, such as a name that may be a
    // pointer to a name: elsewhere the field of a struct has the box.
    const boxed = nestingTypes(schema).has(schemaTypeName);
    lines.push(`pub struct ${name}(pub ${boxed ? `${BOX}<${targetDecodeName}>` : targetDecodeName});`);
    lines.push(``);
    lines.push(`impl ${name} {`);

    lines.push(...generateBackReferenceEncoder(typeDef, schemaTypeName, schema));

    // Generate decode method
    lines.push(`    pub fn decode(bytes: &[u8]) -> Result<Self> {`);
    lines.push(`        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::${bitOrder});`);
    lines.push(`        Self::decode_with_decoder(&mut decoder)`);
    lines.push(`    }`);
    lines.push(``);

    // Generate decode_with_decoder method
    lines.push(`    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
    const bodyStart = lines.length;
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
    lines.push(`        let outer_view = decoder.view_input();`);

    if (offsetFrom === "current_position") {
      lines.push(`        decoder.seek(decoder.position() + offset)?;`);
    } else {
      // message_start
      lines.push(`        decoder.seek(offset)?;`);
    }

    lines.push(``);
    lines.push(`        // Decode the target type at the referenced position`);
    lines.push(`        let value = ${targetDecodeName}::decode_with_decoder(decoder)?;`);
    lines.push(``);
    lines.push(`        // Restore position`);
    lines.push(`        decoder.restore(outer_view);`);
    lines.push(``);
    lines.push(`        Ok(Self(${boxed ? `${BOX}::new(value)` : "value"}))`);
    guardNesting(lines, bodyStart, schemaTypeName, schema);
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
    lines.push(...generateStructs(name, schemaTypeName, [field], schema));
    lines.push(...generateImpl(name, schemaTypeName, [field], defaultEndianness, defaultBitOrder, schema));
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
function generateRustEnumType(name: string, typeDef: any, defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema): string[] {
  const lines: string[] = [];
  const variants = typeDef.variants as Record<string, number>;
  const repr = typeDef.repr as string;
  const bitOrder = mapBitOrder(defaultBitOrder);
  const rustRepr = repr === "uint8" ? "u8" : repr === "uint16" ? "u16" : "u32";

  let readExpr: string;
  if (repr === "uint8") {
    readExpr = `decoder.read_uint8()?`;
  } else if (repr === "uint16") {
    const endianness = mapEndianness(defaultEndianness);
    readExpr = `decoder.read_uint16(Endianness::${endianness})?`;
  } else {
    const endianness = mapEndianness(defaultEndianness);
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

  lines.push(...generateNumberEnumEncoder(repr, rustRepr, schema));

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

function generateDiscriminatedUnion(name: string, unionTypeName: string, unionDef: any, defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema): string[] {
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

  lines.push(...generateUnionEncoder(name, unionMembers(unionDef), schema));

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

  const bodyStart = lines.length;

  // Handle peek-based discriminator
  if (discriminator.peek) {
    lines.push(...generatePeekDispatch(name, peekDispatch(unionDef, schema)!, schema));
  } else if (discriminator.field) {
    // The field belongs to the struct around the union, which decodes the variants
    // itself. This entry point has no such struct.
    lines.push(generateUnionNeedsField());
  }

  guardNesting(lines, bodyStart, unionTypeName, schema);
  lines.push(`    }`);
  lines.push(`}`);
  lines.push(``);

  return lines;
}

/** How a union picks its variant from the next bytes: `value` in a `when` is the peeked integer. */
interface PeekDispatch {
  peek: "uint8" | "uint16" | "uint32";
  endianness: string;
  /** At most one arm has no `when`: the fallback. */
  arms: { type: string; when?: string }[];
}

/** The dispatch of a `discriminated_union` that peeks, or undefined for one that goes by a field. */
function peekDispatch(union: any, schema: BinarySchema): PeekDispatch | undefined {
  const { peek, endianness } = union.discriminator ?? {};
  return peek && {
    peek,
    endianness: endianness || schema.config?.endianness || "big_endian",
    arms: union.variants.map((variant: any) => ({ type: variant.type, when: variant.when })),
  };
}

/**
 * Binds `varName` to the variant that a decoded field selects: `emit` gives the lines
 * for the first one whose `when` holds for the field at `path`, the last of them its
 * value. The fallback, a variant without a `when`, takes what is left; without one
 * that is an InvalidVariant error.
 */
function generateFieldDispatch(
  union: any,
  varName: string,
  indent: string,
  containingTypeName: string,
  schema: BinarySchema,
  emit: (variant: any, indent: string) => string[],
): string[] {
  const { value, type } = rustDiscriminator(union.discriminator.field, (schema.types[containingTypeName] as any)?.sequence ?? [], schema);
  const lines: string[] = [];
  for (const variant of union.variants.filter((v: any) => v.when)) {
    const condition = convertWhenToRust(variant.when, value, type);
    lines.push(`${indent}${lines.length === 0 ? `let ${varName} =` : "} else"} if ${condition} {`, ...emit(variant, indent + "    "));
  }
  const fallback = union.variants.find((v: any) => !v.when);
  return [
    ...lines,
    `${indent}} else {`,
    ...(fallback
      ? emit(fallback, indent + "    ")
      : [`${indent}    return Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("unknown discriminator value: {:?}", ${value.code})));`]),
    `${indent}};`,
  ];
}

/** Decodes a union that a field of the containing struct selects, into `varName`. */
function generateFieldUnionDecode(
  union: any,
  enumName: string,
  varName: string,
  indent: string,
  containingTypeName: string,
  schema: BinarySchema,
): string[] {
  return generateFieldDispatch(union, varName, indent, containingTypeName, schema, (variant, inner) => {
    const variantName = toRustTypeName(variant.type);
    const decodeName = typeNeedsInputOutputSuffix(variant.type, schema) ? `${variantName}Output` : variantName;
    return [`${inner}${enumName}::${variantName}(${decodeName}::decode_with_decoder(decoder)?)`];
  });
}

/** The body of a decode function for a union that a field of the struct around it selects. */
function generateUnionNeedsField(): string {
  return `        Err(binschema_runtime::BinSchemaError::NotImplemented("field-based discriminator".to_string()))`;
}

/**
 * Generates the body of a union enum's decode function: peek the discriminator
 * and decode the one variant it selects.
 */
function generatePeekDispatch(enumName: string, dispatch: PeekDispatch, schema: BinarySchema): string[] {
  const typesNeedingContext = getTypesNeedingDecodeContext(schema);
  const decodeArm = (typeName: string): string => {
    const rustTypeName = toRustTypeName(typeName);
    const decodeType = typeNeedsInputOutputSuffix(typeName, schema) ? `${rustTypeName}Output` : rustTypeName;
    const call = typesNeedingContext.has(typeName)
      ? `decode_with_decoder_and_context(decoder, ctx)`
      : `decode_with_decoder(decoder)`;
    return `Ok(${enumName}::${rustTypeName}(${decodeType}::${call}?))`;
  };

  const peekArg = dispatch.peek === "uint8" ? "" : `Endianness::${mapEndianness(dispatch.endianness)}`;
  const lines = [`        let value = decoder.peek_${dispatch.peek}(${peekArg})?;`];
  for (const arm of dispatch.arms) {
    if (arm.when) {
      lines.push(`        if ${convertWhenToRust(arm.when, { code: "value", isOption: false }, peekedType(dispatch.peek))} {`);
      lines.push(`            return ${decodeArm(arm.type)};`);
      lines.push(`        }`);
    }
  }
  const fallback = dispatch.arms.find((arm) => !arm.when);
  lines.push(fallback
    ? `        ${decodeArm(fallback.type)}`
    : `        Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("unknown discriminator value: {}", value)))`);
  return lines;
}


interface InlineUnion {
  variantTypes: string[];
  /** Absent when the first bytes do not say which variant follows. */
  dispatch?: PeekDispatch;
  /** A field of the struct around the union says which variant follows. */
  byField?: boolean;
}

/**
 * How to tell the types of a `choice` apart: by the constant each starts with.
 */
function choiceDispatch(choiceTypes: string[], schema: BinarySchema): PeekDispatch | undefined {
  const tags = choiceTypes.map((type) => (schema.types[type] as any)?.sequence?.[0]);
  const first = tags[0];
  if (!["uint8", "uint16", "uint32"].includes(first?.type)) return undefined;
  if (!tags.every((tag) => tag?.type === first.type && typeof tag.const === "number")) return undefined;
  return {
    peek: first.type,
    endianness: first.endianness || schema.config?.endianness || "big_endian",
    arms: choiceTypes.map((type, i) => ({ type, when: `value == ${tags[i].const}` })),
  };
}

/**
 * Collects all inline choice and discriminated_union types from the schema
 * Returns a map of enum name -> its variants
 */
function collectInlineUnionTypes(schema: BinarySchema): Record<string, InlineUnion> {
  const unionEnums: Record<string, InlineUnion> = {};

  function visitField(field: any, parentTypeName: string): void {
    if (!field) return;

    // Handle choice types
    if (field.type === "choice" && field.choices) {
      const choiceTypes = field.choices.map((c: any) => c.type);
      const enumName = inlineEnumName(parentTypeName, field.name || "");
      unionEnums[enumName] = { variantTypes: choiceTypes, dispatch: choiceDispatch(choiceTypes, schema) };
    }

    // Handle inline discriminated_union fields
    if (field.type === "discriminated_union" && field.variants) {
      const variantTypes = unionMembers(field);
      const enumName = inlineEnumName(parentTypeName, field.name || "");
      unionEnums[enumName] = { variantTypes, dispatch: peekDispatch(field, schema), byField: !!field.discriminator?.field };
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
          unionEnums[inlineEnumName(typeName, instance.name)] = {
            variantTypes: unionMembers(instance.type),
            dispatch: peekDispatch(instance.type, schema),
            byField: !!instance.type.discriminator?.field,
          };
        }
      }
    } else if ((typeDef as any).type === "array") {
      // A struct with the array in its field "value"
      visitField({ ...typeDef, name: "value" }, typeName);
    }
  }

  return unionEnums;
}

/**
 * Generates an enum for inline union types (choice or discriminated_union)
 * Uses Output types for variants since these are created during decoding
 */
function generateUnionEnum(enumName: string, union: InlineUnion, defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema): string[] {
  const { variantTypes, dispatch, byField } = union;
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

  lines.push(`impl ${enumName} {`);
  lines.push(...generateUnionEncoder(enumName, variantTypes, schema));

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
  if (dispatch || byField) {
    lines.push(...(dispatch ? generatePeekDispatch(enumName, dispatch, schema) : [generateUnionNeedsField()]));
    lines.push(`    }`);
    lines.push(`}`);
    lines.push(``);
    return lines;
  }
  lines.push(`        // The bytes do not say which variant follows - try each in order until one succeeds`);

  // Generate try-each-variant pattern
  for (let i = 0; i < variantTypes.length; i++) {
    const typeName = variantTypes[i];
    const rustTypeName = toRustTypeName(typeName);
    const variantNeedsContext = typesNeedingContext.has(typeName);

    if (i === 0 && variantTypes.length > 1) {
      // Only needed when there's a follow-up variant to seek back for.
      lines.push(`        let start = decoder.save();`);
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
      lines.push(`        decoder.restore(start);`);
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
function generateBitfieldStruct(structName: string, bitfieldDef: BitfieldDef): string[] {
  const lines: string[] = [];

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
  lines.push(`    pub fn encode(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`);
  for (const subField of bitfieldDef.fields) {
    const fieldName = toRustFieldName(subField.name);
    lines.push(`        encoder.write_bits(self.${fieldName} as u64, ${subField.size})?;`);
  }
  lines.push(`        Ok(())`);
  lines.push(`    }`);
  lines.push(``);

  // Generate decode method - reads each sub-field in order
  lines.push(`    pub fn decode(decoder: &mut BitStreamDecoder) -> Result<Self> {`);
  for (const subField of bitfieldDef.fields) {
    const fieldName = toRustLocalName(subField.name);
    const rustType = getBitfieldSubFieldType(subField.size);
    lines.push(`        let ${fieldName} = decoder.read_bits(${subField.size})? as ${rustType};`);
  }
  // Construct the result
  lines.push(`        Ok(Self {`);
  for (const subField of bitfieldDef.fields) {
    lines.push(`            ${toRustFieldName(subField.name)}: ${toRustLocalName(subField.name)},`);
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
    const fieldName = toRustFieldName(field.name);
    lines.push(`    pub ${fieldName}: ${structFieldType(rustType, schemaTypeName, field, schema)},`);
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
    const fieldName = toRustFieldName(field.name);
    lines.push(`    pub ${fieldName}: ${structFieldType(rustType, schemaTypeName, field, schema)},`);
  }

  // Add instance fields (position-based, decode-only)
  if (instances && instances.length > 0) {
    for (const instance of instances) {
      const fieldName = toRustFieldName(instance.name);
      const rustType = getInstanceFieldRustType(instance, schema, schemaTypeName);
      lines.push(`    pub ${fieldName}: ${structFieldType(rustType, schemaTypeName, instanceAsField(instance), schema)},`);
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
    const fieldName = toRustFieldName(field.name);
    lines.push(`    pub ${fieldName}: ${structFieldType(rustType, schemaTypeName, field, schema)},`);
  }

  // Add instance fields (position-based, decode-only)
  if (instances && instances.length > 0) {
    for (const instance of instances) {
      const fieldName = toRustFieldName(instance.name);
      const rustType = getInstanceFieldRustType(instance, schema, schemaTypeName);
      lines.push(`    pub ${fieldName}: ${structFieldType(rustType, schemaTypeName, instanceAsField(instance), schema)},`);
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
 * Generates impl blocks for a sequence type.
 * If the type needs Input/Output split, generates separate impls for Input (encode) and Output (decode)
 * plus a From conversion. Otherwise generates a single impl with both encode and decode.
 */
function generateImpl(name: string, schemaTypeName: string, fields: Field[], defaultEndianness: string, defaultBitOrder: string, schema: BinarySchema, instances?: any[]): string[] {
  const lines: string[] = [];

  if (typeNeedsInputOutputSplit(schemaTypeName, schema)) {
    // Split mode: encode on Input, decode on Output, From conversion
    lines.push(`impl ${name}Input {`);
    lines.push(...generateStructEncoder(fields, schemaTypeName, schema));
    // For each from_after_field computed length field, also emit a helper
    // method that encodes the post-`from_after_field` content (excluding the
    // computed length field itself) and returns the resulting bytes. The
    // `From<Input> for Output` impl uses these to compute real values for
    // from_after_field-style lengths instead of placeholder zeros.
    lines.push(...generateFromAfterContentHelpers(fields, schemaTypeName, schema));
    lines.push(`}`);
    lines.push(``);

    lines.push(`impl ${name}Output {`);
    lines.push(...generateDecodeMethod(name, fields, defaultEndianness, defaultBitOrder, schema, instances, schemaTypeName));
    // So a decoded value, or one held by a union, encodes without a conversion
    lines.push(...generateStructEncoder(fields, schemaTypeName, schema));
    lines.push(`}`);
    lines.push(``);

    // Generate From<Output> for Input conversion (drops computed/const fields)
    // This enables encoding from Output structs (e.g., in choice variant encoding)
    lines.push(...generateFromOutputToInput(name, schemaTypeName, fields, schema));

    // Generate From<Input> for Output conversion (fills in const, placeholder
    // for computed). Lets callers construct discriminated_union / choice
    // variants directly from Input structs via `MyVariant(input.into())`.
    lines.push(...generateFromInputToOutput(name, schemaTypeName, fields, schema, defaultEndianness));
  } else {
    // Unified mode: single impl with both encode and decode
    lines.push(`impl ${name} {`);
    lines.push(...generateStructEncoder(fields, schemaTypeName, schema));
    lines.push(...generateDecodeMethod(name, fields, defaultEndianness, defaultBitOrder, schema, instances, schemaTypeName));
    lines.push(`}`);
    lines.push(``);
  }

  return lines;
}

/**
 * Determines if a field needs type conversion in From<Output> for Input impl.
 * Returns the conversion expression for the field value.
 * Composite types need .into(), arrays of composites need .into_iter().map().collect(), etc.
 */
function generateFromFieldConversion(fieldName: string, containingType: string, field: Field, schema: BinarySchema): string {
  const isConditional = isOptionByCondition(field);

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
      case "compressed":
        return typeNeedsInputOutputSuffix((field as any).value_type, schema);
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

  // `into` does not reach into a box, so the value is converted and boxed again.
  if (fieldIsRecursive(containingType, field, schema)) {
    return fieldIsOption(field) ? `${accessor}.map(|x| ${BOX}::new((*x).into()))` : `${BOX}::new((*${accessor}).into())`;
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
function generateFromOutputToInput(name: string, schemaTypeName: string, fields: Field[], schema: BinarySchema): string[] {
  const lines: string[] = [];
  const inputFields = fields.filter(f => f.name && f.type && f.type !== "padding" && isInputField(f));

  lines.push(`impl From<${name}Output> for ${name}Input {`);
  const fromSigIdx = lines.length;
  lines.push(`    fn from(o: ${name}Output) -> Self {`);
  lines.push(`        Self {`);
  for (const field of inputFields) {
    const fieldName = toRustFieldName(field.name!);
    const conversion = generateFromFieldConversion(fieldName, schemaTypeName, field, schema);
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
      return `std::string::String::from(${rustStringLiteral(value)})`;
    case "array":
      return `vec![${rustConstItems(field)}]`;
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
      const withOffset = computed.offset ? `.and_then(|length| binschema_runtime::offset_length(length, ${computed.offset}))` : "";
      const lines: string[] = [
        `${indent}let ${computedVarName}: usize = ${selfRef}.${helperName}().map(|b| b.len())${withOffset}.unwrap_or(0);`,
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
      lines.push(`${indent}let ${computedVarName}: usize = ${callOnTarget(targetField, targetPath, "encode_measuring().map(|b| b.len()).unwrap_or(0)", "0", allFields, schema)};`);
    } else if ((targetField.type as string) === "string") {
      const length = stringLengthCall((targetField as any).encoding);
      lines.push(`${indent}let ${computedVarName}: usize = ${callOnTarget(targetField, targetPath, length, "0", allFields, schema)};`);
    } else if (schema.types && schema.types[targetField.type as string]) {
      // Composite type — needs encode to measure. Use infallible map for From path.
      const targetTypeName = targetField.type as string;
      if (typeNeedsInputOutputSuffix(targetTypeName, schema) && selfRef !== "self") {
        // In From<Input> for Output, the input field is an Input type — has encode().
        lines.push(`${indent}let ${computedVarName}: usize = ${callOnTarget(targetField, targetPath, "encode_measuring().map(|b| b.len()).unwrap_or(0)", "0", allFields, schema)};`);
      } else {
        lines.push(`${indent}let ${computedVarName}: usize = ${callOnTarget(targetField, targetPath, "encode_measuring().map(|b| b.len()).unwrap_or(0)", "0", allFields, schema)};`);
      }
    } else if ((targetField.type as string) === "array") {
      lines.push(`${indent}let ${computedVarName}: usize = ${callOnTarget(targetField, targetPath, "len()", "0", allFields, schema)};`);
    } else {
      // Primitive — .len() doesn't apply; fall back
      return null;
    }

    if (computed.offset != null && computed.offset !== 0) {
      lines.push(`${indent}let ${computedVarName}: usize = binschema_runtime::offset_length(${computedVarName}, ${computed.offset}).unwrap_or(0);`);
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
      lines: [`${indent}let ${computedVarName}: usize = ${countOfTarget(targetField, `${selfRef}.${targetRust}`, allFields, schema)};`],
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
        lines.push(`${indent}let ${computedVarName}: u32 = ${isFieldConditional(targetField) ? `binschema_runtime::crc32(${callOnTarget(targetField, targetPath, "as_slice()", "&[]", allFields, schema)})` : `binschema_runtime::crc32(&${targetPath})`};`);
        return { lines, valueExpr: computedVarName };
      }
    }
    if (schema.types && schema.types[targetField.type as string]) {
      lines.push(`${indent}let ${computedVarName}: u32 = ${callOnTarget(targetField, targetPath, "encode().map(|b| binschema_runtime::crc32(&b)).unwrap_or(0)", "0", allFields, schema)};`);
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
    const fieldsBefore = joinBitRuns(allFields.slice(0, targetIdx), schema);
    const sizePieces: string[] = [];
    for (const f of fieldsBefore) {
      if (!f.name) continue;
      const piece = generateFieldByteSizeExpr(f, schema, selfRef, allFields);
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
  allFields: Field[],
  accessor: string | null = field.name ? `${selfRef}.${toRustFieldName(field.name)}` : null,
): string | null {
  const fa: any = field;
  const t = field.type as string;

  const primSize = (tn: string): number | null => {
    switch (tn) {
      case "uint8": case "int8": case "bool": return 1;
      case "uint16": case "int16": return 2;
      case "uint32": case "int32": case "float32": return 4;
      case "uint64": case "int64": case "float64": return 8;
    }
    return null;
  };

  const varlengthSize = (number: string): string =>
    rustLengthPrefixSizeExpr({ length_type: "varlength", length_encoding: fa.encoding }, number);

  // A conditional field may not be on the wire at all.
  if (isFieldConditional(field)) {
    const { conditional, ...unconditional } = fa;
    const isOption = fa.const == null && fa.computed == null && isOptionByCondition(field);
    const present = generateFieldByteSizeExpr(unconditional, schema, selfRef, allFields, isOption ? "value" : accessor);
    if (present === null) return null;
    const condition = convertConditionalToRust(conditional, `${selfRef}.`, allFields, schema);
    if (!isOption) return `(if ${condition} { ${present} } else { 0usize })`;
    const binding = /\bvalue\b/.test(present) ? "value" : "_";
    return `(match &${accessor} { Some(${binding}) if ${condition} => ${present}, _ => 0usize })`;
  }

  // Const fields encode their fixed value at their declared primitive size.
  if (fa.const != null) {
    const s = primSize(t);
    return s == null ? null : `${s}usize`;
  }

  // Computed fields encode at their declared primitive size (uint*, int*,
  // float*). The size of a varlength depends on the number it gets.
  if (fa.computed != null) {
    const s = primSize(t);
    if (s != null) return `${s}usize`;
    const number = t === "varlength" ? generateComputeComputedValue(field, allFields, "", selfRef, schema) : null;
    if (number === null) return null;
    return `{ ${number.lines.map((line) => line.trim()).join(" ")} ${varlengthSize(number.valueExpr)} }`;
  }

  // Plain primitive value.
  const ps = primSize(t);
  if (ps != null) return `${ps}usize`;

  if (!accessor) return null;

  switch (t) {
    case "bit": // whole bytes of them, see joinBitRuns
      return fa.size % 8 === 0 ? `${fa.size / 8}usize` : null;
    case "string": {
      const content = `${accessor}.${stringLengthCall(fa.encoding)}`;
      switch (fa.kind) {
        case "fixed": return `${fa.length ?? 0}usize`;
        case "length_prefixed": return `${rustLengthPrefixSizeExpr(fa, content)} + ${content}`;
        case "null_terminated": return `${content} + ${fa.encoding === "utf16" ? 2 : 1}`;
        case "field_referenced": return content;
        default: return null;
      }
    }
    case "array": {
      const itemPrim = fa.items?.type ? primSize(fa.items.type) : null;
      if (itemPrim == null) return null;
      const content = `${accessor}.len() * ${itemPrim}`;
      switch (fa.kind) {
        case "fixed": return `${(fa.length ?? 0) * itemPrim}usize`;
        case "field_referenced": return content;
        case "length_prefixed": return `${rustLengthPrefixSizeExpr(fa, `${accessor}.len()`)} + ${content}`;
        case "byte_length_prefixed": return `${rustLengthPrefixSizeExpr(fa, content)} + ${content}`;
        default: return null;
      }
    }
    case "varlength":
      return isSignedVarlengthEncoding(fa.encoding) ? null : varlengthSize(accessor === "value" ? "*value" : accessor);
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
function generateFromInputToOutput(name: string, schemaTypeName: string, fields: Field[], schema: BinarySchema, defaultEndianness: string): string[] {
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
    const plan = generateComputeComputedValue(field, fields, "        ", "i", schema);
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
  // So are the conditions, since the literal moves fields out of the input. A const
  // or computed field that is conditional is an Option without an input to copy, and
  // a value given for a field whose condition fails is not encoded.
  const presence = new Map<string, { variable: string; hasInput: boolean }>();
  for (const field of outputFields) {
    const fieldAny = field as any;
    if (!isFieldConditional(field)) continue;
    const presentVar = `${toRustFieldName(field.name!)}_present`;
    presence.set(field.name!, { variable: presentVar, hasInput: fieldAny.const == null && fieldAny.computed == null });
    lines.push(`        let ${presentVar} = ${convertConditionalToRust(fieldAny.conditional, "i.", fields, schema)};`);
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
        expr = `${id} as ${baseRustType}`;
      } else {
        const plan = computedPlans.get(field.name!);
        if (plan) {
          // Cast the usize/u32 binding to the field's actual Rust integer type.
          expr = castComputedExprToFieldType(plan.varName, field);
        } else {
          // Context-dependent computed field — placeholder; encode() recomputes.
          expr = generateComputedFieldPlaceholder(field, schema);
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
        expr = generateFromFieldConversion(fieldName, schemaTypeName, field, schema).replace(/\bo\./g, "i.");
      }
    }
    const present = presence.get(field.name!);
    if (present) expr = `if ${present.variable} { ${present.hasInput ? expr : `Some(${expr})`} } else { None }`;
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

  lines.push(...generateStructEncoder(fields, schemaTypeName, schema));

  // Generate decode methods
  lines.push(...generateDecodeMethod(name, fields, defaultEndianness, defaultBitOrder, schema, undefined, schemaTypeName));

  lines.push(`}`);
  lines.push(``);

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

  const bodyStart = lines.length;

  // Compute per-field byte-alignment for optimized decode calls
  const alignments = fieldAlignments(fields, schemaTypeName ?? name, schema);

  // Stateful accumulator for field_id_delta computed fields (mirrors encode).
  if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
    lines.push(`        let mut __field_id_acc: u64 = 0;`);
    lines.push(`        let _ = &mut __field_id_acc;`);
  }

  // Generate decoding logic for each field
  // Note: We decode ALL fields (including unnamed) because they may be referenced
  // by other fields (e.g., as length_field for arrays)
  for (let fieldIdx = 0; fieldIdx < fields.length; fieldIdx++) {
    const field = fields[fieldIdx];
    lines.push(...generateDecodeField(field, defaultEndianness, "        ", name, schema, fields, needsContext, alignments[fieldIdx]));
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
    const localName = toRustLocalName(field.name);
    if (fieldIsRecursive(schemaTypeName, field, schema)) {
      lines.push(`            ${fieldName}: ${fieldIsOption(field) ? `${localName}.map(${BOX}::new)` : `${BOX}::new(${localName})`},`);
    } else {
      lines.push(`            ${fieldName}: ${localName},`);
    }
  }
  // Include instance fields in the struct
  if (hasInstances) {
    for (const instance of instances!) {
      const localName = toRustLocalName(instance.name);
      const boxed = fieldIsRecursive(schemaTypeName, instanceAsField(instance), schema);
      lines.push(`            ${toRustFieldName(instance.name)}: ${boxed ? `${BOX}::new(${localName})` : localName},`);
    }
  }
  lines.push(`        })`);
  if (schemaTypeName) guardNesting(lines, bodyStart, schemaTypeName, schema);
  lines.push(`    }`);

  return lines;
}

/**
 * Make the decode function whose body starts at `lines[bodyStart]` count
 * towards the nesting limit, if its type is recursive.
 */
function guardNesting(lines: string[], bodyStart: number, schemaTypeName: string, schema: BinarySchema): void {
  if (!nestingTypes(schema).has(schemaTypeName)) return;
  const body = lines.splice(bodyStart);
  lines.push(`        decoder.nested(|decoder| {`);
  for (const line of body) lines.push(line ? `    ${line}` : line);
  lines.push(`        })`);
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
      const fieldName = toRustLocalName(parts[0]);
      lines.push(`${indent}let position = ${fieldName} as usize;`);
    } else {
      // Nested path like "end_record.dir_offset" or "index.data_offset"
      // Build access path from decoded locals
      let accessPath = toRustLocalName(parts[0]);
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
  lines.push(`${indent}let outer_view = decoder.view_input();`);
  lines.push(``);

  // Composite instances decoded so far, in order: a later instance may reference
  // their scalar fields as `<instance>.<field>` (e.g. `end_of_central_dir.total_entries`).
  const decodedInstances: { name: string; rustName: string; type: string }[] = [];

  for (const instance of instances) {
    const instanceType = instance.type;
    const fieldName = toRustLocalName(instance.name);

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
          const sfRust = toRustLocalName(sf.name);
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
  lines.push(`${indent}decoder.restore(outer_view);`);

  return lines;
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
  const uSizeVar = `${varName}usize`;
  const cLenVar = `${varName}clen`;
  const decompVar = `${varName}decomp`;
  const innerDecoderVar = `${varName}inner_decoder`;

  const lines: string[] = [];
  lines.push(`${indent}// Compressed region: read framing, decompress, decode inner type`);
  lines.push(rustReadSizeStmt(sizeType, uSizeVar, rustEndianness, indent));
  lines.push(rustReadSizeStmt(lengthType, cLenVar, rustEndianness, indent));
  lines.push(`${indent}let ${decompVar} = decoder.read_compressed("${codec}", ${uSizeVar} as u64, ${cLenVar} as u64)?;`);
  lines.push(`${indent}let mut ${innerDecoderVar} = decoder.enter_region(&${decompVar}, BitOrder::${bitOrder});`);
  lines.push(`${indent}let ${varName} = ${decodeName}::decode_with_decoder(&mut ${innerDecoderVar})?;`);
  lines.push(`${indent}decoder.leave_region(&${innerDecoderVar});`);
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
  const deltaVar = `${varName}delta`;
  switch (field.type) {
    case "bit":
      lines.push(`${indent}let ${deltaVar} = decoder.read_bits(${field.size})?;`);
      break;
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
  lines.push(`${indent}__field_id_acc = binschema_runtime::add_field_id_delta(__field_id_acc, ${deltaVar} as u64, ${fieldIdBits(field)})?;`);
  lines.push(`${indent}let ${varName} = __field_id_acc as ${rustType};`);
  return lines;
}

function generateDecodeField(field: Field, defaultEndianness: string, indent: string, containingTypeName: string, schema: BinarySchema, allFields?: Field[], hasContext?: boolean, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const varName = toRustLocalName(field.name);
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
    const rustCondition = convertConditionalToRust(condition, "", allFields ?? [], schema);

    if (field.type === "padding") {
      const { conditional, ...unconditional } = fieldAny;
      return [
        `${indent}if ${rustCondition} {`,
        ...generateDecodeField(unconditional, defaultEndianness, `${indent}    `, containingTypeName, schema, allFields, hasContext, byteAligned),
        `${indent}}`,
      ];
    }

    // Generate: let field = if condition { Some(decode_value) } else { None };
    lines.push(`${indent}let ${varName} = if ${rustCondition} {`);

    // A length that is conditional too is an Option, which this field needs the value of
    const lengthName = fieldAny.length_field ?? fieldAny.count_field;
    if (allFields?.some(f => f.name === lengthName && isFieldConditional(f))) {
      const lengthVar = toRustLocalName(lengthName);
      lines.push(`${indent}    let ${lengthVar} = ${lengthVar}.ok_or_else(|| binschema_runtime::BinSchemaError::InvalidValue(`);
      lines.push(`${indent}        "'${field.name}' is present without its length '${lengthName}'".to_string()))?;`);
    }

    // Generate the decode for the inner value
    const innerLines = generateDecodeFieldInner(field, defaultEndianness, `${indent}    `, containingTypeName, schema, aligned);
    lines.push(...innerLines);
    lines.push(...generateConstCheck(field, `${varName}inner_`, defaultEndianness, `${indent}    `));
    lines.push(`${indent}    ${isOptionByCondition(field) ? `Some(${varName}inner_)` : `${varName}inner_`}`);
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
      const decoderArgForVariants = byteBudget ? "&mut sub_decoder" : "decoder";
      if (byteBudget) {
        const budgetFieldName = toRustLocalName(byteBudget.field);
        lines.push(`${indent}// byte_budget: read exactly ${byteBudget.field} bytes for variant decoding`);
        lines.push(`${indent}let budget_slice = decoder.read_bytes_slice(${budgetFieldName} as usize)?;`);
        lines.push(`${indent}let mut sub_decoder = decoder.enter_region(budget_slice, BitOrder::${mapBitOrder(fieldAny.bit_order || schema.config?.bit_order || "msb_first")});`);
      }

      if (discriminator.field) {
        // Field-based discriminator - generate inline if-else chain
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
                const rustPrevFieldName = toRustLocalName(prevField.name);
                if (["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64"].includes(prevField.type as string)) {
                  ctxLines.push(`${vi}union_ctx.insert("${prevField.name}".to_string(), ${rustPrevFieldName} as u64);`);
                }
              }
            }
            ctxLines.push(`${vi}${enumName}::${vTypeName}(${vDecodeTypeName}::decode_with_decoder_and_context(${decoderArgForVariants}, Some(&union_ctx))?)`);
            return ctxLines;
          } else {
            return [`${vi}${enumName}::${vTypeName}(${vDecodeTypeName}::decode_with_decoder(${decoderArgForVariants})?)`];
          }
        }

        lines.push(...generateFieldDispatch(fieldAny, varName, indent, containingTypeName, schema, rustVariantDecodeExpr));
      } else if (needsCtx) {
        // Peek-based with context - delegate to enum
        lines.push(`${indent}// Build context for discriminated union variants`);
        lines.push(`${indent}let mut union_ctx: HashMap<std::string::String, u64> = HashMap::new();`);
        if (allFields) {
          for (const prevField of allFields) {
            if (prevField.name === field.name) break;
            if (!prevField.name) continue;
            const rustFieldName = toRustLocalName(prevField.name);
            if (["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64"].includes(prevField.type as string)) {
              lines.push(`${indent}union_ctx.insert("${prevField.name}".to_string(), ${rustFieldName} as u64);`);
            }
          }
        }
        lines.push(`${indent}let ${varName} = ${enumName}::decode_with_decoder_and_context(${decoderArgForVariants}, Some(&union_ctx))?;`);
      } else {
        // Peek-based without context - delegate to enum
        lines.push(`${indent}let ${varName} = ${enumName}::decode_with_decoder(${decoderArgForVariants})?;`);
      }
      if (byteBudget) {
        lines.push(`${indent}decoder.leave_region(&sub_decoder);`);
      }
      break;
    }

    default: {
      lines.push(...generateDecodeTypeReferenceField(field, varName, indent, containingTypeName, schema));
      break;
    }
  }

  lines.push(...generateConstCheck(field, varName, defaultEndianness, indent));

  return lines;
}

/**
 * Generates a check that a const field was decoded to the schema's value. A
 * choice that tries each variant depends on it.
 */
function generateConstCheck(field: Field, varName: string, defaultEndianness: string, indent: string): string[] {
  const constValue = (field as any).const;
  if (constValue == null) return [];
  const differs =
    field.type === "string" ? `${varName} != ${rustStringLiteral(constValue)}`
    : Array.isArray(constValue) ? `${varName}.as_slice() != &[${rustConstItems(field)}]`
    : `${varName} != ${generateConstFieldExpression(field, defaultEndianness)}`;
  return [
    `${indent}if ${differs} {`,
    `${indent}    return Err(binschema_runtime::BinSchemaError::InvalidValue(format!("{}{:?}", ${rustStringLiteral(constMismatchMessage(field))}, ${varName})));`,
    `${indent}}`,
  ];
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
  containingTypeName: string,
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
    return generateFieldUnionDecode(typeDef, typeName, varName, indent, containingTypeName, schema);
  }

  const isComposite = typeDef && "sequence" in typeDef;
  const needsSplit = isComposite && typeNeedsInputOutputSplit(field.type, schema);
  const decodeName = needsSplit ? `${typeName}Output` : typeName;
  lines.push(`${indent}let ${varName} = ${decodeName}::decode_with_decoder(decoder)?;`);
  return lines;
}

/**
 * Generates decoding code for a field's inner value (used for conditional fields)
 * Uses an inner_ suffix for the variable name to avoid conflicts
 */
function generateDecodeFieldInner(field: Field, defaultEndianness: string, indent: string, containingTypeName: string, schema: BinarySchema, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const varName = `${toRustLocalName(field.name)}inner_`;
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
    return generateDecodeTypeReferenceField(field, varName, indent, containingTypeName, schema);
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
      lines.push(...generateDecodeCompressed(field, varName, defaultEndianness, indent, schema));
      break;

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Rust conditional field decoding");
  }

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
  lines.push(`${indent}let outer_view = decoder.view_input();`);

  if (offsetFrom === "current_position") {
    lines.push(`${indent}decoder.seek(decoder.position() + offset)?;`);
  } else {
    // message_start
    lines.push(`${indent}decoder.seek(offset)?;`);
  }

  lines.push(``);
  lines.push(`${indent}// Decode the target type at the referenced position`);
  lines.push(`${indent}let ${varName} = ${targetDecodeName}::decode_with_decoder(decoder)?;`);
  lines.push(``);
  lines.push(`${indent}// Restore position`);
  lines.push(`${indent}decoder.restore(outer_view);`);

  return lines;
}

/** Decodes an optional: its presence, and then the value as the field that `optionalValue` gives. */
function generateDecodeOptional(field: any, varName: string, endianness: string, indent: string, schema: BinarySchema): string[] {
  const value = optionalValue({ ...field, endianness });
  return [
    `${indent}let has_value = ${field.presence_type === "bit" ? "decoder.read_bits(1)?" : "decoder.read_uint8()?"} != 0;`,
    `${indent}let ${varName} = if has_value {`,
    // The value is bound to a local named after the field, which is gone after this branch
    ...generateDecodeField(value, endianness, `${indent}    `, "", schema),
    `${indent}    Some(${toRustLocalName(field.name)})`,
    `${indent}} else {`,
    `${indent}    None`,
    `${indent}};`,
  ];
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
        const lengthFieldRust = toRustLocalName(lengthField);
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
      // Bulk read; the text ends at the first zero
      lines.push(`${indent}let mut bytes = decoder.read_bytes_vec(${length})?;`);
      lines.push(`${indent}bytes.truncate(bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len()));`);
      lines.push(generateBytesToString(varName, "bytes", encoding, indent));
      break;
    }

    case "field_referenced": {
      // Length is determined by another field that was already decoded
      const lengthField = field.length_field;
      const lengthFieldRust = toRustLocalName(lengthField);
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

  // Items that may take no input: no count or terminator bounds how many follow.
  // (A byte_length_prefixed array checks this in its frame.)
  const guardsProgress = kind !== "fixed" && kind !== "byte_length_prefixed" && minArrayItemBits(field, schema) === 0;
  const cursorVar = `${varName}cursor`;
  if (guardsProgress) {
    lines.push(`${indent}let mut ${cursorVar} = None;`);
  }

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
      const lengthFieldRust = toRustLocalName(lengthField);
      if (bulkBytes) {
        return [...lines, ...readBulkBytes(`${lengthFieldRust} as usize`)];
      }
      lines.push(`${indent}let mut ${varName} = Vec::with_capacity(${capacityHint(`${lengthFieldRust} as usize`, items, schema)});`);
      lines.push(`${indent}for _ in 0..${lengthFieldRust} as usize {`);
    } else {
      // Field is in parent context - look it up from ctx. Strip the `_root.`
      // prefix when present so the lookup key is just the leaf field name; the
      // root struct's instance dispatcher inserts its own scalar fields under
      // those bare names.
      const ctxKey = isRootRef ? lengthField.slice("_root.".length) : lengthField;
      lines.push(`${indent}// Length field "${lengthField}" is from parent context`);
      lines.push(`${indent}let ${varName}length = ctx`);
      lines.push(`${indent}    .and_then(|c| c.get("${ctxKey}"))`);
      lines.push(`${indent}    .copied()`);
      lines.push(`${indent}    .ok_or_else(|| binschema_runtime::BinSchemaError::ContextMissing("${ctxKey}".to_string()))? as usize;`);
      if (bulkBytes) {
        return [...lines, ...readBulkBytes(`${varName}length`)];
      }
      lines.push(`${indent}let mut ${varName} = Vec::with_capacity(${capacityHint(`${varName}length`, items, schema)});`);
      lines.push(`${indent}for _ in 0..${varName}length {`);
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

    if (itemType2 === "uint8" && !isDeltaTransform) {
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
    // The items have to fill the declared bytes exactly, and cannot read past them
    lines.push(`${indent}let ${varName}byte_length = ${emitLengthPrefixRead(field, rustEndianness, aligned)} as usize;`);
    lines.push(`${indent}let mut ${varName}frame = decoder.enter_frame(${varName}byte_length)?;`);
    lines.push(`${indent}let mut ${varName}: Vec<${itemType}> = Vec::new();`);
    lines.push(`${indent}while decoder.next_in_frame(&mut ${varName}frame)? {`);
  } else if (kind === "length_prefixed_items") {
    // Each item has a length prefix
    lines.push(`${indent}let count = ${emitLengthPrefixRead(field, rustEndianness, aligned)} as usize;`);
    lines.push(`${indent}let mut ${varName} = Vec::with_capacity(decoder.capacity_hint(count));`);
    lines.push(`${indent}for _ in 0..count {`);
  } else if (kind === "computed_count") {
    const fields: Field[] = (schema.types[containingTypeName ?? ""] as any)?.sequence ?? [];
    lines.push(...rustCount("count", field.count_expr || "0", fields, schema, indent));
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

  // An item of length_prefixed_items has to take exactly the bytes its prefix says
  if (kind === "length_prefixed_items") {
    lines.push(`${indent}    let item_length = ${emitDecoderRead(field.item_length_type, rustEndianness, aligned)} as usize;`);
    lines.push(`${indent}    let ${varName}item_frame = decoder.enter_frame(item_length)?;`);
  }

  if (guardsProgress) {
    lines.push(`${indent}    decoder.next_item(&mut ${cursorVar})?;`);
  }

  // Decode item
  const itemLines = generateDecodeArrayItem(itemField(field), endianness, `${indent}    `, schema, containingTypeName, aligned && itemsAligned(field, schema));
  lines.push(...itemLines);
  if (kind === "length_prefixed_items") {
    lines.push(`${indent}    decoder.leave_frame(${varName}item_frame)?;`);
  }
  if (isDeltaTransform) {
    // The decoded value is a delta; reconstruct the absolute via a running i64
    // sum, then cast back to the item's Rust type.
    lines.push(`${indent}    item_delta_run = item_delta_run.wrapping_add(item as i64);`);
    lines.push(`${indent}    ${varName}.push(item_delta_run as ${itemType});`);
  } else {
    lines.push(`${indent}    ${varName}.push(item);`);
  }

  // For variant_terminated arrays, check if the decoded item is a terminal variant and break
  if (kind === "variant_terminated" && field.terminal_variants && Array.isArray(field.terminal_variants)) {
    const terminalVariants = field.terminal_variants as string[];
    const lastItem = `${varName}[${varName}.len() - 1]`;
    lines.push(`${indent}    // Check if item is a terminal variant`);
    lines.push(`${indent}    match &${lastItem} {`);
    for (const tv of terminalVariants) {
      const rustVariantName = toRustTypeName(tv);
      lines.push(`${indent}        ${itemType}::${rustVariantName}(_) => break,`);
    }
    lines.push(`${indent}        _ => {}`);
    lines.push(`${indent}    }`);
  }

  // For null_terminated arrays with terminal_variants, also check if the decoded item is a terminal
  // variant and break (the null byte check at the start of the loop handles the normal case, but
  // terminal variants like LabelPointer end the array without a null byte)
  if (kind === "null_terminated" && field.terminal_variants && Array.isArray(field.terminal_variants)) {
    const terminalVariants = field.terminal_variants as string[];
    const lastItem = `${varName}[${varName}.len() - 1]`;
    lines.push(`${indent}    // Check if item is a terminal variant (ends array without null byte)`);
    lines.push(`${indent}    match &${lastItem} {`);
    for (const tv of terminalVariants) {
      const rustVariantName = toRustTypeName(tv);
      lines.push(`${indent}        ${itemType}::${rustVariantName}(_) => break,`);
    }
    lines.push(`${indent}        _ => {}`);
    lines.push(`${indent}    }`);
  }

  lines.push(`${indent}}`);
  if (kind === "byte_length_prefixed") {
    lines.push(`${indent}decoder.leave_frame(${varName}frame)?;`);
  }

  return lines;
}

/**
 * Generates decoding code for a single array item
 */
function generateDecodeArrayItem(items: any, defaultEndianness: string, indent: string, schema: BinarySchema, containingTypeName?: string, byteAligned?: boolean): string[] {
  const lines: string[] = [];
  const endianness = items.endianness ?? defaultEndianness;
  const rustEndianness = mapEndianness(endianness);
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
      const enumName = inlineEnumName(containingTypeName || "", items.name || "");
      lines.push(`${indent}let item = ${enumName}::decode_with_decoder(decoder)?;`);
      break;
    }
    case "discriminated_union": {
      // Discriminated union - use generated enum name
      const enumName = inlineEnumName(containingTypeName || "", items.name || "");
      if (items.discriminator?.field) {
        return generateFieldUnionDecode(items, enumName, "item", indent, containingTypeName || "", schema);
      }
      lines.push(`${indent}let item = ${enumName}::decode_with_decoder(decoder)?;`);
      break;
    }
    // What these need besides the value stays in a block of their own
    case "string":
      lines.push(`${indent}let item = {`);
      lines.push(...generateDecodeString(items, "text", endianness, `${indent}    `, aligned));
      lines.push(`${indent}    text`);
      lines.push(`${indent}};`);
      break;
    case "bytes":
      return generateDecodeArrayItem({ ...items, type: "array", items: { type: "uint8" } }, endianness, indent, schema, containingTypeName, aligned);
    case "optional":
      lines.push(`${indent}let item = {`);
      lines.push(...generateDecodeOptional({ ...items, name: "inner" }, "inner", endianness, `${indent}    `, schema));
      lines.push(`${indent}    inner`);
      lines.push(`${indent}};`);
      break;
    case "array":
      lines.push(`${indent}let item = {`);
      lines.push(...generateDecodeArray(items, "inner", endianness, rustEndianness, `${indent}    `, schema, containingTypeName, false, aligned));
      lines.push(`${indent}    inner`);
      lines.push(`${indent}};`);
      break;
    default:
      lines.push(...generateDecodeTypeReferenceField(items, "item", indent, containingTypeName || "", schema));
      break;
  }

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

