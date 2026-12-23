// ABOUTME: `compressed` wire-transform region emission for Zig (store/deflate/gzip).
// ABOUTME: Plus back_reference / DNS-style label compression pointers (encode + decode).

import type { BinarySchema } from "../../schema/binary-schema.js";
import { RT, ENC, CTX, DEC, ALLOC, ROOT } from "./context.js";
import { isRequiredPointer, pointsToLatest } from "../encode-context.js";
import { type PointerLayout, nothingToPointTo, pointerLayout } from "../back-reference.js";
import { zigTypeName, uniqueVar } from "./naming.js";
import { zigEndianness, resolveAlias, classifyTypeDef } from "./types.js";
import { ZigNotImplemented, emitUnrecordedValue, type EmitCtx } from "./encode.js";
import { emitDecodeValue } from "./decode.js";
import { emitIntWrite } from "./computed.js";

export function schemaUsesCompression(schema: any): boolean {
  // Mirrors python.ts schemaUsesCompression: scan for compressed/back_reference shapes.
  for (const typeDef of Object.values(schema.types ?? {})) {
    const t = typeDef as any;
    if (t?.type === "back_reference") return true;
    const seq = t?.sequence;
    if (Array.isArray(seq)) {
      for (const f of seq) {
        if (f?.type === "compressed" || f?.compressed || f?.back_reference) return true;
      }
    }
  }
  return false;
}

const SIZE_TYPES = new Set(["uint8", "uint16", "uint32", "uint64"]);


/** Emit a `const <name> = read…;` for a size field using the given size type. */
function sizeRead(sizeType: string, name: string, e: string, indent: string): string {
  switch (sizeType) {
    case "uint8": return `${indent}const ${name} = try ${DEC}.readUint8();`;
    case "uint16": return `${indent}const ${name} = try ${DEC}.readUint16(${e});`;
    case "uint32": return `${indent}const ${name} = try ${DEC}.readUint32(${e});`;
    case "uint64": return `${indent}const ${name} = try ${DEC}.readUint64(${e});`;
    default: throw new ZigNotImplemented(`compressed size type '${sizeType}'`);
  }
}

/**
 * Resolve the inner struct type name of a `compressed` field. The inner value is
 * encoded to a self-contained buffer via its own `encode`/`decode`, so it must
 * be a named struct (the only shape with those methods). Inline/primitive inner
 * types are a later extension.
 */
function innerStructName(field: any, schema: BinarySchema): string {
  const vt = field.value_type;
  if (typeof vt !== "string") {
    throw new ZigNotImplemented("compressed inline value_type (named struct only)");
  }
  const cls = classifyTypeDef(resolveAlias(schema, vt));
  if (cls !== "struct") {
    throw new ZigNotImplemented(`compressed value_type '${vt}' (named struct only, got ${cls})`);
  }
  return zigTypeName(vt);
}

function framingTypes(field: any): { sizeType: string; lengthType: string; codec: string } {
  const codec = field.codec;
  if (typeof codec !== "string") throw new ZigNotImplemented("compressed without codec");
  const sizeType = field.size_type || "uint32";
  const lengthType = field.length_type || "uint32";
  if (!SIZE_TYPES.has(sizeType) || !SIZE_TYPES.has(lengthType)) {
    throw new ZigNotImplemented(`compressed framing types '${sizeType}'/'${lengthType}'`);
  }
  return { sizeType, lengthType, codec };
}

/**
 * Encode a `compressed` region: serialize the inner value to a self-contained
 * buffer, run it through the codec, and frame it as
 *   [uncompressed_size: size_type][compressed_length: length_type][bytes…].
 * The inner `.encode` is a fresh top-level pass (the region is self-contained),
 * so it composes with the outer two-pass machinery without sharing its context.
 */
export function emitCompressedEncode(field: any, value: string, ctx: EmitCtx, indent: string): string[] {
  innerStructName(field, ctx.schema); // validate inner shape (throws clean if unsupported)
  const { sizeType, lengthType, codec } = framingTypes(field);
  const e = zigEndianness(field.endianness, ctx.endianness);
  const inner = uniqueVar("_inner");
  const comp = uniqueVar("_comp");
  return [
    `${indent}// compressed region: encode inner, compress, frame`,
    `${indent}const ${inner} = try ${value}.encode(${ENC}.allocator);`,
    `${indent}defer ${ENC}.allocator.free(${inner});`,
    `${indent}const ${comp} = try ${RT}.compressWith(${ENC}.allocator, "${codec}", ${inner});`,
    `${indent}defer ${ENC}.allocator.free(${comp});`,
    ...emitIntWrite(sizeType, `${inner}.len`, e, indent),
    ...emitIntWrite(lengthType, `${comp}.len`, e, indent),
    `${indent}try ${ENC}.writeBytes(${comp});`,
  ];
}

/**
 * Decode a `compressed` region: read the two framing sizes, let the runtime
 * expand the region within its limits, and decode the inner type over the
 * decompressed buffer with a decoder that shares those limits.
 */
