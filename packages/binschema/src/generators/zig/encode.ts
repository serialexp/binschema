// ABOUTME: Field-level encode emission for the Zig generator.
// ABOUTME: Phase 2: primitives, bit fields, strings, bytes, byte-aligned arrays, struct refs.

import { translateConditional } from "./expression.js";
import { RT, ENC, CTX } from "./context.js";
import { zigFieldLocal, zigFieldName, zigTypeName, uniqueVar } from "./naming.js";
import {
  zigEndianness,
  zigPrimitiveType,
  resolveAlias,
  resolveAliasName,
  classifyTypeDef,
  varlengthWriteMethod,
  zigDeclaredType,
  stringNeedsTranscode,
  utf16EndiannessLiteral,
} from "./types.js";
import {
  emitComputedEncode,
  emitConditionalPlaceholder,
  isBackpatched,
  emitArrayLoop,
  emitFieldIdDeltaEncode,
  PLACEHOLDER_SUFFIX,
  emitIntWrite,
  checkMovable,
  insertLengthCall,
  countBits,
  valueLength,
} from "./computed.js";
import { needsConditionalValue } from "../conditional-value.js";
import { emitEnumEncode } from "./enum.js";
import { emitBitfieldEncode } from "./bitfield.js";
import { emitOptionalEncode } from "./optional.js";
import { emitChoiceEncode, emitDuEncode } from "./union.js";
import { emitBackReferenceEncode, emitCompressedEncode, emitRecordValue } from "./compression.js";
import { isPointedTo } from "../encode-context.js";
import { aliasFunctionName, isPointer, recursiveAlias, withoutBox } from "./recursion.js";
import { isBuiltinFieldType } from "../../schema/field-types.js";

/** Thrown when a field shape isn't handled yet by the Zig generator. */
export class ZigNotImplemented extends Error {
  constructor(what: string) {
    super(`Zig generator: ${what} not implemented yet`);
    this.name = "ZigNotImplemented";
  }
}

export interface EmitCtx {
  schema: any;
  endianness: string;
  bitOrder: string;
  /** Access expression for the value being encoded, e.g. "self.foo". */
  selfPath: string;
  /** The sibling field list of the struct being emitted (for target lookups). */
  fields?: any[];
  /** The schema type name of the struct being emitted. Undefined outside a named
   *  struct (alias functions). */
  selfTypeName?: string;
  /** The struct's arrays whose items are recorded for selectors. */
  trackedArrays?: ReadonlySet<string>;
  /** The Zig type name of the schema's entry (root) type. A `_root.a.b` decode
   *  reference resolves against this type by casting the threaded `root` pointer.
   *  Only set when the schema actually uses `_root` (decode-side). */
  rootTypeName?: string;
  /** Zig-mangled field names of the entry (root) type's sequence. A bare
   *  length/count reference that isn't a local field but IS one of these resolves
   *  against an ancestor via the threaded `root` pointer (DNS `qdcount`). */
  rootFieldNames?: Set<string>;
}

/**
 * Emit statements to encode a single named struct field into `enc`, threading
 * `ctx`. Indentation is 8 spaces (method body) by default.
 */
