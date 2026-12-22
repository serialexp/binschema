// ABOUTME: TypeScript literals and decode checks for fields with a `const`
// ABOUTME: Shared by the encoder, the content-first encoder and the decoder

import { constMismatchMessage } from "../const-message.js";

const BIGINT_TYPES = new Set(["uint64", "int64"]);

/** The constant as the TypeScript value that the field's encoder takes and its decoder returns. */
export function constLiteral(field: any): string {
  if (field.type === "string") return JSON.stringify(field.const);
  if (Array.isArray(field.const)) {
    return `[${field.const.map((item: number) => integerLiteral(item, field.items.type)).join(", ")}]`;
  }
  return integerLiteral(field.const, field.type);
}

function integerLiteral(value: number, type: string): string {
  return BIGINT_TYPES.has(type) ? `${value}n` : String(value);
}

/** Generate a check that the value decoded into `target` is the constant the schema gives. */
export function generateConstCheck(field: any, target: string, indent: string): string {
  if (field.const === undefined) return "";
  // A constant array has a fixed length, so its items can be compared one by one.
  const differs = Array.isArray(field.const)
    ? field.const.map((item: number, i: number) => `${target}[${i}] !== ${integerLiteral(item, field.items.type)}`).join(" || ")
    : `${target} !== ${constLiteral(field)}`;
  return `${indent}if (${differs}) {\n`
    + `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(constMismatchMessage(field))} + ${target});\n`
    + `${indent}}\n`;
}
