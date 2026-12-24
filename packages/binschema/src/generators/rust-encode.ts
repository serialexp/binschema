// ABOUTME: Generates the encoding half of the Rust types
// ABOUTME: One emitter for every place a value can stand: a field, an optional or conditional value, an array item

import { type BinarySchema, type Field, isSignedVarlengthEncoding } from "../schema/binary-schema.js";
import { assertNever, isBuiltinFieldType } from "../schema/field-types.js";
import { missingConditionalMessage } from "./conditional-value.js";
import { requiredItems, wrongLengthMessage } from "./fixed-length.js";
import { arrayAliasDepth, resolveAlias } from "../schema/type-alias.js";
import {
  itemField, optionalValue, textPath,
} from "./rust-common.js";
import {
  combineNeeds, contextNeeds, encoderNeeds, fieldsUpToTarget, findsPathsIntoSiblings, outerReads, ownNeeds, parseParentPath, parseSelector, takesContext, typeContextNeeds, unionMembers, usesCompression,
  type Aspect, type ContextNeeds, type ItemReads, type SelectorTarget, aspectName, readName,
} from "./rust-encode-context.js";
import { nothingToPointTo, pointerLayout } from "./back-reference.js";
import { arrayDefinition, isPointedTo, isRequiredPointer, pointsToLatest } from "./encode-context.js";
import { fieldByPath, fieldsOf, heldFields, holdsEncodedSize, isNumberField, isPathIntoSibling, isPlacedItem, measuredParentFields, measuredParentPaths, measuresItems, pathSteps, placedSizeFields, summedContent } from "./length-target.js";
import { hasPadding, refusePaddingBehindLength } from "./measurable-size.js";
import { fieldAlignments, itemsAligned } from "./rust-alignment.js";
import { convertConditionalToRust, isFieldConditional, isOptionByCondition, rustCountValue } from "./rust-expression.js";
import { statedLength } from "./stated-length.js";
import { type Direction, inlineEnumFor, rustTypeFor } from "./rust-direction.js";
import {
  mapBitOrder, mapEndianness, mapPrimitiveToRustType, rustConstItems, rustStringLiteral, toRustFieldName, toRustTypeName,
} from "./rust-names.js";

/*
 * Vocabulary of this file.
 *
 * A *place* is a Rust expression for the value itself: `self.name`, or `*item` for what the
 * reference `item` leads to. `receiver` and `borrow` give what a method call and a function
 * argument want instead.
 *
 * All statements write to a variable `encoder`. To encode something apart, a block shadows it.
 * Contexts work the same way: `ctx` is what the function was given, and `child_ctx` is that
 * with the fields of the struct being encoded, for the types nested in it.
 */

const BY_TYPE = "binschema_runtime::context::ByType";
const ITEM = "binschema_runtime::context::Item";
const FIELD_SIZE = "binschema_runtime::context::FieldSize";
const HELD_CONTENT = "binschema_runtime::context::HeldContent";
const ITEM_SIZES = "binschema_runtime::context::ItemSizes";

const receiver = (place: string) => place.replace(/^\*/, "");
const borrow = (place: string) => (place.startsWith("*") ? place.slice(1) : `&${place}`);
const deeper = (indent: string) => indent + "    ";
const mentions = (lines: string[], name: string) => lines.some((line) => new RegExp(`\\b${name}\\b`).test(line));

/** `lines` in a block of their own if they declare variables, which would otherwise shadow those around them. */
function scoped(lines: string[], indent: string): string[] {
  if (!lines.some((line) => line.startsWith(`${indent}let `))) return lines;
  return [`${indent}{`, ...lines.map((line) => `    ${line}`), `${indent}}`];
}

// ===== Writing numbers =====

/**
 * The statement that writes a number of a fixed-width type, by the methods that
 * skip the check for a partly written byte when there is none.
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
      // A method call binds tighter than the `*` of a place
      case "float32": return `encoder.write_u32_${suffix}((${value}).to_bits());`;
      case "uint64": return `encoder.write_u64_${suffix}(${value});`;
      case "int64": return `encoder.write_u64_${suffix}(${value} as u64);`;
      case "float64": return `encoder.write_u64_${suffix}((${value}).to_bits());`;
    }
  }
  if (type === "uint8" || type === "int8") return `encoder.write_${type}(${value});`;
  return `encoder.write_${type}(${value}, Endianness::${rustEndianness});`;
}

const LENGTH_WIDTHS: Record<string, number> = { uint8: 1, uint16: 2, uint32: 4, uint64: 8 };

/**
 * The statement that writes a length, count, size or position in the integer type that
 * carries it. The generated code returns an error when the type cannot hold the value.
 */