export function generateFieldEncode(field: any, ctx: EmitCtx, indent = "        "): string[] {
  if (field.if) throw new ZigNotImplemented("if-form conditional fields");
  // Conditional field: emit only when the guard is true. The field is stored as
  // `?T`, so inside the guard we unwrap the access with `.?`. A computed or
  // const field takes nothing from the caller, so there is nothing to unwrap.
  if (field.conditional) {
    const cond = translateConditional(field.conditional, ctx.selfPath, ctx.fields, ctx.schema);
    // field_id_delta is the one computed kind that is meaningfully conditional:
    // the delta + accumulator advance happen only when the field is emitted.
    if (field.computed?.type === "field_id_delta") {
      const inner = emitFieldIdDeltaEncode(field, ctx, indent + "    ");
      return [`${indent}if (${cond}) {`, ...inner, `${indent}}`];
    }
    const unconditional = { ...field, conditional: undefined };
    if (field.computed) {
      return isBackpatched(field, ctx)
        ? emitConditionalPlaceholder(field, cond, indent)
        : [`${indent}if (${cond}) {`, ...emitComputedEncode(unconditional, ctx, indent + "    "), `${indent}}`];
    }
    if (field.const !== undefined) {
      return [`${indent}if (${cond}) {`, ...emitConstEncode(unconditional, ctx, indent + "    "), `${indent}}`];
    }
    if (field.type === "padding") {
      return [`${indent}if (${cond}) {`, ...emitPaddingEncode(field, indent + "    "), `${indent}}`];
    }
    const path = `${ctx.selfPath}.${zigFieldName(field.name)}`;
    if (!needsConditionalValue(field)) {
      return [`${indent}if (${cond}) {`, ...emitEncodeValue(unconditional, path, ctx, indent + "    "), `${indent}}`];
    }
    const value = uniqueVar("_present");
    return [
      `${indent}if (${cond}) {`,
      `${indent}    const ${value} = ${path} orelse return error.InvalidValue;`,
      ...emitEncodeValue(unconditional, value, ctx, indent + "    "),
      `${indent}}`,
    ];
  }
  if (field.type === "padding") return emitPaddingEncode(field, indent);
  if (field.computed?.type === "field_id_delta") return emitFieldIdDeltaEncode(field, ctx, indent);
  if (field.computed) return emitComputedEncode(field, ctx, indent);
  if (field.const !== undefined) return emitConstEncode(field, ctx, indent);
  const fname = zigFieldName(field.name);
  const value = `${ctx.selfPath}.${fname}`;
  return emitEncodeValue(field, value, ctx, indent);
}

/**
 * Alignment padding: write zero bytes until the encoder's byte offset is a
 * multiple of `align_to`. Produces no struct member — purely a wire-format
 * spacer. The count is computed at runtime from the live offset, so it composes
 * with variable-length predecessors (arrays, varlength, strings).
 */
function emitPaddingEncode(field: any, indent: string): string[] {
  const align = field.align_to ?? field.pad_to;
  if (!align || align < 1) throw new ZigNotImplemented(`padding without align_to`);
  const need = zigFieldLocal("_pad_need_", field.name || "padding");
  const i = zigFieldLocal("_pad_i_", field.name || "padding");
  return [
    `${indent}const ${need} = (${align} - (${ENC}.byteOffset() % ${align})) % ${align};`,
    `${indent}var ${i}: usize = 0;`,
    `${indent}while (${i} < ${need}) : (${i} += 1) {`,
    `${indent}    try ${ENC}.writeUint8(0);`,
    `${indent}}`,
  ];
}

/**
 * A `const` field is not supplied by the caller — its fixed value is written on
 * encode and read (into the struct field) on decode. Phase 3 supports const on
 * primitive scalar fields, which covers tag/magic bytes.
 */
function emitConstEncode(field: any, ctx: EmitCtx, indent: string): string[] {
  const prim = zigPrimitiveType(field);
  if (prim !== null) {
    const e = zigEndianness(field.endianness, ctx.endianness);
    const lit = field.type === "bool" ? (field.const ? "true" : "false") : String(field.const);
    return emitPrimitiveEncode(field, lit, e, indent);
  }
  // A const string field writes its fixed value on encode. Route the literal
  // through the normal string-encode path so framing (fixed/length-prefixed/
  // terminated) and transcoding (latin1/utf16) all apply uniformly — the
  // in-memory representation is UTF-8, exactly what a Zig string literal is.
  const resolved = field.type === "string" ? field : resolveAlias(ctx.schema, field.type);
  if (typeof field.const === "string" && classifyTypeDef(resolved) === "string") {
    return emitStringEncode(resolved, zigStringLiteral(field.const), ctx, indent);
  }
  if (field.type === "array" && Array.isArray(field.const)) {
    const itemPrim = zigPrimitiveType(field.items);
    if (itemPrim !== null) {
      const e = zigEndianness(field.items?.endianness, ctx.endianness);
      return [
        `${indent}for ([_]${itemPrim}{ ${field.const.join(", ")} }) |_item| {`,
        ...emitPrimitiveEncode(field.items, "_item", e, indent + "    "),
        `${indent}}`,
      ];
    }
  }
  throw new ZigNotImplemented(`const non-primitive field '${field.name}'`);
}

/** A double-quoted Zig string literal with byte-precise escaping. */
export function zigStringLiteral(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0d) out += "\\r";
    else if (c === 0x09) out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return out + '"';
}

