/**
 * Back-reference encoding and decoding support.
 * Handles compression pointers and back-reference following.
 */

import { BinarySchema, Endianness } from "../../schema/binary-schema.js";
import { nothingToPointTo, pointerLayout } from "../back-reference.js";
import { isRequiredPointer, pointsToLatest } from "../encode-context.js";
import { backReferenceKey } from "./encode-context.js";

/**
 * Capitalize first letter of a string
 */
export function capitalize(str: string): string {
  return str.charAt(0).toUpperCase() + str.slice(1);
}

/**
 * Resolve back reference type to its target type
 */
export function resolveBackReferenceType(typeName: string, schema: BinarySchema): string {
  const typeDef = schema.types[typeName];
  if (typeDef && (typeDef as any).type === "back_reference") {
    return (typeDef as any).target_type;
  }
  return typeName;
}

/**
 * Generate encoding code for back reference (class-based style).
 * Handles compression dictionary and back-reference encoding. `definition` is the one
 * in the schema, which `field` may be a copy of. `encodeInFull` writes a value of the
 * target type without remembering where.
 */
export function generateEncodeBackReference(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  valuePath: string,
  indent: string,
  encodeInFull: (typeRef: string, schema: BinarySchema, endianness: Endianness, valuePath: string, indent: string, contextVar: string) => string,
  contextVar: string,
  definition: any = field
): string {
  const { storage, size, mask, marker, relative } = pointerLayout(field);
  const targetType = field.target_type;
  const endianness = field.endianness || globalEndianness;

  if (typeof targetType !== "string" || targetType.length === 0) {
    throw new Error(
      [
        "Back-reference field is missing a valid 'target_type'.",
        `field: ${field?.name ?? "<unnamed>"}`,
        `valuePath: ${valuePath}`,
        `storage: ${storage}`,
      ].join(" ")
    );
  }

  // A block of its own, as a struct may hold several back references
  let code = `${indent}{\n`;
  const outerIndent = indent;
  indent += "  ";

  code += `${indent}const written = ${contextVar}.compressionDict;\n`;
  code += `${indent}const valueKey = written ? ${backReferenceKey(targetType, valuePath, contextVar, schema)} : "";\n`;
  code += `${indent}const start = ${contextVar}.byteOffset + this.byteOffset;\n`;
  code += `${indent}const recorded = written?.get(valueKey);\n`;
  if (relative) {
    code += `${indent}// Not negative: a value that is only measured may seem to come before its target\n`;
    code += `${indent}const offset = recorded === undefined ? undefined : Math.max(0, start + ${size} - recorded);\n\n`;
  } else {
    code += `${indent}const offset = recorded;\n\n`;
  }

  code += `${indent}if (offset !== undefined && ((offset & ${mask}) >>> 0) === offset) {\n`;
  const endiannessArg = storage === "uint8" ? "" : `, "${endianness}"`;
  code += `${indent}  this.write${capitalize(storage)}(${marker} + offset${endiannessArg});\n`;
  if (isRequiredPointer(definition, schema)) {
    code += `${indent}} else if (!written) {\n`;
    code += `${indent}  // For the key of a value around this one\n`;
    code += encodeInFull(targetType, schema, globalEndianness, valuePath, indent + "  ", contextVar);
    code += `${indent}} else if (${contextVar}.measuring) {\n`;
    code += `${indent}  // What it points to may come once this is written\n`;
    code += `${indent}  this.write${capitalize(storage)}(${marker}${endiannessArg});\n`;
    code += `${indent}} else {\n`;
    code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(nothingToPointTo(field))});\n`;
  } else {
    code += `${indent}} else {\n`;
    // A later value may be near enough to this one to point to, though this one is too far from its target
    code += `${indent}  // Written in full: later ones can point here, if this is at the start of a byte\n`;
    code += `${indent}  if (written && ${pointsToLatest(schema) ? "" : "recorded === undefined && "}this.bitPosition % 8 === 0) written.set(valueKey, start);\n`;
    code += encodeInFull(targetType, schema, globalEndianness, valuePath, indent + "  ", contextVar);
  }
  code += `${indent}}\n`;
  code += `${outerIndent}}\n`;

  return code;
}

/**
 * Generate decoding code for back reference (class-based style).
 * Handles back-reference following with circular reference detection.
 */
export function generateDecodeBackReference(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  fieldName: string,
  indent: string,
  getTargetPath: (fieldName: string) => string,
  generateDecodeTypeReference: (typeRef: string, schema: BinarySchema, endianness: Endianness, fieldName: string, indent: string) => string
): string {
  const target = getTargetPath(fieldName);
  const { storage, mask, relative } = pointerLayout(field);
  const targetType = field.target_type;
  const endianness = field.endianness || globalEndianness;
  const endiannessArg = storage !== "uint8" ? `'${endianness}'` : "";

  let code = `${indent}{\n`;
  const outerIndent = indent;
  indent += "  ";

  // Initialize visitedOffsets set (shared across all back_reference decoders)
  code += `${indent}if (!this.visitedOffsets) {\n`;
  code += `${indent}  this.visitedOffsets = new Set<number>();\n`;
  code += `${indent}}\n\n`;

  // Read back_reference storage value
  if (storage === "uint8") {
    code += `${indent}const referenceValue = this.read${capitalize(storage)}();\n`;
  } else {
    code += `${indent}const referenceValue = this.read${capitalize(storage)}(${endiannessArg});\n`;
  }

  const stored = `((referenceValue & ${mask}) >>> 0)`;
  code += `${indent}const offset = ${relative ? `this.position - ${stored}` : stored};\n\n`;

  // Check for circular reference
  code += `${indent}if (this.visitedOffsets.has(offset)) {\n`;
  code += `${indent}  throw new Error(\`Circular back_reference detected at offset \${offset}\`);\n`;
  code += `${indent}}\n`;
  code += `${indent}this.visitedOffsets.add(offset);\n\n`;

  code += `${indent}this.pushPosition();\n`;
  code += `${indent}const outerView = this.viewInput();\n`;
  code += `${indent}this.seek(offset);\n`;

  // Decode target type inline (we're already positioned at the target)
  // Pass fieldName (not target path) since generateDecodeTypeReference will add "value." prefix
  code += generateDecodeTypeReference(targetType, schema, globalEndianness, fieldName, indent);

  // Restore position
  code += `${indent}this.restoreView(outerView);\n`;
  code += `${indent}this.popPosition();\n\n`;

  // Remove from visited set (allow same offset from different paths)
  code += `${indent}this.visitedOffsets.delete(offset);\n`;
  code += `${outerIndent}}\n`;

  return code;
}