function emitLengthWrite(lengthType: string, varlengthEncoding: string | undefined, valueExpr: string, rustEndianness: string): string {
  const operand = /^[\w.()#]+$/.test(valueExpr) ? valueExpr : `(${valueExpr})`;
  if (lengthType === "varlength") {
    return isSignedVarlengthEncoding(varlengthEncoding)
      ? `encoder.write_varlength_signed(${operand} as i64, "${varlengthEncoding}")?;`
      : `encoder.write_varlength(${operand} as u64, "${varlengthEncoding || "der"}")?;`;
  }
  if (!(lengthType in LENGTH_WIDTHS)) throw new Error(`Rust generator: unsupported length type '${lengthType}'`);
  return `encoder.write_length(${operand} as u64, ${LENGTH_WIDTHS[lengthType]}, Endianness::${rustEndianness})?;`;
}

function emitLengthPrefixWrite(field: any, lenExpr: string, rustEndianness: string): string {
  return emitLengthWrite(field.length_type || "uint8", field.length_encoding, lenExpr, rustEndianness);
}

/** Lines that add a computed length's `offset` to `varName`, failing below zero. */
function emitLengthOffset(varName: string, offset: number | undefined, indent: string): string[] {
  return offset ? [`${indent}let ${varName} = binschema_runtime::offset_length(${varName}, ${offset})?;`] : [];
}

/** What position_of first<T>/last<T> writes when no item matches: all ones, up to 32 bits. */
function notFoundPosition(fieldType: string): string {
  switch (fieldType) {
    case "uint8": return "0xFF";
    case "uint16": return "0xFFFF";
    default: return "0xFFFFFFFF";
  }
}

const FIXED_SIZES: Record<string, number> = {
  uint8: 1, int8: 1, bool: 1, uint16: 2, int16: 2, uint32: 4, int32: 4, float32: 4, uint64: 8, int64: 8, float64: 8,
};

/** The encoded size in bytes of a field that has the same one whatever its value, or null. */
function staticFieldSize(field: Field): number | null {
  const { conditional, const: constValue, kind, length, items } = field as any;
  if (conditional != null) return null;
  if (field.type in FIXED_SIZES) return FIXED_SIZES[field.type];
  if (field.type === "string" && kind === "fixed") return length ?? null;
  if (field.type === "array" && (kind === "fixed" || constValue != null) && items?.type in FIXED_SIZES) {
    const count = length ?? (Array.isArray(constValue) ? constValue.length : null);
    return count === null ? null : count * FIXED_SIZES[items.type];
  }
  return null;
}

// ===== Functions =====

/** What the encoding statements of a type need to know about it. */
interface EncodeScope {
  fields: Field[];
  schema: BinarySchema;
  /** The type in the schema, which the enums of its inline unions are named after. */
  typeName: string;
  /** Which of the Rust types of that type the value has. */
  direction: Direction;
  endianness: string;
  bitOrder: string;
  /** What the value's fields are read from: `self`, or the binding of a variant. */
  base: string;
  /** The context for nested types, as an argument. */
  context: string;
  /** What the array being encoded is called in the context, when that is not its field's name. */
  arrayName?: string;
  /** Whether to add where the items of the array start to the variable `positions`. */
  recordsPositions?: boolean;
}

/** The part of it that says where the fields of a struct are. */
type StructPlace = Pick<EncodeScope, "fields" | "schema" | "base">;

function encodeScope(fields: Field[], typeName: string, schema: BinarySchema, direction: Direction): EncodeScope {
  // Only a struct has fields for `../` to refer to
  const definition = schema.types[typeName] as any;
  const framed = definition?.sequence !== undefined
    && (findsPathsIntoSiblings(fields) || fields.some((field) => contextNeeds(field, schema).parents));
  return {
    fields, schema, typeName, direction,
    endianness: schema.config?.endianness || "big_endian",
    bitOrder: mapBitOrder(schema.config?.bit_order || "msb_first"),
    base: "self",
    context: framed ? "&child_ctx" : "ctx",
    // A named array goes by the field that holds it
    ...(definition?.sequence === undefined ? { arrayName: "ctx.array_name()" } : {}),
  };
}

const newEncoder = (scope: EncodeScope) => `BitStreamEncoder::new(BitOrder::${scope.bitOrder})`;

/** The public encoding functions of a type, around the statements that write it to `encoder`. */
function encodeFunctions(needs: ContextNeeds, schema: BinarySchema, body: string[]): string[] {
  const bitOrder = mapBitOrder(schema.config?.bit_order || "msb_first");
  if (!takesContext(needs)) {
    return [
      `    pub fn encode_measuring(&self) -> Result<Vec<u8>> {`,
      `        self.encode()`,
      `    }`,
      ``,
      `    pub fn encode(&self) -> Result<Vec<u8>> {`,
      `        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`,
      `        self.encode_into(&mut encoder)?;`,
      `        Ok(encoder.finish())`,
      `    }`,
      ``,
      `    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`,
      ...body,
      `        Ok(())`,
      `    }`,
      ``,
    ];
  }
  const compression = usesCompression(needs) ? ".with_compression()" : "";
  return [
    `    /// For a caller that only wants the size: what refers to an enclosing struct is left out.`,
    `    pub fn encode_measuring(&self) -> Result<Vec<u8>> {`,
    `        self.encode_with_context(&EncodeContext::measuring()${compression})`,
    `    }`,
    ``,
    `    pub fn encode(&self) -> Result<Vec<u8>> {`,
    `        self.encode_with_context(&EncodeContext::new()${compression})`,
    `    }`,
    ``,
    `    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {`,
    `        self.encode_into_with_context(encoder, &EncodeContext::new()${compression})`,
    `    }`,
    ``,
    `    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {`,
    `        let mut encoder = BitStreamEncoder::new(BitOrder::${bitOrder});`,
    `        self.encode_into_with_context(&mut encoder, ctx)?;`,
    `        Ok(encoder.finish())`,
    `    }`,
    ``,
    `    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {`,
    ...(mentions(body, "ctx") ? [] : [`        let _ = ctx;`]),
    ...body,
    `        Ok(())`,
    `    }`,
    ``,
  ];
}

/** What encoding these fields of a type needs. */
function fieldNeeds(fields: Field[], schema: BinarySchema): ContextNeeds {
  return combineNeeds([ownNeeds(fields, schema), ...fields.map((field) => contextNeeds(field, schema))]);
}

/** What encoding the struct with all these fields needs. */
function structNeeds(fields: Field[], typeName: string, schema: BinarySchema): ContextNeeds {
  return combineNeeds([fieldNeeds(fields, schema), ...(schema.types[typeName] ? [typeContextNeeds(typeName, schema)] : [])]);
}

/** The encoding functions of a struct, or of the struct around what an alias stands for. */
export function generateStructEncoder(fields: Field[], typeName: string, schema: BinarySchema, direction: Direction): string[] {
  const body = encodeBody(fields.map((_, index) => index), encodeScope(fields, typeName, schema, direction), "        ");
  return encodeFunctions(structNeeds(fields, typeName, schema), schema, body);
}

/** The encoding functions of a tuple struct around a string. */
export function generateStringNewtypeEncoder(definition: any, typeName: string, schema: BinarySchema): string[] {
  const scope = encodeScope([], typeName, schema, "Output");
  return encodeFunctions(typeContextNeeds(typeName, schema), schema, encodeValue(definition, "self.0", scope, "        ", false));
}

/** The encoding functions of an enum of numbers. */
export function generateNumberEnumEncoder(repr: string, rustRepr: string, schema: BinarySchema): string[] {
  const endianness = mapEndianness(schema.config?.endianness || "big_endian");
  return encodeFunctions(ownNeeds([], schema), schema, [`        ${emitEncoderWrite(repr, `*self as ${rustRepr}`, endianness, false)}`]);
}

/** The method that remembers where a value is written in full. */
function recordCompression(schema: BinarySchema): string {
  return pointsToLatest(schema) ? "record_latest_compression" : "record_compression";
}

/** The bytes of a value without any back reference in it, by which back references find it. */
function bytesInFull(value: string, typeName: string, context: string, schema: BinarySchema): string {
  return takesContext(typeContextNeeds(typeName, schema))
    ? `${value}.encode_with_context(&${context.replace(/^&/, "")}.in_full())?`
    : `${value}.encode()?`;
}

/** The statement that writes a value with the encoder of its type, given the context as an argument. */
function encodeCall(value: string, needs: ContextNeeds, context: string): string {
  return takesContext(needs) ? `${value}.encode_into_with_context(encoder, ${context})?;` : `${value}.encode_into(encoder)?;`;
}

/** The statements that write a value of a named type and remember where, if a back reference may point to it. */
function encodeNamed(value: string, typeName: string, context: string, schema: BinarySchema, indent: string): string[] {
  const call = encodeCall(value, typeContextNeeds(typeName, schema), context);
  if (!isPointedTo(typeName, schema)) return [`${indent}${call}`];
  const record = `${context.replace(/^&/, "")}.${recordCompression(schema)}(&bytes, encoder);`;
  if ((schema.types[typeName] as any).type === "string") {
    return [
      `${indent}{`,
      `${indent}    // A later back reference may point here`,
      `${indent}    let bytes = ${value}.encode()?;`,
      `${indent}    ${record}`,
      `${indent}    encoder.write_slice(&bytes);`,
      `${indent}}`,
    ];
  }
  return [
    `${indent}if ${context.replace(/^&/, "")}.has_compression() {`,
    `${indent}    // A later back reference may point here`,
    `${indent}    let bytes = ${bytesInFull(value, typeName, context, schema)};`,
    `${indent}    ${record}`,
    `${indent}}`,
    `${indent}${call}`,
  ];
}

/** The encoding functions of the enum `enumName` of a union, plus the name of the type it holds. */
export function generateUnionEncoder(enumName: string, memberTypes: string[], schema: BinarySchema): string[] {
  const needs = contextNeeds({ type: "choice", choices: memberTypes.map((type) => ({ type })) }, schema);
  const arms = memberTypes.flatMap((type) => [
    `            ${enumName}::${toRustTypeName(type)}(v) => {`,
    ...encodeNamed("v", type, "ctx", schema, "                "),
    `            }`,
  ]);
  return [
    ...encodeFunctions(needs, schema, [`        match self {`, ...arms, `        }`]),
    `    /// The schema's name for the type of this value.`,
    `    pub fn type_name(&self) -> &'static str {`,
    `        match self {`,
    ...memberTypes.map((type) => `            ${enumName}::${toRustTypeName(type)}(_) => "${type}",`),
    `        }`,
    `    }`,
    ``,
  ];
}

/** The encoding functions of a tuple struct around the target of a back reference. */
export function generateBackReferenceEncoder(definition: any, typeName: string, schema: BinarySchema, direction: Direction): string[] {
  const body = encodeBackReference(definition, "self.0", encodeScope([], typeName, schema, direction), "        ");
  return encodeFunctions(typeContextNeeds(typeName, schema), schema, body);
}

/**
 * The statements that write a pointer to where `value` was written before. Without one that
 * is within reach they write the value in full, or fail where only a pointer can stand.
 */
function encodeBackReference(definition: any, value: string, scope: EncodeScope, indent: string): string[] {
  const { schema } = scope;
  const { storage, size, mask, marker, relative } = pointerLayout(definition);
  const context = scope.context.replace(/^&/, "");
  const rustEndianness = mapEndianness(definition.endianness || scope.endianness);
  const offset = relative ? `${context}.compression_distance(bytes, encoder, ${size})` : `${context}.compression_offset(bytes)`;
  const target = definition.target_type;
  const inner = deeper(indent);
  const inFull = `${deeper(inner)}${encodeCall(value, typeContextNeeds(target, schema), scope.context)}`;
  return [
    `${indent}{`,
    `${inner}let target_bytes = if ${context}.has_compression() { Some(${bytesInFull(value, target, context, schema)}) } else { None };`,
    `${inner}let offset = target_bytes.as_deref().and_then(|bytes| ${offset}).filter(|offset| offset & ${mask} == *offset);`,
    `${inner}if let Some(offset) = offset {`,
    `${inner}    ${emitEncoderWrite(storage, `${marker} | offset as ${mapPrimitiveToRustType(storage)}`, rustEndianness, false)}`,
    ...(isRequiredPointer(definition, schema) ? [
      `${inner}} else if target_bytes.is_none() {`,
      `${inner}    // For the bytes of a value around this one`,
      inFull,
      `${inner}} else if ${context}.is_measuring() {`,
      `${inner}    // What it points to may come once this is written`,
      `${inner}    ${emitEncoderWrite(storage, marker, rustEndianness, false)}`,
      `${inner}} else {`,
      `${inner}    return Err(BinSchemaError::InvalidValue(${JSON.stringify(nothingToPointTo(definition))}.to_string()));`,
    ] : [
      `${inner}} else {`,
      `${inner}    if let Some(bytes) = &target_bytes {`,
      `${inner}        ${context}.${recordCompression(schema)}(bytes, encoder);`,
      `${inner}    }`,
      inFull,
    ]),
    `${inner}}`,
    `${indent}}`,
  ];
}

/**
 * For every length with a from_after_field, a function `_post_<field>_bytes` that encodes
 * what it covers. The conversion from Input to Output takes the length from it.
 */
export function generateFromAfterContentHelpers(fields: Field[], typeName: string, schema: BinarySchema): string[] {
  const scope = encodeScope(fields, typeName, schema, "Input");
  return fields.flatMap((field) => {
    const fromAfter = fromAfterIndexOf(field, fields);
    if (fromAfter === undefined) return [];
    const covered = contentIndices(fields, field, fromAfter);
    // How much padding there is depends on where the content starts
    const before = covered.some((index) => hasPadding(fields[index], schema)) ? fields.flatMap((_, index) => (covered.includes(index) ? [] : [index])) : [];
    const body = prepared([
      ...passFields(before, scope, "        "),
      ...(before.length > 0 ? [`        encoder.forget_written();`] : []),
      ...encodeFields(covered, scope, "        "),
    ], scope, "        ", positionPrepass);
    const compression = usesCompression(structNeeds(fields, typeName, schema)) ? ".with_compression()" : "";
    return [
      ``,
      `    pub(crate) fn _post_${toRustFieldName(field.name)}_bytes(&self) -> Result<Vec<u8>> {`,
      `        let mut content = ${newEncoder(scope)};`,
      ...(mentions(body, "ctx") ? [`        let ctx = &EncodeContext::measuring()${compression};`] : []),
      ...(mentions(body, "encoder") ? [`        let encoder = &mut content;`] : []),
      ...body,
      `        Ok(content.finish())`,
      `    }`,
    ];
  });
}

// ===== Fields =====

/** The statements that write the fields at `indices`, after what they need to be known first. */
function encodeBody(indices: number[], scope: EncodeScope, indent: string): string[] {
  return prepared(encodeFields(indices, scope, indent), scope, indent, positionPrepass);
}

/** `statements` that write fields of a struct, after the variables and the context that they use. */
function prepared(statements: string[], scope: EncodeScope, indent: string, positions: typeof positionPrepass = () => []): string[] {
  const body = [
    ...(mentions(statements, "child_ctx") ? [...parentFrame(scope, indent), ...positions(scope, indent)] : []),
    ...statements,
  ];
  return [
    ...fieldIdAccumulator(statements, indent),
    ...placedSizeFields(scope.fields, scope.schema)
      .filter((field) => mentions(body, sizeVariable(field)))
      .map((field) => `${indent}let ${sizeVariable(field)} = ${FIELD_SIZE}::new();`),
    ...heldContents(body, scope, indent),
    ...body,
  ];
}

/** The variable with the FieldSize of a field whose size depends on where it is. */
function sizeVariable(field: Field): string {
  return `size_of_${field.name}`;
}

/** The variable with the HeldContent of a field, see heldFields(). */
function heldVariable(field: Field): string {
  return `held_${field.name}`;
}

/** The statements that declare the held contents that `lines` use. */
function heldContents(lines: string[], { fields, schema }: EncodeScope, indent: string): string[] {
  return heldFields(fields, schema, true)
    .filter((field) => mentions(lines, heldVariable(field)))
    .map((field) => `${indent}let ${heldVariable(field)} = ${HELD_CONTENT}::new();`);
}

/**
 * When a held field goes in the message as it was measured: "always", or under a condition. The
 * positions in it are only right once the length in front of it is written, and so are the
 * back references. Undefined for a field that is not held.
 */
function holdCondition(field: Field, { fields, typeName, schema }: EncodeScope): string | undefined {
  if (!heldFields(fields, schema, true).includes(field)) return undefined;
  const needs = contextNeeds(field, schema);
  if (usesCompression(needs)) return "ctx.is_in_full()";
  if (!takesContext(needs) && !needs.offset) return "always";
  return takesContext(structNeeds(fields, typeName, schema)) ? "ctx.is_measuring()" : undefined;
}

/** An expression for the encoded size of the field at `place`: that of what it holds, where it can, or else `anew`. */
function heldSize(field: Field, place: string, context: string, scope: EncodeScope, indent: string, anew: string): string {
  const condition = holdCondition(field, scope);
  if (condition === undefined) return anew;
  const inner = deeper(indent);
  const encode = encodeValue(field, place, { ...scope, context }, deeper(inner), false);
  const size = [
    `${heldVariable(field)}.size(encoder, |encoder: &mut BitStreamEncoder| {`,
    ...encode,
    `${inner}    Ok(())`,
    `${inner}})?`,
  ].join("\n");
  return condition === "always" ? size : `if ${condition} { ${size} } else { ${anew} }`;
}

/** The statements that write a field, or that add what it was measured as if that is held. */
function writeHeld(field: Field, scope: EncodeScope, indent: string, statements: string[]): string[] {
  if (holdCondition(field, scope) === undefined) return statements;
  return [
    `${indent}if let Some(content) = ${heldVariable(field)}.take() {`,
    `${indent}    encoder.append_content(&content);`,
    `${indent}} else {`,
    ...statements.map((line) => `    ${line}`),
    `${indent}}`,
  ];
}

/** Whether a trial run needs no size of what this path, or array, leads to: no width depends on it. */
function isLeftOutOfTrials(path: string, schema: BinarySchema): boolean {
  return !outerReads(schema).widths.has(path);
}

/** Statements that measure what `name` is, except in a trial run that does not need it. */
function unlessLeftOut(name: string, statements: string[], schema: BinarySchema, indent: string): string[] {
  if (statements.length === 0 || !isLeftOutOfTrials(name, schema)) return statements;
  return [`${indent}if !ctx.only_sizes() {`, ...statements.map((line) => `    ${line}`), `${indent}}`];
}

/** The statement that measures such a field for the types inside this struct, with the context `context`. */
function measurePlaced(field: Field, scope: EncodeScope, indent: string, context: string, from: number): string {
  if (hasPadding(field, scope.schema)) return `${sizeVariable(field)}.measure(|| Ok(${paddedSize(field, { ...scope, context }, indent, from)}))?;`;
  const value = parentField(field, scope, indent, "length", (place, inner) => fieldValue(field, place, "length", context, scope, inner));
  return `${sizeVariable(field)}.measure(|| (${value}).length())?;`;
}

/**
 * An expression for the encoded size of a field with padding in it. How much that is depends
 * on where the field starts, so it is measured behind the fields from the one at index `from`
 * on, which `encoder` is at.
 */
function paddedSize(field: Field, scope: EncodeScope, indent: string, from: number): string {
  const inner = deeper(indent);
  const before = scope.fields.slice(0, scope.fields.indexOf(field)).flatMap((_, index) => (index >= from ? [index] : []));
  const lines = [
    ...passFields(before, scope, inner),
    `${inner}let start = encoder.bit_offset();`,
    ...encodeField(field, false, scope, inner),
  ];
  const measured = "(encoder.bit_offset() - start).div_ceil(8)";
  const condition = holdCondition(field, scope);
  const held = condition === undefined ? [] : [
    `${indent}${condition === "always" ? "" : `if ${condition} `}{`,
    `${inner}let mut scratch = encoder.continued();`,
    `${inner}let encoder = &mut scratch;`,
    ...passFields(before, scope, inner),
    `${inner}${heldVariable(field)}.size(encoder, |encoder: &mut BitStreamEncoder| {`,
    ...encodeField(field, false, scope, deeper(inner)),
    `${inner}    Ok(())`,
    `${inner}})?`,
    `${indent}}`,
  ];
  if (condition === "always") return held.join("\n").trimStart();
  return [
    ...(held.length > 0 ? [`${held.join("\n").trimStart()} else {`] : ["{"]),
    ...measuringContexts(lines, scope, inner),
    `${inner}let mut scratch = encoder.continued();`,
    `${inner}let encoder = &mut scratch;`,
    ...lines,
    `${inner}${measured}`,
    `${indent}}`,
  ].join("\n");
}

/** Whether something asks this struct for sizes of the items of this field that depend on where they are. */
function hasPlacedItems(field: Field, scope: EncodeScope): boolean {
  if (scope.context === "ctx" || !isInput(field) || !holdsArray(field, scope.schema)) return false;
  return measuresItems(field.name, arrayDefinition(field, scope.schema.types).items, scope.schema);
}

/** The statements that measure those items, with `child_ctx`, before the field at index `from`. */
function measurePlacedItems(field: Field, scope: EncodeScope, indent: string, from: number): string[] {
  const inner = deeper(indent);
  const before = hasPadding(field, scope.schema)
    ? scope.fields.slice(0, scope.fields.indexOf(field)).flatMap((_, index) => (index >= from ? [index] : []))
    : [];
  const lines = [...passFields(before, scope, inner), ...encodeField(field, false, scope, inner)];
  return [
    `${indent}child_ctx.measure_items("${field.name}", || {`,
    ...measuringContexts(lines, scope, inner),
    `${inner}let mut scratch = encoder.continued();`,
    `${inner}let encoder = &mut scratch;`,
    ...lines,
    `${inner}Ok(())`,
    `${indent}})?;`,
  ];
}

/** The statements that write the field at `index`, and that keep the sizes that lengths ask for. */
function encodeStructField(index: number, aligned: boolean, scope: EncodeScope, indent: string): string[] {
  const { fields, schema } = scope;
  const field = fields[index];
  const placed = placedSizeFields(fields, schema);
  const isPointedBack = fields.slice(index + 1).some((other) => isPositionOf(other, field.name));
  const lines = [
    ...(isPointedBack ? [`${indent}let ${positionVariable(field.name)} = encoder.byte_offset();`] : []),
    ...writeHeld(field, scope, indent, encodeField(field, aligned, scope, indent)),
  ];
  // A type in this field may ask for the size of it, or of a field after it. By now more names are written.
  const isLater = fieldNeeds(fields.slice(0, index), schema).records && contextNeeds(field, schema).parents;
  const stale = isLater ? fields.slice(index) : [];
  const measure = [
    ...stale.filter((other) => placed.includes(other) && measuredParentPaths(schema).has(other.name))
      .flatMap((other) => unlessLeftOut(other.name, [`${indent}${measurePlaced(other, scope, indent, "&child_ctx.as_measuring()", index)}`], schema, indent)),
    ...stale.filter((other) => hasPlacedItems(other, scope)).flatMap((other) => unlessLeftOut(other.name, measurePlacedItems(other, scope, indent, index), schema, indent)),
  ];
  if (!placed.includes(field)) return [...measure, ...lines];
  return [
    ...measure,
    `${indent}let start_of_${field.name} = encoder.bit_offset();`,
    ...lines,
    `${indent}${sizeVariable(field)}.written(encoder.bit_offset() - start_of_${field.name})?;`,
  ];
}

/** The id of the last field written, for field_id_delta. */
function fieldIdAccumulator(statements: string[], indent: string): string[] {
  if (!mentions(statements, "__field_id_acc")) return [];
  return [`${indent}let mut __field_id_acc: u64 = 0;`, `${indent}let _ = &mut __field_id_acc;`];
}

/** Indices of the fields that the from_after_field length `lengthField` covers. */
function contentIndices(fields: Field[], lengthField: Field, fromAfterIndex: number): number[] {
  return fields.flatMap((field, index) => (index > fromAfterIndex && field !== lengthField ? [index] : []));
}

/** Index of the field a from_after_field length counts from, or undefined for any other field. */
function fromAfterIndexOf(field: Field, fields: Field[]): number | undefined {
  const { computed } = field as any;
  if (computed?.type !== "length_of" || !computed.from_after_field) return undefined;
  const index = fields.findIndex((f) => f.name === computed.from_after_field);
  if (index === -1) {
    throw new Error(`Computed field '${field.name}' references from_after_field '${computed.from_after_field}' which doesn't exist in type`);
  }
  return index;
}

function encodeFields(indices: number[], scope: EncodeScope, indent: string): string[] {
  const { fields } = scope;
  const alignments = fieldAlignments(fields, scope.typeName, scope.schema);
  // `_post_<field>_bytes` starts content at a byte boundary, wherever it goes in the output
  const aligned = (index: number) => alignments[index] && alignments[indices[0]];
  // A from_after_field length writes everything it covers itself.
  const covered = new Set(indices.flatMap((index) => {
    const fromAfter = fromAfterIndexOf(fields[index], fields);
    return fromAfter === undefined ? [] : contentIndices(fields, fields[index], fromAfter);
  }));
  return indices.flatMap((index) => (covered.has(index) ? [] : encodeStructField(index, aligned(index), scope, indent)));
}

function encodeField(field: Field, aligned: boolean, scope: EncodeScope, indent: string): string[] {
  const { const: constValue, computed } = field as any;
  if (!field.name || !field.type) return [];
  if (constValue != null) return onlyIfPresent(field, scope, indent, (inner) => encodeConst(field, scope, inner, aligned));
  if (computed != null) {
    const fromAfter = fromAfterIndexOf(field, scope.fields);
    return fromAfter === undefined
      ? onlyIfPresent(field, scope, indent, (inner) => encodeComputed(field, scope, inner))
      : encodeLengthAndContent(field, contentIndices(scope.fields, field, fromAfter), scope, indent);
  }

  const valueScope = { ...scope, context: contextFor(field, scope) };
  return onValue(field, scope, indent, (place, inner) =>
    withStatedLength(field, place, scope, inner, encodeValue(field, place, valueScope, inner, aligned)));
}

/** The statements that write the value of a field, with a check that it has the length that the caller states for it. */
function withStatedLength(field: Field, place: string, scope: EncodeScope, indent: string, lines: string[]): string[] {
  const { fields, schema, base } = scope;
  const stated = statedLength(field, fields, schema);
  if (!stated) return lines;
  const value = rustCountValue(stated.expression, fields, schema, `${base}.`);
  const check = (kind: "count" | "size", actual: string) =>
    `binschema_runtime::expr::check_${kind}(${value.startsWith("if ") ? `{ ${value} }` : value}, ${JSON.stringify(stated.expression)}, ${actual})?;`;
  if (stated.unit === "items") return [`${indent}${check("count", `${receiver(place)}.len()`)}`, ...lines];
  const start = `${field.name}_from`;
  const checkSize = check("size", `encoder.bit_offset() - ${start}`);
  return [
    `${indent}let ${start} = encoder.bit_offset();`,
    ...lines,
    // While a value is only measured, what it takes from around it may not be known yet
    `${indent}${takesContext(contextNeeds(field, schema)) ? `if !${scope.context.replace(/^&/, "")}.is_measuring() { ${checkSize} }` : checkSize}`,
  ];
}

/** The statements of `emit` on the value of a field, if it is there. */
function onValue(field: Field, scope: EncodeScope, indent: string, emit: (place: string, indent: string) => string[]): string[] {
  const path = `${scope.base}.${toRustFieldName(field.name)}`;
  if (!isOptionByCondition(field)) return onlyIfPresent(field, scope, indent, (inner) => emit(path, inner));
  const inner = deeper(indent);
  return onlyIfPresent(field, scope, indent, () => [
    `${inner}if let Some(value) = &${path} {`,
    ...emit("*value", deeper(inner)),
    `${inner}} else {`,
    `${deeper(inner)}return Err(BinSchemaError::InvalidValue(${JSON.stringify(missingConditionalMessage(field))}.to_string()));`,
    `${inner}}`,
  ]);
}

/** The context for the value of a field, as an argument. A named array is told which field it is. */
function contextFor(field: Field, scope: EncodeScope): string {
  const { schema, context, arrayName } = scope;
  if (arrayName !== undefined || arrayAliasDepth(field.type, schema) === 0) return context;
  if (!contextNeeds(field, schema).correlation && !hasPlacedItems(field, scope)) return context;
  return `&${context.replace(/^&/, "")}.with_array_name("${field.name}")`;
}

/** The statements of `emit`, under the condition of the field if it has one. */
function onlyIfPresent(field: Field, scope: EncodeScope, indent: string, emit: (indent: string) => string[]): string[] {
  if (!isFieldConditional(field)) return emit(indent);
  return [`${indent}if ${conditionOf(field, scope)} {`, ...emit(deeper(indent)), `${indent}}`];
}

function conditionOf(field: Field, scope: StructPlace): string {
  return convertConditionalToRust((field as any).conditional, `${scope.base}.`, scope.fields, scope.schema);
}

function encodeConst(field: Field, scope: EncodeScope, indent: string, aligned: boolean): string[] {
  const { const: value, endianness, items } = field as any;
  switch (field.type) {
    case "uint8": case "uint16": case "uint32": case "uint64":
    case "int8": case "int16": case "int32": case "int64":
      return [`${indent}${emitEncoderWrite(field.type, `${value}`, mapEndianness(endianness || scope.endianness), aligned)}`];
    case "string":
      return encodeString(field, rustStringLiteral(value), endianness || scope.endianness, indent);
    case "array":
      return [
        `${indent}for v in [${rustConstItems(field)}] {`,
        `${indent}    ${emitEncoderWrite(items.type, "v", mapEndianness(items.endianness || endianness || scope.endianness), aligned)}`,
        `${indent}}`,
      ];
    default:
      throw new Error(`Unsupported const field type: ${field.type} (field: ${field.name})`);
  }
}

/** A from_after_field length and all it covers. A condition is only about the length itself. */
function encodeLengthAndContent(field: Field, covered: number[], scope: EncodeScope, indent: string): string[] {
  const { computed, encoding, endianness } = field as any;
  const needs = fieldNeeds(covered.map((index) => scope.fields[index]), scope.schema);
  if (LENGTH_WIDTHS[field.type] === undefined && covered.some((index) => hasPadding(scope.fields[index], scope.schema))) {
    throw new Error(`Rust generator cannot tell the length '${field.name}': there is padding in what it covers, and where that starts depends on how many bytes the length takes`);
  }
  return [
    `${indent}// '${field.name}' holds the length of what follows '${computed.from_after_field}', so that is encoded first`,
    ...encodeFramed({
      lengthType: field.type,
      writtenWhen: isFieldConditional(field) ? conditionOf(field, scope) : undefined,
      dependsOnOffset: needs.offset,
      content: (inner) => encodeFields(covered, scope, inner),
      writeLength: (at) => onlyIfPresent(field, scope, at, (inner) => [
        ...emitLengthOffset("framed_length", computed.offset, inner),
        `${inner}${emitLengthWrite(field.type, encoding, "framed_length", mapEndianness(endianness || scope.endianness))}`,
      ]),
    }, scope, indent),
  ];
}

interface Framed {
  lengthType: string;
  /** The condition under which there is a length at all, if it has one. */
  writtenWhen?: string;
  /** Whether the bytes of the content depend on where it ends up. */
  dependsOnOffset: boolean;
  content: (indent: string) => string[];
  /** The statements that write `framed_length`. */
  writeLength: (indent: string) => string[];
}

/** Content after its own length in bytes. */
function encodeFramed(framed: Framed, scope: EncodeScope, indent: string): string[] {
  const inner = deeper(indent);
  const content = framed.content(deeper(inner));
  if (content.length === 0) {
    return [`${indent}{`, `${inner}let framed_length: usize = 0;`, ...framed.writeLength(inner), `${indent}}`];
  }
  const width = LENGTH_WIDTHS[framed.lengthType];
  const apart = (at: string, startsAt: string, lines: string[]) => [
    `${at}let mut framed = ${newEncoder(scope)};`,
    `${at}encoder.begin_content(&mut framed, ${startsAt});`,
    `${at}{`,
    `${at}    let encoder = &mut framed;`,
    ...lines,
    `${at}}`,
  ];
  if (!framed.dependsOnOffset || width !== undefined) {
    return [
      `${indent}{`,
      ...apart(inner, framed.dependsOnOffset ? `encoder.byte_offset() + ${framed.writtenWhen ? `if ${framed.writtenWhen} { ${width} } else { 0 }` : width}` : "0", content),
      `${inner}let framed_length = framed.whole_byte_length()?;`,
      ...framed.writeLength(inner),
      `${inner}encoder.append_content(&framed);`,
      `${indent}}`,
    ];
  }
  // Where the content starts depends on its length, so that is measured first
  return [
    `${indent}{`,
    `${inner}let framed_length = {`,
    ...measuringContexts(content, scope, deeper(inner)),
    ...apart(deeper(inner), "encoder.byte_offset() + 1", framed.content(deeper(deeper(inner)))),
    `${inner}    framed.whole_byte_length()?`,
    `${inner}};`,
    ...framed.writeLength(inner),
    ...framed.content(inner),
    `${indent}}`,
  ];
}

/** Shadows what `lines` would change or could fail on, for running them only to measure. */
function measuringContexts(lines: string[], scope: EncodeScope, indent: string): string[] {
  const nested = scope.context.replace(/^&/, "");
  return [
    ...(mentions(lines, "ctx") ? [`${indent}let ctx = &ctx.as_measuring();`] : []),
    ...(nested !== "ctx" && mentions(lines, nested) ? [`${indent}let ${nested} = &${nested}.as_measuring();`] : []),
    ...(mentions(lines, "__field_id_acc") ? [`${indent}let mut __field_id_acc = __field_id_acc;`] : []),
    // What a trial run encodes may hold positions that are not known in it yet
    ...heldContents(lines, scope, indent),
  ];
}

// ===== Values =====

/** Whether a value of this shape is of a generated type, with encoding functions of its own. */
function hasEncoder(shape: any): boolean {
  return !isBuiltinFieldType(shape.type) || shape.type === "choice" || shape.type === "discriminated_union";
}

/** The statements that write the value at `place`, which has the type that `field` describes. */
function encodeValue(field: any, place: string, scope: EncodeScope, indent: string, aligned: boolean): string[] {
  const endianness = field.endianness || scope.endianness;
  const type = field.type as Field["type"];
  if (hasEncoder(field)) {
    return isBuiltinFieldType(type)
      ? [`${indent}${encodeCall(receiver(place), encoderNeeds(field, scope.schema), scope.context)}`]
      : encodeNamed(receiver(place), type, scope.context, scope.schema, indent);
  }
  if (!isBuiltinFieldType(type)) throw new Error(`Rust generator: no encoder for type '${type}'`);

  switch (type) {
    case "uint8": case "uint16": case "uint32": case "uint64":
    case "int8": case "int16": case "int32": case "int64":
    case "float32": case "float64":
      return [`${indent}${emitEncoderWrite(type, place, mapEndianness(endianness), aligned)}`];

    case "bool":
      return [`${indent}${emitEncoderWrite("uint8", `${place} as u8`, "BigEndian", aligned)}`];

    case "int":
      return [`${indent}encoder.write_signed_bits(${place} as i64, ${field.size})?;`];

    case "bit":
      return [`${indent}encoder.write_bits(${place} as u64, ${field.size || 1})?;`];

    case "bitfield":
      return [field.fields?.length > 0
        ? `${indent}${receiver(place)}.encode(encoder)?;`
        : `${indent}encoder.write_bits(${place} as u64, ${field.size || 8})?;`];

    case "varlength": {
      const method = isSignedVarlengthEncoding(field.encoding) ? "write_varlength_signed" : "write_varlength";
      return [`${indent}encoder.${method}(${place}, "${field.encoding}")?;`];
    }

    case "string":
      return encodeString(field, receiver(place), endianness, indent);

    case "bytes":
      return encodeArray({ ...field, type: "array", items: { type: "uint8" } }, place, scope, indent, aligned);

    case "array":
      return encodeArray(field, place, scope, indent, aligned);

    case "optional":
      return encodeOptional(field, place, scope, indent);

    case "padding": {
      const alignTo = field.align_to || 4;
      return [
        `${indent}while encoder.byte_offset() % ${alignTo} != 0 {`,
        `${indent}    encoder.write_uint8(0);`,
        `${indent}}`,
      ];
    }

    case "back_reference":
      return encodeBackReference(field, receiver(place), scope, indent);

    case "compressed": {
      const { size_type: sizeType = "uint32", length_type: lengthType = "uint32" } = field;
      const rustEndianness = mapEndianness(scope.endianness);
      return [
        `${indent}{`,
        `${indent}    let content = ${receiver(place)}.encode()?;`,
        `${indent}    let compressed = binschema_runtime::resolve_codec("${field.codec}")?.compress(&content)?;`,
        `${indent}    ${emitLengthWrite(sizeType, undefined, "content.len()", rustEndianness)}`,
        `${indent}    ${emitLengthWrite(lengthType, undefined, "compressed.len()", rustEndianness)}`,
        `${indent}    encoder.write_slice(&compressed);`,
        `${indent}}`,
      ];
    }

    case "choice":
    case "discriminated_union":
      throw new Error(`Rust generator: '${type}' has an encoder of its own`);

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(type, "Rust encoding");
  }
}

/** The call on a string that gives the number of bytes it takes in an encoding. */
export function stringLengthCall(encoding: string | undefined): string {
  switch (encoding) {
    case "utf16": return "encode_utf16().count() * 2";
    case "latin1":
    case "ascii": return "chars().count()";
    default: return "len()";
  }
}

/** The number of bytes that `text` takes without its framing. */
function stringLength(encoding: string | undefined, text: string): string {
  return `${text}.${stringLengthCall(encoding)}`;
}

/** The runtime's name of the encoding of a string field. */
export function rustTextEncoding(field: any, endianness: string): string {
  const { encoding = "utf8" } = field;
  const variants: Record<string, string> = {
    utf8: "Utf8", ascii: "Ascii", latin1: "Latin1", utf16: `Utf16(Endianness::${mapEndianness(field.endianness || endianness)})`,
  };
  if (!(encoding in variants)) throw new Error(`Unknown string encoding: ${encoding}`);
  return `binschema_runtime::TextEncoding::${variants[encoding]}`;
}

/** `text` is what string methods are called on. */
function encodeString(field: any, text: string, endianness: string, indent: string): string[] {
  const { kind = "null_terminated", encoding } = field;
  const how = rustTextEncoding(field, endianness);
  const slice = text.startsWith('"') ? text : `${text}.as_str()`;
  switch (kind) {
    case "length_prefixed":
      return [
        `${indent}${emitLengthPrefixWrite(field, stringLength(encoding, text), mapEndianness(endianness))}`,
        `${indent}encoder.write_text(${slice}, ${how})?;`,
      ];
    case "null_terminated":
      return [`${indent}encoder.write_terminated_text(${slice}, ${how})?;`];
    case "fixed":
      return [`${indent}encoder.write_padded_text(${slice}, ${field.length || 0}, ${how})?;`];
    // Another field holds the length
    case "field_referenced":
      return [`${indent}encoder.write_text(${slice}, ${how})?;`];
    default:
      throw new Error(`Unknown string kind: ${kind}`);
  }
}

function encodeOptional(
  field: any, place: string, scope: EncodeScope, indent: string,
  encode = (value: any, inner: string) => encodeValue(value, "*value", scope, inner, false),
): string[] {
  const presence = (present: 0 | 1) =>
    `${indent}    ${field.presence_type === "bit" ? `encoder.write_bits(${present}, 1)?;` : `encoder.write_uint8(${present});`}`;
  return [
    `${indent}if let Some(value) = ${borrow(place)} {`,
    presence(1),
    ...encode(optionalValue(field), deeper(indent)),
    `${indent}} else {`,
    presence(0),
    `${indent}}`,
  ];
}

// ===== Arrays =====

/** The schema type of an array item, as an expression. */
function itemTypeName(items: any, item: string, schema: BinarySchema): string {
  return unionOf(items, schema) ? `${item}.type_name()` : `"${items.type}"`;
}

/** The definition of the union that this shape is, inline or by name, or undefined. */
function unionOf(shape: any, schema: BinarySchema): any {
  if (shape.type === "choice" || shape.type === "discriminated_union") return shape;
  const definition = schema.types[shape.type] as any;
  return Array.isArray(definition?.variants) ? definition : undefined;
}

/** The Rust enum of the union that this shape is; an inline one is named after the type it is in. */
function enumNameOf(shape: any, { typeName, schema, direction }: EncodeScope): string {
  return isBuiltinFieldType(shape.type) ? inlineEnumFor(typeName, shape, schema, direction) : rustTypeFor(shape.type, schema, direction);
}

function encodeArray(field: any, place: string, scope: EncodeScope, indent: string, aligned: boolean): string[] {
  return scoped(arrayStatements(field, place, scope, indent, aligned), indent);
}

/** What precedes the items of an array that says how many there are, or checks it. */
function encodeItemCount(field: any, place: string, scope: EncodeScope, indent: string): string[] {
  const rustEndianness = mapEndianness(field.endianness || scope.endianness);
  const count = `${receiver(place)}.len()`;
  switch (field.kind) {
    case "length_prefixed":
    case "length_prefixed_items":
      return [`${indent}${emitLengthPrefixWrite(field, count, rustEndianness)}`];
    // The header of a Thrift collection: count and type of the items share a byte while the count fits
    case "packed_count": {
      const tag = (field.element_type_tag ?? 0) & 0xF;
      return [
        `${indent}if ${count} < 15 {`,
        `${indent}    encoder.write_uint8((${count} as u8) << 4 | ${tag});`,
        `${indent}} else {`,
        `${indent}    encoder.write_uint8(${0xF0 | tag});`,
        `${indent}    encoder.write_varlength(${count} as u64, "leb128")?;`,
        `${indent}}`,
      ];
    }
    case "fixed":
      return requiredItems(field) === undefined ? [] : [
        `${indent}if ${count} != ${field.length} {`,
        `${indent}    return Err(BinSchemaError::InvalidValue(format!("{}{}", ${JSON.stringify(wrongLengthMessage(field))}, ${count})));`,
        `${indent}}`,
      ];
    default:
      return [];
  }
}

function arrayStatements(field: any, place: string, scope: EncodeScope, indent: string, aligned: boolean): string[] {
  const { kind, items } = field;
  const { schema } = scope;
  const rustEndianness = mapEndianness(field.endianness || scope.endianness);

  if (kind === "byte_length_prefixed") {
    const itemSize = FIXED_SIZES[items.type];
    if (itemSize === undefined) {
      const needs = contextNeeds(items, schema);
      refusePaddingBehindLength(field, items, field.name, schema);
      return encodeFramed({
        lengthType: field.length_type || "uint8",
        dependsOnOffset: needs.offset || scope.recordsPositions === true,
        content: (inner) => encodeItems(field, place, scope, inner, aligned),
        writeLength: (inner) => [`${inner}${emitLengthPrefixWrite(field, "framed_length", rustEndianness)}`],
      }, scope, indent);
    }
    const length = `${receiver(place)}.len()${itemSize === 1 ? "" : ` * ${itemSize}`}`;
    return [`${indent}${emitLengthPrefixWrite(field, length, rustEndianness)}`, ...encodeItems(field, place, scope, indent, aligned)];
  }

  const lines = [...encodeItemCount(field, place, scope, indent), ...encodeItems(field, place, scope, indent, aligned)];
  if (kind !== "null_terminated") return lines;

  // An item of a terminal variant ends the array by itself
  const terminator = `${emitEncoderWrite("uint8", "0", rustEndianness, aligned)}`;
  if (!field.terminal_variants?.length || !unionOf(items, schema)) return [...lines, `${indent}${terminator}`];
  const enumName = enumNameOf(itemField(field), scope);
  const terminal = field.terminal_variants.map((type: string) => `${enumName}::${toRustTypeName(type)}(_)`).join(" | ");
  return [
    ...lines,
    `${indent}if !matches!(${receiver(place)}.last(), Some(${terminal})) {`,
    `${indent}    ${terminator}`,
    `${indent}}`,
  ];
}

/** Whether to keep the sizes of the items of this array while it is written, which is up to the struct with the array. */
function keepsItemSizes(field: any, { schema, context, arrayName }: EncodeScope): boolean {
  // The code for an array with a type of its own is the same whichever field it is in
  if (arrayName === "ctx.array_name()") return measuresItems(undefined, field.items, schema);
  const name = arrayName === undefined ? field.name : JSON.parse(arrayName);
  return context !== "ctx" && name !== undefined && measuresItems(name, field.items, schema);
}

function encodeItems(field: any, place: string, scope: EncodeScope, indent: string, aligned: boolean): string[] {
  const { schema } = scope;
  const items = itemField(field);
  const inner = deeper(indent);
  const isDelta = field.transform === "delta";
  const itemLengthType = field.kind === "length_prefixed_items" ? field.item_length_type : undefined;
  if (items.type === "uint8" && !isDelta && !itemLengthType && !scope.recordsPositions) return [`${indent}encoder.write_slice(${borrow(place)});`];

  const before: string[] = [];
  const perItem: string[] = [];
  let itemScope: EncodeScope = { ...scope, recordsPositions: false };
  let itemPlace = "*item";
  if (scope.recordsPositions) {
    const prefix = itemLengthType ? LENGTH_WIDTHS[itemLengthType] : 0;
    if (prefix === undefined) throw new Error(`Rust generator does not support positions in '${field.name}', whose items have a ${itemLengthType} size in front`);
    // Content may be written once to measure it and once more where it ends up
    before.push(`${indent}positions = ${BY_TYPE}::new();`);
    if (field.kind !== "byte_length_prefixed") perItem.push(`${inner}encoder.forget_written();`);
    perItem.push(`${inner}positions.push(${itemTypeName(items, "item", schema)}, encoder.byte_offset()${prefix ? ` + ${prefix}` : ""});`);
  }
  const keepsSizes = keepsItemSizes(field, scope);
  if (keepsSizes || contextNeeds(items, schema).correlation) {
    before.push(`${indent}let mut array_ctx = ${scope.context.replace(/^&/, "")}.iterate(${scope.arrayName ?? `"${field.name}"`});`);
    perItem.push(`${inner}let item_ctx = array_ctx.next_item(${itemTypeName(items, "item", schema)});`);
    itemScope = { ...itemScope, context: "item_ctx" };
  }
  if (isDelta) {
    // Each item is written as what it adds to the one before it
    const isVarlength = items.type === "varlength";
    const rustType = isVarlength ? (isSignedVarlengthEncoding(items.encoding) ? "i64" : "u64") : mapPrimitiveToRustType(items.type);
    before.push(`${indent}let mut previous: i64 = 0;`);
    perItem.push(
      `${inner}let delta = (*item as i64).wrapping_sub(previous) as ${rustType};`,
      `${inner}previous = *item as i64;`,
    );
    itemPlace = "delta";
  }

  const rustEndianness = mapEndianness(field.endianness || scope.endianness);
  if (itemLengthType && items.type in FIXED_SIZES) {
    perItem.push(`${inner}${emitLengthWrite(itemLengthType, undefined, `${FIXED_SIZES[items.type]}`, rustEndianness)}`);
  } else if (itemLengthType) {
    const needs = contextNeeds(items, schema);
    const start = needs.offset ? `encoder.byte_offset() + ${LENGTH_WIDTHS[itemLengthType]}` : "0";
    before.push(`${indent}let mut item_encoder = ${newEncoder(scope)};`);
    return [
      ...before,
      `${indent}for item in ${receiver(place)}.iter() {`,
      ...perItem,
      `${inner}encoder.begin_content(&mut item_encoder, ${start});`,
      `${inner}{`,
      `${inner}    let encoder = &mut item_encoder;`,
      ...encodeValue(items, itemPlace, itemScope, deeper(inner), aligned),
      `${inner}}`,
      `${inner}let item_length = item_encoder.whole_byte_length()?;`,
      ...(keepsSizes ? [`${inner}array_ctx.item_written(item_length * 8)?;`] : []),
      `${inner}${emitLengthWrite(itemLengthType, undefined, "item_length", rustEndianness)}`,
      `${inner}encoder.append_content(&item_encoder);`,
      `${indent}}`,
    ];
  }
  return [
    ...before,
    `${indent}for item in ${receiver(place)}.iter() {`,
    ...perItem,
    ...(keepsSizes ? [`${inner}let start_of_item = encoder.bit_offset();`] : []),
    ...encodeValue(items, itemPlace, itemScope, inner, aligned && itemsAligned(field, schema)),
    ...(keepsSizes ? [`${inner}array_ctx.item_written(encoder.bit_offset() - start_of_item)?;`] : []),
    `${indent}}`,
  ];
}

// ===== Computed fields =====

/**
 * A name for the value of a field of the struct at `scope.base`. The condition of the field still
 * looks at the struct, which may itself be bound to `name`, as a step on a path is.
 */
function bindingIn({ base }: StructPlace, name: string): string {
  const [struct] = base.split(".");
  return struct.endsWith(name) ? `inner_${struct}` : name;
}

/** An expression on the value of `target`, or `absent` when that is conditional and not written. */
function onTarget(target: Field, scope: StructPlace, absent: string, emit: (place: string) => string): string {
  const binding = bindingIn(scope, "target");
  const path = `${scope.base}.${toRustFieldName(target.name)}`;
  if (!isFieldConditional(target)) return emit(path);
  if (!isOptionByCondition(target)) return `if ${conditionOf(target, scope)} { ${emit(path)} } else { ${absent} }`;
  return `match &${path} { Some(${binding}) if ${conditionOf(target, scope)} => ${emit(`*${binding}`)}, _ => ${absent} }`;
}

/**
 * The checksum of the byte array that a path leads to from the struct at `base`, which has these
 * `fields`: 0, that of no bytes, if something on the way is not written.
 */
export function checksumAtPath(path: string, base: string, fields: Field[], schema: BinarySchema): string {
  return atPath(path, base, fields, schema, "0", (_, place) => `binschema_runtime::crc32(${borrow(place)})`);
}

/** What a `length_of` gives for a path from the struct at `base`, without a context: 0 for what cannot be encoded like that. */
export function lengthAtPath({ target, encoding }: any, base: string, fields: Field[], schema: BinarySchema): string {
  return atPath(target, base, fields, schema, "0", (field, place) => {
    if (encoding) return stringLength(encoding, receiver(place) + textPath(field.type, schema));
    if (field.type === "string") return stringLength(field.encoding, receiver(place));
    if (field.type === "array" || field.type === "bytes") return `${receiver(place)}.len()`;
    if (hasEncoder(field)) return `${receiver(place)}.encode_measuring().map(|b| b.len()).unwrap_or(0)`;
    return `${place} as usize`;
  });
}

/** An expression on the value that a path leads to from the struct at `base`, or `absent` if something on the way is not written. */
function atPath(path: string, base: string, fields: Field[], schema: BinarySchema, absent: string, emit: (field: any, place: string) => string): string {
  const steps = pathSteps(path, fields, schema);
  if (steps.length === 0) throw new Error(`Rust generator: '${path}' leads to no field`);
  const walk = (index: number, struct: string): string => {
    const step = steps[index];
    return onTarget(step.field, { fields: step.fields as Field[], schema, base: struct }, absent, (place) => (
      index === steps.length - 1 ? emit(step.field, place) : walk(index + 1, receiver(place))
    ));
  };
  return walk(0, base);
}

/** What a length in a measuring encode is as long as the size that it holds is not known. Its own width may not depend on that. */
function whileMeasuring(field: Field): string {
  const { computed } = field as any;
  return field.type === "varlength"
    ? `return Err(BinSchemaError::InvalidValue("The width of the length '${field.name}' depends on the size of '${computed.target}', which is not known yet".to_string()))`
    : String(Math.max(0, -(computed.offset ?? 0)));
}

/** What to do about a target that is not there. A measuring encode goes on: its context may lack what the real one has. */
function missingTarget(message: string, standIn = "0", error: "InvalidValue" | "ContextMissing" = "InvalidValue"): string {
  return `if ctx.is_measuring() { ${standIn} } else { return Err(BinSchemaError::${error}("${message}".to_string())) }`;
}

function encodeComputed(field: Field, scope: EncodeScope, indent: string): string[] {
  const { computed, encoding, endianness } = field as any;
  const variable = `${toRustFieldName(field.name)}_computed`;
  const write = (value: string) => emitLengthWrite(field.type, encoding, value, mapEndianness(endianness || scope.endianness));
  const statements = (at: string) => [
    ...computedValue(field, variable, scope, at),
    ...(computed.type === "length_of" ? emitLengthOffset(variable, computed.offset, at) : []),
    field.type === "bit" ? `${at}encoder.write_bits(${variable}, ${field.size})?;` : `${at}${write(variable)}`,
  ];
  const comment = `${indent}// '${field.name}': ${computed.type} ${(computed.targets ?? [computed.target ?? computed.id ?? 0]).join(", ")}`;
  if (!needsNoValueInTrials(field, scope)) return [comment, ...statements(indent)];
  return [
    comment,
    // To measure it for that as well would double the work at every level of nesting
    `${indent}if ctx.only_sizes() {`,
    `${indent}    ${write("0usize")}`,
    `${indent}} else {`,
    ...statements(deeper(indent)),
    `${indent}}`,
  ];
}

/** Whether a computed field of a fixed width takes measuring, which a run that is itself only for sizes can do without. */
function needsNoValueInTrials(field: Field, { fields, typeName, schema }: EncodeScope): boolean {
  if (LENGTH_WIDTHS[field.type] === undefined || !takesContext(structNeeds(fields, typeName, schema))) return false;
  return holdsEncodedSize(field, fields, schema)
    || fieldsUpToTarget(field, fields.indexOf(field), fields).some((between) => staticFieldSize(between) === null);
}

/** Statements that bind `variable` to the value of a computed field. */
function computedValue(field: Field, variable: string, scope: EncodeScope, indent: string): string[] {
  const { computed } = field as any;
  const bind = (expression: string) => [`${indent}let ${variable} = ${expression};`];

  if (computed.type === "field_id_delta") {
    const id = computed.id ?? 0;
    return [...bind(`binschema_runtime::field_id_delta(${id}, __field_id_acc)?`), `${indent}__field_id_acc = ${id};`];
  }

  const parentValue = (target: string, call: string): string => {
    // The struct with this field tells itself what a path like `head.name` leads to
    const [context, parent] = isPathIntoSibling(computed) ? ["child_ctx", { levelsUp: 1, fieldName: target }] : ["ctx", parseParentPath(target)];
    if (!parent) throw new Error(`${computed.type} target '${target}' must be a parent reference (../)`);
    const { levelsUp, fieldName } = parent;
    // It may be what is being measured, with this field in it
    const missing = missingTarget(`Parent field '${fieldName}' not found at level ${levelsUp}`, computed.type === "length_of" ? whileMeasuring(field) : "0", "ContextMissing");
    return `match ${context}.get_parent_field(${levelsUp}, "${readName(fieldName, computed)}") { Some(field) => field.${call}, None => ${missing} }`;
  };
  if (computed.type === "sum_of_sizes") {
    return [
      `${indent}let mut ${variable}: usize = 0;`,
      ...computed.targets.map((target: string) => `${indent}${variable} += ${parentValue(target, "length()?")};`),
    ];
  }
  if (computed.type === "sum_of_type_sizes") {
    const { target, element_type: elementType } = computed;
    const parent = parseParentPath(target);
    if (!parent) throw new Error(`sum_of_type_sizes target '${target}' must be a parent reference (../)`);
    const standIn = isPlacedItem(parent.fieldName, elementType, scope.schema) ? whileMeasuring(field) : "0";
    return [
      `${indent}let ${variable} = match ctx.get_parent_field(${parent.levelsUp}, "${parent.fieldName}").and_then(|array| array.size_of_type("${elementType}", ctx)) {`,
      `${indent}    Some(size) => size,`,
      `${indent}    None => ${missingTarget(`The sizes of the ${elementType} items in '${target}' are not known`, standIn)},`,
      `${indent}};`,
    ];
  }

  const target = computed.target as string;
  const selector = parseSelector(target);
  if (computed.type === "position_of") {
    return bind(selector ? selectedPosition(field, selector) : targetPosition(field, target, scope, indent));
  }
  if (!["length_of", "count_of", "crc32_of"].includes(computed.type)) {
    throw new Error(`Rust generator does not yet support computed type '${computed.type}' (field: ${field.name})`);
  }
  const call = computed.type === "crc32_of" ? "crc32()?" : "length()?";
  if (selector) return selectedValue(field, selector, call, variable, scope.schema, indent);
  if (parseParentPath(target) || isPathIntoSibling(computed)) return bind(parentValue(target, call));

  if (computed.type === "crc32_of") return bind(checksumAtPath(target, scope.base, scope.fields, scope.schema));

  const targetField = scope.fields.find((f) => f.name === target);
  if (!targetField) throw new Error(`Rust generator does not support the target '${target}' of computed field '${field.name}'`);
  if (computed.type === "length_of" && !computed.encoding && placedSizeFields(scope.fields, scope.schema).includes(targetField)) {
    const length = hasPadding(targetField, scope.schema)
      ? paddedSize(targetField, scope, indent, scope.fields.indexOf(field))
      : onTarget(targetField, scope, "0", (place) => targetLength(targetField, place, scope, indent));
    return bind(`${sizeVariable(targetField)}.length(ctx, || Ok(${length}))?`);
  }
  return bind(onTarget(targetField, scope, "0", (place) => {
    switch (computed.type) {
      case "length_of":
        return computed.encoding ? textLength(targetField, computed.encoding, place, scope) : targetLength(targetField, place, scope, indent);
      default: return itemCount(targetField, place, scope);
    }
  }));
}

/** Whether the field is an array, or of a type that names one, or an optional with either. */
function holdsArray(field: Field, schema: BinarySchema): boolean {
  const { type } = field.type === "optional" ? optionalValue(field) : field;
  return type === "array" || arrayAliasDepth(type, schema) > 0;
}

/** The array itself, for a field that `holdsArray` and is no optional, and where it is: a type that names one is a struct around it. */
function arrayAt(field: any, place: string, scope: EncodeScope): { field: any; place: string; scope: EncodeScope } {
  let array = field;
  let typeName = scope.typeName;
  let path = place;
  while (array.type !== "array") {
    typeName = array.type;
    array = { ...scope.schema.types[typeName], name: "value" };
    path = `${receiver(path)}.value`;
  }
  return { field: array, place: path, scope: { ...scope, typeName, arrayName: `"${field.name}"` } };
}

/** The number of elements of an array. An alias is a struct around what it stands for. */
function itemCount(array: any, place: string, { schema }: EncodeScope): string {
  return `${receiver(place)}.${"value.".repeat(arrayAliasDepth(array.type, schema))}len()`;
}

/** The bytes of the text of a field in an encoding. */
function textLength(field: any, encoding: string, place: string, { schema }: EncodeScope): string {
  return stringLength(encoding, receiver(place) + textPath(field.type, schema));
}

/** What a length_of a field of the same struct gives: the items of an array, or the bytes of anything else. */
function targetLength(target: any, place: string, scope: EncodeScope, indent: string): string {
  if (target.type === "string") return stringLength(target.encoding, receiver(place));
  if (target.type === "array" || target.type === "bytes") return `${receiver(place)}.len()`;
  if (isNumberField(target)) return `binschema_runtime::number_length(${place})?`;
  if (!hasEncoder(target)) throw new Error(`Rust generator does not support length_of a '${target.type}' field ('${target.name}')`);
  const context = `&${contextFor(target, scope).replace(/^&/, "")}.as_measuring()`;
  const anew = takesContext(encoderNeeds(target, scope.schema))
    ? `${receiver(place)}.encode_with_context(${context})?.len()`
    : `${receiver(place)}.encode_measuring()?.len()`;
  return heldSize(target, place, context, scope, indent, anew);
}

/** Binds `variable` to the length or checksum of what a selector picks. */
function selectedValue(field: Field, selector: SelectorTarget, call: string, variable: string, schema: BinarySchema, indent: string): string[] {
  const { computed } = field as any;
  const { levelsUp, arrayPath, filterType, itemField: subField } = selector;
  const corresponding = selector.selector === "corresponding";
  const pick = corresponding ? `get(${variable}_index)` : `${selector.selector}()`;
  const isPlaced = !subField && isPlacedItem(arrayPath, filterType, schema);
  const missing = missingTarget(`${selector.selector}<${filterType}> selector found no item in '${arrayPath}'`, isPlaced ? whileMeasuring(field) : "0");
  return [
    ...(corresponding ? [`${indent}let ${variable}_index = ctx.correlation_index(${levelsUp}, "${arrayPath}")?;`] : []),
    `${indent}let ${variable} = match ctx`,
    `${indent}    .get_parent_field(${levelsUp}, "${arrayPath}")`,
    `${indent}    .and_then(|array| array.items_of_type("${filterType}").${pick})`,
    `${indent}    .and_then(|item| item.${subField ? `field("${readName(subField, computed)}")` : "encoded_size(ctx)"})`,
    `${indent}{`,
    `${indent}    Some(selected) => ${subField ? `selected.${call}` : "selected"},`,
    `${indent}    None => ${missing},`,
    `${indent}};`,
  ];
}

function selectedPosition(field: Field, { arrayPath, filterType, selector }: SelectorTarget): string {
  if (selector === "corresponding") return `ctx.corresponding_position("${arrayPath}", "${filterType}")?`;
  return `ctx.${selector}_position("${arrayPath}", "${filterType}").unwrap_or(${notFoundPosition(field.type)})`;
}

/** Whether a field has the position of the field `name` of the same struct. */
function isPositionOf(field: Field, name: string): boolean {
  const { computed } = field as any;
  return computed?.type === "position_of" && computed.target === name;
}

/** The variable with the offset of a field that comes before one that needs it. */
function positionVariable(name: string): string {
  return `position_of_${name}`;
}

/** The offset of a field of the same struct, of one of an enclosing struct, or of one inside either. */
function targetPosition(field: Field, target: string, scope: EncodeScope, indent: string): string {
  const { fields } = scope;
  const parent = parseParentPath(target);
  if (isPathIntoSibling((field as any).computed)) {
    const missing = missingTarget(`No field '${target}' in this struct`);
    return `match child_ctx.field_position(1, "${target}") { Some(position) => position, None => ${missing} }`;
  }
  if (parent) {
    const missing = missingTarget(`Parent field '${parent.fieldName}' not found at level ${parent.levelsUp}`, "0", "ContextMissing");
    return `match ctx.field_position(${parent.levelsUp}, "${parent.fieldName}") { Some(position) => position, None => ${missing} }`;
  }
  const ownIndex = fields.findIndex((f) => f.name === field.name);
  const targetIndex = fields.findIndex((f) => f.name === target);
  if (targetIndex < ownIndex) return positionVariable(target);
  const size = staticFieldSize({ ...field, conditional: undefined } as Field);
  if (size === null) throw new Error(`Rust generator needs a fixed-width type for the position_of field '${field.name}'`);

  const between = fields.flatMap((_, index) => (index > ownIndex && index < targetIndex ? [index] : []));
  const sizes = between.map((index) => staticFieldSize(fields[index]));
  if (sizes.every((size) => size !== null)) return `encoder.byte_offset() + ${sizes.reduce<number>((sum, size) => sum + size!, size)}`;

  const inner = deeper(indent);
  const lines = [`${inner}encoder.skip(${size});`, ...passFields(between, scope, inner)];
  return [
    `{`,
    ...measuringContexts(lines, scope, inner),
    `${inner}let mut scratch = encoder.continued();`,
    `${inner}let encoder = &mut scratch;`,
    ...lines,
    `${inner}encoder.byte_offset()`,
    `${indent}}`,
  ].join("\n");
}

/** The statements that move `encoder` past the fields at `indices`. */
function passFields(indices: number[], scope: EncodeScope, indent: string): string[] {
  return indices.flatMap((index) => {
    const size = staticFieldSize(scope.fields[index]);
    return size === null ? measureField(index, scope, indent) : [`${indent}encoder.skip(${size});`];
  });
}

/** The statements that write as many bytes as the field at `index` takes by itself. */
function measureField(index: number, scope: EncodeScope, indent: string): string[] {
  const field = scope.fields[index];
  const { computed } = field as any;
  const width = LENGTH_WIDTHS[field.type];
  if (width === undefined || computed == null) {
    const target = computed?.type === "length_of" ? scope.fields.find(({ name }) => name === computed.target) : undefined;
    if (target && scope.fields.indexOf(target) > index && hasPadding(target, scope.schema)) {
      throw new Error(`Rust generator cannot tell the length of '${target.name}': it has padding, and where it starts depends on how many bytes '${field.name}' takes`);
    }
  }
  if (computed == null || (width === undefined && fromAfterIndexOf(field, scope.fields) === undefined)) return encodeField(field, false, scope, indent);
  if (width === undefined) {
    throw new Error(`Rust generator cannot tell the offset of what follows the ${field.type} length '${field.name}' before that is encoded`);
  }
  return onlyIfPresent(field, scope, indent, (inner) => [`${inner}encoder.write_slice(&[0; ${width}]);`]);
}

// ===== What nested types refer to =====

const FIELD_VALUE_SCALAR: Record<string, string> = {
  uint8: "U8", uint16: "U16", uint32: "U32", uint64: "U64",
  int8: "I8", int16: "I16", int32: "I32", int64: "I64",
  float32: "F32", float64: "F64",
};

/** Whether the field holds a value of its own, rather than one that follows from others or the schema. */
function isInput(field: any): boolean {
  return Boolean(field.name && field.type) && field.type !== "padding" && field.const == null && field.computed == null;
}

/**
 * Binds `child_ctx` to `ctx` with the fields of this struct that the computed fields of
 * the schema refer to with `../`.
 */
function parentFrame(scope: EncodeScope, indent: string): string[] {
  const { schema, fields } = scope;
  const reads = outerReads(schema);
  const known: string[] = [];
  const measured: string[] = [];
  for (const field of fields.filter(isInput)) {
    const name = field.name!;
    const itemReads = holdsArray(field, schema) ? reads.items.get(name) : undefined;
    const enter = (value: string) => {
      const isMeasured = contextNeeds(field, schema).parents || mentions([value], "measuring_ctx");
      (isMeasured ? measured : known).push(value);
    };
    const isPlaced = placedSizeFields(fields, schema).includes(field);
    const add = (aspect: Aspect, emit: (place: string, indent: string) => string) => {
      enter(`("${aspectName(name, aspect)}", ${sizeIfNeeded(name, aspect, parentField(field, scope, deeper(indent), aspect, emit), schema)})`);
    };
    // The items are also a value: they have a count
    if (itemReads) {
      const items = (value: Field, place: string, inner: string) => {
        const array = arrayAt(value, place, scope);
        return arrayItems(array.field, array.place, itemReads, hasPlacedItems(field, scope), "&measuring_ctx", array.scope, inner);
      };
      add("value", (place, inner) => field.type !== "optional" ? items(field, place, inner) : [
        `match ${borrow(place)} {`,
        `${inner}    Some(value) => ${items(optionalValue(field), "*value", deeper(inner))},`,
        `${inner}    None => ${noValue("value")},`,
        `${inner}}`,
      ].join("\n"));
    }
    for (const aspect of reads.fields.get(name) ?? []) {
      if (aspect === "value" && itemReads) continue;
      if ((aspect === "length" || aspect === "size") && isPlaced) {
        const size = unlessLeftOut(name, [measurePlaced(field, scope, deeper(indent), "&measuring_ctx", 0)], schema, "").join(" ");
        enter(`("${aspectName(name, aspect)}", { ${size} FieldValue::Size(${sizeVariable(field)}.clone()) })`);
        continue;
      }
      add(aspect, (place, inner) => fieldValue(field, place, aspect, "&measuring_ctx", scope, inner));
    }
  }
  // Fails for a path to a field that `measuring_ctx` would give the wrong size of
  measuredParentFields(fields, schema);
  for (const field of fields.filter((candidate) => candidate.name && !isInput(candidate))) {
    const size = reads.fields.get(field.name!)?.has("size") ? nestedField([field.name!], scope, deeper(indent), "size") : null;
    if (size !== null) known.push(`("${aspectName(field.name!, "size")}", ${size})`);
  }
  for (const [path, aspects] of reads.fields) {
    if (!path.includes(".")) continue;
    for (const aspect of aspects) {
      const value = nestedField(path.split("."), scope, deeper(indent), aspect);
      if (value !== null) measured.push(`("${aspectName(path, aspect)}", ${sizeIfNeeded(path, aspect, value, schema)})`);
    }
  }

  const list = (entries: string[]) => (entries.length === 0
    ? "vec![]"
    : ["vec![", ...entries.map((entry) => `${deeper(indent)}${entry},`), `${indent}]`].join("\n"));
  // These may depend on all fields
  const measureItems = fields.filter((field) => hasPlacedItems(field, scope))
    .flatMap((field) => unlessLeftOut(field.name, measurePlacedItems(field, scope, indent, 0), schema, indent));
  if (measured.length === 0) return [`${indent}let child_ctx = ctx.extend_with_parent(${list(known)});`, ...measureItems];
  return [
    `${indent}let mut parent_fields: Vec<(&'static str, FieldValue)> = ${list(known)};`,
    ...(mentions(measured, "measuring_ctx") ? [
      `${indent}// The sizes of these fields may depend on the other ones`,
      `${indent}let measuring_ctx = ctx.extend_with_parent(parent_fields.clone()).as_measuring();`,
    ] : []),
    ...measured.map((entry) => `${indent}parent_fields.push(${entry});`),
    `${indent}let child_ctx = ctx.extend_with_parent(parent_fields);`,
    ...measureItems,
  ];
}

/** The `FieldValue` for what `path` leads to, without encoding it in a trial run that does not need its size. */
function sizeIfNeeded(path: string, aspect: Aspect, value: string, schema: BinarySchema): string {
  const isMeasured = (aspect === "length" || aspect === "size") && /\.(encode\w*|size)\(/.test(value);
  if (!isMeasured || !isLeftOutOfTrials(path, schema)) return value;
  return `if ctx.only_sizes() { ${noValue(aspect)} } else { ${value} }`;
}

/**
 * The `FieldValue` for a field inside a field of this struct, like `head.name`, or null if there
 * is none. `context` is for what has to be encoded for it.
 */
function nestedField(path: string[], scope: EncodeScope, indent: string, aspect: Aspect, context = "&measuring_ctx"): string | null {
  const { schema } = scope;
  const field = scope.fields.find((candidate) => candidate.name === path[0]);
  if (!field) return null;
  if (!isInput(field)) {
    // No value has it, but it may take as many bytes in any case
    const width = path.length === 1 && aspect === "size" ? summedContent(field, schema)?.width : undefined;
    if (width === undefined) return null;
    const size = `FieldValue::Count(${width})`;
    return isFieldConditional(field) ? `if ${conditionOf(field, scope)} { ${size} } else { ${noValue(aspect)} }` : size;
  }
  if (path.length === 1) {
    return parentField(field, scope, indent, aspect, (place, inner) => fieldValue(field, place, aspect, context, scope, inner));
  }
  const fields = (schema.types[field.type] as any)?.sequence as Field[] | undefined;
  if (!fields) return null;
  const within = (place: string, inner: string) =>
    nestedField(path.slice(1), { ...scope, fields, typeName: field.type, base: receiver(place) }, inner, aspect, context);
  return within("", indent) === null ? null : parentField(field, scope, indent, aspect, (place, inner) => within(place, inner)!);
}

/** `emit` on the value of a field, or an empty value when that is conditional and not written. */
function parentField(
  field: Field, scope: EncodeScope, indent: string, aspect: Aspect, emit: (place: string, indent: string) => string,
): string {
  const path = `${scope.base}.${toRustFieldName(field.name)}`;
  if (!isFieldConditional(field)) return emit(path, indent);
  if (!isOptionByCondition(field)) {
    return `if ${conditionOf(field, scope)} { ${emit(path, indent)} } else { ${noValue(aspect)} }`;
  }
  const binding = bindingIn(scope, "value");
  return [
    `match &${path} {`,
    `${indent}    Some(${binding}) if ${conditionOf(field, scope)} => ${emit(`*${binding}`, deeper(indent))},`,
    `${indent}    _ => ${noValue(aspect)},`,
    `${indent}}`,
  ].join("\n");
}

/** The `FieldValue` for a field that is not written. */
function noValue(aspect: Aspect): string {
  return aspect === "content" ? "FieldValue::Bytes(vec![])" : "FieldValue::Count(0)";
}

/** The `FieldValue` for an aspect of the value at `place`. `context` is for what has to be encoded for it. */
function fieldValue(field: any, place: string, aspect: Aspect, context: string, scope: EncodeScope, indent: string): string {
  const { type } = field;
  if (type === "optional") {
    return [
      `match ${borrow(place)} {`,
      `${indent}    Some(value) => ${fieldValue(optionalValue(field), "*value", aspect, context, scope, deeper(indent))},`,
      `${indent}    None => ${noValue(aspect)},`,
      `${indent}}`,
    ].join("\n");
  }
  if (aspect.startsWith("text_")) {
    // Another struct may have something else in a field of this name
    if (resolveAlias(field, scope.schema)?.type !== "string") return noValue(aspect);
    return `FieldValue::Count(${textLength(field, aspect.slice("text_".length), place, scope)})`;
  }
  const isBytes = type === "bytes" || (type === "array" && field.items.type === "uint8" && field.transform !== "delta");
  // The content only: not the prefix or terminator that goes with it
  const content = type === "string" ? { ...field, kind: "field_referenced" }
    : type === "array" ? { ...field, kind: "eof_terminated" }
    : field;

  if (aspect !== "size") {
    if (type in FIELD_VALUE_SCALAR) return `FieldValue::${FIELD_VALUE_SCALAR[type]}(${place})`;
    if (type === "bool") return `FieldValue::U8(${place} as u8)`;
  }
  if (aspect === "content") {
    if (isBytes) return `FieldValue::Bytes(${receiver(place)}.clone())`;
    // Its content is not known yet, which makes a checksum of it fail
    const { parents, dictionary } = contextNeeds(field, scope.schema);
    if (parents || dictionary) return noValue("value");
    return `FieldValue::Bytes(${encodedBytes(content, place, context, scope, indent)})`;
  }
  if (type === "string") return `FieldValue::Count(${stringLength(field.encoding, receiver(place))})`;
  if (isBytes) return `FieldValue::Count(${receiver(place)}.len())`;
  if (aspect === "value" || aspect === "length") {
    if (type === "varlength") return `FieldValue::${isSignedVarlengthEncoding(field.encoding) ? "I64" : "U64"}(${place})`;
    if (type === "int") return `FieldValue::I64(${place} as i64)`;
    if (type === "bit" || (type === "bitfield" && !field.fields?.length)) return `FieldValue::U64(${place} as u64)`;
    // Of a type that names an array, the length is its encoded size
    if (type === "array" || (aspect === "value" && arrayAliasDepth(type, scope.schema) > 0)) return `FieldValue::Count(${itemCount(field, place, scope)})`;
  }
  return `FieldValue::Count(${heldSize(content, place, context, scope, indent, encodedLength(content, place, context, scope, indent))})`;
}

/** The encoded value at `place`, for its content. */
function encodedBytes(field: any, place: string, context: string, scope: EncodeScope, indent: string): string {
  if (hasEncoder(field)) return `${receiver(place)}.encode()?`;
  const inner = deeper(indent);
  return [
    `{`,
    `${inner}let mut scratch = ${newEncoder(scope)};`,
    `${inner}{`,
    `${inner}    let encoder = &mut scratch;`,
    ...encodeValue(field, place, { ...scope, context }, deeper(inner), false),
    `${inner}}`,
    `${inner}scratch.finish()`,
    `${indent}}`,
  ].join("\n");
}

/** The number of bytes that the value at `place` takes. */
function encodedLength(field: any, place: string, context: string, scope: EncodeScope, indent: string): string {
  if (field.type in FIXED_SIZES) return `${FIXED_SIZES[field.type]}`;
  if (field.type === "array" && field.kind === "eof_terminated" && field.items.type in FIXED_SIZES) {
    return `${receiver(place)}.len() * ${FIXED_SIZES[field.items.type]}`;
  }
  if (!hasEncoder(field)) return `${encodedBytes(field, place, context, scope, indent)}.len()`;
  const needs = encoderNeeds(field, scope.schema);
  if (!takesContext(needs)) return `${receiver(place)}.encode_measuring()?.len()`;
  return `${receiver(place)}.encode_with_context(${needs.parents ? context : "&ctx.as_measuring()"})?.len()`;
}

/** The `FieldValue::Items` of an array, with what selectors and size sums read of the items. The sizes are for later if they are `placed`. */
function arrayItems(field: any, place: string, read: ItemReads, placed: boolean, context: string, scope: EncodeScope, indent: string): string {
  const { schema } = scope;
  const items = itemField(field);
  const inner = deeper(indent);
  const innermost = deeper(inner);
  const sizeOfItem = (value: string) => (/\.encode/.test(value) && isLeftOutOfTrials(field.name, schema) ? `if ctx.only_sizes() { 0 } else { ${value} }` : value);
  const size = read.size && !placed ? sizeOfItem(encodedLength(items, "*item", context, scope, innermost)) : "0";

  /** The fields of the item bound to `base` that something reads, or null if it has none of them. */
  const readFields = (typeName: string, base: string, at: string): string | null => {
    const fields = ((schema.types[typeName] as any)?.sequence ?? []) as Field[];
    const itemScope = { ...scope, fields, typeName, base };
    const entries = [...read.fields].flatMap(([path, aspects]) => [...aspects].flatMap((aspect) => {
      // What the item's own frame would give these is not known here
      const value = nestedField(path.split("."), itemScope, deeper(at), aspect, "&EncodeContext::measuring()");
      return value === null ? [] : [`${deeper(at)}("${aspectName(path, aspect)}", ${sizeIfNeeded(field.name, aspect, value, schema)}),`];
    }));
    return entries.length === 0 ? null : ["vec![", ...entries, `${at}]`].join("\n");
  };

  const union = unionOf(items, schema);
  let fields: string;
  if (union) {
    const enumName = enumNameOf(items, scope);
    const members = unionMembers(union);
    const arms = members.flatMap((type) => {
      const values = readFields(type, "v", deeper(innermost));
      return values === null ? [] : [`${innermost}    ${enumName}::${toRustTypeName(type)}(v) => ${values},`];
    });
    if (arms.length > 0 && arms.length < members.length) arms.push(`${innermost}    _ => vec![],`);
    fields = arms.length === 0 ? "vec![]" : ["match item {", ...arms, `${innermost}}`].join("\n");
  } else {
    fields = readFields(items.type, "item", innermost) ?? "vec![]";
  }
  return [
    `{`,
    `${inner}let mut items = ${BY_TYPE}::new();`,
    ...(placed ? [
      `${inner}let sizes = ${ITEM_SIZES}::new();`,
      `${inner}for (index, item) in ${receiver(place)}.iter().enumerate() {`,
      `${innermost}let fields = ${fields};`,
      `${innermost}items.push(${itemTypeName(items, "item", schema)}, ${ITEM}::placed(&sizes, index, fields));`,
    ] : [
      `${inner}for item in ${receiver(place)}.iter() {`,
      `${innermost}let size = ${size};`,
      `${innermost}let fields = ${fields};`,
      `${innermost}items.push(${itemTypeName(items, "item", schema)}, ${ITEM}::new(size, fields));`,
    ]),
    `${inner}}`,
    `${inner}FieldValue::Items(items)`,
    `${indent}}`,
  ].join("\n");
}

// ===== Positions of fields and array items =====

/**
 * Adds to `child_ctx` where the fields and array items of this struct start that a position_of
 * in a nested type can point to. That takes writing the fields up to the last of those first.
 */
function positionPrepass(scope: EncodeScope, indent: string): string[] {
  const { schema, fields } = scope;
  const { positions, fieldPositions, positionsVaryInSize } = outerReads(schema);
  const inner = deeper(indent);
  const lines: string[] = [];
  const paths = [...fieldPositions].filter((path) => fieldByPath(path, fields, schema));
  let pending: number[] = [];
  fields.forEach((field, index) => {
    const tracksItems = positions.has(field.name!) && isInput(field) && holdsArray(field, schema);
    const pathsInside = paths.filter((path) => path.startsWith(`${field.name}.`));
    if (!tracksItems && !paths.includes(field.name!) && pathsInside.length === 0) {
      pending.push(index);
      return;
    }
    lines.push(...passFields(pending, scope, inner));
    pending = tracksItems ? [] : [index];
    if (paths.includes(field.name!)) {
      lines.push(`${inner}positioned = positioned.with_field_position("${field.name}", encoder.byte_offset());`);
    }
    for (const path of pathsInside) {
      lines.push(
        `${inner}{`,
        `${deeper(inner)}let mut inside = encoder.continued();`,
        `${deeper(inner)}let encoder = &mut inside;`,
        ...passInside(path.split("."), scope, deeper(inner)),
        `${deeper(inner)}positioned = positioned.with_field_position("${path}", encoder.byte_offset());`,
        `${inner}}`,
      );
    }
    if (!tracksItems) return;
    lines.push(
      `${inner}let mut positions = ${BY_TYPE}::new();`,
      ...onValue(field, scope, inner, (place, at) => {
        const record = (value: Field, valuePlace: string, valueIndent: string) => {
          const array = arrayAt(value, valuePlace, scope);
          return encodeArray(array.field, array.place, { ...array.scope, recordsPositions: true }, valueIndent, false);
        };
        return field.type === "optional"
          ? encodeOptional(field, place, scope, at, (value, valueIndent) => record(value, "*value", valueIndent))
          : record(field, place, at);
      }),
      `${inner}positioned = positioned.with_positions("${field.name}", positions);`,
    );
  });
  if (lines.length === 0) return [];
  return [
    `${indent}// Where fields and items start, for those that hold their positions`,
    // Measuring gives the same size without them
    `${indent}let child_ctx = ${positionsVaryInSize ? "" : "if ctx.is_measuring() { child_ctx } else "}{`,
    `${inner}let mut positioned = child_ctx.clone();`,
    ...measuringContexts(lines, scope, inner),
    `${inner}let mut scratch = encoder.continued();`,
    `${inner}let encoder = &mut scratch;`,
    ...lines,
    `${inner}positioned`,
    `${indent}};`,
  ];
}

/**
 * The statements that move `encoder` from the start of the first field of a path to that of
 * the last one. If a struct on the way is absent, they leave it where that would be.
 */
function passInside([name, ...inside]: string[], scope: EncodeScope, indent: string): string[] {
  if (inside.length === 0) return [];
  const { schema } = scope;
  const field = scope.fields.find((candidate) => candidate.name === name)!;
  const fields = fieldsOf(field.type, schema);
  const index = fields.findIndex((candidate) => candidate.name === inside[0]);
  const pass = (place: string, at: string): string[] => {
    const own = { ...encodeScope(fields, field.type, schema, scope.direction), base: receiver(place) };
    const lines = prepared([...passFields(fields.slice(0, index).map((_, before) => before), own, at), ...passInside(inside, own, at)], own, at);
    // What is the context of a nested type here is that of the struct itself there
    return mentions(lines, "ctx") ? [`${at}let ctx = &child_ctx;`, ...lines] : lines;
  };
  return [`${indent}{`, ...onValue(field, scope, deeper(indent), pass), `${indent}}`];
}
