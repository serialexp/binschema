// ABOUTME: Utility functions for working with schema types
// ABOUTME: Includes type checking, name sanitization, and field extraction

import { TypeDef, Field, isEnumType } from "../../schema/binary-schema.js";
import { TS_RESERVED_TYPES, JS_RESERVED_KEYWORDS, BACK_REFERENCE_TYPE_NAMES } from "./shared.js";

/**
 * Check if a type definition is a simple alias (not a composite type)
 */
export function isTypeAlias(typeDef: TypeDef): boolean {
  const typeDefAny = typeDef as any;

  // Types with sequence are composite types
  if ('sequence' in typeDef) {
    return false;
  }

  // Enum types are their own category, not aliases
  if (isEnumType(typeDef)) {
    return false;
  }

  // Standalone array, bytes, and string types need encoder/decoder functions
  if (typeDefAny.type === 'array' || typeDefAny.type === 'bytes' || typeDefAny.type === 'string') {
    return false;
  }

  // Everything else is a type alias
  return true;
}

/**
 * Get fields from a type definition
 */
export function getTypeFields(typeDef: TypeDef): Field[] {
  if ('sequence' in typeDef && (typeDef as any).sequence) {
    return (typeDef as any).sequence;
  }
  return [];
}

/** The payload types of a union in order, each once: several conditions may select the same one. */
export function unionPayloadTypes(variants: { type: string }[]): string[] {
  return [...new Set(variants.map((variant) => variant.type))];
}

/**
 * Check if a type definition is a back reference
 */
export function isBackReferenceTypeDef(typeDef: any): boolean {
  return !!typeDef && typeof typeDef === "object" && BACK_REFERENCE_TYPE_NAMES.has(typeDef.type);
}

/**
 * Check if a type name is a back reference type
 */
export function isBackReferenceType(type: string | undefined): boolean {
  return !!type && BACK_REFERENCE_TYPE_NAMES.has(type);
}

/**
 * Sanitize a type name for TypeScript to avoid conflicts with built-in types
 * Appends "_" to conflicting names (e.g., "string" → "string_")
 */
export function sanitizeTypeName(typeName: string): string {
  // Don't sanitize generic template parameters (e.g., "Optional<T>")
  if (typeName.includes("<")) {
    return typeName;
  }

  if (TS_RESERVED_TYPES.has(typeName)) {
    return `${typeName}_`;
  }

  return typeName;
}

/**
 * The name of the generated encoder class for a schema type.
 *
 * Declaration and reference sites MUST both go through this. A type whose name
 * collides with a JS global is renamed by `sanitizeTypeName` ("Error" →
 * "Error_"), so a reference site that concatenates the raw schema name emits
 * `new ErrorEncoder()` for a class declared as `Error_Encoder` — code that
 * looks fine, typechecks under a loose config, and dies at runtime with
 * `ReferenceError`. Idempotent: sanitizing an already-sanitized name is a
 * no-op.
 */
export function encoderClassName(typeName: string): string {
  return `${sanitizeTypeName(typeName)}Encoder`;
}

/** The name of the generated decoder class for a schema type. See
 *  {@link encoderClassName}. */
export function decoderClassName(typeName: string): string {
  return `${sanitizeTypeName(typeName)}Decoder`;
}

/**
 * The name of the generated `…Input`/`…Output` interface for a schema type.
 *
 * Same contract as {@link encoderClassName}: the declaration is sanitized, so
 * a reference site must sanitize too or it names an interface that was never
 * declared. Types are erased at runtime, so this one does not crash -- it just
 * makes the emitted `.ts` fail to compile, which is only invisible because
 * consumers vendor the output behind `@ts-nocheck`.
 */
export function valueTypeName(typeName: string, useInputTypes: boolean): string {
  return `${sanitizeTypeName(typeName)}${useInputTypes ? "Input" : "Output"}`;
}

/**
 * Sanitize a variable/field name for TypeScript to avoid reserved keywords
 * Appends "_" to reserved keywords (e.g., "class" → "class_")
 */
export function sanitizeVarName(varName: string): string {
  if (JS_RESERVED_KEYWORDS.has(varName)) {
    return `${varName}_`;
  }
  return varName;
}

/**
 * Sanitize an enum member name to be a valid TypeScript identifier
 */
export function sanitizeEnumMemberName(name: string): string {
  let sanitized = name.replace(/[^a-zA-Z0-9_]/g, "_");
  if (/^[0-9]/.test(sanitized)) {
    sanitized = `_${sanitized}`;
  }
  if (JS_RESERVED_KEYWORDS.has(sanitized)) {
    return `${sanitized}_`;
  }
  return sanitized;
}

/** The type of an array of `itemType`. A union needs parentheses: `A | B[]` means `A | (B[])`. */
export function arrayTypeOf(itemType: string): string {
  return itemType.includes("|") ? `(${itemType})[]` : `${itemType}[]`;
}

/**
 * TypeScript type of an integer field. Decoders return a bigint for values a
 * number cannot hold exactly: always for types wider than 53 bits, and depending
 * on the value for varlengths (except VLQ, which ends at 28 bits).
 */
export function integerType(field: { type: string; size?: number; encoding?: string }): "number" | "bigint" | "number | bigint" {
  switch (field.type) {
    case "uint64":
    case "int64":
      return "bigint";
    case "bit":
    case "int":
      return (field.size ?? 0) > 53 ? "bigint" : "number";
    case "varlength":
      return field.encoding === "vlq" ? "number" : "number | bigint";
    default:
      return "number";
  }
}
