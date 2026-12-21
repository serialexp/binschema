// ABOUTME: Generates Go encoder/decoder code from BinSchema definitions
// ABOUTME: Produces byte-for-byte compatible code with TypeScript runtime

import { type BinarySchema, type Field, type Endianness, isEnumType, isSignedVarlengthEncoding } from "../schema/binary-schema.js";
import { assertNever, isBuiltinFieldType } from "../schema/field-types.js";
import { monomorphizeTemplates } from "../schema/monomorphize.js";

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
 * Such types need context passing to access parent fields.
 */
function typeNeedsContext(typeName: string, schema: BinarySchema): boolean {
  const typeDef = schema.types[typeName];
  if (!typeDef) return false;

  if (!("sequence" in typeDef)) return false;

  const localFields = getTypeFieldNames(typeName, schema);

  for (const field of typeDef.sequence) {
    if (field.type === "array" && (field as any).kind === "field_referenced") {
      const lengthField = (field as any).length_field;
      if (lengthField && !localFields.has(lengthField)) {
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

/**
 * Check if any type in the schema has computed fields with parent references (../)
 * that require the reflect package (length_of/count_of use reflect for the default slice case,
 * sum_of_sizes and sum_of_type_sizes always use reflect)
 * This is used to determine if we need to import the reflect package
 */
function hasParentReferenceComputedFields(schema: BinarySchema): boolean {
  for (const typeDef of Object.values(schema.types)) {
    if (!("sequence" in typeDef)) continue;

    for (const field of typeDef.sequence) {
      const fieldAny = field as any;
      const computed = fieldAny.computed;
      if (!computed) continue;

      // sum_of_sizes and sum_of_type_sizes always use reflect
      if (computed.type === "sum_of_sizes" || computed.type === "sum_of_type_sizes") {
        return true;
      }

      if (!computed?.target?.startsWith("../")) continue;

      // length_of and count_of require reflect for the default slice case
      if (computed.type === "length_of" || computed.type === "count_of") {
        return true;
      }

      // length_of / crc32_of with first<T> / last<T> selectors use reflect to
      // walk the parent array and pick the chosen item — see the early-return
      // branch in generateComputedFieldEncoding.
      if (
        (computed.type === "length_of" || computed.type === "crc32_of") &&
        parseFirstLastTarget(computed.target) !== null
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Check if any string fields use utf16 encoding, which requires the unicode/utf16 import
 */
function hasUTF16Strings(schema: BinarySchema): boolean {
  for (const typeDef of Object.values(schema.types)) {
    if (!("sequence" in typeDef)) {
      // Check standalone string type
      if ((typeDef as any).type === "string" && (typeDef as any).encoding === "utf16") {
        return true;
      }
      continue;
    }
    for (const field of typeDef.sequence) {
      if ((field as any).type === "string" && (field as any).encoding === "utf16") {
        return true;
      }
      // Check optional value_type
      if ((field as any).type === "optional") {
        const vt = (field as any).value_type;
        if (typeof vt === "object" && vt.type === "string" && vt.encoding === "utf16") {
          return true;
        }
      }
      // Check array items
      if ((field as any).type === "array" && (field as any).items?.type === "string" && (field as any).items?.encoding === "utf16") {
        return true;
      }
    }
  }
  return false;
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
 * Detect which arrays in the schema need position tracking for first/last selectors
 * Returns a map of array field names to the set of types that need tracking
 */
function detectArraysNeedingPositionTracking(schema: BinarySchema): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();

  // Scan all type definitions for position_of fields with first/last selectors
  for (const typeName in schema.types) {
    const typeDef = schema.types[typeName];
    if (!("sequence" in typeDef)) continue;

    for (const field of typeDef.sequence) {
      const fieldAny = field as any;
      if (fieldAny.computed?.type !== "position_of") continue;

      const target = fieldAny.computed.target;
      if (!target) continue;

      const firstLastInfo = parseFirstLastTarget(target);
      if (firstLastInfo) {
        const existing = result.get(firstLastInfo.arrayPath) || new Set<string>();
        existing.add(firstLastInfo.filterType);
        result.set(firstLastInfo.arrayPath, existing);
      }

      const correspondingInfo = parseCorrespondingTarget(target);
      if (correspondingInfo) {
        const existing = result.get(correspondingInfo.arrayPath) || new Set<string>();
        existing.add(correspondingInfo.filterType);
        result.set(correspondingInfo.arrayPath, existing);
      }
    }
  }

  return result;
}

/**
 * Detect which arrays need corresponding<Type> tracking (not first/last).
 * These arrays need type occurrence indices tracked during encoding.
 * Returns a map of array field names to the set of target types used in corresponding<> selectors.
 */
function detectArraysNeedingCorrespondingTracking(schema: BinarySchema): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();

  // Scan all type definitions for computed fields using corresponding<Type>
  for (const typeName in schema.types) {
    const typeDef = schema.types[typeName];
    if (!("sequence" in typeDef)) continue;

    for (const field of typeDef.sequence) {
      const fieldAny = field as any;
      if (!fieldAny.computed) continue;

      const target = fieldAny.computed.target;
      if (!target) continue;

      const correspondingInfo = parseCorrespondingTarget(target);
      if (correspondingInfo) {
        const existing = result.get(correspondingInfo.arrayPath) || new Set<string>();
        existing.add(correspondingInfo.filterType);
        result.set(correspondingInfo.arrayPath, existing);
      }
    }
  }

  return result;
}

/**
 * Detect which types use corresponding selectors in their computed fields.
 * Returns a set of type names that need array iteration context when encoded.
 */
function detectTypesUsingCorrespondingSelectors(schema: BinarySchema): Set<string> {
  const result = new Set<string>();

  for (const typeName in schema.types) {
    const typeDef = schema.types[typeName];
    if (!("sequence" in typeDef)) continue;

    for (const field of typeDef.sequence) {
      const fieldAny = field as any;
      if (!fieldAny.computed) continue;

      const target = fieldAny.computed.target;
      if (!target) continue;

      const correspondingInfo = parseCorrespondingTarget(target);
      if (correspondingInfo) {
        result.add(typeName);
        break; // Only need to add once per type
      }
    }
  }

  return result;
}

/**
 * Info about a back_reference variant in a discriminated union.
 */
interface BackReferenceVariantInfo {
  variantTypeName: string;      // e.g., "LabelPointer"
  storage: string;              // e.g., "uint16"
  offsetMask: string;           // e.g., "0x3FFF"
  offsetFrom: string;           // e.g., "message_start"
  targetType: string;           // e.g., "Label"
  endianness?: string;          // e.g., "big_endian"
}

/**
 * Info about a discriminated union that contains back_reference variants.
 */
interface DiscriminatedUnionBackRefInfo {
  backRefVariants: BackReferenceVariantInfo[];
  stringVariants: string[];     // Types that are string types (can be referenced by back_references)
}

/**
 * Analyze a discriminated union type to find back_reference variants and their target string types.
 * Returns null if the type is not a discriminated union or has no back_reference variants.
 */
function getDiscriminatedUnionBackRefInfo(typeName: string, schema: BinarySchema): DiscriminatedUnionBackRefInfo | null {
  const typeDef = schema.types[typeName];
  if (!typeDef) return null;

  // Check if it's a discriminated union
  const typeDefAny = typeDef as any;
  if (typeDefAny.type !== "discriminated_union") return null;

  const variants = typeDefAny.variants || [];
  if (variants.length === 0) return null;

  const backRefVariants: BackReferenceVariantInfo[] = [];
  const stringVariants: string[] = [];

  for (const variant of variants) {
    const variantTypeName = variant.type;
    const variantTypeDef = schema.types[variantTypeName];
    if (!variantTypeDef) continue;

    const variantTypeDefAny = variantTypeDef as any;

    if (variantTypeDefAny.type === "back_reference") {
      backRefVariants.push({
        variantTypeName,
        storage: variantTypeDefAny.storage || "uint16",
        offsetMask: variantTypeDefAny.offset_mask || "0x3FFF",
        offsetFrom: variantTypeDefAny.offset_from || "message_start",
        targetType: variantTypeDefAny.target_type,
        endianness: variantTypeDefAny.endianness,
      });
    } else if (variantTypeDefAny.type === "string") {
      stringVariants.push(variantTypeName);
    }
  }

  // Only return info if there are back_reference variants
  if (backRefVariants.length === 0) return null;

  return { backRefVariants, stringVariants };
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
 * @param currentFieldIndex - Optional index of the current field in containingFields
 * @param schema - Optional schema for looking up type definitions
 * @returns Either a simple expression (no parent ref) or empty string if parent ref handled specially
 */
function generateComputedValue(
  computed: any,
  fieldType: string,
  indent: string,
  fieldName?: string,
  containingFields?: Field[],
  currentFieldIndex?: number,
  schema?: BinarySchema
): string {
  const computedType = computed.type;
  const target = computed.target;

  // Check for parent references (../)
  const parentRef = target ? parseParentPath(target) : null;

  switch (computedType) {
    case "length_of": {
      const goType = mapPrimitiveToGoType(fieldType);
      const offset = computed.offset || 0; // Handle offset property (e.g., for BIT STRING where length = data + unused_bits byte)

      if (parentRef) {
        // Parent reference - will be handled by generateComputedFieldEncoding
        // Return a marker that indicates parent reference
        return `__PARENT_REF__`;
      }

      // Compute length of target array or string
      // For arrays: len(m.Target)
      // For strings with encoding: len([]byte(m.Target)) to get byte length
      // For struct types: m.Target.CalculateSize()
      const goFieldName = toGoFieldName(target);

      // Check if this is a string with encoding (need byte length, not character count)
      if (computed.encoding) {
        // For UTF-8 encoded strings, we need the byte length
        const baseExpr = `len([]byte(m.${goFieldName}))`;
        if (offset !== 0) {
          return `${goType}(${baseExpr} + ${offset})`;
        }
        return `${goType}(${baseExpr})`;
      }

      // Check if target is a discriminated_union (inline, calculates size via variant dispatch)
      if (containingFields) {
        const targetField = containingFields.find(f => f.name === target);
        if (targetField && (targetField as any).type === 'discriminated_union') {
          // For discriminated_union, we need to dispatch on variant type
          // This is complex inline code, handled by generateComputedFieldEncoding
          return `__DU_LENGTH_OF__`;
        }
      }

      // Check if target is a type that has CalculateSize method
      // This includes: structs (have sequence), string type aliases, type aliases to other structs
      if (containingFields && schema) {
        const targetField = containingFields.find(f => f.name === target);
        if (targetField) {
          const targetType = (targetField as any).type;
          // If it's a type reference (not a primitive or array), check if it has CalculateSize
          if (targetType && !isPrimitiveType(targetType) && targetType !== "array") {
            const typeDef = schema.types?.[targetType];
            if (typeDef) {
              const typeDefType = (typeDef as any).type;
              // String type alias (type: "string") - compute size inline
              if (typeDefType === "string") {
                const strTypeDef = typeDef as any;
                const kind = strTypeDef.kind || "null_terminated";
                let baseExpr: string;
                if (kind === "fixed") {
                  baseExpr = `${strTypeDef.length || 0}`;
                } else if (kind === "length_prefixed") {
                  baseExpr = `${goLengthPrefixSizeExpr(strTypeDef, `len([]byte(m.${goFieldName}))`)} + len([]byte(m.${goFieldName}))`;
                } else if (kind === "null_terminated") {
                  baseExpr = `len([]byte(m.${goFieldName})) + 1`;
                } else {
                  baseExpr = `len([]byte(m.${goFieldName}))`;
                }
                if (offset !== 0) {
                  return `${goType}(${baseExpr} + ${offset})`;
                }
                return `${goType}(${baseExpr})`;
              }
              // Type alias to another type (type is a type reference)
              if (typeDefType && !isPrimitiveType(typeDefType) && schema.types?.[typeDefType]) {
                // It references another type - it has CalculateSize
                const baseExpr = `m.${goFieldName}.CalculateSize()`;
                if (offset !== 0) {
                  return `${goType}(${baseExpr} + ${offset})`;
                }
                return `${goType}(${baseExpr})`;
              }
              // Struct type (has sequence, no type field) - has CalculateSize
              if (!typeDefType || typeDefType === undefined) {
                const baseExpr = `m.${goFieldName}.CalculateSize()`;
                if (offset !== 0) {
                  return `${goType}(${baseExpr} + ${offset})`;
                }
                return `${goType}(${baseExpr})`;
              }
            }
          }
        }
      }

      // For arrays, len() gives element count (which equals byte length for uint8 arrays)
      const baseExpr = `len(m.${goFieldName})`;
      if (offset !== 0) {
        return `${goType}(${baseExpr} + ${offset})`;
      }
      return `${goType}(${baseExpr})`;
    }

    case "count_of": {
      const goType = mapPrimitiveToGoType(fieldType);

      if (parentRef) {
        // Parent reference - will be handled by generateComputedFieldEncoding
        return `__PARENT_REF__`;
      }

      // Compute count of elements in target array
      // Similar to length_of but conceptually for count
      const goFieldName = toGoFieldName(target);
      return `${goType}(len(m.${goFieldName}))`;
    }

    case "position_of": {
      const goType = mapPrimitiveToGoType(fieldType);

      if (parentRef) {
        // Parent reference - will be handled by generateComputedFieldEncoding
        return `__PARENT_REF__`;
      }

      // For local position_of, we need:
      // 1. encoder.Position() - the current byte offset (after encoding all fields before this one)
      // 2. Plus the size of fields from current field to target field
      //
      // The target field position = current position + size of fields between current and target

      if (containingFields !== undefined && currentFieldIndex !== undefined) {
        // Find the target field index
        const targetFieldIndex = containingFields.findIndex(f => f.name === target);

        if (targetFieldIndex >= 0 && targetFieldIndex > currentFieldIndex) {
          // Calculate static size of fields from current (inclusive) to target (exclusive)
          let sizeToTarget = 0;
          let allStatic = true;

          for (let i = currentFieldIndex; i < targetFieldIndex; i++) {
            const f = containingFields[i];
            const fieldSize = getStaticFieldSize(f, schema);
            if (fieldSize === 0) {
              // Variable-length field - we can't compute static offset
              allStatic = false;
              break;
            }
            sizeToTarget += fieldSize;
          }

          if (allStatic && sizeToTarget > 0) {
            return `${goType}(encoder.Position() + ${sizeToTarget})`;
          } else if (allStatic) {
            // sizeToTarget is 0, which means position_of field is immediately before target
            // This shouldn't happen with valid position_of fields (they take space)
            // But just in case, return current position
            return `${goType}(encoder.Position())`;
          }
          // Fall through to default if not all static
        }
      }

      // Fallback: just use current encoder position (won't be accurate for most cases)
      return `${goType}(encoder.Position())`;
    }

    case "crc32_of": {
      if (parentRef) {
        // Parent reference - will be handled by generateComputedFieldEncoding
        return `__PARENT_REF__`;
      }

      // CRC32 calculation for local byte array field
      const goFieldName = toGoFieldName(target);
      // Directly compute CRC32 of the byte array
      // The target should be a []uint8 or []byte array
      return `runtime.CRC32(m.${goFieldName})`;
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

/**
 * Generates code to write a computed value to the encoder.
 * Helper function used by generateComputedFieldEncoding.
 */
function generateComputedFieldWrite(field: Field, computedVarName: string, runtimeEndianness: string, indent: string): string[] {
  const lines: string[] = [];

  switch (field.type) {
    case "uint8":
      lines.push(`${indent}encoder.WriteUint8(${computedVarName})`);
      break;
    case "uint16":
      lines.push(`${indent}encoder.WriteUint16(${computedVarName}, runtime.${runtimeEndianness})`);
      break;
    case "uint32":
      lines.push(`${indent}encoder.WriteUint32(${computedVarName}, runtime.${runtimeEndianness})`);
      break;
    case "uint64":
      lines.push(`${indent}encoder.WriteUint64(${computedVarName}, runtime.${runtimeEndianness})`);
      break;
    case "varlength": {
      const encoding = (field as any).encoding || "der";
      const methodMap: { [key: string]: string } = {
        'der': 'WriteVarlengthDER',
        'leb128': 'WriteVarlengthLEB128',
        'leb128_canonical': 'WriteVarlengthLEB128',
        'ebml': 'WriteVarlengthEBML',
        'vlq': 'WriteVarlengthVLQ'
      };
      const method = methodMap[encoding] || 'WriteVarlengthDER';
      if (method === 'WriteVarlengthVLQ') {
        lines.push(`${indent}if err := encoder.WriteVarlengthVLQ(uint64(${computedVarName})); err != nil { return nil, err }`);
      } else {
        lines.push(`${indent}encoder.${method}(uint64(${computedVarName}))`);
      }
      break;
    }
    default:
      throw new Error(`Unsupported field type for computed field: ${field.type}`);
  }

  return lines;
}

/**
 * Generates encoding code for a computed field with parent reference.
 * This generates multiple lines of code that compute the value from parent context
 * and write it to the encoder.
 *
 * @param containingTypeName - The name of the type containing this field (used for corresponding<Type> correlation)
 */
function generateComputedFieldEncoding(
  field: Field,
  computed: any,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  containingTypeName?: string,
  schema?: BinarySchema
): string[] {
  const lines: string[] = [];
  const target = computed.target;
  const computedType = computed.type;
  const goType = mapPrimitiveToGoType(field.type);
  const computedVarName = `${toGoFieldName(field.name)}_computed`;

  // Check for first/last/corresponding selectors first - they don't need parent field lookup
  if (computedType === "position_of") {
    const firstLastInfo = parseFirstLastTarget(target);
    const correspondingInfo = parseCorrespondingTarget(target);

    if (firstLastInfo) {
      // first/last selector - look up position directly from context
      const { arrayPath, filterType, selector } = firstLastInfo;
      const positionKey = `${arrayPath}_${filterType}`;
      lines.push(`${indent}// position_of with ${selector}<${filterType}> selector`);

      if (selector === "first") {
        lines.push(`${indent}${computedVarName}Pos, ${computedVarName}Ok := ctx.GetFirstPosition("${positionKey}")`);
      } else {
        lines.push(`${indent}${computedVarName}Pos, ${computedVarName}Ok := ctx.GetLastPosition("${positionKey}")`);
      }

      // Use sentinel value when position not found (empty array case)
      const sentinel = getSentinelValue(goType);
      lines.push(`${indent}var ${computedVarName} ${goType}`);
      lines.push(`${indent}if ${computedVarName}Ok {`);
      lines.push(`${indent}\t${computedVarName} = ${goType}(${computedVarName}Pos)`);
      lines.push(`${indent}} else {`);
      lines.push(`${indent}\t${computedVarName} = ${sentinel} // Sentinel: not found`);
      lines.push(`${indent}}`);

      // Generate the write code
      return [...lines, ...generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent)];
    }

    if (correspondingInfo) {
      // corresponding selector - look up position using type occurrence index
      // For same-array correlation: Nth instance of CurrentType -> Nth instance of TargetType
      const { arrayPath, filterType } = correspondingInfo;
      const positionKey = `${arrayPath}_${filterType}`;
      lines.push(`${indent}// position_of with corresponding<${filterType}> selector`);

      // Use type occurrence index for same-array correlation
      // The type counter was incremented BEFORE encoding, so we subtract 1 to get the correlation index
      // E.g., first IndexEntry has typeIndex=1, so correlationIndex=0 (references first DataBlock)
      if (containingTypeName) {
        // Verify array iteration context exists
        lines.push(`${indent}_, ${computedVarName}IterOk := ctx.GetArrayIteration("${arrayPath}")`);
        lines.push(`${indent}if !${computedVarName}IterOk {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("array iteration context not found for ${arrayPath}")`);
        lines.push(`${indent}}`);
        lines.push(`${indent}// Get type occurrence index for current type (${containingTypeName})`);
        lines.push(`${indent}${computedVarName}TypeIdx := ctx.GetTypeIndex("${arrayPath}", "${containingTypeName}")`);
        lines.push(`${indent}if ${computedVarName}TypeIdx == 0 {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("type occurrence index not found for ${containingTypeName} in ${arrayPath}")`);
        lines.push(`${indent}}`);
        lines.push(`${indent}${computedVarName}CorrelationIdx := ${computedVarName}TypeIdx - 1 // Counter was incremented before encoding`);
        lines.push(`${indent}${computedVarName}Pos, ${computedVarName}PosOk := ctx.GetPosition("${positionKey}", ${computedVarName}CorrelationIdx)`);
        lines.push(`${indent}if !${computedVarName}PosOk {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("position not found for corresponding<${filterType}> at index %d in ${arrayPath}", ${computedVarName}CorrelationIdx)`);
        lines.push(`${indent}}`);
      } else {
        // Fallback to array index if type name not available (shouldn't happen for corresponding)
        lines.push(`${indent}${computedVarName}ArrayIter, ${computedVarName}IterOk := ctx.GetArrayIteration("${arrayPath}")`);
        lines.push(`${indent}if !${computedVarName}IterOk {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("array iteration context not found for ${arrayPath}")`);
        lines.push(`${indent}}`);
        lines.push(`${indent}${computedVarName}Pos, ${computedVarName}PosOk := ctx.GetPosition("${positionKey}", ${computedVarName}ArrayIter.Index)`);
        lines.push(`${indent}if !${computedVarName}PosOk {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("position not found for corresponding<${filterType}> at index %d in ${arrayPath}", ${computedVarName}ArrayIter.Index)`);
        lines.push(`${indent}}`);
      }
      lines.push(`${indent}${computedVarName} := ${goType}(${computedVarName}Pos)`);

      // Generate the write code
      return [...lines, ...generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent)];
    }
  }

  // length_of / crc32_of with first<T> / last<T> selector targeting a sub-field
  // of the chosen array item. position_of is handled above (it just reads a
  // pre-tracked position from ctx); length_of / crc32_of need the actual value
  // of the sub-field, so we walk the parent array via reflection and pick the
  // first or last item whose concrete Go type matches `filterType`.
  if (computedType === "length_of" || computedType === "crc32_of") {
    const firstLastInfo = parseFirstLastTarget(target);
    if (firstLastInfo) {
      const { levelsUp, arrayPath, filterType, selector, remainingPath } = firstLastInfo;
      const goFilterType = toGoTypeName(filterType);
      const remainingPathStripped = remainingPath.startsWith(".") ? remainingPath.slice(1) : remainingPath;
      const remainingSegments = remainingPathStripped
        ? remainingPathStripped.split(".").map(toGoFieldName)
        : [];

      lines.push(`${indent}// ${computedType} with ${selector}<${filterType}> selector → ${arrayPath}${remainingPath}`);
      lines.push(`${indent}${computedVarName}ArrRaw, ${computedVarName}ArrOk := ctx.GetParentField(${levelsUp}, "${arrayPath}")`);
      lines.push(`${indent}if !${computedVarName}ArrOk {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("parent field '${arrayPath}' not found in context (${levelsUp} level(s) up)")`);
      lines.push(`${indent}}`);
      lines.push(`${indent}${computedVarName}ArrV := reflect.ValueOf(${computedVarName}ArrRaw)`);
      lines.push(`${indent}if ${computedVarName}ArrV.Kind() != reflect.Slice {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("expected slice for ${selector}<${filterType}> selector on '${arrayPath}', got %T", ${computedVarName}ArrRaw)`);
      lines.push(`${indent}}`);
      lines.push(`${indent}var ${computedVarName}Target interface{}`);

      if (selector === "first") {
        lines.push(`${indent}for ${computedVarName}I := 0; ${computedVarName}I < ${computedVarName}ArrV.Len(); ${computedVarName}I++ {`);
      } else {
        lines.push(`${indent}for ${computedVarName}I := ${computedVarName}ArrV.Len() - 1; ${computedVarName}I >= 0; ${computedVarName}I-- {`);
      }
      lines.push(`${indent}\t${computedVarName}It := ${computedVarName}ArrV.Index(${computedVarName}I).Interface()`);
      // Match the element whether the slice holds *T (choice/DU variants are
      // stored as interface{} pointers) or T by value (a homogeneous []T array).
      // Normalize to a pointer so the sub-field walk below (reflect .Elem()) is
      // uniform. NB: a bare `break` inside the type switch would break the switch,
      // not the for loop — so the loop break stays in the `if` after the switch.
      lines.push(`${indent}\tswitch ${computedVarName}Typed := ${computedVarName}It.(type) {`);
      lines.push(`${indent}\tcase *${goFilterType}:`);
      lines.push(`${indent}\t\t${computedVarName}Target = ${computedVarName}Typed`);
      lines.push(`${indent}\tcase ${goFilterType}:`);
      lines.push(`${indent}\t\t${computedVarName}Copy := ${computedVarName}Typed`);
      lines.push(`${indent}\t\t${computedVarName}Target = &${computedVarName}Copy`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\tif ${computedVarName}Target != nil {`);
      lines.push(`${indent}\t\tbreak`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}}`);
      lines.push(`${indent}if ${computedVarName}Target == nil {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("${selector} ${filterType} not found in '${arrayPath}'")`);
      lines.push(`${indent}}`);

      // Walk remaining path via reflection (e.g. ".payload" → .FieldByName("Payload"))
      lines.push(`${indent}${computedVarName}FieldV := reflect.ValueOf(${computedVarName}Target).Elem()`);
      for (const segment of remainingSegments) {
        lines.push(`${indent}${computedVarName}FieldV = ${computedVarName}FieldV.FieldByName("${segment}")`);
        lines.push(`${indent}if !${computedVarName}FieldV.IsValid() {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("field '${segment}' not found on ${filterType}")`);
        lines.push(`${indent}}`);
      }

      if (computedType === "length_of") {
        // Use if/else (not switch case Slice/Array/String) because the Go batch
        // test prefixer rewrites uppercase identifiers in case expressions,
        // mangling "reflect.Slice" into "reflect.prefix_Slice".
        lines.push(`${indent}var ${computedVarName} ${goType}`);
        lines.push(`${indent}${computedVarName}Kind := ${computedVarName}FieldV.Kind()`);
        lines.push(`${indent}if ${computedVarName}Kind == reflect.Slice || ${computedVarName}Kind == reflect.Array || ${computedVarName}Kind == reflect.String {`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(${computedVarName}FieldV.Len())`);
        lines.push(`${indent}} else {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("length_of: field has unsupported kind %v for ${selector}<${filterType}>${remainingPath}", ${computedVarName}Kind)`);
        lines.push(`${indent}}`);
      } else {
        // crc32_of
        lines.push(`${indent}var ${computedVarName}Bytes []byte`);
        lines.push(`${indent}${computedVarName}Kind := ${computedVarName}FieldV.Kind()`);
        lines.push(`${indent}if ${computedVarName}Kind == reflect.Slice || ${computedVarName}Kind == reflect.Array {`);
        lines.push(`${indent}\tif ${computedVarName}AsBytes, ${computedVarName}IsBytes := ${computedVarName}FieldV.Interface().([]byte); ${computedVarName}IsBytes {`);
        lines.push(`${indent}\t\t${computedVarName}Bytes = ${computedVarName}AsBytes`);
        lines.push(`${indent}\t} else {`);
        lines.push(`${indent}\t\t${computedVarName}Bytes = make([]byte, ${computedVarName}FieldV.Len())`);
        lines.push(`${indent}\t\tfor ${computedVarName}I := 0; ${computedVarName}I < ${computedVarName}FieldV.Len(); ${computedVarName}I++ {`);
        lines.push(`${indent}\t\t\t${computedVarName}Bytes[${computedVarName}I] = byte(${computedVarName}FieldV.Index(${computedVarName}I).Uint())`);
        lines.push(`${indent}\t\t}`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}} else if ${computedVarName}Kind == reflect.String {`);
        lines.push(`${indent}\t${computedVarName}Bytes = []byte(${computedVarName}FieldV.String())`);
        lines.push(`${indent}} else {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("crc32_of: field has unsupported kind %v for ${selector}<${filterType}>${remainingPath}", ${computedVarName}Kind)`);
        lines.push(`${indent}}`);
        lines.push(`${indent}${computedVarName} := uint32(runtime.CRC32(${computedVarName}Bytes))`);
      }

      return [...lines, ...generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent)];
    }
  }

  // Handle sum_of_sizes early - it has its own parent field lookups
  if (computedType === "sum_of_sizes") {
    const targets: string[] = computed.targets || [];
    lines.push(`${indent}// sum_of_sizes: Sum encoded sizes of ${targets.length} target field(s)`);
    lines.push(`${indent}var ${computedVarName} ${goType}`);

    for (const targetPath of targets) {
      const pathParentRef = parseParentPath(targetPath);
      if (!pathParentRef) {
        throw new Error(`sum_of_sizes target '${targetPath}' is not a parent reference`);
      }

      const { levelsUp, fieldName: targetFieldName } = pathParentRef;
      const targetVar = `${toGoFieldName(field.name)}_${toGoFieldName(targetFieldName)}_raw`;
      const sizeVar = `${toGoFieldName(field.name)}_${toGoFieldName(targetFieldName)}_size`;

      lines.push(`${indent}// Get size of ${targetPath}`);
      lines.push(`${indent}${targetVar}, ${targetVar}Ok := ctx.GetParentField(${levelsUp}, "${targetFieldName}")`);
      lines.push(`${indent}if !${targetVar}Ok {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("parent field '${targetFieldName}' not found for sum_of_sizes")`);
      lines.push(`${indent}}`);

      // Compute size based on type
      lines.push(`${indent}var ${sizeVar} int`);
      lines.push(`${indent}switch v := ${targetVar}.(type) {`);
      lines.push(`${indent}case []byte:  // []byte and []uint8 are the same type in Go`);
      lines.push(`${indent}\t${sizeVar} = len(v)`);
      lines.push(`${indent}case string:`);
      lines.push(`${indent}\t${sizeVar} = len([]byte(v))`);
      const rvVar = `${sizeVar}_rv`;
      lines.push(`${indent}default:`);
      lines.push(`${indent}\t// For slices and arrays, use reflection`);
      lines.push(`${indent}\t${rvVar} := reflect.ValueOf(v)`);
      lines.push(`${indent}\tif ${rvVar}.Kind() == reflect.Slice || ${rvVar}.Kind() == reflect.Array {`);
      lines.push(`${indent}\t\t// Sum the size of each element`);
      lines.push(`${indent}\t\tfor ${sizeVar}_i := 0; ${sizeVar}_i < ${rvVar}.Len(); ${sizeVar}_i++ {`);
      lines.push(`${indent}\t\t\t${sizeVar}_elem := ${rvVar}.Index(${sizeVar}_i).Interface()`);
      lines.push(`${indent}\t\t\tif sizable, ok := ${sizeVar}_elem.(interface{ CalculateSize() int }); ok {`);
      lines.push(`${indent}\t\t\t\t${sizeVar} += sizable.CalculateSize()`);
      lines.push(`${indent}\t\t\t} else {`);
      lines.push(`${indent}\t\t\t\t// Primitive types - estimate based on type`);
      lines.push(`${indent}\t\t\t\tswitch ${rvVar}.Index(${sizeVar}_i).Kind() {`);
      lines.push(`${indent}\t\t\t\tcase reflect.Uint8: ${sizeVar} += 1`);
      lines.push(`${indent}\t\t\t\tcase reflect.Uint16: ${sizeVar} += 2`);
      lines.push(`${indent}\t\t\t\tcase reflect.Uint32: ${sizeVar} += 4`);
      lines.push(`${indent}\t\t\t\tcase reflect.Uint64: ${sizeVar} += 8`);
      lines.push(`${indent}\t\t\t\tdefault: ${sizeVar} += 1`);
      lines.push(`${indent}\t\t\t\t}`);
      lines.push(`${indent}\t\t\t}`);
      lines.push(`${indent}\t\t}`);
      lines.push(`${indent}\t} else if sizable, ok := v.(interface{ CalculateSize() int }); ok {`);
      lines.push(`${indent}\t\t${sizeVar} = sizable.CalculateSize()`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}}`);
      lines.push(`${indent}${computedVarName} += ${goType}(${sizeVar})`);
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

    // Parse the parent reference to get the array
    const arrayParentRef = parseParentPath(target);
    if (!arrayParentRef) {
      throw new Error(`sum_of_type_sizes target '${target}' is not a parent reference`);
    }

    const { levelsUp, fieldName: arrayFieldName } = arrayParentRef;
    const arrayVar = `${toGoFieldName(field.name)}_array_raw`;

    lines.push(`${indent}${arrayVar}, ${arrayVar}Ok := ctx.GetParentField(${levelsUp}, "${arrayFieldName}")`);
    lines.push(`${indent}if !${arrayVar}Ok {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("parent field '${arrayFieldName}' not found for sum_of_type_sizes")`);
    lines.push(`${indent}}`);

    // Iterate array and sum sizes of matching elements
    const rvVar = `${toGoFieldName(field.name)}_rv`;
    lines.push(`${indent}// Iterate array and sum sizes of ${elementType} elements`);
    lines.push(`${indent}${rvVar} := reflect.ValueOf(${arrayVar})`);
    lines.push(`${indent}if ${rvVar}.Kind() == reflect.Slice || ${rvVar}.Kind() == reflect.Array {`);
    lines.push(`${indent}\tfor ${toGoFieldName(field.name)}_i := 0; ${toGoFieldName(field.name)}_i < ${rvVar}.Len(); ${toGoFieldName(field.name)}_i++ {`);
    lines.push(`${indent}\t\t${toGoFieldName(field.name)}_elem := ${rvVar}.Index(${toGoFieldName(field.name)}_i).Interface()`);
    lines.push(`${indent}\t\t// Check if element matches target type`);
    lines.push(`${indent}\t\tif typed, ok := ${toGoFieldName(field.name)}_elem.(*${goElementType}); ok {`);
    lines.push(`${indent}\t\t\t${computedVarName} += ${goType}(typed.CalculateSize())`);
    lines.push(`${indent}\t\t} else if typed, ok := ${toGoFieldName(field.name)}_elem.(${goElementType}); ok {`);
    lines.push(`${indent}\t\t\t${computedVarName} += ${goType}(typed.CalculateSize())`);
    lines.push(`${indent}\t\t}`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}}`);

    // Generate the write code and return early
    return [...lines, ...generateComputedFieldWrite(field, computedVarName, runtimeEndianness, indent)];
  }

  // Handle corresponding selectors with field access (e.g., ../blocks[corresponding<DataBlock>].payload)
  const correspondingWithFieldInfo = parseCorrespondingTarget(target);
  if (correspondingWithFieldInfo && correspondingWithFieldInfo.remainingPath) {
    const { levelsUp, arrayPath, filterType, remainingPath } = correspondingWithFieldInfo;
    const goFilterType = toGoTypeName(filterType);
    // Extract field name from remaining path (e.g., ".payload" -> "Payload")
    const fieldAccess = remainingPath.slice(1); // Remove leading "."
    const goFieldAccess = toGoFieldName(fieldAccess);

    lines.push(`${indent}// Corresponding correlation with field access: ${target}`);
    lines.push(`${indent}// Get the corresponding ${filterType} from ${arrayPath}, then access ${remainingPath}`);

    // Check for same-array vs cross-array correlation
    lines.push(`${indent}${computedVarName}Iter, ${computedVarName}IterOk := ctx.GetArrayIteration("${arrayPath}")`);
    lines.push(`${indent}var ${computedVarName}CorrelationIdx int`);
    lines.push(`${indent}if ${computedVarName}IterOk {`);
    lines.push(`${indent}\t// Same-array correlation: use type occurrence index`);
    if (containingTypeName) {
      lines.push(`${indent}\t${computedVarName}TypeIdx := ctx.GetTypeIndex("${arrayPath}", "${containingTypeName}")`);
      lines.push(`${indent}\tif ${computedVarName}TypeIdx == 0 {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("type occurrence index not found for ${containingTypeName} in ${arrayPath}")`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\t${computedVarName}CorrelationIdx = ${computedVarName}TypeIdx - 1 // Counter was incremented before encoding`);
    } else {
      lines.push(`${indent}\t${computedVarName}CorrelationIdx = ${computedVarName}Iter.Index`);
    }
    lines.push(`${indent}} else {`);
    lines.push(`${indent}\t// Cross-array correlation: use current array index from any containing array`);
    lines.push(`${indent}\t${computedVarName}AnyIter, ${computedVarName}AnyIterOk := ctx.GetAnyArrayIteration()`);
    lines.push(`${indent}\tif !${computedVarName}AnyIterOk {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("no array iteration context found for cross-array correlation to ${arrayPath}")`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\t${computedVarName}CorrelationIdx = ${computedVarName}AnyIter.Index`);
    lines.push(`${indent}}`);
    lines.push(`${indent}_ = ${computedVarName}Iter // May be nil in cross-array case`)

    // Get the array from parent context by searching all parents (like TypeScript)
    lines.push(`${indent}// Find the target array in parent context (search through all parents)`);
    lines.push(`${indent}${computedVarName}ArrayRaw, ${computedVarName}ArrayOk := ctx.FindParentField("${arrayPath}")`);
    lines.push(`${indent}if !${computedVarName}ArrayOk {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("array '${arrayPath}' not found in parent context")`);
    lines.push(`${indent}}`);

    // Iterate array to find the nth occurrence of filterType
    lines.push(`${indent}${computedVarName}Rv := reflect.ValueOf(${computedVarName}ArrayRaw)`);
    lines.push(`${indent}var ${computedVarName}TargetItem *${goFilterType}`);
    lines.push(`${indent}${computedVarName}OccurrenceCount := 0`);
    lines.push(`${indent}for ${computedVarName}i := 0; ${computedVarName}i < ${computedVarName}Rv.Len(); ${computedVarName}i++ {`);
    lines.push(`${indent}\t${computedVarName}Elem := ${computedVarName}Rv.Index(${computedVarName}i).Interface()`);
    lines.push(`${indent}\tif typed, ok := ${computedVarName}Elem.(*${goFilterType}); ok {`);
    lines.push(`${indent}\t\tif ${computedVarName}OccurrenceCount == ${computedVarName}CorrelationIdx {`);
    lines.push(`${indent}\t\t\t${computedVarName}TargetItem = typed`);
    lines.push(`${indent}\t\t\tbreak`);
    lines.push(`${indent}\t\t}`);
    lines.push(`${indent}\t\t${computedVarName}OccurrenceCount++`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}}`);
    lines.push(`${indent}if ${computedVarName}TargetItem == nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("corresponding ${filterType} at index %d not found in ${arrayPath}", ${computedVarName}CorrelationIdx)`);
    lines.push(`${indent}}`);

    // Access the field and compute based on type
    lines.push(`${indent}// Access ${remainingPath} from the target item`);
    const targetFieldAccess = `${computedVarName}TargetItem.${goFieldAccess}`;

    // Generate code based on computed type
    switch (computedType) {
      case "length_of":
        lines.push(`${indent}var ${computedVarName} ${goType}`);
        lines.push(`${indent}${computedVarName}FieldRv := reflect.ValueOf(${targetFieldAccess})`);
        lines.push(`${indent}if ${computedVarName}FieldRv.Kind() == reflect.Slice || ${computedVarName}FieldRv.Kind() == reflect.Array {`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(${computedVarName}FieldRv.Len())`);
        lines.push(`${indent}} else if ${computedVarName}FieldRv.Kind() == reflect.String {`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(${computedVarName}FieldRv.Len())`);
        lines.push(`${indent}} else {`);
        lines.push(`${indent}\t// Handle scalar types`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(${computedVarName}FieldRv.Uint())`);
        lines.push(`${indent}}`);
        break;

      case "count_of":
        lines.push(`${indent}var ${computedVarName} ${goType}`);
        lines.push(`${indent}${computedVarName}FieldRv := reflect.ValueOf(${targetFieldAccess})`);
        lines.push(`${indent}if ${computedVarName}FieldRv.Kind() == reflect.Slice || ${computedVarName}FieldRv.Kind() == reflect.Array {`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(${computedVarName}FieldRv.Len())`);
        lines.push(`${indent}} else {`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(${computedVarName}FieldRv.Uint())`);
        lines.push(`${indent}}`);
        break;

      case "crc32_of":
        // CRC32 of the field value from the corresponding item
        // Check if the field type is known at code-gen time to avoid type assertions
        if (isFieldByteArray(filterType, fieldAccess, schema)) {
          // Field is a []uint8 - directly compute CRC32 without type assertions
          lines.push(`${indent}${computedVarName} := ${goType}(runtime.CRC32(${targetFieldAccess}))`);
        } else {
          // Field type is complex - need to encode to bytes first
          lines.push(`${indent}var ${computedVarName} ${goType}`);
          lines.push(`${indent}if encoder, ok := ${targetFieldAccess}.(interface{ Encode() ([]byte, error) }); ok {`);
          lines.push(`${indent}\tif bytes, err := encoder.Encode(); err == nil {`);
          lines.push(`${indent}\t\t${computedVarName} = ${goType}(runtime.CRC32(bytes))`);
          lines.push(`${indent}\t}`);
          lines.push(`${indent}}`);
        }
        break;

      default:
        lines.push(`${indent}// Unsupported computed type '${computedType}' with corresponding field access`);
        lines.push(`${indent}var ${computedVarName} ${goType} = 0`);
    }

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
  lines.push(`${indent}\treturn nil, fmt.Errorf("parent field '${targetFieldName}' not found in context (${levelsUp} level(s) up)")`);
  lines.push(`${indent}}`);

  // Generate code based on computed type
  switch (computedType) {
    case "length_of": {
      // For length_of, we need to get the length of the parent field
      // The parent field could be an array, string, or scalar value
      lines.push(`${indent}var ${computedVarName} ${goType}`);
      lines.push(`${indent}switch v := ${computedVarName}Raw.(type) {`);

      if (computed.encoding) {
        // String with encoding - get byte length
        lines.push(`${indent}case string:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(len([]byte(v)))`);
        lines.push(`${indent}case []byte:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(len(v))`);
      } else {
        // Handle scalar values (copy the value) and slices (get length)
        lines.push(`${indent}case uint8:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
        lines.push(`${indent}case uint16:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
        lines.push(`${indent}case uint32:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
        lines.push(`${indent}case uint64:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
        lines.push(`${indent}case int8:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
        lines.push(`${indent}case int16:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
        lines.push(`${indent}case int32:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
        lines.push(`${indent}case int64:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(v)`);
        lines.push(`${indent}case []byte:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(len(v))`);
        lines.push(`${indent}case string:`);
        lines.push(`${indent}\t${computedVarName} = ${goType}(len(v))`);
      }

      lines.push(`${indent}default:`);
      lines.push(`${indent}\t// For other slice types, use reflection to get length`);
      lines.push(`${indent}\trv := reflect.ValueOf(v)`);
      lines.push(`${indent}\tif rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array {`);
      lines.push(`${indent}\t\t${computedVarName} = ${goType}(rv.Len())`);
      lines.push(`${indent}\t} else {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("parent field '${targetFieldName}' has unexpected type %T for length_of", v)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}}`);
      break;
    }

    case "count_of": {
      // For count_of, get the count of elements (or copy scalar value)
      lines.push(`${indent}var ${computedVarName} ${goType}`);
      lines.push(`${indent}switch v := ${computedVarName}Raw.(type) {`);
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
      lines.push(`${indent}\tif rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array {`);
      lines.push(`${indent}\t\t${computedVarName} = ${goType}(rv.Len())`);
      lines.push(`${indent}\t} else {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("parent field '${targetFieldName}' has unexpected type %T for count_of", v)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}}`);
      break;
    }

    case "position_of": {
      // Check if this is a first/last/corresponding selector
      const firstLastInfo = parseFirstLastTarget(target);
      const correspondingInfo = parseCorrespondingTarget(target);

      if (firstLastInfo) {
        // first/last selector - look up position from context
        const { arrayPath, filterType, selector } = firstLastInfo;
        const positionKey = `${arrayPath}_${filterType}`;
        lines.push(`${indent}// position_of with ${selector} selector - looking up from context`);
        lines.push(`${indent}_ = ${computedVarName}Raw // Using context for position lookup`);

        if (selector === "first") {
          lines.push(`${indent}${computedVarName}Pos, ${computedVarName}Ok := ctx.GetFirstPosition("${positionKey}")`);
        } else {
          lines.push(`${indent}${computedVarName}Pos, ${computedVarName}Ok := ctx.GetLastPosition("${positionKey}")`);
        }
        lines.push(`${indent}if !${computedVarName}Ok {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("position not found for ${selector}<${filterType}> in ${arrayPath}")`);
        lines.push(`${indent}}`);
        lines.push(`${indent}${computedVarName} := ${goType}(${computedVarName}Pos)`);
      } else if (correspondingInfo) {
        // corresponding selector - look up position using type occurrence index
        const { arrayPath, filterType } = correspondingInfo;
        const positionKey = `${arrayPath}_${filterType}`;
        lines.push(`${indent}// position_of with corresponding selector - looking up from context`);
        lines.push(`${indent}_ = ${computedVarName}Raw // Using context for position lookup`);

        // Use type occurrence index for same-array correlation
        if (containingTypeName) {
          // Verify array iteration context exists
          lines.push(`${indent}_, ${computedVarName}IterOk := ctx.GetArrayIteration("${arrayPath}")`);
          lines.push(`${indent}if !${computedVarName}IterOk {`);
          lines.push(`${indent}\treturn nil, fmt.Errorf("array iteration context not found for ${arrayPath}")`);
          lines.push(`${indent}}`);
          lines.push(`${indent}// Get type occurrence index for current type (${containingTypeName})`);
          lines.push(`${indent}${computedVarName}TypeIdx := ctx.GetTypeIndex("${arrayPath}", "${containingTypeName}")`);
          lines.push(`${indent}if ${computedVarName}TypeIdx == 0 {`);
          lines.push(`${indent}\treturn nil, fmt.Errorf("type occurrence index not found for ${containingTypeName} in ${arrayPath}")`);
          lines.push(`${indent}}`);
          lines.push(`${indent}${computedVarName}CorrelationIdx := ${computedVarName}TypeIdx - 1 // Counter was incremented before encoding`);
          lines.push(`${indent}${computedVarName}Pos, ${computedVarName}PosOk := ctx.GetPosition("${positionKey}", ${computedVarName}CorrelationIdx)`);
          lines.push(`${indent}if !${computedVarName}PosOk {`);
          lines.push(`${indent}\treturn nil, fmt.Errorf("position not found for corresponding<${filterType}> at index %d in ${arrayPath}", ${computedVarName}CorrelationIdx)`);
          lines.push(`${indent}}`);
        } else {
          // Fallback to array index if type name not available
          lines.push(`${indent}${computedVarName}ArrayIter, ${computedVarName}IterOk := ctx.GetArrayIteration("${arrayPath}")`);
          lines.push(`${indent}if !${computedVarName}IterOk {`);
          lines.push(`${indent}\treturn nil, fmt.Errorf("array iteration context not found for ${arrayPath}")`);
          lines.push(`${indent}}`);
          lines.push(`${indent}${computedVarName}Pos, ${computedVarName}PosOk := ctx.GetPosition("${positionKey}", ${computedVarName}ArrayIter.Index)`);
          lines.push(`${indent}if !${computedVarName}PosOk {`);
          lines.push(`${indent}\treturn nil, fmt.Errorf("position not found for corresponding<${filterType}> at index %d in ${arrayPath}", ${computedVarName}ArrayIter.Index)`);
          lines.push(`${indent}}`);
        }
        lines.push(`${indent}${computedVarName} := ${goType}(${computedVarName}Pos)`);
      } else {
        // Regular parent reference - position is current position + size of current field
        // The target field starts right after this struct in the parent, so we need:
        // current position + remaining bytes in this struct (which is just this field's size)
        const fieldSize = getStaticFieldSize(field);
        lines.push(`${indent}// position_of with parent reference - target starts after this field`);
        lines.push(`${indent}_ = ${computedVarName}Raw // Target field position computed from current offset`);
        if (fieldSize > 0) {
          lines.push(`${indent}${computedVarName} := ${goType}(encoder.Position() + ${fieldSize})`);
        } else {
          // Variable-size field - this shouldn't normally happen for position_of, but handle gracefully
          lines.push(`${indent}// WARNING: position_of with variable-size field - using current position`);
          lines.push(`${indent}${computedVarName} := ${goType}(encoder.Position())`);
        }
      }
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

  // Generate code to write the computed value
  switch (field.type) {
    case "uint8":
      lines.push(`${indent}encoder.WriteUint8(${computedVarName})`);
      break;
    case "uint16":
      lines.push(`${indent}encoder.WriteUint16(${computedVarName}, runtime.${runtimeEndianness})`);
      break;
    case "uint32":
      lines.push(`${indent}encoder.WriteUint32(${computedVarName}, runtime.${runtimeEndianness})`);
      break;
    case "uint64":
      lines.push(`${indent}encoder.WriteUint64(${computedVarName}, runtime.${runtimeEndianness})`);
      break;
    case "varlength": {
      const encoding = (field as any).encoding || "der";
      const methodMap: { [key: string]: string } = {
        'der': 'WriteVarlengthDER',
        'leb128': 'WriteVarlengthLEB128',
        'leb128_canonical': 'WriteVarlengthLEB128',
        'ebml': 'WriteVarlengthEBML',
        'vlq': 'WriteVarlengthVLQ'
      };
      const method = methodMap[encoding] || 'WriteVarlengthDER';
      if (method === 'WriteVarlengthVLQ') {
        lines.push(`${indent}if err := encoder.WriteVarlengthVLQ(uint64(${computedVarName})); err != nil { return nil, err }`);
      } else {
        lines.push(`${indent}encoder.${method}(uint64(${computedVarName}))`);
      }
      break;
    }
    default:
      throw new Error(`Unsupported field type for computed field: ${field.type}`);
  }

  return lines;
}

/**
 * Maps a primitive type name to Go type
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
    case "varlength": return "uint64"; // Variable-length integers use uint64
    default: return "uint32"; // Default for unknown types
  }
}

/**
 * Converts a count expression to Go code.
 * E.g., "max - min + 1" becomes "int(result.Max) - int(result.Min) + 1"
 */
function convertCountExprToGo(countExpr: string): string {
  // Find all field references (identifiers that are not operators or numbers)
  // Field names are identifiers like "min", "max", "width", "height"
  // but not keywords like "int" or operators
  const operators = new Set(['+', '-', '*', '/', '%', '(', ')', ' ']);
  const keywords = new Set(['int', 'uint', 'uint8', 'uint16', 'uint32', 'uint64']);

  let result = '';
  let currentToken = '';

  for (let i = 0; i <= countExpr.length; i++) {
    const char = countExpr[i] || '';

    if (operators.has(char) || char === '' || /\d/.test(char) && currentToken === '') {
      // End of token or number starting
      if (currentToken !== '') {
        // Check if this is a field reference (not a number or keyword)
        if (!/^\d+$/.test(currentToken) && !keywords.has(currentToken.toLowerCase())) {
          // It's a field reference (may be dotted, e.g. header.rows) - convert to Go
          const goFieldPath = currentToken.split(".").map(toGoFieldName).join(".");
          result += `int(result.${goFieldPath})`;
        } else {
          result += currentToken;
        }
        currentToken = '';
      }

      // Handle numbers that start after operators
      if (/\d/.test(char)) {
        currentToken = char;
      } else {
        result += char;
      }
    } else {
      currentToken += char;
    }
  }

  return result;
}

/**
 * Collects all choice definitions from array fields in the schema.
 * Returns a map of choice interface name -> choice definition
 * Each choice array gets a unique interface name based on containing type and field name.
 */
function collectChoiceTypes(schema: BinarySchema): Map<string, { choices: Array<{ type: string }>, discriminatorType: string, discriminatorEndianness: string }> {
  const choiceTypes = new Map<string, { choices: Array<{ type: string }>, discriminatorType: string, discriminatorEndianness: string }>();
  const globalEndianness = schema.config?.endianness || "big_endian";

  for (const [typeName, typeDef] of Object.entries(schema.types)) {
    if ("sequence" in typeDef) {
      for (const field of typeDef.sequence) {
        if (field.type === "array" && (field as any).items?.type === "choice") {
          const items = (field as any).items;
          const choices = items.choices || [];

          // Generate a unique name for this choice interface based on type and field
          const fieldName = toGoFieldName(field.name);
          const choiceName = `${typeName}_${fieldName}_Choice`;

          // Auto-detect discriminator from first choice type
          let discriminatorType = "uint8";
          let discriminatorEndianness = globalEndianness;

          if (choices.length > 0) {
            const firstChoiceType = schema.types[choices[0].type];
            if (firstChoiceType && 'sequence' in firstChoiceType && firstChoiceType.sequence.length > 0) {
              const firstField = firstChoiceType.sequence[0];
              discriminatorType = firstField.type;
              discriminatorEndianness = (firstField as any).endianness || globalEndianness;
            }
          }

          choiceTypes.set(choiceName, { choices, discriminatorType, discriminatorEndianness });
        }

        // Also collect inline choice fields (direct sequence fields, not inside arrays)
        if (field.type === "choice") {
          const choices = (field as any).choices || [];
          const fieldName = toGoFieldName(field.name);
          const choiceName = `${typeName}_${fieldName}_Choice`;

          let discriminatorType = "uint8";
          let discriminatorEndianness = globalEndianness;

          if (choices.length > 0) {
            const firstChoiceType = schema.types[choices[0].type];
            if (firstChoiceType && 'sequence' in firstChoiceType && firstChoiceType.sequence.length > 0) {
              const firstField = firstChoiceType.sequence[0];
              discriminatorType = firstField.type;
              discriminatorEndianness = (firstField as any).endianness || globalEndianness;
            }
          }

          choiceTypes.set(choiceName, { choices, discriminatorType, discriminatorEndianness });
        }
      }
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
  lines.push(`\tCalculateSize() int`);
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
  const schema = monomorphizeTemplates(schemaInput);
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

  // Check if we need io import (only for nested structs that need Encode())
  const needsIOImport = hasNestedStructs(schema);

  // Collect choice types from the schema
  const choiceTypes = collectChoiceTypes(schema);

  // Check if we need reflect import (for parent reference computed fields)
  const needsReflectImport = hasParentReferenceComputedFields(schema);

  // Check if we need unicode/utf16 import (for UTF-16 string encoding)
  const needsUTF16Import = hasUTF16Strings(schema);

  // Package and imports
  lines.push(`package ${pkg}`);
  lines.push(``);
  lines.push(`import (`);
  lines.push(`\t"fmt"`);
  if (needsIOImport) {
    lines.push(`\t"io"`);
  }
  if (needsReflectImport) {
    lines.push(`\t"reflect"`);
  }
  if (needsUTF16Import) {
    lines.push(`\t"unicode/utf16"`);
  }
  lines.push(`\t"${runtimePkg}"`);
  lines.push(`)`);
  lines.push(``);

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

  return {
    code: lines.join("\n"),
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
  lines.push(`func (m ${goName}) EncodeWithContext(ctx *runtime.EncodingContext) ([]byte, error) {`);
  lines.push(`\tencoder := runtime.NewBitStreamEncoder(runtime.${runtimeBitOrder})`);
  if (repr === "uint8") {
    lines.push(`\tencoder.WriteUint8(uint8(m))`);
  } else if (repr === "uint16") {
    lines.push(`\tencoder.WriteUint16(uint16(m), runtime.${runtimeEndianness})`);
  } else {
    lines.push(`\tencoder.WriteUint32(uint32(m), runtime.${runtimeEndianness})`);
  }
  lines.push(`\treturn encoder.Finish(), nil`);
  lines.push(`}`);
  lines.push(``);

  // CalculateSize method
  lines.push(`func (m ${goName}) CalculateSize() int {`);
  lines.push(`\treturn ${sizeBytes}`);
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
  const allValues = Object.values(variants).join(", ");
  lines.push(`\tswitch val {`);
  lines.push(`\tcase ${allValues}:`);
  lines.push(`\t\tresult := ${goName}(val)`);
  lines.push(`\t\treturn &result, nil`);
  lines.push(`\tdefault:`);
  lines.push(`\t\treturn nil, fmt.Errorf("invalid ${goName} value: %d", val)`);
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
    return lines;
  }

  // Non-string type aliases: wrap in struct with a single field "Value"
  const field: Field = {
    name: "value",
    type: typeDef.type,
    ...typeDef
  };

  lines.push(...generateStruct(name, [field], undefined, schema));
  lines.push(...generateEncodeMethod(name, [field], defaultEndianness, defaultBitOrder, schema));
  lines.push(...generateCalculateSizeMethod(name, [field], schema));
  lines.push(...generateDecodeFunction(name, [field], defaultEndianness, schema, defaultBitOrder));

  return lines;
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
  lines.push(`\tCalculateSize() int`);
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

  if (discriminator.peek) {
    // Peek-based discriminator
    const peekType = discriminator.peek;
    const endianness = discriminator.endianness || defaultEndianness;
    const runtimeEndianness = mapEndianness(endianness);

    // Peek at discriminator value
    switch (peekType) {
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

    // Generate switch for each variant
    let isFirst = true;
    for (const variant of variants) {
      if (variant.when) {
        // Parse the condition (e.g., "value == 0x01" -> "discriminator == 0x01")
        // Also convert JavaScript operators to Go (=== to ==, !== to !=)
        // Convert JS single-quoted strings to Go double-quoted strings
        let condition = variant.when.replace(/\bvalue\b/g, 'discriminator');
        condition = condition.replace(/===/g, '==').replace(/!==/g, '!=');
        condition = condition.replace(/'([^']*)'/g, '"$1"');
        const ifKeyword = isFirst ? "if" : "} else if";
        isFirst = false;

        const variantTypeName = toGoTypeName(variant.type);
        lines.push(`\t${ifKeyword} ${condition} {`);
        lines.push(`\t\treturn decode${variantTypeName}WithDecoder(decoder)`);
      }
    }

    if (!isFirst) {
      lines.push(`\t} else {`);
      lines.push(`\t\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown discriminator: %v", discriminator)`);
      lines.push(`\t}`);
    }
  } else if (discriminator.field) {
    // Standalone decode cannot access the parent's discriminator field; callers dispatch inline via generateDecodeStandaloneDUFieldDiscriminator.
    lines.push(`\treturn nil, fmt.Errorf("field-based discriminator requires parent struct context")`);
  } else {
    lines.push(`\treturn nil, fmt.Errorf("no discriminator specified for union")`);
  }

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Checks if schema has nested struct types (which require io import)
 */
function hasNestedStructs(schema: BinarySchema): boolean {
  // Always return false for now - io import is never actually used
  // We encode nested structs by calling their Encode() method which returns []byte
  return false;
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
    const fieldName = toGoFieldName(field.name);
    lines.push(`\t${fieldName} ${goType}`);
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
 * Generate content-first encoding for from_after_field computed fields
 * This encodes all fields after the specified field to a temp buffer first,
 * then writes the length prefix, then the buffered content.
 *
 * @param targetEncoder - The encoder to write the computed length and content to.
 *                        For top-level, this is "encoder". For nested calls, this is
 *                        the outer tempEncoder variable name.
 */
function generateFromAfterFieldEncoding(
  fields: Field[],
  fromAfterFieldIndex: number,
  computedFieldIndex: number,
  computedField: Field,
  defaultEndianness: string,
  defaultBitOrder: string,
  indent: string,
  schema?: BinarySchema,
  nestingLevel: number = 0,
  targetEncoder: string = "encoder"
): string[] {
  const lines: string[] = [];
  const fieldAny = computedField as any;
  const fromAfterFieldName = fieldAny.computed.from_after_field;
  const runtimeBitOrder = mapBitOrder(defaultBitOrder);

  // Use unique variable names for nested from_after_field contexts
  const tempEncoderVar = nestingLevel === 0 ? "tempEncoder" : `tempEncoder${nestingLevel}`;
  const contentBytesVar = nestingLevel === 0 ? "contentBytes" : `contentBytes${nestingLevel}`;

  lines.push(`${indent}// Content-first encoding for from_after_field: compute size of fields after '${fromAfterFieldName}'`);
  lines.push(`${indent}${tempEncoderVar} := runtime.NewBitStreamEncoder(runtime.${runtimeBitOrder})`);
  lines.push(``);

  // Find all fields after from_after_field (excluding the computed field itself)
  const fieldsAfter = fields.slice(fromAfterFieldIndex + 1);

  // Keep track of fields to skip (already encoded)
  const encodedFieldIndices = new Set<number>();

  for (let i = 0; i < fieldsAfter.length; i++) {
    const afterField = fieldsAfter[i];
    const afterFieldAny = afterField as any;
    const actualIndex = fromAfterFieldIndex + 1 + i;

    // Skip the computed field itself
    if (actualIndex === computedFieldIndex) {
      continue;
    }

    // Skip if this is a nested from_after_field - it will handle its own remaining fields
    if (hasFromAfterField(afterField)) {
      // Mark all remaining fields as handled by this nested from_after_field
      for (let j = i; j < fieldsAfter.length; j++) {
        encodedFieldIndices.add(fromAfterFieldIndex + 1 + j);
      }
      // Generate recursive from_after_field encoding
      // Pass the current tempEncoderVar as the target encoder for the nested call
      const nestedFromAfterIndex = fields.findIndex(f => f.name === afterFieldAny.computed.from_after_field);
      lines.push(...generateFromAfterFieldEncoding(
        fields,
        nestedFromAfterIndex,
        actualIndex,
        afterField,
        defaultEndianness,
        defaultBitOrder,
        indent,
        schema,
        nestingLevel + 1,
        tempEncoderVar  // Nested from_after_field writes to outer tempEncoder
      ));
      break;
    }

    encodedFieldIndices.add(actualIndex);

    // Generate encoding for this field to the temp encoder
    // Replace 'encoder' with the temp encoder variable name
    const fieldLines = generateEncodeField(afterField, defaultEndianness, indent, fields, actualIndex, schema);
    for (const line of fieldLines) {
      lines.push(line.replace(/\bencoder\./g, `${tempEncoderVar}.`));
    }
  }

  lines.push(``);
  lines.push(`${indent}// Get the encoded content bytes`);
  lines.push(`${indent}${contentBytesVar} := ${tempEncoderVar}.Finish()`);
  lines.push(``);

  // Write the varlength length
  const encoding = fieldAny.encoding || "der";
  let writeMethod: string;
  switch (encoding) {
    case "der":
      writeMethod = "WriteVarlengthDER";
      break;
    case "leb128":
    case "leb128_canonical":
      writeMethod = "WriteVarlengthLEB128";
      break;
    case "ebml":
      writeMethod = "WriteVarlengthEBML";
      break;
    case "vlq":
      writeMethod = "WriteVarlengthVLQ";
      break;
    default:
      writeMethod = "WriteVarlengthDER";
  }

  lines.push(`${indent}// Write the computed length (${encoding}) to ${targetEncoder}`);
  if (writeMethod === "WriteVarlengthVLQ") {
    lines.push(`${indent}if err := ${targetEncoder}.WriteVarlengthVLQ(uint64(len(${contentBytesVar}))); err != nil { return nil, err }`);
  } else {
    lines.push(`${indent}${targetEncoder}.${writeMethod}(uint64(len(${contentBytesVar})))`);
  }
  lines.push(``);

  lines.push(`${indent}// Write the buffered content to ${targetEncoder}`);
  lines.push(`${indent}${targetEncoder}.WriteBytes(${contentBytesVar})`);
  lines.push(``);

  return lines;
}

/**
 * Returns true if any type in `schema` reads from `EncodingContext` during
 * encoding (parent `../` refs, `first<T>`/`last<T>`/`corresponding<T>`
 * selectors, or `back_reference` compression dictionaries). Schemas that don't
 * use any of those skip `parentFields` map + `EncodingContext` allocations.
 */
function schemaNeedsEncodeContext(schema?: BinarySchema): boolean {
  if (!schema || !schema.types) return true;
  const hasCtxRef = (s: unknown): boolean =>
    typeof s === "string" && (s.includes("../") || s.includes("<") || s.includes("["));
  const scanNode = (node: any): boolean => {
    if (!node || typeof node !== "object") return false;
    if (node.type === "back_reference") return true;
    if (node.computed) {
      if (hasCtxRef(node.computed.target)) return true;
      if (Array.isArray(node.computed.targets) && node.computed.targets.some(hasCtxRef)) return true;
    }
    if (hasCtxRef(node.length_field) || hasCtxRef(node.count_field)) return true;
    if (typeof node.conditional === "string" && node.conditional.includes("../")) return true;
    if (Array.isArray(node.sequence) && node.sequence.some(scanNode)) return true;
    if (node.items && scanNode(node.items)) return true;
    if (node.value_type && typeof node.value_type === "object" && scanNode(node.value_type)) return true;
    if (Array.isArray(node.variants) && node.variants.some(scanNode)) return true;
    if (Array.isArray(node.choices) && node.choices.some(scanNode)) return true;
    return false;
  };
  for (const typeDef of Object.values(schema.types)) {
    if (scanNode(typeDef)) return true;
  }
  return false;
}

/**
 * Generates an Encode method for a struct
 */
function generateEncodeMethod(name: string, fields: Field[], defaultEndianness: string, defaultBitOrder: string = "msb_first", schema?: BinarySchema): string[] {
  const runtimeBitOrder = mapBitOrder(defaultBitOrder);
  const bodyLines: string[] = [];
  const lines = bodyLines;

  // Add pre-pass for array fields that need position tracking
  if (schema) {
    for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex++) {
      const field = fields[fieldIndex];
      if (field.type !== "array") continue;
      const fieldAny = field as any;
      const items = fieldAny.items;
      if (!items) continue;

      // Check if this array needs position tracking
      const trackingTypes = detectArraysNeedingPositionTracking(schema);
      const typesToTrack = trackingTypes.get(field.name);
      if (!typesToTrack || typesToTrack.size === 0) continue;

      const goFieldName = toGoFieldName(field.name);
      const isChoiceArray = items.type === "choice";

      // Calculate initial offset as sum of sizes of all fields BEFORE this array field
      let staticOffset = 0;
      const dynamicOffsetParts: string[] = [];
      for (let i = 0; i < fieldIndex; i++) {
        const precedingField = fields[i];
        const fieldSize = getStaticFieldSize(precedingField, schema);
        if (fieldSize > 0) {
          staticOffset += fieldSize;
        } else {
          // Variable-size field - need to compute dynamically
          const goName = toGoFieldName(precedingField.name);
          const precedingType = (precedingField as any).type;
          if (schema && typeof precedingType === "string" && isStringTypeAlias(precedingType, schema)) {
            // String type alias — inline size calculation
            const strDef = schema.types[precedingType] as any;
            const strKind = strDef.kind || "null_terminated";
            if (strKind === "fixed") {
              dynamicOffsetParts.push(`${strDef.length || 0}`);
            } else if (strKind === "length_prefixed") {
              dynamicOffsetParts.push(`${goLengthPrefixSizeExpr(strDef, `len([]byte(m.${goName}))`)} + len([]byte(m.${goName}))`);
            } else if (strKind === "null_terminated") {
              dynamicOffsetParts.push(`len([]byte(m.${goName})) + 1`);
            } else {
              dynamicOffsetParts.push(`len([]byte(m.${goName}))`);
            }
          } else {
            dynamicOffsetParts.push(`m.${goName}.CalculateSize()`);
          }
        }
      }
      // Build the offset expression
      let initialOffsetCode: string;
      if (staticOffset === 0 && dynamicOffsetParts.length === 0) {
        initialOffsetCode = "encoder.Position()";
      } else if (dynamicOffsetParts.length === 0) {
        initialOffsetCode = `${staticOffset}`;
      } else if (staticOffset === 0) {
        initialOffsetCode = dynamicOffsetParts.join(" + ");
      } else {
        initialOffsetCode = `${staticOffset} + ${dynamicOffsetParts.join(" + ")}`;
      }

      lines.push(`\t// Pre-pass: compute positions for ${field.name} array (first/last selectors)`);
      lines.push(`\t${field.name}_offset := ${initialOffsetCode}`);

      // Account for length prefix if present
      const kind = fieldAny.kind;
      if (kind === "length_prefixed" || kind === "length_prefixed_items") {
        const lengthSize = goLengthPrefixSizeExpr(fieldAny, `len(m.${goFieldName})`);
        lines.push(`\t${field.name}_offset += ${lengthSize} // Account for length prefix`);
      }

      // Loop through array items
      lines.push(`\tfor _, ${field.name}_prepass_item := range m.${goFieldName} {`);

      if (isChoiceArray) {
        // For choice arrays, check item type dynamically
        for (const typeName of typesToTrack) {
          const goTypeName = toGoTypeName(typeName);
          lines.push(`\t\tif _, ok := ${field.name}_prepass_item.(*${goTypeName}); ok {`);
          lines.push(`\t\t\tchildCtx.TrackPosition("${field.name}_${typeName}", ${field.name}_offset)`);
          lines.push(`\t\t}`);
        }
      } else {
        // For single-type arrays, all items are the same type
        const itemTypeName = items.type;
        if (typesToTrack.has(itemTypeName)) {
          lines.push(`\t\tchildCtx.TrackPosition("${field.name}_${itemTypeName}", ${field.name}_offset)`);
        }
      }

      // Measure size by encoding to temp or using CalculateSize
      lines.push(`\t\t// Advance offset by item size`);
      lines.push(`\t\t${field.name}_offset += ${field.name}_prepass_item.CalculateSize()`);
      lines.push(`\t}`);
      lines.push(``);
    }
  }

  // Generate encoding logic for each field
  // Track which fields have been encoded (for from_after_field handling)
  const encodedFields = new Set<number>();

  // Stateful accumulator for field_id_delta computed fields (Thrift-style field-id
  // deltas). One per struct, advances only for fields actually emitted.
  if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
    lines.push(`\t__fieldIdAcc := 0`);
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
        defaultBitOrder,
        "\t",
        schema
      ));

      // Mark all fields after from_after_field as encoded
      for (let j = fromAfterIndex + 1; j < fields.length; j++) {
        encodedFields.add(j);
      }

      continue;
    }

    lines.push(...generateEncodeField(field, defaultEndianness, "\t", fields, i, schema, name));
  }

  bodyLines.push(``);
  bodyLines.push(`\treturn encoder.Finish(), nil`);
  bodyLines.push(`}`);
  bodyLines.push(``);

  const usesChildCtx = bodyLines.some(l => /\bchildCtx\b/.test(l));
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
  out.push(`func (m *${name}) EncodeWithContext(ctx *runtime.EncodingContext) ([]byte, error) {`);
  out.push(`\tencoder := runtime.NewBitStreamEncoder(runtime.${runtimeBitOrder})`);
  out.push(``);

  if (usesChildCtx) {
    out.push(`\t// Build parent context for nested struct encoding`);
    out.push(`\tparentFields := map[string]interface{}{`);
    for (const field of fields) {
      // Skip padding fields - they don't exist in the struct
      if (field.type === "padding") continue;
      // Skip computed fields - they don't exist in the struct
      if ((field as any).computed) continue;
      const goFieldName = toGoFieldName(field.name);
      out.push(`\t\t"${field.name}": m.${goFieldName},`);
    }
    out.push(`\t}`);
    out.push(`\tchildCtx := ctx.ExtendWithParent(parentFields)`);
    out.push(`\t_ = childCtx // Used by nested struct encoding`);
    out.push(``);
  }

  out.push(...bodyLines);
  return out;
}

/**
 * Generates a CalculateSize method for a struct
 * Used for multi-pass encoding (from_after_field) and buffer pre-allocation
 */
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
 * A field whose wire size is not a function of its schema alone: a compressed
 * region depends on the codec's output, and a back_reference is either a
 * pointer or the literal target depending on the message's dictionary.
 */
function fieldHasContextDependentSize(field: Field, schema: BinarySchema): boolean {
  const fieldAny = field as any;
  const types = [fieldAny.type, fieldAny.items?.type, fieldAny.value_type?.type];
  return types.some((t) => t === "compressed" || t === "back_reference") || isInlineByteFramedArray(field, schema);
}

/**
 * A byte_length_prefixed array whose items are encoded inline and have no fixed
 * width (strings, nested arrays, varlengths, bits, ...): neither their count nor
 * a method on the item gives the byte length, so the items have to be encoded.
 */
function isInlineByteFramedArray(field: any, schema: BinarySchema | undefined): boolean {
  if (field.type !== "array" || field.kind !== "byte_length_prefixed") return false;
  const itemType = field.items?.type;
  if (schema && typeof itemType === "string" && isStringTypeAlias(itemType, schema)) return true;
  return isBuiltinFieldType(itemType)
    && itemType !== "choice" && itemType !== "discriminated_union"
    && getPrimitiveSize(itemType) === 0;
}

function generateCalculateSizeMethod(name: string, fields: Field[], schema: BinarySchema): string[] {
  const lines: string[] = [];

  // Check if this type has any from_after_field computed fields
  const hasFromAfterField = fields.some(f => {
    const fieldAny = f as any;
    return fieldAny.computed?.type === "length_of" && fieldAny.computed?.from_after_field;
  });
  const hasContextDependentField = fields.some((f) => fieldHasContextDependentSize(f, schema));

  lines.push(`func (m *${name}) CalculateSize() int {`);

  if (hasFromAfterField || hasContextDependentField) {
    // Sizes that aren't static (from_after_field, compressed, back_reference)
    // are measured by encoding the value
    lines.push(`\t// Size is not static for this type - encode to get exact size`);
    lines.push(`\tbytes, _ := m.Encode()`);
    lines.push(`\treturn len(bytes)`);
  } else {
    // Generate per-field size lines, then fold constant runs so an all-fixed
    // struct collapses to a single `size += N` / a bare `return N`.
    const fieldLines: string[] = [];
    for (const field of fields) {
      fieldLines.push(...generateFieldSizeCalculation(field, schema, "\t"));
    }
    const { lines: folded, sole } = foldConstantSizeLinesGo(fieldLines);

    if (sole !== null) {
      const comment = sole.comment ? ` // ${sole.comment}` : "";
      lines.push(`\treturn ${sole.value}${comment}`);
      lines.push(`}`);
      lines.push(``);
      return lines;
    }

    lines.push(`\tsize := 0`);
    lines.push(``);
    lines.push(...folded);

    lines.push(``);
    lines.push(`\treturn size`);
  }

  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Generates size calculation code for a single field
 */
function generateFieldSizeCalculation(field: Field, schema: BinarySchema, indent: string): string[] {
  const lines: string[] = [];
  const fieldAny = field as any;
  const fieldName = toGoFieldName(fieldAny.name);

  // Handle conditional fields
  if (fieldAny.if) {
    const condition = convertConditionalToGo(fieldAny.if, "m");
    lines.push(`${indent}if ${condition} {`);
    lines.push(...generateFieldSizeCalculationImpl(field, schema, indent + "\t"));
    lines.push(`${indent}}`);
  } else {
    lines.push(...generateFieldSizeCalculationImpl(field, schema, indent));
  }

  return lines;
}

/**
 * Implementation of field size calculation
 */
function generateFieldSizeCalculationImpl(field: Field, schema: BinarySchema, indent: string): string[] {
  const lines: string[] = [];
  const fieldAny = field as any;
  const fieldName = toGoFieldName(fieldAny.name);
  const fieldType = field.type;

  // Handle padding fields - compute alignment dynamically
  if (fieldType === "padding") {
    const alignTo = fieldAny.align_to || 4;
    lines.push(`${indent}// ${fieldName} alignment padding (can't calculate statically)`);
    // Padding size depends on current position which isn't available during size calculation
    // For now, we skip it - the from_after_field approach will encode to get exact size
    return lines;
  }

  // Handle computed fields - they still take up space in the encoded output
  if (fieldAny.computed) {
    return generateComputedFieldSize(field, indent);
  }

  // Handle const fields (fixed size)
  if (fieldAny.const !== undefined) {
    if (fieldType === "string" && fieldAny.kind === "fixed") {
      lines.push(`${indent}size += ${fieldAny.length} // ${fieldName} (string const)`);
      return lines;
    }
    if (fieldType === "array" && Array.isArray(fieldAny.const)) {
      const itemType = fieldAny.items?.type;
      const itemSizes: Record<string, number> = {
        uint8: 1, int8: 1, bool: 1,
        uint16: 2, int16: 2,
        uint32: 4, int32: 4, float32: 4,
        uint64: 8, int64: 8, float64: 8,
      };
      const elemSize = itemSizes[itemType];
      const len = fieldAny.length ?? fieldAny.const.length;
      if (elemSize !== undefined) {
        lines.push(`${indent}size += ${len * elemSize} // ${fieldName} (array const)`);
        return lines;
      }
      throw new Error(`Go generator: unsupported const array item type '${itemType}' for field '${fieldName}'`);
    }
    return generatePrimitiveFieldSize(fieldType, fieldName, indent, "(const)");
  }

  // Handle optional fields
  if (fieldType === "optional") {
    const vt = fieldAny.value_type;
    let innerType: string;
    let innerFieldAny: any;
    if (typeof vt === "object") {
      // Inline type object
      innerType = vt.type;
      innerFieldAny = vt;
    } else if (schema && isStringTypeAlias(vt, schema)) {
      // String type alias — inline the string config
      const typeDef = schema.types[vt] as any;
      innerType = "string";
      innerFieldAny = typeDef;
    } else {
      innerType = vt || "uint8";
      innerFieldAny = fieldAny;
    }
    const presenceType = fieldAny.presence_type || "uint8";
    lines.push(`${indent}if m.${fieldName} != nil {`);
    // Size of presence indicator (1 = present)
    lines.push(...generatePrimitiveFieldSize(presenceType, fieldName, indent + "\t", "(presence)"));
    // Size of actual value
    // For primitives and strings, dereference the pointer to get the value (e.g., *m.Name for len())
    // For composite types (structs, unions), use the pointer directly — Go auto-dereferences for method calls
    const isPrimitiveOrString = isPrimitiveType(innerType) || innerType === "string";
    const sizeValueExpr = isPrimitiveOrString ? `*m.${fieldName}` : `m.${fieldName}`;
    lines.push(...generateFieldSizeForType(innerType, sizeValueExpr, schema, indent + "\t", innerFieldAny));
    lines.push(`${indent}} else {`);
    // Size of presence indicator (0 = absent)
    lines.push(...generatePrimitiveFieldSize(presenceType, fieldName, indent + "\t", "(absence)"));
    lines.push(`${indent}}`);
    return lines;
  }

  // Handle regular field types
  lines.push(...generateFieldSizeForType(fieldType, `m.${fieldName}`, schema, indent, fieldAny));

  return lines;
}

/**
 * Generate size for computed fields (they still occupy space)
 */
function generateComputedFieldSize(field: Field, indent: string): string[] {
  const lines: string[] = [];
  const fieldAny = field as any;
  const fieldName = toGoFieldName(fieldAny.name);
  const fieldType = field.type;

  // Computed fields still write their value, so they take up space
  return generatePrimitiveFieldSize(fieldType, fieldName, indent, "(computed)");
}

/**
 * Generate size calculation for primitive types
 */
function generatePrimitiveFieldSize(fieldType: string, fieldName: string, indent: string, comment: string = ""): string[] {
  const lines: string[] = [];
  const commentSuffix = comment ? ` // ${fieldName} ${comment}` : ` // ${fieldName}`;

  switch (fieldType) {
    case "uint8":
    case "int8":
    case "bool":
      lines.push(`${indent}size += 1${commentSuffix}`);
      break;
    case "uint16":
    case "int16":
      lines.push(`${indent}size += 2${commentSuffix}`);
      break;
    case "uint32":
    case "int32":
    case "float32":
      lines.push(`${indent}size += 4${commentSuffix}`);
      break;
    case "uint64":
    case "int64":
    case "float64":
      lines.push(`${indent}size += 8${commentSuffix}`);
      break;
    case "varlength":
      // const/computed/presence varlength fields are always unsigned (DER-style).
      lines.push(`${indent}// ${fieldName}: varlength size calculation`);
      lines.push(`${indent}size += runtime.VarlengthDERSize(m.${fieldName})`);
      break;
    default:
      // Unknown primitive type, assume 1 byte
      lines.push(`${indent}size += 1 // ${fieldName} (unknown primitive, assuming 1 byte)`);
      break;
  }

  return lines;
}

/**
 * Generate size calculation for any field type
 */
function generateFieldSizeForType(fieldType: string, valueExpr: string, schema: BinarySchema, indent: string, fieldAny: any): string[] {
  const lines: string[] = [];
  const fieldName = valueExpr.replace(/^m\./, "").replace(/^\*/, "");

  // User-defined type references resolve here so the switch stays exhaustive
  // over the built-in keywords (see schema/field-types.ts).
  if (!isBuiltinFieldType(fieldType)) {
    lines.push(...generateTypeReferenceSizeCalculation(fieldType, valueExpr, fieldName, schema, indent, fieldAny));
    return lines;
  }

  switch (fieldType) {
    case "uint8":
    case "int8":
    case "bool":
      lines.push(`${indent}size += 1 // ${fieldName}`);
      break;
    case "uint16":
    case "int16":
      lines.push(`${indent}size += 2 // ${fieldName}`);
      break;
    case "uint32":
    case "int32":
    case "float32":
      lines.push(`${indent}size += 4 // ${fieldName}`);
      break;
    case "uint64":
    case "int64":
    case "float64":
      lines.push(`${indent}size += 8 // ${fieldName}`);
      break;
    case "bytes": {
      // Bytes is sugar for array<uint8> - delegate to array size calculation
      const syntheticArrayField = { ...fieldAny, type: "array", items: { type: "uint8" } };
      lines.push(...generateArraySizeCalculation(syntheticArrayField, valueExpr, schema, indent));
      break;
    }
    case "bit":
    case "int": {
      // Bitfields - size depends on bit count, converted to bytes
      const bitSize = fieldAny.size || 1;
      // Bitfields contribute to the byte count but are bit-packed
      // For size calculation, we round up to the nearest byte
      // Actually, since bits are packed, we should track bit position
      // For now, we'll just note this - proper implementation needs bit tracking
      lines.push(`${indent}// ${fieldName}: ${bitSize} bits (bitfield)`);
      break;
    }
    case "bitfield": {
      // Bitfield container - sum of all sub-field bits, rounded up to bytes
      const bitfieldFields = fieldAny.fields || [];
      let totalBits = 0;
      for (const subField of bitfieldFields) {
        totalBits += subField.size || 1;
      }
      const byteSize = Math.ceil(totalBits / 8);
      lines.push(`${indent}size += ${byteSize} // ${fieldName} (bitfield: ${totalBits} bits)`);
      break;
    }
    case "varlength": {
      lines.push(`${indent}size += ${goVarlengthSizeExpr(fieldAny?.encoding, valueExpr)} // ${fieldName}`);
      break;
    }
    case "string": {
      const kind = fieldAny.kind || "null_terminated";
      if (kind === "null_terminated") {
        lines.push(`${indent}size += len(${valueExpr}) + 1 // ${fieldName} (null-terminated string)`);
      } else if (kind === "length_prefixed") {
        const prefixSize = goLengthPrefixSizeExpr(fieldAny, `len(${valueExpr})`);
        lines.push(`${indent}size += ${prefixSize} + len(${valueExpr}) // ${fieldName} (length-prefixed string)`);
      } else if (kind === "field_referenced") {
        lines.push(`${indent}size += len(${valueExpr}) // ${fieldName} (field-referenced string)`);
      } else if (kind === "fixed") {
        const fixedLength = fieldAny.length || 0;
        lines.push(`${indent}size += ${fixedLength} // ${fieldName} (fixed-length string)`);
      } else {
        lines.push(`${indent}size += len(${valueExpr}) // ${fieldName} (string)`);
      }
      break;
    }
    case "array": {
      lines.push(...generateArraySizeCalculation(fieldAny, valueExpr, schema, indent));
      break;
    }
    case "choice":
    case "discriminated_union": {
      // Inline choice/discriminated union - use CalculateSize if available, fallback to Encode
      lines.push(`${indent}// ${fieldName}: inline ${fieldType}`);
      lines.push(`${indent}if sizable, ok := ${valueExpr}.(interface{ CalculateSize() int }); ok {`);
      lines.push(`${indent}\tsize += sizable.CalculateSize()`);
      lines.push(`${indent}} else if ${valueExpr} != nil {`);
      lines.push(`${indent}\t${fieldName}_bytes, _ := ${valueExpr}.(interface{ Encode() ([]byte, error) }).Encode()`);
      lines.push(`${indent}\tsize += len(${fieldName}_bytes)`);
      lines.push(`${indent}}`);
      break;
    }
    case "optional":
    case "padding":
    case "back_reference":
    case "compressed":
      // Handled by generateCalculateSizeMethod, which measures any type with a
      // context-dependent field by encoding it (fieldHasContextDependentSize),
      // and `optional`/`padding` by the guards in generateFieldSizeCalculation.
      // Arriving here means a caller bypassed the encode-measure path.
      throw new Error(
        `generateFieldSizeForType: '${fieldType}' is handled by the caller and must not reach the per-type size switch`,
      );

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Go size calculation");
  }

  return lines;
}

/**
 * Size calculation for a reference to a user-defined type.
 *
 * Split out of `generateFieldSizeForType`'s `default:` arm so that arm could be
 * made exhaustive: a `default:` that means both "user type" and "keyword I
 * forgot" silently absorbs the second case (see schema/field-types.ts).
 */
function generateTypeReferenceSizeCalculation(
  fieldType: string,
  valueExpr: string,
  fieldName: string,
  schema: BinarySchema,
  indent: string,
  fieldAny: any,
): string[] {
  const lines: string[] = [];
  if (schema.types[fieldType]) {
    const typeDef = schema.types[fieldType] as any;
    // Check if this is a string type alias — inline size calc
    if (!('sequence' in typeDef) && typeDef.type === 'string') {
      const syntheticField = { name: fieldType, ...typeDef };
      return generateFieldSizeForType('string', valueExpr, schema, indent, syntheticField);
    }
    // Check if this is an enum type - inline the fixed size
    if (isEnumType(typeDef)) {
      const reprSize = typeDef.repr === "uint8" ? 1 : typeDef.repr === "uint16" ? 2 : 4;
      lines.push(`${indent}size += ${reprSize} // ${fieldName} (enum)`);
      return lines;
    }
    // Check if this is a discriminated union
    if (typeDef.type === "discriminated_union" || typeDef.variants) {
      // Discriminated union interface - encode to measure
      lines.push(`${indent}// ${fieldName}: discriminated union (encode to measure)`);
      lines.push(`${indent}if ${valueExpr} != nil {`);
      lines.push(`${indent}\tsize += ${valueExpr}.CalculateSize()`);
      lines.push(`${indent}}`);
    } else {
      lines.push(`${indent}size += ${valueExpr}.CalculateSize() // ${fieldName}`);
    }
    return lines;
  }

  // Unknown type - might be interface{} for inline discriminated union
  // Check if field has variants (inline discriminated union)
  if (fieldAny.variants) {
    lines.push(`${indent}// ${fieldName}: inline discriminated union (encode to measure)`);
    lines.push(`${indent}if ${valueExpr} != nil {`);
    lines.push(`${indent}\t${fieldName}_bytes, _ := ${valueExpr}.(interface{ Encode() ([]byte, error) }).Encode()`);
    lines.push(`${indent}\tsize += len(${fieldName}_bytes)`);
    lines.push(`${indent}}`);
  } else {
    // Try to call CalculateSize anyway
    lines.push(`${indent}size += ${valueExpr}.CalculateSize() // ${fieldName} (type: ${fieldType})`);
  }
  return lines;
}

/**
 * Generate size calculation for array fields
 */
function generateArraySizeCalculation(fieldAny: any, valueExpr: string, schema: BinarySchema, indent: string): string[] {
  const lines: string[] = [];
  const kind = fieldAny.kind || "fixed";
  const items = fieldAny.items;
  const fieldName = valueExpr.replace(/^m\./, "");

  // Handle length prefix for length_prefixed arrays
  if (kind === "length_prefixed" || kind === "length_prefixed_items") {
    lines.push(`${indent}size += ${goLengthPrefixSizeExpr(fieldAny, `len(${valueExpr})`)} // ${fieldName} length prefix`);
  }

  // Handle Thrift packed collection header: 1 byte normally, or 1 + LEB128(count)
  // bytes when count >= 15 (the 0xF nibble escape).
  if (kind === "packed_count") {
    lines.push(`${indent}if len(${valueExpr}) < 15 {`);
    lines.push(`${indent}\tsize += 1 // ${fieldName} packed header`);
    lines.push(`${indent}} else {`);
    lines.push(`${indent}\tsize += 1 + runtime.VarlengthLEB128Size(uint64(len(${valueExpr}))) // ${fieldName} packed header + escape count`);
    lines.push(`${indent}}`);
  }

  // Handle byte_length_prefixed arrays - need to calculate items size first, then add prefix size
  if (kind === "byte_length_prefixed") {
    const lengthType = fieldAny.length_type || "uint8";
    const lengthEncoding = fieldAny.length_encoding || "der";
    const itemsSizeVar = `${fieldName.replace(/\./g, "_")}_itemsSize`;

    // Calculate items size first
    lines.push(`${indent}${itemsSizeVar} := 0`);
    if (items) {
      const itemType = items.type;
      if (isPrimitiveType(itemType)) {
        const itemSize = getPrimitiveSizeForType(itemType);
        lines.push(`${indent}${itemsSizeVar} = len(${valueExpr}) * ${itemSize}`);
      } else if (itemType === "choice" || itemType === "discriminated_union") {
        const itemVar = fieldName.replace(/\./g, "_") + "_item";
        lines.push(`${indent}for _, ${itemVar} := range ${valueExpr} {`);
        lines.push(`${indent}\t${itemsSizeVar} += ${itemVar}.CalculateSize()`);
        lines.push(`${indent}}`);
      } else {
        // Composite type items
        const itemVar = fieldName.replace(/\./g, "_") + "_item";
        lines.push(`${indent}for _, ${itemVar} := range ${valueExpr} {`);
        lines.push(`${indent}\t${itemsSizeVar} += ${itemVar}.CalculateSize()`);
        lines.push(`${indent}}`);
      }
    }

    // Add length prefix size based on type
    if (lengthType === "varlength") {
      lines.push(`${indent}size += ${goLengthPrefixSizeExpr(fieldAny, itemsSizeVar)} // ${fieldName} byte length prefix (${lengthEncoding})`);
    } else {
      const prefixSize = getPrimitiveSizeForType(lengthType);
      lines.push(`${indent}size += ${prefixSize} // ${fieldName} byte length prefix`);
    }

    // Add items size
    lines.push(`${indent}size += ${itemsSizeVar} // ${fieldName} items`);

    return lines;
  }

  // Calculate item sizes (for non-byte_length_prefixed arrays)
  if (items) {
    const itemType = items.type;
    if (isPrimitiveType(itemType)) {
      const itemSize = getPrimitiveSizeForType(itemType);
      lines.push(`${indent}size += len(${valueExpr}) * ${itemSize} // ${fieldName} items`);
    } else if (itemType === "varlength") {
      // Variable-length items: each element's wire size depends on its value and
      // encoding. (For delta arrays this over-counts since the wire stores deltas,
      // not absolutes; CalculateSize is approximate there and is not used to frame
      // delta arrays in any current schema.)
      const itemVar = fieldName.replace(/\./g, "_") + "_item";
      lines.push(`${indent}for _, ${itemVar} := range ${valueExpr} {`);
      lines.push(`${indent}\tsize += ${goVarlengthSizeExpr(items.encoding, itemVar)} // ${fieldName} varlength item`);
      lines.push(`${indent}}`);
    } else if (itemType === "array") {
      // Nested array (2D array) - iterate outer array and calculate inner array sizes
      const innerItems = items.items;
      const itemVar = fieldName.replace(/\./g, "_") + "_item";
      lines.push(`${indent}for _, ${itemVar} := range ${valueExpr} {`);
      if (innerItems && isPrimitiveType(innerItems.type)) {
        const innerSize = getPrimitiveSizeForType(innerItems.type);
        lines.push(`${indent}\tsize += len(${itemVar}) * ${innerSize}`);
      } else {
        // Nested array of composite types
        const innerItemVar = itemVar + "_inner";
        lines.push(`${indent}\tfor _, ${innerItemVar} := range ${itemVar} {`);
        lines.push(`${indent}\t\tsize += ${innerItemVar}.CalculateSize()`);
        lines.push(`${indent}\t}`);
      }
      lines.push(`${indent}}`);
    } else if (itemType === "choice" || itemType === "discriminated_union") {
      // Choice or discriminated union items - encode to measure
      const itemVar = fieldName.replace(/\./g, "_") + "_item";
      lines.push(`${indent}for _, ${itemVar} := range ${valueExpr} {`);
      lines.push(`${indent}\tsize += ${itemVar}.CalculateSize()`);
      lines.push(`${indent}}`);
    } else {
      // Composite type items - call CalculateSize
      const itemVar = fieldName.replace(/\./g, "_") + "_item";
      if (schema && typeof itemType === "string" && isStringTypeAlias(itemType, schema)) {
        // String type alias — inline size calc
        const typeDef = schema.types[itemType] as any;
        const syntheticField = { name: itemType, ...typeDef };
        lines.push(`${indent}for _, ${itemVar} := range ${valueExpr} {`);
        lines.push(...generateFieldSizeForType('string', itemVar, schema, indent + "\t", syntheticField));
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}for _, ${itemVar} := range ${valueExpr} {`);
        lines.push(`${indent}\tsize += ${itemVar}.CalculateSize()`);
        lines.push(`${indent}}`);
      }
    }
  }

  // Handle null terminator
  if (kind === "null_terminated") {
    lines.push(`${indent}size += 1 // ${fieldName} null terminator`);
  }

  return lines;
}

/**
 * Get the size of a primitive type
 */
function getPrimitiveSizeForType(typeName: string): number {
  switch (typeName) {
    case "uint8":
    case "int8":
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
      return 1; // Default to 1 byte
  }
}

/**
 * Generates code to resolve a position expression for instance fields
 */
function generatePositionResolution(position: number | string, indent: string): string[] {
  const lines: string[] = [];

  if (typeof position === "number") {
    if (position < 0) {
      // Negative position - from EOF
      lines.push(`${indent}position := len(decoder.Bytes()) + (${position})`);
    } else {
      // Positive position - absolute
      lines.push(`${indent}position := ${position}`);
    }
  } else {
    // Field reference - need to resolve the path
    // Handle dotted paths like "header.offset" or "end_record.dir_offset"
    const parts = position.split(".");

    if (parts.length === 1) {
      // Simple field reference like "data_offset"
      const fieldName = toGoFieldName(parts[0]);
      lines.push(`${indent}position := int(result.${fieldName})`);
    } else {
      // Nested path like "end_record.dir_offset" or "_root.end_record.num_files"
      // Build the access path
      let accessPath = "result";
      for (const part of parts) {
        if (part === "_root") {
          // _root refers to the root object, which in this context is still result
          // since we're in the root decode function
          accessPath = "result";
        } else {
          accessPath += `.${toGoFieldName(part)}`;
        }
      }
      lines.push(`${indent}position := int(${accessPath})`);
    }
  }

  return lines;
}

/**
 * Generates code to decode instance fields using seek
 * @param rootFields - The sequence fields of the root/containing type (for _root.* references)
 */
function generateInstanceFieldDecoding(
  instances: any[],
  schema: BinarySchema,
  defaultEndianness: string,
  indent: string,
  rootFields?: Field[]
): string[] {
  const lines: string[] = [];

  if (!instances || instances.length === 0) {
    return lines;
  }

  lines.push(`${indent}// Decode instance fields (position-based)`);
  lines.push(`${indent}savedPosition := decoder.Position()`);
  lines.push(`${indent}savedView := decoder.ViewInput()`);
  lines.push(``);

  // Track decoded instance fields so subsequent instances can reference them
  // Format: { name: string, typeName: string }
  const decodedInstanceFields: { name: string; typeName: string }[] = [];

  for (const instance of instances) {
    const fieldName = toGoFieldName(instance.name);
    const instanceType = instance.type;

    // Use a scoped block for each instance field to allow variable shadowing
    lines.push(`${indent}// Instance field: ${instance.name}`);
    lines.push(`${indent}{`);

    // Resolve position (inside block to avoid redeclaration errors)
    lines.push(...generatePositionResolution(instance.position, indent + "\t"));

    // Validate alignment if specified
    if (instance.alignment && instance.alignment > 1) {
      const alignment = instance.alignment;
      lines.push(`${indent}\tif position % ${alignment} != 0 {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("Position %d is not aligned to ${alignment} bytes (%d %% ${alignment} = %d)", position, position, position % ${alignment})`);
      lines.push(`${indent}\t}`);
    }

    // Seek to position
    lines.push(`${indent}\tif err := decoder.Seek(position); err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to seek to instance ${instance.name}: %w", err)`);
    lines.push(`${indent}\t}`);

    // Decode the type at that position
    if (typeof instanceType === "object" && instanceType.discriminator && instanceType.variants) {
      // Inline discriminated union
      lines.push(...generateInlineDiscriminatedUnionDecode(
        instanceType,
        `result.${fieldName}`,
        schema,
        defaultEndianness,
        indent + "\t"
      ));
    } else {
      // Check if the type is a discriminated union (interface) in the schema
      const typeDef = schema.types[instanceType];
      const isDiscriminatedUnion =
        typeDef && ("type" in typeDef && (typeDef as any).type === "discriminated_union") ||
        (typeDef && "variants" in typeDef && "discriminator" in typeDef);

      // Check if the instance type needs context (for field references)
      const instanceTypeNeedsCtx = typeNeedsContext(instanceType, schema);

      if (instanceTypeNeedsCtx) {
        // Build context with _root.* fields from the containing type (sequence fields + already-decoded instance fields)
        lines.push(`${indent}\tinstanceCtx := map[string]interface{}{`);
        if (rootFields) {
          for (const rootField of rootFields) {
            const goFieldName = toGoFieldName(rootField.name);
            lines.push(`${indent}\t\t"_root.${rootField.name}": result.${goFieldName},`);
          }
        }
        // Add already-decoded instance fields to context (expanded to include their sub-fields)
        for (const { name: decodedFieldName, typeName: decodedTypeName } of decodedInstanceFields) {
          const goDecodedFieldName = toGoFieldName(decodedFieldName);
          // Add the instance field itself
          lines.push(`${indent}\t\t"_root.${decodedFieldName}": result.${goDecodedFieldName},`);
          // Also add nested fields from the instance type
          const decodedTypeDef = schema.types[decodedTypeName];
          if (decodedTypeDef && "sequence" in decodedTypeDef) {
            for (const subField of decodedTypeDef.sequence) {
              const goSubFieldName = toGoFieldName(subField.name);
              lines.push(`${indent}\t\t"_root.${decodedFieldName}.${subField.name}": result.${goDecodedFieldName}.${goSubFieldName},`);
            }
          }
        }
        lines.push(`${indent}\t}`);
        lines.push(`${indent}\t${fieldName}Value, err := decode${instanceType}WithDecoderAndContext(decoder, instanceCtx)`);
      } else {
        // Simple type reference - no context needed
        lines.push(`${indent}\t${fieldName}Value, err := decode${instanceType}WithDecoder(decoder)`);
      }
      lines.push(`${indent}\tif err != nil {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode instance field ${instance.name}: %w", err)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\tresult.${fieldName} = ${fieldName}Value`);
    }

    lines.push(`${indent}}`);
    lines.push(``);

    // Track this instance field for subsequent decoding
    decodedInstanceFields.push({ name: instance.name, typeName: typeof instanceType === 'string' ? instanceType : '' });
  }

  // Restore position (for sequential parsing after instance fields)
  lines.push(`${indent}if err := decoder.Seek(savedPosition); err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to restore decoder position: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(`${indent}decoder.RestoreView(savedView)`);

  return lines;
}

/**
 * Generates code to decode an inline discriminated union for instance fields
 */
function generateInlineDiscriminatedUnionDecode(
  unionDef: any,
  targetVar: string,
  schema: BinarySchema,
  defaultEndianness: string,
  indent: string
): string[] {
  const lines: string[] = [];
  const discriminator = unionDef.discriminator;
  const variants = unionDef.variants;

  // Get discriminator value
  if (discriminator.peek) {
    const peekType = discriminator.peek;
    const peekEndianness = discriminator.endianness || defaultEndianness;
    const runtimeEndianness = mapEndianness(peekEndianness);

    lines.push(`${indent}discriminatorValue, err := decoder.Peek${toGoTypeName(peekType)}(runtime.${runtimeEndianness})`);
    lines.push(`${indent}if err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to peek discriminator: %w", err)`);
    lines.push(`${indent}}`);
  } else if (discriminator.field) {
    // Field-based discriminator
    const fieldPath = discriminator.field;
    const fieldName = toGoFieldName(fieldPath);
    lines.push(`${indent}discriminatorValue := result.${fieldName}`);
  }

  // Generate switch cases
  lines.push(`${indent}switch discriminatorValue {`);
  for (const variant of variants) {
    // Convert "value == 0x01" to Go condition
    const condition = variant.when.replace(/\bvalue\b/g, "discriminatorValue")
      .replace(/===\s*/g, "== ")
      .replace(/!==\s*/g, "!= ");

    // Extract just the value from "discriminatorValue == 0x01"
    const match = condition.match(/==\s*(.+)$/);
    if (match) {
      lines.push(`${indent}case ${match[1].trim()}:`);
    } else {
      // Fallback for other conditions
      lines.push(`${indent}// ${condition}`);
      continue;
    }

    const variantType = variant.type;
    lines.push(`${indent}\tvariantValue, err := decode${variantType}WithDecoder(decoder)`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode ${variantType}: %w", err)`);
    lines.push(`${indent}\t}`);
    // For inline unions, store as wrapped value
    lines.push(`${indent}\t${targetVar} = map[string]interface{}{"type": "${variantType}", "value": variantValue}`);
  }
  lines.push(`${indent}default:`);
  lines.push(`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown discriminator value: %v", discriminatorValue)`);
  lines.push(`${indent}}`);

  return lines;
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
  lines.push(`\tresult := &${name}{}`);
  lines.push(``);

  // Stateful accumulator for field_id_delta computed fields (mirrors encode).
  if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
    lines.push(`\t__fieldIdAcc := 0`);
    lines.push(`\t_ = __fieldIdAcc`);
    lines.push(``);
  }

  // Generate decoding logic for each field
  for (const field of fields) {
    lines.push(...generateDecodeField(field, defaultEndianness, "\t", schema, name));
  }

  // Generate instance field decoding (position-based)
  if (instances && instances.length > 0) {
    lines.push(``);
    lines.push(...generateInstanceFieldDecoding(instances, schema, defaultEndianness, "\t", fields));
  }

  lines.push(``);
  lines.push(`\treturn result, nil`);
  lines.push(`}`);
  lines.push(``);

  return lines;
}

/**
 * Generates encoding code for a single field
 * @param field - The field to encode
 * @param defaultEndianness - Default endianness from schema
 * @param indent - Current indentation
 * @param containingFields - Optional: all fields in the containing type (for position_of)
 * @param currentFieldIndex - Optional: index of this field in containingFields
 * @param schema - Optional: schema for type lookups
 */
function generateEncodeField(
  field: Field,
  defaultEndianness: string,
  indent: string,
  containingFields?: Field[],
  currentFieldIndex?: number,
  schema?: BinarySchema,
  containingTypeName?: string
): string[] {
  const lines: string[] = [];
  const fieldAny = field as any;
  const endianness = fieldAny.endianness || defaultEndianness;
  const runtimeEndianness = mapEndianness(endianness);

  // Handle padding fields - write zero bytes for alignment
  if (field.type === "padding") {
    const alignTo = fieldAny.align_to || 4;
    lines.push(`${indent}// Alignment padding to ${alignTo}-byte boundary`);
    lines.push(`${indent}{`);
    lines.push(`${indent}\tcurrentPos := encoder.Position()`);
    lines.push(`${indent}\tpaddingBytes := (${alignTo} - (currentPos % ${alignTo})) % ${alignTo}`);
    lines.push(`${indent}\tfor i := 0; i < paddingBytes; i++ {`);
    lines.push(`${indent}\t\tencoder.WriteUint8(0)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}}`);
    return lines;
  }

  // Handle const fields - write the constant value directly
  if (fieldAny.const !== undefined) {
    const constValue = fieldAny.const;
    if (fieldAny.type === "string") {
      // For string consts, generate inline byte-writing code using field.name as variable prefix
      const goStringLiteral = `"${String(constValue).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      const lines: string[] = [];
      const encoding = fieldAny.encoding || "utf8";
      const bytesVar = `${toGoFieldName(field.name)}_const_bytes`;
      if (encoding === "latin1" || encoding === "ascii") {
        lines.push(`${indent}${bytesVar} := make([]byte, 0, len(${goStringLiteral}))`);
        lines.push(`${indent}for _, r := range ${goStringLiteral} {`);
        lines.push(`${indent}\t${bytesVar} = append(${bytesVar}, byte(r))`);
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}${bytesVar} := []byte(${goStringLiteral})`);
      }
      if (fieldAny.kind === "fixed") {
        const fixedLength = fieldAny.length || 0;
        lines.push(`${indent}for i := 0; i < ${fixedLength}; i++ {`);
        lines.push(`${indent}\tif i < len(${bytesVar}) {`);
        lines.push(`${indent}\t\tencoder.WriteUint8(${bytesVar}[i])`);
        lines.push(`${indent}\t} else {`);
        lines.push(`${indent}\t\tencoder.WriteUint8(0)`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}}`);
      }
      return lines;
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

  // Handle computed fields - compute the value instead of reading from struct
  if (fieldAny.computed) {
    const computed = fieldAny.computed;

    // field_id_delta: stateful accumulator (Thrift-style field-id deltas).
    // delta = id - lastEmitted; lastEmitted = id. Only emitted (conditional-true)
    // fields advance the accumulator.
    if (computed.type === "field_id_delta") {
      const id = computed.id ?? 0;
      const computedVarName = `${toGoFieldName(field.name)}_computed`;
      const goType = mapPrimitiveToGoType(field.type);
      const body: string[] = [];
      const innerIndent = fieldAny.conditional ? indent + "\t" : indent;
      body.push(`${innerIndent}// Computed field '${field.name}': field_id_delta (id=${id})`);
      body.push(`${innerIndent}${computedVarName} := ${goType}(${id} - __fieldIdAcc)`);
      body.push(`${innerIndent}__fieldIdAcc = ${id}`);
      body.push(...generateEncodeFieldImpl(field, computedVarName, endianness, runtimeEndianness, innerIndent, schema));
      if (fieldAny.conditional) {
        const condition = convertConditionalToGo(fieldAny.conditional);
        lines.push(`${indent}if ${condition} {`);
        lines.push(...body);
        lines.push(`${indent}}`);
      } else {
        lines.push(...body);
      }
      return lines;
    }

    // Check for parent reference (../) or sum_of computed types
    const target = computed.target;
    const targets = computed.targets; // For sum_of_sizes

    // sum_of_sizes uses targets array with parent refs
    // sum_of_type_sizes uses target with parent ref
    const hasParentRef = (target && target.startsWith("../")) ||
                         (targets && Array.isArray(targets) && targets.some((t: string) => t.startsWith("../")));

    if (hasParentRef || computed.type === "sum_of_sizes" || computed.type === "sum_of_type_sizes") {
      // Parent reference or sum_of computed - use special encoding that accesses context
      return generateComputedFieldEncoding(field, computed, endianness, runtimeEndianness, indent, containingTypeName, schema);
    }

    const computedValue = generateComputedValue(
      computed,
      field.type,
      indent,
      field.name,
      containingFields,
      currentFieldIndex,
      schema
    );

    // Handle discriminated_union length_of: use CalculateSize interface assertion
    if (computedValue === '__DU_LENGTH_OF__') {
      const lines: string[] = [];
      const targetFieldName = computed.target;
      const goTargetField = toGoFieldName(targetFieldName);
      const goType = mapPrimitiveToGoType(field.type);
      const offset = computed.offset || 0;
      const computedVarName = `${toGoFieldName(field.name)}_computed`;

      lines.push(`${indent}// Compute length_of discriminated_union field '${targetFieldName}'`);
      lines.push(`${indent}var ${computedVarName} ${goType}`);
      lines.push(`${indent}if sizable, ok := m.${goTargetField}.(interface{ CalculateSize() int }); ok {`);
      lines.push(`${indent}\t${computedVarName} = ${goType}(sizable.CalculateSize())`);
      lines.push(`${indent}}`);

      if (offset !== 0) {
        lines.push(`${indent}${computedVarName} += ${offset}`);
      }

      return [...lines, ...generateEncodeFieldImpl(field, computedVarName, endianness, runtimeEndianness, indent, schema)];
    }

    return generateEncodeFieldImpl(field, computedValue, endianness, runtimeEndianness, indent, schema);
  }

  const fieldName = `m.${toGoFieldName(field.name)}`;

  // Handle conditional fields
  if (fieldAny.conditional) {
    const condition = convertConditionalToGo(fieldAny.conditional);
    lines.push(`${indent}if ${condition} {`);
    const innerLines = generateEncodeFieldImpl(field, fieldName, endianness, runtimeEndianness, indent + "\t", schema);
    lines.push(...innerLines);
    lines.push(`${indent}}`);
    return lines;
  }

  // Handle optional fields
  if (field.type === "optional") {
    return generateEncodeOptional(field as any, fieldName, endianness, runtimeEndianness, indent, schema);
  }

  // Handle choice arrays that need corresponding tracking
  // These arrays need array iteration context with type occurrence indices
  if (field.type === "array" && schema) {
    const items = (field as any).items;
    if (items?.type === "choice") {
      const correspondingArrays = detectArraysNeedingCorrespondingTracking(schema);
      if (correspondingArrays.has(field.name)) {
        return generateEncodeArrayWithCorresponding(field as any, fieldName, endianness, runtimeEndianness, indent, schema);
      }
    }

    // Also handle non-choice arrays whose items use corresponding selectors (cross-array references)
    const typesUsingCorresponding = detectTypesUsingCorrespondingSelectors(schema);
    const itemType = items?.type;
    if (itemType && !itemType.includes('.') && schema.types[itemType] && typesUsingCorresponding.has(itemType)) {
      return generateEncodeArrayWithIterationContext(field as any, fieldName, endianness, runtimeEndianness, indent, itemType);
    }

    // Handle arrays of discriminated unions with back_reference variants (DNS compression style)
    if (itemType && !itemType.includes('.') && schema.types[itemType]) {
      const backRefInfo = getDiscriminatedUnionBackRefInfo(itemType, schema);
      if (backRefInfo) {
        return generateEncodeArrayWithBackReference(field as any, fieldName, endianness, runtimeEndianness, indent, schema, backRefInfo);
      }
    }
  }

  return generateEncodeFieldImpl(field, fieldName, endianness, runtimeEndianness, indent, schema);
}

/**
 * Generates encoding code for choice arrays that need corresponding<Type> tracking.
 * This generates special loop code with array iteration context extension and type occurrence tracking.
 * Also handles compression dictionary recording for string types that can be referenced by back_references.
 */
function generateEncodeArrayWithCorresponding(
  field: any,
  fieldName: string,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  schema: BinarySchema
): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const items = field.items;
  const choices = items.choices || [];
  const arrName = field.name;
  const itemVar = `${arrName}_item`;
  const idxVar = `${arrName}_idx`;

  // Write length prefix for length_prefixed arrays
  if (kind === "length_prefixed" || kind === "length_prefixed_items") {
    lines.push(goLengthPrefixWrite(field, `len(${fieldName})`, runtimeEndianness, indent));
  }

  lines.push(`${indent}// Encode choice array with corresponding<Type> tracking`);
  lines.push(`${indent}for ${idxVar}, ${itemVar} := range ${fieldName} {`);

  // Extend context with array iteration
  // The context extension needs to happen at each iteration with the current index
  lines.push(`${indent}\t// Extend context with array iteration state`);
  lines.push(`${indent}\t${arrName}_iterCtx := childCtx.ExtendWithArrayIteration("${arrName}", ${fieldName}, ${idxVar})`);

  // Determine item type and increment type counter
  lines.push(`${indent}\t// Increment type occurrence counter for the item type`);
  lines.push(`${indent}\tswitch v := ${itemVar}.(type) {`);

  for (const choice of choices) {
    const goTypeName = toGoTypeName(choice.type);
    const choiceTypeDef = schema.types[choice.type];
    const isBackReference = choiceTypeDef && (choiceTypeDef as any).type === "back_reference";
    const isStringType = choiceTypeDef && (choiceTypeDef as any).type === "string";

    lines.push(`${indent}\tcase *${goTypeName}:`);
    lines.push(`${indent}\t\t${arrName}_iterCtx.IncrementTypeIndex("${arrName}", "${choice.type}")`);

    // For string types (not back_references), record the value in compression dictionary
    // before encoding so that back_reference types can reference them later
    if (!isBackReference && isStringType) {
      lines.push(`${indent}\t\t// Record string value in compression dictionary for back_reference support`);
      lines.push(`${indent}\t\t${arrName}_iterCtx.SetCompressionOffset(v.Value, ctx.ByteOffset + encoder.Position())`);
    }

    lines.push(`${indent}\t\t${itemVar}_bytes, err := v.EncodeWithContext(${arrName}_iterCtx)`);
    lines.push(`${indent}\t\tif err != nil {`);
    lines.push(`${indent}\t\t\treturn nil, fmt.Errorf("failed to encode ${choice.type}: %w", err)`);
    lines.push(`${indent}\t\t}`);
    lines.push(`${indent}\t\tfor _, b := range ${itemVar}_bytes {`);
    lines.push(`${indent}\t\t\tencoder.WriteUint8(b)`);
    lines.push(`${indent}\t\t}`);
  }

  lines.push(`${indent}\tdefault:`);
  lines.push(`${indent}\t\treturn nil, fmt.Errorf("unknown choice type in ${arrName}: %T", ${itemVar})`);
  lines.push(`${indent}\t}`);
  lines.push(`${indent}}`);

  // Handle null terminator for null_terminated arrays
  if (kind === "null_terminated") {
    lines.push(`${indent}encoder.WriteUint8(0)`);
  }

  return lines;
}

/**
 * Generates encoding code for non-choice arrays whose items use corresponding selectors.
 * This sets up iteration context so cross-array correlation can find the current array index.
 */
function generateEncodeArrayWithIterationContext(
  field: any,
  fieldName: string,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  itemType: string
): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const arrName = field.name;
  const itemVar = `${arrName}_item`;
  const idxVar = `${arrName}_idx`;
  const goItemType = toGoTypeName(itemType);

  // Write length prefix for length_prefixed arrays
  if (kind === "length_prefixed" || kind === "length_prefixed_items") {
    lines.push(goLengthPrefixWrite(field, `len(${fieldName})`, runtimeEndianness, indent));
  }

  lines.push(`${indent}// Encode array with iteration context for cross-array correlation`);
  lines.push(`${indent}for ${idxVar}, ${itemVar} := range ${fieldName} {`);

  // Extend context with array iteration
  lines.push(`${indent}\t// Extend context with array iteration state for cross-array references`);
  lines.push(`${indent}\t${arrName}_iterCtx := childCtx.ExtendWithArrayIteration("${arrName}", ${fieldName}, ${idxVar})`);

  // Encode item with context
  lines.push(`${indent}\t${itemVar}_bytes, err := ${itemVar}.EncodeWithContext(${arrName}_iterCtx)`);
  lines.push(`${indent}\tif err != nil {`);
  lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to encode ${itemType}: %w", err)`);
  lines.push(`${indent}\t}`);
  lines.push(`${indent}\tfor _, b := range ${itemVar}_bytes {`);
  lines.push(`${indent}\t\tencoder.WriteUint8(b)`);
  lines.push(`${indent}\t}`);
  lines.push(`${indent}}`);

  return lines;
}

/**
 * Generates encoding code for arrays of discriminated unions with back_reference variants.
 * This handles DNS-style compression where string values are recorded in a compression dictionary,
 * and back_reference variants write compression pointers instead of re-encoding values.
 */
function generateEncodeArrayWithBackReference(
  field: any,
  fieldName: string,
  endianness: string,
  runtimeEndianness: string,
  indent: string,
  schema: BinarySchema,
  backRefInfo: DiscriminatedUnionBackRefInfo
): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const items = field.items;
  const arrName = field.name;
  const itemVar = `${arrName}_item`;

  // Get all variants from the discriminated union
  const itemTypeDef = schema.types[items.type] as any;
  const variants = itemTypeDef.variants || [];

  // Write length prefix for length_prefixed arrays
  if (kind === "length_prefixed" || kind === "length_prefixed_items") {
    lines.push(goLengthPrefixWrite(field, `len(${fieldName})`, runtimeEndianness, indent));
  }

  // Track terminal variants for null_terminated arrays
  const terminalVariants = field.terminal_variants;
  const hasTerminalVariants = terminalVariants && Array.isArray(terminalVariants) && terminalVariants.length > 0;
  const terminatedVarName = `${itemVar}_terminated`;
  if (kind === "null_terminated" && hasTerminalVariants) {
    lines.push(`${indent}${terminatedVarName} := false`);
  }

  // Use a labeled loop if we need to break for terminal variants
  const loopLabel = `${itemVar}Loop`;
  if ((kind === "null_terminated" || kind === "variant_terminated") && hasTerminalVariants) {
    lines.push(`${indent}${loopLabel}:`);
  }

  lines.push(`${indent}// Encode array with back_reference compression support`);
  lines.push(`${indent}for _, ${itemVar} := range ${fieldName} {`);
  lines.push(`${indent}\tswitch v := ${itemVar}.(type) {`);

  for (const variant of variants) {
    const variantTypeName = variant.type;
    const goTypeName = toGoTypeName(variantTypeName);
    const variantTypeDef = schema.types[variantTypeName];
    const variantTypeDefAny = variantTypeDef as any;

    lines.push(`${indent}\tcase *${goTypeName}:`);

    if (variantTypeDefAny.type === "back_reference") {
      // Back reference variant - check compression dictionary and write pointer or full value
      const backRefVariant = backRefInfo.backRefVariants.find(b => b.variantTypeName === variantTypeName);
      if (backRefVariant) {
        const storage = backRefVariant.storage;
        const offsetMask = backRefVariant.offsetMask;
        const backRefEndianness = backRefVariant.endianness || endianness;
        const backRefRuntimeEndianness = mapEndianness(backRefEndianness);

        // The value in a back_reference struct is the target type value
        lines.push(`${indent}\t\t// Check compression dictionary for back_reference`);
        lines.push(`${indent}\t\tif existingOffset, found := ctx.GetCompressionOffset(v.Value.Value); found {`);
        lines.push(`${indent}\t\t\t// Write compression pointer`);

        // Generate compression pointer with top bits set
        if (storage === "uint8") {
          lines.push(`${indent}\t\t\tencoder.WriteUint8(0xC0 | uint8(existingOffset & ${offsetMask}))`);
        } else if (storage === "uint16") {
          lines.push(`${indent}\t\t\tencoder.WriteUint16(0xC000 | uint16(existingOffset & ${offsetMask}), runtime.${backRefRuntimeEndianness})`);
        } else if (storage === "uint32") {
          lines.push(`${indent}\t\t\tencoder.WriteUint32(0xC0000000 | uint32(existingOffset & ${offsetMask}), runtime.${backRefRuntimeEndianness})`);
        }

        lines.push(`${indent}\t\t} else {`);
        lines.push(`${indent}\t\t\t// First occurrence - record position and encode full value`);
        lines.push(`${indent}\t\t\tctx.SetCompressionOffset(v.Value.Value, ctx.ByteOffset + encoder.Position())`);
        lines.push(`${indent}\t\t\t${itemVar}_bytes, err := v.Value.EncodeWithContext(childCtx)`);
        lines.push(`${indent}\t\t\tif err != nil {`);
        lines.push(`${indent}\t\t\t\treturn nil, fmt.Errorf("failed to encode ${variantTypeName} target: %w", err)`);
        lines.push(`${indent}\t\t\t}`);
        lines.push(`${indent}\t\t\tfor _, b := range ${itemVar}_bytes {`);
        lines.push(`${indent}\t\t\t\tencoder.WriteUint8(b)`);
        lines.push(`${indent}\t\t\t}`);
        lines.push(`${indent}\t\t}`);
      }
    } else if (variantTypeDefAny.type === "string") {
      // String type variant - record in compression dictionary before encoding
      lines.push(`${indent}\t\t// Record string value in compression dictionary`);
      lines.push(`${indent}\t\tctx.SetCompressionOffset(v.Value, ctx.ByteOffset + encoder.Position())`);
      lines.push(`${indent}\t\t${itemVar}_bytes, err := v.EncodeWithContext(childCtx)`);
      lines.push(`${indent}\t\tif err != nil {`);
      lines.push(`${indent}\t\t\treturn nil, fmt.Errorf("failed to encode ${variantTypeName}: %w", err)`);
      lines.push(`${indent}\t\t}`);
      lines.push(`${indent}\t\tfor _, b := range ${itemVar}_bytes {`);
      lines.push(`${indent}\t\t\tencoder.WriteUint8(b)`);
      lines.push(`${indent}\t\t}`);
    } else {
      // Other variant types - just encode normally
      lines.push(`${indent}\t\t${itemVar}_bytes, err := v.EncodeWithContext(childCtx)`);
      lines.push(`${indent}\t\tif err != nil {`);
      lines.push(`${indent}\t\t\treturn nil, fmt.Errorf("failed to encode ${variantTypeName}: %w", err)`);
      lines.push(`${indent}\t\t}`);
      lines.push(`${indent}\t\tfor _, b := range ${itemVar}_bytes {`);
      lines.push(`${indent}\t\t\tencoder.WriteUint8(b)`);
      lines.push(`${indent}\t\t}`);
    }

    // Check for terminal variants
    if (hasTerminalVariants && terminalVariants.includes(variantTypeName)) {
      if (kind === "null_terminated") {
        lines.push(`${indent}\t\t${terminatedVarName} = true`);
      }
      lines.push(`${indent}\t\tbreak ${loopLabel} // Terminal variant - stop encoding`);
    }
  }

  lines.push(`${indent}\tdefault:`);
  lines.push(`${indent}\t\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown variant type in ${arrName}: %T", ${itemVar})`);
  lines.push(`${indent}\t}`);
  lines.push(`${indent}}`);

  // Write null terminator for null_terminated arrays (only if no terminal variant was hit)
  if (kind === "null_terminated") {
    if (hasTerminalVariants) {
      lines.push(`${indent}if !${terminatedVarName} {`);
      lines.push(`${indent}\tencoder.WriteUint8(0)`);
      lines.push(`${indent}}`);
    } else {
      lines.push(`${indent}encoder.WriteUint8(0)`);
    }
  }

  return lines;
}

/**
 * Generates encoding implementation for a field (without conditional/optional wrapper)
 */
function generateEncodeFieldImpl(field: Field, fieldName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema): string[] {
  const lines: string[] = [];

  // Type references resolve here, leaving the switch exhaustive over keywords.
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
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

    case "bit":
    case "int": {
      // Bitfield - write individual bits
      const bitSize = (field as any).size || 1;
      lines.push(`${indent}encoder.WriteBits(uint64(${fieldName}), ${bitSize})`);
      break;
    }

    case "bitfield": {
      // Bitfield container - encode nested fields using WriteBits
      const bitfieldFields = (field as any).fields || [];
      for (const subField of bitfieldFields) {
        const subFieldName = toGoFieldName(subField.name);
        lines.push(`${indent}encoder.WriteBits(uint64(${fieldName}.${subFieldName}), ${subField.size})`);
      }
      break;
    }

    case "varlength": {
      // Variable-length integer - use encoding-specific method
      const varlengthEncoding = (field as any).encoding || "der";
      const methodMap: { [key: string]: string } = {
        'der': 'WriteVarlengthDER',
        'leb128': 'WriteVarlengthLEB128',
        'leb128_canonical': 'WriteVarlengthLEB128',
        'ebml': 'WriteVarlengthEBML',
        'vlq': 'WriteVarlengthVLQ',
        'zigzag': 'WriteVarlengthZigZag',
        'leb128_signed': 'WriteVarlengthSLEB128'
      };
      const method = methodMap[varlengthEncoding] || 'WriteVarlengthDER';
      if (method === 'WriteVarlengthVLQ') {
        lines.push(`${indent}if err := encoder.WriteVarlengthVLQ(${fieldName}); err != nil { return nil, err }`);
      } else {
        lines.push(`${indent}encoder.${method}(${fieldName})`);
      }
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
      // Back reference - encode the target type value
      lines.push(...generateEncodeBackReferenceImpl(field as any, fieldName, endianness, runtimeEndianness, indent));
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
  const valueType = field.value_type;
  let valueField: Field;
  if (typeof valueType === "object") {
    // Inline type object — spread all properties
    valueField = { name: "", ...valueType };
  } else if (schema && isStringTypeAlias(valueType, schema)) {
    // String type alias — inline the string encoding config
    const typeDef = schema.types[valueType] as any;
    valueField = { name: "", ...typeDef };
  } else {
    valueField = { name: "", type: valueType };
  }
  // Use field-level endianness from inline object if available
  const valueEndianness = (valueField as any).endianness || endianness;
  const valueRuntimeEndianness = mapEndianness(valueEndianness);
  // Special-case bytes: the array-encoder path used by `bytes` writes
  // `result.{fieldName}`/`for _, *x := range` patterns that break when
  // fieldName is empty (optional). Inline the byte encoding instead.
  if ((valueField as any).type === "bytes") {
    const kind = (valueField as any).kind || "fixed";
    const inner = indent + "\t";
    const ref = `(*${fieldName})`;
    if (kind === "length_prefixed") {
      lines.push(goLengthPrefixWrite(valueField, `len(${ref})`, valueRuntimeEndianness, inner));
    }
    lines.push(`${inner}for _, b := range ${ref} {`);
    lines.push(`${inner}\tencoder.WriteUint8(b)`);
    lines.push(`${inner}}`);
    if (kind === "null_terminated") {
      lines.push(`${inner}encoder.WriteUint8(0)`);
    }
  } else {
    const innerLines = generateEncodeFieldImpl(valueField, `*${fieldName}`, valueEndianness, valueRuntimeEndianness, indent + "\t", schema);
    lines.push(...innerLines);
  }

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
function generateEncodeString(field: any, fieldName: string, endianness: string, indent: string): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const encoding = field.encoding || "utf8";
  // Strip leading * (dereference) for variable naming
  const cleanFieldName = fieldName.replace(/^\*/, "");
  const bytesVar = `${cleanFieldName.replace(/\./g, "_")}_bytes`;

  // UTF-16: convert string to code units, write each as uint16
  if (encoding === "utf16") {
    const stringEndianness = field.endianness || endianness;
    const runtimeEnd = mapEndianness(stringEndianness);
    const unitsVar = `${cleanFieldName.replace(/\./g, "_")}_units`;
    lines.push(`${indent}${unitsVar} := utf16.Encode([]rune(${fieldName}))`);

    switch (kind) {
      case "length_prefixed": {
        // Length prefix is byte count (code units * 2)
        lines.push(goLengthPrefixWrite(field, `len(${unitsVar}) * 2`, mapEndianness(endianness), indent));
        // Write code units
        lines.push(`${indent}for _, cu := range ${unitsVar} {`);
        lines.push(`${indent}\tencoder.WriteUint16(cu, runtime.${runtimeEnd})`);
        lines.push(`${indent}}`);
        break;
      }

      case "null_terminated":
        // Write code units then null terminator (0x0000)
        lines.push(`${indent}for _, cu := range ${unitsVar} {`);
        lines.push(`${indent}\tencoder.WriteUint16(cu, runtime.${runtimeEnd})`);
        lines.push(`${indent}}`);
        lines.push(`${indent}encoder.WriteUint16(0, runtime.${runtimeEnd})`);
        break;

      case "fixed": {
        const length = field.length || 0;
        const numUnits = Math.floor(length / 2);
        // Write code units (padded or truncated to fixed byte length)
        lines.push(`${indent}for i := 0; i < ${numUnits}; i++ {`);
        lines.push(`${indent}\tif i < len(${unitsVar}) {`);
        lines.push(`${indent}\t\tencoder.WriteUint16(${unitsVar}[i], runtime.${runtimeEnd})`);
        lines.push(`${indent}\t} else {`);
        lines.push(`${indent}\t\tencoder.WriteUint16(0, runtime.${runtimeEnd})`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}}`);
        break;
      }

      case "field_referenced":
        // Just write code units (length was already written by another field)
        lines.push(`${indent}for _, cu := range ${unitsVar} {`);
        lines.push(`${indent}\tencoder.WriteUint16(cu, runtime.${runtimeEnd})`);
        lines.push(`${indent}}`);
        break;

      default:
        throw new Error(`Unknown string kind: ${kind}`);
    }

    return lines;
  }

  // Convert string to bytes (encoding-dependent)
  if (encoding === "latin1" || encoding === "ascii") {
    // Latin-1/ASCII: convert each rune (Unicode code point) to its byte value
    // This works because Latin-1 code points 0-255 map directly to byte values
    lines.push(`${indent}${bytesVar} := make([]byte, 0, len(${fieldName}))`);
    lines.push(`${indent}for _, r := range ${fieldName} {`);
    lines.push(`${indent}\t${bytesVar} = append(${bytesVar}, byte(r))`);
    lines.push(`${indent}}`);
  } else {
    // UTF-8: use Go's native string->byte conversion
    lines.push(`${indent}${bytesVar} := []byte(${fieldName})`);
  }

  switch (kind) {
    case "length_prefixed": {
      // Write length prefix
      lines.push(goLengthPrefixWrite(field, `len(${bytesVar})`, mapEndianness(endianness), indent));
      // Write bytes
      lines.push(`${indent}for _, b := range ${bytesVar} {`);
      lines.push(`${indent}\tencoder.WriteUint8(b)`);
      lines.push(`${indent}}`);
      break;
    }

    case "null_terminated":
      // Write bytes then null terminator
      lines.push(`${indent}for _, b := range ${bytesVar} {`);
      lines.push(`${indent}\tencoder.WriteUint8(b)`);
      lines.push(`${indent}}`);
      lines.push(`${indent}encoder.WriteUint8(0)`);
      break;

    case "fixed": {
      const length = field.length || 0;
      // Write bytes (padded or truncated to fixed length)
      lines.push(`${indent}for i := 0; i < ${length}; i++ {`);
      lines.push(`${indent}\tif i < len(${bytesVar}) {`);
      lines.push(`${indent}\t\tencoder.WriteUint8(${bytesVar}[i])`);
      lines.push(`${indent}\t} else {`);
      lines.push(`${indent}\t\tencoder.WriteUint8(0)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}}`);
      break;
    }

    case "field_referenced":
      // Length is determined by a separate field (already written)
      // Just write the bytes
      lines.push(`${indent}for _, b := range ${bytesVar} {`);
      lines.push(`${indent}\tencoder.WriteUint8(b)`);
      lines.push(`${indent}}`);
      break;

    default:
      throw new Error(`Unknown string kind: ${kind}`);
  }

  return lines;
}

/**
 * Generates encoding code for array field
 */
function generateEncodeArray(field: any, fieldName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const items = field.items;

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

  // Write byte length prefix for byte_length_prefixed arrays
  // For primitive types, byte length = len(arr) * item_size
  if (kind === "byte_length_prefixed") {
    const itemType = items.type;
    let byteLengthExpr = "";
    let inlineBodyVar = "";

    // Calculate byte length based on item type
    if (isInlineByteFramedArray(field, schema)) {
      // Encode the items once, into a body of their own; its size is the prefix.
      inlineBodyVar = `${fieldName.replace(/\./g, "_")}_body`;
      const bitOrder = mapBitOrder(schema?.config?.bit_order || "msb_first");
      lines.push(`${indent}${inlineBodyVar}, err := func() ([]byte, error) {`);
      lines.push(`${indent}\tencoder := runtime.NewBitStreamEncoder(runtime.${bitOrder})`);
      lines.push(...generateEncodeArray({ ...field, kind: "eof_terminated" }, fieldName, endianness, runtimeEndianness, indent + "\t", schema));
      lines.push(`${indent}\tif _, err := encoder.WholeByteLength(); err != nil {`);
      lines.push(`${indent}\t\treturn nil, err`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\treturn encoder.Finish(), nil`);
      lines.push(`${indent}}()`);
      lines.push(`${indent}if err != nil {`);
      lines.push(`${indent}\treturn nil, err`);
      lines.push(`${indent}}`);
      byteLengthExpr = `len(${inlineBodyVar})`;
    } else if (isPrimitiveType(itemType)) {
      const primitiveSize = getPrimitiveSize(itemType);
      byteLengthExpr = `len(${fieldName}) * ${primitiveSize}`;
    } else {
      // For complex types, we need to calculate size - use CalculateSize if available
      // For now, encode to temp buffer and measure
      const tempEncoderVar = `${fieldName.replace(/\./g, "_")}_tempEncoder`;
      const byteLengthVar = `${fieldName.replace(/\./g, "_")}_byteLength`;
      lines.push(`${indent}// Calculate byte length by encoding to temp buffer`);
      lines.push(`${indent}${tempEncoderVar} := runtime.NewBitStreamEncoder(runtime.MSBFirst)`);
      lines.push(`${indent}for _, item := range ${fieldName} {`);
      lines.push(`${indent}\titemBytes, err := item.EncodeWithContext(${schemaNeedsEncodeContext(schema) ? "childCtx" : "nil"})`);
      lines.push(`${indent}\tif err != nil {`);
      lines.push(`${indent}\t\treturn nil, err`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\tfor _, b := range itemBytes {`);
      lines.push(`${indent}\t\t${tempEncoderVar}.WriteUint8(b)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}}`);
      lines.push(`${indent}${byteLengthVar} := ${tempEncoderVar}.Position()`);
      lines.push(`${indent}_ = ${byteLengthVar} // Suppress unused variable warning in from_after_field contexts`);
      byteLengthExpr = byteLengthVar;
    }

    // Write the byte length prefix
    lines.push(goLengthPrefixWrite(field, byteLengthExpr, runtimeEndianness, indent));

    if (inlineBodyVar) {
      lines.push(`${indent}encoder.WriteBytes(${inlineBodyVar})`);
      return lines;
    }
  }

  // Skip encoding for field_referenced arrays (length already encoded in the referenced field)
  if (kind === "field_referenced") {
    // Don't write length - it's already written in another field
  }

  // Generate loop variable name
  const itemVar = `${fieldName.replace(/\./g, "_").replace(/^m_/, "")}_item`;

  // Handle eof_terminated arrays (no length prefix, no terminator - just encode all items)
  if (kind === "eof_terminated") {
    // Just encode items - no prefix, no terminator
  }

  // For length_prefixed_items, encode each item separately with a length prefix
  if (kind === "length_prefixed_items") {
    const itemLengthType = field.item_length_type || "uint32";
    const itemType = items.type;

    lines.push(`${indent}for _, ${itemVar} := range ${fieldName} {`);

    // Check if item type is a string type alias — treat as primitive (inline encoding)
    const isItemStringAlias = schema && typeof itemType === "string" && isStringTypeAlias(itemType, schema);

    // For primitive types (and string aliases), write fixed-size length prefix and encode inline
    if (isPrimitiveType(itemType) || isItemStringAlias) {
      if (isPrimitiveType(itemType) && !isItemStringAlias) {
        const primitiveSize = getPrimitiveSize(itemType);
        // Write item length
        switch (itemLengthType) {
          case "uint8":
            lines.push(`${indent}\tencoder.WriteUint8(${primitiveSize})`);
            break;
          case "uint16":
            lines.push(`${indent}\tencoder.WriteUint16(${primitiveSize}, runtime.${runtimeEndianness})`);
            break;
          case "uint32":
            lines.push(`${indent}\tencoder.WriteUint32(${primitiveSize}, runtime.${runtimeEndianness})`);
            break;
          case "uint64":
            lines.push(`${indent}\tencoder.WriteUint64(${primitiveSize}, runtime.${runtimeEndianness})`);
            break;
        }
      }

      // Encode primitive/string alias inline
      let itemField: Field;
      if (isItemStringAlias) {
        const typeDef = schema!.types[itemType] as any;
        itemField = { name: "", ...typeDef };
      } else {
        itemField = { name: "", type: itemType, ...(items as any) };
      }
      const innerLines = generateEncodeFieldImpl(itemField, itemVar, endianness, runtimeEndianness, indent + "\t", schema);
      lines.push(...innerLines);
    } else {
      // For struct types, encode to bytes first
      // Update context with current absolute position for compression dictionary support
      const itemBytesVar = `${itemVar}_bytes`;
      if (schemaNeedsEncodeContext(schema)) {
        lines.push(`${indent}\t${itemVar}_ctx := childCtx.WithByteOffset(ctx.ByteOffset + encoder.Position())`);
        lines.push(`${indent}\t${itemBytesVar}, err := ${itemVar}.EncodeWithContext(${itemVar}_ctx)`);
      } else {
        lines.push(`${indent}\t${itemBytesVar}, err := ${itemVar}.EncodeWithContext(nil)`);
      }
      lines.push(`${indent}\tif err != nil {`);
      lines.push(`${indent}\t\treturn nil, err`);
      lines.push(`${indent}\t}`);

      // Write item length
      switch (itemLengthType) {
        case "uint8":
          lines.push(`${indent}\tencoder.WriteUint8(uint8(len(${itemBytesVar})))`);
          break;
        case "uint16":
          lines.push(`${indent}\tencoder.WriteUint16(uint16(len(${itemBytesVar})), runtime.${runtimeEndianness})`);
          break;
        case "uint32":
          lines.push(`${indent}\tencoder.WriteUint32(uint32(len(${itemBytesVar})), runtime.${runtimeEndianness})`);
          break;
        case "uint64":
          lines.push(`${indent}\tencoder.WriteUint64(uint64(len(${itemBytesVar})), runtime.${runtimeEndianness})`);
          break;
      }

      // Write item bytes
      lines.push(`${indent}\tfor _, b := range ${itemBytesVar} {`);
      lines.push(`${indent}\t\tencoder.WriteUint8(b)`);
      lines.push(`${indent}\t}`);
    }

    lines.push(`${indent}}`);
  } else {
    // Regular array encoding (fixed, length_prefixed, null_terminated, variant_terminated, signature_terminated)
    const terminalVariants = (field as any).terminal_variants;
    const hasTerminalVariants = terminalVariants && Array.isArray(terminalVariants) && terminalVariants.length > 0;

    // Delta transform: loop-local i64 accumulator holding the previous absolute
    // value. Each element is written as value[i] - prev using the item's own
    // encoding; the logical array is absolutes on both sides.
    const isDeltaTransform = (field as any).transform === "delta";
    const deltaPrevVar = `${itemVar}_deltaPrev`;
    if (isDeltaTransform) {
      lines.push(`${indent}var ${deltaPrevVar} int64 = 0`);
    }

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

    // For string type aliases, inline the encoding config
    let itemField: Field;
    if (schema && typeof items.type === "string" && isStringTypeAlias(items.type, schema)) {
      const typeDef = schema.types[items.type] as any;
      itemField = { name: "", ...typeDef };
    } else {
      itemField = { name: "", type: items.type, ...(items as any) };
    }
    let encodeItemVar = itemVar;
    if (isDeltaTransform) {
      // Compute the delta (cast to the item's Go type) and advance the accumulator.
      const itemGoType = mapFieldToGoType(items, undefined, schema);
      encodeItemVar = `${itemVar}_delta`;
      lines.push(`${indent}\t${encodeItemVar} := ${itemGoType}(int64(${itemVar}) - ${deltaPrevVar})`);
      lines.push(`${indent}\t${deltaPrevVar} = int64(${itemVar})`);
    }
    const innerLines = generateEncodeFieldImpl(itemField, encodeItemVar, endianness, runtimeEndianness, indent + "\t", schema);
    lines.push(...innerLines);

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
 * Generates encoding code for nested struct
 * Uses childCtx (extended with parent fields) instead of ctx
 * Updates ByteOffset to track absolute position for compression dictionary support
 */
function generateEncodeNestedStruct(field: Field, fieldName: string, indent: string, schema?: BinarySchema): string[] {
  const lines: string[] = [];
  // Strip leading * (dereference) for variable naming
  const cleanFieldName = fieldName.replace(/^\*/, "");
  const bytesVar = `${cleanFieldName.replace(/\./g, "_")}_bytes`;
  const ctxVar = `${cleanFieldName.replace(/\./g, "_")}_ctx`;

  // If fieldName starts with * (dereference), wrap in parens for method call
  // e.g., *m.Name.Encode() parses as *(m.Name.Encode()) but we need (*m.Name).Encode()
  const encodeTarget = fieldName.startsWith("*") ? `(${fieldName})` : fieldName;
  if (schemaNeedsEncodeContext(schema)) {
    // Update context with current absolute position for compression dictionary support
    lines.push(`${indent}${ctxVar} := childCtx.WithByteOffset(ctx.ByteOffset + encoder.Position())`);
    lines.push(`${indent}${bytesVar}, err := ${encodeTarget}.EncodeWithContext(${ctxVar})`);
  } else {
    lines.push(`${indent}${bytesVar}, err := ${encodeTarget}.EncodeWithContext(nil)`);
  }
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, err`);
  lines.push(`${indent}}`);
  lines.push(`${indent}for _, b := range ${bytesVar} {`);
  lines.push(`${indent}\tencoder.WriteUint8(b)`);
  lines.push(`${indent}}`);

  return lines;
}

/**
 * Emit a statement writing a length value (lengthExpr is a Go int expression)
 * using the given size type and endianness.
 */
function goWriteSizeStmt(sizeType: string, lengthExpr: string, runtimeEndianness: string, indent: string): string {
  switch (sizeType) {
    case "uint8":
      return `${indent}encoder.WriteUint8(uint8(${lengthExpr}))`;
    case "uint16":
      return `${indent}encoder.WriteUint16(uint16(${lengthExpr}), runtime.${runtimeEndianness})`;
    case "uint64":
      return `${indent}encoder.WriteUint64(uint64(${lengthExpr}), runtime.${runtimeEndianness})`;
    case "uint32":
    default:
      return `${indent}encoder.WriteUint32(uint32(${lengthExpr}), runtime.${runtimeEndianness})`;
  }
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
  lines.push(goWriteSizeStmt(sizeType, `len(${innerVar})`, runtimeEndianness, indent));
  lines.push(goWriteSizeStmt(lengthType, `len(${compVar})`, runtimeEndianness, indent));
  lines.push(`${indent}encoder.WriteBytes(${compVar})`);
  return lines;
}

/**
 * Generates decoding code for a compressed field. `fieldName` is the PascalCase
 * struct field; `varName` the camelCase local base.
 */
function generateDecodeCompressed(field: Field, fieldName: string, varName: string, runtimeEndianness: string, indent: string): string[] {
  const f = field as any;
  const innerType = toGoTypeName(f.value_type);
  const codec: string = f.codec;
  const sizeType: string = f.size_type || "uint32";
  const lengthType: string = f.length_type || "uint32";
  const uSizeVar = `${varName}USize`;
  const cLenVar = `${varName}CLen`;
  const sliceVar = `${varName}Slice`;
  const codecVar = `${varName}Codec`;
  const decompVar = `${varName}Decomp`;
  const decodedVar = `${varName}Decoded`;
  const nm = field.name || fieldName;

  const lines: string[] = [];
  lines.push(`${indent}// Compressed region: read framing, decompress, decode inner type`);
  lines.push(...goReadSizeStmts(sizeType, uSizeVar, runtimeEndianness, indent, nm));
  lines.push(...goReadSizeStmts(lengthType, cLenVar, runtimeEndianness, indent, nm));
  lines.push(`${indent}${sliceVar}, err := decoder.ReadBytesSlice(int(${cLenVar}))`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to read compressed bytes for ${nm}: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(`${indent}${codecVar}, err := runtime.ResolveCodec("${codec}")`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, err`);
  lines.push(`${indent}}`);
  lines.push(`${indent}${decompVar}, err := ${codecVar}.Decompress(${sliceVar}, int(${uSizeVar}))`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, err`);
  lines.push(`${indent}}`);
  lines.push(`${indent}if len(${decompVar}) != int(${uSizeVar}) {`);
  lines.push(`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidEncoding, "decompressed size mismatch for ${nm}: expected %d, got %d", ${uSizeVar}, len(${decompVar}))`);
  lines.push(`${indent}}`);
  lines.push(`${indent}${decodedVar}, err := Decode${innerType}(${decompVar})`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode compressed inner ${nm}: %w", err)`);
  lines.push(`${indent}}`);
  if (fieldName) {
    lines.push(`${indent}result.${fieldName} = *${decodedVar}`);
    lines.push(``);
  }
  return lines;
}

/**
 * Converts conditional expression to Go syntax
 * @param condition - The condition expression (e.g., "version >= 2")
 * @param prefix - The struct variable prefix (e.g., "m" for encoder, "result" for decoder)
 */
function splitTopLevelLogicalGo(expr: string, op: "||" | "&&"): string[] | null {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && expr.startsWith(op, i)) {
      parts.push(expr.slice(start, i));
      i += op.length - 1;
      start = i + 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push(expr.slice(start));
  return parts;
}

function isWrappedInOuterParensGo(expr: string): boolean {
  if (!expr.startsWith("(") || !expr.endsWith(")")) return false;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === "(") depth++;
    else if (expr[i] === ")") {
      depth--;
      if (depth === 0 && i < expr.length - 1) return false;
    }
  }
  return depth === 0;
}

function findTopLevelComparisonGo(expr: string): { lhs: string; op: string; rhs: string } | null {
  const ops = ["==", "!=", ">=", "<=", ">", "<"];
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) {
      for (const op of ops) {
        if (expr.startsWith(op, i)) {
          // Avoid matching `=` inside `==`/`!=`/`>=`/`<=` (handled by op order)
          return {
            lhs: expr.slice(0, i).trim(),
            op,
            rhs: expr.slice(i + op.length).trim(),
          };
        }
      }
    }
  }
  return null;
}

function convertConditionalToGo(condition: string, prefix: string = "m"): string {
  const cond = condition.trim();

  // Helper to convert field path to Go field path
  const toGoPath = (fieldPath: string): string => {
    const parts = fieldPath.split(".");
    return prefix + "." + parts.map(toGoFieldName).join(".");
  };

  // Convert a non-boolean value operand (identifiers/dotted paths -> Go field paths, keeping numbers & literals intact)
  const convertValueExpr = (expr: string): string => {
    const reserved = new Set(["true", "false", "nil"]);
    return expr.replace(/\b(0[xX][0-9a-fA-F]+|0[bB][01]+|\d+|[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\b/g, (tok) => {
      if (/^(?:0[xX]|0[bB]|\d)/.test(tok)) return tok;
      if (reserved.has(tok)) return tok;
      return toGoPath(tok);
    });
  };

  // Compound logical OR (lowest precedence)
  const orParts = splitTopLevelLogicalGo(cond, "||");
  if (orParts) {
    return orParts.map((p) => `(${convertConditionalToGo(p, prefix)})`).join(" || ");
  }

  // Compound logical AND
  const andParts = splitTopLevelLogicalGo(cond, "&&");
  if (andParts) {
    return andParts.map((p) => `(${convertConditionalToGo(p, prefix)})`).join(" && ");
  }

  // Outer grouping parentheses
  if (isWrappedInOuterParensGo(cond)) {
    return `(${convertConditionalToGo(cond.slice(1, -1), prefix)})`;
  }

  // Logical NOT: "!has_data" or "!(a == b)"
  if (cond.startsWith("!") && !cond.startsWith("!=")) {
    return `!(${convertConditionalToGo(cond.slice(1), prefix)})`;
  }

  // Comparison: "<lhs> <op> <rhs>" (handles `version >= 2`, `a == b`, `(flags & 0x01) == 1`, etc.)
  const cmp = findTopLevelComparisonGo(cond);
  if (cmp) {
    return `${convertValueExpr(cmp.lhs)} ${cmp.op} ${convertValueExpr(cmp.rhs)}`;
  }

  // Bitwise AND truthiness check: "flags & 0x01" -> "(m.Flags & 0x01) != 0"
  const bitwiseAndMatch = cond.match(/^(\w+(?:\.\w+)*)\s*&\s*(.+)$/);
  if (bitwiseAndMatch) {
    const [, fieldPath, mask] = bitwiseAndMatch;
    return `(${toGoPath(fieldPath)} & ${convertValueExpr(mask.trim())}) != 0`;
  }

  // Bare field name (boolean check): "has_data" -> "m.HasData"
  const simpleFieldMatch = cond.match(/^(\w+(?:\.\w+)*)$/);
  if (simpleFieldMatch) {
    const [, fieldPath] = simpleFieldMatch;
    return toGoPath(fieldPath);
  }

  throw new Error(`Could not parse conditional: ${condition}`);
}

/**
 * Generates decoding code for a single field
 */
function generateDecodeField(field: Field, defaultEndianness: string, indent: string, schema: BinarySchema, parentTypeName?: string): string[] {
  const lines: string[] = [];
  const fieldAny = field as any;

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

  // Handle conditional fields
  if (fieldAny.conditional) {
    const condition = convertConditionalToGo(fieldAny.conditional, "result");
    lines.push(`${indent}if ${condition} {`);
    const innerLines = generateDecodeFieldImpl(field, fieldName, varName, endianness, runtimeEndianness, indent + "\t", schema, parentTypeName);
    lines.push(...innerLines);
    lines.push(`${indent}}`);
    lines.push(``);
    return lines;
  }

  // Handle optional fields
  if (field.type === "optional") {
    return generateDecodeOptional(field as any, fieldName, varName, endianness, runtimeEndianness, indent, schema);
  }

  return generateDecodeFieldImpl(field, fieldName, varName, endianness, runtimeEndianness, indent, schema, parentTypeName);
}

/**
 * Generates decoding implementation for a field (without conditional/optional wrapper)
 */
function generateDecodeFieldImpl(field: Field, fieldName: string, varName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema, parentTypeName?: string): string[] {
  const lines: string[] = [];

  // field_id_delta: read the wire delta, then reconstruct the absolute id by
  // adding the running accumulator. The decoded value is the absolute id.
  if ((field as any).computed?.type === "field_id_delta") {
    const goType = mapPrimitiveToGoType(field.type);
    const deltaVar = `${varName}Delta`;
    let readExpr: string;
    switch (field.type) {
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
    lines.push(`${indent}result.${fieldName} = ${goType}(__fieldIdAcc) + ${goType}(${deltaVar})`);
    lines.push(`${indent}__fieldIdAcc = int(result.${fieldName})`);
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
      lines.push(...generateDecodeString(syntheticField, fieldName, varName, endianness, indent));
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
        lines.push(...generateDecodeStandaloneDUFieldDiscriminator(
          field as any,
          fieldName,
          refTypeDef,
          indent,
          schema,
          parentTypeName,
        ));
        return lines;
      }
    }
    // Type reference - nested struct. A named discriminated_union (peek
    // discriminator) or choice decodes to its interface value, not a pointer.
    const refKind = schema ? (schema.types[fieldType] as any)?.type : undefined;
    const returnsInterface = refKind === "discriminated_union" || refKind === "choice";
    lines.push(...generateDecodeNestedStruct(field, fieldName, varName, indent, returnsInterface));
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
      const bitSize = (field as any).size || 8;
      const goType = mapFieldToGoType(field);
      lines.push(`${indent}${varName}Bits, err := decoder.ReadBits(${bitSize})`);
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
      lines.push(...generateDecodeString(field as any, fieldName, varName, endianness, indent));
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
      lines.push(...generateDecodeBackReference(field as any, fieldName, varName, endianness, runtimeEndianness, indent));
      return lines; // Early return - back reference handling includes assignment

    case "compressed":
      lines.push(...generateDecodeCompressed(field, fieldName, varName, runtimeEndianness, indent));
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
function generateDecodeOptional(field: any, fieldName: string, varName: string, endianness: string, runtimeEndianness: string, indent: string, schema?: BinarySchema): string[] {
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
  // Special-case bytes: the array-decoder path used by `bytes` writes
  // `result.{fieldName}` directly, which breaks when fieldName is empty
  // (optional). Inline the byte decoding into a local var.
  const valueIsBytes = (valueField as any).type === "bytes";
  if (valueIsBytes) {
    const kind = (valueField as any).kind || "fixed";
    const inner = indent + "\t";
    if (kind === "fixed") {
      const length = (valueField as any).length || 0;
      lines.push(`${inner}${valueVar} := make([]byte, ${length})`);
      lines.push(`${inner}for i := 0; i < ${length}; i++ {`);
      lines.push(`${inner}\tb, err := decoder.ReadUint8()`);
      lines.push(`${inner}\tif err != nil { return nil, fmt.Errorf("failed to decode ${field.name}: %w", err) }`);
      lines.push(`${inner}\t${valueVar}[i] = b`);
      lines.push(`${inner}}`);
    } else if (kind === "length_prefixed") {
      const readLen = goLengthPrefixReadCall(valueField, valueRuntimeEndianness);
      lines.push(`${inner}${valueVar}Len, err := ${readLen}`);
      lines.push(`${inner}if err != nil { return nil, fmt.Errorf("failed to decode ${field.name} length: %w", err) }`);
      lines.push(`${inner}${valueVar} := make([]byte, ${valueVar}Len)`);
      lines.push(`${inner}for i := 0; i < int(${valueVar}Len); i++ {`);
      lines.push(`${inner}\tb, err := decoder.ReadUint8()`);
      lines.push(`${inner}\tif err != nil { return nil, fmt.Errorf("failed to decode ${field.name}: %w", err) }`);
      lines.push(`${inner}\t${valueVar}[i] = b`);
      lines.push(`${inner}}`);
    } else if (kind === "null_terminated") {
      lines.push(`${inner}${valueVar} := []byte{}`);
      lines.push(`${inner}for {`);
      lines.push(`${inner}\tb, err := decoder.ReadUint8()`);
      lines.push(`${inner}\tif err != nil { return nil, fmt.Errorf("failed to decode ${field.name}: %w", err) }`);
      lines.push(`${inner}\tif b == 0 { break }`);
      lines.push(`${inner}\t${valueVar} = append(${valueVar}, b)`);
      lines.push(`${inner}}`);
    }
    lines.push(`${indent}\tresult.${fieldName} = &${valueVar}`);
  } else {
    const innerLines = generateDecodeFieldImpl(valueField, "", valueVar, valueEndianness, valueRuntimeEndianness, indent + "\t", schema);
    lines.push(...innerLines);

    // Assign to result - type references return pointers, primitives need address-of
    // Inline objects and string aliases are never type refs — they decode to primitives
    const primitiveTypes = ["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64", "float32", "float64", "string", "array", "bit", "int", "varlength", "bool", "bytes"];
    const resolvedType = typeof valueType === "object" ? valueType.type : valueType;
    const isTypeRef = typeof valueType === "string"
      && !primitiveTypes.includes(valueType)
      && !(schema && isStringTypeAlias(valueType, schema));
    if (isTypeRef) {
      // Type reference decode returns pointer, assign directly
      lines.push(`${indent}\tresult.${fieldName} = ${valueVar}`);
    } else {
      // Primitive value, take address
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
function generateDecodeString(field: any, fieldName: string, varName: string, endianness: string, indent: string): string[] {
  const lines: string[] = [];
  const kind = field.kind;
  const encoding = field.encoding || "utf8";
  const bytesVar = `${varName}Bytes`;

  // UTF-16: read code units (uint16), then decode to string
  if (encoding === "utf16") {
    const stringEndianness = field.endianness || endianness;
    const runtimeEnd = mapEndianness(stringEndianness);
    const unitsVar = `${varName}Units`;

    switch (kind) {
      case "length_prefixed": {
        const lengthVarName = `${varName}Length`;
        // Read byte count
        lines.push(`${indent}${lengthVarName}, err := ${goLengthPrefixReadCall(field, mapEndianness(endianness))}`);
        lines.push(`${indent}if err != nil {`);
        lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name} length: %w", err)`);
        lines.push(`${indent}}`);
        // Read code units (byte count / 2)
        const numUnitsVar = `${varName}NumUnits`;
        lines.push(`${indent}${numUnitsVar} := int(${lengthVarName}) / 2`);
        lines.push(`${indent}${unitsVar} := make([]uint16, ${numUnitsVar})`);
        lines.push(`${indent}for i := 0; i < ${numUnitsVar}; i++ {`);
        lines.push(`${indent}\tcu, err := decoder.ReadUint16(runtime.${runtimeEnd})`);
        lines.push(`${indent}\tif err != nil {`);
        lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}\t${unitsVar}[i] = cu`);
        lines.push(`${indent}}`);
        break;
      }

      case "null_terminated":
        // Read uint16 code units until 0x0000
        lines.push(`${indent}${unitsVar} := []uint16{}`);
        lines.push(`${indent}for {`);
        lines.push(`${indent}\tcu, err := decoder.ReadUint16(runtime.${runtimeEnd})`);
        lines.push(`${indent}\tif err != nil {`);
        lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}\tif cu == 0 {`);
        lines.push(`${indent}\t\tbreak`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}\t${unitsVar} = append(${unitsVar}, cu)`);
        lines.push(`${indent}}`);
        break;

      case "fixed": {
        const length = field.length || 0;
        const numUnits = Math.floor(length / 2);
        // Read fixed number of code units, trim trailing null units
        lines.push(`${indent}${unitsVar} := make([]uint16, 0, ${numUnits})`);
        lines.push(`${indent}for i := 0; i < ${numUnits}; i++ {`);
        lines.push(`${indent}\tcu, err := decoder.ReadUint16(runtime.${runtimeEnd})`);
        lines.push(`${indent}\tif err != nil {`);
        lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}\tif cu == 0 {`);
        // Read remaining padding bytes
        lines.push(`${indent}\t\tfor j := i + 1; j < ${numUnits}; j++ {`);
        lines.push(`${indent}\t\t\tdecoder.ReadUint16(runtime.${runtimeEnd})`);
        lines.push(`${indent}\t\t}`);
        lines.push(`${indent}\t\tbreak`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}\t${unitsVar} = append(${unitsVar}, cu)`);
        lines.push(`${indent}}`);
        break;
      }

      case "field_referenced": {
        const lengthField = field.length_field;
        const lengthFieldGoName = toGoFieldPath(lengthField);
        const numUnitsVar = `${varName}NumUnits`;
        lines.push(`${indent}${numUnitsVar} := int(result.${lengthFieldGoName}) / 2`);
        lines.push(`${indent}${unitsVar} := make([]uint16, ${numUnitsVar})`);
        lines.push(`${indent}for i := 0; i < ${numUnitsVar}; i++ {`);
        lines.push(`${indent}\tcu, err := decoder.ReadUint16(runtime.${runtimeEnd})`);
        lines.push(`${indent}\tif err != nil {`);
        lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}\t${unitsVar}[i] = cu`);
        lines.push(`${indent}}`);
        break;
      }

      default:
        throw new Error(`Unknown string kind: ${kind}`);
    }

    // Convert code units to string
    if (fieldName) {
      lines.push(`${indent}result.${fieldName} = string(utf16.Decode(${unitsVar}))`);
    } else {
      lines.push(`${indent}${varName} := string(utf16.Decode(${unitsVar}))`);
    }
    lines.push(``);
    return lines;
  }

  switch (kind) {
    case "length_prefixed": {
      // Read length prefix - use unique variable name to avoid redeclaration
      const lengthVarName = `${varName}Length`;
      lines.push(`${indent}${lengthVarName}, err := ${goLengthPrefixReadCall(field, mapEndianness(endianness))}`);
      lines.push(`${indent}if err != nil {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name} length: %w", err)`);
      lines.push(`${indent}}`);

      // Read bytes (bulk read)
      lines.push(`${indent}${bytesVar}, err := decoder.ReadBytesSlice(int(${lengthVarName}))`);
      lines.push(`${indent}if err != nil {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
      lines.push(`${indent}}`);
      break;
    }

    case "null_terminated":
      // Read until null terminator
      lines.push(`${indent}${bytesVar} := []byte{}`);
      lines.push(`${indent}for {`);
      lines.push(`${indent}\tb, err := decoder.ReadUint8()`);
      lines.push(`${indent}\tif err != nil {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\tif b == 0 {`);
      lines.push(`${indent}\t\tbreak`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\t${bytesVar} = append(${bytesVar}, b)`);
      lines.push(`${indent}}`);
      break;

    case "fixed": {
      const length = field.length || 0;
      // Read fixed number of bytes (bulk read), then trim trailing nulls
      lines.push(`${indent}${bytesVar}Raw, err := decoder.ReadBytesSlice(${length})`);
      lines.push(`${indent}if err != nil {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
      lines.push(`${indent}}`);
      // Trim null bytes (fixed strings pad with nulls)
      lines.push(`${indent}${bytesVar} := make([]byte, 0, len(${bytesVar}Raw))`);
      lines.push(`${indent}for _, b := range ${bytesVar}Raw {`);
      lines.push(`${indent}\tif b != 0 {`);
      lines.push(`${indent}\t\t${bytesVar} = append(${bytesVar}, b)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}}`);
      break;
    }

    case "field_referenced": {
      // Length is determined by a separate field (already read into result struct)
      const lengthField = field.length_field;
      const lengthFieldGoName = toGoFieldPath(lengthField);  // Use toGoFieldPath for dotted paths
      lines.push(`${indent}${bytesVar}, err := decoder.ReadBytesSlice(int(result.${lengthFieldGoName}))`);
      lines.push(`${indent}if err != nil {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`);
      lines.push(`${indent}}`);
      break;
    }

    default:
      throw new Error(`Unknown string kind: ${kind}`);
  }

  // Convert bytes to string (encoding-dependent)
  // If fieldName is empty (string is an array item), assign to varName instead of result
  if (encoding === "latin1" || encoding === "ascii") {
    // Latin-1/ASCII: convert each byte to its rune (Unicode code point) value
    // This preserves the full Latin-1 character range (0-255)
    const runesVar = `${bytesVar}Runes`;
    lines.push(`${indent}${runesVar} := make([]rune, len(${bytesVar}))`);
    lines.push(`${indent}for i, b := range ${bytesVar} {`);
    lines.push(`${indent}\t${runesVar}[i] = rune(b)`);
    lines.push(`${indent}}`);
    if (fieldName) {
      lines.push(`${indent}result.${fieldName} = string(${runesVar})`);
    } else {
      lines.push(`${indent}${varName} := string(${runesVar})`);
    }
  } else {
    // UTF-8: use Go's native byte->string conversion
    if (fieldName) {
      lines.push(`${indent}result.${fieldName} = string(${bytesVar})`);
    } else {
      lines.push(`${indent}${varName} := string(${bytesVar})`);
    }
  }
  lines.push(``);

  return lines;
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
    itemType = `${parentTypeName}_${fieldName}_Choice`;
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

  const frameVar = `${varName}Frame`;
  const leaveFrame = kind === "byte_length_prefixed" ? [
    `${indent}if err := decoder.LeaveFrame(&${frameVar}); err != nil {`,
    `${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name}: %w", err)`,
    `${indent}}`,
  ] : [];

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
    lines.push(`${indent}result.${fieldName} = make([]${itemType}, ${lengthVar})`);

    // For length_prefixed_items, handle per-item lengths
    if (kind === "length_prefixed_items") {
      return [...lines, ...generateDecodeLengthPrefixedItems(field, fieldName, endianness, runtimeEndianness, indent)];
    }

    lines.push(`${indent}for i := range result.${fieldName} {`);
  } else if (kind === "field_referenced") {
    // Length is stored in another field - may be local or in context
    const lengthField = (field as any).length_field;
    const lengthFieldGo = toGoFieldPath(lengthField);

    // Check if this field exists in the current type
    // For dotted paths like "header.content_size", check if the first part ("header") is local
    let fieldIsLocal = true;
    if (parentTypeName && schema) {
      const localFields = getTypeFieldNames(parentTypeName, schema);
      const firstPart = lengthField.split('.')[0];
      fieldIsLocal = localFields.has(firstPart);
    }

    if (fieldIsLocal) {
      // Field is local - access directly from result
      lines.push(`${indent}result.${fieldName} = make([]${itemType}, result.${lengthFieldGo})`);
    } else {
      // Field is in parent context - look it up from ctx
      lines.push(`${indent}// Length field "${lengthField}" is from parent context`);
      lines.push(`${indent}var ${varName}Length int`);
      lines.push(`${indent}if ctx != nil {`);
      lines.push(`${indent}\tif v, ok := ctx["${lengthField}"]; ok {`);
      lines.push(`${indent}\t\tswitch vv := v.(type) {`);
      lines.push(`${indent}\t\tcase int:`);
      lines.push(`${indent}\t\t\t${varName}Length = vv`);
      lines.push(`${indent}\t\tcase uint8:`);
      lines.push(`${indent}\t\t\t${varName}Length = int(vv)`);
      lines.push(`${indent}\t\tcase uint16:`);
      lines.push(`${indent}\t\t\t${varName}Length = int(vv)`);
      lines.push(`${indent}\t\tcase uint32:`);
      lines.push(`${indent}\t\t\t${varName}Length = int(vv)`);
      lines.push(`${indent}\t\tcase uint64:`);
      lines.push(`${indent}\t\t\t${varName}Length = int(vv)`);
      lines.push(`${indent}\t\tdefault:`);
      lines.push(`${indent}\t\t\treturn nil, fmt.Errorf("context field '${lengthField}' has unexpected type: %T", v)`);
      lines.push(`${indent}\t\t}`);
      lines.push(`${indent}\t} else {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("context missing required field '${lengthField}'")`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}} else {`);
      lines.push(`${indent}\treturn nil, fmt.Errorf("context required but not provided for field_referenced array '${field.name}'")`);
      lines.push(`${indent}}`);
      lines.push(`${indent}result.${fieldName} = make([]${itemType}, ${varName}Length)`);
    }
    lines.push(`${indent}for i := range result.${fieldName} {`);
  } else if (kind === "computed_count") {
    // Length is computed from an expression using other fields
    const countExpr = (field as any).count_expr || "0";
    const goCountExpr = convertCountExprToGo(countExpr);
    const countVarName = `${varName}Count`;

    lines.push(`${indent}// Computed count expression: ${countExpr}`);
    lines.push(`${indent}${countVarName} := ${goCountExpr}`);
    lines.push(`${indent}result.${fieldName} = make([]${itemType}, ${countVarName})`);
    lines.push(`${indent}for i := 0; i < ${countVarName}; i++ {`);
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
    lines.push(`${indent}${countVar} := int((${headerVar} >> 4) & 0x0F)`);
    lines.push(`${indent}if ${countVar} == 0x0F {`);
    lines.push(`${indent}\t${countVar}Escaped, err := decoder.ReadVarlengthLEB128()`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode ${field.name} packed count: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\t${countVar} = int(${countVar}Escaped)`);
    lines.push(`${indent}}`);
    lines.push(`${indent}result.${fieldName} = make([]${itemType}, ${countVar})`);
    lines.push(`${indent}for i := range result.${fieldName} {`);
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
    lines.push(`${indent}${loopLabel}:`);
    lines.push(`${indent}for {`);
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
    lines.push(`${indent}${loopLabel}:`);
    lines.push(`${indent}for {`);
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
    lines.push(`${indent}${loopLabel}:`);
    lines.push(`${indent}for {`);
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
    lines.push(`${indent}for decoder.Position() < decoder.Len() {`);
    // Fall through to decode item
  } else {
    throw new Error(`Unknown array kind: ${kind}`);
  }

  // Decode item
  const itemVar = `${varName}Item`;

  // Handle nested arrays specially (items.type === "array")
  if (items.type === "array") {
    // Generate inline nested array decoding
    const innerItems = items.items;
    const innerItemType = mapFieldToGoType(innerItems);
    const innerKind = items.kind || "length_prefixed";
    const rowVar = `${varName}Row`;

    // Read inner array length
    if (innerKind === "length_prefixed") {
      lines.push(`${indent}\tinnerLength, err := ${goLengthPrefixReadCall(items, runtimeEndianness)}`);
      lines.push(`${indent}\tif err != nil {`);
      lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode nested array length: %w", err)`);
      lines.push(`${indent}\t}`);
      lines.push(`${indent}\t${rowVar} := make([]${innerItemType}, innerLength)`);
      lines.push(`${indent}\tfor j := range ${rowVar} {`);
    } else if (innerKind === "fixed") {
      const innerLength = items.length || 0;
      lines.push(`${indent}\t${rowVar} := make([]${innerItemType}, ${innerLength})`);
      lines.push(`${indent}\tfor j := 0; j < ${innerLength}; j++ {`);
    } else {
      throw new Error(`Go: array items of kind '${innerKind}' are not supported (field '${field.name}')`);
    }

    // Decode inner array items
    const innerItemVar = `${varName}InnerItem`;
    const innerItemField: Field = {
      name: "",
      type: innerItems.type,
      ...(innerItems as any)
    };
    const innerItemLines = generateDecodeFieldImpl(innerItemField, "", innerItemVar, endianness, runtimeEndianness, indent + "\t\t", schema);
    lines.push(...innerItemLines);

    // Assign inner item to nested array
    const isInnerDiscriminatedUnionTypeRef = schema && schema.types[innerItems.type] &&
      ((schema.types[innerItems.type] as any).type === "discriminated_union" ||
       (schema.types[innerItems.type] as any).variants !== undefined);
    const isInnerStructItem = !isPrimitiveType(innerItems.type) &&
      !["string", "array", "bit", "int", "bitfield", "discriminated_union"].includes(innerItems.type) &&
      !isInnerDiscriminatedUnionTypeRef;
    const innerItemValue = isInnerStructItem ? `*${innerItemVar}` : innerItemVar;
    lines.push(`${indent}\t\t${rowVar}[j] = ${innerItemValue}`);
    lines.push(`${indent}\t}`);

    if (kind === "fixed" || kind === "length_prefixed" || kind === "field_referenced" || kind === "computed_count" || kind === "packed_count") {
      lines.push(`${indent}\tresult.${fieldName}[i] = ${rowVar}`);
    } else {
      lines.push(`${indent}\tresult.${fieldName} = append(result.${fieldName}, ${rowVar})`);
    }
    lines.push(`${indent}}`);
    lines.push(...leaveFrame);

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
    const choiceInterfaceName = parentTypeName ? `${parentTypeName}_${fieldName}_Choice` : "Choice";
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
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("unknown choice discriminator value: %d", discriminator)`);
    lines.push(`${indent}\t}`);

    // Assign to array (interface returned directly, no dereference needed)
    if (kind === "fixed" || kind === "length_prefixed" || kind === "field_referenced" || kind === "computed_count" || kind === "packed_count") {
      lines.push(`${indent}\tresult.${fieldName}[i] = ${itemVar}`);
      lines.push(`${indent}}`);
    } else if (kind === "null_terminated" || kind === "byte_length_prefixed" || kind === "signature_terminated" || kind === "eof_terminated") {
      // For these kinds, we use append since we don't know the count in advance
      lines.push(`${indent}\tresult.${fieldName} = append(result.${fieldName}, ${itemVar})`);
      lines.push(`${indent}}`);
      lines.push(...leaveFrame);
    }

    lines.push(``);
    return lines;
  }

  const itemField: Field = {
    name: "",
    type: items.type,
    ...(items as any)
  };
  const innerLines = generateDecodeFieldImpl(itemField, "", itemVar, endianness, runtimeEndianness, indent + "\t", schema);
  lines.push(...innerLines);

  // Determine if item is a struct type (decode returns pointer, need to dereference)
  // Note: discriminated_union returns an interface, not a pointer, so don't dereference
  // Also check if the item type references a discriminated_union in the schema
  const isDiscriminatedUnionTypeRef = schema && schema.types[items.type] &&
    ((schema.types[items.type] as any).type === "discriminated_union" ||
     (schema.types[items.type] as any).variants !== undefined);
  const isStringAlias = schema && typeof items.type === "string" && isStringTypeAlias(items.type, schema);
  const isStructItem = !isPrimitiveType(items.type) &&
    !["string", "array", "bit", "int", "bitfield", "discriminated_union"].includes(items.type) &&
    !isDiscriminatedUnionTypeRef &&
    !isStringAlias;
  let itemValue = isStructItem ? `*${itemVar}` : itemVar;

  // Delta transform: the decoded value is a delta; reconstruct the absolute via
  // a running i64 sum, then cast back to the item's Go type.
  if (isDeltaTransform) {
    lines.push(`${indent}\t${deltaRunVar} += int64(${itemVar})`);
    itemValue = `${itemType}(${deltaRunVar})`;
  }

  // Assign to array
  if (kind === "fixed" || kind === "length_prefixed" || kind === "field_referenced" || kind === "computed_count" || kind === "packed_count") {
    lines.push(`${indent}\tresult.${fieldName}[i] = ${itemValue}`);
    lines.push(`${indent}}`);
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
  } else if (kind === "signature_terminated" || kind === "byte_length_prefixed" || kind === "eof_terminated") {
    // For these kinds, we use append and check loop condition at the start
    lines.push(`${indent}\tresult.${fieldName} = append(result.${fieldName}, ${itemValue})`);
    lines.push(`${indent}}`);
    lines.push(...leaveFrame);
  }

  lines.push(``);

  return lines;
}

/**
 * Generates decoding code for length-prefixed items array
 */
function generateDecodeLengthPrefixedItems(field: any, fieldName: string, endianness: string, runtimeEndianness: string, indent: string): string[] {
  const lines: string[] = [];
  const itemLengthType = field.item_length_type || "uint32";
  const items = field.items;
  const itemType = items.type;

  lines.push(`${indent}for i := range result.${fieldName} {`);

  // Read item length
  switch (itemLengthType) {
    case "uint8":
      lines.push(`${indent}\titemLength, err := decoder.ReadUint8()`);
      break;
    case "uint16":
      lines.push(`${indent}\titemLength, err := decoder.ReadUint16(runtime.${runtimeEndianness})`);
      break;
    case "uint32":
      lines.push(`${indent}\titemLength, err := decoder.ReadUint32(runtime.${runtimeEndianness})`);
      break;
    case "uint64":
      lines.push(`${indent}\titemLength, err := decoder.ReadUint64(runtime.${runtimeEndianness})`);
      break;
  }
  lines.push(`${indent}\tif err != nil {`);
  lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode item length: %w", err)`);
  lines.push(`${indent}\t}`);
  lines.push(`${indent}\t_ = itemLength // Length used for validation`);

  // For primitive types, decode directly
  if (isPrimitiveType(itemType)) {
    switch (itemType) {
      case "uint8":
        lines.push(`${indent}\titem, err := decoder.ReadUint8()`);
        break;
      case "uint16":
        lines.push(`${indent}\titem, err := decoder.ReadUint16(runtime.${runtimeEndianness})`);
        break;
      case "uint32":
        lines.push(`${indent}\titem, err := decoder.ReadUint32(runtime.${runtimeEndianness})`);
        break;
      case "uint64":
        lines.push(`${indent}\titem, err := decoder.ReadUint64(runtime.${runtimeEndianness})`);
        break;
      case "int8":
        lines.push(`${indent}\titem, err := decoder.ReadInt8()`);
        break;
      case "int16":
        lines.push(`${indent}\titem, err := decoder.ReadInt16(runtime.${runtimeEndianness})`);
        break;
      case "int32":
        lines.push(`${indent}\titem, err := decoder.ReadInt32(runtime.${runtimeEndianness})`);
        break;
      case "int64":
        lines.push(`${indent}\titem, err := decoder.ReadInt64(runtime.${runtimeEndianness})`);
        break;
      case "float32":
        lines.push(`${indent}\titem, err := decoder.ReadFloat32(runtime.${runtimeEndianness})`);
        break;
      case "float64":
        lines.push(`${indent}\titem, err := decoder.ReadFloat64(runtime.${runtimeEndianness})`);
        break;
      case "bool":
        lines.push(`${indent}\titemRaw, err := decoder.ReadUint8()`);
        lines.push(`${indent}\tif err != nil {`);
        lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode item: %w", err)`);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}\titem := itemRaw != 0`);
        break;
      default:
        lines.push(`${indent}\t// Unsupported primitive type: ${itemType}`);
        lines.push(`${indent}\tvar item ${itemType}`);
    }
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode item: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\tresult.${fieldName}[i] = item`);
  } else {
    // For struct types, read item bytes and decode (bulk read)
    lines.push(`${indent}\titemBytes, err := decoder.ReadBytesSlice(int(itemLength))`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode item bytes: %w", err)`);
    lines.push(`${indent}\t}`);

    // Decode item from bytes
    const typeName = toGoTypeName(itemType);
    lines.push(`${indent}\titem, err := Decode${typeName}(itemBytes)`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to decode item: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\tresult.${fieldName}[i] = *item`);
  }

  lines.push(`${indent}}`);
  lines.push(``);

  return lines;
}

/**
 * Generates decoding code for nested struct
 */
function generateDecodeNestedStruct(field: Field, fieldName: string, varName: string, indent: string, returnsInterface: boolean = false): string[] {
  const lines: string[] = [];
  const typeName = toGoTypeName(field.type);

  lines.push(`${indent}${varName}, err := decode${typeName}WithDecoder(decoder)`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to decode ${field.name || 'nested struct'}: %w", err)`);
  lines.push(`${indent}}`);
  // Only assign to result if fieldName is provided (not when decoding array items)
  if (fieldName) {
    lines.push(`${indent}result.${fieldName} = ${returnsInterface ? "" : "*"}${varName}`);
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
function isStringTypeAlias(typeName: string, schema: BinarySchema): boolean {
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
    // Check inline discriminated unions in sequence fields
    if (otherAny.sequence) {
      for (const field of otherAny.sequence) {
        if (field.type === 'discriminated_union' && field.variants) {
          for (const variant of field.variants) {
            if (variant.type === typeName) return false;
          }
        }
        // Check choice fields in arrays
        if (field.type === 'array' && field.items?.type === 'choice') {
          for (const choice of (field.items.choices || [])) {
            if (choice.type === typeName) return false;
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
/** Go encoder method for an unsigned varlength encoding (default DER). */
function goVarlengthWriteMethod(encoding: string | undefined): string {
  switch (encoding || "der") {
    case "leb128": case "leb128_canonical": return "WriteVarlengthLEB128";
    case "ebml": return "WriteVarlengthEBML";
    case "vlq": return "WriteVarlengthVLQ";
    default: return "WriteVarlengthDER";
  }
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

/**
 * Statement writing a length prefix (an element count, or a byte length for
 * strings and bytes) of `def.length_type`: a fixed-width uint8..uint64, or a
 * varlength integer in `def.length_encoding` (default DER). `lenExpr` is an int.
 */
function goLengthPrefixWrite(def: any, lenExpr: string, runtimeEndianness: string, indent: string): string {
  switch (def.length_type || "uint8") {
    case "uint8": return `${indent}encoder.WriteUint8(uint8(${lenExpr}))`;
    case "uint16": return `${indent}encoder.WriteUint16(uint16(${lenExpr}), runtime.${runtimeEndianness})`;
    case "uint32": return `${indent}encoder.WriteUint32(uint32(${lenExpr}), runtime.${runtimeEndianness})`;
    case "uint64": return `${indent}encoder.WriteUint64(uint64(${lenExpr}), runtime.${runtimeEndianness})`;
    case "varlength": {
      const m = goVarlengthWriteMethod(def.length_encoding);
      return m === "WriteVarlengthVLQ"
        ? `${indent}if err := encoder.WriteVarlengthVLQ(uint64(${lenExpr})); err != nil { return nil, err }`
        : `${indent}encoder.${m}(uint64(${lenExpr}))`;
    }
    default: throw new Error(`Unsupported length_type: ${def.length_type}`);
  }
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
  return `${getPrimitiveSizeForType(lengthType)}`;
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
        return `*${mapFieldToGoType(valueType as Field, parentTypeName, schema)}`;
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
function toGoFieldName(name: string): string {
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

// Go reserved words that cannot be used as variable names
const GO_RESERVED_WORDS = new Set([
  "break", "case", "chan", "const", "continue",
  "default", "defer", "else", "fallthrough", "for", "func", "go", "goto",
  "if", "import", "interface", "map", "package", "range", "return", "select", "struct", "switch",
  "type", "var",
]);

/**
 * Converts a field name to Go local variable name (camelCase)
 * Escapes Go reserved words by appending underscore
 */
function toGoVarName(name: string): string {
  const parts = name.split(/[_-]/);
  if (parts.length === 0) return name;

  // First part lowercase, rest capitalized
  let result = parts[0].toLowerCase() + parts.slice(1)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

  // Escape Go reserved words
  if (GO_RESERVED_WORDS.has(result)) {
    result = result + "_";
  }

  return result;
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
function getSentinelValue(goType: string): string {
  switch (goType) {
    case "uint8":
      return "0xFF";
    case "uint16":
      return "0xFFFF";
    case "uint32":
      return "0xFFFFFFFF";
    case "uint64":
      return "0xFFFFFFFFFFFFFFFF";
    default:
      return "0xFFFFFFFF"; // Default to uint32 sentinel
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
  lines.push(`${inner}\treturn nil, fmt.Errorf("unknown choice discriminator value: %d", discriminator)`);
  lines.push(`${inner}}`);
  lines.push(`${indent}}`);
  lines.push(``);

  return lines;
}

/**
 * Generates decoding code for inline discriminated_union field
 */
function generateDecodeInlineDiscriminatedUnion(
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
  const discriminator = field.discriminator || {};
  const variants = field.variants || [];
  const byteBudget = field.byte_budget;

  // Determine which decoder variable to use in variant decode calls
  const decoderVar = byteBudget ? "subDecoder" : "decoder";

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
      result.push(`${innerIndent}variantValue, err := decode${variantTypeName}WithDecoderAndContext(${decoderVar}, variantCtx)`);
    } else {
      result.push(`${innerIndent}variantValue, err := decode${variantTypeName}WithDecoder(${decoderVar})`);
    }
    result.push(`${innerIndent}if err != nil {`);
    result.push(`${innerIndent}\treturn nil, fmt.Errorf("failed to decode ${variant.type} variant: %w", err)`);
    result.push(`${innerIndent}}`);
    result.push(`${innerIndent}result.${fieldName} = variantValue`);
    return result;
  }

  // If byte_budget, create a sub-decoder from a budget-sized slice
  if (byteBudget) {
    const budgetFieldName = toGoFieldName(byteBudget.field);
    lines.push(`${indent}// byte_budget: read exactly result.${budgetFieldName} bytes for variant decoding`);
    lines.push(`${indent}budgetSlice, err := decoder.ReadBytesSlice(int(result.${budgetFieldName}))`);
    lines.push(`${indent}if err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to read byte budget for ${field.name || 'union'}: %w", err)`);
    lines.push(`${indent}}`);
    lines.push(`${indent}subDecoder := runtime.NewBitStreamDecoder(budgetSlice, runtime.MSBFirst)`);
    lines.push(``);
  }

  if (discriminator.peek) {
    // Peek-based discriminator (e.g., DNS compression)
    const peekType = discriminator.peek;
    const peekEndianness = discriminator.endianness || endianness || "big_endian";
    const peekRuntimeEndianness = mapEndianness(peekEndianness);

    // Peek at discriminator value
    switch (peekType) {
      case "uint8":
        lines.push(`${indent}discriminator, err := decoder.PeekUint8()`);
        break;
      case "uint16":
        lines.push(`${indent}discriminator, err := decoder.PeekUint16(runtime.${peekRuntimeEndianness})`);
        break;
      case "uint32":
        lines.push(`${indent}discriminator, err := decoder.PeekUint32(runtime.${peekRuntimeEndianness})`);
        break;
      default:
        lines.push(`${indent}discriminator, err := decoder.PeekUint8()`);
    }
    lines.push(`${indent}if err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to peek discriminator for ${field.name || 'union'}: %w", err)`);
    lines.push(`${indent}}`);
    lines.push(``);

    // Find fallback variant (no 'when' condition)
    const peekFallbackVariant = variants.find((v: any) => !v.when);

    // Generate if-else chain for each variant
    let isFirst = true;
    for (const variant of variants) {
      if (variant.when) {
        // Convert condition: replace 'value' with 'discriminator'
        // Also convert JavaScript operators to Go (=== to ==, !== to !=)
        // Convert JS single-quoted strings to Go double-quoted strings
        let condition = variant.when.replace(/\bvalue\b/g, 'discriminator');
        condition = condition.replace(/===/g, '==').replace(/!==/g, '!=');
        condition = condition.replace(/'([^']*)'/g, '"$1"');
        const ifKeyword = isFirst ? "if" : "} else if";
        isFirst = false;

        lines.push(`${indent}${ifKeyword} ${condition} {`);
        lines.push(...generateVariantDecodeCall(variant, indent + "\t"));
      }
    }

    if (!isFirst) {
      lines.push(`${indent}} else {`);
      if (peekFallbackVariant) {
        lines.push(...generateVariantDecodeCall(peekFallbackVariant, indent + "\t"));
      } else {
        lines.push(`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown discriminator value: %v", discriminator)`);
      }
      lines.push(`${indent}}`);
    }
  } else if (discriminator.field) {
    // Field-based discriminator (use previously decoded field value)
    const fieldPath = toGoFieldPath(discriminator.field);
    const discriminatorVar = `result.${fieldPath}`;

    // Build enum reverse map if discriminator field type is an enum
    let enumReverseLookup: Map<number, string> | null = null;
    let goEnumPrefix: string = "";
    if (schema && parentTypeName) {
      const parentTypeDef = schema.types?.[parentTypeName];
      if (parentTypeDef && "sequence" in parentTypeDef) {
        const rootFieldName = discriminator.field.split('.')[0];
        const discField = (parentTypeDef as any).sequence.find((f: any) => f.name === rootFieldName);
        if (discField && !discriminator.field.includes('.') && typeof discField.type === 'string') {
          const discTypeDef = schema.types?.[discField.type];
          if (discTypeDef && isEnumType(discTypeDef)) {
            enumReverseLookup = new Map<number, string>();
            goEnumPrefix = toGoTypeName(discField.type);
            const enumVariants = (discTypeDef as any).variants as Record<string, number>;
            for (const [name, value] of Object.entries(enumVariants)) {
              enumReverseLookup.set(value, name);
            }
          }
        }
      }
    }

    // Find fallback variant (no 'when' condition)
    const fieldFallbackVariant = variants.find((v: any) => !v.when);

    // Generate if-else chain for each variant
    let isFirst = true;
    for (const variant of variants) {
      if (variant.when) {
        // Convert condition: replace 'value' with the discriminator variable
        // Also convert JavaScript operators to Go (=== to ==, !== to !=)
        // Convert JS single-quoted strings to Go double-quoted strings
        let condition = variant.when.replace(/\bvalue\b/g, discriminatorVar);
        condition = condition.replace(/===/g, '==').replace(/!==/g, '!=');
        condition = condition.replace(/'([^']*)'/g, '"$1"');

        // If discriminator field type is an enum, replace integer literals with Go enum constants
        if (enumReverseLookup) {
          condition = condition.replace(/(==|!=)\s*(0x[0-9a-fA-F]+|\d+)/g, (_match: string, op: string, numStr: string) => {
            const num = Number(numStr);
            const variantName = enumReverseLookup!.get(num);
            if (variantName !== undefined) {
              return `${op} ${goEnumPrefix}${toGoFieldName(variantName)}`;
            }
            return _match;
          });
        }

        const ifKeyword = isFirst ? "if" : "} else if";
        isFirst = false;

        lines.push(`${indent}${ifKeyword} ${condition} {`);
        lines.push(...generateVariantDecodeCall(variant, indent + "\t"));
      }
    }

    if (!isFirst) {
      lines.push(`${indent}} else {`);
      if (fieldFallbackVariant) {
        lines.push(...generateVariantDecodeCall(fieldFallbackVariant, indent + "\t"));
      } else {
        lines.push(`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown discriminator value for ${field.name || 'union'}: %v", ${discriminatorVar})`);
      }
      lines.push(`${indent}}`);
    }
  } else {
    lines.push(`${indent}return nil, runtime.NewError(runtime.ErrorSchemaMismatch, "unsupported discriminator type for ${field.name || 'union'}")`);
  }

  lines.push(``);
  return lines;
}

/**
 * Generates inline dispatch for a field that references a standalone
 * discriminated_union type with a FIELD-based discriminator.
 *
 * The standalone type's own `decodeWithDecoder` can't run because it has no
 * access to the parent's already-decoded tag value. So instead of calling it
 * we emit an if/else-if chain right here against the parent's discriminator
 * field, picking the right variant decoder and assigning its result (which
 * is `*Variant`, already satisfying the union interface) to the parent's
 * field.
 */
function generateDecodeStandaloneDUFieldDiscriminator(
  field: any,
  fieldName: string,
  refTypeDef: any,
  indent: string,
  schema: BinarySchema,
  parentTypeName?: string
): string[] {
  const lines: string[] = [];
  const variants: any[] = refTypeDef.variants || [];
  const discriminatorPath = toGoFieldPath(refTypeDef.discriminator.field);
  const discriminatorVar = `result.${discriminatorPath}`;

  // Enum reverse-map (mirrors the inline-DU code): if the discriminator
  // field's type is an enum, replace numeric literals in `when` conditions
  // with the matching Go enum constants.
  let enumReverseLookup: Map<number, string> | null = null;
  let goEnumPrefix: string = "";
  if (parentTypeName) {
    const parentTypeDef = schema.types?.[parentTypeName];
    if (parentTypeDef && "sequence" in parentTypeDef) {
      const rootFieldName = (refTypeDef.discriminator.field as string).split('.')[0];
      const discField = (parentTypeDef as any).sequence.find((f: any) => f.name === rootFieldName);
      if (discField && !(refTypeDef.discriminator.field as string).includes('.') && typeof discField.type === 'string') {
        const discTypeDef = schema.types?.[discField.type];
        if (discTypeDef && isEnumType(discTypeDef)) {
          enumReverseLookup = new Map<number, string>();
          goEnumPrefix = toGoTypeName(discField.type);
          const enumVariants = (discTypeDef as any).variants as Record<string, number>;
          for (const [name, value] of Object.entries(enumVariants)) {
            enumReverseLookup.set(value, name);
          }
        }
      }
    }
  }

  const fallbackVariant = variants.find((v) => !v.when);
  const conditional = variants.filter((v) => v.when);

  const emitVariantCall = (variant: any, innerIndent: string) => {
    const variantTypeName = toGoTypeName(variant.type);
    const out: string[] = [];
    out.push(`${innerIndent}variantValue, err := decode${variantTypeName}WithDecoder(decoder)`);
    out.push(`${innerIndent}if err != nil {`);
    out.push(`${innerIndent}\treturn nil, fmt.Errorf("failed to decode ${variant.type} variant: %w", err)`);
    out.push(`${innerIndent}}`);
    out.push(`${innerIndent}result.${fieldName} = variantValue`);
    return out;
  };

  let isFirst = true;
  for (const variant of conditional) {
    let condition = (variant.when as string).replace(/\bvalue\b/g, discriminatorVar);
    condition = condition.replace(/===/g, '==').replace(/!==/g, '!=');
    condition = condition.replace(/'([^']*)'/g, '"$1"');
    if (enumReverseLookup) {
      condition = condition.replace(/(==|!=)\s*(0x[0-9a-fA-F]+|\d+)/g, (_m: string, op: string, numStr: string) => {
        const num = Number(numStr);
        const variantName = enumReverseLookup!.get(num);
        if (variantName !== undefined) {
          return `${op} ${goEnumPrefix}${toGoFieldName(variantName)}`;
        }
        return _m;
      });
    }
    const ifKeyword = isFirst ? "if" : "} else if";
    isFirst = false;
    lines.push(`${indent}${ifKeyword} ${condition} {`);
    lines.push(...emitVariantCall(variant, indent + "\t"));
  }

  if (isFirst) {
    // No conditional variants — single fallback only.
    if (fallbackVariant) {
      lines.push(...emitVariantCall(fallbackVariant, indent));
    } else {
      lines.push(`${indent}return nil, fmt.Errorf("standalone discriminated_union ${field.type} has no variants")`);
    }
  } else {
    lines.push(`${indent}} else {`);
    if (fallbackVariant) {
      lines.push(...emitVariantCall(fallbackVariant, indent + "\t"));
    } else {
      lines.push(`${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidVariant, "unknown discriminator value for ${field.name || 'union'}: %v", ${discriminatorVar})`);
    }
    lines.push(`${indent}}`);
  }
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
  indent: string
): string[] {
  const lines: string[] = [];
  const storage = field.storage || "uint16";
  const offsetMask = field.offset_mask || "0x3FFF";
  const targetType = field.target_type;
  const offsetFrom = field.offset_from || "message_start";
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
  lines.push(`${indent}offset := referenceValue & ${offsetMask}`);
  lines.push(``);

  // Save current position and seek to offset
  lines.push(`${indent}// Save current position and seek to referenced offset`);
  lines.push(`${indent}savedPos := decoder.Position()`);
  lines.push(`${indent}savedView := decoder.ViewInput()`);

  if (offsetFrom === "current_position") {
    lines.push(`${indent}if err := decoder.Seek(savedPos + int(offset)); err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to seek back_reference: %w", err)`);
    lines.push(`${indent}}`);
  } else {
    // message_start
    lines.push(`${indent}if err := decoder.Seek(int(offset)); err != nil {`);
    lines.push(`${indent}\treturn nil, fmt.Errorf("failed to seek back_reference: %w", err)`);
    lines.push(`${indent}}`);
  }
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
    lines.push(`${indent}result.${fieldName} = *${varName}`);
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
  const ctxArg = schemaNeedsEncodeContext(schema) ? "childCtx" : "nil";

  // For encoding, we use type assertion to determine variant type
  lines.push(`${indent}// Encode discriminated union variant`);
  lines.push(`${indent}switch v := ${fieldName}.(type) {`);

  for (const variant of variants) {
    const variantTypeName = toGoTypeName(variant.type);
    lines.push(`${indent}case *${variantTypeName}:`);
    lines.push(`${indent}\tvariantBytes, err := v.EncodeWithContext(${ctxArg})`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to encode ${variant.type} variant: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\tfor _, b := range variantBytes {`);
    lines.push(`${indent}\t\tencoder.WriteUint8(b)`);
    lines.push(`${indent}\t}`);
  }

  lines.push(`${indent}default:`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("unknown discriminated union variant type: %T", ${fieldName})`);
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
  const ctxArg = schemaNeedsEncodeContext(schema) ? "childCtx" : "nil";

  // For encoding, use type assertion to determine variant type (same as discriminated_union)
  lines.push(`${indent}// Encode choice variant`);
  lines.push(`${indent}switch v := ${fieldName}.(type) {`);

  for (const choice of choices) {
    const variantTypeName = toGoTypeName(choice.type);
    lines.push(`${indent}case *${variantTypeName}:`);
    lines.push(`${indent}\tvariantBytes, err := v.EncodeWithContext(${ctxArg})`);
    lines.push(`${indent}\tif err != nil {`);
    lines.push(`${indent}\t\treturn nil, fmt.Errorf("failed to encode ${choice.type} variant: %w", err)`);
    lines.push(`${indent}\t}`);
    lines.push(`${indent}\tfor _, b := range variantBytes {`);
    lines.push(`${indent}\t\tencoder.WriteUint8(b)`);
    lines.push(`${indent}\t}`);
  }

  lines.push(`${indent}default:`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("unknown choice variant type: %T", ${fieldName})`);
  lines.push(`${indent}}`);

  return lines;
}

/**
 * Generates encoding code for back_reference field
 */
function generateEncodeBackReferenceImpl(
  field: any,
  fieldName: string,
  endianness: string,
  runtimeEndianness: string,
  indent: string
): string[] {
  const lines: string[] = [];
  const targetType = field.target_type;
  const targetTypeName = toGoTypeName(targetType);

  // For encoding, we just encode the target value directly
  // (full compression dictionary support would require more complex state tracking)
  lines.push(`${indent}// Encode back_reference target value`);
  lines.push(`${indent}targetBytes, err := ${fieldName}.EncodeWithContext(childCtx)`);
  lines.push(`${indent}if err != nil {`);
  lines.push(`${indent}\treturn nil, fmt.Errorf("failed to encode back_reference target: %w", err)`);
  lines.push(`${indent}}`);
  lines.push(`${indent}for _, b := range targetBytes {`);
  lines.push(`${indent}\tencoder.WriteUint8(b)`);
  lines.push(`${indent}}`);

  return lines;
}