/**
 * Encode a value given an explicit Zig access expression. Shared by struct
 * fields and array items. Dispatches on the field's (resolved) shape.
 */
export function emitEncodeValue(field: any, value: string, ctx: EmitCtx, indent: string): string[] {
  if (isPointer(field)) return emitEncodeValue(withoutBox(field), `${value}.*`, ctx, indent);
  const name = isBuiltinFieldType(field.type) ? field.type : resolveAliasName(ctx.schema, field.type);
  return [
    ...(isPointedTo(name, ctx.schema) ? emitRecordValue({ type: name }, value, ctx, indent) : []),
    ...emitUnrecordedValue(field, value, ctx, indent),
  ];
}

/** Encode a value without remembering where, although a back reference may point to its type. */
export function emitUnrecordedValue(field: any, value: string, ctx: EmitCtx, indent: string): string[] {
  if (isPointer(field)) return emitUnrecordedValue(withoutBox(field), `${value}.*`, ctx, indent);
  if (field.contentVar && field.type !== "array" && field.type !== "optional") {
    const { contentVar, ...plain } = field;
    const encode = emitUnrecordedValue(plain, value, ctx, indent);
    return field.type === "string" || field.type === "bytes"
      ? [...encode, `${indent}${contentVar} += @as(u64, ${valueLength(plain, value, ctx.schema)}) * 8;`]
      : countBits(encode, contentVar, indent);
  }
  const e = zigEndianness(field.endianness, ctx.endianness);

  const prim = zigPrimitiveType(field);
  if (prim !== null) return emitPrimitiveEncode(field, value, e, indent);

  // Inline string/bytes/array shapes carry their kind on the field itself.
  switch (field.type) {
    case "string": return emitStringEncode(field, value, ctx, indent);
    case "bytes": return emitBytesEncode(field, value, ctx, indent);
    case "array": return emitArrayEncode(field, value, ctx, indent);
    case "varlength":
      return [`${indent}try ${ENC}.${varlengthWriteMethod(field)}(@intCast(${value}));`];
    case "optional": return emitOptionalEncode(field, value, ctx, indent, emitEncodeValue);
    case "bitfield": return emitBitfieldEncode(field, value, indent);
    case "discriminated_union": return emitDuEncode(field, value, ctx, indent);
    case "choice": return emitChoiceEncode(field, value, ctx, indent);
    case "compressed": return emitCompressedEncode(field, value, ctx, indent);
    case "back_reference": return emitBackReferenceEncode(field, { type: field.target_type }, value, ctx, indent);
  }

  // A built-in keyword that falls past the switch above is a gap in this
  // generator, not a type reference. Resolving it as one would report a
  // confusing "unknown type" instead of the missing case (see
  // schema/field-types.ts).
  if (isBuiltinFieldType(field.type)) {
    throw new ZigNotImplemented(`field type '${field.type}'`);
  }

  const recursive = recursiveAlias(field.type, ctx.schema);
  if (recursive !== null) return [`${indent}try ${aliasFunctionName("encode", recursive)}(${value}, ${ENC}, ${CTX});`];

  // Type reference: resolve alias chains and dispatch on the concrete shape.
  const resolved = resolveAlias(ctx.schema, field.type);
  if (!resolved) {
    throw new ZigNotImplemented(`field type '${field.type}' (unresolved type reference)`);
  }
  // Bare alias to a primitive (e.g. `Uint8 -> uint8`): encode as that primitive,
  // carrying the referencing field's endianness.
  const primAlias = zigPrimitiveType(resolved);
  if (primAlias !== null) return emitPrimitiveEncode(resolved, value, e, indent);
  const cls = classifyTypeDef(resolved);
  switch (cls) {
    case "struct":
      return [`${indent}try ${value}.encodeInto(${ENC}, ${CTX});`];
    case "string":
      return emitStringEncode(resolved, value, ctx, indent);
    case "bytes":
      return emitBytesEncode(resolved, value, ctx, indent);
    case "array":
      return emitArrayEncode({ ...resolved, name: field.name }, value, ctx, indent);
    case "varlength":
      return [`${indent}try ${ENC}.${varlengthWriteMethod(resolved)}(@intCast(${value}));`];
    case "enum":
      return emitEnumEncode(resolved, value, field.endianness, ctx.endianness, indent);
    case "discriminated_union":
      return emitDuEncode(resolved, value, ctx, indent);
    case "choice":
      return emitChoiceEncode(resolved, value, ctx, indent);
    case "back_reference":
      return emitBackReferenceEncode(resolved, { type: resolved.target_type }, value, ctx, indent);
    default:
      throw new ZigNotImplemented(`field type '${field.type}' (type reference)`);
  }
}

