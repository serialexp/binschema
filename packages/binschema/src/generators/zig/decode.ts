// ABOUTME: Field-level decode emission for the Zig generator.
// ABOUTME: Phase 2: primitives, bit fields, strings, bytes, byte-aligned arrays, struct refs.

import { DEC, ALLOC, ROOT, RT } from "./context.js";
import { zigFieldName, zigTypeName, uniqueVar } from "./naming.js";
import {
  zigEndianness,
  zigPrimitiveType,
  zigItemType,
  resolveAlias,
  classifyTypeDef,
  varlengthReadMethod,
  translateConditional,
  stringNeedsTranscode,
  utf16EndiannessLiteral,
} from "./types.js";
import { ZigNotImplemented, type EmitCtx } from "./encode.js";
import { emitEnumDecode } from "./enum.js";
import { emitBitfieldDecode } from "./bitfield.js";
import { emitOptionalDecode } from "./optional.js";
import { emitChoiceDecode, emitDuDecode } from "./union.js";
import { emitCompressedDecode } from "./compression.js";
import { FIELD_ID_ACC } from "./computed.js";
import { isBuiltinFieldType } from "../../schema/field-types.js";

/**
 * Emit statements to decode a single named field of `target` (e.g. "result")
 * from `dec`, threading allocator + root. Indentation defaults to the method
 * body's 8 spaces.
 */
export function generateFieldDecode(
  field: any,
  ctx: EmitCtx,
  target: string,
  indent = "        ",
): string[] {
  if (field.if) throw new ZigNotImplemented("if-form conditional fields");
  // Alignment padding has no struct member: consume the zero bytes that align
  // the decoder's position to `align_to` and assign nothing.
  if (field.type === "padding") return emitPaddingDecode(field, indent);
  const fname = zigFieldName(field.name);
  // Conditional field: decode only when the guard (evaluated over already-decoded
  // siblings in `target`) is true; otherwise the `?T` field is null. computed/
  // const conditionals are deferred (mirrors the encode side).
  if (field.conditional) {
    const cond = translateConditional(field.conditional, target, ctx.fields, ctx.schema);
    const lhs = `${target}.${fname}`;
    // field_id_delta: read the wire delta and reconstruct the absolute id,
    // advancing the accumulator — only when the field is present.
    if (field.computed?.type === "field_id_delta") {
      return [
        `${indent}if (${cond}) {`,
        ...emitFieldIdDeltaDecode(field, ctx, lhs, indent + "    "),
        `${indent}} else {`,
        `${indent}    ${lhs} = null;`,
        `${indent}}`,
      ];
    }
    if (field.computed) throw new ZigNotImplemented("computed conditional field");
    if (field.const !== undefined) throw new ZigNotImplemented("const conditional field");
    const inner = emitDecodeValue(field, ctx, lhs, target, indent + "    ");
    return [
      `${indent}if (${cond}) {`,
      ...inner,
      `${indent}} else {`,
      `${indent}    ${lhs} = null;`,
      `${indent}}`,
    ];
  }
  if (field.computed?.type === "field_id_delta") {
    return emitFieldIdDeltaDecode(field, ctx, `${target}.${fname}`, indent);
  }
  // Computed and const fields are present on the wire (they were written during
  // encode), so they decode exactly like their declared primitive type.
  return emitDecodeValue(field, ctx, `${target}.${fname}`, target, indent);
}

/**
 * Decode a `field_id_delta` field: read the delta in the field's int type,
 * reconstruct the absolute id as `acc + delta`, store it, and advance the
 * accumulator. Mirrors `emitFieldIdDeltaEncode`.
 */
function emitFieldIdDeltaDecode(field: any, ctx: EmitCtx, lhs: string, indent: string): string[] {
  const e = zigEndianness(field.endianness, ctx.endianness);
  const delta = uniqueVar("_fid_delta");
  const idv = uniqueVar("_fid_id");
  const zigInt =
    field.type === "uint8" ? "u8" :
    field.type === "uint16" ? "u16" :
    field.type === "uint32" ? "u32" :
    field.type === "uint64" ? "u64" :
    null;
  if (zigInt === null) throw new ZigNotImplemented(`field_id_delta of non-integer type '${field.type}'`);
  const read =
    field.type === "uint8" ? `${DEC}.readUint8()` :
    field.type === "uint16" ? `${DEC}.readUint16(${e})` :
    field.type === "uint32" ? `${DEC}.readUint32(${e})` :
    `${DEC}.readUint64(${e})`;
  return [
    `${indent}const ${delta} = try ${read};`,
    `${indent}const ${idv}: u64 = std.math.add(u64, ${FIELD_ID_ACC}, ${delta}) catch return error.InvalidValue;`,
    `${indent}${lhs} = try ${RT}.checkedIntCast(${zigInt}, ${idv});`,
    `${indent}${FIELD_ID_ACC} = ${idv};`,
  ];
}

/**
 * Skip alignment padding on decode: advance the decoder past the zero bytes that
 * were written to align to `align_to`. The count is computed from the live
 * position, mirroring the encode side.
 */
