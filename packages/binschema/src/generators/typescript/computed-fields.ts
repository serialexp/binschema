/**
 * Computed field encoding support.
 * Handles auto-computation of length_of, count_of, crc32_of, position_of and the size sums.
 */

import { BinarySchema, Field, Endianness } from "../../schema/binary-schema.js";
import { encoderClassName } from "./type-utils.js";
import { convertConditionalToTypeScript, isFieldConditional } from "./conditional.js";
import { contextArgument } from "./encode-context.js";
import { generateFieldsSize, measuringContext } from "./size-calculation.js";
import { needsEncodeContext } from "../encode-context.js";
import { generateEncodeString } from "./string-support.js";
import { constLiteral } from "./const-support.js";
import { lengthTargetEncoding } from "../string-length-target.js";

/**
 * Generate size dispatch code for a discriminated_union target field.
 * Dispatches on .type and calls each variant encoder's calculateSize.
 * Returns empty string if the field is not a discriminated_union.
 */
function generateDiscriminatedUnionSizeDispatch(
  targetFieldDef: any,
  targetPath: string,
  computedVar: string,
  indent: string,
  contextVar: string,
  schema: BinarySchema
): string {
  if (!targetFieldDef || targetFieldDef.type !== 'discriminated_union') {
    return "";
  }
  const types = new Set<string>((targetFieldDef.variants || []).map((variant: any) => variant.type));
  let code = "";
  for (const type of types) {
    code += `${code === "" ? indent : " else "}if (${targetPath}.type === '${type}') {\n`;
    code += `${indent}  ${computedVar} = new ${encoderClassName(type)}().calculateSize(${targetPath}.value${contextArgument(type, contextVar, schema)});\n`;
    code += `${indent}}`;
  }
  code += ` else {\n`;
  code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown variant type: \${(${targetPath} as any).type}\`);\n`;
  code += `${indent}}\n`;
  return code;
}

/**
 * Generate a unique variable name for a computed field.
 * When nested types are inlined, multiple fields with the same name (e.g., "length")
 * would create variable name collisions. This adds a unique suffix to prevent that.
 */