function emitPrimitiveEncode(field: any, value: string, e: string, indent: string): string[] {
  switch (field.type) {
    case "uint8":
      return [`${indent}try ${ENC}.writeUint8(${value});`];
    case "uint16":
    case "uint32":
    case "uint64":
      return [`${indent}try ${ENC}.write${cap(field.type)}(${value}, ${e});`];
    case "int8":
      return [`${indent}try ${ENC}.writeInt8(${value});`];
    case "int16":
    case "int32":
    case "int64":
      return [`${indent}try ${ENC}.write${cap(field.type)}(${value}, ${e});`];
    case "float32":
      return [`${indent}try ${ENC}.writeFloat32(${value}, ${e});`];
    case "float64":
      return [`${indent}try ${ENC}.writeFloat64(${value}, ${e});`];
    case "bool":
      // Standalone bool encodes as a full byte (0x00 / 0x01).
      return [`${indent}try ${ENC}.writeUint8(@intFromBool(${value}));`];
    case "bit":
      return [`${indent}try ${ENC}.writeBits(@as(u64, ${value}), ${field.size ?? 1});`];
    case "int":
      return [
        `${indent}try ${ENC}.writeBits(@as(u64, @as(u${field.size ?? 32}, @bitCast(${value}))), ${field.size ?? 32});`,
      ];
    default:
      throw new ZigNotImplemented(`primitive ${field.type}`);
  }
}

// ---------------------------------------------------------------------------
// Strings
// ---------------------------------------------------------------------------

/**
 * The string `[]const u8` value carries the wire bytes directly for ascii/utf8
 * (logical text == wire bytes). utf16/latin1 transcoding lands in a later phase.
 */
function assertSimpleEncoding(field: any): void {
  const enc = field.encoding || "utf8";
  if (enc !== "utf8" && enc !== "ascii") {
    throw new ZigNotImplemented(`string encoding '${enc}' (utf16/latin1 later)`);
  }
}

function emitStringEncode(field: any, value: string, ctx: EmitCtx, indent: string): string[] {
  const enc = field.encoding || "utf8";
  if (stringNeedsTranscode(enc)) {
    return emitTranscodedStringEncode(field, value, ctx, indent, enc);
  }
  assertSimpleEncoding(field);
  const kind = field.kind;
  const lines: string[] = [];

  if (kind === "fixed" && field.length !== undefined) {
    return emitFixedBlobEncode(value, field.length, indent);
  }
  if (kind === "null_terminated" || field.terminator !== undefined) {
    const term = field.terminator !== undefined ? field.terminator : 0;
    lines.push(`${indent}try ${ENC}.writeBytes(${value});`);
    lines.push(`${indent}try ${ENC}.writeUint8(${term});`);
    return lines;
  }
  if (kind === "length_prefixed") {
    lines.push(...emitLengthPrefixEncode(field.length_type || "uint8", `${value}.len`, ctx, indent, field.length_encoding));
    lines.push(`${indent}try ${ENC}.writeBytes(${value});`);
    return lines;
  }
  if (kind === "field_referenced") {
    lines.push(`${indent}try ${ENC}.writeBytes(${value});`);
    return lines;
  }
  if (field.length !== undefined) {
    return emitFixedBlobEncode(value, field.length, indent);
  }
  // Raw / greedy string.
  lines.push(`${indent}try ${ENC}.writeBytes(${value});`);
  return lines;
}

/**
 * latin1 / utf16 string encode: transcode the in-memory UTF-8 `[]const u8` into
 * a wire-bytes buffer (owned, freed via defer), then frame it per `kind`. The
 * length prefix / fixed width always measures BYTES, never characters. For
 * utf16 the null terminator is a 2-byte 0x0000 code unit.
 */