function emitPaddingDecode(field: any, indent: string): string[] {
  const align = field.align_to ?? field.pad_to;
  if (!align || align < 1) throw new ZigNotImplemented(`padding without align_to`);
  const tag = zigFieldName(field.name || "padding");
  const need = `_pad_need_${tag}`;
  return [
    `${indent}const ${need} = (${align} - (${DEC}.position() % ${align})) % ${align};`,
    `${indent}_ = try ${DEC}.readBytesSlice(${need});`,
  ];
}

/**
 * Decode a value into the assignment target `lhs`. `structVar` is the enclosing
 * struct result var, used to resolve sibling length/count field references.
 * Shared by struct fields and array items.
 */
export function emitDecodeValue(
  field: any,
  ctx: EmitCtx,
  lhs: string,
  structVar: string,
  indent: string,
): string[] {
  const e = zigEndianness(field.endianness, ctx.endianness);

  const prim = zigPrimitiveType(field);
  if (prim !== null) return emitPrimitiveDecode(field, lhs, e, indent);

  switch (field.type) {
    case "string": return emitStringDecode(field, ctx, lhs, structVar, indent);
    case "bytes": return emitBytesDecode(field, ctx, lhs, structVar, indent);
    case "array": return emitArrayDecode(field, ctx, lhs, structVar, indent);
    case "varlength":
      // On the wire the varlength prefix is a real field; decode it to u64.
      return [`${indent}${lhs} = try ${DEC}.${varlengthReadMethod(field)}();`];
    case "optional": return emitOptionalDecode(field, ctx, lhs, structVar, indent, emitDecodeValue);
    case "bitfield": return emitBitfieldDecode(field, lhs, indent);
    case "discriminated_union": return emitDuDecode(field, ctx, lhs, structVar, indent);
    case "choice": return emitChoiceDecode(field, ctx, lhs, indent);
    case "compressed": return emitCompressedDecode(field, ctx, lhs, indent);
  }

  // A built-in keyword that falls past the switch above is a gap in this
  // generator, not a type reference. Resolving it as one would report a
  // confusing "unknown type" instead of the missing case (see
  // schema/field-types.ts).
  if (isBuiltinFieldType(field.type)) {
    throw new ZigNotImplemented(`field type '${field.type}'`);
  }

  const resolved = resolveAlias(ctx.schema, field.type);
  if (!resolved) {
    throw new ZigNotImplemented(`field type '${field.type}' (unresolved type reference)`);
  }
  // Bare alias to a primitive (e.g. `Uint8 -> uint8`): decode as that primitive,
  // carrying the referencing field's endianness.
  const primAlias = zigPrimitiveType(resolved);
  if (primAlias !== null) return emitPrimitiveDecode(resolved, lhs, e, indent);
  const cls = classifyTypeDef(resolved);
  switch (cls) {
    case "struct":
      return [`${indent}${lhs} = try ${zigTypeName(field.type)}.decodeWith(${ALLOC}, ${DEC}, ${ROOT});`];
    case "string":
      return emitStringDecode(resolved, ctx, lhs, structVar, indent);
    case "bytes":
      return emitBytesDecode(resolved, ctx, lhs, structVar, indent);
    case "array":
      return emitArrayDecode(resolved, ctx, lhs, structVar, indent);
    case "varlength":
      return [`${indent}${lhs} = try ${DEC}.${varlengthReadMethod(resolved)}();`];
    case "enum":
      return emitEnumDecode(resolved, lhs, field.endianness, ctx.endianness, indent);
    case "discriminated_union":
      return emitDuDecode(resolved, ctx, lhs, structVar, indent);
    case "choice":
      return emitChoiceDecode(resolved, ctx, lhs, indent);
    default:
      throw new ZigNotImplemented(`field type '${field.type}' (type reference)`);
  }
}

function emitPrimitiveDecode(field: any, lhs: string, e: string, indent: string): string[] {
  switch (field.type) {
    case "uint8":
      return [`${indent}${lhs} = try ${DEC}.readUint8();`];
    case "uint16":
    case "uint32":
    case "uint64":
      return [`${indent}${lhs} = try ${DEC}.read${cap(field.type)}(${e});`];
    case "int8":
      return [`${indent}${lhs} = try ${DEC}.readInt8();`];
    case "int16":
    case "int32":
    case "int64":
      return [`${indent}${lhs} = try ${DEC}.read${cap(field.type)}(${e});`];
    case "float32":
      return [`${indent}${lhs} = try ${DEC}.readFloat32(${e});`];
    case "float64":
      return [`${indent}${lhs} = try ${DEC}.readFloat64(${e});`];
    case "bool":
      return [`${indent}${lhs} = (try ${DEC}.readUint8()) != 0;`];
    case "bit":
      return [`${indent}${lhs} = @intCast(try ${DEC}.readBits(${field.size ?? 1}));`];
    case "int": {
      const w = field.size ?? 32;
      return [`${indent}${lhs} = @bitCast(@as(u${w}, @intCast(try ${DEC}.readBits(${w}))));`];
    }
    default:
      throw new ZigNotImplemented(`primitive ${field.type}`);
  }
}

// ---------------------------------------------------------------------------
// Strings (decoded as zero-copy sub-slices of the input)
// ---------------------------------------------------------------------------

function assertSimpleEncoding(field: any): void {
  const enc = field.encoding || "utf8";
  if (enc !== "utf8" && enc !== "ascii") {
    throw new ZigNotImplemented(`string encoding '${enc}' (utf16/latin1 later)`);
  }
}