function makeUniqueComputedVar(fieldName: string): string {
  // Use timestamp + random string for uniqueness
  const suffix = `_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
  return `${fieldName}_computed${suffix}`;
}

/**
 * When `target` names a conditional field next to the computed one: the
 * condition under which the encoder writes it. Undefined for any other target.
 */
function writtenCondition(target: string, targetPath: string, basePath: string, containingFields: Field[] | undefined, schema: BinarySchema): string | undefined {
  const sibling = containingFields?.find((field) => (field as any).name === target);
  return sibling && isFieldConditional(sibling)
    ? `${convertConditionalToTypeScript((sibling as any).conditional, basePath, { fields: containingFields!, schema })} && ${targetPath} !== undefined`
    : undefined;
}

/** Code that throws when the parent that `targetPath` goes through is not there. Empty for a path within the value itself. */
function parentAccessCheck(targetPath: string, indent: string): string {
  const parentAccess = targetPath.match(/context\.parents\[context\.parents\.length - (\d+)\]\.(\w+)/);
  if (!parentAccess) return "";
  const [, levelsUp, parentFieldName] = parentAccess;
  return `${indent}if (context.parents.length < ${levelsUp}) {\n`
    + `${indent}  throw new Error(\`Cannot access parent field '${parentFieldName}': parent navigation exceeds available levels (need ${levelsUp}, have \${context.parents.length})\`);\n`
    + `${indent}}\n`
    + `${indent}if (!${targetPath.split('.').slice(0, -1).join('.')}) {\n`
    + `${indent}  throw new Error(\`Cannot access parent field '${parentFieldName}': parent not found in context\`);\n`
    + `${indent}}\n`;
}

/**
 * Get the writeVarlength method name for a given encoding
 */
export function getVarlengthWriteMethod(encoding: string): string {
  const methodMap: Record<string, string> = {
    'der': 'writeVarlengthDER',
    'leb128': 'writeVarlengthLEB128',
    'leb128_canonical': 'writeVarlengthLEB128',
    'ebml': 'writeVarlengthEBML',
    'vlq': 'writeVarlengthVLQ'
  };
  return methodMap[encoding] || 'writeVarlengthDER'; // Default to DER
}

/** Field types that can carry a computed length, count, size or position. */
const LENGTH_FIELD_TYPES = new Set<string>(["uint8", "uint16", "uint32", "uint64", "varlength"]);

/**
 * Emit the write of a length, count, size or position in the integer type that
 * carries it. The generated code throws when the type cannot hold the value.
 */
export function generateLengthWrite(
  lengthType: string,
  valueExpr: string,
  endianness: Endianness,
  indent: string,
  varlengthEncoding: string = "der"
): string {
  switch (lengthType) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
      return `${indent}this.writeLength(${valueExpr}, "${lengthType}", "${endianness}");\n`;
    case "varlength":
      return `${indent}this.${getVarlengthWriteMethod(varlengthEncoding)}(${valueExpr});\n`;
    default:
      throw new Error(`Unsupported length type: ${lengthType}. Supported types: ${[...LENGTH_FIELD_TYPES].join(", ")}`);
  }
}

/**
 * The value a position_of first<T>/last<T> field carries when the array has no
 * T: 0xFFFFFFFF, or all ones in a field too narrow for that.
 */
function notFoundPosition(fieldType: string): string {
  switch (fieldType) {
    case "uint8": return "0xFF";
    case "uint16": return "0xFFFF";
    default: return "0xFFFFFFFF";
  }
}

/**
 * Generate code to encode a field to bytes and add to contentPieces array.
 * This is used for content-first encoding in from_after_field.
 */
function generateFieldEncodingToBytes(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string,
  baseObjectPath: string,
  lengthFieldName: string,
  computedVar: string,  // The unique computed variable name (e.g., "sequence_length_computed_12345_abc")
  containingFields?: Field[],
  contextVar: string = "context"
): string {
  const fieldAny = field as any;
  const fieldName = fieldAny.name;
  const valuePath = `${baseObjectPath}.${fieldName}`;
  const tempEncoderVar = `${fieldName}_temp`;
  const bytesVar = `${fieldName}_bytes`;

  let code = "";

  // Determine if this is a composite type (has its own encoder)
  const isCompositeType = schema.types && schema.types[fieldAny.type as string];

  // Handle conditional fields
  if ((fieldAny as any).conditional) {
    const condition = (fieldAny as any).conditional;
    // Convert condition to TypeScript
    const tsCondition = convertConditionalToTypeScript(condition, baseObjectPath, containingFields && { fields: containingFields, schema });
    // A const field has no value that could be missing
    const present = fieldAny.const === undefined ? ` && ${valuePath} !== undefined` : "";
    code += `${indent}if (${tsCondition}${present}) {\n`;
    const innerCode = generateFieldEncodingToBytesCore(
      field,
      schema,
      globalEndianness,
      indent + "  ",
      baseObjectPath,
      lengthFieldName,
      containingFields,
      tempEncoderVar,
      bytesVar,
      computedVar,
      valuePath,
      isCompositeType,
      contextVar
    );
    code += innerCode;
    code += `${indent}}\n\n`;
  } else {
    code += generateFieldEncodingToBytesCore(
      field,
      schema,
      globalEndianness,
      indent,
      baseObjectPath,
      lengthFieldName,
      containingFields,
      tempEncoderVar,
      bytesVar,
      computedVar,
      valuePath,
      isCompositeType,
      contextVar
    );
  }

  return code;
}

/**
 * Core logic for encoding a field to bytes
 */
function generateFieldEncodingToBytesCore(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string,
  baseObjectPath: string,
  lengthFieldName: string,
  containingFields: Field[] | undefined,
  tempEncoderVar: string,
  bytesVar: string,
  computedVar: string,
  valuePath: string,
  isCompositeType: boolean,
  contextVar: string
): string {
  const fieldAny = field as any;
  const fieldName = fieldAny.name;
  let code = "";

  // For composite types, use the type's encoder
  if (isCompositeType) {
    const typeName = fieldAny.type as string;
    code += `${indent}// Encode ${fieldName} (composite type: ${typeName})\n`;
    code += `${indent}{\n`;
    code += `${indent}  const ${tempEncoderVar} = new ${encoderClassName(typeName)}();\n`;
    code += `${indent}  const ${bytesVar} = ${tempEncoderVar}.encode(${valuePath}${contextArgument(typeName, contextVar, schema)});\n`;
    code += `${indent}  ${lengthFieldName}_contentPieces.push(${bytesVar});\n`;
    code += `${indent}  ${computedVar} += ${bytesVar}.length;\n`;
    code += `${indent}}\n\n`;
    return code;
  }

  // For arrays, we need to import the array encoding logic
  // This is complex because arrays can have different kinds and item types
  if (fieldAny.type === 'array' && fieldAny.const === undefined) {
    code += `${indent}// Encode ${fieldName} (array)\n`;
    code += `${indent}{\n`;
    code += `${indent}  const ${tempEncoderVar} = new BitStreamEncoder();\n`;

    // Generate array encoding code inline
    // This is a simplified version - we need to handle byte_length_prefixed arrays
    const items = fieldAny.items;
    const itemType = items?.type;

    if (fieldAny.kind === 'byte_length_prefixed') {
      // Encode to temp buffer first to measure size
      code += `${indent}  const arrayTemp = new BitStreamEncoder();\n`;
      code += `${indent}  for (const item of ${valuePath}) {\n`;

      // Check if item type is composite, choice, or primitive
      const isItemComposite = schema.types && schema.types[itemType as string];
      const isItemChoice = itemType === 'choice';

      if (isItemComposite) {
        code += `${indent}    const itemEncoder = new ${encoderClassName(itemType)}();\n`;
        code += `${indent}    const itemBytes = itemEncoder.encode(item${contextArgument(itemType, contextVar, schema)});\n`;
        code += `${indent}    arrayTemp.writeBytes(itemBytes);\n`;
      } else if (isItemChoice) {
        // Handle choice items - check item.type and encode accordingly
        const choices = (items as any).choices || [];
        code += `${indent}    // Choice item - check type and encode\n`;
        for (let i = 0; i < choices.length; i++) {
          const choice = choices[i];
          const ifKeyword = i === 0 ? "if" : "} else if";
          code += `${indent}    ${ifKeyword} (item.type === '${choice.type}') {\n`;
          code += `${indent}      const itemEncoder = new ${encoderClassName(choice.type)}();\n`;
          code += `${indent}      const itemBytes = itemEncoder.encode(item${contextArgument(choice.type, contextVar, schema)});\n`;
          code += `${indent}      arrayTemp.writeBytes(itemBytes);\n`;
        }
        if (choices.length > 0) {
          code += `${indent}    } else {\n`;
          code += `${indent}      throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown choice type: \${(item as any).type}\`);\n`;
          code += `${indent}    }\n`;
        }
      } else {
        throw new Error(`Array '${fieldName}' after from_after_field has items of type '${itemType}', which is not supported yet`);
      }

      code += `${indent}  }\n`;
      code += `${indent}  const arrayBytes = arrayTemp.finish();\n`;
      code += `${indent}  const arrayLength = arrayBytes.length;\n\n`;

      // Write length prefix
      const lengthType = fieldAny.length_type || 'varlength';
      const lengthEncoding = fieldAny.length_encoding || 'der';

      if (lengthType === 'varlength') {
        const lengthMethod = getVarlengthWriteMethod(lengthEncoding);
        code += `${indent}  ${tempEncoderVar}.${lengthMethod}(arrayLength);\n`;
      } else {
        throw new Error(`Array '${fieldName}' after from_after_field has a '${lengthType}' length, which is not supported yet`);
      }

      code += `${indent}  ${tempEncoderVar}.writeBytes(arrayBytes);\n`;
    } else {
      throw new Error(`Array '${fieldName}' after from_after_field has kind '${fieldAny.kind}', which is not supported yet`);
    }

    code += `${indent}  const ${bytesVar} = ${tempEncoderVar}.finish();\n`;
    code += `${indent}  ${lengthFieldName}_contentPieces.push(${bytesVar});\n`;
    code += `${indent}  ${computedVar} += ${bytesVar}.length;\n`;
    code += `${indent}}\n\n`;
    return code;
  }

  // For primitives, const fields, and computed fields, create a temp BitStreamEncoder
  code += `${indent}// Encode ${fieldName}\n`;
  code += `${indent}{\n`;
  code += `${indent}  const ${tempEncoderVar} = new BitStreamEncoder();\n`;

  // Generate the encoding logic
  if (fieldAny.computed) {
    // For computed fields, we need to generate the computation code but to the temp encoder
    // This will handle nested from_after_field recursively!
    code += generateComputedFieldToTempEncoder(field, schema, globalEndianness, indent + "  ", baseObjectPath, tempEncoderVar, containingFields, contextVar);
  } else if (fieldAny.const !== undefined) {
    code += generateConstToTempEncoder(fieldAny, globalEndianness, indent + "  ", tempEncoderVar);
  } else {
    // Regular field - write the value
    code += generatePrimitiveEncoding(field, globalEndianness, indent + "  ", tempEncoderVar, valuePath);
  }

  code += `${indent}  const ${bytesVar} = ${tempEncoderVar}.finish();\n`;
  code += `${indent}  ${lengthFieldName}_contentPieces.push(${bytesVar});\n`;
  code += `${indent}  ${computedVar} += ${bytesVar}.length;\n`;
  code += `${indent}}\n\n`;

  return code;
}

/**
 * Generate primitive field encoding code (to a specific encoder variable)
 */
function generatePrimitiveEncoding(
  field: Field,
  globalEndianness: Endianness,
  indent: string,
  encoderVar: string,
  valuePath: string
): string {
  const fieldAny = field as any;
  const endianness = fieldAny.endianness || globalEndianness;

  let code = "";

  switch (fieldAny.type) {
    case "bit":
      code += `${indent}${encoderVar}.writeBits(${valuePath}, ${fieldAny.size});\n`;
      break;
    case "uint8":
      code += `${indent}${encoderVar}.writeUint8(${valuePath});\n`;
      break;
    case "uint16":
      code += `${indent}${encoderVar}.writeUint16(${valuePath}, "${endianness}");\n`;
      break;
    case "uint32":
      code += `${indent}${encoderVar}.writeUint32(${valuePath}, "${endianness}");\n`;
      break;
    case "uint64":
      code += `${indent}${encoderVar}.writeUint64(BigInt(${valuePath}), "${endianness}");\n`;
      break;
    case "int8":
      code += `${indent}${encoderVar}.writeInt8(${valuePath});\n`;
      break;
    case "int16":
      code += `${indent}${encoderVar}.writeInt16(${valuePath}, "${endianness}");\n`;
      break;
    case "int32":
      code += `${indent}${encoderVar}.writeInt32(${valuePath}, "${endianness}");\n`;
      break;
    case "int64":
      code += `${indent}${encoderVar}.writeInt64(BigInt(${valuePath}), "${endianness}");\n`;
      break;
    case "float32":
      code += `${indent}${encoderVar}.writeFloat32(${valuePath}, "${endianness}");\n`;
      break;
    case "float64":
      code += `${indent}${encoderVar}.writeFloat64(${valuePath}, "${endianness}");\n`;
      break;
    case "string":
      code += `${indent}{\n`;
      code += `${indent}  const encoder = new globalThis.TextEncoder();\n`;
      code += `${indent}  const bytes = encoder.encode(${valuePath});\n`;
      code += `${indent}  for (const byte of bytes) {\n`;
      code += `${indent}    ${encoderVar}.writeUint8(byte);\n`;
      code += `${indent}  }\n`;
      code += `${indent}}\n`;
      break;
    case "varlength": {
      const encoding = fieldAny.encoding || "der";
      const method = getVarlengthWriteMethod(encoding);
      code += `${indent}${encoderVar}.${method}(${valuePath});\n`;
      break;
    }
    case "array":
      // Arrays need special handling - delegate to array encoding helper
      // For now, throw a more informative error with a workaround
      throw new Error(`Array field '${(field as any).name}' within from_after_field requires composite type encoding. This is a known limitation - arrays should be wrapped in a separate type.`);
    default:
      throw new Error(`Unknown primitive type for field encoding to bytes: ${fieldAny.type}`);
  }

  return code;
}

/**
 * Generate the write of a const field to a temp encoder
 */
function generateConstToTempEncoder(field: any, globalEndianness: Endianness, indent: string, encoderVar: string): string {
  if (field.type === "string") {
    const constVar = `_const_${field.name}`;
    return `${indent}const ${constVar} = ${constLiteral(field)};\n`
      + generateEncodeString(field, globalEndianness, constVar, indent).replace(/\bthis\./g, `${encoderVar}.`);
  }
  if (field.type === "array") {
    return `${indent}for (const item of ${constLiteral(field)}) {\n`
      + generatePrimitiveEncoding(field.items, globalEndianness, indent + "  ", encoderVar, "item")
      + `${indent}}\n`;
  }
  return generatePrimitiveEncoding(field, globalEndianness, indent, encoderVar, constLiteral(field));
}

/**
 * Generate computed field encoding to temp encoder
 */
function generateComputedFieldToTempEncoder(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string,
  baseObjectPath: string,
  encoderVar: string,
  containingFields: Field[] | undefined,
  contextVar: string
): string {
  const fieldAny = field as any;
  const computed = fieldAny.computed;

  // Generate the computed field code as normal, but replace 'this' with encoderVar
  const normalCode = generateEncodeComputedField(field, schema, globalEndianness, indent, baseObjectPath, undefined, containingFields, contextVar);

  // Replace all 'this.' with '${encoderVar}.'
  const redirectedCode = normalCode.replace(/\bthis\./g, `${encoderVar}.`);

  return redirectedCode;
}

/**
 * Get the readVarlength method name for a given encoding
 */
export function getVarlengthReadMethod(encoding: string): string {
  const methodMap: Record<string, string> = {
    'der': 'readVarlengthDER',
    'leb128': 'readVarlengthLEB128',
    'leb128_canonical': 'readVarlengthLEB128Canonical',
    'ebml': 'readVarlengthEBML',
    'vlq': 'readVarlengthVLQ'
  };
  return methodMap[encoding] || 'readVarlengthDER'; // Default to DER
}

/**
 * Resolve a computed field target path to the actual value path.
 * Handles relative paths (../) by using context.parents array.
 */
export function resolveComputedFieldPath(target: string, baseObjectPath: string = "value"): string {
  if (!target.startsWith('../')) {
    return `${baseObjectPath}.${target}`;
  }

  // Count how many levels to go up
  let levelsUp = 0;
  let remainingPath = target;
  while (remainingPath.startsWith('../')) {
    levelsUp++;
    remainingPath = remainingPath.slice(3);
  }

  // Go up 'levelsUp' levels in the baseObjectPath
  let currentPath = baseObjectPath;
  let parentsNeeded = 0;

  for (let i = 0; i < levelsUp; i++) {
    const lastDot = currentPath.lastIndexOf('.');
    if (lastDot > 0) {
      currentPath = currentPath.substring(0, lastDot);
    } else {
      // At root level (e.g., "value"), need to use context.parents
      parentsNeeded++;
    }
  }

  // If we need to go beyond the root, use context.parents
  // Count from the end of parents array to get the most recent parent
  if (parentsNeeded > 0) {
    // parentAccessCheck() tells whether that is there; `!` is for the compiler
    return `context.parents[context.parents.length - ${parentsNeeded}].${remainingPath.split('.').join('!.')}!`;
  }

  return `${currentPath}.${remainingPath}`;
}

/** A target that picks an item of an array by its type, like `../sections[first<Block>].body`. */
interface Selector {
  /** Whether the array is outside of the struct that has the computed field */
  outside: boolean;
  array: string;
  pick: "first" | "last" | "corresponding";
  itemType: string;
  /** The path from the item to the value, empty for the item itself */
  rest: string;
}

function parseSelector(target: unknown): Selector | undefined {
  const match = typeof target === "string" ? target.match(/^((?:\.\.\/)*)([^[]+)\[(first|last|corresponding)<(\w+)>\](.*)$/) : null;
  if (!match) return undefined;
  const [, up, array, pick, itemType, rest] = match;
  return { outside: up !== "", array, pick: pick as Selector["pick"], itemType, rest };
}

/** Expression for the item that a selector picks. Undefined, for first and last, if there is none. */
function selectedItem({ outside, array, pick, itemType }: Selector, contextVar: string): string {
  const context = outside ? "context" : contextVar;
  return pick === "corresponding"
    ? `__bs.correspondingItem(${context}.arrays, ${context}.currentItem, "${array}", "${itemType}")`
    : `__bs.${pick}Item(${context}.arrays, "${array}", "${itemType}")`;
}

/** Code that declares `itemVar` as the item that a selector picks, which has to be there. */
function generateRequiredItem(itemVar: string, selector: Selector, contextVar: string, indent: string): string {
  let code = `${indent}const ${itemVar} = ${selectedItem(selector, contextVar)};\n`;
  if (selector.pick !== "corresponding") {
    code += `${indent}if (${itemVar} === undefined) throw new BinSchemaError(ErrorCode.INVALID_VALUE, "${selector.pick} ${selector.itemType} not found in '${selector.array}'");\n`;
  }
  return code;
}

/**
 * Helper function to generate runtime size computation code.
 * Generates code that computes the encoded byte size of a field at runtime by encoding to a temporary buffer.
 */
function generateRuntimeSizeComputation(
  targetPath: string,
  globalEndianness: Endianness,
  indent: string
): { code: string; sizeVar: string } {
  const sizeVar = `${targetPath.replace(/[^a-zA-Z0-9_]/g, "_")}_size`;
  let code = "";

  // For simplicity, we'll encode the value to a temporary encoder and measure the size
  // This handles all types correctly (arrays, structs, strings, etc.)
  code += `${indent}// Compute encoded size of ${targetPath}\n`;
  code += `${indent}const ${sizeVar}_temp = new BitStreamEncoder("${globalEndianness === 'big_endian' ? 'msb_first' : 'lsb_first'}");\n`;
  code += `${indent}const ${sizeVar}_val = ${targetPath};\n`;
  code += `${indent}if (Array.isArray(${sizeVar}_val)) {\n`;
  code += `${indent}  // Encode array elements\n`;
  code += `${indent}  for (const item of ${sizeVar}_val) {\n`;
  code += `${indent}    if (typeof item === 'number') {\n`;
  code += `${indent}      if (Number.isInteger(item)) {\n`;
  code += `${indent}        if (item >= 0 && item <= 255) {\n`;
  code += `${indent}          ${sizeVar}_temp.writeUint8(item);\n`;
  code += `${indent}        } else if (item >= 0 && item <= 65535) {\n`;
  code += `${indent}          ${sizeVar}_temp.writeUint16(item, "${globalEndianness}");\n`;
  code += `${indent}        } else {\n`;
  code += `${indent}          ${sizeVar}_temp.writeUint32(item, "${globalEndianness}");\n`;
  code += `${indent}        }\n`;
  code += `${indent}      } else {\n`;
  code += `${indent}        ${sizeVar}_temp.writeFloat64(item, "${globalEndianness}");\n`;
  code += `${indent}      }\n`;
  code += `${indent}    } else if (typeof item === 'bigint') {\n`;
  code += `${indent}      ${sizeVar}_temp.writeUint64(item, "${globalEndianness}");\n`;
  code += `${indent}    } else if (typeof item === 'object') {\n`;
  code += `${indent}      throw new Error("sum_of_sizes does not support object array elements at runtime; use sum_of_type_sizes instead");\n`;
  code += `${indent}    }\n`;
  code += `${indent}  }\n`;
  code += `${indent}} else if (typeof ${sizeVar}_val === 'string') {\n`;
  code += `${indent}  // Encode string\n`;
  code += `${indent}  const encoder = new globalThis.TextEncoder();\n`;
  code += `${indent}  const bytes = encoder.encode(${sizeVar}_val);\n`;
  code += `${indent}  for (const byte of bytes) {\n`;
  code += `${indent}    ${sizeVar}_temp.writeUint8(byte);\n`;
  code += `${indent}  }\n`;
  code += `${indent}} else if (typeof ${sizeVar}_val === 'object' && ${sizeVar}_val !== null) {\n`;
  code += `${indent}  throw new Error("sum_of_sizes does not support struct targets at runtime; use sum_of_type_sizes or length_of instead");\n`;
  code += `${indent}}\n`;
  code += `${indent}const ${sizeVar} = ${sizeVar}_temp.byteOffset;\n`;

  return { code, sizeVar };
}

/**
 * Generate encoding code for computed field
 * Computes the value and writes it instead of reading from input
 */
export function generateEncodeComputedField(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string,
  currentItemVar?: string,
  containingTypeName?: string,
  containingFields?: Field[],
  contextVar: string = "context"
): string {
  if (!('type' in field)) return "";

  const fieldAny = field as any;
  const computed = fieldAny.computed;
  const fieldName = field.name;
  const baseObjectPath = currentItemVar || "value";

  const endianness = 'endianness' in field && field.endianness
    ? field.endianness
    : globalEndianness;

  let code = "";

  const writesLength = computed.type !== "field_id_delta" && computed.type !== "crc32_of";
  if (writesLength && !LENGTH_FIELD_TYPES.has(field.type)) {
    throw new Error(`Computed field '${fieldName}' (${computed.type}) has unsupported type '${field.type}'. Supported types: ${[...LENGTH_FIELD_TYPES].join(", ")}`);
  }

  // Generate computation based on computed field type
  if (computed.type === "field_id_delta") {
    // Stateful field-id delta: value = id - last_emitted; last_emitted = id.
    // Relies on a struct-scoped `__field_id_acc` declared by the encoder, which
    // only advances for fields actually emitted (this branch runs inside the
    // field's conditional wrapper when the field is optional).
    const id = computed.id ?? 0;
    const computedVar = makeUniqueComputedVar(fieldName);
    code += `${indent}// Computed field '${fieldName}': field_id_delta from last emitted id (id=${id})\n`;
    code += `${indent}const ${computedVar} = ${id} - __field_id_acc;\n`;
    code += `${indent}__field_id_acc = ${id};\n`;
    if (field.type === "bit") {
      code += `${indent}this.writeBits(${computedVar}, ${(fieldAny.size ?? 8)});\n`;
    } else {
      code += generateLengthWrite(field.type, computedVar, endianness, indent, fieldAny.encoding || "leb128");
    }
  } else if (computed.type === "sum_of_type_sizes") {
    const target = computed.target || "";
    const elementType = computed.element_type || "";
    const computedVar = makeUniqueComputedVar(fieldName);

    code += `${indent}// Computed field '${fieldName}': auto-compute sum of sizes for elements of type '${elementType}'\n`;
    code += `${indent}let ${computedVar} = 0;\n`;

    const itemsContext = target.startsWith("../") ? "context" : contextVar;
    const itemContext = needsEncodeContext(elementType, schema) ? `, ${measuringContext(itemsContext, schema)}` : "";
    const encoder = `encoder_${fieldName}`;
    code += `${indent}const ${encoder} = new ${encoderClassName(elementType)}();\n`;
    code += `${indent}for (const item of __bs.itemsOf(${itemsContext}.arrays, "${target.replace(/^(\.\.\/)+/, "")}", "${elementType}")) {\n`;
    code += `${indent}  ${computedVar} += ${encoder}.calculateSize(item.value${itemContext});\n`;
    code += `${indent}}\n`;

    // Write the computed sum
    code += generateLengthWrite(field.type, computedVar, endianness, indent, fieldAny.encoding || "der");
  } else if (computed.type === "sum_of_sizes") {
    const targets: string[] = computed.targets || [];
    const computedVar = makeUniqueComputedVar(fieldName);

    code += `${indent}// Computed field '${fieldName}': auto-compute sum of sizes for ${targets.length} target(s)\n`;
    code += `${indent}let ${computedVar} = 0;\n`;

    // For each target, compute its size and add to sum
    for (const target of targets) {
      const targetPath = resolveComputedFieldPath(target, baseObjectPath);

      const { code: sizeCode, sizeVar } = generateRuntimeSizeComputation(
        targetPath,
        globalEndianness,
        indent
      );

      code += sizeCode;
      code += `${indent}${computedVar} += ${sizeVar};\n`;
    }

    // Write the computed sum
    code += generateLengthWrite(field.type, computedVar, endianness, indent, fieldAny.encoding || "der");
  } else if (computed.type === "count_of") {
    const target: string = computed.target;
    const targetPath = resolveComputedFieldPath(target, baseObjectPath);
    const written = writtenCondition(target, targetPath, baseObjectPath, containingFields, schema);
    const count = written ? `(${written}) ? ${targetPath}.length : 0` : `${targetPath}.length`;
    const computedVar = makeUniqueComputedVar(fieldName);

    code += `${indent}// Computed field '${fieldName}': auto-compute count_of '${target}'\n`;
    code += parentAccessCheck(targetPath, indent);
    code += `${indent}const ${computedVar} = ${count};\n`;
    code += generateLengthWrite(field.type, computedVar, endianness, indent, fieldAny.encoding || "der");
  } else if (computed.type === "length_of") {
    const fromAfterField = (computed as any).from_after_field;
    const computedVar = makeUniqueComputedVar(fieldName);

    // Handle from_after_field (compute size of all fields after specified field)
    if (fromAfterField) {
      if (!containingFields) {
        throw new Error(`Computed field '${fieldName}' uses from_after_field but containingFields not provided to code generator`);
      }

      // Find the index of the from_after_field
      const fromAfterIndex = containingFields.findIndex(f => (f as any).name === fromAfterField);
      if (fromAfterIndex === -1) {
        throw new Error(`Computed field '${fieldName}' references from_after_field '${fromAfterField}' which doesn't exist in type`);
      }

      // Get all fields after the from_after_field (including current computed field itself)
      const currentFieldIndex = containingFields.findIndex(f => (f as any).name === fieldName);
      const fieldsAfter = containingFields.slice(fromAfterIndex + 1);

      code += `${indent}// Computed field '${fieldName}': content-first encoding for all fields after '${fromAfterField}'\n`;
      code += `${indent}// Step 1: Encode all content fields FIRST to get actual byte lengths\n`;
      code += `${indent}const ${fieldName}_contentPieces: Uint8Array[] = [];\n`;
      code += `${indent}let ${computedVar} = 0;\n\n`;

      // Import generateEncodeFieldCore to encode fields
      // For each field after from_after_field (except self), encode it to bytes
      // Skip fields that are "consumed" by nested from_after_field fields
      let skipUntilIndex = -1;
      for (let i = 0; i < fieldsAfter.length; i++) {
        const afterField = fieldsAfter[i];
        const afterFieldAny = afterField as any;

        if (afterFieldAny.name === fieldName) {
          // Skip the computed field itself to avoid circular reference
          continue;
        }

        // If this field is after a nested from_after_field, skip it (already encoded by nested)
        if (i <= skipUntilIndex) {
          continue;
        }

        // Check if this field is a nested from_after_field
        // If so, mark all remaining fields as consumed by it
        if (afterFieldAny.computed?.type === "length_of" && afterFieldAny.computed.from_after_field) {
          // This nested from_after_field will encode all remaining fields after itself
          // So we should skip them in the outer loop
          skipUntilIndex = fieldsAfter.length - 1;
        }

        // Generate code to encode this field to bytes and add to contentPieces
        // Pass the actual computedVar (with unique suffix) not just fieldName
        code += generateFieldEncodingToBytes(
          afterFieldAny,
          schema,
          globalEndianness,
          indent,
          baseObjectPath,
          fieldName,
          computedVar,  // Pass the unique computed variable name
          containingFields,
          contextVar
        );
      }

      // Step 2: NOW we know exact size - write the length
      code += `${indent}// Step 2: Write the length based on actual encoded content size\n`;
      switch (field.type) {
        case "varlength": {
          const encoding = (fieldAny.encoding as string) || "der";
          const methodName = getVarlengthWriteMethod(encoding);
          code += `${indent}this.${methodName}(${computedVar});\n\n`;
          break;
        }
        default:
          throw new Error(`Computed field '${fieldName}' with from_after_field has unsupported type '${field.type}'. Only varlength is currently supported for from_after_field.`);
      }

      // Step 3: Write the content
      code += `${indent}// Step 3: Write the actual content\n`;
      code += `${indent}for (const piece of ${fieldName}_contentPieces) {\n`;
      code += `${indent}  this.writeBytes(piece);\n`;
      code += `${indent}}\n`;

      // Early return - we've handled this computed field AND all fields after it
      return code;
    }

    const targetField = computed.target;
    const selector = parseSelector(targetField);

    // Compute the length value
    code += `${indent}// Computed field '${fieldName}': auto-compute length_of '${targetField}'\n`;
    code += `${indent}let ${computedVar}: number | bigint;\n`;

    let targetPath: string;
    let written: string | undefined;
    let targetFieldDef: any;
    if (selector) {
      const itemVar = `${fieldName}_item`;
      code += generateRequiredItem(itemVar, selector, contextVar, indent);
      targetPath = `${itemVar}.value${selector.rest}`;
      // The length of the item itself is its encoded size.
      if (selector.rest === "") targetFieldDef = { type: selector.itemType };
    } else {
      targetPath = resolveComputedFieldPath(targetField, baseObjectPath);
      code += parentAccessCheck(targetPath, indent);
      written = writtenCondition(targetField, targetPath, baseObjectPath, containingFields, schema);
      const targetFieldName = targetField.split('/')[0]; // Handle paths like "field/subfield"
      targetFieldDef = containingFields?.find(f => (f as any).name === targetFieldName);
    }

    if (written) {
      code += `${indent}if (${written}) {\n`;
      indent += "  ";
    }

    const unionDispatch = computed.encoding ? "" : generateDiscriminatedUnionSizeDispatch(targetFieldDef, targetPath, computedVar, indent, contextVar, schema);
    const offset: number = computed.offset ?? 0;
    if (unionDispatch) {
      code += unionDispatch;
      if (offset !== 0) code += `${indent}${computedVar} += ${offset};\n`;
    } else if (!computed.encoding && targetFieldDef && schema.types[targetFieldDef.type]) {
      code += `${indent}${computedVar} = new ${encoderClassName(targetFieldDef.type)}().calculateSize(${targetPath}${contextArgument(targetFieldDef.type, contextVar, schema)})${offset !== 0 ? ` + ${offset}` : ""};\n`;
    } else {
      const encoding = lengthTargetEncoding(field, containingFields, schema);
      code += `${indent}${computedVar} = __bs.lengthOf(${targetPath}, "${encoding}"${offset !== 0 ? `, ${offset}` : ""});\n`;
    }

    if (written) {
      indent = indent.slice(2);
      code += `${indent}} else {\n${indent}  ${computedVar} = ${offset}; // nothing is written for '${targetField}'\n${indent}}\n`;
    }

    // Write the computed value using appropriate write method
    code += generateLengthWrite(field.type, computedVar, endianness, indent, fieldAny.encoding || "der");
  } else if (computed.type === "crc32_of") {
    const targetField = computed.target;
    const computedVar = makeUniqueComputedVar(fieldName);
    const selector = parseSelector(targetField);

    // Compute CRC32 checksum
    code += `${indent}// Computed field '${fieldName}': auto-compute CRC32 of '${targetField}'\n`;
    if (selector) {
      const itemVar = `${fieldName}_item`;
      code += generateRequiredItem(itemVar, selector, contextVar, indent);
      code += `${indent}const ${computedVar} = crc32(${itemVar}.value${selector.rest});\n`;
    } else {
      const targetPath = resolveComputedFieldPath(targetField, baseObjectPath);
      code += parentAccessCheck(targetPath, indent);
      const written = writtenCondition(targetField, targetPath, baseObjectPath, containingFields, schema);
      code += `${indent}const ${computedVar} = ${written ? `${written} ? crc32(${targetPath}) : 0` : `crc32(${targetPath})`};\n`;
    }

    code += `${indent}this.writeUint32(${computedVar}, "${endianness}");\n`;
  } else if (computed.type === "position_of") {
    const computedVar = makeUniqueComputedVar(fieldName);
    const targetField: string = computed.target;
    const selector = parseSelector(targetField);
    const [, up, parentField] = targetField.match(/^((?:\.\.\/)+)(\w+)$/) ?? [];

    code += `${indent}// Computed field '${fieldName}': position of '${targetField}' in the message\n`;
    if (selector) {
      const item = selectedItem(selector, contextVar);
      const position = selector.pick === "corresponding" ? `${item}.position` : `${item}?.position ?? ${notFoundPosition(field.type)}`;
      code += `${indent}const ${computedVar} = ${position};\n`;
    } else if (parentField) {
      code += `${indent}const ${computedVar} = __bs.parentPosition(context.parentPositions, ${up.length / 3}, "${parentField}");\n`;
    } else {
      const own = containingFields?.findIndex((f) => f.name === fieldName) ?? -1;
      const target = containingFields?.findIndex((f) => f.name === targetField) ?? -1;
      if (own < 0 || target < 0) {
        throw new Error(`Computed field '${fieldName}' has the position of '${targetField}', which is not a field of '${containingTypeName ?? "its type"}' or of a struct around it`);
      }
      // From where this field is, or for an earlier one from the start of the struct
      const isLater = target > own;
      code += `${indent}let ${computedVar} = context.byteOffset${isLater ? " + this.byteOffset" : ""};\n`;
      code += generateFieldsSize(computedVar, containingFields!, isLater ? own : 0, target, containingTypeName ?? fieldName, schema, indent);
    }

    // Write the computed position using appropriate write method
    code += generateLengthWrite(field.type, computedVar, endianness, indent, fieldAny.encoding || "der");
  }

  return code;
}