function emitTranscodedStringEncode(
  field: any, value: string, ctx: EmitCtx, indent: string, enc: string,
): string[] {
  const isLatin1 = enc === "latin1";
  const lines: string[] = [];
  const wb = uniqueVar("_wb");
  if (isLatin1) {
    lines.push(`${indent}const ${wb} = try ${RT}.encodeLatin1Alloc(${ENC}.allocator, ${value});`);
  } else {
    const e = utf16EndiannessLiteral(field, enc, ctx.endianness);
    lines.push(`${indent}const ${wb} = try ${RT}.encodeUtf16Alloc(${ENC}.allocator, ${value}, ${e});`);
  }
  lines.push(`${indent}defer ${ENC}.allocator.free(${wb});`);

  const kind = field.kind;
  if ((kind === "fixed" || (kind === undefined && field.length !== undefined)) && field.length !== undefined) {
    lines.push(...emitFixedBlobEncode(wb, field.length, indent));
    return lines;
  }
  if (kind === "length_prefixed") {
    lines.push(...emitLengthPrefixEncode(field.length_type || "uint8", `${wb}.len`, ctx, indent, field.length_encoding));
    lines.push(`${indent}try ${ENC}.writeBytes(${wb});`);
    return lines;
  }
  if (kind === "null_terminated" || field.terminator !== undefined) {
    const term = field.terminator !== undefined ? field.terminator : 0;
    lines.push(`${indent}try ${ENC}.writeBytes(${wb});`);
    lines.push(`${indent}try ${ENC}.writeUint8(${term});`);
    if (!isLatin1) lines.push(`${indent}try ${ENC}.writeUint8(${term});`);
    return lines;
  }
  // field_referenced / raw: the length lives in a sibling field (or is implicit).
  lines.push(`${indent}try ${ENC}.writeBytes(${wb});`);
  return lines;
}

// ---------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------

function emitBytesEncode(field: any, value: string, ctx: EmitCtx, indent: string): string[] {
  const kind = field.kind;
  const lines: string[] = [];

  if (kind === "fixed" && field.length !== undefined) {
    return emitFixedBlobEncode(value, field.length, indent);
  }
  if (kind === "length_prefixed") {
    lines.push(...emitLengthPrefixEncode(field.length_type || "uint8", `${value}.len`, ctx, indent, field.length_encoding));
    lines.push(`${indent}try ${ENC}.writeBytes(${value});`);
    return lines;
  }
  if (field.length !== undefined) {
    return emitFixedBlobEncode(value, field.length, indent);
  }
  // field_referenced / raw: write the slice as-is.
  lines.push(`${indent}try ${ENC}.writeBytes(${value});`);
  return lines;
}

/** Write up to `len` bytes of a slice, zero-padding the remainder. */
function emitFixedBlobEncode(value: string, len: number, indent: string): string[] {
  const n = uniqueVar("_n");
  const pad = uniqueVar("_pad");
  return [
    `${indent}const ${n} = @min(${value}.len, @as(usize, ${len}));`,
    `${indent}try ${ENC}.writeBytes(${value}[0..${n}]);`,
    `${indent}var ${pad}: usize = @as(usize, ${len}) - ${n};`,
    `${indent}while (${pad} > 0) : (${pad} -= 1) try ${ENC}.writeUint8(0);`,
  ];
}

// ---------------------------------------------------------------------------
// Arrays (byte-aligned)
// ---------------------------------------------------------------------------