function emitStringDecode(field: any, ctx: EmitCtx, lhs: string, structVar: string, indent: string): string[] {
  const enc = field.encoding || "utf8";
  if (stringNeedsTranscode(enc)) {
    return emitTranscodedStringDecode(field, ctx, lhs, structVar, indent, enc);
  }
  assertSimpleEncoding(field);
  const kind = field.kind;
  const lines: string[] = [];

  if ((kind === "fixed" || (kind === undefined && field.length !== undefined)) && field.length !== undefined) {
    const s = uniqueVar("_s");
    lines.push(`${indent}const ${s} = try ${DEC}.readBytesSlice(${field.length});`);
    lines.push(`${indent}${lhs} = std.mem.trimEnd(u8, ${s}, &[_]u8{0});`);
    return lines;
  }
  if (kind === "null_terminated" || field.terminator !== undefined) {
    const term = field.terminator !== undefined ? field.terminator : 0;
    lines.push(`${indent}${lhs} = try ${DEC}.readUntilByte(${term});`);
    return lines;
  }
  if (kind === "length_prefixed") {
    const lenVar = uniqueVar("_len");
    lines.push(...emitLengthPrefixDecode(field.length_type || "uint8", lenVar, ctx, indent, field.length_encoding));
    lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(${lenVar});`);
    return lines;
  }
  if (kind === "field_referenced" && field.length_field) {
    lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(try ${RT}.checkedUsize(${siblingRef(field.length_field, structVar, ctx.rootTypeName, ctx.fields, ctx.rootFieldNames)}));`);
    return lines;
  }
  if (field.length_field) {
    lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(try ${RT}.checkedUsize(${siblingRef(field.length_field, structVar, ctx.rootTypeName, ctx.fields, ctx.rootFieldNames)}));`);
    return lines;
  }
  // Greedy: consume the rest of the buffer.
  const rem = uniqueVar("_rem");
  lines.push(`${indent}const ${rem} = ${DEC}.bytes.len - ${DEC}.byte_offset;`);
  lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(${rem});`);
  return lines;
}

/**
 * latin1 / utf16 string decode: read the wire bytes for this field, then
 * transcode them to in-memory UTF-8 (allocated via the arena `allocator`). For
 * fixed widths the meaningful prefix ends at the first null (1 byte for latin1,
 * a 0x0000 code unit for utf16); null_terminated stops at and consumes that same
 * sentinel.
 */
function emitTranscodedStringDecode(
  field: any, ctx: EmitCtx, lhs: string, structVar: string, indent: string, enc: string,
): string[] {
  const isLatin1 = enc === "latin1";
  const decFn = isLatin1 ? "decodeLatin1Alloc" : "decodeUtf16Alloc";
  const e = utf16EndiannessLiteral(field, enc, ctx.endianness);
  const eArg = isLatin1 ? "" : `, ${e}`;
  const transcode = (rawExpr: string) => `${indent}${lhs} = try ${RT}.${decFn}(${ALLOC}, ${rawExpr}${eArg});`;
  const kind = field.kind;
  const lines: string[] = [];

  if ((kind === "fixed" || (kind === undefined && field.length !== undefined)) && field.length !== undefined) {
    const raw = uniqueVar("_raw");
    lines.push(`${indent}const ${raw} = try ${DEC}.readBytesSlice(${field.length});`);
    const end = uniqueVar("_end");
    if (isLatin1) {
      lines.push(`${indent}const ${end} = std.mem.indexOfScalar(u8, ${raw}, 0) orelse ${raw}.len;`);
    } else {
      // Stop at the first 0x0000 code unit (scanning 2-byte aligned).
      const j = uniqueVar("_j");
      lines.push(`${indent}var ${end}: usize = ${raw}.len;`);
      lines.push(`${indent}{`);
      lines.push(`${indent}    var ${j}: usize = 0;`);
      lines.push(`${indent}    while (${j} + 1 < ${raw}.len) : (${j} += 2) {`);
      lines.push(`${indent}        if (${RT}.readUtf16Unit(${raw}, ${j}, ${e}) == 0) { ${end} = ${j}; break; }`);
      lines.push(`${indent}    }`);
      lines.push(`${indent}}`);
    }
    lines.push(transcode(`${raw}[0..${end}]`));
    return lines;
  }

  if (kind === "length_prefixed") {
    const lenVar = uniqueVar("_len");
    lines.push(...emitLengthPrefixDecode(field.length_type || "uint8", lenVar, ctx, indent, field.length_encoding));
    const raw = uniqueVar("_raw");
    lines.push(`${indent}const ${raw} = try ${DEC}.readBytesSlice(${lenVar});`);
    lines.push(transcode(raw));
    return lines;
  }

  if (kind === "null_terminated" || field.terminator !== undefined) {
    const term = field.terminator !== undefined ? field.terminator : 0;
    if (isLatin1) {
      const raw = uniqueVar("_raw");
      lines.push(`${indent}const ${raw} = try ${DEC}.readUntilByte(${term});`);
      lines.push(transcode(raw));
    } else {
      // Collect 2-byte code units until a 0x0000 unit (consumed), then transcode.
      const list = uniqueVar("_u16");
      const b0 = uniqueVar("_b0");
      const b1 = uniqueVar("_b1");
      lines.push(`${indent}var ${list} = std.ArrayList(u8).empty;`);
      lines.push(`${indent}defer ${list}.deinit(${ALLOC});`);
      lines.push(`${indent}while (true) {`);
      lines.push(`${indent}    const ${b0} = try ${DEC}.readUint8();`);
      lines.push(`${indent}    const ${b1} = try ${DEC}.readUint8();`);
      lines.push(`${indent}    if (${b0} == 0 and ${b1} == 0) break;`);
      lines.push(`${indent}    try ${list}.append(${ALLOC}, ${b0});`);
      lines.push(`${indent}    try ${list}.append(${ALLOC}, ${b1});`);
      lines.push(`${indent}}`);
      lines.push(transcode(`${list}.items`));
    }
    return lines;
  }

  if (field.length_field) {
    const raw = uniqueVar("_raw");
    lines.push(`${indent}const ${raw} = try ${DEC}.readBytesSlice(try ${RT}.checkedUsize(${siblingRef(field.length_field, structVar, ctx.rootTypeName, ctx.fields, ctx.rootFieldNames)}));`);
    lines.push(transcode(raw));
    return lines;
  }

  // Greedy: consume the rest of the buffer, then transcode.
  const rem = uniqueVar("_rem");
  const raw = uniqueVar("_raw");
  lines.push(`${indent}const ${rem} = ${DEC}.bytes.len - ${DEC}.byte_offset;`);
  lines.push(`${indent}const ${raw} = try ${DEC}.readBytesSlice(${rem});`);
  lines.push(transcode(raw));
  return lines;
}

