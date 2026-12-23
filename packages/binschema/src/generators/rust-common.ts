// ABOUTME: Facts about fields that both the encoder and the decoder of the Rust generator need
// ABOUTME: Conditional fields, length prefix sizes, array items and inline optional values

import type { BinarySchema, Field } from "../schema/binary-schema.js";
import { aliasDepth, arrayAliasDepth } from "../schema/type-alias.js";
import { convertConditionalToRust, isFieldConditional } from "./rust-expression.js";

/**
 * Rust expression for the encoded byte width of length prefix `lenExpr`
 * (a usize). Fixed widths are constants; a varlength prefix depends on the
 * value: DER is one byte below 128, else 0x80|N plus N bytes; LEB128 and VLQ
 * carry 7 bits per byte; EBML has 7·n − 1 usable bits in n bytes.
 */
export function rustLengthPrefixSizeExpr(field: any, lenExpr: string): string {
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
    case "zigzag":
      return `({ let v = (${lenExpr}) as i64; ((64 - ((((v << 1) ^ (v >> 63)) as u64) | 1).leading_zeros() as usize) + 6) / 7 })`;
    case "leb128_signed": // One bit more than the number, for the sign
      return `({ let v = (${lenExpr}) as i64; ((65 - (v ^ (v >> 63)).leading_zeros() as usize) + 6) / 7 })`;
    default:
      throw new Error(`Unknown varlength length_encoding: ${field.length_encoding}`);
  }
}

/**
 * `call` on the value of the field that a computed field measures. For a
 * conditional one that the encoder does not write, the value is `absent`.
 */
export function callOnTarget(target: Field | undefined, path: string, call: string, absent: string, allFields: Field[], schema: BinarySchema): string {
  if (!target || !isFieldConditional(target)) return `${path}.${call}`;
  const condition = convertConditionalToRust((target as any).conditional, path.slice(0, path.lastIndexOf(".") + 1), allFields, schema);
  return `match &${path} { Some(target) if ${condition} => target.${call}, _ => ${absent} }`;
}

/** The number of elements of the array that a `count_of` field counts. An alias is a struct around what it stands for. */
export function countOfTarget(target: Field | undefined, path: string, allFields: Field[], schema: BinarySchema): string {
  return callOnTarget(target, path, `${"value.".repeat(arrayAliasDepth((target as any)?.type, schema))}len()`, "0", allFields, schema);
}

/** What leads from a field of this type to its text: a type that names a string is a tuple struct, an alias of that a struct around it. */
export function textPath(typeName: string, schema: BinarySchema): string {
  const depth = aliasDepth(typeName, "string", schema);
  return depth === 0 ? "" : `${".value".repeat(depth - 1)}.0`;
}

/** The field that the value of an optional is coded as: named after the optional, with its endianness unless it has its own. */
export function optionalValue({ name, value_type: valueType, endianness }: any): any {
  const value = typeof valueType === "string" ? { type: valueType } : valueType;
  return { ...value, name, endianness: value.endianness ?? endianness };
}

/** The field that the items of an array are coded as: named after the array, with its endianness unless they have their own. */
export function itemField({ name, items, endianness }: any): any {
  return { ...items, name, endianness: items.endianness ?? endianness };
}