function emitArrayEncode(field: any, value: string, ctx: EmitCtx, indent: string): string[] {
  if (field.transform && field.transform !== "delta") {
    throw new ZigNotImplemented(`array transform '${field.transform}' (Phase 5)`);
  }
  const kind = field.kind;
  const items = field.items;
  const lines: string[] = [];

  // length_prefixed_items: an outer count prefix, then EACH element is framed by
  // its own byte-length prefix. We reserve a placeholder for the per-item length,
  // encode the item directly into the same encoder, then back-patch the
  // placeholder with the bytes it took — the load-bearing two-pass primitive. The length is known immediately after the item, so this
  // is a synchronous patch, not a deferred one.
  if (kind === "length_prefixed_items") {
    return emitLengthPrefixedItemsEncode(field, value, ctx, indent);
  }

  switch (kind) {
    case "fixed":
    case "field_referenced":
    case "eof_terminated":
    case "computed_count":
    case "variant_terminated":
      // No length prefix on the wire — count is fixed / external / implicit /
      // recomputed on decode from an expression. For variant_terminated the
      // terminal marker is itself the array's last element, so encode just
      // writes every item in order (handled by the generic loop below).
      break;
    case "signature_terminated":
    case "null_terminated":
    case "byte_length_prefixed":
    case "packed_count":
      // Framed/terminated kinds: any wire framing is emitted by the dedicated
      // branch below (after the item encoder is built), not an up-front prefix.
      break;
    case "length_prefixed":
      lines.push(...emitLengthPrefixEncode(field.length_type || "uint8", `${value}.len`, ctx, indent, field.length_encoding));
      break;
    default:
      throw new ZigNotImplemented(`array kind '${kind}'`);
  }

  // byte_length_prefixed: a length prefix counting the encoded BYTES of the
  // elements (not the element count).
  if (kind === "byte_length_prefixed") {
    const itemLoop = emitArrayEncode({ ...field, kind: "eof_terminated" }, value, ctx, indent);
    // A varlength (DER/LEB128) byte-length prefix has no fixed width to reserve, so
    // it is inserted once the items are written.
    if ((field.length_type || "uint8") === "varlength") {
      checkMovable(items, field.name, ctx.schema);
      const start = uniqueVar("_blp_start");
      const length = uniqueVar("_blp_len");
      return [
        `${indent}const ${start} = ${CTX}.startContent(${ENC});`,
        ...itemLoop,
        `${indent}const ${length} = try ${ENC}.wholeBytesSince(${start}.byte, ${start}.bit);`,
        `${indent}_ = ${insertLengthCall(start, { encoding: field.length_encoding }, length)};`,
      ];
    }
    // Reserve the prefix, encode the items into the same buffer, then back-patch
    // the byte span — the two-pass primitive.
    const suffix = PLACEHOLDER_SUFFIX[field.length_type || "uint8"];
    if (!suffix) throw new ZigNotImplemented(`length prefix type '${field.length_type}'`);
    const e = zigEndianness(undefined, ctx.endianness);
    const ph = uniqueVar("_bph");
    const start = uniqueVar("_bstart");
    const startBit = uniqueVar("_bstart_bit");
    lines.push(`${indent}const ${ph} = try ${ENC}.placeholder${suffix}();`);
    lines.push(`${indent}const ${start} = ${ENC}.byteOffset();`);
    lines.push(`${indent}const ${startBit} = ${ENC}.bit_offset;`);
    lines.push(...itemLoop);
    lines.push(`${indent}try ${ENC}.patch(${ph}, try ${ENC}.wholeBytesSince(${start}, ${startBit}), ${e});`);
    return lines;
  }

  const itemVar = uniqueVar("_item");
  const itemField = typeof items === "string" ? { type: items } : { ...items };
  delete (itemField as any).name;

  const delta = field.transform === "delta" ? emitDelta(itemField, itemVar, ctx, indent) : undefined;
  const itemLoop = [
    ...(delta ? [delta.declare] : []),
    ...emitArrayLoop(field, value, itemVar, {
      before: delta?.before,
      encode: emitEncodeValue(itemField, delta?.value ?? itemVar, ctx, indent + "    "),
    }, ctx, indent),
  ];

  // null_terminated: write every item, then a terminator byte. With
  // `terminal_variants` (DNS label pointers), the chain may instead end
  // implicitly on a terminal union arm: write the terminator ONLY when the array
  // is empty or its last element's active tag is not a terminal variant.
  if (kind === "null_terminated") {
    const term = field.terminator !== undefined ? field.terminator : 0;
    const terminals: string[] = field.terminal_variants || [];
    lines.push(...itemLoop);
    if (terminals.length === 0) {
      lines.push(`${indent}try ${ENC}.writeUint8(${term});`);
    } else {
      lines.push(`${indent}if (${value}.len == 0) {`);
      lines.push(`${indent}    try ${ENC}.writeUint8(${term});`);
      lines.push(`${indent}} else switch (${value}[${value}.len - 1]) {`);
      for (const t of terminals) lines.push(`${indent}    .${zigTypeName(t)} => {},`);
      lines.push(`${indent}    else => try ${ENC}.writeUint8(${term}),`);
      lines.push(`${indent}}`);
    }
    return lines;
  }

  // packed_count: Thrift packed-collection header — (count<<4)|element_type_tag,
  // with a 0xF nibble escape + unsigned LEB128 count when count >= 15.
  if (kind === "packed_count") {
    const tag = (field.element_type_tag ?? 0) & 0xF;
    lines.push(`${indent}if (${value}.len < 15) {`);
    lines.push(`${indent}    try ${ENC}.writeUint8(@intCast((${value}.len << 4) | ${tag}));`);
    lines.push(`${indent}} else {`);
    lines.push(`${indent}    try ${ENC}.writeUint8(0xF0 | ${tag});`);
    lines.push(`${indent}    try ${ENC}.writeVarlengthLeb128(@intCast(${value}.len));`);
    lines.push(`${indent}}`);
    lines.push(...itemLoop);
    return lines;
  }

  lines.push(...itemLoop);
  return lines;
}