// ---------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------

function emitBytesDecode(field: any, ctx: EmitCtx, lhs: string, structVar: string, indent: string): string[] {
  const kind = field.kind;
  const lines: string[] = [];

  if (kind === "fixed" && field.length !== undefined) {
    lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(${field.length});`);
    return lines;
  }
  if (kind === "length_prefixed") {
    const lenVar = uniqueVar("_len");
    lines.push(...emitLengthPrefixDecode(field.length_type || "uint8", lenVar, ctx, indent, field.length_encoding));
    lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(${lenVar});`);
    return lines;
  }
  if (kind === "field_referenced" && field.length_field) {
    lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(try ${RT}.checkedUsize(${siblingRef(field.length_field, structVar, ctx.rootTypeName, ctx.fields, ctx.rootFieldNames)}));`);
    return lines;
  }
  if (field.length !== undefined) {
    lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(${field.length});`);
    return lines;
  }
  if (field.length_field) {
    lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(try ${RT}.checkedUsize(${siblingRef(field.length_field, structVar, ctx.rootTypeName, ctx.fields, ctx.rootFieldNames)}));`);
    return lines;
  }
  const rem = uniqueVar("_rem");
  lines.push(`${indent}const ${rem} = ${DEC}.bytes.len - ${DEC}.byte_offset;`);
  lines.push(`${indent}${lhs} = try ${DEC}.readBytesSlice(${rem});`);
  return lines;
}

// ---------------------------------------------------------------------------
// Arrays (byte-aligned, heap-allocated)
// ---------------------------------------------------------------------------

function emitArrayDecode(field: any, ctx: EmitCtx, lhs: string, structVar: string, indent: string): string[] {
  if (field.transform && field.transform !== "delta") {
    throw new ZigNotImplemented(`array transform '${field.transform}' (Phase 5)`);
  }
  const kind = field.kind;
  const items = field.items;
  const itemType = zigItemType(items, ctx.schema);
  const itemField = typeof items === "string" ? { type: items } : { ...items };
  delete (itemField as any).name;

  const lines: string[] = [];
  const list = uniqueVar("_arr");
  const i = uniqueVar("_i");
  const item = uniqueVar("_it");

  // length_prefixed_items: read the outer count, then for each element consume
  // its per-item byte-length prefix and decode the (self-describing) item. The
  // per-item length is informational here — the item's own decode consumes the
  // exact bytes — so we read and discard it, matching the TS/Python reference.
  const minElemBytes = minElementBytes(itemField, ctx.schema);

  if (kind === "length_prefixed_items") {
    const lenVar = uniqueVar("_len");
    const cntVar = uniqueVar("_cnt");
    lines.push(...emitLengthPrefixDecode(field.length_type || "uint8", lenVar, ctx, indent, field.length_encoding));
    lines.push(`${indent}const ${cntVar}: usize = try ${RT}.checkedUsize(${lenVar});`);
    const minItemBytes = minLengthPrefixBytes(field.item_length_type || "uint32") + minElemBytes;
    lines.push(`${indent}if (${cntVar} > ${DEC}.remainingBytes() / ${minItemBytes}) return ${DEC}.endOfInput();`);
    const buf = uniqueVar("_buf");
    lines.push(`${indent}const ${buf} = try ${ALLOC}.alloc(${itemType}, ${cntVar});`);
    // Free the slice if any element decode below fails (e.g. a truncated buffer).
    lines.push(`${indent}errdefer ${ALLOC}.free(${buf});`);
    const ilen = uniqueVar("_ilen");
    lines.push(`${indent}for (0..${buf}.len) |${i}| {`);
    lines.push(...emitLengthPrefixDecode(field.item_length_type || "uint32", ilen, ctx, indent + "    "));
    lines.push(`${indent}    _ = ${ilen};`);
    lines.push(...emitDecodeValue(itemField, ctx, `${buf}[${i}]`, structVar, indent + "    "));
    lines.push(`${indent}}`);
    lines.push(`${indent}${lhs} = ${buf};`);
    return lines;
  }

  if (kind === "eof_terminated") {
    // Unknown count: accumulate until the buffer is exhausted.
    lines.push(`${indent}var ${list} = std.ArrayList(${itemType}).empty;`);
    lines.push(`${indent}errdefer ${list}.deinit(${ALLOC});`);
    lines.push(`${indent}while (${DEC}.hasMore()) {`);
    lines.push(`${indent}    var ${item}: ${itemType} = undefined;`);
    lines.push(...emitDecodeValue(itemField, ctx, item, structVar, indent + "    "));
    lines.push(`${indent}    try ${list}.append(${ALLOC}, ${item});`);
    lines.push(`${indent}}`);
    lines.push(`${indent}${lhs} = try ${list}.toOwnedSlice(${ALLOC});`);
    return lines;
  }

  // variant_terminated: read polymorphic (union) items until a decoded item's
  // active variant is one of `terminal_variants`. The terminal marker is itself
  // the array's last element (it stays in the slice), so we append first and then
  // break on a terminal tag — mirroring the TS/Python reference.
  if (kind === "variant_terminated") {
    const terminals: string[] = field.terminal_variants || [];
    if (terminals.length === 0) {
      throw new ZigNotImplemented("variant_terminated array without terminal_variants");
    }
    const arms = terminals.map((t) => `${indent}        .${zigTypeName(t)} => break,`);
    lines.push(`${indent}var ${list} = std.ArrayList(${itemType}).empty;`);
    lines.push(`${indent}errdefer ${list}.deinit(${ALLOC});`);
    lines.push(`${indent}while (true) {`);
    lines.push(`${indent}    if (!${DEC}.hasMore()) break;`);
    lines.push(`${indent}    var ${item}: ${itemType} = undefined;`);
    lines.push(...emitDecodeValue(itemField, ctx, item, structVar, indent + "    "));
    lines.push(`${indent}    try ${list}.append(${ALLOC}, ${item});`);
    lines.push(`${indent}    switch (${item}) {`);
    lines.push(...arms);
    lines.push(`${indent}        else => {},`);
    lines.push(`${indent}    }`);
    lines.push(`${indent}}`);
    lines.push(`${indent}${lhs} = try ${list}.toOwnedSlice(${ALLOC});`);
    return lines;
  }

  // null_terminated: read items until a terminator byte is peeked (and consumed).
  // With `terminal_variants` (DNS label pointers), a decoded item whose active
  // tag is terminal also ends the chain — but with no trailing terminator byte
  // (the pointer is itself the end). The leading peek still guards against
  // mis-decoding a 0x00 terminator as a zero-length item.
  if (kind === "null_terminated") {
    const term = field.terminator !== undefined ? field.terminator : 0;
    const terminals: string[] = field.terminal_variants || [];
    lines.push(`${indent}var ${list} = std.ArrayList(${itemType}).empty;`);
    lines.push(`${indent}errdefer ${list}.deinit(${ALLOC});`);
    lines.push(`${indent}while (true) {`);
    lines.push(`${indent}    if (!${DEC}.hasMore()) break;`);
    lines.push(`${indent}    if ((try ${DEC}.peekUint8()) == ${term}) {`);
    lines.push(`${indent}        _ = try ${DEC}.readUint8();`);
    lines.push(`${indent}        break;`);
    lines.push(`${indent}    }`);
    lines.push(`${indent}    var ${item}: ${itemType} = undefined;`);
    lines.push(...emitDecodeValue(itemField, ctx, item, structVar, indent + "    "));
    lines.push(`${indent}    try ${list}.append(${ALLOC}, ${item});`);
    if (terminals.length > 0) {
      lines.push(`${indent}    switch (${item}) {`);
      for (const t of terminals) lines.push(`${indent}        .${zigTypeName(t)} => break,`);
      lines.push(`${indent}        else => {},`);
      lines.push(`${indent}    }`);
    }
    lines.push(`${indent}}`);
    lines.push(`${indent}${lhs} = try ${list}.toOwnedSlice(${ALLOC});`);
    return lines;
  }

  // signature_terminated: peek a typed sentinel at the current position; stop when
  // it matches. The sentinel itself is consumed by a following sibling field, so
  // we leave it in the stream.
  if (kind === "signature_terminated") {
    const tv = field.terminator_value;
    const tt = field.terminator_type;
    if (tv === undefined || tt === undefined) {
      throw new ZigNotImplemented("signature_terminated without terminator_value/type");
    }
    const e = zigEndianness(field.terminator_endianness, ctx.endianness);
    const peek =
      tt === "uint8" ? `${DEC}.peekUint8()` :
      tt === "uint16" ? `${DEC}.peekUint16(${e})` :
      tt === "uint32" ? `${DEC}.peekUint32(${e})` :
      null;
    if (peek === null) throw new ZigNotImplemented(`signature terminator type '${tt}'`);
    lines.push(`${indent}var ${list} = std.ArrayList(${itemType}).empty;`);
    lines.push(`${indent}errdefer ${list}.deinit(${ALLOC});`);
    lines.push(`${indent}while (true) {`);
    lines.push(`${indent}    if (!${DEC}.hasMore()) break;`);
    lines.push(`${indent}    if ((try ${peek}) == ${tv}) break;`);
    lines.push(`${indent}    var ${item}: ${itemType} = undefined;`);
    lines.push(...emitDecodeValue(itemField, ctx, item, structVar, indent + "    "));
    lines.push(`${indent}    try ${list}.append(${ALLOC}, ${item});`);
    lines.push(`${indent}}`);
    lines.push(`${indent}${lhs} = try ${list}.toOwnedSlice(${ALLOC});`);
    return lines;
  }

  // byte_length_prefixed: a byte-count prefix bounds the elements, which have to
  // fill it exactly and cannot read past it.
  if (kind === "byte_length_prefixed") {
    const lenVar = uniqueVar("_blen");
    const lenUsize = uniqueVar("_blen_u");
    const frame = uniqueVar("_frame");
    const isDelta = field.transform === "delta";
    const runVar = isDelta ? uniqueVar("_delta_run") : "";
    lines.push(...emitLengthPrefixDecode(field.length_type || "uint8", lenVar, ctx, indent, field.length_encoding));
    lines.push(`${indent}const ${lenUsize}: usize = try ${RT}.checkedUsize(${lenVar});`);
    lines.push(`${indent}var ${frame} = try ${DEC}.enterFrame(${lenUsize});`);
    if (isDelta) lines.push(`${indent}var ${runVar}: ${itemType} = 0;`);
    lines.push(`${indent}var ${list} = std.ArrayList(${itemType}).empty;`);
    lines.push(`${indent}errdefer ${list}.deinit(${ALLOC});`);
    lines.push(`${indent}while (try ${DEC}.nextInFrame(&${frame})) {`);
    lines.push(`${indent}    var ${item}: ${itemType} = undefined;`);
    lines.push(...emitDecodeValue(itemField, ctx, item, structVar, indent + "    "));
    if (isDelta) lines.push(`${indent}    ${runVar} += ${item};`);
    lines.push(`${indent}    try ${list}.append(${ALLOC}, ${isDelta ? runVar : item});`);
    lines.push(`${indent}}`);
    lines.push(`${indent}try ${DEC}.leaveFrame(${frame});`);
    lines.push(`${indent}${lhs} = try ${list}.toOwnedSlice(${ALLOC});`);
    return lines;
  }

  // packed_count: Thrift header — high nibble is the count (low nibble the element
  // type tag, ignored here); a 0xF high nibble escapes to a LEB128 count.
  if (kind === "packed_count") {
    const hdr = uniqueVar("_phdr");
    const cnt = uniqueVar("_pcnt");
    lines.push(`${indent}const ${hdr} = try ${DEC}.readUint8();`);
    lines.push(`${indent}var ${cnt}: usize = (@as(usize, ${hdr}) >> 4) & 0x0F;`);
    lines.push(`${indent}if (${cnt} == 0x0F) ${cnt} = try ${RT}.checkedUsize(try ${DEC}.readVarlengthLeb128());`);
    lines.push(...emitCountedArrayLoop(cnt, itemField, itemType, minElemBytes, false, ctx, lhs, structVar, indent));
    return lines;
  }

  // Known count: read N, bound against remaining input, allocate, fill.
  let countExpr: string;
  if (kind === "fixed" && field.length !== undefined) {
    countExpr = `@as(usize, ${field.length})`;
  } else if (kind === "length_prefixed") {
    const lenVar = uniqueVar("_len");
    lines.push(...emitLengthPrefixDecode(field.length_type || "uint8", lenVar, ctx, indent, field.length_encoding));
    countExpr = `try ${RT}.checkedUsize(${lenVar})`;
  } else if (kind === "field_referenced" && (field.length_field || field.count_field)) {
    countExpr = `try ${RT}.checkedUsize(${siblingRef(field.length_field || field.count_field, structVar, ctx.rootTypeName, ctx.fields, ctx.rootFieldNames)})`;
  } else if (kind === "computed_count" && field.count_expr) {
    countExpr = translateCountExpr(field.count_expr, structVar);
  } else {
    throw new ZigNotImplemented(`array kind '${kind}'`);
  }

  const cntVar = uniqueVar("_cnt");
  lines.push(`${indent}const ${cntVar}: usize = ${countExpr};`);
  lines.push(...emitCountedArrayLoop(cntVar, itemField, itemType, minElemBytes, field.transform === "delta", ctx, lhs, structVar, indent));
  return lines;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emitCountedArrayLoop(
  cntVar: string,
  itemField: any,
  itemType: string,
  minElemBytes: number,
  isDelta: boolean,
  ctx: EmitCtx,
  lhs: string,
  structVar: string,
  indent: string,
): string[] {
  const lines: string[] = [];
  const i = uniqueVar("_i");
  const runVar = isDelta ? uniqueVar("_delta_run") : "";
  const dit = isDelta ? uniqueVar("_dit") : "";

  if (minElemBytes >= 1) {
    lines.push(`${indent}if (${cntVar} > ${DEC}.remainingBytes() / ${minElemBytes}) return ${DEC}.endOfInput();`);
    const buf = uniqueVar("_buf");
    if (isDelta) lines.push(`${indent}var ${runVar}: ${itemType} = 0;`);
    lines.push(`${indent}const ${buf} = try ${ALLOC}.alloc(${itemType}, ${cntVar});`);
    lines.push(`${indent}errdefer ${ALLOC}.free(${buf});`);
    lines.push(`${indent}for (0..${buf}.len) |${i}| {`);
    if (isDelta) {
      lines.push(`${indent}    var ${dit}: ${itemType} = undefined;`);
      lines.push(...emitDecodeValue(itemField, ctx, dit, structVar, indent + "    "));
      lines.push(`${indent}    ${runVar} += ${dit};`);
      lines.push(`${indent}    ${buf}[${i}] = ${runVar};`);
    } else {
      lines.push(...emitDecodeValue(itemField, ctx, `${buf}[${i}]`, structVar, indent + "    "));
    }
    lines.push(`${indent}}`);
    lines.push(`${indent}${lhs} = ${buf};`);
    return lines;
  }

  // Conservative fallback when an item may consume 0 bytes (e.g. sub-byte bits
  // or an empty struct): grow lazily with a capped initial capacity so a crafted
  // wire count cannot OOM-bomb the allocator before reading input.
  const list = uniqueVar("_arr");
  const item = uniqueVar("_it");
  if (isDelta) lines.push(`${indent}var ${runVar}: ${itemType} = 0;`);
  lines.push(`${indent}var ${list} = try std.ArrayList(${itemType}).initCapacity(${ALLOC}, @min(${cntVar}, 1024));`);
  lines.push(`${indent}errdefer ${list}.deinit(${ALLOC});`);
  lines.push(`${indent}for (0..${cntVar}) |_| {`);
  lines.push(`${indent}    var ${item}: ${itemType} = undefined;`);
  lines.push(...emitDecodeValue(itemField, ctx, item, structVar, indent + "    "));
  if (isDelta) {
    lines.push(`${indent}    ${runVar} += ${item};`);
    lines.push(`${indent}    try ${list}.append(${ALLOC}, ${runVar});`);
  } else {
    lines.push(`${indent}    try ${list}.append(${ALLOC}, ${item});`);
  }
  lines.push(`${indent}}`);
  lines.push(`${indent}${lhs} = try ${list}.toOwnedSlice(${ALLOC});`);
  return lines;
}

function minLengthPrefixBytes(prefixType: string): number {
  switch (prefixType) {
    case "uint8": return 1;
    case "uint16": return 2;
    case "uint32": return 4;
    case "uint64": return 8;
    case "varlength": return 1;
    default: return 1;
  }
}

/**
 * Conservative lower bound on the number of whole wire bytes consumed by one
 * decoded element. Returning 0 is always safe (triggers capped lazy growth).
 */
function minElementBytes(field: any, schema: any, seen = new Set<string>()): number {
  if (!field || !field.type) return 0;
  switch (field.type) {
    case "uint8": case "int8": case "bool": case "varlength": return 1;
    case "uint16": case "int16": return 2;
    case "uint32": case "int32": case "float32": return 4;
    case "uint64": case "int64": case "float64": return 8;
    case "string":
      if (field.kind === "fixed" && typeof field.length === "number") return field.length;
      if (field.kind === "length_prefixed") return minLengthPrefixBytes(field.length_type || "uint8");
      if (field.kind === "null_terminated" || field.terminator !== undefined) {
        return field.encoding === "utf16" ? 2 : 1;
      }
      return 0;
    case "bytes":
      if (field.kind === "fixed" && typeof field.length === "number") return field.length;
      if (field.kind === "length_prefixed") return minLengthPrefixBytes(field.length_type || "uint8");
      return 0;
    case "array":
      if (field.kind === "fixed" && typeof field.length === "number") {
        const inner = typeof field.items === "string" ? { type: field.items } : field.items;
        return field.length * minElementBytes(inner, schema, seen);
      }
      if (field.kind === "length_prefixed" || field.kind === "length_prefixed_items" || field.kind === "byte_length_prefixed") {
        return minLengthPrefixBytes(field.length_type || "uint8");
      }
      if (field.kind === "packed_count") return 1;
      return 0;
    case "optional":
      return (field.presence_type || "uint8") === "bit" ? 0 : minLengthPrefixBytes(field.presence_type || "uint8");
    case "compressed":
      return minLengthPrefixBytes(field.size_type || "uint32") + minLengthPrefixBytes(field.length_type || "uint32");
    case "bit":
    case "int":
    case "bitfield":
    case "padding":
      return 0;
  }
  if (seen.has(field.type)) return 0;
  const resolved = resolveAlias(schema, field.type);
  if (!resolved) return 0;
  const nextSeen = new Set(seen);
  nextSeen.add(field.type);
  const cls = classifyTypeDef(resolved);
  if (cls === "enum") {
    return minLengthPrefixBytes(resolved.repr || "uint8");
  }
  if (cls === "struct" && Array.isArray(resolved.sequence)) {
    let total = 0;
    for (const f of resolved.sequence) {
      if (f.conditional || f.if) continue;
      total += minElementBytes(f, schema, nextSeen);
    }
    return total;
  }
  if (cls !== "unknown") {
    return minElementBytes(resolved, schema, nextSeen);
  }
  return 0;
}

function emitLengthPrefixDecode(
  prefixType: string,
  varName: string,
  ctx: EmitCtx,
  indent: string,
  encoding?: string,
): string[] {
  const e = zigEndianness(undefined, ctx.endianness);
  switch (prefixType) {
    case "uint8":
      return [`${indent}const ${varName} = try ${DEC}.readUint8();`];
    case "uint16":
      return [`${indent}const ${varName} = try ${DEC}.readUint16(${e});`];
    case "uint32":
      return [`${indent}const ${varName} = try ${DEC}.readUint32(${e});`];
    case "uint64":
      return [`${indent}const ${varName} = try ${DEC}.readUint64(${e});`];
    case "varlength":
      // DER/LEB128 length prefix: width is self-describing in the stream.
      return [`${indent}const ${varName} = try ${DEC}.${varlengthReadMethod({ type: "varlength", encoding })}();`];
    default:
      throw new ZigNotImplemented(`length prefix type '${prefixType}'`);
  }
}

/**
 * Reference to a field already decoded into the struct result var. Plain names
 * (`len`) and dotted sibling-nested paths (`header.uncompressed_length`,
 * `middle.deep_header.payload_length`) resolve against the local struct value.
 * Cross-struct `../parent` and `_root.` refs need parent/root threading and are
 * handled in a later Phase-3 layer.
 */
/**
 * Translate a `computed_count` arithmetic expression (e.g. `max - min + 1` or
 * `(max_byte2 - min_byte2 + 1) * (max_byte1 - min_byte1 + 1)`) into a Zig usize
 * expression. Bare identifiers resolve to already-decoded sibling fields; each
 * is widened to `usize` so intermediate products don't overflow the field's
 * narrow storage type. Operators, numbers and parentheses pass through (Zig
 * shares C's +/-/* precedence). The schema guarantees non-negative results.
 */
function translateCountExpr(expr: string, structVar: string): string {
  // Reject anything beyond arithmetic on identifiers/dotted paths/numbers so we never emit
  // an unintended construct.
  if (!/^[A-Za-z0-9_.+\-*/%()\s]+$/.test(expr)) {
    throw new ZigNotImplemented(`computed_count expression '${expr}' (unsupported syntax)`);
  }
  const translated = expr.replace(
    /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g,
    (path) => {
      const zigPath = path.split(".").map(zigFieldName).join(".");
      return `(try ${RT}.checkedUsize(${structVar}.${zigPath}))`;
    },
  );
  return `@as(usize, ${translated})`;
}

function siblingRef(
  fieldRef: string,
  structVar: string,
  rootTypeName?: string,
  localFields?: any[],
  rootFieldNames?: Set<string>,
): string {
  if (fieldRef.startsWith("_root")) {
    // `_root.a.b` → read field `a.b` on the decoded entry struct. The threaded
    // `root` pointer is `?*const anyopaque`; cast it back to the entry type. The
    // entry decoder seeds `root` to itself, so this is non-null here.
    if (!rootTypeName) {
      throw new ZigNotImplemented(`_root reference '${fieldRef}' without a known root type`);
    }
    const segs = fieldRef.split(".").slice(1).map((s) => zigFieldName(s));
    if (segs.length === 0) {
      throw new ZigNotImplemented(`bare '_root' reference '${fieldRef}'`);
    }
    return `@as(*const ${rootTypeName}, @ptrCast(@alignCast(${ROOT}.?))).${segs.join(".")}`;
  }
  if (fieldRef.startsWith("../")) {
    throw new ZigNotImplemented(`parent field reference '${fieldRef}' (cross-struct)`);
  }
  const segs = fieldRef.split(".").map((s) => zigFieldName(s));
  // Cross-struct guard: a bare reference whose first segment is not a field of the
  // struct being decoded resolves against an ancestor scope (a header field in an
  // outer message, e.g. DNS `qdcount`). That needs the parent-stack feature, which
  // is deferred — skip the suite cleanly rather than emit a reference to a missing
  // field (which would fail to compile and break the whole batch).
  if (localFields && localFields.length > 0) {
    const have = new Set(
      localFields.filter((f: any) => f && f.name).map((f: any) => zigFieldName(f.name)),
    );
    if (!have.has(segs[0])) {
      // Not a local field: an ancestor-scope reference. When it names a field of
      // the entry (root) type, resolve it through the threaded `root` pointer —
      // the same mechanism `_root.a.b` uses (DNS `qdcount` lives in the header).
      if (rootTypeName && rootFieldNames?.has(segs[0])) {
        return `@as(*const ${rootTypeName}, @ptrCast(@alignCast(${ROOT}.?))).${segs.join(".")}`;
      }
      throw new ZigNotImplemented(`cross-struct field reference '${fieldRef}' (ancestor scope)`);
    }
  }
  return `${structVar}.${segs.join(".")}`;
}

function cap(t: string): string {
  return t.charAt(0).toUpperCase() + t.slice(1);
}
