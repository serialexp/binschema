// ABOUTME: Generates Go encoder/decoder code from BinSchema definitions
// ABOUTME: Produces byte-for-byte compatible code with TypeScript runtime

import { type BinarySchema, type Field, type Endianness, isEnumType, isSignedVarlengthEncoding } from "../schema/binary-schema.js";
import { assertNever, isBuiltinFieldType } from "../schema/field-types.js";
import { fieldIdBits } from "../schema/field-id.js";
import { inlineNumbers } from "../schema/inline-numbers.js";
import { namedChoicesAsUnions } from "../schema/named-choices.js";
import { inlineOptionals } from "../schema/inline-optionals.js";
import { monomorphizeTemplates } from "../schema/monomorphize.js";
import { impliedLengths } from "../schema/implied-lengths.js";
import { aliasDepth, arrayAliasDepth } from "../schema/type-alias.js";
import { type ScalarType, discriminatorType, peekedType } from "../schema/expression.js";
import { missingConditionalMessage, needsConditionalValue } from "./conditional-value.js";
import { requiredItems, wrongLengthMessage } from "./fixed-length.js";
import { nothingToPointTo, pointerLayout } from "./back-reference.js";
import { constMismatchMessage } from "./const-message.js";
import { convertConditionalToGo, convertWhenToGo, goCheckStated, goCount, goCountValue } from "./go-expression.js";
import { minArrayItemBits } from "./min-encoded-bits.js";
import { arrayDefinition, arraysNamed, contextReferencedNames, definitionContextNeeds, encodeContextNeeds, hasBackReferences, isPointedTo, isRequiredPointer, needsEncodeContext, pointsToLatest, positionedArrays, positionedPaths, selectedArrays } from "./encode-context.js";
import { nestingTypes } from "./recursion.js";
import { statedLength } from "./stated-length.js";
import { readsRoot, rootFields, rootPath, rootPathsBelow } from "./root-values.js";
import { type MeasuredParentField, fieldOfType, hasEncodedLength, heldFields, isLeftOutOfTrials, isMeasuredBeforeWritten, isNumberField, isPathIntoSibling, isPlacedItem, itemsMayMeasure, lengthTargetEncoding, mayMeasureItself, measuresItems, measuredParentFields, measuresInContext, optionalValue, parentPath, parentTargetPaths, pathSteps, placedSizeFields, usesEncodeContext, withoutCondition } from "./length-target.js";
import { bitWidthOf, fieldsBeforeValue, fixedWidthOf, joinBitRuns, dependsOnSurroundings, hasPadding, isMeasuredByEncoding, mayStartMidByte, measurableFields, measuredSibling, mustEncodeToMeasure, refusePaddingBehindLength } from "./measurable-size.js";

/**
 * Get all field names for a type (only for struct types with sequence)
 */
function getTypeFieldNames(typeName: string, schema: BinarySchema): Set<string> {
  const fieldNames = new Set<string>();
  const typeDef = schema.types[typeName];
  if (!typeDef) return fieldNames;

  if ("sequence" in typeDef) {
    for (const field of typeDef.sequence) {
      fieldNames.add(field.name);
    }
  }
  return fieldNames;
}

/**
 * Check if a type has field_referenced arrays with length fields not present in the type itself.
 * Such types need context passing to access parent fields. A `_root.` length needs none: the
 * decoder has it.
 */