/**
 * Delta transform: a pure wire transform on array elements. The logical array
 * is absolutes on both sides; on the wire we write value[i] - prev using the
 * item's own encoding (a loop-local accumulator starting at 0). Negative deltas
 * wrap around in an unsigned item, and wrap back on decode.
 *
 * `declare` goes before the loop, `before` at the start of its body, and `value`
 * is what to write.
 */
function emitDelta(itemField: any, itemVar: string, ctx: EmitCtx, indent: string): { declare: string; before: string[]; value: string } {
  const itemType = zigDeclaredType(itemField, ctx.schema);
  const previous = uniqueVar("_delta_prev");
  const value = uniqueVar("_delta");
  return {
    declare: `${indent}var ${previous}: ${itemType} = 0;`,
    before: [
      `${indent}    const ${value}: ${itemType} = ${itemVar} -% ${previous};`,
      `${indent}    ${previous} = ${itemVar};`,
    ],
    value,
  };
}

function emitLengthPrefixedItemsEncode(field: any, value: string, ctx: EmitCtx, indent: string): string[] {
  const itemLengthType = field.item_length_type || "uint32";
  const suffix = PLACEHOLDER_SUFFIX[itemLengthType];
  if (!suffix) throw new ZigNotImplemented(`item_length_type '${itemLengthType}'`);
  const e = zigEndianness(undefined, ctx.endianness);

  const lines: string[] = [];
  // Outer count prefix: number of elements.
  lines.push(...emitLengthPrefixEncode(field.length_type || "uint8", `${value}.len`, ctx, indent, field.length_encoding));

  const itemVar = uniqueVar("_item");
  const itemField = typeof field.items === "string" ? { type: field.items } : { ...field.items };
  delete (itemField as any).name;
  const ph = uniqueVar("_iph");
  const start = uniqueVar("_istart");
  const startBit = uniqueVar("_istart_bit");
  const delta = field.transform === "delta" ? emitDelta(itemField, itemVar, ctx, indent) : undefined;
  if (delta) lines.push(delta.declare);
  lines.push(
    ...emitArrayLoop(field, value, itemVar, {
      before: [
        ...(delta?.before ?? []),
        `${indent}    const ${ph} = try ${ENC}.placeholder${suffix}();`,
        `${indent}    const ${start} = ${ENC}.byteOffset();`,
        `${indent}    const ${startBit} = ${ENC}.bit_offset;`,
      ],
      encode: emitEncodeValue(itemField, delta?.value ?? itemVar, ctx, indent + "    "),
      after: [`${indent}    try ${ENC}.patch(${ph}, try ${ENC}.wholeBytesSince(${start}, ${startBit}), ${e});`],
    }, ctx, indent),
  );
  return lines;
}

// ---------------------------------------------------------------------------
// Length prefixes
// ---------------------------------------------------------------------------

function emitLengthPrefixEncode(prefixType: string, lenExpr: string, ctx: EmitCtx, indent: string, encoding?: string): string[] {
  const e = zigEndianness(undefined, ctx.endianness);
  if (prefixType === "varlength") {
    // Varlength length prefix (length_encoding, default DER).
    return [`${indent}try ${ENC}.${varlengthWriteMethod({ type: "varlength", encoding })}(@intCast(${lenExpr}));`];
  }
  return emitIntWrite(prefixType, lenExpr, e, indent);
}

function cap(t: string): string {
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export { RT, ENC, CTX };
