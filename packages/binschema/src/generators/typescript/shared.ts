// ABOUTME: Shared constants and types used across TypeScript generator modules
// ABOUTME: Contains reserved keywords, type names, and common interfaces

import { DocumentedFieldSchema } from "../../schema/binary-schema.js";
import { walkUnion, type ExtractedMetadata } from "../../schema/extract-metadata.js";

/**
 * Generated TypeScript code with metadata
 */
export interface GeneratedCode {
  code: string;
  typeName: string;
}

/**
 * Documentation input - can be string, array of strings, or undefined
 */
export type DocInput = string | string[] | undefined;

/**
 * Structured documentation block
 */
export interface DocBlock {
  summary?: string[];
  remarks?: string[];
}

/**
 * Names that a schema type cannot have in TypeScript as they are: the types of the
 * language, and what generated code uses or imports. `BitStream` and `SeekableBitStream`
 * are among them for the names of their encoder and decoder class.
 */
export const TS_RESERVED_TYPES = new Set([
  "string", "number", "boolean", "object", "symbol", "bigint",
  "undefined", "null", "any", "void", "never", "unknown",
  "Array", "Promise", "Map", "Set", "Date", "RegExp", "Error",
  "Uint8Array", "Record", "AsyncGenerator", "ReadableStreamDefaultReader",
  "BitStream", "BitStreamEncoder", "BitStreamDecoder", "SeekableBitStream", "SeekableBitStreamDecoder",
  "BinSchemaError", "ErrorCode", "Endianness", "EncodingContext",
]);

/**
 * JavaScript/TypeScript reserved keywords that cannot be used as variable names
 */
export const JS_RESERVED_KEYWORDS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally",
  "for", "function", "if", "import", "in", "instanceof", "new", "null",
  "return", "super", "switch", "this", "throw", "true", "try", "typeof",
  "var", "void", "while", "with", "yield", "let", "static", "implements",
  "interface", "package", "private", "protected", "public", "await", "async"
]);

/**
 * Back reference type names in schema
 */
export const BACK_REFERENCE_TYPE_NAMES = new Set(["back_reference"]);

/**
 * Suffix for generated array iterator variables
 * Using double underscore to avoid conflicts with user-defined field names
 */
export const ARRAY_ITER_SUFFIX = "__iter";

/**
 * Field type metadata extracted from DocumentedFieldSchema
 */
export const FIELD_TYPE_METADATA: Map<string, ExtractedMetadata> = (() => {
  try {
    return walkUnion(DocumentedFieldSchema);
  } catch {
    return new Map<string, ExtractedMetadata>();
  }
})();