function typeNeedsContext(typeName: string, schema: BinarySchema): boolean {
  const typeDef = schema.types[typeName];
  if (!typeDef) return false;

  if (!("sequence" in typeDef)) return false;

  const localFields = getTypeFieldNames(typeName, schema);

  for (const field of typeDef.sequence) {
    if (field.type === "array" && (field as any).kind === "field_referenced") {
      const lengthField = (field as any).length_field;
      if (lengthField && rootPath(lengthField) === undefined && !localFields.has(lengthField)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Get all types that need context (have external field references)
 */
function getTypesNeedingContext(schema: BinarySchema): Set<string> {
  const result = new Set<string>();
  for (const typeName of Object.keys(schema.types)) {
    if (typeNeedsContext(typeName, schema)) {
      result.add(typeName);
    }
  }
  return result;
}

/** The type whose struct a field holds by value, if any: slices, optionals and interfaces only point to theirs. */
function goValueTarget(field: any, schema: BinarySchema): string | undefined {
  const target = field.type === "compressed" ? field.value_type
    : field.type === "back_reference" ? field.target_type
    : field.type;
  if (typeof target !== "string" || isBuiltinFieldType(target)) return undefined;
  const typeDef = schema.types[target] as any;
  if (!typeDef || isEnumType(typeDef) || isStringTypeAlias(target, schema)) return undefined;
  return typeDef.type === "discriminated_union" ? undefined : target;
}

/**
 * Whether a field has to be a pointer because its type would otherwise hold
 * itself by value, directly or through other types, which Go rejects. Every such
 * cycle passes through a field of a struct, so the wrappers generated for
 * aliases can go on holding their value.
 */
export function goFieldIsPointer(containingType: string | undefined, field: Field, schema: BinarySchema | undefined): boolean {
  if (!schema || !containingType || !nestingTypes(schema).size) return false;
  if (!(schema.types[containingType] as any)?.sequence) return false;
  const first = goValueTarget(field, schema);
  if (!first) return false;
  const seen = new Set<string>([first]);
  for (const name of seen) {
    if (name === containingType) return true;
    const typeDef = schema.types[name] as any;
    for (const member of typeDef.sequence ?? [typeDef]) {
      const next = goValueTarget(member, schema);
      if (next) seen.add(next);
    }
  }
  return false;
}

/** Standard packages that generated code may call, by import path. */
const GO_STANDARD_PACKAGES = ["fmt", "reflect", "unicode/utf8"];

/**
 * Import paths of the standard packages the generated code calls. Read off the code
 * itself, since Go rejects a missing import and an unused one alike.
 */
function usedStandardPackages(lines: string[]): string[] {
  const code = lines
    .map(line => line.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\/\/.*$/, ""))
    .join("\n");
  return GO_STANDARD_PACKAGES.filter(path => new RegExp(`\\b${path.split("/").pop()}\\.[A-Z]`).test(code));
}

/**
 * Options for Go code generation
 */
export interface GoGeneratorOptions {
  packageName?: string; // default: "main"
  runtimeImport?: string; // default: "github.com/serialexp/binschema/runtime"
}

/**
 * Generated Go code result
 */
export interface GeneratedGoCode {
  code: string;
  typeName: string;
}

/**
 * Parse a parent reference path like "../field" or "../../field"
 * Returns the number of levels up and the field name
 */
function parseParentPath(target: string): { levelsUp: number; fieldName: string } | null {
  if (!target.startsWith("../")) {
    return null;
  }

  let levelsUp = 0;
  let remaining = target;
  while (remaining.startsWith("../")) {
    levelsUp++;
    remaining = remaining.slice(3);
  }

  return { levelsUp, fieldName: remaining };
}

/**
 * Parse a first/last selector pattern like "../sections[first<FileData>]"
 * Returns the array path, filter type, and selector type
 */
function parseFirstLastTarget(target: string): { levelsUp: number; arrayPath: string; filterType: string; selector: "first" | "last"; remainingPath: string } | null {
  // Match patterns like ../sections[first<FileData>], ../../items[last<Header>],
  // or ../items[first<DataChunk>].payload (with a sub-field path after the
  // selector). The `]$` anchor was previously too strict and caused targets
  // with a remaining path to silently fall through to the generic parent-ref
  // branch — same bug e51386d fixed in TS+Rust.
  const match = target.match(/^((?:\.\.\/)+)([^\[]+)\[(first|last)<(\w+)>\](\..*)?$/);
  if (!match) return null;

  const parentPart = match[1];
  let levelsUp = 0;
  for (let i = 0; i < parentPart.length; i += 3) {
    if (parentPart.slice(i, i + 3) === "../") levelsUp++;
  }

  return {
    levelsUp,
    arrayPath: match[2],
    filterType: match[4],
    selector: match[3] as "first" | "last",
    remainingPath: match[5] || "",
  };
}

/**
 * Parse a corresponding selector pattern like "../sections[corresponding<FileData>]"
 * or "../sections[corresponding<FileData>].payload" (with remaining field access)
 * Returns the array path, filter type, and any remaining path after the selector
 */
function parseCorrespondingTarget(target: string): { levelsUp: number; arrayPath: string; filterType: string; remainingPath: string } | null {
  // Match patterns like ../sections[corresponding<FileData>] or ../blocks[corresponding<DataBlock>].payload
  const match = target.match(/^((?:\.\.\/)+)([^\[]+)\[corresponding<(\w+)>\](\..*)?$/);
  if (!match) return null;

  const parentPart = match[1];
  let levelsUp = 0;
  for (let i = 0; i < parentPart.length; i += 3) {
    if (parentPart.slice(i, i + 3) === "../") levelsUp++;
  }

  return {
    levelsUp,
    arrayPath: match[2],
    filterType: match[3],
    remainingPath: match[4] || "" // e.g., ".payload" or ""
  };
}

/**
 * Get the static byte size of a field at code generation time.
 * Returns the size in bytes for fixed-size types, or 0 for variable-length types.
 */
function getStaticFieldSize(field: Field, schema?: BinarySchema): number {
  const fieldAny = field as any;
  const type = field.type;

  // Fixed-size primitive types
  const fixedSizes: Record<string, number> = {
    "uint8": 1, "int8": 1,
    "uint16": 2, "int16": 2,
    "uint32": 4, "int32": 4, "float32": 4,
    "uint64": 8, "int64": 8, "float64": 8,
  };

  if (fixedSizes[type]) {
    return fixedSizes[type];
  }

  // Bit fields - only handle when byte-aligned (8 bits = 1 byte)
  if (type === "bit" && fieldAny.size) {
    // Only count if it's a full byte, otherwise it's complex
    if (fieldAny.size === 8) return 1;
    if (fieldAny.size === 16) return 2;
    if (fieldAny.size === 32) return 4;
    if (fieldAny.size === 64) return 8;
    // Non-byte-aligned bits are complex - return 0
    return 0;
  }

  // Type references - look up in schema
  if (schema && schema.types[type]) {
    const typeDef = schema.types[type];
    if ("sequence" in typeDef) {
      let totalSize = 0;
      for (const f of typeDef.sequence) {
        const fieldSize = getStaticFieldSize(f, schema);
        if (fieldSize === 0) {
          // Variable-length field found - can't compute static size
          return 0;
        }
        totalSize += fieldSize;
      }
      return totalSize;
    }
  }

  // Variable-length types (strings, arrays, varlength, etc.)
  return 0;
}

/** Marks a length that no expression gives, since finding out can fail: see goEncodedSizeLines. */
const GO_ENCODED_LENGTH = "__ENCODED_LENGTH__";

/**
 * Generates a Go expression that computes the value for a computed field.
 * For parent references (../field), generates code that uses ctx.GetParentField().
 * The generated code is a multi-line block that must be inserted as statements,
 * with the result stored in a variable named after the field.
 *
 * @param computed - The computed field definition
 * @param fieldType - The type of the field (uint8, uint16, etc.)
 * @param indent - Current indentation level
 * @param fieldName - Name of the computed field (for variable naming)
 * @param containingFields - Optional array of all fields in the containing type
 * @param schema - Optional schema for looking up type definitions
 * @returns Either a simple expression (no parent ref) or empty string if parent ref handled specially
 */
function generateComputedValue(
  computed: any,
  fieldType: string,
  indent: string,
  fieldName?: string,
  containingFields?: Field[],
  schema?: BinarySchema
): string {
  const computedType = computed.type;
  const target = computed.target;

  // Check for parent references (../)
  const parentRef = target ? parseParentPath(target) : null;

  switch (computedType) {
    case "length_of": {
      if (parentRef) {
        // Parent reference - will be handled by generateComputedFieldEncoding
        // Return a marker that indicates parent reference
        return `__PARENT_REF__`;
      }

      // Compute length of target array or string
      // For arrays: len(m.Target)
      // For strings: the bytes the text takes in its encoding
      // For named types and unions: their encoded size, which can fail
      const goFieldName = toGoFieldName(target);

      const targetField = containingFields?.find(f => f.name === target) as any;
      const targetType = targetField?.type;
      const targetTypeDef = schema?.types[targetType] as any;
      if (computed.encoding) return goStringBytesExpr(computed.encoding, `m.${goFieldName}${goTextPath(targetType, schema!)}`);
      // A string alias is a plain Go string. What else has a size of its own takes statements
      if (targetTypeDef && isStringTypeAlias(targetType, schema!)) return goStringSizeExpr(targetTypeDef, `m.${goFieldName}`);
      if (targetField && schema && hasEncodedLength(targetField, schema)) return GO_ENCODED_LENGTH;
      if (targetType === "string") return goStringBytesExpr(targetField.encoding, `m.${goFieldName}`);

      // For arrays, len() gives element count (which equals byte length for uint8 arrays)
      const baseExpr = `len(m.${goFieldName})`;
      return baseExpr;
    }

    case "count_of": {
      if (parentRef) {
        // Parent reference - will be handled by generateComputedFieldEncoding
        return `__PARENT_REF__`;
      }

      // Compute count of elements in target array
      // Similar to length_of but conceptually for count
      const targetType = (containingFields?.find(f => f.name === target) as any)?.type;
      // An alias is a struct around what it stands for
      const elements = schema ? ".Value".repeat(arrayAliasDepth(targetType, schema)) : "";
      return `len(m.${toGoFieldName(target)}${elements})`;
    }

    case "position_of": {
      if (parentRef) {
        // Parent reference - will be handled by generateComputedFieldEncoding
        return `__PARENT_REF__`;
      }

      // The caller declares it
      return `ctx.ByteOffset + ${goPositionVar(target)}`;
    }

    case "crc32_of": {
      if (parentRef) {
        // Parent reference - will be handled by generateComputedFieldEncoding
        return `__PARENT_REF__`;
      }

      // CRC32 calculation for local byte array field
      return `runtime.CRC32(m.${toGoFieldPath(target)})`;
    }

    case "sum_of_sizes": {
      // sum_of_sizes always uses parent references (targets array with ../ paths)
      // Will be handled by generateComputedFieldEncoding
      return `__PARENT_REF__`;
    }

    case "sum_of_type_sizes": {
      // sum_of_type_sizes always uses parent reference (target with ../ path)
      // Will be handled by generateComputedFieldEncoding
      return `__PARENT_REF__`;
    }

    default:
      throw new Error(`Unsupported computed field type: ${computedType}`);
  }
}

/** The variable with where a field, or one inside it, starts within its struct. */
function goPositionVar(target: string): string {
  return `${target.split(".").map(toGoFieldName).join("_")}_position`;
}

/**
 * Generates code to write a computed value to the encoder.
 * Helper function used by generateComputedFieldEncoding.
 */
function generateComputedFieldWrite(field: Field, valueExpr: string, runtimeEndianness: string, indent: string): string[] {
  const fieldAny = field as any;
  return [goLengthWrite(fieldAny.type, fieldAny.encoding, valueExpr, runtimeEndianness, indent)];
}

/** A selector (`first<T>`, `last<T>`, `corresponding<T>`) at the end of a `../` path, or null if there is none. */
function parseSelector(target: unknown) {
  if (typeof target !== "string") return null;
  const corresponding = parseCorrespondingTarget(target);
  return corresponding ? { ...corresponding, selector: "corresponding" as const } : parseFirstLastTarget(target);
}

/** Declare `<varName>Item`: the item of an array that a selector picks. */
function goSelectedItem(varName: string, { selector, arrayPath, filterType }: NonNullable<ReturnType<typeof parseSelector>>, indent: string): string[] {
  const args = `"${arrayPath}", "${filterType}"`;
  if (selector === "corresponding") {
    return [
      `${indent}${varName}Item, err := ctx.CorrespondingItem(${args})`,
      `${indent}if err != nil {`,
      `${indent}\treturn nil, err`,
      `${indent}}`,
    ];
  }
  return [
    `${indent}${varName}Item, ${varName}Ok := ctx.${selector === "first" ? "First" : "Last"}Item(${args})`,
    `${indent}if !${varName}Ok {`,
    `${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "${selector} ${filterType} not found in '${arrayPath}'")`,
    `${indent}}`,
  ];
}

/** The definition of the field at the end of a path of field names within a type. */
function fieldAtPath(typeName: string, path: string[], schema: BinarySchema | undefined): any {
  let type = typeName;
  let field: any;
  for (const segment of path) {
    field = structFields(type, schema).find((candidate) => candidate.name === segment);
    type = field?.type;
  }
  return field;
}

/** Encoding of a computed field whose target is an item that a selector picks, or a field of it. */
function generateSelectorEncoding(
  field: Field,
  computed: any,
  selected: NonNullable<ReturnType<typeof parseSelector>>,
  runtimeEndianness: string,
  indent: string,
  schema: BinarySchema | undefined,
): string[] {
  const { selector, arrayPath, filterType, remainingPath } = selected;
  const { target } = computed;
  const variable = `${toGoFieldName(field.name)}_computed`;
  const lines = [`${indent}// ${computed.type} ${target}`];
  const write = () => generateComputedFieldWrite(field, variable, runtimeEndianness, indent);

  if (computed.type === "position_of") {
    if (selector === "corresponding") {
      return [
        ...lines,
        ...goSelectedItem(variable, selected, indent),
        `${indent}${variable} := uint64(${variable}Item.Position)`,
        ...write(),
      ];
    }
    return [
      ...lines,
      `${indent}var ${variable} uint64 = ${notFoundPosition(field.type)} // Without such an item`,
      `${indent}if item, ok := ctx.${selector === "first" ? "First" : "Last"}Item("${arrayPath}", "${filterType}"); ok {`,
      `${indent}\t${variable} = uint64(item.Position)`,
      `${indent}}`,
      ...write(),
    ];
  }

  lines.push(...goSelectedItem(variable, selected, indent));
  const path = remainingPath.split(".").filter(Boolean);
  const item = `${variable}Item.Value.(*${toGoTypeName(filterType)})`;
  const value = [item, ...path.map(toGoFieldName)].join(".");
  // Nothing counts of a field that the item does not write
  const written = goPathWritten(path.join("."), structFields(filterType, schema), filterType, schema, item);

  switch (computed.type) {
    case "length_of":
    case "count_of":
      if (computed.type === "length_of" && !computed.encoding && path.length === 0 && isPlacedItem(arrayPath, filterType, schema!)) {
        const whileMeasuring = field.type === "varlength" ? "runtime.NotMeasurable" : String(Math.max(0, -(computed.offset ?? 0)));
        return [
          ...lines,
          `${indent}${variable}, err := ${variable}Item.Size(ctx, ${whileMeasuring})`,
          `${indent}if err != nil {`,
          `${indent}\treturn nil, fmt.Errorf("length_of ${target}: %w", err)`,
          `${indent}}`,
          ...goApplyLengthOffset(variable, computed.offset, indent),
          ...write(),
        ];
      }
      const measured = path.length > 0 ? fieldOfType(filterType, path.join("."), schema!) : { type: filterType };
      if (computed.type === "length_of" && !computed.encoding && measured && hasEncodedLength(measured, schema!)) {
        lines.push(`${indent}var ${variable} uint64`);
        lines.push(...goEncodedSizeLines(measured, value, `${variable} = `, written, "runtime.NewEncodingContext()", indent, schema!));
      } else {
        const length = `runtime.LengthOf(${value}, "${computed.type === "length_of" ? lengthTargetEncoding(field, undefined, schema!) : "utf8"}")`;
        const inner = written ? `${indent}\t` : indent;
        const check = [
          `${inner}if err != nil {`,
          `${inner}\treturn nil, fmt.Errorf("${computed.type} ${target}: %w", err)`,
          `${inner}}`,
        ];
        lines.push(...(written
          ? [`${indent}var ${variable} uint64`, `${indent}if ${written} {`, `${inner}length, err := ${length}`, ...check, `${inner}${variable} = length`, `${indent}}`]
          : [`${indent}${variable}, err := ${length}`, ...check]));
      }
      if (computed.type === "length_of") lines.push(...goApplyLengthOffset(variable, computed.offset, indent));
      return [...lines, ...write()];

    case "crc32_of": {
      const checksum = `uint64(runtime.CRC32(${value}))`;
      lines.push(...(written
        ? [`${indent}var ${variable} uint64`, `${indent}if ${written} {`, `${indent}\t${variable} = ${checksum}`, `${indent}}`]
        : [`${indent}${variable} := ${checksum}`]));
      return [...lines, ...write()];
    }

    default:
      throw new Error(`Go generator does not support ${computed.type} of a selected item: ${target}`);
  }
}

/** The condition under which the encoder writes `field`; undefined when it always does. */
function goWrittenCondition(
  field: Field | undefined,
  containingTypeName: string | undefined,
  schema: BinarySchema | undefined,
  value = "m"
): string | undefined {
  if (!field || !(field as any).conditional) return undefined;
  const condition = convertConditionalToGo((field as any).conditional, value, structFields(containingTypeName, schema), schema!, containingTypeName);
  return goFieldIsPointer(containingTypeName, field, schema)
    ? `(${condition}) && ${value}.${toGoFieldName(field.name)} != nil`
    : condition;
}

/** The condition under which the encoder writes the field that a path leads to from the struct at `value`; undefined when it always does. */
function goPathWritten(
  path: string, fields: readonly Field[] | undefined, containingTypeName: string | undefined, schema: BinarySchema | undefined, value = "m",
): string | undefined {
  if (!schema) return undefined;
  let struct = value;
  const conditions = pathSteps(path, fields ?? [], schema, containingTypeName).flatMap(({ field, typeName }) => {
    const condition = goWrittenCondition(field, typeName, schema, struct);
    struct += `.${toGoFieldName(field.name)}`;
    return condition === undefined ? [] : [condition];
  });
  return conditions.length > 1 ? conditions.map((condition) => `(${condition})`).join(" && ") : conditions[0];
}

/**
 * Lines that put the encoded size of a field with a named type, or a union, behind
 * `assign`: "x = " or "return ". They do that only under the condition `written`. The
 * size may depend on the values around it, which are in the context `measuringCtx`. With
 * `isHeld` the field keeps what it is encoded as for that, if it can.
 */
function goEncodedSizeLines(
  field: any,
  value: string,
  assign: string,
  written: string | undefined,
  measuringCtx: string,
  indent: string,
  schema: BinarySchema,
  isHeld = false
): string[] {
  // An inline union is an empty interface
  const isInterface = field.type === "choice" || field.type === "discriminated_union";
  const isReturn = assign === "return ";
  const withError = isReturn ? ", nil" : "";
  const measure = (call: string, size: string, at: string) => [
    `${at}measured, err := ${call}`,
    `${at}if err != nil {`,
    `${at}\treturn ${isReturn ? "0" : "nil"}, err`,
    `${at}}`,
    `${at}${assign}${size}${withError}`,
  ];
  const held = (at: string) => measure(`${goHeldVar(field)}.Size()`, "measured", at);
  const anew = (at: string) => {
    if (!isInterface && isStringTypeAlias(field.type, schema)) {
      return [`${at}${assign}uint64(${goStringSizeExpr(schema.types[field.type], value)})${withError}`];
    }
    if (measuresWithContext(field, schema)) {
      // CalculateSize knows only the value itself
      const call = `${value}${isInterface ? ".(interface{ EncodeWithContext(*runtime.EncodingContext) ([]byte, error) })" : ""}.EncodeWithContext(${measuringCtx})`;
      return measure(call, "uint64(len(measured))", at);
    }
    return measure(goSizeExpr(field, value, "childCtx.ByteOffset", schema), "uint64(measured)", at);
  };

  const condition = isHeld ? goHoldCondition(field, schema) : undefined;
  const body = (at: string) => {
    if (!isHeld) return anew(at);
    if (!condition) return held(at);
    return [`${at}if ${condition} {`, ...held(`${at}\t`), `${at}} else {`, ...anew(`${at}\t`), `${at}}`];
  };
  if (written) return [`${indent}if ${written} {`, ...body(`${indent}\t`), `${indent}}`];
  const lines = body(indent);
  // A variable of its own for the error
  return isReturn || !lines[0].includes(":=") ? lines : [`${indent}{`, ...body(`${indent}\t`), `${indent}}`];
}

/**
 * Go call that gives the encoded size of a value with a named type, or of a union, and an
 * error. Only a size with padding in it depends on `start`, the expression for where the
 * value starts in the message.
 */
function goSizeExpr(definition: any, value: string, start: string, schema: BinarySchema): string {
  const padded = hasPadding(definition, schema);
  const typeDef = isBuiltinFieldType(definition.type) ? definition : schema.types[definition.type] as any;
  // A union may hold nothing, and not every type that it can hold needs to have padding
  if (typeDef.type === "choice" || typeDef.type === "discriminated_union" || (typeDef.variants && !isEnumType(typeDef))) {
    return `runtime.SizeAt(${value}, ${padded ? start : 0})`;
  }
  return padded ? `${value}.CalculateSizeAt(${start})` : `${value}.CalculateSize()`;
}

/** Lines that add the size that `call` gives to `total`, or return its error with `fail`: "return nil, err" or "return 0, err". */
function goAddSize(call: string, total: string, fail: string, indent: string, comment?: string): string[] {
  return [
    `${indent}if n, err := ${call}; err != nil {`,
    `${indent}\t${fail}`,
    `${indent}} else {`,
    `${indent}\t${total} += n${comment ? ` // ${comment}` : ""}`,
    `${indent}}`,
  ];
}

/** Where code that adds up sizes is. */
interface GoSizePlace {
  /** The expression for the place in the message where the total is 0, on which the size of padding depends */
  start: string;
  /** The statement that returns `err` there */
  fail: string;
}

/**
 * Lines that make `childCtx` the context for encoding or measuring a field from an encoder that
 * has nothing in front of it: with padding in the field it matters where that starts.
 */
function goStartContext(field: Field, fields: readonly Field[], typeName: string, schema: BinarySchema, indent: string, fail = "return nil, err"): string[] {
  const index = fields.findIndex(({ name }) => name === field.name);
  if (index < 0 || !hasPadding(field, schema)) return [];
  if ("unmeasurable" in measurableFields([...fields], 0, index, schema) && !isMeasuredBeforeWritten(fields[index], fields, schema)) {
    return []; // nothing asks for its size until that is known
  }
  return [
    ...goFieldsSize("start", [...fields], 0, index, typeName, schema, indent, { start: "childCtx.ByteOffset", fail }),
    `${indent}childCtx := childCtx.WithByteOffset(childCtx.ByteOffset + start)`,
  ];
}

/** Whether only encoding a value of this definition with what is around it tells its size. */
function measuresWithContext(definition: any, schema: BinarySchema): boolean {
  return dependsOnSurroundings(definition, schema)
    || (usesEncodeContext(definition, schema) && isMeasuredByEncoding(withoutCondition(definition), schema));
}

/**
 * When a held field goes in the message as it was measured, or undefined if it always does.
 * The positions in it are only right once the length in front of it is written, and so are
 * the back references, so with those that is only while measuring.
 */
function goHoldCondition(field: Field, schema: BinarySchema): string | undefined {
  if (!usesEncodeContext(field, schema)) return undefined;
  return hasBackReferences(schema) ? "childCtx.IsInFull()" : "childCtx.IsMeasuring()";
}

/** The local with the HeldContent of a field, see heldFields(). */
function goHeldVar(field: Field): string {
  return `held_${toGoFieldName(field.name)}`;
}

/** Lines that declare the HeldContent of each field that has one. */
function goHeldContents(fields: Field[], defaultEndianness: string, schema: BinarySchema, typeName: string): string[] {
  return heldFields(fields, schema).flatMap((field) => [
    `\t${goHeldVar(field)} := runtime.NewHeldContent(func() (*runtime.BitStreamEncoder, error) {`,
    ...goStartContext(field, fields, typeName, schema, "\t\t"),
    `\t\tencoder := encoder.NewContent()`,
    ...generateEncodeField(field, defaultEndianness, "\t\t", fields, schema, typeName),
    `\t\treturn encoder, nil`,
    `\t})`,
  ]);
}

/**
 * The fields inside a field of a struct that types in it refer to, like `head.name`, with
 * the condition under which there is one. None in a type that may contain the struct.
 */
function goNestedPath(path: string, fields: readonly Field[], typeName: string, schema: BinarySchema): { value: string; field: Field; written?: string } | undefined {
  let value = "m";
  let containing = typeName;
  let candidates = fields;
  let field: Field | undefined;
  const conditions: string[] = [];
  for (const segment of path.split(".")) {
    field = candidates.find((candidate) => candidate.name === segment);
    if (!field || field.type === "padding" || (field as any).computed || goFieldIsPointer(containing, field, schema)) return undefined;
    const condition = goWrittenCondition(field, containing, schema, value);
    if (condition) conditions.push(`(${condition})`);
    value += `.${toGoFieldName(segment)}`;
    containing = field.type;
    candidates = structFields(containing, schema);
  }
  return { value, field: field!, written: conditions.join(" && ") || undefined };
}

/** The local with the FieldSize of a field whose size depends on where it is. */
function goSizeVar(field: Field): string {
  return `size_${toGoFieldName(field.name)}`;
}

/**
 * Lines that prepare the encoded sizes that `length_of` fields ask for: a local for each field
 * whose size depends on where it is, and in `childCtx` what types inside this struct may
 * refer to, if that is a context for this struct.
 */
function goFieldSizes(fields: readonly Field[], typeName: string, schema: BinarySchema, extended: boolean): string[] {
  const held = heldFields(fields, schema);
  const measure = (field: Field, value: string, written: string | undefined) => [
    `func() (uint64, error) {`,
    ...(fields.includes(field) ? goStartContext(field, fields, typeName, schema, "\t\t", "return 0, err") : []),
    ...goEncodedSizeLines(field, value, "return ", written, "childCtx.Measuring()", "\t\t", schema, held.includes(field)),
    ...(written ? [`\t\treturn 0, nil`] : []),
    `\t})`,
  ];
  const placed = placedSizeFields(fields, schema);
  const lines = placed.flatMap((field) => {
    const [first, ...rest] = measure(field, `m.${toGoFieldName(field.name)}`, goWrittenCondition(field, typeName, schema));
    return [`\t${goSizeVar(field)} := runtime.NewPlacedFieldSize(${first}`, ...rest];
  });
  if (!extended) return lines;
  return [...lines, ...measuredParentFields(fields, schema).flatMap((measured) => {
    const { key, path, field } = measured;
    if (placed.includes(field)) return [`\tchildCtx.SetFieldSize("${path}", ${goSizeVar(field)})`];
    if (key !== path) return goSummedSize(measured, fields, typeName, schema);
    const nested = path.includes(".") ? goNestedPath(path, fields, typeName, schema) : undefined;
    if (path.includes(".") && !nested) return [];
    const [first, ...rest] = measure(
      field, nested?.value ?? `m.${toGoFieldName(field.name)}`, nested ? nested.written : goWrittenCondition(field, typeName, schema));
    return [`\tchildCtx.SetFieldSize("${path}", runtime.NewFieldSize(${first}`, ...rest.slice(0, -1), `\t}))`];
  })];
}

/** Lines that tell `childCtx` what a `sum_of_sizes` counts of an inline field. */
function goSummedSize({ key, path, field, width, isOptional }: MeasuredParentField, fields: readonly Field[], typeName: string, schema: BinarySchema): string[] {
  const outer = path.split(".").slice(0, -1).join(".");
  const holder = outer ? goNestedPath(outer, fields, typeName, schema) : { value: "m", field: { type: typeName }, written: undefined };
  if (!holder) return [];
  const value = `${holder.value}.${toGoFieldName(field.name)}`;
  const conditions = [holder.written, goWrittenCondition(field, holder.field.type, schema, holder.value), isOptional ? `${value} != nil` : undefined]
    .filter((condition) => condition !== undefined);
  const open = `\tchildCtx.SetFieldSize("${key}", runtime.NewFieldSize(func() (uint64, error) {`;
  const absent = conditions.length > 0 ? [`\t\tif !(${conditions.map((condition) => `(${condition})`).join(" && ")}) {`, `\t\t\treturn 0, nil`, `\t\t}`] : [];
  if (width !== undefined) return [open, ...absent, `\t\treturn ${width}, nil`, `\t}))`];

  const isPointer = isOptional || goFieldIsPointer(holder.field.type, field, schema);
  const content = { ...field, conditional: undefined } as Field;
  const contentValue = isPointer ? `(*${value})` : value;
  if (!mustEncodeToMeasure([content], schema)) {
    return [
      open, ...absent,
      `\t\tsize := 0`,
      ...generateValueSize(content, contentValue, toGoFieldName(field.name), schema, "\t\t", "size", { start: "childCtx.ByteOffset", fail: "return 0, err" }),
      `\t\treturn uint64(size), nil`,
      `\t}))`,
    ];
  }
  // The bits of the items add up, whichever bytes they are in
  const endianness = (field as any).endianness ?? schema.config?.endianness ?? "big_endian";
  return [
    open, ...absent,
    `\t\tcontent, err := func() (*runtime.BitStreamEncoder, error) {`,
    `\t\t\tencoder := encoder.NewContent()`,
    ...generateEncodeFieldImpl(content, contentValue, endianness, mapEndianness(endianness), "\t\t\t", schema),
    `\t\t\treturn encoder, nil`,
    `\t\t}()`,
    `\t\tif err != nil {`,
    `\t\t\treturn 0, err`,
    `\t\t}`,
    `\t\treturn uint64(content.BitPosition()-encoder.BitPosition()%8+7) / 8, nil`,
    `\t}))`,
  ];
}

/** Lines that encode a field of a struct, and that keep its size if a length needs that. */
function generateEncodeStructField(field: Field, defaultEndianness: string, indent: string, fields: Field[], schema: BinarySchema | undefined, typeName: string): string[] {
  if (!schema) return generateEncodeField(field, defaultEndianness, indent, fields, schema, typeName);
  const lines = generateHeldWrite(field, defaultEndianness, indent, fields, schema, typeName);
  if (!placedSizeFields(fields, schema).includes(field)) return lines;
  const start = `start_${toGoFieldName(field.name)}`;
  return [
    // The lengths in it need its size, except where only sizes matter
    ...(mayMeasureItself(field, schema) ? [
      `${indent}if !childCtx.OnlySizes() {`,
      `${indent}\tif err := ${goSizeVar(field)}.Starts(childCtx); err != nil {`,
      `${indent}\t\treturn nil, err`,
      `${indent}\t}`,
      `${indent}}`,
    ] : []),
    `${indent}${start} := encoder.BitPosition()`,
    ...lines,
    `${indent}if err := ${goSizeVar(field)}.Written(encoder.BitPosition() - ${start}); err != nil {`,
    `${indent}\treturn nil, err`,
    `${indent}}`,
  ];
}

/** Lines that encode a field of a struct, or that add what it was measured as if that is held. */
function generateHeldWrite(field: Field, defaultEndianness: string, indent: string, fields: Field[], schema: BinarySchema, typeName: string): string[] {
  const encode = (at: string) => generateEncodeField(field, defaultEndianness, at, fields, schema, typeName);
  if (!heldFields(fields, schema).includes(field)) return encode(indent);
  // Something in it may ask for its size, so if that is held it comes first
  const condition = goHoldCondition(field, schema);
  const measureFirst = condition && hasBackReferences(schema) && mayMeasureItself(field, schema);
  return [
    ...(measureFirst ? [
      `${indent}if ${condition} {`,
      `${indent}\tif _, err := childCtx.ParentLength(1, "${field.name}", "", 0); err != nil {`,
      `${indent}\t\treturn nil, err`,
      `${indent}\t}`,
      `${indent}}`,
    ] : []),
    `${indent}if content := ${goHeldVar(field)}.Content(); content != nil {`,
    `${indent}\tencoder.AppendContent(content)`,
    `${indent}} else {`,
    ...encode(`${indent}\t`),
    `${indent}}`,
  ];
}

/**
 * Lines that add a computed length's `offset` to `varName`, a uint64. Fails when
 * a negative offset would take the length below zero.
 */
function goApplyLengthOffset(varName: string, offset: number | undefined, indent: string): string[] {
  if (!offset) return [];
  if (offset > 0) return [`${indent}${varName} += ${offset}`];
  return [
    `${indent}if ${varName} < ${-offset} {`,
    `${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "length %d with offset ${offset} is negative", ${varName})`,
    `${indent}}`,
    `${indent}${varName} -= ${-offset}`,
  ];
}

/**
 * Generates encoding code for a computed field with parent reference.
 * This generates multiple lines of code that compute the value from parent context
 * and write it to the encoder.
 */
function generateComputedFieldEncoding(
  field: Field,
  computed: any,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  schema?: BinarySchema,
  containingFields?: Field[]
): string[] {
  const lines: string[] = [];
  const target = computed.target;
  const computedType = computed.type;
  // Computed wide, narrowed to the field's type by the checked write at the end.
  const goType = "uint64";
  const computedVarName = `${toGoFieldName(field.name)}_computed`;

  const selected = parseSelector(target);
  if (selected) return generateSelectorEncoding(field, computed, selected, runtimeEndianness, indent, schema);

  if (computedType === "position_of" || computedType === "length_of") {
    // The struct with this field tells itself what a path like `head.body` leads to
    const [context, { levelsUp, path }] = isPathIntoSibling(computed) ? ["childCtx", { levelsUp: 1, path: target }] : ["ctx", parentPath(target)];
    if (computedType === "length_of") {
      const offset = computed.offset ?? 0;
      // Asking for the size of something that this field is in comes back here. What it then
      // writes does not matter, unless the width depends on it.
      const whileMeasuring = field.type === "varlength" ? "runtime.NotMeasurable" : String(Math.max(0, -offset));
      const lookup = computed.encoding
        ? `ParentText(${levelsUp}, "${path}", "${computed.encoding}")`
        : `ParentLength(${levelsUp}, "${path}", "${lengthTargetEncoding(field, containingFields, schema!)}", ${whileMeasuring})`;
      return [
        `${indent}${computedVarName}, err := ${context}.${lookup}`,
        `${indent}if err != nil {`,
        `${indent}\treturn nil, fmt.Errorf("length_of ${target}: %w", err)`,
        `${indent}}`,
        ...goApplyLengthOffset(computedVarName, offset, indent),
        ...generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent),
      ];
    }
    return [
      `${indent}${computedVarName}, err := ${context}.GetParentFieldPosition(${levelsUp}, "${path}")`,
      `${indent}if err != nil {`,
      `${indent}\treturn nil, fmt.Errorf("position_of ${target}: %w", err)`,
      `${indent}}`,
      ...generateComputedFieldWrite(field, `uint64(${computedVarName})`, runtimeEndianness, indent),
    ];
  }

  // Handle sum_of_sizes early - it has its own parent field lookups
  if (computedType === "sum_of_sizes") {
    const targets: string[] = computed.targets || [];
    lines.push(`${indent}// sum_of_sizes: Sum encoded sizes of ${targets.length} target field(s)`);
    lines.push(`${indent}var ${computedVarName} ${goType}`);

    for (const summed of targets) {
      const { levelsUp, path } = parentPath(summed);
      lines.push(
        `${indent}if size, err := ctx.SummedSize(${levelsUp}, "${path}"); err != nil {`,
        `${indent}\treturn nil, fmt.Errorf("sum_of_sizes ${summed}: %w", err)`,
        `${indent}} else {`,
        `${indent}\t${computedVarName} += size`,
        `${indent}}`,
      );
    }

    // Generate the write code and return early
    return [...lines, ...generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent)];
  }

  // Handle sum_of_type_sizes early - it has its own parent field lookups
  if (computedType === "sum_of_type_sizes") {
    const elementType = computed.element_type || "";
    const goElementType = toGoTypeName(elementType);
    lines.push(`${indent}// sum_of_type_sizes: Sum encoded sizes of ${elementType} elements in ${target}`);
    lines.push(`${indent}var ${computedVarName} ${goType}`);

    const arrayParentRef = parseParentPath(target);
    if (!arrayParentRef) {
      throw new Error(`sum_of_type_sizes target '${target}' is not a parent reference`);
    }
    const items = `${toGoFieldName(field.name)}_items`;
    lines.push(
      `${indent}${items}, err := ctx.ItemsOf("${arrayParentRef.fieldName}", "${elementType}")`,
      `${indent}if err != nil {`,
      `${indent}\treturn nil, err`,
      `${indent}}`,
      `${indent}for _, item := range ${items} {`,
      ...(isPlacedItem(arrayParentRef.fieldName, elementType, schema!) ? [
        `${indent}\tsize, err := item.Size(ctx, ${field.type === "varlength" ? "runtime.NotMeasurable" : "0"})`,
        `${indent}\tif err != nil {`,
        `${indent}\t\treturn nil, fmt.Errorf("sum_of_type_sizes ${target}: %w", err)`,
        `${indent}\t}`,
        `${indent}\t${computedVarName} += size`,
      ] : [
        `${indent}\tsize, err := item.Value.(*${goElementType}).CalculateSize()`,
        `${indent}\tif err != nil {`,
        `${indent}\t\treturn nil, fmt.Errorf("sum_of_type_sizes ${target}: %w", err)`,
        `${indent}\t}`,
        `${indent}\t${computedVarName} += ${goType}(size)`,
      ]),
      `${indent}}`,
    );

    // Generate the write code and return early
    return [...lines, ...generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent)];
  }

  // For other cases, use parent field lookup
  const parentRef = parseParentPath(target);

  if (!parentRef) {
    throw new Error(`generateComputedFieldEncoding called without parent reference: ${target}`);
  }

  const { levelsUp, fieldName: targetFieldName } = parentRef;
  const goTargetFieldName = toGoFieldName(targetFieldName);

  // Generate code to get the parent field value
  lines.push(`${indent}// Computed field with parent reference: ${target}`);
  lines.push(`${indent}${computedVarName}Raw, ${computedVarName}Ok := ctx.GetParentField(${levelsUp}, "${targetFieldName}")`);
  lines.push(`${indent}if !${computedVarName}Ok {`);
  lines.push(`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorSchemaMismatch, "parent field '${targetFieldName}' not found in context (${levelsUp} level(s) up)")`);
  lines.push(`${indent}}`);

  // Generate code based on computed type
  switch (computedType) {
    case "count_of": {
      // For count_of, get the count of elements (or copy scalar value)
      lines.push(`${indent}var ${computedVarName} ${goType}`);
      lines.push(`${indent}switch v := ${computedVarName}Raw.(type) {`);
      lines.push(`${indent}case nil: // not written`);
      // Handle scalar values (copy the value)
      lines.push(`${indent}case uint8:`);
      lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
      lines.push(`${indent}case uint16:`);
      lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
      lines.push(`${indent}case uint32:`);
      lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
      lines.push(`${indent}case uint64:`);
      lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
      lines.push(`${indent}default:`);
      lines.push(`${indent}\t// For slice types, use reflection to get length`);
      lines.push(`${indent}\trv := reflect.ValueOf(v)`);
      lines.push(`${indent}\tfor rv.Kind() == reflect.Struct && rv.FieldByName("Value").IsValid() {`);
      lines.push(`${indent}\t\trv = rv.FieldByName("Value") // an alias is a struct around what it stands for`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\tif rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array {`);
      lines.push(`${indent}\t\t${computedVarName} = ${goType}(rv.Len())`);
      lines.push(`${indent}\t} else {`);
      lines.push(`${indent}\t\treturn nil, runtime.NewErrorf(runtime.ErrorSchemaMismatch, "parent field '${targetFieldName}' has unexpected type %T for count_of", v)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}}`);
      break;
    }

    case "crc32_of": {
      // For crc32_of with parent reference, compute CRC32 of parent field
      lines.push(`${indent}var ${computedVarName} uint32`);
      lines.push(`${indent}switch v := ${computedVarName}Raw.(type) {`);
      lines.push(`${indent}case []byte:  // []byte and []uint8 are the same type in Go`);
      lines.push(`${indent}\t${computedVarName} = runtime.CRC32(v)`);
      lines.push(`${indent}default:`);
      lines.push(`${indent}\t// For other types, encode to bytes first`);
      lines.push(`${indent}\tif encoder, ok := v.(interface{ Encode() ([]byte, error) }); ok {`);
      lines.push(`${indent}\t\tif bytes, err := encoder.Encode(); err == nil {`);
      lines.push(`${indent}\t\t\t${computedVarName} = runtime.CRC32(bytes)`);
      lines.push(`${indent}\t\t}`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}}`);
      break;
    }

    default:
      throw new Error(`Unsupported computed field type for parent reference: ${computedType}`);
  }

  return [...lines, ...generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent)];
}

/**
 * Maps a primitive schema type to its Go type
 */
function mapPrimitiveToGoType(typeName: string): string {
  switch (typeName) {
    case "uint8": return "uint8";
    case "bool": return "bool";
    case "uint16": return "uint16";
    case "uint32": return "uint32";
    case "uint64": return "uint64";
    case "int8": return "int8";
    case "int16": return "int16";
    case "int32": return "int32";
    case "int64": return "int64";
    case "float32": return "float32";
    case "float64": return "float64";
    case "varlength": return "uint64"; // Variable-length integers use uint64
    default: throw new Error(`Go generator: '${typeName}' is not a primitive type`);
  }
}

/** The fields of a struct type, none for any other. */
function structFields(typeName: string | undefined, schema: BinarySchema | undefined): Field[] {
  return (typeName && (schema?.types[typeName] as any)?.sequence) || [];
}

/**
 * Collects all choice definitions from array fields in the schema.
 * Returns a map of choice interface name -> choice definition
 * Each choice array gets a unique interface name based on containing type and field name.
 */
function collectChoiceTypes(schema: BinarySchema): Map<string, { choices: Array<{ type: string }>, discriminatorType: string, discriminatorEndianness: string }> {
  const choiceTypes = new Map<string, { choices: Array<{ type: string }>, discriminatorType: string, discriminatorEndianness: string }>();
  const globalEndianness = schema.config?.endianness || "big_endian";

  for (const [typeName, typeDef] of Object.entries(schema.types) as [string, any][]) {
    // A named array is a struct with the array in its field "value".
    const fields: any[] = typeDef.sequence ?? (typeDef.type === "array" ? [{ ...typeDef, name: "value" }] : []);
    for (const field of fields) {
      const value = field.type === "optional" ? optionalValue(field) : field;
      const union = value.type === "array" ? value.items : field;
      if (union?.type !== "choice") continue;
      const choices = union.choices || [];

      // The discriminator is the first field of the first choice.
      const firstField = structFields(choices[0]?.type, schema)[0] as any;
      choiceTypes.set(`${typeName}_${toGoFieldName(field.name)}_Choice`, {
        choices,
        discriminatorType: firstField?.type ?? "uint8",
        discriminatorEndianness: firstField?.endianness || globalEndianness,
      });
    }
  }

  return choiceTypes;
}

/**
 * Generates a Go interface for choice types
 */
function generateChoiceInterface(name: string): string[] {
  const lines: string[] = [];
  lines.push(`type ${name} interface {`);
  lines.push(`\tEncode() ([]byte, error)`);
  lines.push(`\tEncodeWithContext(ctx *runtime.EncodingContext) ([]byte, error)`);
  lines.push(`\t${GO_ENCODE_CONTENT}`);
  lines.push(`\tCalculateSize() (int, error)`);
  lines.push(`}`);
  lines.push(``);
  return lines;
}

/**
 * Generates decoding function for choice type
 */
function generateChoiceDecodeFunction(
  name: string,
  choiceDef: { choices: Array<{ type: string }>, discriminatorType: string, discriminatorEndianness: string },
  schema: BinarySchema
): string[] {
  const lines: string[] = [];
  const { choices, discriminatorType, discriminatorEndianness } = choiceDef;
  const runtimeEndianness = mapEndianness(discriminatorEndianness);

  // Return interface value directly, not pointer (Go interfaces are already reference types)
  lines.push(`func decode${name}WithDecoder(decoder *runtime.BitStreamDecoder) (${name}, error) {`);

  // Peek at discriminator to determine type
  switch (discriminatorType) {
    case "uint8":
      lines.push(`\tdiscriminator, err := decoder.PeekUint8()`);
      break;
    case "uint16":
      lines.push(`\tdiscriminator, err := decoder.PeekUint16(runtime.${runtimeEndianness})`);
      break;
    case "uint32":
      lines.push(`\tdiscriminator, err := decoder.PeekUint32(runtime.${runtimeEndianness})`);
      break;
    default:
      lines.push(`\tdiscriminator, err := decoder.PeekUint8()`);
  }

  lines.push(`\tif err != nil {`);
  lines.push(`\t\treturn nil, fmt.Errorf("failed to peek discriminator: %w", err)`);
  lines.push(`\t}`);
  lines.push(``);

  // Generate switch for each choice
  lines.push(`\tswitch discriminator {`);
  for (const choice of choices) {
    const choiceTypeDef = schema.types[choice.type];
    let discriminatorValue: number | bigint = 0;

    // Get const value from first field
    if (choiceTypeDef && 'sequence' in choiceTypeDef && choiceTypeDef.sequence.length > 0) {
      const firstField = choiceTypeDef.sequence[0];
      if ('const' in firstField && (firstField as any).const !== undefined) {
        discriminatorValue = (firstField as any).const;
      }
    }

    const goTypeName = toGoTypeName(choice.type);
    lines.push(`\tcase ${discriminatorValue}:`);
    lines.push(`\t\tresult, err := decode${goTypeName}WithDecoder(decoder)`);
    lines.push(`\t\tif err != nil {`);
    lines.push(`\t\t\treturn nil, err`);
    lines.push(`\t\t}`);
    lines.push(`\t\treturn result, nil`);
  }
  lines.push(`\tdefault:`);
  lines.push(`\t\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown discriminator value: %d", discriminator)`);
  lines.push(`\t}`);
  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Generates Go encoder/decoder code from a binary schema.
 *
 * Produces:
 * - Struct type definition with exported fields
 * - Encode() ([]byte, error) method for serialization
 * - DecodeTypeName([]byte) (*TypeName, error) function for deserialization
 *
 * @param schema - The binary schema definition
 * @param typeName - The type to generate code for
 * @param options - Optional generation options
 * @returns Generated Go code
 */
export function generateGo(
  schemaInput: BinarySchema,
  typeName: string,
  options?: GoGeneratorOptions
): GeneratedGoCode {
  const schema = namedChoicesAsUnions(inlineNumbers(inlineOptionals(impliedLengths(monomorphizeTemplates(schemaInput)))));
  const pkg = options?.packageName || "main";
  const runtimePkg = options?.runtimeImport || "github.com/serialexp/binschema/runtime";

  // Verify the requested type exists
  if (!schema.types[typeName]) {
    throw new Error(`Type ${typeName} not found in schema`);
  }

  const lines: string[] = [];

  // Determine default endianness and bit order
  const defaultEndianness = schema.config?.endianness || "big_endian";
  const defaultBitOrder = schema.config?.bit_order || "msb_first";

  // Collect choice types from the schema
  const choiceTypes = collectChoiceTypes(schema);

  // Generate choice interfaces first
  for (const [choiceName, choiceDef] of choiceTypes) {
    lines.push(...generateChoiceInterface(choiceName));
  }

  // Generate all types in the schema (Go doesn't require forward declarations)
  for (const [name, typeDef] of Object.entries(schema.types)) {
    // Check if this is a composite type (has sequence) or type alias
    if ("sequence" in typeDef) {
      // Composite type with fields
      const typeDefAny = typeDef as any;
      const instances = typeDefAny.instances || [];
      lines.push(...generateStruct(name, typeDef.sequence, instances, schema));
      lines.push(...generateEncodeMethod(name, typeDef.sequence, defaultEndianness, defaultBitOrder, schema));
      lines.push(...generateCalculateSizeMethod(name, typeDef.sequence, schema));
      lines.push(...generateDecodeFunction(name, typeDef.sequence, defaultEndianness, schema, defaultBitOrder, instances));
    } else if (isEnumType(typeDef)) {
      // Enum type - generate Go typed constants
      lines.push(...generateGoEnumType(name, typeDef as any, defaultEndianness, defaultBitOrder));
    } else if ("type" in typeDef) {
      // Type alias or discriminated union
      if ((typeDef as any).type === "discriminated_union") {
        // Discriminated union type
        lines.push(...generateDiscriminatedUnion(name, typeDef as any, defaultEndianness, schema, defaultBitOrder));
      } else {
        // Regular type alias - generate Go type alias
        lines.push(...generateTypeAlias(name, typeDef as any, defaultEndianness, schema, defaultBitOrder));
      }
    } else if ("variants" in typeDef) {
      // Discriminated union (old format without "type" field)
      lines.push(...generateDiscriminatedUnion(name, typeDef as any, defaultEndianness, schema, defaultBitOrder));
    } else {
      // Unknown type definition
      throw new Error(`Unknown type definition for ${name}: ${JSON.stringify(typeDef)}`);
    }
  }

  // Choice decode logic is now inlined at each call site - no shared function needed

  const header = [
    `package ${pkg}`,
    ``,
    `import (`,
    ...usedStandardPackages(lines).map(path => `\t"${path}"`),
    `\t"${runtimePkg}"`,
    `)`,
    ``,
  ];

  return {
    code: [...header, ...lines].join("\n"),
    typeName,
  };
}

/**
 * Generates a Go enum type (typed constants with encode/decode)
 */
function generateGoEnumType(name: string, typeDef: any, defaultEndianness: string, defaultBitOrder: string): string[] {
  const lines: string[] = [];
  const goName = toGoTypeName(name);
  const variants = typeDef.variants as Record<string, number>;
  const repr = typeDef.repr as string;
  const runtimeEndianness = mapEndianness(defaultEndianness);
  const runtimeBitOrder = mapBitOrder(defaultBitOrder);

  // Size in bytes for CalculateSize
  const sizeBytes = repr === "uint8" ? 1 : repr === "uint16" ? 2 : 4;

  // Type definition
  lines.push(`// ${goName} is an enum type`);
  lines.push(`type ${goName} ${repr}`);
  lines.push(``);

  // Constants
  lines.push(`const (`);
  for (const [variantName, value] of Object.entries(variants)) {
    lines.push(`\t${goName}${toGoFieldName(variantName)} ${goName} = ${value}`);
  }
  lines.push(`)`);
  lines.push(``);

  // String method for debugging
  lines.push(`func (e ${goName}) String() string {`);
  lines.push(`\tswitch e {`);
  for (const [variantName, value] of Object.entries(variants)) {
    lines.push(`\tcase ${value}:`);
    lines.push(`\t\treturn "${variantName}"`);
  }
  lines.push(`\tdefault:`);
  lines.push(`\t\treturn fmt.Sprintf("${goName}(%d)", e)`);
  lines.push(`\t}`);
  lines.push(`}`);
  lines.push(``);

  // Encode method (standalone)
  lines.push(`func (m ${goName}) Encode() ([]byte, error) {`);
  lines.push(`\treturn m.EncodeWithContext(runtime.NewEncodingContext())`);
  lines.push(`}`);
  lines.push(``);

  // EncodeWithContext method (for struct field encoding)
  lines.push(...generateGoEncodeWithContext(goName, runtimeBitOrder));
  const allValues = Object.values(variants).join(", ");
  lines.push(`\tswitch m {`);
  lines.push(`\tcase ${allValues}:`);
  lines.push(`\tdefault:`);
  lines.push(`\t\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "invalid ${goName} value: %d", ${repr}(m))`);
  lines.push(`\t}`);
  if (repr === "uint8") {
    lines.push(`\tencoder.WriteUint8(uint8(m))`);
  } else if (repr === "uint16") {
    lines.push(`\tencoder.WriteUint16(uint16(m), runtime.${runtimeEndianness})`);
  } else {
    lines.push(`\tencoder.WriteUint32(uint32(m), runtime.${runtimeEndianness})`);
  }
  lines.push(`\treturn encoder, nil`);
  lines.push(`}`);
  lines.push(``);

  // CalculateSize method
  lines.push(`func (m ${goName}) CalculateSize() (int, error) {`);
  lines.push(`\treturn ${sizeBytes}, nil`);
  lines.push(`}`);
  lines.push(``);

  // Decode function (standalone, from bytes)
  lines.push(`func Decode${goName}(data []byte) (*${goName}, error) {`);
  lines.push(`\tdecoder := runtime.NewBitStreamDecoder(data, runtime.${runtimeBitOrder})`);
  lines.push(`\treturn decode${goName}WithDecoder(decoder)`);
  lines.push(`}`);
  lines.push(``);

  // Decode function (from decoder, used by struct decode)
  lines.push(`func decode${goName}WithDecoder(decoder *runtime.BitStreamDecoder) (*${goName}, error) {`);
  if (repr === "uint8") {
    lines.push(`\tval, err := decoder.ReadUint8()`);
  } else if (repr === "uint16") {
    lines.push(`\tval, err := decoder.ReadUint16(runtime.${runtimeEndianness})`);
  } else {
    lines.push(`\tval, err := decoder.ReadUint32(runtime.${runtimeEndianness})`);
  }
  lines.push(`\tif err != nil {`);
  lines.push(`\t\treturn nil, fmt.Errorf("failed to decode ${goName}: %w", err)`);
  lines.push(`\t}`);
  // Validate and convert: use combined case clause with type conversion
  // The batch prefixer's typeConvRegex handles Direction(val) -> prefix_Direction(val)
  lines.push(`\tswitch val {`);
  lines.push(`\tcase ${allValues}:`);
  lines.push(`\t\tresult := ${goName}(val)`);
  lines.push(`\t\treturn &result, nil`);
  lines.push(`\tdefault:`);
  lines.push(`\t\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "invalid ${goName} value: %d", val)`);
  lines.push(`\t}`);
  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Generates a type alias
 */
function generateTypeAlias(name: string, typeDef: any, defaultEndianness: string, schema: BinarySchema, defaultBitOrder: string = "msb_first"): string[] {
  const lines: string[] = [];

  // String types become transparent type aliases — encoding/decoding is inlined at call sites
  // (unless they're used as discriminated union variants, which need struct with methods)
  if (typeDef.type === "string" && isStringTypeAlias(name, schema)) {
    const goName = toGoTypeName(name);
    lines.push(`// ${goName} is a type alias for string (encoding config used inline at call sites)`);
    lines.push(`type ${goName} = string`);
    lines.push(``);
    lines.push(...generateStringAliasFunctions(goName, typeDef, defaultEndianness, defaultBitOrder));
    return lines;
  }

  // Non-string type aliases: wrap in struct with a single field "Value"
  const field: Field = {
    name: "value",
    type: typeDef.type,
    ...typeDef,
    aliasOf: typeDef,
  };

  lines.push(...generateStruct(name, [field], undefined, schema));
  lines.push(...generateEncodeMethod(name, [field], defaultEndianness, defaultBitOrder, schema, true));
  lines.push(...generateCalculateSizeMethod(name, [field], schema));
  lines.push(...generateDecodeFunction(name, [field], defaultEndianness, schema, defaultBitOrder));

  return lines;
}

/**
 * Functions for a string type as a message of its own: an alias of string cannot have the
 * methods that structs have. A string whose length is in another field is no message.
 */
function generateStringAliasFunctions(goName: string, typeDef: any, defaultEndianness: string, defaultBitOrder: string): string[] {
  if (typeDef.kind === "field_referenced") return [];
  const bitOrder = mapBitOrder(defaultBitOrder);
  const field = { ...typeDef, name: "value" };
  return [
    `// Encode${goName} encodes a ${goName} that is a message of its own.`,
    `func Encode${goName}(value ${goName}) ([]byte, error) {`,
    `\tencoder := runtime.NewBitStreamEncoder(runtime.${bitOrder})`,
    ...generateEncodeString(field, "value", defaultEndianness, "\t"),
    `\treturn encoder.Finish(), nil`,
    `}`,
    ``,
    `// Calculate${goName}Size is the number of bytes that Encode${goName} gives.`,
    `func Calculate${goName}Size(value ${goName}) (int, error) {`,
    `\treturn ${goStringSizeExpr(typeDef, "value")}, nil`,
    `}`,
    ``,
    `// Decode${goName} decodes a ${goName} that is a message of its own.`,
    `func Decode${goName}(bytes []byte) (*${goName}, error) {`,
    `\treturn decode${goName}WithDecoder(runtime.NewBitStreamDecoder(bytes, runtime.${bitOrder}))`,
    `}`,
    ``,
    `func decode${goName}WithDecoder(decoder *runtime.BitStreamDecoder) (*${goName}, error) {`,
    `\tvar result struct{ Value string }`,
    ...generateDecodeString(field, "Value", "value", defaultEndianness, "\t"),
    `\treturn &result.Value, nil`,
    `}`,
    ``,
  ];
}

/** Declares `discriminator`: the value that a union peeks at to tell its variants apart. */
function goPeekDiscriminator(
  discriminator: { peek: "uint8" | "uint16" | "uint32"; endianness?: string },
  decoderVar: string,
  defaultEndianness: string,
  indent: string
): string[] {
  const byteOrder = discriminator.peek === "uint8" ? "" : `runtime.${mapEndianness(discriminator.endianness || defaultEndianness)}`;
  return [
    `${indent}discriminator, err := ${decoderVar}.Peek${toGoTypeName(discriminator.peek)}(${byteOrder})`,
    `${indent}if err != nil {`,
    `${indent}\treturn nil, fmt.Errorf("failed to peek discriminator: %w", err)`,
    `${indent}}`,
  ];
}

/**
 * An if/else chain over the variants of a union: `emit` gives the code for the first
 * one whose `when` holds for `value`, a Go expression of this type. The fallback, a
 * variant without a `when`, takes what is left; without one that is an error about `unionName`.
 */
function goVariantChain(
  variants: any[],
  value: string,
  type: ScalarType,
  indent: string,
  unionName: string,
  emit: (variant: any, indent: string) => string[]
): string[] {
  const lines: string[] = [];
  for (const variant of variants.filter((v) => v.when)) {
    const condition = convertWhenToGo(variant.when, value, type);
    lines.push(`${indent}${lines.length === 0 ? "" : "} else "}if ${condition} {`, ...emit(variant, indent + "\t"));
  }
  const fallback = variants.find((v) => !v.when);
  return [
    ...lines,
    `${indent}} else {`,
    ...(fallback
      ? emit(fallback, indent + "\t")
      : [`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown discriminator value for ${unionName}: %v", ${value})`]),
    `${indent}}`,
  ];
}

/**
 * Generates a discriminated union type as a Go interface
 */
function generateDiscriminatedUnion(name: string, typeDef: any, defaultEndianness: string, schema: BinarySchema, defaultBitOrder: string = "msb_first"): string[] {
  const lines: string[] = [];
  const variants = typeDef.variants || [];
  const discriminator = typeDef.discriminator || {};
  const runtimeBitOrder = mapBitOrder(defaultBitOrder);

  // Generate interface type
  lines.push(`// ${name} is a discriminated union type`);
  lines.push(`type ${name} interface {`);
  lines.push(`\tEncode() ([]byte, error)`);
  lines.push(`\tEncodeWithContext(ctx *runtime.EncodingContext) ([]byte, error)`);
  lines.push(`\t${GO_ENCODE_CONTENT}`);
  lines.push(`\tCalculateSize() (int, error)`);
  lines.push(`\tIs${name}()`);
  lines.push(`}`);
  lines.push(``);

  // Generate marker method implementations for each unique variant type
  const seenMarkerVariants = new Set<string>();
  for (const variant of variants) {
    const variantTypeName = toGoTypeName(variant.type);
    if (seenMarkerVariants.has(variantTypeName)) continue;
    seenMarkerVariants.add(variantTypeName);
    lines.push(`func (*${variantTypeName}) Is${name}() {}`);
  }
  lines.push(``);

  // Generate public decode function
  lines.push(`func Decode${name}(bytes []byte) (${name}, error) {`);
  lines.push(`\tdecoder := runtime.NewBitStreamDecoder(bytes, runtime.${runtimeBitOrder})`);
  lines.push(`\treturn decode${name}WithDecoder(decoder)`);
  lines.push(`}`);
  lines.push(``);

  // Generate decode helper with discriminator dispatch
  lines.push(`func decode${name}WithDecoder(decoder *runtime.BitStreamDecoder) (${name}, error) {`);
  if (nestingTypes(schema).has(name)) lines.push(...goNestingGuard());

  if (discriminator.peek) {
    lines.push(...goPeekDiscriminator(discriminator, "decoder", defaultEndianness, "\t"));
    lines.push(...goVariantChain(variants, "discriminator", peekedType(discriminator.peek), "\t", `discriminated union ${name}`, (variant, indent) => [
      `${indent}return decode${toGoTypeName(variant.type)}WithDecoder(decoder)`,
    ]));
  } else if (discriminator.field) {
    // Standalone decode cannot access the parent's discriminator field; callers dispatch inline via generateDecodeStandaloneDUFieldDiscriminator.
    lines.push(`\treturn nil, runtime.NewErrorf(runtime.ErrorSchemaMismatch, "field-based discriminator requires parent struct context")`);
  } else {
    lines.push(`\treturn nil, runtime.NewErrorf(runtime.ErrorSchemaMismatch, "no discriminator specified for union")`);
  }

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Checks if a field in a type is a byte array ([]uint8 / []byte).
 * Used to generate simpler code without type assertions for known byte array fields.
 */
function isFieldByteArray(typeName: string, fieldName: string, schema?: BinarySchema): boolean {
  if (!schema) return false;

  const typeDef = schema.types[typeName];
  if (!typeDef || !("sequence" in typeDef)) return false;

  for (const field of typeDef.sequence) {
    if (field.name === fieldName) {
      const fieldAny = field as any;
      // Check if it's an array of uint8
      if (fieldAny.type === "array" && fieldAny.items?.type === "uint8") {
        return true;
      }
      return false;
    }
  }

  return false;
}

/**
 * Gets the Go type for an instance field
 */
function getInstanceFieldGoType(instance: any, schema: BinarySchema): string {
  const instanceType = instance.type;

  // Handle inline discriminated union
  if (typeof instanceType === "object" && instanceType.discriminator && instanceType.variants) {
    // For inline discriminated unions, we need an interface type or a wrapper struct
    // For now, use interface{} and let the decoder handle variant resolution
    return "interface{}";
  }

  // Simple type reference - look it up in the schema
  const typeDef = schema.types[instanceType];
  if (!typeDef) {
    // Assume it's a valid type reference
    return `*${instanceType}`;
  }

  // Check if it's a discriminated union type
  if ("type" in typeDef && (typeDef as any).type === "discriminated_union") {
    return instanceType; // Interface type
  }

  // Regular struct type
  return `*${instanceType}`;
}

/**
 * Generates a Go struct definition
 */
function generateStruct(name: string, fields: Field[], instances?: any[], schema?: BinarySchema): string[] {
  const lines: string[] = [];

  // First, generate any inline bitfield struct types
  for (const field of fields) {
    if (field.type === "bitfield" && (field as any).fields) {
      lines.push(...generateBitfieldStruct(name, field));
    }
  }

  lines.push(`type ${name} struct {`);

  for (const field of fields) {
    // Skip padding fields - they have no struct representation
    if (field.type === "padding") {
      continue;
    }
    const goType = mapFieldToGoType(field, name, schema);
    const pointer = goFieldIsPointer(name, field, schema) ? "*" : "";
    const fieldName = toGoFieldName(field.name);
    lines.push(`\t${fieldName} ${pointer}${goType}`);
  }

  // Add instance fields (position-based lazy fields)
  if (instances && instances.length > 0) {
    for (const instance of instances) {
      const fieldName = toGoFieldName(instance.name);
      // Instance fields are eagerly loaded in Go (no lazy getters)
      // The type depends on whether it's a simple type ref or inline union
      const instanceType = instance.type;
      let goType: string;

      if (typeof instanceType === "object" && instanceType.discriminator && instanceType.variants) {
        // Inline discriminated union - use interface{} for now
        goType = "interface{}";
      } else {
        // Check if the type is a discriminated union (interface) in the schema
        const typeDef = schema?.types[instanceType];
        const isDiscriminatedUnion =
          typeDef && ("type" in typeDef && (typeDef as any).type === "discriminated_union") ||
          (typeDef && "variants" in typeDef && "discriminator" in typeDef);

        if (isDiscriminatedUnion) {
          // Discriminated unions are Go interfaces, don't use pointer
          goType = instanceType;
        } else {
          // Regular struct type - use pointer
          goType = `*${instanceType}`;
        }
      }

      lines.push(`\t${fieldName} ${goType}`);
    }
  }

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Generates a struct type for an inline bitfield
 */
function generateBitfieldStruct(parentTypeName: string, field: Field): string[] {
  const lines: string[] = [];
  const bitfieldFields = (field as any).fields || [];
  const fieldName = toGoFieldName(field.name);
  const structName = `${parentTypeName}_${fieldName}`;

  lines.push(`type ${structName} struct {`);
  for (const subField of bitfieldFields) {
    const subFieldName = toGoFieldName(subField.name);
    // All bitfield sub-fields are unsigned integers
    const goType = subField.size <= 8 ? "uint8" :
                   subField.size <= 16 ? "uint16" :
                   subField.size <= 32 ? "uint32" : "uint64";
    lines.push(`\t${subFieldName} ${goType}`);
  }
  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Check if a struct has any nested struct fields that might need parent context
 */
function hasNestedStructFields(fields: Field[]): boolean {
  for (const field of fields) {
    // Skip primitive types and special types that don't need context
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
      case "bit":
      case "int":
      case "bitfield":
      case "varlength":
      case "string":
      case "bool":
      case "bytes":
      case "padding":
        continue;
      case "array": {
        // Check if array items are composite types
        const items = (field as any).items;
        if (items && items.type && !isPrimitiveType(items.type)) {
          return true;
        }
        continue;
      }
      default:
        // Type reference (nested struct), choice, discriminated_union, etc.
        return true;
    }
  }
  return false;
}

/**
 * Check if a field has from_after_field computed length
 */
function hasFromAfterField(field: Field): boolean {
  const fieldAny = field as any;
  return fieldAny.computed?.type === "length_of" && fieldAny.computed?.from_after_field;
}

/**
 * Generate content-first encoding for from_after_field computed fields: all fields
 * after the specified one are encoded by themselves first, then comes the length
 * prefix, then that content. The content has an `encoder` of its own, in a scope of
 * its own, so the code for its fields is the same as anywhere else.
 */
function generateFromAfterFieldEncoding(
  fields: Field[],
  fromAfterFieldIndex: number,
  computedFieldIndex: number,
  computedField: Field,
  defaultEndianness: string,
  indent: string,
  schema: BinarySchema | undefined,
  containingTypeName: string
): string[] {
  const { type, name, encoding, endianness, computed } = computedField as any;
  const inner = indent + "\t";
  const content: string[] = [];
  for (let i = fromAfterFieldIndex + 1; i < fields.length; i++) {
    if (i === computedFieldIndex) continue;
    if (hasFromAfterField(fields[i])) {
      // This one takes care of the fields that are left
      const nestedFromAfterIndex = fields.findIndex((f) => f.name === (fields[i] as any).computed.from_after_field);
      content.push(...generateFromAfterFieldEncoding(
        fields, nestedFromAfterIndex, i, fields[i], defaultEndianness, inner, schema, containingTypeName,
      ));
      break;
    }
    content.push(...generateEncodeStructField(fields[i], defaultEndianness, inner, fields, schema, containingTypeName));
  }

  // The length may be conditional, what it covers is there anyway
  const written = schema && goWrittenCondition(computedField, containingTypeName, schema);
  const onlyIfWritten = (body: (indent: string) => string[], at: string) =>
    written ? [`${at}if ${written} {`, ...body(at + "\t"), `${at}}`] : body(at);

  const lines = [
    `${indent}// The fields after '${computed.from_after_field}', whose size goes first`,
    `${indent}content, err := func() (*runtime.BitStreamEncoder, error) {`,
  ];
  const covered = fields.slice(fromAfterFieldIndex + 1).filter((field) => field !== computedField);
  if (schema && definitionContextNeeds(covered, schema).offsets && content.some((line) => /\bchildCtx\b/.test(line))) {
    const width = fixedWidthOf(type);
    if (width === undefined) {
      throw new Error(`Go generator: cannot tell the positions of what '${name}' covers: the width of that length depends on them`);
    }
    lines.push(
      `${inner}contentStart := childCtx.ByteOffset + encoder.CompletedBytes()`,
      ...onlyIfWritten((at) => [`${at}contentStart += ${width}`], inner),
      `${inner}childCtx := childCtx.WithByteOffset(contentStart)`,
    );
  }
  return [
    ...lines,
    `${inner}encoder := encoder.NewContent()`,
    ...content,
    `${inner}if _, err := encoder.WholeByteLength(); err != nil {`,
    `${inner}\treturn nil, err`,
    `${inner}}`,
    `${inner}return encoder, nil`,
    `${indent}}()`,
    `${indent}if err != nil {`,
    `${indent}\treturn nil, err`,
    `${indent}}`,
    ...onlyIfWritten((at) => [
      ...(computed.offset ? [`${at}contentLength := content.CompletedBytes()`, ...goApplyLengthOffset("contentLength", computed.offset, at)] : []),
      goLengthWrite(type, encoding, computed.offset ? "contentLength" : "content.CompletedBytes()", mapEndianness(endianness || defaultEndianness), at),
    ], indent),
    `${indent}encoder.AppendContent(content)`,
    ``,
  ];
}

/** The types an array of a union can hold, or undefined if its items are all of one type. */
function goUnionTypes(items: any, schema: BinarySchema): string[] | undefined {
  const union = isBuiltinFieldType(items.type) ? items : schema.types[items.type];
  const members = union?.type === "choice" ? union.choices : union?.type === "discriminated_union" ? union.variants : undefined;
  return members && [...new Set<string>(members.map((member: any) => member.type))];
}

/**
 * Code that lists the items of the array field at `index` in `childCtx`, by type and
 * with where they start if anything asks for that, for the selectors that pick one.
 */
function goTrackItems(fields: Field[], index: number, containingTypeName: string, defaultEndianness: string, schema: BinarySchema, indent: string): string[] {
  if (arraysNamed(selectedArrays(schema), [fields[index]], schema).length === 0) return [];
  const field = fields[index] as any;
  const isOptional = field.type === "optional";
  const array = { ...arrayDefinition(field, schema.types), name: field.name, conditional: field.conditional };
  const { items } = array;
  const unionTypes = goUnionTypes(items, schema);
  if (!unionTypes && isBuiltinFieldType(items.type)) return []; // a selector names a type of the schema

  const access = `m.${toGoFieldName(array.name)}`;
  const conditions = [goWrittenCondition(field, containingTypeName, schema), isOptional ? `${access} != nil` : undefined];
  const written = conditions.filter((condition) => condition !== undefined).join(" && ");
  const { type } = isOptional ? optionalValue(field) : field;
  const valueExpr = `${isOptional ? `(*${access})` : access}${".Value".repeat(arrayAliasDepth(type, schema))}`;
  const body = indent + "\t";
  const hasPositions = positionedArrays(schema).has(array.name);
  const position = hasPositions ? "childCtx.ByteOffset + offset" : "0";
  if (hasPositions) refusePaddingBehindLength(array, items, array.name, schema);
  const itemPrefix = array.kind === "length_prefixed_items" ? fixedWidthOf(array.item_length_type || "uint32")! : 0;

  const before: string[] = [];
  const header: string[] = [];
  if (hasPositions) {
    if (mustEncodeToMeasure([{ name: array.name, ...items }], schema)) {
      throw new Error(
        `Go generator: cannot tell the positions of the items of '${array.name}' in '${containingTypeName}', `
        + `because the size of an item is only known once it is encoded`,
      );
    }
    const preceding = fieldsBeforeValue(fields, index);
    before.push(...goFieldsSize("offset", preceding.fields, 0, preceding.index, containingTypeName, schema, body));
    if (array.kind === "byte_length_prefixed" && fixedWidthOf(array.length_type || "uint8") === undefined) {
      header.push(
        `${body}itemsSize := 0`,
        ...generateItemsSize(array, items, valueExpr, array.name, schema, body, "itemsSize", { start: position, fail: "return nil, err" }),
        `${body}offset += ${goLengthPrefixSizeExpr(array, "itemsSize")} // Size prefix`,
      );
    } else {
      header.push(...generateArrayHeaderSize(array, `len(${valueExpr})`, array.name, body, "offset"));
    }
  }

  const loop = body + "\t";
  return [
    `${indent}{ // The items of ${array.name}, for the fields that refer to one`,
    `${body}tracked := childCtx.TrackArray("${array.name}")`,
    ...before,
    ...(written ? [`${body}if ${written} {`] : []),
    ...header,
    `${body}for i := range ${valueExpr} {`,
    `${loop}item := ${unionTypes ? "" : "&"}${valueExpr}[i]`,
    ...(hasPositions && itemPrefix ? [`${loop}offset += ${itemPrefix} // Item size prefix`] : []),
    ...(unionTypes
      ? [
          `${loop}switch item.(type) {`,
          ...unionTypes.flatMap((type) => [`${loop}case *${toGoTypeName(type)}:`, `${loop}\ttracked.Add("${type}", ${position}, item)`]),
          `${loop}}`,
        ]
      : [`${loop}tracked.Add("${items.type}", ${position}, item)`]),
    ...(hasPositions ? goAddSize(goSizeExpr(items, "item", position, schema), "offset", "return nil, err", loop) : []),
    `${body}}`,
    ...(written ? [`${body}}`] : []),
    ...(measuresItems(array.name, items, schema) ? [
      `${body}tracked.MeasureItems(func() (*runtime.BitStreamEncoder, error) {`,
      ...goStartContext(field, fields, containingTypeName, schema, loop),
      `${loop}childCtx, encoder := childCtx.Measuring(), encoder.NewContent()`,
      ...generateEncodeField(fields[index], defaultEndianness, loop, fields, schema, containingTypeName),
      `${loop}return encoder, nil`,
      `${body}})`,
    ] : []),
    `${indent}}`,
    ``,
  ];
}

/**
 * Generates an Encode method for a struct
 */
function generateEncodeMethod(
  name: string,
  fields: Field[],
  defaultEndianness: string,
  defaultBitOrder: string = "msb_first",
  schema?: BinarySchema,
  isAlias = false,
): string[] {
  const runtimeBitOrder = mapBitOrder(defaultBitOrder);
  const bodyLines: string[] = [];
  const lines = bodyLines;

  if (schema) {
    for (let i = 0; i < fields.length; i++) {
      if (!isAlias) lines.push(...goTrackItems(fields, i, name, defaultEndianness, schema, "\t"));
    }
    for (const path of isAlias ? [] : positionedPaths(fields, schema)) {
      const variable = goPositionVar(path);
      lines.push(
        `\t{ // Where ${path} starts, for the fields that refer to that`,
        ...goPathOffset(variable, path, fields, name, schema, "\t\t"),
        `\t\tchildCtx.SetFieldPosition("${path}", childCtx.ByteOffset+${variable})`,
        `\t}`,
      );
    }
  }

  // Generate encoding logic for each field
  // Track which fields have been encoded (for from_after_field handling)
  const encodedFields = new Set<number>();

  // Stateful accumulator for field_id_delta computed fields (Thrift-style field-id
  // deltas). One per struct, advances only for fields actually emitted.
  if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
    lines.push(`\t__fieldIdAcc := uint64(0)`);
    lines.push(`\t_ = __fieldIdAcc`);
  }

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const fieldAny = field as any;

    // Skip if already encoded by a from_after_field
    if (encodedFields.has(i)) {
      continue;
    }

    // Check for from_after_field computed fields
    if (hasFromAfterField(field)) {
      const fromAfterFieldName = fieldAny.computed.from_after_field;
      const fromAfterIndex = fields.findIndex(f => f.name === fromAfterFieldName);

      if (fromAfterIndex === -1) {
        throw new Error(`Computed field '${field.name}' references from_after_field '${fromAfterFieldName}' which doesn't exist`);
      }

      // Generate content-first encoding
      lines.push(...generateFromAfterFieldEncoding(
        fields,
        fromAfterIndex,
        i,
        field,
        defaultEndianness,
        "\t",
        schema,
        name
      ));

      // Mark all fields after from_after_field as encoded
      for (let j = fromAfterIndex + 1; j < fields.length; j++) {
        encodedFields.add(j);
      }

      continue;
    }

    lines.push(...generateEncodeStructField(field, defaultEndianness, "\t", fields, schema, name));
  }

  bodyLines.push(``);
  bodyLines.push(`\treturn encoder, nil`);
  bodyLines.push(`}`);
  bodyLines.push(``);

  const held = schema ? goHeldContents(fields, defaultEndianness, schema, name) : [];
  const usesChildCtx = [...held, ...bodyLines].some(l => /\bchildCtx\b/.test(l));
  const usesCtx = usesChildCtx || bodyLines.some(l => /\bctx\b/.test(l));

  const out: string[] = [];
  // Public Encode method - delegates to EncodeWithContext
  out.push(`func (m *${name}) Encode() ([]byte, error) {`);
  if (usesCtx) {
    out.push(`\treturn m.EncodeWithContext(runtime.NewEncodingContext())`);
  } else {
    out.push(`\treturn m.EncodeWithContext(nil)`);
  }
  out.push(`}`);
  out.push(``);

  // Context-aware encoding method
  out.push(...generateGoEncodeWithContext(`*${name}`, runtimeBitOrder));

  if (usesCtx && schema && !needsEncodeContext(name, schema)) {
    throw new Error(`Go generator: '${name}' reads the encoding context, which encodeContextNeeds() does not tell`);
  }
  if (usesChildCtx) {
    // Computed and padding fields don't exist in the struct
    const offered = fields.filter((field) => schema && contextReferencedNames(schema).has(field.name)
      && field.type !== "padding" && !(field as any).computed);
    const nested = [...(schema ? parentTargetPaths(schema) : [])]
      .filter((path) => path.includes("."))
      .flatMap((path) => {
        const found = goNestedPath(path, fields, name, schema!);
        return found ? [{ path, value: found.value, written: found.written }] : [];
      });
    const told = [
      ...offered.map((field) => ({ path: field.name, value: `m.${toGoFieldName(field.name)}`, written: goWrittenCondition(field, name, schema) })),
      ...nested,
    ];
    const extended = !isAlias && (!schema || encodeContextNeeds(name, schema).references);
    if (!extended) {
      out.push(`\tchildCtx := ctx`);
    } else {
      if (told.length === 0) {
        out.push(`\tchildCtx := ctx.ExtendWithParent(nil)`);
      } else {
        out.push(`\t// What nested types can refer to`);
        out.push(`\tchildCtx := ctx.ExtendWithParent(map[string]interface{}{`);
        // A field that is not written is there, without a value
        for (const { path, value, written } of told) out.push(`\t\t"${path}": ${written ? "nil" : value},`);
        out.push(`\t})`);
        for (const { path, value, written } of told) {
          if (written) out.push(`\tif ${written} {`, `\t\tchildCtx.SetField("${path}", ${value})`, `\t}`);
        }
      }
    }
    if (schema) out.push(...held, ...goFieldSizes(fields, name, schema, extended));
    out.push(``);
  } else {
    out.push(...held);
  }

  out.push(...bodyLines);
  return out;
}

/**
 * Fold consecutive constant `size += N` lines (Go syntax: no semicolon, tab
 * indent) into a single addend, mirroring the TypeScript generator's pass.
 * A fully-fixed struct collapses to one `size += <sum>`; the caller turns a
 * sole addend into a bare `return <sum>`. Any non-constant line (a runtime
 * `len(...)`/`.CalculateSize()` expression, a wrapper block, a blank line, or a
 * constant at a different indent) breaks the run.
 */
function foldConstantSizeLinesGo(
  inputLines: string[]
): { lines: string[]; sole: { value: number; comment: string } | null } {
  const CONST_RE = /^(\t*)size \+= (\d+)(?:\s*\/\/\s*(.*))?$/;
  const out: string[] = [];
  let runSum = 0;
  let runComments: string[] = [];
  let runIndent = "";
  let runActive = false;

  const flush = () => {
    if (!runActive) return;
    const comment = runComments.length > 0 ? ` // ${runComments.join(" + ")}` : "";
    out.push(`${runIndent}size += ${runSum}${comment}`);
    runActive = false;
    runSum = 0;
    runComments = [];
    runIndent = "";
  };

  for (const line of inputLines) {
    const m = line.match(CONST_RE);
    if (m && (!runActive || m[1] === runIndent)) {
      if (!runActive) {
        runActive = true;
        runIndent = m[1];
      }
      runSum += parseInt(m[2], 10);
      if (m[3]) runComments.push(m[3]);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();

  const nonBlank = out.filter((l) => l.trim() !== "");
  let sole: { value: number; comment: string } | null = null;
  if (nonBlank.length === 1) {
    const m = nonBlank[0].match(CONST_RE);
    if (m) sole = { value: parseInt(m[2], 10), comment: m[3] ?? "" };
  }

  return { lines: out, sole };
}

/**
 * The CalculateSize() method of a struct, or of the struct that wraps an alias. With padding
 * in it that is of a value at the start of a message, and CalculateSizeAt() of any other.
 */
function generateCalculateSizeMethod(name: string, fields: Field[], schema: BinarySchema): string[] {
  const joined = joinBitRuns(fields, schema);
  const isPadded = hasPadding(fields, schema);
  const method = `${isPadded ? "CalculateSizeAt(start int)" : "CalculateSize()"} (int, error)`;
  const atStart = isPadded ? [
    `func (m *${name}) CalculateSize() (int, error) {`,
    `\treturn m.CalculateSizeAt(0)`,
    `}`,
    ``,
    `// CalculateSizeAt gives the encoded size of a value that starts at this byte of a message, on which its padding depends.`,
  ] : [];
  if (mustEncodeToMeasure(joined, schema, fields)) {
    return [
      ...(isPadded ? atStart : [`// CalculateSize encodes the value, since its size does not follow from the fields alone.`]),
      `func (m *${name}) ${method} {`,
      isPadded ? `\tbytes, err := m.EncodeWithContext(runtime.NewEncodingContext().WithByteOffset(start))` : `\tbytes, err := m.Encode()`,
      `\treturn len(bytes), err`,
      `}`,
      ``,
    ];
  }

  // Fold constant runs so an all-fixed struct collapses to a bare `return N`.
  const { lines: folded, sole } = foldConstantSizeLinesGo(
    generateFieldSizeCalculations(joined, fields, name, schema, "\t", { start: "start", fail: "return 0, err" }),
  );
  const body = sole !== null
    ? [`\treturn ${sole.value}, nil${sole.comment ? ` // ${sole.comment}` : ""}`]
    : [`\tsize := 0`, ``, ...folded, ``, `\treturn size, nil`];
  return [...atStart, `func (m *${name}) ${method} {`, ...body, `}`, ``];
}

/**
 * Code that declares `variable` as the bytes that the fields from `from` up to,
 * not including, `to` take, counted from the start of the byte that the first one starts in.
 * That is at `place.start` in the message.
 */
function goFieldsSize(
  variable: string,
  fields: Field[],
  from: number,
  to: number,
  containingTypeName: string,
  schema: BinarySchema,
  indent: string,
  place: GoSizePlace = { start: "childCtx.ByteOffset", fail: "return nil, err" },
): string[] {
  const measured = measurableFields(fields, from, to, schema);
  if ("unmeasurable" in measured) {
    throw new Error(
      `Go generator: cannot tell the position of '${fields[to].name}' in '${containingTypeName}', `
      + `because the size of '${measured.unmeasurable}' before it is only known once it is encoded`,
    );
  }
  const { lines: folded, sole } = foldConstantSizeLinesGo(
    generateFieldSizeCalculations(measured, fields, containingTypeName, schema, indent + "\t", place),
  );
  if (folded.length === 0 || sole) {
    return [`${indent}${variable} := ${sole?.value ?? 0}${sole?.comment ? ` // ${sole.comment}` : ""}`];
  }
  return [
    `${indent}${variable} := 0`,
    `${indent}{`,
    `${indent}\tsize := 0`,
    ...folded,
    `${indent}\t${variable} = size`,
    `${indent}}`,
  ];
}

/**
 * Lines that declare `variable` as how far the field at a path like `head.body` is from the
 * start of the struct `m`. In a struct that is absent, that is where the struct would be.
 */
function goPathOffset(variable: string, path: string, fields: Field[], typeName: string, schema: BinarySchema, indent: string, start = "childCtx.ByteOffset"): string[] {
  const [name, ...inside] = path.split(".");
  const index = fields.findIndex((field) => field.name === name);
  const lines = goFieldsSize(variable, fields, 0, index, typeName, schema, indent, { start, fail: "return nil, err" });
  if (inside.length === 0) return lines;

  if (mayStartMidByte(fields, index, schema)) {
    throw new Error(`Go generator: cannot tell the position of '${path}' in '${typeName}', because '${name}' may start in the middle of a byte`);
  }
  const field = fields[index];
  const written = goWrittenCondition(field, typeName, schema);
  const isPointer = goFieldIsPointer(typeName, field, schema);
  const within = `${variable}_`;
  return [
    ...lines,
    `${indent}${written ? `if ${written} ` : ""}{`,
    `${indent}\tm := ${isPointer ? "" : "&"}m.${toGoFieldName(name)}`,
    `${indent}\t_ = m`,
    ...goPathOffset(within, inside.join("."), structFields(field.type, schema), field.type, schema, indent + "\t", `${start} + ${variable}`),
    `${indent}\t${variable} += ${within}`,
    `${indent}}`,
  ];
}

/** The locals with the size of a field, by its name, for the fields that a length counted before them measures. */
type KnownSizes = ReadonlyMap<string, string>;

/**
 * Code that adds the encoded sizes of `fields`, some of the `containingFields` of `m`, to
 * `size`. What a length measures is measured once, for the width of the length and for
 * itself: twice would double the work at every level of nesting.
 */
function generateFieldSizeCalculations(
  fields: Field[],
  containingFields: Field[],
  containingTypeName: string,
  schema: BinarySchema,
  indent: string,
  place: GoSizePlace,
): string[] {
  const known = new Map<string, string>();
  const lines: string[] = [];
  for (const field of fields as any[]) {
    if (field.computed?.type !== "length_of" || field.computed.encoding || fixedWidthOf(field.type) !== undefined) continue;
    const sibling = measuredSibling(field, containingFields);
    if (!sibling || known.has(sibling.name) || !hasEncodedLength(sibling, schema) || isStringTypeAlias(sibling.type, schema)) continue;
    const variable = `size_${toGoFieldName(sibling.name)}`;
    if (hasPadding(sibling, schema)) {
      if (!fields.slice(0, fields.indexOf(field)).includes(sibling)) {
        throw new Error(
          `Go generator: cannot tell the width of '${field.name}', because that depends on the size of '${sibling.name}', `
          + `which has padding in it and so depends on where it starts`
        );
      }
      known.set(sibling.name, variable);
      lines.push(`${indent}${variable} := 0`);
      continue;
    }
    known.set(sibling.name, variable);
    lines.push(`${indent}${variable} := 0`, ...goEncodedSizeOf(sibling, variable, containingTypeName, schema, indent, place));
  }
  return [...lines, ...fields.flatMap((field) => generateFieldSizeCalculation(field, containingFields, containingTypeName, schema, indent, known, place))];
}

/** Lines that add what CalculateSize gives for a field to `variable`, if that is written. */
function goEncodedSizeOf(field: Field, variable: string, typeName: string, schema: BinarySchema, indent: string, { start, fail }: GoSizePlace): string[] {
  const written = goWrittenCondition(field, typeName, schema);
  const size = (at: string) => goAddSize(goSizeExpr(field, `m.${toGoFieldName(field.name)}`, start, schema), variable, fail, at);
  return written ? [`${indent}if ${written} {`, ...size(`${indent}\t`), `${indent}}`] : size(indent);
}

function generateFieldSizeCalculation(
  field: Field,
  containingFields: Field[],
  containingTypeName: string,
  schema: BinarySchema,
  indent: string,
  known: KnownSizes,
  place: GoSizePlace,
): string[] {
  const knownSize = known.get(field.name);
  if (knownSize && !hasPadding(field, schema)) return [`${indent}size += ${knownSize} // ${toGoFieldName(field.name)}`];
  // The encoder refuses a required pointer that is nil; there is nothing to measure.
  const written = goWrittenCondition(field, containingTypeName, schema);
  if (!written) {
    return generateUnconditionalFieldSize(field, containingFields, containingTypeName, schema, indent, known, place);
  }
  return [
    `${indent}if ${written} {`,
    ...generateUnconditionalFieldSize(field, containingFields, containingTypeName, schema, indent + "\t", known, place),
    `${indent}}`,
  ];
}

function generateUnconditionalFieldSize(
  field: any,
  containingFields: Field[],
  containingTypeName: string | undefined,
  schema: BinarySchema,
  indent: string,
  known: KnownSizes,
  place: GoSizePlace
): string[] {
  const name = toGoFieldName(field.name);

  if (field.computed) {
    const width = fixedWidthOf(field.type);
    if (width !== undefined) return [`${indent}size += ${width} // ${name} (computed)`];
    // Only the length of a sibling is left, see mustEncodeToMeasure.
    const length = generateComputedValue(field.computed, field.type, indent, field.name, containingFields, schema);
    const offset = field.computed.offset ? ` + ${field.computed.offset}` : "";
    const knownSize = field.computed.type === "length_of" && !field.computed.encoding ? known.get(field.computed.target) : undefined;
    if (knownSize) return [`${indent}size += ${goVarlengthSizeExpr(field.encoding, `${goVarlengthNumberType(field.encoding)}(${knownSize}${offset})`)} // ${name} (computed)`];
    const written = goWrittenCondition(containingFields.find(f => f.name === field.computed.target), containingTypeName, schema);
    if (written) {
      return [
        `${indent}{`,
        `${indent}\tlength := 0 // of ${field.computed.target}`,
        `${indent}\tif ${written} {`,
        `${indent}\t\tlength = ${length}`,
        `${indent}\t}`,
        `${indent}\tsize += ${goVarlengthSizeExpr(field.encoding, `${goVarlengthNumberType(field.encoding)}(length${offset})`)} // ${name} (computed)`,
        `${indent}}`,
      ];
    }
    return [`${indent}size += ${goVarlengthSizeExpr(field.encoding, `${goVarlengthNumberType(field.encoding)}(${length}${offset})`)} // ${name} (computed)`];
  }

  if (field.const !== undefined) {
    const itemWidth = Array.isArray(field.const) ? constantWidthOf(field.items, schema) : undefined;
    const width = itemWidth !== undefined ? field.const.length * itemWidth : constantWidthOf(field, schema);
    if (width !== undefined) return [`${indent}size += ${width} // ${name} (const)`];
    if (field.type === "varlength") {
      return [`${indent}size += ${goVarlengthSizeExpr(field.encoding, String(field.const))} // ${name} (const)`];
    }
    throw new Error(`Go generator: unsupported const for field '${field.name}' of type '${field.type}'`);
  }

  const lines = generateValueSize(field, `m.${name}`, name, schema, indent, "size", place);
  // The length that holds this size comes after it
  const ownSize = known.get(field.name);
  return ownSize ? [`${indent}${ownSize} -= size`, ...lines, `${indent}${ownSize} += size`] : lines;
}

/** Encoded bytes of a value that takes the same whole number of them whatever it holds, or undefined. */
function constantWidthOf(definition: any, schema: BinarySchema): number | undefined {
  const { type } = definition;
  if (type === "bit" || type === "int" || type === "bitfield") {
    // Whole bytes only, see mustEncodeToMeasure.
    return bitWidthOf(definition) / 8;
  }
  if (type === "string") return definition.kind === "fixed" ? definition.length : undefined;
  if (!isBuiltinFieldType(type) && isStringTypeAlias(type, schema)) return constantWidthOf(schema.types[type], schema);
  return fixedWidthOf(type, schema);
}

/**
 * Code that adds the encoded size of the value at `valueExpr` to `total`.
 * `definition` is a field, or the definition of an array item or optional
 * value. `name` is for comments and local variables. The parts of a value are added in the
 * order in which they are written, as the size of one may depend on where it is.
 */
function generateValueSize(
  definition: any,
  valueExpr: string,
  name: string,
  schema: BinarySchema,
  indent: string,
  total: string,
  place: GoSizePlace,
): string[] {
  const type: string = definition.type;
  const width = constantWidthOf(definition, schema);
  if (width !== undefined) return [`${indent}${total} += ${width} // ${name}`];

  if (!isBuiltinFieldType(type)) {
    if (isStringTypeAlias(type, schema)) {
      return generateValueSize(schema.types[type], valueExpr, name, schema, indent, total, place);
    }
    return goAddSize(goSizeExpr(definition, valueExpr, `${place.start}+${total}`, schema), total, place.fail, indent, name);
  }

  switch (type) {
    case "varlength":
      return [`${indent}${total} += ${goVarlengthSizeExpr(definition.encoding, valueExpr)} // ${name}`];

    case "string":
      return [`${indent}${total} += ${goStringSizeExpr(definition, valueExpr)} // ${name} (${definition.kind} string)`];

    case "array":
      return generateArraySize(definition, definition.items, valueExpr, name, schema, indent, total, place);

    case "bytes":
      // Sugar for array<uint8>
      return generateArraySize(definition, { type: "uint8" }, valueExpr, name, schema, indent, total, place);

    case "choice":
    case "discriminated_union":
      return goAddSize(goSizeExpr(definition, valueExpr, `${place.start}+${total}`, schema), total, place.fail, indent, name);

    case "padding":
      return [`${indent}${total} += (${definition.align_to} - ((${place.start} + ${total}) % ${definition.align_to})) % ${definition.align_to} // ${name} (alignment padding)`];

    case "optional": {
      // The presence indicator is written for an absent value too.
      const valueType = definition.value_type;
      const value = typeof valueType === "object" ? valueType : { type: valueType };
      const presence = fixedWidthOf(definition.presence_type || "uint8");
      return [
        `${indent}${total} += ${presence} // ${name} presence indicator`,
        `${indent}if ${valueExpr} != nil {`,
        ...generateValueSize(value, `(*${valueExpr})`, name, schema, indent + "\t", total, place),
        `${indent}}`,
      ];
    }

    case "back_reference":
    case "compressed":
      throw new Error(`Go size calculation: '${name}' (${type}) can only be measured by encoding it`);

    case "bit":
    case "int":
    case "bitfield":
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
    case "bool":
      throw new Error(`Go size calculation: constantWidthOf has no width for '${type}'`);

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(type, "Go size calculation");
  }
}

/** Go int expression for the bytes that the text of a string takes in its encoding. */
function goStringBytesExpr(encoding: string | undefined, valueExpr: string): string {
  switch (encoding) {
    case "utf16": return `runtime.UTF16Size(${valueExpr})`;
    case "latin1":
    case "ascii": return `utf8.RuneCountInString(${valueExpr})`;
    default: return `len(${valueExpr})`;
  }
}

/** What leads from a value of this type to its text: an alias is a struct around it, except where it is a Go string. */
function goTextPath(typeName: string, schema: BinarySchema): string {
  const depth = aliasDepth(typeName, "string", schema);
  let innermost = typeName;
  for (let i = 1; i < depth; i++) innermost = (schema.types[innermost] as any).type;
  return ".Value".repeat(depth > 0 && isStringTypeAlias(innermost, schema) ? depth - 1 : depth);
}

/** Go int expression for the encoded size of a string, with its prefix or terminator. */
function goStringSizeExpr(definition: any, valueExpr: string): string {
  if (definition.kind === "fixed") return String(definition.length);
  const { encoding } = definition;
  const byteLength = goStringBytesExpr(encoding, valueExpr);
  switch (definition.kind) {
    case "length_prefixed": return `${byteLength} + ${goLengthPrefixSizeExpr(definition, byteLength)}`;
    case "null_terminated": return `${byteLength} + ${encoding === "utf16" ? 2 : 1}`;
    default: return byteLength;
  }
}

/** Code that adds the size of an `array`, or of `bytes`, to `total`: its framing and its items. */
function generateArraySize(
  array: any,
  items: any,
  valueExpr: string,
  name: string,
  schema: BinarySchema,
  indent: string,
  total: string,
  place: GoSizePlace,
): string[] {
  const count = `len(${valueExpr})`;
  refusePaddingBehindLength(array, items, name, schema);

  if (array.kind === "byte_length_prefixed" && fixedWidthOf(array.length_type) === undefined) {
    // The width of the prefix depends on the byte length of the items.
    const itemsVar = `${localNameOf(name)}_itemsSize`;
    return [
      `${indent}${itemsVar} := 0`,
      ...generateItemsSize(array, items, valueExpr, name, schema, indent, itemsVar, place),
      `${indent}${total} += ${itemsVar} + ${goLengthPrefixSizeExpr(array, itemsVar)} // ${name}`,
    ];
  }

  return [
    ...generateArrayHeaderSize(array, count, name, indent, total),
    ...generateItemsSize(array, items, valueExpr, name, schema, indent, total, place),
    ...(array.kind === "null_terminated" ? [`${indent}${total} += 1 // ${name} terminator`] : []),
  ];
}

/** Code that adds what an array writes before its items to `total`. */
function generateArrayHeaderSize(array: any, count: string, name: string, indent: string, total: string): string[] {
  const lines: string[] = [];
  switch (array.kind) {
    case "length_prefixed":
    case "length_prefixed_items":
    case "byte_length_prefixed":
      lines.push(`${indent}${total} += ${goLengthPrefixSizeExpr(array, count)} // ${name} length prefix`);
      break;
    case "packed_count":
      // A count of 15 or more does not fit the header's nibble and follows it.
      lines.push(
        `${indent}${total} += 1 // ${name} packed header`,
        `${indent}if ${count} >= 15 {`,
        `${indent}\t${total} += runtime.VarlengthLEB128Size(uint64(${count})) // ${name} packed count`,
        `${indent}}`,
      );
      break;
  }
  return lines;
}

/** The name for a local of a field: lower case, since an upper case identifier reads as an exported one. */
function localNameOf(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

function generateItemsSize(
  array: any,
  items: any,
  valueExpr: string,
  name: string,
  schema: BinarySchema,
  indent: string,
  total: string,
  place: GoSizePlace,
): string[] {
  const prefixWidth = array.kind === "length_prefixed_items" ? fixedWidthOf(array.item_length_type || "uint32")! : 0;
  const itemWidth = constantWidthOf(items, schema);
  if (itemWidth !== undefined) {
    const each = itemWidth + prefixWidth;
    return [`${indent}${total} += len(${valueExpr})${each === 1 ? "" : ` * ${each}`} // ${name} items`];
  }

  const localName = localNameOf(name);
  const itemVar = `${localName}_item`;
  // Where an item starts matters if there is padding in it
  const prefixEach = prefixWidth > 0 && hasPadding(items, schema);
  const loop = (body: string[]) => [
    `${indent}for _, ${itemVar} := range ${valueExpr} {`,
    ...(prefixEach ? [`${indent}\t${total} += ${prefixWidth} // its length prefix`] : []),
    ...body,
    `${indent}}`,
  ];
  const lines: string[] = [];
  if (array.transform === "delta") {
    // The wire carries the differences, and those are what has a size.
    const previousVar = `${localName}_previous`;
    const goType = mapFieldToGoType(items, undefined, schema);
    lines.push(`${indent}var ${previousVar} int64`);
    lines.push(...loop([
      ...generateValueSize(items, `${goType}(int64(${itemVar}) - ${previousVar})`, itemVar, schema, indent + "\t", total, place),
      `${indent}\t${previousVar} = int64(${itemVar})`,
    ]));
  } else {
    lines.push(...loop(generateValueSize(items, itemVar, itemVar, schema, indent + "\t", total, place)));
  }
  if (prefixWidth && !prefixEach) {
    lines.push(`${indent}${total} += len(${valueExpr})${prefixWidth === 1 ? "" : ` * ${prefixWidth}`} // ${name} item length prefixes`);
  }
  return lines;
}

/**
 * Generates code to resolve a position expression for instance fields
 */
function generatePositionResolution(position: number | string, indent: string, typeName: string, fields: Field[], schema: BinarySchema): string[] {
  if (typeof position === "number") {
    return [`${indent}position := ${position < 0 ? `len(decoder.Bytes()) + (${position})` : position}`];
  }
  return rootPath(position) !== undefined
    ? [`${indent}position, err := decoder.RootValue("${position}").Count("${position}")`, `${indent}if err != nil {`, `${indent}\treturn nil, err`, `${indent}}`]
    : goCount("position", position, "result", fields, schema, typeName, indent);
}

/**
 * Generates code to decode instance fields using seek
 * @param containingTypeName - The type that has the instances
 * @param sequenceFields - The sequence fields of the containing type
 * @param publish - Lines that make the value of a decoded field available to `_root.` references
 */
function generateInstanceFieldDecoding(
  instances: any[],
  containingTypeName: string,
  schema: BinarySchema,
  defaultEndianness: string,
  indent: string,
  sequenceFields: Field[],
  publish: (fieldName: string) => string[]
): string[] {
  const lines: string[] = [];

  if (!instances || instances.length === 0) {
    return lines;
  }

  lines.push(`${indent}// Decode instance fields (position-based)`);
  lines.push(`${indent}savedPosition := decoder.Position()`);
  lines.push(`${indent}savedView := decoder.ViewInput()`);
  lines.push(``);

  for (const instance of instances) {
    const fieldName = toGoFieldName(instance.name);
    const instanceType = instance.type;

    // Use a scoped block for each instance field to allow variable shadowing
    lines.push(`${indent}// Instance field: ${instance.name}`);
    lines.push(`${indent}{`);

    // Resolve position (inside block to avoid redeclaration errors)
    lines.push(...generatePositionResolution(instance.position, indent + "\t", containingTypeName, rootFields(sequenceFields, instances), schema));

    // Validate alignment if specified
    if (instance.alignment && instance.alignment > 1) {
      const alignment = instance.alignment;
      lines.push(`${indent}\tif position % ${alignment} != 0 {`);
      lines.push(`${indent}\t\treturn nil, runtime.NewErrorf(runtime.ErrorAlignmentRequired, "position %d is not aligned to ${alignment} bytes (%d %% ${alignment} = %d)", position, position, position % ${alignment})`);
      lines.push(`${indent}\t}`);
    }

    // Seek to position
    lines.push(`${indent}\tif err := decoder.Seek(position); err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to seek to instance ${instance.name}: %w", err)`);
    lines.push(`${indent}\t}`);

    const isInlineUnion = typeof instanceType === "object" && instanceType.discriminator && instanceType.variants;
    const decodeCall = (type: string) => `decode${toGoTypeName(type)}WithDecoder(decoder)`;

    // Decode the type at that position
    if (isInlineUnion) {
      lines.push(...generateInlineDiscriminatedUnionDecode(instance, containingTypeName, sequenceFields, schema, defaultEndianness, indent + "\t", decodeCall));
    } else {
      lines.push(`${indent}\t${fieldName}Value, err := ${decodeCall(instanceType)}`);
      lines.push(`${indent}\tif err != nil {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode instance field ${instance.name}: %w", err)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\tresult.${fieldName} = ${fieldName}Value`);
    }

    lines.push(`${indent}}`);
    lines.push(...publish(instance.name));
    lines.push(``);
  }

  // Restore position (for sequential parsing after instance fields)
  lines.push(`${indent}if err := decoder.Seek(savedPosition); err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to restore decoder position: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(`${indent}decoder.RestoreView(savedView)`);

  return lines;
}

/**
 * Generates code to decode an inline discriminated union for instance fields.
 * `decodeCall` gives the call that decodes a type at the current position.
 */
function generateInlineDiscriminatedUnionDecode(
  instance: any,
  containingTypeName: string,
  fields: Field[],
  schema: BinarySchema,
  defaultEndianness: string,
  indent: string,
  decodeCall: (type: string) => string
): string[] {
  const { discriminator, variants } = instance.type;
  const target = `result.${toGoFieldName(instance.name)}`;
  // The instances of a type are decoded with the type itself as the root
  const fieldPath: string | undefined = discriminator.field?.replace(/^_root\./, "");
  const value = fieldPath ? `result.${toGoFieldPath(fieldPath)}` : "discriminator";
  const type = fieldPath ? discriminatorType(fieldPath, fields, schema) : peekedType(discriminator.peek);
  const budget = goByteBudget(instance.type.byte_budget, `instance ${instance.name}`, containingTypeName, schema, indent);
  return [
    ...budget.enter,
    ...(fieldPath ? [] : goPeekDiscriminator(discriminator, "decoder", defaultEndianness, indent)),
    ...goVariantChain(variants, value, type, indent, `instance ${instance.name}`, (variant, inner) => [
      `${inner}variantValue, err := ${decodeCall(variant.type)}`,
      `${inner}if err != nil {`,
      `${inner}\treturn nil, fmt.Errorf("failed to decode ${variant.type}: %w", err)`,
      `${inner}}`,
      // Inline unions of an instance are stored as a tagged value
      `${inner}${target} = map[string]interface{}{"type": "${variant.type}", "value": variantValue}`,
    ]),
    ...budget.leave,
  ];
}

/**
 * Generates a Decode function for a struct
 */
function generateDecodeFunction(name: string, fields: Field[], defaultEndianness: string, schema: BinarySchema, defaultBitOrder: string = "msb_first", instances?: any[]): string[] {
  const lines: string[] = [];
  const needsCtx = typeNeedsContext(name, schema);
  const runtimeBitOrder = mapBitOrder(defaultBitOrder);

  // Public decode function
  lines.push(`func Decode${name}(bytes []byte) (*${name}, error) {`);
  lines.push(`\tdecoder := runtime.NewBitStreamDecoder(bytes, runtime.${runtimeBitOrder})`);
  if (needsCtx) {
    lines.push(`\treturn decode${name}WithDecoderAndContext(decoder, nil)`);
  } else {
    lines.push(`\treturn decode${name}WithDecoder(decoder)`);
  }
  lines.push(`}`);
  lines.push(``);

  // Helper function that accepts an existing decoder (for nested structs)
  lines.push(`func decode${name}WithDecoder(decoder *runtime.BitStreamDecoder) (*${name}, error) {`);
  if (needsCtx) {
    lines.push(`\treturn decode${name}WithDecoderAndContext(decoder, nil)`);
    lines.push(`}`);
    lines.push(``);

    // Context-aware version
    lines.push(`func decode${name}WithDecoderAndContext(decoder *runtime.BitStreamDecoder, ctx map[string]interface{}) (*${name}, error) {`);
  }
  if (nestingTypes(schema).has(name)) lines.push(...goNestingGuard());
  lines.push(`\tresult := &${name}{}`);
  lines.push(``);

  // Stateful accumulator for field_id_delta computed fields (mirrors encode).
  if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
    lines.push(`\t__fieldIdAcc := uint64(0)`);
    lines.push(`\t_ = __fieldIdAcc`);
    lines.push(``);
  }

  const publish = goRootPublisher(name, fields, instances, schema, "\t");
  if (readsRoot(name, schema)) {
    lines.push(`\tisRoot := decoder.EnterRoot()`);
    lines.push(`\tif isRoot {`);
    lines.push(`\t\tdefer decoder.LeaveRoot()`);
    lines.push(`\t}`);
  }

  // Generate decoding logic for each field
  for (const field of fields) {
    lines.push(...generateDecodeField(field, defaultEndianness, "\t", schema, name));
    lines.push(...publish(field.name));
  }

  // Generate instance field decoding (position-based)
  if (instances && instances.length > 0) {
    lines.push(``);
    lines.push(...generateInstanceFieldDecoding(instances, name, schema, defaultEndianness, "\t", fields, publish));
  }

  lines.push(``);
  lines.push(`\treturn result, nil`);
  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Gives the lines that follow the decode of a field of `result`: they publish what `_root.`
 * paths find in it, if this struct is the message.
 */
function goRootPublisher(typeName: string, fields: Field[], instances: any[] | undefined, schema: BinarySchema, indent: string): (fieldName: string) => string[] {
  if (!readsRoot(typeName, schema)) return () => [];
  const candidates = rootFields(fields, instances);
  return (fieldName) => rootPathsBelow(fieldName, candidates, schema).flatMap((path) => {
    const { value, needed } = goCountValue(path, "result", candidates, schema, typeName);
    return [
      `${indent}if ${["isRoot", ...needed].join(" && ")} {`,
      `${indent}\tdecoder.SetRootValue("_root.${path}", ${value})`,
      `${indent}}`,
    ];
  });
}

/**
 * The length that a decoded field of this struct or of the message gives, as a
 * `runtime.Int`, and the lines before it that check that the field is there.
 */
function goReferencedLength(lengthField: string, typeName: string | undefined, schema: BinarySchema, indent: string): { check: string[]; length: string } {
  if (rootPath(lengthField) !== undefined) return { check: [], length: `decoder.RootValue("${lengthField}")` };
  const { value, needed } = goCountValue(lengthField, "result", structFields(typeName, schema), schema, typeName);
  return {
    length: value,
    check: needed.length ? [
      `${indent}if !(${needed.join(" && ")}) {`,
      `${indent}\treturn nil, runtime.NewError(runtime.ErrorInvalidValue, "'${lengthField}' is not there")`,
      `${indent}}`,
    ] : [],
  };
}

/** Count a decode of a type that contains itself towards the nesting limit. */
function goNestingGuard(): string[] {
  return [
    `\tif err := decoder.EnterNested(); err != nil {`,
    `\t\treturn nil, err`,
    `\t}`,
    `\tdefer decoder.LeaveNested()`,
  ];
}

/**
 * Generates encoding code for a single field
 * @param field - The field to encode
 * @param defaultEndianness - Default endianness from schema
 * @param indent - Current indentation
 * @param containingFields - Optional: all fields in the containing type (for position_of)
 * @param schema - Optional: schema for type lookups
 * @param isMeasured - Whether a computed field is known to need its value here
 */
function generateEncodeField(
  field: Field,
  defaultEndianness: string,
  indent: string,
  containingFields?: Field[],
  schema?: BinarySchema,
  containingTypeName?: string,
  isMeasured = false
): string[] {
  const lines: string[] = [];
  const fieldAny = field as any;
  const endianness = fieldAny.endianness || defaultEndianness;
  const runtimeEndianness = mapEndianness(endianness);

  // Handle padding fields - write zero bytes for alignment
  if (field.type === "padding" && !fieldAny.conditional) {
    const alignTo = fieldAny.align_to || 4;
    lines.push(`${indent}// Alignment padding to ${alignTo}-byte boundary`);
    lines.push(`${indent}{`);
    lines.push(`${indent}\tcurrentPos := childCtx.ByteOffset + encoder.CompletedBytes()`);
    lines.push(`${indent}\tpaddingBytes := (${alignTo} - (currentPos % ${alignTo})) % ${alignTo}`);
    lines.push(`${indent}\tfor i := 0; i < paddingBytes; i++ {`);
    lines.push(`${indent}\t\tencoder.WriteUint8(0)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}}`);
    return lines;
  }

  // Padding, a const and a computed field have no value of their own to check, and an
  // optional has a marker for one that is not there, but all of them can be left out
  if (fieldAny.conditional && !needsConditionalValue(fieldAny)) {
    const { conditional, ...unconditional } = fieldAny;
    return [
      `${indent}if ${convertConditionalToGo(conditional, "m", structFields(containingTypeName, schema), schema!, containingTypeName)} {`,
      ...generateEncodeField(unconditional, defaultEndianness, indent + "\t", containingFields, schema, containingTypeName),
      `${indent}}`,
    ];
  }

  // Handle const fields - write the constant value directly
  if (fieldAny.const !== undefined) {
    const constValue = fieldAny.const;
    if (fieldAny.type === "string") {
      const constVar = `${toGoFieldName(field.name)}_const`;
      return [
        `${indent}${constVar} := ${JSON.stringify(constValue)}`,
        ...generateEncodeString(fieldAny, constVar, endianness, indent),
      ];
    }
    if (fieldAny.type === "array" && Array.isArray(constValue)) {
      const itemType = fieldAny.items?.type;
      const goElemTypes: Record<string, string> = {
        uint8: "uint8", int8: "int8", uint16: "uint16", int16: "int16",
        uint32: "uint32", int32: "int32", uint64: "uint64", int64: "int64",
      };
      const goElem = goElemTypes[itemType];
      if (!goElem) {
        throw new Error(`Go generator: unsupported const array item type '${itemType}' for field '${field.name}'`);
      }
      const elemEndian = fieldAny.items?.endianness || endianness;
      const elemRuntimeEndian = elemEndian === "little_endian" ? "LittleEndian" : "BigEndian";
      const lines: string[] = [];
      lines.push(`${indent}for _, _item := range []${goElem}{${constValue.join(", ")}} {`);
      lines.push(...generateEncodeFieldImpl(fieldAny.items, "_item", elemEndian, elemRuntimeEndian, indent + "\t", schema));
      lines.push(`${indent}}`);
      return lines;
    }
    return generateEncodeFieldImpl(field, constValue.toString(), endianness, runtimeEndianness, indent, schema);
  }

  // In a run that only measures, a length of a fixed width needs no value
  if (fieldAny.computed && schema && containingFields && !isMeasured && isLeftOutOfTrials(field, containingFields, schema)) {
    return [
      `${indent}if ctx.OnlySizes() {`,
      ...generateComputedFieldWrite(field, "uint64(0)", runtimeEndianness, indent + "\t"),
      `${indent}} else {`,
      ...generateEncodeField(field, defaultEndianness, indent + "\t", containingFields, schema, containingTypeName, true),
      `${indent}}`,
    ];
  }

  // Handle computed fields - compute the value instead of reading from struct
  if (fieldAny.computed) {
    const computed = fieldAny.computed;

    // field_id_delta: stateful accumulator (Thrift-style field-id deltas).
    // delta = id - lastEmitted; lastEmitted = id. Only emitted (conditional-true)
    // fields advance the accumulator.
    if (computed.type === "field_id_delta") {
      const id = computed.id ?? 0;
      const computedVarName = `${toGoFieldName(field.name)}_computed`;
      lines.push(`${indent}// Computed field '${field.name}': field_id_delta (id=${id})`);
      lines.push(`${indent}${computedVarName}, err := runtime.FieldIDDelta(${id}, __fieldIdAcc)`);
      lines.push(`${indent}if err != nil { return nil, err }`);
      lines.push(`${indent}__fieldIdAcc = ${id}`);
      lines.push(...(field.type === "bit"
        ? [`${indent}if err := encoder.WriteBits(${computedVarName}, ${field.size}); err != nil { return nil, err }`]
        : generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent)));
      return lines;
    }

    // Check for parent reference (../) or sum_of computed types
    const target = computed.target;
    const targets = computed.targets; // For sum_of_sizes

    // sum_of_sizes uses targets array with parent refs
    // sum_of_type_sizes uses target with parent ref
    const hasParentRef = (target && target.startsWith("../")) ||
                         (targets && Array.isArray(targets) && targets.some((t: string) => t.startsWith("../")));

    if (hasParentRef || isPathIntoSibling(computed) || computed.type === "sum_of_sizes" || computed.type === "sum_of_type_sizes") {
      // Parent reference or sum_of computed - use special encoding that accesses context
      return generateComputedFieldEncoding(field, computed, endianness, runtimeEndianness, indent, schema, containingFields);
    }

    const computedValue = generateComputedValue(
      computed,
      field.type,
      indent,
      field.name,
      containingFields,
      schema
    );

    const targetIndex = containingFields?.findIndex((f) => f.name === target) ?? -1;
    if (computed.type === "position_of") {
      if (targetIndex < 0 || !schema || !containingTypeName) throw new Error(`Go generator: position_of '${target}': no such field`);
      lines.push(...goFieldsSize(goPositionVar(target), containingFields!, 0, targetIndex, containingTypeName, schema, indent));
    }
    const written = goPathWritten(target, containingFields, containingTypeName, schema);

    // Checksums are full-width values of the field's own type
    if (computed.type === "crc32_of" && written) {
      const checksumVar = `${toGoFieldName(field.name)}_computed`;
      return [
        `${indent}var ${checksumVar} uint32`,
        `${indent}if ${written} {`,
        `${indent}\t${checksumVar} = ${computedValue}`,
        `${indent}}`,
        ...generateEncodeFieldImpl(field, checksumVar, endianness, runtimeEndianness, indent, schema),
      ];
    }
    if (computed.type !== "length_of" && computed.type !== "count_of" && computed.type !== "position_of") {
      return generateEncodeFieldImpl(field, computedValue, endianness, runtimeEndianness, indent, schema);
    }

    // Everything else is computed as a uint64 and narrowed by the checked write
    const computedVarName = `${toGoFieldName(field.name)}_computed`;
    const targetField = containingFields?.[targetIndex] as any;
    if (computed.type === "length_of" && schema && placedSizeFields(containingFields ?? [], schema).includes(targetField) && !computed.encoding) {
      lines.push(
        `${indent}${computedVarName}, err := ${goSizeVar(targetField)}.Get(childCtx, 0)`,
        `${indent}if err != nil {`,
        `${indent}\treturn nil, err`,
        `${indent}}`,
      );
    } else if (computed.type === "length_of" && schema && !computed.encoding && targetField
      && (heldFields(containingFields ?? [], schema).includes(targetField) || hasEncodedLength(targetField, schema))) {
      const isHeld = heldFields(containingFields ?? [], schema).includes(targetField);
      lines.push(
        `${indent}var ${computedVarName} uint64`,
        ...goEncodedSizeLines(targetField, `m.${toGoFieldName(target)}`, `${computedVarName} = `, written, "childCtx.Measuring()", indent, schema, isHeld),
      );
    } else if (computed.type === "length_of" && isNumberField(targetField)) {
      const inner = written ? indent + "\t" : indent;
      lines.push(
        `${indent}var ${computedVarName} uint64`,
        ...(written ? [`${indent}if ${written} {`] : []),
        `${inner}if length, err := runtime.LengthOf(m.${toGoFieldName(target)}, ""); err != nil {`,
        `${inner}\treturn nil, err`,
        `${inner}} else {`,
        `${inner}\t${computedVarName} = length`,
        `${inner}}`,
        ...(written ? [`${indent}}`] : []),
      );
    } else if (written && computed.type !== "position_of") {
      lines.push(`${indent}var ${computedVarName} uint64`);
      lines.push(`${indent}if ${written} {`);
      lines.push(`${indent}\t${computedVarName} = uint64(${computedValue})`);
      lines.push(`${indent}}`);
    } else {
      lines.push(`${indent}${computedVarName} := uint64(${computedValue})`);
    }
    if (computed.type === "length_of") {
      lines.push(...goApplyLengthOffset(computedVarName, computed.offset, indent));
    }
    lines.push(...generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent));
    return lines;
  }

  const fieldName = `m.${toGoFieldName(field.name)}`;

  // Handle conditional fields
  if (fieldAny.conditional) {
    const condition = convertConditionalToGo(fieldAny.conditional, "m", structFields(containingTypeName, schema), schema!, containingTypeName);
    lines.push(`${indent}if ${condition} {`);
    if (goFieldIsPointer(containingTypeName, field, schema)) {
      lines.push(`${indent}\tif ${fieldName} == nil {`);
      lines.push(`${indent}\t\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "%s", ${JSON.stringify(missingConditionalMessage(fieldAny))})`);
      lines.push(`${indent}\t}`);
    }
    const innerLines = generateEncodeFieldImpl(field, fieldName, endianness, runtimeEndianness, indent + "\t", schema);
    lines.push(...withStatedLength(field, fieldName, containingTypeName, schema, indent + "\t", innerLines));
    lines.push(`${indent}}`);
    return lines;
  }

  // Handle optional fields
  if (field.type === "optional") {
    return generateEncodeOptional(field as any, fieldName, endianness, runtimeEndianness, indent, schema);
  }

  return withStatedLength(field, fieldName, containingTypeName, schema, indent,
    generateEncodeFieldImpl(field, fieldName, endianness, runtimeEndianness, indent, schema));
}

/** The lines that write a field, with a check that it has the length that the caller states for it. */
function withStatedLength(field: Field, value: string, typeName: string | undefined, schema: BinarySchema | undefined, indent: string, lines: string[]): string[] {
  const fields = structFields(typeName, schema);
  const stated = schema && statedLength(field, fields, schema);
  if (!stated) return lines;
  if (stated.unit === "items") return [...goCheckStated(stated, `len(${value})`, "m", fields, schema, typeName, indent), ...lines];
  const start = `${toGoFieldName(field.name)}_from`;
  const check = (at: string) => goCheckStated(stated, `encoder.BitPosition()-${start}`, "m", fields, schema, typeName, at);
  return [
    `${indent}${start} := encoder.BitPosition()`,
    ...lines,
    // While a value is only measured, what it takes from around it may not be known yet
    ...(usesEncodeContext(field, schema) && measuresInContext(schema)
      ? [`${indent}if !childCtx.IsMeasuring() {`, ...check(indent + "\t"), `${indent}}`]
      : check(indent)),
  ];
}

/**
 * Generates encoding implementation for a field (without conditional/optional wrapper)
 */
function generateEncodeFieldImpl(field: Field, fieldName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema): string[] {
  const lines: string[] = [];

  // Type references resolve here, leaving the switch exhaustive over keywords.
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    if (schema && isPointedTo(fieldType, schema)) {
      lines.push(`${indent}{`, ...goRecordValue(fieldName, fieldType, schema, `${indent}\t`, "err"), `${indent}}`);
    }
    // Check if this is a string type alias — inline encoding
    if (schema && isStringTypeAlias(fieldType, schema)) {
      const typeDef = schema.types[fieldType] as any;
      const syntheticField = { name: field.name, ...typeDef };
      lines.push(...generateEncodeString(syntheticField, fieldName, endianness, indent));
    } else {
      // Type reference - nested struct
      lines.push(...generateEncodeNestedStruct(field, fieldName, indent, schema));
    }
    return lines;
  }

  switch (fieldType) {
    case "uint8":
      lines.push(`${indent}encoder.WriteUint8(${fieldName})`);
      break;

    case "uint16":
      lines.push(`${indent}encoder.WriteUint16(${fieldName}, runtime.${runtimeEndianness})`);
      break;

    case "uint32":
      lines.push(`${indent}encoder.WriteUint32(${fieldName}, runtime.${runtimeEndianness})`);
      break;

    case "uint64":
      lines.push(`${indent}encoder.WriteUint64(${fieldName}, runtime.${runtimeEndianness})`);
      break;

    case "int8":
      lines.push(`${indent}encoder.WriteInt8(${fieldName})`);
      break;

    case "int16":
      lines.push(`${indent}encoder.WriteInt16(${fieldName}, runtime.${runtimeEndianness})`);
      break;

    case "int32":
      lines.push(`${indent}encoder.WriteInt32(${fieldName}, runtime.${runtimeEndianness})`);
      break;

    case "int64":
      lines.push(`${indent}encoder.WriteInt64(${fieldName}, runtime.${runtimeEndianness})`);
      break;

    case "float32":
      lines.push(`${indent}encoder.WriteFloat32(${fieldName}, runtime.${runtimeEndianness})`);
      break;

    case "float64":
      lines.push(`${indent}encoder.WriteFloat64(${fieldName}, runtime.${runtimeEndianness})`);
      break;

    case "int":
      lines.push(`${indent}if err := encoder.WriteSignedBits(int64(${fieldName}), ${(field as any).size}); err != nil { return nil, err }`);
      break;

    case "bit": {
      const bitSize = (field as any).size || 1;
      lines.push(`${indent}if err := encoder.WriteBits(uint64(${fieldName}), ${bitSize}); err != nil { return nil, err }`);
      break;
    }

    case "bitfield": {
      // Bitfield container - encode nested fields using WriteBits
      const bitfieldFields = (field as any).fields || [];
      for (const subField of bitfieldFields) {
        const subFieldName = toGoFieldName(subField.name);
        lines.push(`${indent}if err := encoder.WriteBits(uint64(${fieldName}.${subFieldName}), ${subField.size}); err != nil { return nil, err }`);
      }
      break;
    }

    case "varlength": {
      // Variable-length integer - use encoding-specific method
      lines.push(goVarlengthWrite((field as any).encoding, fieldName, indent));
      break;
    }

    case "bool":
      lines.push(`${indent}if ${fieldName} {`);
      lines.push(`${indent}\tencoder.WriteUint8(1)`);
      lines.push(`${indent}} else {`);
      lines.push(`${indent}\tencoder.WriteUint8(0)`);
      lines.push(`${indent}}`);
      break;

    case "bytes":
      // Delegate to array encoding with synthetic array<uint8> field
      lines.push(...generateEncodeArray({ ...field, type: "array", items: { type: "uint8" } }, fieldName, endianness, runtimeEndianness, indent, schema));
      break;

    case "string":
      lines.push(...generateEncodeString(field as any, fieldName, endianness, indent));
      break;

    case "array":
      lines.push(...generateEncodeArray(field as any, fieldName, endianness, runtimeEndianness, indent, schema));
      break;

    case "choice":
      // Inline choice field - encode via type switch (same pattern as discriminated_union)
      lines.push(...generateEncodeInlineChoice(field as any, fieldName, indent, schema));
      break;

    case "discriminated_union":
      // Inline discriminated union - encode via interface method
      lines.push(...generateEncodeInlineDiscriminatedUnion(field as any, fieldName, endianness, runtimeEndianness, indent, schema));
      break;

    case "back_reference":
      lines.push(...generateEncodeBackReferenceImpl(field as any, fieldName, runtimeEndianness, indent, schema));
      break;

    case "compressed":
      lines.push(...generateEncodeCompressed(field, fieldName, runtimeEndianness, indent));
      break;

    case "optional":
    case "padding":
      // Both are unwrapped by generateEncodeField before it delegates here —
      // `optional` writes its presence indicator and recurses with a synthetic
      // field for value_type, `padding` emits alignment bytes. Arriving with
      // one of them means a caller bypassed that wrapper.
      throw new Error(
        `generateEncodeFieldImpl: '${fieldType}' must be unwrapped by generateEncodeField before reaching the field encoder`,
      );

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Go field encoding");
  }

  return lines;
}

/**
 * Generates encoding code for optional field
 */
function generateEncodeOptional(field: any, fieldName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema): string[] {
  const lines: string[] = [];
  const presenceType = field.presence_type || "uint8";

  lines.push(`${indent}if ${fieldName} != nil {`);

  // Write presence indicator (1 = present)
  if (presenceType === "uint8") {
    lines.push(`${indent}\tencoder.WriteUint8(1)`);
  } else {
    lines.push(`${indent}\tencoder.WriteBit(1)`);
  }

  // Write value (dereference pointer)
  const valueField: Field = optionalValue(field);
  // Use field-level endianness from inline object if available
  const valueEndianness = (valueField as any).endianness || endianness;
  const valueRuntimeEndianness = mapEndianness(valueEndianness);
  // Indexing, ranging and a type switch need the parentheses
  const value = ["bytes", "array", "choice", "discriminated_union"].includes(valueField.type) ? `(*${fieldName})` : `*${fieldName}`;
  lines.push(...generateEncodeFieldImpl(valueField, value, valueEndianness, valueRuntimeEndianness, indent + "\t", schema));

  lines.push(`${indent}} else {`);

  // Write presence indicator (0 = absent)
  if (presenceType === "uint8") {
    lines.push(`${indent}\tencoder.WriteUint8(0)`);
  } else {
    lines.push(`${indent}\tencoder.WriteBit(0)`);
  }

  lines.push(`${indent}}`);

  return lines;
}

/**
 * Generates encoding code for string field
 */
function generateEncodeString(field: any, text: string, endianness: string, indent: string): string[] {
  const { kind, encoding = "utf8" } = field;
  const how = `"${encoding}", runtime.${mapEndianness(field.endianness || endianness)}`;
  const write = (call: string) => `${indent}if err := encoder.${call}; err != nil { return nil, err }`;
  switch (kind) {
    case "length_prefixed":
      return [goLengthPrefixWrite(field, goStringBytesExpr(encoding, text), mapEndianness(endianness), indent), write(`WriteText(${text}, ${how})`)];
    case "null_terminated":
      return [write(`WriteTerminatedText(${text}, ${how})`)];
    case "fixed":
      return [write(`WritePaddedText(${text}, ${field.length || 0}, ${how})`)];
    // Another field holds the length
    case "field_referenced":
      return [write(`WriteText(${text}, ${how})`)];
    default:
      throw new Error(`Unknown string kind: ${kind}`);
  }
}

/**
 * Generates encoding code for array field
 */
function generateEncodeArray(field: any, fieldName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema): string[] {
  const { items, name } = field;
  const isFrame = field.kind === "byte_length_prefixed";
  // The items of a frame are encoded by a call of this function for the array inside it
  const arrayName = field.aliasOf ? undefined : name;
  const keepsSizes = !isFrame && schema !== undefined && name && measuresItems(arrayName, items, schema);
  if (isFrame || !schema || !name || (!definitionContextNeeds(items, schema).correlates && !keepsSizes)) {
    return generateEncodeArrayItems(field, fieldName, endianness, runtimeEndianness, indent, [], false, schema);
  }
  return [
    `${indent}{ // Selectors need to know which item is being encoded`,
    `${indent}\tchildCtx := childCtx.EnterArray(${arrayName === undefined ? "childCtx.ArrayName" : `"${name}"`})`,
    ...(keepsSizes && itemsMayMeasure(arrayName, items, schema) ? [
      `${indent}\tif err := childCtx.ItemsStart(); err != nil {`,
      `${indent}\t\treturn nil, err`,
      `${indent}\t}`,
    ] : []),
    ...generateEncodeArrayItems(field, fieldName, endianness, runtimeEndianness, indent + "\t", [
      `childCtx.CurrentArray.NextItem(${goUnionTypes(items, schema) ? goItemVar(fieldName) : "nil"})`,
    ], !!keepsSizes, schema),
    `${indent}}`,
  ];
}

/** The name of the loop variable for the items of the array at `fieldName`. */
function goItemVar(fieldName: string): string {
  return `${localNameOf(fieldName.replace(/\W/g, "_").replace(/^m_/, ""))}_item`;
}

/**
 * Declares `bodyVar`: an encoder with what `encode`, indented one deeper, writes. That
 * goes behind its size, which is a `lengthType`.
 */
function goFramedContent(
  content: { definition: unknown; name: string; lengthType: string },
  bodyVar: string,
  encode: string[],
  indent: string,
  schema?: BinarySchema,
): string[] {
  const lines = [`${indent}${bodyVar}, err := func() (*runtime.BitStreamEncoder, error) {`];
  if (schema && definitionContextNeeds(content.definition, schema).offsets) {
    const prefixWidth = fixedWidthOf(content.lengthType);
    if (prefixWidth === undefined) {
      throw new Error(`Go generator: cannot tell where the items of '${content.name}' are: the width of their size prefix depends on them`);
    }
    lines.push(`${indent}\tchildCtx := childCtx.WithByteOffset(childCtx.ByteOffset + encoder.CompletedBytes() + ${prefixWidth})`);
  }
  lines.push(
    `${indent}\tencoder := encoder.NewContent()`,
    ...encode,
    `${indent}\tif _, err := encoder.WholeByteLength(); err != nil {`,
    `${indent}\t\treturn nil, err`,
    `${indent}\t}`,
    `${indent}\treturn encoder, nil`,
    `${indent}}()`,
    `${indent}if err != nil {`,
    `${indent}\treturn nil, err`,
    `${indent}}`,
  );
  return lines;
}

/**
 * The array, with the lines `nextItem` at the start of the loop over its items. If it
 * `keepsSizes`, it tells the context what each item takes.
 */
function generateEncodeArrayItems(
  field: any,
  fieldName: string,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  nextItem: string[],
  keepsSizes: boolean,
  schema?: BinarySchema
): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const items = field.items;

  if (requiredItems(field) !== undefined) {
    lines.push(
      `${indent}if len(${fieldName}) != ${field.length} {`,
      `${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "%s%d", ${JSON.stringify(wrongLengthMessage(field))}, len(${fieldName}))`,
      `${indent}}`,
    );
  }

  // Write length prefix for length_prefixed arrays
  if (kind === "length_prefixed" || kind === "length_prefixed_items") {
    lines.push(goLengthPrefixWrite(field, `len(${fieldName})`, runtimeEndianness, indent));
  }

  // Write Thrift packed collection header: (count<<4)|element_type_tag, with a
  // 0xF nibble escape + unsigned LEB128 count when count >= 15.
  if (kind === "packed_count") {
    const tag = ((field as any).element_type_tag ?? 0) & 0xF;
    lines.push(`${indent}// Thrift packed collection header (count<<4 | type_tag, 0xF escape)`);
    lines.push(`${indent}if len(${fieldName}) < 15 {`);
    lines.push(`${indent}\tencoder.WriteUint8(uint8((len(${fieldName}) << 4) | ${tag}))`);
    lines.push(`${indent}} else {`);
    lines.push(`${indent}\tencoder.WriteUint8(uint8(0xF0 | ${tag}))`);
    lines.push(`${indent}\tencoder.WriteVarlengthLEB128(uint64(len(${fieldName})))`);
    lines.push(`${indent}}`);
  }

  if (kind === "byte_length_prefixed") {
    const itemSize = isPrimitiveType(items.type) ? getPrimitiveSize(items.type) : 0;
    if (itemSize > 0) {
      lines.push(goLengthPrefixWrite(field, `len(${fieldName}) * ${itemSize}`, runtimeEndianness, indent));
    } else {
      // Encode the items once, into a body of their own; its size is the prefix.
      const bodyVar = `${fieldName.replace(/\W/g, "_")}_body`;
      const encodeItems = generateEncodeArray({ ...field, kind: "eof_terminated" }, fieldName, endianness, runtimeEndianness, indent + "\t", schema);
      lines.push(...goFramedContent({ definition: items, name: field.name, lengthType: field.length_type || "uint8" }, bodyVar, encodeItems, indent, schema));
      lines.push(goLengthPrefixWrite(field, `${bodyVar}.CompletedBytes()`, runtimeEndianness, indent));
      lines.push(`${indent}encoder.AppendContent(${bodyVar})`);
      return lines;
    }
  }

  // Skip encoding for field_referenced arrays (length already encoded in the referenced field)
  if (kind === "field_referenced") {
    // Don't write length - it's already written in another field
  }

  // Generate loop variable name
  const itemVar = goItemVar(fieldName);

  // Handle eof_terminated arrays (no length prefix, no terminator - just encode all items)
  if (kind === "eof_terminated") {
    // Just encode items - no prefix, no terminator
  }

  const itemField: Field = { name: "", type: items.type, ...(items as any) };

  // Delta transform: loop-local i64 accumulator holding the previous absolute
  // value. Each element is written as value[i] - prev using the item's own
  // encoding; the logical array is absolutes on both sides.
  const isDeltaTransform = (field as any).transform === "delta";
  const deltaPrevVar = `${itemVar}_deltaPrev`;
  const encodeItemVar = isDeltaTransform ? `${itemVar}_delta` : itemVar;
  const declareDelta = `${indent}var ${deltaPrevVar} int64 = 0`;
  const computeDelta = isDeltaTransform ? [
    `${indent}\t${encodeItemVar} := ${mapFieldToGoType(items, undefined, schema)}(int64(${itemVar}) - ${deltaPrevVar})`,
    `${indent}\t${deltaPrevVar} = int64(${itemVar})`,
  ] : [];

  const keepSize = (bits: string) => keepsSizes ? [
    `${indent}\tif err := childCtx.ItemWritten(${bits}); err != nil {`,
    `${indent}\t\treturn nil, err`,
    `${indent}\t}`,
  ] : [];

  const encodeItem = (itemIndent: string): string[] => items.type === "optional"
    ? generateEncodeOptional(itemField, encodeItemVar, endianness, runtimeEndianness, itemIndent, schema)
    : generateEncodeFieldImpl(itemField, encodeItemVar, endianness, runtimeEndianness, itemIndent, schema);

  // For length_prefixed_items, encode each item separately with a length prefix
  if (kind === "length_prefixed_items") {
    const itemLengthType = field.item_length_type || "uint32";
    const inner = indent + "\t";

    if (isDeltaTransform) lines.push(declareDelta);
    lines.push(`${indent}for _, ${itemVar} := range ${fieldName} {`);
    lines.push(...nextItem.map((line) => `${inner}${line}`));
    if (isDeltaTransform) lines.push(...computeDelta);

    const itemSize = isPrimitiveType(items.type) ? getPrimitiveSize(items.type) : 0;
    if (itemSize > 0) {
      lines.push(goLengthWrite(itemLengthType, undefined, `${itemSize}`, runtimeEndianness, inner));
      lines.push(...encodeItem(inner));
    } else {
      // The size goes in front of the item, so that is encoded first
      lines.push(...goFramedContent({ definition: items, name: field.name, lengthType: itemLengthType }, `${itemVar}_content`, encodeItem(inner + "\t"), inner, schema));
      lines.push(goLengthWrite(itemLengthType, undefined, `${itemVar}_content.CompletedBytes()`, runtimeEndianness, inner));
      lines.push(`${inner}encoder.AppendContent(${itemVar}_content)`);
      lines.push(...keepSize(`${itemVar}_content.CompletedBytes() * 8`));
    }

    lines.push(`${indent}}`);
  } else {
    // Regular array encoding (fixed, length_prefixed, null_terminated, variant_terminated, signature_terminated)
    const terminalVariants = (field as any).terminal_variants;
    const hasTerminalVariants = terminalVariants && Array.isArray(terminalVariants) && terminalVariants.length > 0;

    if (isDeltaTransform) lines.push(declareDelta);

    // Track if we hit a terminal variant (for null_terminated with terminal_variants)
    const terminatedVarName = `${itemVar}_terminated`;
    if (kind === "null_terminated" && hasTerminalVariants) {
      lines.push(`${indent}${terminatedVarName} := false`);
    }

    // Use a labeled loop if we need to break for terminal variants
    if ((kind === "null_terminated" || kind === "variant_terminated") && hasTerminalVariants) {
      const loopLabel = `${itemVar}Loop`;
      lines.push(`${indent}${loopLabel}:`);
      lines.push(`${indent}for _, ${itemVar} := range ${fieldName} {`);
    } else {
      lines.push(`${indent}for _, ${itemVar} := range ${fieldName} {`);
    }
    lines.push(...nextItem.map((line) => `${indent}\t${line}`));

    if (keepsSizes) lines.push(`${indent}\t${itemVar}_start := encoder.BitPosition()`);
    lines.push(...computeDelta, ...encodeItem(indent + "\t"), ...keepSize(`encoder.BitPosition() - ${itemVar}_start`));

    // Check for terminal variants and break if encountered
    if ((kind === "null_terminated" || kind === "variant_terminated") && hasTerminalVariants) {
      const loopLabel = `${itemVar}Loop`;
      lines.push(`${indent}\t// Check if item is a terminal variant`);
      lines.push(`${indent}\tswitch ${itemVar}.(type) {`);
      for (const terminalVariant of terminalVariants) {
        const goTypeName = toGoTypeName(terminalVariant);
        lines.push(`${indent}\tcase *${goTypeName}:`);
        if (kind === "null_terminated") {
          lines.push(`${indent}\t\t${terminatedVarName} = true`);
        }
        lines.push(`${indent}\t\tbreak ${loopLabel} // Terminal variant - stop encoding`);
      }
      lines.push(`${indent}\t}`);
    }

    lines.push(`${indent}}`);

    // Write null terminator for null_terminated arrays
    if (kind === "null_terminated") {
      if (hasTerminalVariants) {
        // Only write null terminator if no terminal variant was hit
        lines.push(`${indent}if !${terminatedVarName} {`);
        lines.push(`${indent}\tencoder.WriteUint8(0)`);
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}encoder.WriteUint8(0)`);
      }
    }
    // For variant_terminated and signature_terminated, no terminator is needed
  }

  return lines;
}

/**
 * Writes a value without finishing the last byte, so that whatever comes next can
 * go on from there. Returns the encoder it was given: the code that encodes a
 * field is shared with functions that return a value and an error.
 */
const GO_ENCODE_CONTENT = "encodeContent(encoder *runtime.BitStreamEncoder, ctx *runtime.EncodingContext) (*runtime.BitStreamEncoder, error)";

/** EncodeWithContext of `receiver`, and the start of its encodeContent. */
function generateGoEncodeWithContext(receiver: string, runtimeBitOrder: string): string[] {
  return [
    `func (m ${receiver}) EncodeWithContext(ctx *runtime.EncodingContext) ([]byte, error) {`,
    `\tencoder, err := m.encodeContent(runtime.NewBitStreamEncoder(runtime.${runtimeBitOrder}), ctx)`,
    `\tif err != nil {`,
    `\t\treturn nil, err`,
    `\t}`,
    `\treturn encoder.Finish(), nil`,
    `}`,
    ``,
    `func (m ${receiver}) ${GO_ENCODE_CONTENT} {`,
  ];
}

/** The context argument for encoding a value of this definition, `offset` bytes into the encoder. */
function goNestedContext(definition: unknown, offset: string, schema?: BinarySchema): string {
  if (!schema) return "nil";
  const { references, offsets } = definitionContextNeeds(definition, schema);
  if (offsets) return `childCtx.WithByteOffset(childCtx.ByteOffset + ${offset})`;
  return references ? "childCtx" : "nil";
}

/** The bytes that back references know a value of this type, or a pointer to it, by. */
function goValueInFull(value: string, typeName: string, schema?: BinarySchema): string {
  const isText = (schema?.types[typeName] as any)?.type === "string";
  if (isText && isStringTypeAlias(typeName, schema!)) return `Encode${toGoTypeName(typeName)}(${value})`;
  const receiver = value.startsWith("*") ? `(${value})` : value;
  return isText ? `${receiver}.Encode()` : `childCtx.EncodeInFull(${receiver}.EncodeWithContext)`;
}

/** Tells where the value that comes next, of this type or a pointer to it, is, for the back references after it. */
function goRecordValue(value: string, typeName: string, schema: BinarySchema, indent: string, errorExpr: string): string[] {
  return [
    `${indent}// A later back reference may point here`,
    `${indent}encoded, err := ${goValueInFull(value, typeName, schema)}`,
    `${indent}if err != nil {`,
    `${indent}\treturn nil, ${errorExpr}`,
    `${indent}}`,
    `${indent}childCtx.${pointsToLatest(schema) ? "RecordLatestValue" : "RecordValue"}(encoded, encoder)`,
  ];
}

/** Write a value with the encodeContent of its type, from the bit the encoder is at. */
function generateNestedEncode(
  typeName: string,
  schema: BinarySchema | undefined,
  valueExpr: string,
  nestedVar: string,
  indent: string,
  errorExpr: string = "err",
  context: string = goNestedContext({ type: typeName }, "encoder.CompletedBytes()", schema),
): string[] {
  const union: any = schema?.types[typeName];
  const pointedTo = union?.type === "discriminated_union"
    ? [...new Set<string>(union.variants.map((variant: any) => variant.type))].filter((type) => isPointedTo(type, schema!))
    : [];
  return [
    ...pointedTo.flatMap((type) => [
      `${indent}if target, ok := ${valueExpr}.(*${toGoTypeName(type)}); ok {`,
      ...goRecordValue("target", type, schema!, `${indent}\t`, errorExpr),
      `${indent}}`,
    ]),
    `${indent}${nestedVar}, err := ${valueExpr}.encodeContent(encoder.BeginNested(), ${context})`,
    `${indent}if err != nil {`,
    `${indent}\treturn nil, ${errorExpr}`,
    `${indent}}`,
    `${indent}encoder.EndNested(${nestedVar})`,
  ];
}

/**
 * Generates encoding code for nested struct
 * Uses childCtx (extended with parent fields) instead of ctx
 */
function generateEncodeNestedStruct(field: Field, fieldName: string, indent: string, schema?: BinarySchema): string[] {
  // Strip leading * (dereference) for variable naming
  const cleanFieldName = fieldName.replace(/^\*/, "");
  const nestedVar = `${cleanFieldName.replace(/\./g, "_")}_nested`;

  // If fieldName starts with * (dereference), wrap in parens for method call
  // e.g., *m.Name.Encode() parses as *(m.Name.Encode()) but we need (*m.Name).Encode()
  const encodeTarget = fieldName.startsWith("*") ? `(${fieldName})` : fieldName;
  let context = goNestedContext({ type: field.type }, "encoder.CompletedBytes()", schema);
  // The items of an array with a type of its own are encoded by a method that does not know the field
  if (schema && arraysNamed(selectedArrays(schema), [field], schema).length > 0
    && (definitionContextNeeds({ type: field.type }, schema).correlates || measuresItems(field.name, arrayDefinition(field, schema.types).items, schema))) {
    context += `.WithArrayName("${field.name}")`;
  }
  return generateNestedEncode(field.type, schema, encodeTarget, nestedVar, indent, "err", context);
}

/**
 * Emit statements reading a length value into `targetVar` (declared with :=)
 * using the given size type and endianness, including error handling.
 */
function goReadSizeStmts(sizeType: string, targetVar: string, runtimeEndianness: string, indent: string, fieldName: string): string[] {
  let readExpr: string;
  switch (sizeType) {
    case "uint8":
      readExpr = `decoder.ReadUint8()`;
      break;
    case "uint16":
      readExpr = `decoder.ReadUint16(runtime.${runtimeEndianness})`;
      break;
    case "uint64":
      readExpr = `decoder.ReadUint64(runtime.${runtimeEndianness})`;
      break;
    case "uint32":
    default:
      readExpr = `decoder.ReadUint32(runtime.${runtimeEndianness})`;
      break;
  }
  return [
    `${indent}${targetVar}, err := ${readExpr}`,
    `${indent}if err != nil {`,
    `${indent}\treturn nil, fmt.Errorf("failed to read compressed framing for ${fieldName}: %w", err)`,
    `${indent}}`,
  ];
}

/**
 * Generates encoding code for a compressed field. `fieldName` is the access
 * path (e.g. `m.Payload`).
 */
function generateEncodeCompressed(field: Field, fieldName: string, runtimeEndianness: string, indent: string): string[] {
  const f = field as any;
  const codec: string = f.codec;
  const sizeType: string = f.size_type || "uint32";
  const lengthType: string = f.length_type || "uint32";
  const clean = fieldName.replace(/^\*/, "").replace(/[^a-zA-Z0-9_]/g, "_");
  const innerVar = `${clean}_inner`;
  const codecVar = `${clean}_codec`;
  const compVar = `${clean}_comp`;
  const encodeTarget = fieldName.startsWith("*") ? `(${fieldName})` : fieldName;

  const lines: string[] = [];
  lines.push(`${indent}// Compressed region: encode inner type, compress, frame`);
  lines.push(`${indent}${innerVar}, err := ${encodeTarget}.Encode()`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, err`);
  lines.push(`${indent}}`);
  lines.push(`${indent}${codecVar}, err := runtime.ResolveCodec("${codec}")`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, err`);
  lines.push(`${indent}}`);
  lines.push(`${indent}${compVar}, err := ${codecVar}.Compress(${innerVar})`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, err`);
  lines.push(`${indent}}`);
  lines.push(goLengthWrite(sizeType, undefined, `len(${innerVar})`, runtimeEndianness, indent));
  lines.push(goLengthWrite(lengthType, undefined, `len(${compVar})`, runtimeEndianness, indent));
  lines.push(`${indent}encoder.WriteBytes(${compVar})`);
  return lines;
}

/**
 * Generates decoding code for a compressed field. `fieldName` is the PascalCase
 * struct field; `varName` the camelCase local base.
 */
function generateDecodeCompressed(field: Field, fieldName: string, varName: string, runtimeEndianness: string, indent: string, schema?: BinarySchema, parentTypeName?: string): string[] {
  const f = field as any;
  const innerType = toGoTypeName(f.value_type);
  const codec: string = f.codec;
  const sizeType: string = f.size_type || "uint32";
  const lengthType: string = f.length_type || "uint32";
  const uSizeVar = `${varName}USize`;
  const cLenVar = `${varName}CLen`;
  const decompVar = `${varName}Decomp`;
  const regionVar = `${varName}Region`;
  const decodedVar = `${varName}Decoded`;
  const nm = field.name || fieldName;

  const lines: string[] = [];
  lines.push(`${indent}// Compressed region: read framing, decompress, decode inner type`);
  lines.push(...goReadSizeStmts(sizeType, uSizeVar, runtimeEndianness, indent, nm));
  lines.push(...goReadSizeStmts(lengthType, cLenVar, runtimeEndianness, indent, nm));
  lines.push(`${indent}${decompVar}, err := decoder.ReadCompressed("${codec}", uint64(${uSizeVar}), uint64(${cLenVar}))`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decompress ${nm}: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(`${indent}${regionVar} := decoder.EnterRegion(${decompVar}, runtime.${mapBitOrder(schema?.config?.bit_order || "msb_first")})`);
  lines.push(`${indent}${decodedVar}, err := decode${innerType}WithDecoder(${regionVar})`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode compressed inner ${nm}: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(`${indent}decoder.LeaveRegion(${regionVar})`);
  if (fieldName) {
    lines.push(`${indent}result.${fieldName} = ${goFieldIsPointer(parentTypeName, field, schema) ? "" : "*"}${decodedVar}`);
    lines.push(``);
  }
  return lines;
}

/**
 * Generates decoding code for a single field
 */
function generateDecodeField(field: Field, defaultEndianness: string, indent: string, schema: BinarySchema, parentTypeName?: string): string[] {
  const lines: string[] = [];
  const fieldAny = field as any;

  if (fieldAny.conditional) {
    const { conditional, ...unconditional } = fieldAny;
    return [
      `${indent}if ${convertConditionalToGo(conditional, "result", structFields(parentTypeName, schema), schema, parentTypeName)} {`,
      ...generateDecodeField(unconditional, defaultEndianness, indent + "\t", schema, parentTypeName),
      `${indent}}`,
      ``,
    ];
  }

  // Handle padding fields - skip alignment bytes
  if (field.type === "padding") {
    const alignTo = fieldAny.align_to || 4;
    lines.push(`${indent}// Skip alignment padding to ${alignTo}-byte boundary`);
    lines.push(`${indent}{`);
    lines.push(`${indent}\tcurrentPos := decoder.Position()`);
    lines.push(`${indent}\tpaddingBytes := (${alignTo} - (currentPos % ${alignTo})) % ${alignTo}`);
    lines.push(`${indent}\tif err := decoder.SkipBytes(paddingBytes); err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to skip alignment padding: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}}`);
    lines.push(``);
    return lines;
  }

  const fieldName = toGoFieldName(field.name);
  const varName = toGoVarName(field.name);
  const endianness = fieldAny.endianness || defaultEndianness;
  const runtimeEndianness = mapEndianness(endianness);

  // Handle optional fields
  if (field.type === "optional") {
    return generateDecodeOptional(field as any, fieldName, varName, endianness, runtimeEndianness, indent, schema, parentTypeName);
  }

  return [
    ...generateDecodeFieldImpl(field, fieldName, varName, endianness, runtimeEndianness, indent, schema, parentTypeName),
    ...generateConstCheck(fieldAny, fieldName, indent),
  ];
}

/**
 * Generates a check that a const field was decoded to the schema's value
 */
function generateConstCheck(field: any, fieldName: string, indent: string): string[] {
  if (field.const === undefined) return [];
  const mismatch = (inner: string) =>
    `${inner}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "%s%v", ${JSON.stringify(constMismatchMessage(field))}, result.${fieldName})`;
  if (Array.isArray(field.const)) {
    const itemType = mapPrimitiveToGoType(field.items.type);
    return [
      `${indent}for i, want := range [...]${itemType}{${field.const.join(", ")}} {`,
      `${indent}\tif result.${fieldName}[i] != want {`,
      mismatch(`${indent}\t`),
      `${indent}\t}`,
      `${indent}}`,
    ];
  }
  return [
    `${indent}if result.${fieldName} != ${JSON.stringify(field.const)} {`,
    mismatch(indent),
    `${indent}}`,
  ];
}

/**
 * Generates decoding implementation for a field (without conditional/optional wrapper)
 */
function generateDecodeFieldImpl(field: Field, fieldName: string, varName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema, parentTypeName?: string): string[] {
  const lines: string[] = [];

  // field_id_delta: read the wire delta, then reconstruct the absolute id by
  // adding the running accumulator. The decoded value is the absolute id.
  if ((field as any).computed?.type === "field_id_delta") {
    const goType = mapFieldToGoType(field);
    const deltaVar = `${varName}Delta`;
    let readExpr: string;
    switch (field.type) {
      case "bit": readExpr = `decoder.ReadBits(${field.size})`; break;
      case "uint8": readExpr = `decoder.ReadUint8()`; break;
      case "uint16": readExpr = `decoder.ReadUint16(runtime.${runtimeEndianness})`; break;
      case "uint32": readExpr = `decoder.ReadUint32(runtime.${runtimeEndianness})`; break;
      case "uint64": readExpr = `decoder.ReadUint64(runtime.${runtimeEndianness})`; break;
      case "varlength": {
        const varlengthEncoding = (field as any).encoding || "leb128";
        const methodMap: { [key: string]: string } = {
          'der': 'ReadVarlengthDER', 'leb128': 'ReadVarlengthLEB128',
          'leb128_canonical': 'ReadVarlengthLEB128Canonical',
          'ebml': 'ReadVarlengthEBML', 'vlq': 'ReadVarlengthVLQ',
          'zigzag': 'ReadVarlengthZigZag', 'leb128_signed': 'ReadVarlengthSLEB128',
        };
        readExpr = `decoder.${methodMap[varlengthEncoding] || 'ReadVarlengthLEB128'}()`;
        break;
      }
      default:
        throw new Error(`field_id_delta unsupported field type '${field.type}'`);
    }
    lines.push(`${indent}${deltaVar}, err := ${readExpr}`);
    lines.push(`${indent}if err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name || 'field_id_delta'}: %w", err)`);
    lines.push(`${indent}}`);
    lines.push(`${indent}__fieldIdAcc, err = runtime.AddFieldIDDelta(__fieldIdAcc, uint64(${deltaVar}), ${fieldIdBits(field)})`);
    lines.push(`${indent}if err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name || 'field_id_delta'}: %w", err)`);
    lines.push(`${indent}}`);
    lines.push(`${indent}result.${fieldName} = ${goType}(__fieldIdAcc)`);
    lines.push(``);
    return lines;
  }

  // Type references resolve here, leaving the switch exhaustive over keywords.
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    // Check if this is a string type alias — inline decoding
    if (schema && isStringTypeAlias(fieldType, schema)) {
      const typeDef = schema.types[fieldType] as any;
      const syntheticField = { name: field.name, ...typeDef };
      lines.push(...generateDecodeString(syntheticField, fieldName, varName, endianness, indent, schema, parentTypeName));
      return lines;
    }
    // Special case: type reference to a standalone discriminated_union with a
    // FIELD-based discriminator. The DU's own decodeWithDecoder can't run (it
    // has no access to the parent's tag), so TS/Rust inline the dispatch at
    // the call site. We do the same — match the previously-decoded sibling
    // discriminator field against each variant's `when` and call the right
    // variant's decoder directly. The result (`*Foo`) auto-satisfies the
    // union interface, so we assign it directly without dereferencing.
    if (schema) {
      const refTypeDef = schema.types[fieldType] as any;
      if (
        refTypeDef &&
        refTypeDef.type === "discriminated_union" &&
        refTypeDef.discriminator?.field
      ) {
        lines.push(...generateDecodeInlineDiscriminatedUnion(
          { ...refTypeDef, name: field.name },
          fieldName, varName, endianness, runtimeEndianness, indent, schema, parentTypeName,
          toGoTypeName(fieldType),
        ));
        return lines;
      }
    }
    // Type reference - nested struct. A named discriminated_union (peek
    // discriminator) decodes to its interface value, not a pointer.
    const returnsInterface = (schema?.types[fieldType] as any)?.type === "discriminated_union";
    const keepsPointer = returnsInterface || goFieldIsPointer(parentTypeName, field, schema);
    lines.push(...generateDecodeNestedStruct(field, fieldName, varName, indent, keepsPointer));
    return lines; // Early return - nested struct handling includes assignment
  }

  switch (fieldType) {
    case "uint8":
      lines.push(`${indent}${varName}, err := decoder.ReadUint8()`);
      break;

    case "uint16":
      lines.push(`${indent}${varName}, err := decoder.ReadUint16(runtime.${runtimeEndianness})`);
      break;

    case "uint32":
      lines.push(`${indent}${varName}, err := decoder.ReadUint32(runtime.${runtimeEndianness})`);
      break;

    case "uint64":
      lines.push(`${indent}${varName}, err := decoder.ReadUint64(runtime.${runtimeEndianness})`);
      break;

    case "int8":
      lines.push(`${indent}${varName}, err := decoder.ReadInt8()`);
      break;

    case "int16":
      lines.push(`${indent}${varName}, err := decoder.ReadInt16(runtime.${runtimeEndianness})`);
      break;

    case "int32":
      lines.push(`${indent}${varName}, err := decoder.ReadInt32(runtime.${runtimeEndianness})`);
      break;

    case "int64":
      lines.push(`${indent}${varName}, err := decoder.ReadInt64(runtime.${runtimeEndianness})`);
      break;

    case "float32":
      lines.push(`${indent}${varName}, err := decoder.ReadFloat32(runtime.${runtimeEndianness})`);
      break;

    case "float64":
      lines.push(`${indent}${varName}, err := decoder.ReadFloat64(runtime.${runtimeEndianness})`);
      break;

    case "bit": {
      // Bitfield - read individual bits
      const bitSize = (field as any).size || 1;
      const goType = mapFieldToGoType(field);
      lines.push(`${indent}${varName}Bits, err := decoder.ReadBits(${bitSize})`);
      lines.push(`${indent}if err != nil {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name || 'bit value'}: %w", err)`);
      lines.push(`${indent}}`);
      lines.push(`${indent}${varName} := ${goType}(${varName}Bits)`);
      if (fieldName) {
        lines.push(`${indent}result.${fieldName} = ${varName}`);
        lines.push(``);
      }
      return lines;
    }

    case "int": {
      // Signed int bitfield
      const bitSize = (field as any).size;
      const goType = mapFieldToGoType(field);
      lines.push(`${indent}${varName}Bits, err := decoder.ReadSignedBits(${bitSize})`);
      lines.push(`${indent}if err != nil {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name || 'int value'}: %w", err)`);
      lines.push(`${indent}}`);
      lines.push(`${indent}${varName} := ${goType}(${varName}Bits)`);
      if (fieldName) {
        lines.push(`${indent}result.${fieldName} = ${varName}`);
        lines.push(``);
      }
      return lines;
    }

    case "bitfield": {
      // Bitfield container - decode nested fields using ReadBits
      const bitfieldSubFields = (field as any).fields || [];
      for (const subField of bitfieldSubFields) {
        const subFieldName = toGoFieldName(subField.name);
        const goType = subField.size <= 8 ? "uint8" :
                       subField.size <= 16 ? "uint16" :
                       subField.size <= 32 ? "uint32" : "uint64";
        lines.push(`${indent}${varName}_${subFieldName}, err := decoder.ReadBits(${subField.size})`);
        lines.push(`${indent}if err != nil {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name}.${subField.name}: %w", err)`);
        lines.push(`${indent}}`);
        lines.push(`${indent}result.${fieldName}.${subFieldName} = ${goType}(${varName}_${subFieldName})`);
      }
      lines.push(``);
      return lines;
    }

    case "varlength": {
      // Variable-length integer - use encoding-specific method
      const varlengthEncoding = (field as any).encoding || "der";
      const methodMap: { [key: string]: string } = {
        'der': 'ReadVarlengthDER',
        'leb128': 'ReadVarlengthLEB128',
        'leb128_canonical': 'ReadVarlengthLEB128Canonical',
        'ebml': 'ReadVarlengthEBML',
        'vlq': 'ReadVarlengthVLQ',
        'zigzag': 'ReadVarlengthZigZag',
        'leb128_signed': 'ReadVarlengthSLEB128'
      };
      const method = methodMap[varlengthEncoding] || 'ReadVarlengthDER';
      lines.push(`${indent}${varName}, err := decoder.${method}()`);
      lines.push(`${indent}if err != nil {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name || 'varlength value'}: %w", err)`);
      lines.push(`${indent}}`);
      if (fieldName) {
        lines.push(`${indent}result.${fieldName} = ${varName}`);
        lines.push(``);
      }
      return lines;
    }

    case "bool": {
      lines.push(`${indent}${varName}Raw, err := decoder.ReadUint8()`);
      lines.push(`${indent}if err != nil {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name || 'bool value'}: %w", err)`);
      lines.push(`${indent}}`);
      lines.push(`${indent}${varName} := ${varName}Raw != 0`);
      if (fieldName) {
        lines.push(`${indent}result.${fieldName} = ${varName}`);
        lines.push(``);
      }
      return lines;
    }

    case "bytes":
      // Delegate to array decoding with synthetic array<uint8> field
      lines.push(...generateDecodeArray({ ...field, type: "array", items: { type: "uint8" } } as any, fieldName, varName, endianness, runtimeEndianness, indent, schema, parentTypeName));
      return lines;

    case "string":
      lines.push(...generateDecodeString(field as any, fieldName, varName, endianness, indent, schema, parentTypeName));
      return lines; // Early return - string handling includes assignment

    case "array":
      lines.push(...generateDecodeArray(field as any, fieldName, varName, endianness, runtimeEndianness, indent, schema, parentTypeName));
      return lines; // Early return - array handling includes assignment

    case "choice":
      lines.push(...generateDecodeInlineChoice(field as any, fieldName, varName, endianness, runtimeEndianness, indent, schema, parentTypeName));
      return lines; // Early return - choice handling includes assignment

    case "discriminated_union":
      lines.push(...generateDecodeInlineDiscriminatedUnion(field as any, fieldName, varName, endianness, runtimeEndianness, indent, schema, parentTypeName));
      return lines; // Early return - union handling includes assignment

    case "back_reference":
      if (fieldName) {
        // A block of its own, as a struct may hold several back references
        lines.push(`${indent}{`, ...generateDecodeBackReference(field as any, fieldName, varName, endianness, runtimeEndianness, indent + "\t", schema, parentTypeName), `${indent}}`);
      } else {
        lines.push(...generateDecodeBackReference(field as any, fieldName, varName, endianness, runtimeEndianness, indent, schema, parentTypeName));
      }
      return lines; // Early return - back reference handling includes assignment

    case "compressed":
      lines.push(...generateDecodeCompressed(field, fieldName, varName, runtimeEndianness, indent, schema, parentTypeName));
      return lines; // Early return - compressed handling includes assignment

    case "optional":
    case "padding":
      // Unwrapped by generateDecodeField before it delegates here (presence
      // indicator + synthetic value field, and alignment skip respectively).
      throw new Error(
        `generateDecodeFieldImpl: '${fieldType}' must be unwrapped by generateDecodeField before reaching the field decoder`,
      );

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Go field decoding");
  }

  // Error handling (for primitives)
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name || 'value'}: %w", err)`);
  lines.push(`${indent}}`);

  // Assign to result (for primitives)
  if (fieldName) {
    lines.push(`${indent}result.${fieldName} = ${varName}`);
    lines.push(``);
  }

  return lines;
}

/**
 * Generates decoding code for optional field
 */
function generateDecodeOptional(field: any, fieldName: string, varName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema, parentTypeName?: string): string[] {
  const lines: string[] = [];
  const presenceType = field.presence_type || "uint8";
  const presenceVar = `${varName}Present`;

  // Read presence indicator
  if (presenceType === "uint8") {
    lines.push(`${indent}${presenceVar}, err := decoder.ReadUint8()`);
  } else {
    lines.push(`${indent}${presenceVar}, err := decoder.ReadBit()`);
  }

  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name} presence: %w", err)`);
  lines.push(`${indent}}`);

  lines.push(`${indent}if ${presenceVar} == 1 {`);

  // Read value
  const valueType = field.value_type;
  let valueField: Field;
  if (typeof valueType === "object") {
    // Inline type object — spread all properties
    valueField = { name: "", ...valueType };
  } else if (schema && isStringTypeAlias(valueType, schema)) {
    // String type alias — inline the string decoding config
    const typeDef = schema.types[valueType] as any;
    valueField = { name: "", ...typeDef };
  } else {
    valueField = { name: "", type: valueType };
  }
  const valueVar = `${varName}Value`;
  // Use field-level endianness from inline object if available
  const valueEndianness = (valueField as any).endianness || endianness;
  const valueRuntimeEndianness = mapEndianness(valueEndianness);
  // These are decoded into a field of `result`, so give them one that is the value itself. The
  // fields of the containing struct stay there next to it, for a length that is one of them.
  if (["array", "bytes", "choice"].includes(valueField.type)) {
    const inner = indent + "\t";
    const goType = mapFieldToGoType({ ...valueField, name: field.name }, parentTypeName, schema);
    const container = parentTypeName ? toGoTypeName(parentTypeName) : undefined;
    lines.push(
      `${inner}${valueVar}, err := func() (${goType}, error) {`,
      ...(container
        ? [`${inner}\tresult := struct {`, `${inner}\t\t*${container}`, `${inner}\t\tValue_ ${goType}`, `${inner}\t}{result, nil}`]
        : [`${inner}\tvar result struct{ Value_ ${goType} }`]),
      ...generateDecodeFieldImpl({ ...valueField, name: field.name }, "Value_", valueVar, valueEndianness, valueRuntimeEndianness, inner + "\t", schema, parentTypeName),
      `${inner}\treturn result.Value_, nil`,
      `${inner}}()`,
      `${inner}if err != nil {`,
      `${inner}\treturn nil, err`,
      `${inner}}`,
    );
    lines.push(`${indent}\tresult.${fieldName} = &${valueVar}`);
  } else {
    const innerLines = generateDecodeFieldImpl(valueField, "", valueVar, valueEndianness, valueRuntimeEndianness, indent + "\t", schema);
    lines.push(...innerLines);

    // Assign to result - type references return pointers, primitives need address-of
    // Inline objects and string aliases are never type refs — they decode to primitives
    const isTypeRef = typeof valueType === "string"
      && !isBuiltinFieldType(valueType)
      && !(schema && isStringTypeAlias(valueType, schema));
    // A union decodes to its interface value
    const isUnion = isTypeRef && (schema?.types[valueType] as any)?.type === "discriminated_union";
    if (isTypeRef && !isUnion) {
      // Type reference decode returns pointer, assign directly
      lines.push(`${indent}\tresult.${fieldName} = ${valueVar}`);
    } else {
      // Primitive or interface value, take address
      lines.push(`${indent}\tresult.${fieldName} = &${valueVar}`);
    }
  }

  lines.push(`${indent}}`);
  lines.push(``);

  return lines;
}

/**
 * Generates decoding code for string field
 */
function generateDecodeString(field: any, fieldName: string, varName: string, endianness: string, indent: string, schema?: BinarySchema, parentTypeName?: string): string[] {
  const { kind, encoding = "utf8" } = field;
  const lines: string[] = [];
  const how = `"${encoding}", runtime.${mapEndianness(field.endianness || endianness)}`;
  const lengthVar = `${varName}Length`;
  const checkError = (what: string) => [
    `${indent}if err != nil {`,
    `${indent}\treturn nil, fmt.Errorf("failed to decode ${what}: %w", err)`,
    `${indent}}`,
  ];
  let read: string;
  switch (kind) {
    case "length_prefixed":
      lines.push(`${indent}${lengthVar}, err := ${goLengthPrefixReadCall(field, mapEndianness(endianness))}`, ...checkError(`${field.name} length`));
      read = `ReadText(int(${lengthVar}), ${how})`;
      break;
    case "null_terminated":
      read = `ReadTerminatedText(${how})`;
      break;
    case "fixed":
      read = `ReadPaddedText(${field.length || 0}, ${how})`;
      break;
    // Another field, read before this one, holds the length
    case "field_referenced": {
      const { check, length } = goReferencedLength(field.length_field, parentTypeName, schema!, indent);
      lines.push(...check, `${indent}${lengthVar}, err := decoder.CheckItemCount(${length}, 8)`, ...checkError(`${field.name} length`));
      read = `ReadText(${lengthVar}, ${how})`;
      break;
    }
    default:
      throw new Error(`Unknown string kind: ${kind}`);
  }
  // Without a field, for an array item, the text goes into the variable itself
  const textVar = fieldName ? `${varName}Text` : varName;
  lines.push(`${indent}${textVar}, err := decoder.${read}`, ...checkError(field.name));
  if (fieldName) lines.push(`${indent}result.${fieldName} = ${textVar}`);
  lines.push(``);
  return lines;
}

/**
 * Opens the decode loop of an array whose item count comes from the input. The
 * count is checked against the input left before the slice is allocated. Items
 * that may take no input have no such bound, so the slice then grows with the
 * items and the caller appends to it instead of assigning by index.
 *
 * @param slice - assignment target including its operator, e.g. `result.X =`
 * @param count - the count as a `runtime.Int`
 */
function goCountedLoop(options: {
  slice: string; itemType: string; count: string; minItemBits: number;
  varPrefix: string; indexVar: string; what: string; indent: string;
}): string[] {
  const { slice, itemType, count, minItemBits, varPrefix, indexVar, what, indent } = options;
  const countVar = `${varPrefix}_n`;
  const cursorVar = `${varPrefix}_cursor`;
  const lines = [
    `${indent}${countVar}, err := decoder.CheckItemCount(${count}, ${minItemBits})`,
    `${indent}if err != nil {`,
    `${indent}\treturn nil, fmt.Errorf("failed to decode ${what} count: %w", err)`,
    `${indent}}`,
  ];
  if (minItemBits > 0) {
    lines.push(`${indent}${slice} make([]${itemType}, ${countVar})`);
    lines.push(`${indent}for ${indexVar} := 0; ${indexVar} < ${countVar}; ${indexVar}++ {`);
  } else {
    lines.push(`${indent}${slice} make([]${itemType}, 0, decoder.ItemCapacity(${countVar}))`);
    lines.push(`${indent}${cursorVar} := -1`);
    lines.push(`${indent}for ${indexVar} := 0; ${indexVar} < ${countVar}; ${indexVar}++ {`);
    lines.push(...goNextItem(cursorVar, what, indent + "\t"));
  }
  return lines;
}

/** The per-item check of a loop whose items may take no input (see NextItem in the runtime). */
function goNextItem(cursorVar: string, what: string, indent: string): string[] {
  return [
    `${indent}if err := decoder.NextItem(&${cursorVar}); err != nil {`,
    `${indent}\treturn nil, fmt.Errorf("failed to decode ${what}: %w", err)`,
    `${indent}}`,
  ];
}

/**
 * Generates decoding code for array field
 */
function generateDecodeArray(field: any, fieldName: string, varName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema, parentTypeName?: string): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const items = field.items;

  if (!items) {
    throw new Error(`Array field ${field.name} missing items definition`);
  }

  // For choice arrays, use the unique interface name
  let itemType: string;
  if (items.type === "choice" && parentTypeName) {
    itemType = `${parentTypeName}_${toGoFieldName(field.name)}_Choice`;
  } else {
    itemType = mapFieldToGoType(items, parentTypeName, schema);
  }

  // Delta transform: loop-local i64 running accumulator. Each wire value is a
  // delta; the decoded element is the running sum (absolute). The validator
  // restricts delta to numeric/varlength items, so this never collides with the
  // nested-array / choice paths below.
  const isDeltaTransform = (field as any).transform === "delta";
  const deltaRunVar = `${varName}_deltaRun`;
  if (isDeltaTransform) {
    lines.push(`${indent}var ${deltaRunVar} int64 = 0`);
  }

  const minItemBits = schema ? minArrayItemBits(field, schema) : 0;
  const countedLoop = (count: string): string[] => goCountedLoop({
    slice: `result.${fieldName} =`, itemType, count, minItemBits,
    varPrefix: varName, indexVar: "i", what: field.name, indent,
  });
  // Whether the loop assigns by index into a slice of the final size, or appends.
  const assignsByIndex = kind === "fixed" || (minItemBits > 0 &&
    ["length_prefixed", "length_prefixed_items", "field_referenced", "computed_count", "packed_count"].includes(kind));
  // Loops that run until a terminator would never end on items that take no input.
  const guardsProgress = minItemBits === 0 &&
    ["null_terminated", "variant_terminated", "signature_terminated", "eof_terminated"].includes(kind);
  const cursorVar = `${varName}_cursor`;
  const declareCursor = guardsProgress ? [`${indent}${cursorVar} := -1`] : [];
  const checkProgress = guardsProgress ? goNextItem(cursorVar, field.name, indent + "\t") : [];

  const frameVar = `${varName}Frame`;
  const leaveFrameAt = (at: string): string[] => [
    `${at}if err := decoder.LeaveFrame(&${frameVar}); err != nil {`,
    `${at}\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`,
    `${at}}`,
  ];
  // The end of the loop over the items, and of the frame around one or all of them.
  const endLoop = [
    ...(kind === "length_prefixed_items" ? leaveFrameAt(indent + "\t") : []),
    `${indent}}`,
    ...(kind === "byte_length_prefixed" ? leaveFrameAt(indent) : []),
  ];

  // Read length prefix for length_prefixed arrays
  if (kind === "length_prefixed" || kind === "length_prefixed_items") {
    // Per-field length var (varName is unique per field): two length-prefixed
    // arrays in one struct would otherwise both emit `length, err :=` and the
    // second fails to compile ("no new variables on left side of :=").
    const lengthVar = `${varName}_length`;
    lines.push(`${indent}${lengthVar}, err := ${goLengthPrefixReadCall(field, runtimeEndianness)}`);
    lines.push(`${indent}if err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name} length: %w", err)`);
    lines.push(`${indent}}`);
    lines.push(...countedLoop(`runtime.UintOf(uint64(${lengthVar}))`));

    // An item of length_prefixed_items has to take exactly the bytes its prefix says.
    if (kind === "length_prefixed_items") {
      lines.push(`${indent}\t${varName}FramedLength, err := ${goLengthPrefixReadCall({ length_type: field.item_length_type }, runtimeEndianness)}`);
      lines.push(`${indent}\tif err != nil {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode item length of ${field.name}: %w", err)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\t${frameVar}, err := decoder.EnterFrame(uint64(${varName}FramedLength))`);
      lines.push(`${indent}\tif err != nil {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode item of ${field.name}: %w", err)`);
      lines.push(`${indent}\t}`);
    }
  } else if (kind === "field_referenced") {
    // Length is stored in another field - may be local or in context
    const lengthField = (field as any).length_field;

    // Check if this field exists in the current type
    // For dotted paths like "header.content_size", check if the first part ("header") is local
    let fieldIsLocal = true;
    if (parentTypeName && schema) {
      const localFields = getTypeFieldNames(parentTypeName, schema);
      const firstPart = lengthField.split('.')[0];
      fieldIsLocal = localFields.has(firstPart);
    }

    if (rootPath(lengthField) !== undefined) {
      lines.push(...countedLoop(goReferencedLength(lengthField, parentTypeName, schema!, indent).length));
    } else if (fieldIsLocal) {
      const { check, length } = goReferencedLength(lengthField, parentTypeName, schema!, indent);
      lines.push(...check, ...countedLoop(length));
    } else {
      // Field is in parent context - look it up from ctx
      lines.push(`${indent}// Length field "${lengthField}" is from parent context`);
      lines.push(`${indent}var ${varName}Length runtime.Int`);
      lines.push(`${indent}if ctx != nil {`);
      lines.push(`${indent}\tif v, ok := ctx["${lengthField}"]; ok {`);
      lines.push(`${indent}\t\tswitch vv := v.(type) {`);
      for (const type of ["int", "int8", "int16", "int32", "int64"]) {
        lines.push(`${indent}\t\tcase ${type}:`, `${indent}\t\t\t${varName}Length = runtime.IntOf(int64(vv))`);
      }
      for (const type of ["uint8", "uint16", "uint32", "uint64"]) {
        lines.push(`${indent}\t\tcase ${type}:`, `${indent}\t\t\t${varName}Length = runtime.UintOf(uint64(vv))`);
      }
      lines.push(`${indent}\t\tdefault:`);
      lines.push(`${indent}\t\t\treturn nil, runtime.NewErrorf(runtime.ErrorSchemaMismatch, "context field '${lengthField}' has unexpected type: %T", v)`);
      lines.push(`${indent}\t\t}`);
      lines.push(`${indent}\t} else {`);
      lines.push(`${indent}\t\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "context missing required field '${lengthField}'")`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}} else {`);
      lines.push(`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "context required but not provided for field_referenced array '${field.name}'")`);
      lines.push(`${indent}}`);
      lines.push(...countedLoop(`${varName}Length`));
    }
  } else if (kind === "computed_count") {
    // Length is computed from an expression using other fields
    const countExpr = (field as any).count_expr || "0";
    const countVarName = `${varName}Count`;

    lines.push(`${indent}// Computed count expression: ${countExpr}`);
    lines.push(...goCount(countVarName, countExpr, "result", structFields(parentTypeName, schema), schema!, parentTypeName, indent));
    lines.push(...countedLoop(`runtime.IntOf(int64(${countVarName}))`));
  } else if (kind === "packed_count") {
    // Thrift packed collection header: high nibble is the count (low nibble is
    // the element type tag, ignored on decode); 0xF high nibble escapes to a
    // following unsigned LEB128 count.
    const headerVar = `${varName}Header`;
    const countVar = `${varName}Count`;
    lines.push(`${indent}// Thrift packed collection header (count<<4 | type_tag, 0xF escape)`);
    lines.push(`${indent}${headerVar}, err := decoder.ReadUint8()`);
    lines.push(`${indent}if err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name} packed header: %w", err)`);
    lines.push(`${indent}}`);
    lines.push(`${indent}${countVar} := uint64((${headerVar} >> 4) & 0x0F)`);
    lines.push(`${indent}if ${countVar} == 0x0F {`);
    lines.push(`${indent}\t${countVar}Escaped, err := decoder.ReadVarlengthLEB128()`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode ${field.name} packed count: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\t${countVar} = ${countVar}Escaped`);
    lines.push(`${indent}}`);
    lines.push(...countedLoop(`runtime.UintOf(${countVar})`));
  } else if (kind === "byte_length_prefixed") {
    // The byte length bounds the items: decode them in a frame of that size.
    const byteLengthVar = `${varName}ByteLength`;
    lines.push(`${indent}${byteLengthVar}, err := ${goLengthPrefixReadCall(field, runtimeEndianness)}`);
    lines.push(`${indent}if err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name} byte length: %w", err)`);
    lines.push(`${indent}}`);
    lines.push(`${indent}${frameVar}, err := decoder.EnterFrame(uint64(${byteLengthVar}))`);
    lines.push(`${indent}if err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
    lines.push(`${indent}}`);
    lines.push(`${indent}result.${fieldName} = []${itemType}{}`);
    lines.push(`${indent}for {`);
    lines.push(`${indent}\tmore, err := decoder.NextInFrame(&${frameVar})`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\tif !more {`);
    lines.push(`${indent}\t\tbreak`);
    lines.push(`${indent}\t}`);
  } else if (kind === "fixed") {
    const length = field.length || 0;
    lines.push(`${indent}result.${fieldName} = make([]${itemType}, ${length})`);
    lines.push(`${indent}for i := 0; i < ${length}; i++ {`);
  } else if (kind === "null_terminated") {
    // Use a labeled loop so we can break out of switch statements inside
    const loopLabel = `${varName}Loop`;
    lines.push(`${indent}result.${fieldName} = []${itemType}{}`);
    lines.push(...declareCursor);
    lines.push(`${indent}${loopLabel}:`);
    lines.push(`${indent}for {`);
    lines.push(...checkProgress);
    // Check for null terminator (0x00) before decoding each item
    // This applies when items are length-prefixed types (like DNS labels)
    lines.push(`${indent}\t// Peek for null terminator`);
    lines.push(`${indent}\tpeekByte, err := decoder.PeekUint8()`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to peek for null terminator: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\tif peekByte == 0 {`);
    lines.push(`${indent}\t\t// Consume the null terminator and exit loop`);
    lines.push(`${indent}\t\t_, _ = decoder.ReadUint8()`);
    lines.push(`${indent}\t\tbreak ${loopLabel}`);
    lines.push(`${indent}\t}`);
  } else if (kind === "variant_terminated") {
    // For variant-terminated arrays, read items until a terminal variant is encountered
    // Unlike null_terminated, we don't peek - we just decode and check after
    const loopLabel = `${varName}Loop`;
    lines.push(`${indent}result.${fieldName} = []${itemType}{}`);
    lines.push(...declareCursor);
    lines.push(`${indent}${loopLabel}:`);
    lines.push(`${indent}for {`);
    lines.push(...checkProgress);
    // Fall through to decode item - terminal variant check happens after decode
  } else if (kind === "signature_terminated") {
    // For signature-terminated arrays, peek ahead to check for terminator value
    const terminatorValue = (field as any).terminator_value;
    const terminatorType = (field as any).terminator_type || "uint8";
    const terminatorEndianness = (field as any).terminator_endianness || endianness;

    if (terminatorValue === undefined) {
      throw new Error(`signature_terminated array '${field.name}' requires terminator_value`);
    }

    const loopLabel = `${varName}Loop`;
    lines.push(`${indent}result.${fieldName} = []${itemType}{}`);
    lines.push(...declareCursor);
    lines.push(`${indent}${loopLabel}:`);
    lines.push(`${indent}for {`);
    lines.push(...checkProgress);
    lines.push(`${indent}\t// Peek ahead to check for terminator signature`);

    const runtimeTerminatorEndianness = mapEndianness(terminatorEndianness);
    switch (terminatorType) {
      case "uint8":
        lines.push(`${indent}\tsignature, err := decoder.PeekUint8()`);
        break;
      case "uint16":
        lines.push(`${indent}\tsignature, err := decoder.PeekUint16(runtime.${runtimeTerminatorEndianness})`);
        break;
      case "uint32":
        lines.push(`${indent}\tsignature, err := decoder.PeekUint32(runtime.${runtimeTerminatorEndianness})`);
        break;
      case "uint64":
        lines.push(`${indent}\tsignature, err := decoder.PeekUint64(runtime.${runtimeTerminatorEndianness})`);
        break;
      default:
        lines.push(`${indent}\tsignature, err := decoder.PeekUint8()`);
    }
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to peek for terminator: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\tif signature == ${terminatorValue} {`);
    lines.push(`${indent}\t\tbreak ${loopLabel}`);
    lines.push(`${indent}\t}`);
    // Fall through to decode item
  } else if (kind === "eof_terminated") {
    // Read items until end of stream
    lines.push(`${indent}result.${fieldName} = []${itemType}{}`);
    lines.push(...declareCursor);
    lines.push(`${indent}for decoder.Position() < decoder.Len() {`);
    lines.push(...checkProgress);
    // Fall through to decode item
  } else {
    throw new Error(`Unknown array kind: ${kind}`);
  }

  // Decode item
  const itemVar = `${varName}Item`;

  // An item that is an array itself, or optional, is decoded like a field of a
  // struct with just that field.
  if (items.type === "array" || items.type === "bytes" || items.type === "optional") {
    const rowVar = `${varName}Row`;
    const rowType = mapFieldToGoType(items, undefined, schema);
    lines.push(`${indent}\t${rowVar}, err := func() (${rowType}, error) {`);
    lines.push(`${indent}\t\tvar result struct{ Items ${rowType} }`);
    const row = { ...items, name: `${field.name}_row` };
    lines.push(...(items.type === "optional"
      ? generateDecodeOptional(row, "Items", rowVar, endianness, runtimeEndianness, indent + "\t\t", schema)
      : generateDecodeFieldImpl(row, "Items", rowVar, endianness, runtimeEndianness, indent + "\t\t", schema)));
    lines.push(`${indent}\t\treturn result.Items, nil`);
    lines.push(`${indent}\t}()`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, err`);
    lines.push(`${indent}\t}`);
    lines.push(assignsByIndex
      ? `${indent}\tresult.${fieldName}[i] = ${rowVar}`
      : `${indent}\tresult.${fieldName} = append(result.${fieldName}, ${rowVar})`);
    lines.push(...endLoop);
    lines.push(``);
    return lines;
  }

  // Handle choice type items specially - generate inline switch
  if (items.type === "choice") {
    const choices = items.choices || [];
    const globalEndianness = schema?.config?.endianness || "big_endian";

    // Auto-detect discriminator type from first choice
    let discriminatorType = "uint8";
    let discriminatorEndianness = globalEndianness;

    if (choices.length > 0 && schema) {
      const firstChoiceType = schema.types[choices[0].type];
      if (firstChoiceType && 'sequence' in firstChoiceType && firstChoiceType.sequence.length > 0) {
        const firstField = firstChoiceType.sequence[0];
        discriminatorType = firstField.type;
        discriminatorEndianness = (firstField as any).endianness || globalEndianness;
      }
    }

    const discRuntimeEndianness = mapEndianness(discriminatorEndianness);

    // Generate peek for discriminator
    switch (discriminatorType) {
      case "uint8":
        lines.push(`${indent}\tdiscriminator, err := decoder.PeekUint8()`);
        break;
      case "uint16":
        lines.push(`${indent}\tdiscriminator, err := decoder.PeekUint16(runtime.${discRuntimeEndianness})`);
        break;
      case "uint32":
        lines.push(`${indent}\tdiscriminator, err := decoder.PeekUint32(runtime.${discRuntimeEndianness})`);
        break;
      default:
        lines.push(`${indent}\tdiscriminator, err := decoder.PeekUint8()`);
    }

    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to peek choice discriminator: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(``);

    // Declare the item variable with the unique interface type
    const choiceInterfaceName = parentTypeName ? `${parentTypeName}_${toGoFieldName(field.name)}_Choice` : "Choice";
    lines.push(`${indent}\tvar ${itemVar} ${choiceInterfaceName}`);
    lines.push(`${indent}\tswitch discriminator {`);

    // Generate case for each choice
    for (const choice of choices) {
      // Get the discriminator value from the choice type's first field const
      let discriminatorValue: number | bigint = 0;
      if (schema) {
        const choiceTypeDef = schema.types[choice.type];
        if (choiceTypeDef && 'sequence' in choiceTypeDef && choiceTypeDef.sequence.length > 0) {
          const firstField = choiceTypeDef.sequence[0];
          if ('const' in firstField && firstField.const !== undefined) {
            discriminatorValue = firstField.const;
          }
        }
      }

      lines.push(`${indent}\tcase ${discriminatorValue}:`);
      lines.push(`${indent}\t\tresult, err := decode${choice.type}WithDecoder(decoder)`);
      lines.push(`${indent}\t\tif err != nil {`);
      lines.push(`${indent}\t\t\treturn nil, err`);
      lines.push(`${indent}\t\t}`);
      lines.push(`${indent}\t\t${itemVar} = result`);
    }

    lines.push(`${indent}\tdefault:`);
    lines.push(`${indent}\t\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown choice discriminator value: %d", discriminator)`);
    lines.push(`${indent}\t}`);

    // Assign to array (interface returned directly, no dereference needed)
    if (assignsByIndex) {
      lines.push(`${indent}\tresult.${fieldName}[i] = ${itemVar}`);
    } else {
      lines.push(`${indent}\tresult.${fieldName} = append(result.${fieldName}, ${itemVar})`);
    }
    lines.push(...endLoop);

    lines.push(``);
    return lines;
  }

  const itemField: Field = {
    name: "",
    type: items.type,
    ...(items as any)
  };
  const innerLines = generateDecodeFieldImpl(itemField, "", itemVar, endianness, runtimeEndianness, indent + "\t", schema, parentTypeName);
  lines.push(...innerLines);

  // Determine if item is a struct type (decode returns pointer, need to dereference)
  // Note: discriminated_union returns an interface, not a pointer, so don't dereference
  // Also check if the item type references a discriminated_union in the schema
  const isDiscriminatedUnionTypeRef = (schema?.types[items.type] as any)?.type === "discriminated_union";
  const isStringAlias = schema && typeof items.type === "string" && isStringTypeAlias(items.type, schema);
  const isStructItem = items.type === "back_reference"
    ? (schema?.types[items.target_type] as any)?.type !== "discriminated_union"
    : !isBuiltinFieldType(items.type) && !isDiscriminatedUnionTypeRef && !isStringAlias;
  let itemValue = isStructItem ? `*${itemVar}` : itemVar;

  // Delta transform: the decoded value is a delta; reconstruct the absolute via
  // a running i64 sum, then cast back to the item's Go type.
  if (isDeltaTransform) {
    lines.push(`${indent}\t${deltaRunVar} += int64(${itemVar})`);
    itemValue = `${itemType}(${deltaRunVar})`;
  }

  // Assign to array
  if (assignsByIndex) {
    lines.push(`${indent}\tresult.${fieldName}[i] = ${itemValue}`);
    lines.push(...endLoop);
  } else if (kind === "null_terminated" || kind === "variant_terminated") {
    lines.push(`${indent}\tresult.${fieldName} = append(result.${fieldName}, ${itemValue})`);

    // Check for terminal_variants - if this item matches a terminal variant, break the loop
    const terminalVariants = (field as any).terminal_variants;
    if (terminalVariants && Array.isArray(terminalVariants) && terminalVariants.length > 0) {
      const loopLabel = `${varName}Loop`;
      lines.push(`${indent}\t// Check if item is a terminal variant`);
      lines.push(`${indent}\tswitch ${itemVar}.(type) {`);
      for (const terminalVariant of terminalVariants) {
        const goTypeName = toGoTypeName(terminalVariant);
        lines.push(`${indent}\tcase *${goTypeName}:`);
        lines.push(`${indent}\t\tbreak ${loopLabel} // Terminal variant - exit loop`);
      }
      lines.push(`${indent}\t}`);
    }
    lines.push(`${indent}}`);
  } else {
    lines.push(`${indent}\tresult.${fieldName} = append(result.${fieldName}, ${itemValue})`);
    lines.push(...endLoop);
  }

  lines.push(``);

  return lines;
}

/**
 * Generates decoding code for nested struct
 */
function generateDecodeNestedStruct(field: Field, fieldName: string, varName: string, indent: string, keepsPointer: boolean = false): string[] {
  const lines: string[] = [];
  const typeName = toGoTypeName(field.type);

  lines.push(`${indent}${varName}, err := decode${typeName}WithDecoder(decoder)`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name || 'nested struct'}: %w", err)`);
  lines.push(`${indent}}`);
  // Only assign to result if fieldName is provided (not when decoding array items)
  if (fieldName) {
    lines.push(`${indent}result.${fieldName} = ${keepsPointer ? "" : "*"}${varName}`);
    lines.push(``);
  }

  return lines;
}

/**
 * Check if a type is a primitive type (not a struct/interface)
 */
function isPrimitiveType(typeName: string): boolean {
  const primitives = [
    "bool", "uint8", "uint16", "uint32", "uint64",
    "int8", "int16", "int32", "int64",
    "float32", "float64", "string", "bytes"
  ];
  return primitives.includes(typeName);
}

/**
 * Check if a named type is a string type alias (type: "string", not a sequence struct).
 * Returns false if the type is used as a discriminated union variant (needs struct with methods).
 */
export function isStringTypeAlias(typeName: string, schema: BinarySchema): boolean {
  const typeDef = schema.types[typeName] as any;
  if (!typeDef || ('sequence' in typeDef) || typeDef.type !== 'string') {
    return false;
  }
  // Check if this type is used as a discriminated union variant — those need structs
  for (const [, otherTypeDef] of Object.entries(schema.types)) {
    const otherAny = otherTypeDef as any;
    // Check top-level discriminated unions
    if (otherAny.variants && Array.isArray(otherAny.variants)) {
      for (const variant of otherAny.variants) {
        if (variant.type === typeName) return false;
      }
    }
    if (otherAny.items?.variants?.some((variant: any) => variant.type === typeName)) return false;
    // Check inline discriminated unions in sequence fields
    if (otherAny.sequence) {
      for (const field of otherAny.sequence) {
        if (field.type === 'discriminated_union' && field.variants) {
          for (const variant of field.variants) {
            if (variant.type === typeName) return false;
          }
        }
        // Check the unions in arrays
        if (field.type === 'array' && field.items?.type === 'discriminated_union') {
          for (const variant of field.items.variants) {
            if (variant.type === typeName) return false;
          }
        }
      }
    }
  }
  return true;
}

/**
 * Get the size in bytes of a primitive type
 */
function getPrimitiveSize(typeName: string): number {
  switch (typeName) {
    case "uint8":
    case "int8":
    case "bool":
      return 1;
    case "uint16":
    case "int16":
      return 2;
    case "uint32":
    case "int32":
    case "float32":
      return 4;
    case "uint64":
    case "int64":
    case "float64":
      return 8;
    default:
      // For string, bytes, or unknown types, return 0 (variable length)
      return 0;
  }
}

/**
 * Maps a field to its Go type
 * @param parentTypeName - Optional parent type name for generating nested type names (e.g., bitfield structs)
 */
/** The varlength writers that cannot hold every uint64 and return an error. */
const GO_FALLIBLE_VARLENGTH_WRITES: ReadonlySet<string> = new Set(["WriteVarlengthVLQ", "WriteVarlengthEBML"]);

/** Go encoder method for a varlength encoding (default DER). The signed ones take an int64, the others a uint64. */
function goVarlengthWriteMethod(encoding: string | undefined): string {
  switch (encoding || "der") {
    case "der": return "WriteVarlengthDER";
    case "leb128": case "leb128_canonical": return "WriteVarlengthLEB128";
    case "ebml": return "WriteVarlengthEBML";
    case "vlq": return "WriteVarlengthVLQ";
    case "zigzag": return "WriteVarlengthZigZag";
    case "leb128_signed": return "WriteVarlengthSLEB128";
    default: throw new Error(`Go generator: unknown varlength encoding '${encoding}'`);
  }
}

/** The Go type of the numbers in a varlength encoding. */
function goVarlengthNumberType(encoding: string | undefined): string {
  return isSignedVarlengthEncoding(encoding) ? "int64" : "uint64";
}

/** Go decoder method for an unsigned varlength encoding (default DER). */
function goVarlengthReadMethod(encoding: string | undefined): string {
  switch (encoding || "der") {
    case "leb128": return "ReadVarlengthLEB128";
    case "leb128_canonical": return "ReadVarlengthLEB128Canonical";
    case "ebml": return "ReadVarlengthEBML";
    case "vlq": return "ReadVarlengthVLQ";
    default: return "ReadVarlengthDER";
  }
}

/** Statement writing `number`, which has the type of goVarlengthNumberType. */
function goVarlengthWrite(encoding: string | undefined, number: string, indent: string): string {
  const method = goVarlengthWriteMethod(encoding);
  return GO_FALLIBLE_VARLENGTH_WRITES.has(method)
    ? `${indent}if err := encoder.${method}(${number}); err != nil { return nil, err }`
    : `${indent}encoder.${method}(${number})`;
}

/**
 * Statement writing a length prefix (an element count, or a byte length for
 * strings and bytes) of `def.length_type`: a fixed-width uint8..uint64, or a
 * varlength integer in `def.length_encoding` (default DER). `lenExpr` is an int.
 */
function goLengthPrefixWrite(def: any, lenExpr: string, runtimeEndianness: string, indent: string): string {
  return goLengthWrite(def.length_type || "uint8", def.length_encoding, lenExpr, runtimeEndianness, indent);
}

/**
 * Statement writing a length, count, size or position in the integer type that
 * carries it. The generated code returns an error when the type cannot hold the
 * value. `valueExpr` is an integer expression that is not negative.
 */
function goLengthWrite(lengthType: string, varlengthEncoding: string | undefined, valueExpr: string, runtimeEndianness: string, indent: string): string {
  const widths: Record<string, number> = { uint8: 1, uint16: 2, uint32: 4, uint64: 8 };
  if (lengthType in widths) {
    return `${indent}if err := encoder.WriteLength(uint64(${valueExpr}), ${widths[lengthType]}, runtime.${runtimeEndianness}); err != nil { return nil, err }`;
  }
  if (lengthType === "varlength") {
    return goVarlengthWrite(varlengthEncoding, `${goVarlengthNumberType(varlengthEncoding)}(${valueExpr})`, indent);
  }
  throw new Error(`Go generator: unsupported length type '${lengthType}'`);
}

/**
 * Decoder call reading a length prefix of `def.length_type` (see
 * goLengthPrefixWrite). Returns `(value, error)`; callers convert to int.
 */
function goLengthPrefixReadCall(def: any, runtimeEndianness: string): string {
  switch (def.length_type || "uint8") {
    case "uint8": return `decoder.ReadUint8()`;
    case "uint16": return `decoder.ReadUint16(runtime.${runtimeEndianness})`;
    case "uint32": return `decoder.ReadUint32(runtime.${runtimeEndianness})`;
    case "uint64": return `decoder.ReadUint64(runtime.${runtimeEndianness})`;
    case "varlength": return `decoder.${goVarlengthReadMethod(def.length_encoding)}()`;
    default: throw new Error(`Unsupported length_type: ${def.length_type}`);
  }
}

/** Go int expression for the encoded byte width of a length prefix holding `lenExpr` (an int). */
function goLengthPrefixSizeExpr(def: any, lenExpr: string): string {
  const lengthType = def.length_type || "uint8";
  if (lengthType === "varlength") {
    return goVarlengthSizeExpr(def.length_encoding || "der", `uint64(${lenExpr})`);
  }
  return `${fixedWidthOf(lengthType)}`;
}

/**
 * Returns the Go expression computing the encoded byte size of a varlength
 * field, dispatched by encoding. Signed encodings (int64 value) use dedicated
 * size helpers; everything else uses the DER-style size estimate that was the
 * historical behavior for the unsigned encodings.
 */
function goVarlengthSizeExpr(encoding: string | undefined, valueExpr: string): string {
  if (encoding === "zigzag") {
    return `runtime.VarlengthZigZagSize(${valueExpr})`;
  }
  if (encoding === "leb128_signed") {
    return `runtime.VarlengthSLEB128Size(${valueExpr})`;
  }
  if (encoding === "leb128" || encoding === "leb128_canonical") {
    return `runtime.VarlengthLEB128Size(${valueExpr})`;
  }
  if (encoding === "vlq") {
    return `runtime.VarlengthVLQSize(${valueExpr})`;
  }
  if (encoding === "ebml") {
    return `runtime.VarlengthEBMLSize(${valueExpr})`;
  }
  return `runtime.VarlengthDERSize(${valueExpr})`;
}

function mapFieldToGoType(field: Field, parentTypeName?: string, schema?: BinarySchema): string {
  // User-defined type references are resolved before the switch so the switch
  // can be exhaustive over the built-in keywords; see schema/field-types.ts for
  // why sharing a `default:` between the two hides missing keywords.
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    // Check if it's a string type alias — use native string
    if (schema && isStringTypeAlias(fieldType, schema)) {
      return "string";
    }
    // Type reference (nested struct)
    return toGoTypeName(fieldType);
  }

  switch (fieldType) {
    case "uint8":
      return "uint8";
    case "bool":
      return "bool";
    case "uint16":
      return "uint16";
    case "uint32":
      return "uint32";
    case "uint64":
      return "uint64";
    case "int8":
      return "int8";
    case "int16":
      return "int16";
    case "int32":
      return "int32";
    case "int64":
      return "int64";
    case "float32":
      return "float32";
    case "float64":
      return "float64";
    case "string":
      return "string";
    case "bytes":
      return "[]byte";
    case "bit":
      // Bitfield - determine size
      const size = (field as any).size || 1;
      if (size <= 8) return "uint8";
      if (size <= 16) return "uint16";
      if (size <= 32) return "uint32";
      return "uint64";
    case "int":
      // Signed int bitfield
      const intSize = (field as any).size || 8;
      if (intSize <= 8) return "int8";
      if (intSize <= 16) return "int16";
      if (intSize <= 32) return "int32";
      return "int64";
    case "bitfield":
      // Bitfield container - return the generated struct type name
      if (parentTypeName && (field as any).fields) {
        const fieldName = toGoFieldName(field.name);
        return `${parentTypeName}_${fieldName}`;
      }
      // Fallback for bitfields without nested fields
      return "uint64";
    case "varlength":
      // Signed encodings (zigzag, leb128_signed) decode to a signed value;
      // the unsigned encodings (der/leb128/ebml/vlq) use uint64.
      return isSignedVarlengthEncoding((field as any).encoding) ? "int64" : "uint64";
    case "array":
      // Array type - get items type
      const items = (field as any).items;
      // Handle choice arrays specially - need unique interface name
      if (items?.type === "choice" && parentTypeName) {
        const fieldName = toGoFieldName(field.name);
        return `[]${parentTypeName}_${fieldName}_Choice`;
      }
      const itemsType = mapFieldToGoType(items, parentTypeName, schema);
      return `[]${itemsType}`;
    case "choice":
      // Inline choice field - use interface{} to hold any variant (same as discriminated_union)
      return "interface{}";
    case "optional": {
      // Optional type - pointer
      const valueType = (field as any).value_type;
      if (typeof valueType === "object") {
        // Inline type object — map it directly
        return `*${mapFieldToGoType(optionalValue(field), parentTypeName, schema)}`;
      }
      // String reference — check if it's a string type alias
      if (schema && isStringTypeAlias(valueType, schema)) {
        return `*string`;
      }
      return `*${valueType}`;
    }
    case "discriminated_union":
      // Inline discriminated union - use interface{} to hold any variant
      return "interface{}";
    case "compressed":
      // Compressed region decodes to its inner type (framing is consumed).
      return toGoTypeName((field as any).value_type);
    case "back_reference":
      // Back reference - use the target type
      const targetType = (field as any).target_type;
      return toGoTypeName(targetType);
    case "padding":
      // Alignment padding is written and skipped structurally; it is filtered
      // out of the struct before this point (see the `type === "padding"`
      // guards in the struct/encode/decode builders), so it has no Go type.
      throw new Error(
        "mapFieldToGoType: alignment padding has no Go type and must be filtered out by the caller",
      );
    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Go type mapping");
  }
}

/**
 * Converts a field name to Go exported field name (PascalCase)
 */
export function toGoFieldName(name: string): string {
  // Convert snake_case or camelCase to PascalCase
  // Handle numbers properly: pattern_5555 → Pattern5555
  return name
    .split(/[_-]/)
    .map(part => {
      if (!part) return "";
      // If part is all digits, keep as-is
      if (/^\d+$/.test(part)) return part;
      // Otherwise capitalize first letter
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("");
}

/**
 * Converts a field path (e.g., "header.payload_size") to Go field path (e.g., "Header.PayloadSize")
 */
function toGoFieldPath(path: string): string {
  return path.split(".").map(toGoFieldName).join(".");
}

/**
 * Name of the Go local variable that holds a field while its struct is decoded
 * (camelCase with a trailing underscore).
 *
 * Generated code never ends a variable of its own in an underscore, so a field called
 * `result`, `len`, `string` or `runtime` cannot hide a variable, builtin or package,
 * and one called `range` is not a keyword.
 */
function toGoVarName(name: string): string {
  const [first, ...rest] = name.split(/[_-]/);
  const capitalized = rest.map(part => part.charAt(0).toUpperCase() + part.slice(1));
  return first.charAt(0).toLowerCase() + first.slice(1) + capitalized.join("") + "_";
}

/**
 * Converts a type name to Go type name (ensures PascalCase)
 */
function toGoTypeName(name: string): string {
  if (!name) return name;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Maps endianness string to Go runtime constant
 */
function mapEndianness(endianness: string): string {
  if (endianness === "little_endian") {
    return "LittleEndian";
  }
  return "BigEndian";
}

/**
 * Maps bit_order from schema to Go runtime constant
 */
function mapBitOrder(bitOrder: string): string {
  if (bitOrder === "lsb_first") {
    return "LSBFirst";
  }
  return "MSBFirst";
}

/**
 * Returns the sentinel value for "not found" based on Go type.
 * Used for position_of fields when array is empty.
 */
function notFoundPosition(fieldType: string): string {
  switch (fieldType) {
    case "uint8":
      return "0xFF";
    case "uint16":
      return "0xFFFF";
    default:
      return "0xFFFFFFFF";
  }
}

/**
 * Generates decoding code for inline choice field
 */
function generateDecodeInlineChoice(
  field: any,
  fieldName: string,
  varName: string,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  schema?: BinarySchema,
  parentTypeName?: string
): string[] {
  const lines: string[] = [];
  const choices = field.choices || [];
  const globalEndianness = schema?.config?.endianness || endianness || "big_endian";

  // Auto-detect discriminator type from first choice type's first field
  let discriminatorType = "uint8";
  let discriminatorEndianness = globalEndianness;

  if (choices.length > 0 && schema) {
    const firstChoiceType = schema.types[choices[0].type];
    if (firstChoiceType && 'sequence' in firstChoiceType && firstChoiceType.sequence.length > 0) {
      const firstField = firstChoiceType.sequence[0];
      discriminatorType = firstField.type;
      discriminatorEndianness = (firstField as any).endianness || globalEndianness;
    }
  }

  const discRuntimeEndianness = mapEndianness(discriminatorEndianness);

  // Block scope to avoid duplicate variable declarations when multiple choice fields in same struct
  lines.push(`${indent}{`);
  const inner = indent + "\t";

  // Peek at discriminator value
  switch (discriminatorType) {
    case "uint8":
      lines.push(`${inner}discriminator, err := decoder.PeekUint8()`);
      break;
    case "uint16":
      lines.push(`${inner}discriminator, err := decoder.PeekUint16(runtime.${discRuntimeEndianness})`);
      break;
    case "uint32":
      lines.push(`${inner}discriminator, err := decoder.PeekUint32(runtime.${discRuntimeEndianness})`);
      break;
    default:
      lines.push(`${inner}discriminator, err := decoder.PeekUint8()`);
  }
  lines.push(`${inner}if err != nil {`);
  lines.push(`${inner}\treturn nil, fmt.Errorf("failed to peek choice discriminator for ${field.name || 'choice'}: %w", err)`);
  lines.push(`${inner}}`);
  lines.push(``);

  // Switch on discriminator value
  lines.push(`${inner}switch discriminator {`);

  for (const choice of choices) {
    // Get discriminator value from choice type's first field const
    let discriminatorValue: number | bigint = 0;
    if (schema) {
      const choiceTypeDef = schema.types[choice.type];
      if (choiceTypeDef && 'sequence' in choiceTypeDef && choiceTypeDef.sequence.length > 0) {
        const firstField = choiceTypeDef.sequence[0];
        if ('const' in firstField && firstField.const !== undefined) {
          discriminatorValue = firstField.const;
        }
      }
    }

    const variantTypeName = toGoTypeName(choice.type);
    lines.push(`${inner}case ${discriminatorValue}:`);
    lines.push(`${inner}\tvariantValue, err := decode${variantTypeName}WithDecoder(decoder)`);
    lines.push(`${inner}\tif err != nil {`);
    lines.push(`${inner}\t\treturn nil, fmt.Errorf("failed to decode ${choice.type} variant: %w", err)`);
    lines.push(`${inner}\t}`);
    lines.push(`${inner}\tresult.${fieldName} = variantValue`);
  }

  lines.push(`${inner}default:`);
  lines.push(`${inner}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown choice discriminator value: %d", discriminator)`);
  lines.push(`${inner}}`);
  lines.push(`${indent}}`);
  lines.push(``);

  return lines;
}

/**
 * The lines around the decode of a union with a `byte_budget`: the union, a peeked
 * discriminator included, is decoded from exactly that many bytes, consumed whether
 * or not it uses them all.
 */
function goByteBudget(budget: { field: string } | undefined, unionName: string, typeName: string | undefined, schema: BinarySchema, indent: string): { enter: string[]; leave: string[] } {
  if (!budget) return { enter: [], leave: [] };
  const { check, length } = goReferencedLength(budget.field, typeName, schema, indent);
  return {
    enter: [
      ...check,
      `${indent}budgetSize, err := decoder.CheckItemCount(${length}, 8)`,
      `${indent}if err != nil {`,
      `${indent}\treturn nil, fmt.Errorf("failed to read byte budget for ${unionName}: %w", err)`,
      `${indent}}`,
      `${indent}budgetFrame, err := decoder.EnterFrame(uint64(budgetSize))`,
      `${indent}if err != nil {`,
      `${indent}\treturn nil, fmt.Errorf("failed to read byte budget for ${unionName}: %w", err)`,
      `${indent}}`,
    ],
    leave: [`${indent}decoder.SkipFrame(&budgetFrame)`],
  };
}

/**
 * Generates decoding code for inline discriminated_union field, and for one of a
 * named union (Go type `goType`) that a field of the containing struct selects.
 */
function generateDecodeInlineDiscriminatedUnion(
  field: any,
  fieldName: string,
  varName: string,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  schema?: BinarySchema,
  parentTypeName?: string,
  goType = "interface{}",
): string[] {
  const lines: string[] = [];
  const discriminator = field.discriminator || {};
  const variants = field.variants || [];

  // An array item has no field of its own: the loop appends the variable it leaves
  const target = fieldName ? `result.${fieldName}` : varName;
  if (!fieldName) {
    lines.push(`${indent}var ${varName} ${goType}`);
  }

  // A block of its own, as a struct may hold several unions
  const outerIndent = indent;
  lines.push(`${outerIndent}{`);
  indent += "\t";

  // Helper to generate variant decode call - uses context if variant needs it
  function generateVariantDecodeCall(variant: any, innerIndent: string): string[] {
    const result: string[] = [];
    const variantTypeName = toGoTypeName(variant.type);
    const needsContext = schema && typeNeedsContext(variant.type, schema);

    if (needsContext && schema && parentTypeName) {
      // Build context from current result and call with context
      result.push(`${innerIndent}// Build context for ${variant.type} (needs parent fields)`);
      result.push(`${innerIndent}variantCtx := map[string]interface{}{`);

      // Get all fields from the parent type and add them to context
      const parentTypeDef = schema.types[parentTypeName];
      if (parentTypeDef && "sequence" in parentTypeDef) {
        for (const parentField of parentTypeDef.sequence) {
          // Skip the current field (the discriminated union itself)
          if (parentField.name === field.name) continue;
          // Skip bitfield sub-fields - they're nested in result.FieldName.SubField
          if (parentField.type === "bitfield") {
            // For bitfields, we'd need to handle nested access
            // Skip for now - most context needs are for simple fields like counts
            continue;
          }
          const goFieldName = toGoFieldName(parentField.name);
          result.push(`${innerIndent}\t"${parentField.name}": result.${goFieldName},`);
        }
      }
      result.push(`${innerIndent}}`);
      result.push(`${innerIndent}variantValue, err := decode${variantTypeName}WithDecoderAndContext(decoder, variantCtx)`);
    } else {
      result.push(`${innerIndent}variantValue, err := decode${variantTypeName}WithDecoder(decoder)`);
    }
    result.push(`${innerIndent}if err != nil {`);
    result.push(`${innerIndent}\treturn nil, fmt.Errorf("failed to decode ${variant.type} variant: %w", err)`);
    result.push(`${innerIndent}}`);
    result.push(`${innerIndent}${target} = variantValue`);
    return result;
  }

  const unionName = field.name || "union";
  const budget = goByteBudget(field.byte_budget, unionName, parentTypeName, schema!, indent);
  lines.push(...budget.enter);
  if (discriminator.peek) {
    // Peek-based discriminator (e.g., DNS compression)
    lines.push(...goPeekDiscriminator(discriminator, "decoder", endianness || "big_endian", indent));
    lines.push(...goVariantChain(variants, "discriminator", peekedType(discriminator.peek), indent, unionName, generateVariantDecodeCall));
  } else if (discriminator.field) {
    // Field-based discriminator (use previously decoded field value)
    lines.push(...goVariantChain(variants, `result.${toGoFieldPath(discriminator.field)}`, discriminatorType(discriminator.field, structFields(parentTypeName, schema), schema!), indent, unionName, generateVariantDecodeCall));
  } else {
    throw new Error(`Go generator: union '${unionName}' has a discriminator without peek or field`);
  }
  lines.push(...budget.leave);
  lines.push(`${outerIndent}}`);
  lines.push(``);
  return lines;
}

/**
 * Generates decoding code for back_reference field
 * Back references point to previously decoded data and require seekable streams.
 */
function generateDecodeBackReference(
  field: any,
  fieldName: string,
  varName: string,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  schema?: BinarySchema,
  parentTypeName?: string
): string[] {
  const lines: string[] = [];
  const { storage, mask, relative } = pointerLayout(field);
  const targetType = field.target_type;
  const storageEndianness = field.endianness || endianness || "big_endian";
  const storageRuntimeEndianness = mapEndianness(storageEndianness);

  // Read the storage value (contains either pointer or inline data)
  switch (storage) {
    case "uint8":
      lines.push(`${indent}referenceValue, err := decoder.ReadUint8()`);
      break;
    case "uint16":
      lines.push(`${indent}referenceValue, err := decoder.ReadUint16(runtime.${storageRuntimeEndianness})`);
      break;
    case "uint32":
      lines.push(`${indent}referenceValue, err := decoder.ReadUint32(runtime.${storageRuntimeEndianness})`);
      break;
    default:
      lines.push(`${indent}referenceValue, err := decoder.ReadUint16(runtime.${storageRuntimeEndianness})`);
  }

  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to read back_reference: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(``);

  // Extract offset from reference value
  lines.push(`${indent}offset := referenceValue & ${mask}`);
  lines.push(``);

  // Save current position and seek to offset
  lines.push(`${indent}// Save current position and seek to referenced offset`);
  lines.push(`${indent}savedPos := decoder.Position()`);
  lines.push(`${indent}savedView := decoder.ViewInput()`);

  lines.push(`${indent}if err := decoder.Seek(${relative ? "savedPos - int(offset)" : "int(offset)"}); err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to seek back_reference: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(``);

  // Decode target type at the referenced position
  const targetTypeName = toGoTypeName(targetType);
  lines.push(`${indent}${varName}, err := decode${targetTypeName}WithDecoder(decoder)`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode back_reference target: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(``);

  // Restore position
  lines.push(`${indent}if err := decoder.Seek(savedPos); err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to restore position after back_reference: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(`${indent}decoder.RestoreView(savedView)`);
  lines.push(``);

  if (fieldName) {
    // A union decodes to its interface value, everything else to a pointer
    const targetKind = (schema?.types[targetType] as any)?.type;
    const keepsPointer = targetKind === "discriminated_union" || goFieldIsPointer(parentTypeName, field, schema);
    lines.push(`${indent}result.${fieldName} = ${keepsPointer ? "" : "*"}${varName}`);
    lines.push(``);
  }

  return lines;
}

/**
 * Generates encoding code for inline discriminated_union field
 */
function generateEncodeInlineDiscriminatedUnion(
  field: any,
  fieldName: string,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  schema?: BinarySchema
): string[] {
  const lines: string[] = [];
  const variants = field.variants || [];

  // For encoding, we use type assertion to determine variant type
  lines.push(`${indent}// Encode discriminated union variant`);
  lines.push(`${indent}switch v := ${fieldName}.(type) {`);

  for (const variantType of new Set<string>(variants.map((variant: any) => variant.type))) {
    const error = `fmt.Errorf("failed to encode ${variantType} variant: %w", err)`;
    lines.push(`${indent}case *${toGoTypeName(variantType)}:`);
    if (schema && isPointedTo(variantType, schema)) lines.push(...goRecordValue("v", variantType, schema, `${indent}\t`, error));
    if (schema && isPointedTo(variantType, schema) && (schema.types[variantType] as any).type === "string") {
      lines.push(`${indent}\tencoder.WriteBytes(encoded)`);
    } else {
      lines.push(...generateNestedEncode(variantType, schema, "v", "variantNested", `${indent}\t`, error));
    }
  }

  lines.push(`${indent}default:`);
  lines.push(`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown discriminated union variant type: %T", ${fieldName})`);
  lines.push(`${indent}}`);

  return lines;
}

/**
 * Generates encoding code for inline choice field
 */
function generateEncodeInlineChoice(
  field: any,
  fieldName: string,
  indent: string,
  schema?: BinarySchema
): string[] {
  const lines: string[] = [];
  const choices = field.choices || [];

  // For encoding, use type assertion to determine variant type (same as discriminated_union)
  lines.push(`${indent}// Encode choice variant`);
  lines.push(`${indent}switch v := ${fieldName}.(type) {`);

  for (const choice of choices) {
    const variantTypeName = toGoTypeName(choice.type);
    const error = `fmt.Errorf("failed to encode ${choice.type} variant: %w", err)`;
    lines.push(`${indent}case *${variantTypeName}:`);
    if (schema && isPointedTo(choice.type, schema)) lines.push(...goRecordValue("v", choice.type, schema, `${indent}\t`, error));
    lines.push(...generateNestedEncode(choice.type, schema, "v", "variantNested", `${indent}\t`, error));
  }

  lines.push(`${indent}default:`);
  lines.push(`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown choice variant type: %T", ${fieldName})`);
  lines.push(`${indent}}`);

  return lines;
}

/**
 * Generates encoding code for back_reference field: a pointer to where the same value was
 * written before, or else the value itself.
 */
function generateEncodeBackReferenceImpl(
  field: any,
  fieldName: string,
  runtimeEndianness: string,
  indent: string,
  schema?: BinarySchema
): string[] {
  const { target_type: targetType } = field;
  const { storage, size, mask, marker, relative } = pointerLayout(field);
  const error = `fmt.Errorf("failed to encode back_reference target: %w", err)`;
  const writePointer = (value: string) => `encoder.Write${storage.replace("u", "U")}(${value}${storage === "uint8" ? "" : `, runtime.${runtimeEndianness}`})`;

  const isText = (schema?.types[targetType] as any)?.type === "string";
  // A block of its own, as a struct may hold several back references
  const inner = `${indent}\t`;
  const writeInFull = isText
    ? [`${inner}\tencoder.WriteBytes(target)`]
    : generateNestedEncode(targetType, schema, fieldName.startsWith("*") ? `(${fieldName})` : fieldName, "targetNested", `${inner}\t`, error);
  // An alias has a copy of the definition in the schema
  const isRequired = schema && isRequiredPointer(field.aliasOf ?? field, schema);
  return [
    `${indent}{`,
    `${inner}// What it would be without anything before it to point to`,
    `${inner}target, err := ${goValueInFull(fieldName, targetType, schema)}`,
    `${inner}if err != nil {`,
    `${inner}\treturn nil, ${error}`,
    `${inner}}`,
    `${inner}if offset, ok := childCtx.${relative ? `RecordedDistance(target, encoder, ${size})` : "RecordedOffset(target)"}; ok && offset&${mask} == offset {`,
    `${inner}\t${writePointer(`${marker}|${storage}(offset)`)}`,
    ...(isRequired ? [
      `${inner}} else if childCtx.IsInFull() {`,
      ...writeInFull,
      `${inner}} else if childCtx.IsMeasuring() {`,
      `${inner}\t// What it points to may come once this is written`,
      `${inner}\t${writePointer(marker)}`,
      `${inner}} else {`,
      `${inner}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "%s", ${JSON.stringify(nothingToPointTo(field))})`,
    ] : [
      `${inner}} else {`,
      `${inner}\tchildCtx.${schema && pointsToLatest(schema) ? "RecordLatestValue" : "RecordValue"}(target, encoder)`,
      ...writeInFull,
    ]),
    `${inner}}`,
    `${indent}}`,
  ];
}