export function emitCompressedDecode(field: any, ctx: EmitCtx, lhs: string, indent: string): string[] {
  const innerName = innerStructName(field, ctx.schema);
  const { sizeType, lengthType, codec } = framingTypes(field);
  const e = zigEndianness(field.endianness, ctx.endianness);
  const usize = uniqueVar("_usize");
  const clen = uniqueVar("_clen");
  const region = uniqueVar("_region");
  const decomp = uniqueVar("_decomp");
  return [
    `${indent}// compressed region: read framing, decompress, decode inner`,
    sizeRead(sizeType, usize, e, indent),
    sizeRead(lengthType, clen, e, indent),
    `${indent}const ${decomp} = try ${RT}.readCompressed(${DEC}, ${ALLOC}, "${codec}", ${usize}, ${clen});`,
    `${indent}var ${region} = ${DEC}.enterRegion(${decomp});`,
    `${indent}${lhs} = try ${innerName}.decodeWith(${ALLOC}, &${region}, ${ROOT});`,
    `${indent}${DEC}.leaveRegion(&${region});`,
  ];
}

// ---------------------------------------------------------------------------
// Back-references (DNS-style label compression pointers)
// ---------------------------------------------------------------------------

/** The method that remembers where a value is written in full. */
function compressionInsert(schema: BinarySchema): string {
  return pointsToLatest(schema) ? "compressionInsertLatest" : "compressionInsert";
}

/**
 * Set `key` to what back references know a value by: its bytes without any back
 * reference in it, written where the value goes and taken back again. That is null
 * while such bytes are being written.
 */
function emitValueKey(key: string, payload: any, value: string, ctx: EmitCtx, indent: string): string[] {
  const block = uniqueVar("_bref_block");
  const start = uniqueVar("_bref_start");
  return [
    `${indent}const ${key}: ?[]const u8 = if (!${CTX}.compressing) null else ${block}: {`,
    `${indent}    const ${start} = ${CTX}.startKey(${ENC});`,
    ...emitUnrecordedValue(payload, value, ctx, indent + "    "),
    `${indent}    break :${block} try ${CTX}.endKey(${ENC}, ${start});`,
    `${indent}};`,
  ];
}

/** Remember where a value is that is written next, for the back references that follow. */
export function emitRecordValue(payload: any, value: string, ctx: EmitCtx, indent: string): string[] {
  const key = uniqueVar("_bref_key");
  return [
    ...emitValueKey(key, payload, value, ctx, indent),
    `${indent}try ${CTX}.${compressionInsert(ctx.schema)}(${key}, ${ENC});`,
  ];
}

/** The layout of a pointer to a named `target_type`, the only kind of target there is here. */
function parseBackRef(def: any): PointerLayout {
  if (typeof def.target_type !== "string") {
    throw new ZigNotImplemented("back_reference inline target_type (named type only)");
  }
  return pointerLayout(def);
}

/**
 * Encode a back_reference value (the target's logical value, e.g. a label's
 * text), given as the field `payload`. If that value was already encoded earlier in this message, at an
 * offset that fits, emit a pointer to it. Otherwise register the current offset
 * under it and encode the target inline as a literal — the standard DNS "first
 * occurrence is literal, later ones compress" rule. Where the decoder expects a
 * pointer, that is an error, except in what is only encoded as the key of a value around it.
 */
export function emitBackReferenceEncode(def: any, payload: any, value: string, ctx: EmitCtx, indent: string): string[] {
  const br = parseBackRef(def);
  const e = zigEndianness(def.endianness, ctx.endianness);
  const off = uniqueVar("_bref_off");
  const key = uniqueVar("_bref_key");
  return [
    ...emitValueKey(key, payload, value, ctx, indent),
    `${indent}if (${CTX}.${br.relative ? `compressionDistance(${key}, ${ENC}, ${br.size}, ${br.mask})` : `compressionOffset(${key}, ${br.mask})`}) |${off}| {`,
    ...emitIntWrite(br.storage, `(${br.marker} | ${off})`, e, indent + "    "),
    ...(isRequiredPointer(def, ctx.schema) ? [
      `${indent}} else if (${key} == null) {`,
      ...emitUnrecordedValue(payload, value, ctx, indent + "    "),
      `${indent}} else {`,
      `${indent}    return error.InvalidValue; // ${nothingToPointTo(def)}`,
    ] : [
      `${indent}} else {`,
      `${indent}    try ${CTX}.${compressionInsert(ctx.schema)}(${key}, ${ENC});`,
      ...emitUnrecordedValue(payload, value, ctx, indent + "    "),
    ]),
    `${indent}}`,
  ];
}

/**
 * Decode a back_reference: read the pointer, mask off the marker bits to get the
 * absolute offset, seek there (saving/restoring the read position), and decode
 * the `target_type` over the pointed-at bytes into `lhs`.
 */
export function emitBackReferenceDecode(
  def: any, payload: any, ctx: EmitCtx, lhs: string, structVar: string, indent: string,
): string[] {
  const br = parseBackRef(def);
  const e = zigEndianness(def.endianness, ctx.endianness);
  const raw = uniqueVar("_bref_raw");
  const off = uniqueVar("_bref_off");
  return [
    sizeRead(br.storage, raw, e, indent),
    `${indent}const ${off}: usize = ${br.relative ? `try ${DEC}.positionBefore(@as(usize, ${raw}) & ${br.mask})` : `@as(usize, ${raw}) & ${br.mask}`};`,
    `${indent}try ${DEC}.pushPosition();`,
    `${indent}${DEC}.viewInput();`,
    `${indent}try ${DEC}.seek(${off});`,
    ...emitDecodeValue(payload, ctx, lhs, structVar, indent),
    `${indent}try ${DEC}.popPosition();`,
  ];
}
