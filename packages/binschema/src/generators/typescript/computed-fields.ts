/**
 * Computed field encoding support.
 * Handles auto-computation of length_of, count_of, crc32_of, position_of and the size sums.
 */

import { BinarySchema, Field, Endianness } from "../../schema/binary-schema.js";
import { encoderClassName } from "./type-utils.js";
import { convertConditionalToTypeScript, isFieldConditional } from "./conditional.js";
import { contextArgument, fieldSizeVar, generateEncodedSize } from "./encode-context.js";
import { generateFieldsSize, measuringContext } from "./size-calculation.js";
import { needsEncodeContext } from "../encode-context.js";
import { fixedWidthOf } from "../measurable-size.js";
import { fieldOfType, hasEncodedLength, hasPlacedSizes, isPlacedItem, lengthTargetEncoding, measuredParentPaths, placedSizeFields } from "../length-target.js";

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
    'vlq': 'writeVarlengthVLQ',
    'zigzag': 'writeVarlengthZigZag',
    'leb128_signed': 'writeVarlengthSLEB128'
  };
  const method = methodMap[encoding];
  if (!method) throw new Error(`TypeScript generator: unknown varlength encoding '${encoding}'`);
  return method;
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
 * Encode a from_after_field length and what it covers: `body` writes that content to
 * an encoder of its own, since its size goes first.
 *
 * @param writtenWhen the condition of the length field, if it has one. The content is
 *   written either way.
 */
export function generateLengthAndContent(
  field: any,
  body: string,
  writtenWhen: string | undefined,
  globalEndianness: Endianness,
  indent: string
): string {
  const { name, type, computed, encoding, endianness } = field;
  const content = `${name}_content`;
  const start = `${name}_content_start`;
  const redirected = body
    .replace(/\.byteOffset \+ this\.byteOffset\b/g, `.byteOffset + ${start} + ${content}.byteOffset`)
    .replace(/\bthis\.getBytePosition\(\)/g, `(${start} + ${content}.getBytePosition())`)
    .replace(/\bthis\./g, `${content}.`);

  let code = `${indent}// What follows '${computed.from_after_field}', on an encoder of its own: '${name}' has its length\n`;
  code += `${indent}const ${content} = this.newContent();\n`;
  if (redirected.includes(start)) {
    const width = fixedWidthOf(type);
    if (width === undefined) {
      throw new Error(
        `TypeScript generator: cannot tell the positions of what '${name}' covers: `
        + `the width of that length depends on them`
      );
    }
    const position = `this.getBytePosition() + ${writtenWhen ? `(${writtenWhen} ? ${width} : 0)` : width}`;
    code += `${indent}const ${start} = ${position};\n`;
  }
  code += redirected;
  const length = `${content}.wholeByteLength()${computed.offset ? ` + ${computed.offset}` : ""}`;
  const write = (at: string) => generateLengthWrite(type, length, endianness ?? globalEndianness, at, encoding);
  code += writtenWhen ? `${indent}if (${writtenWhen}) {\n${write(indent + "  ")}${indent}}\n` : write(indent);
  return code + `${indent}this.appendContent(${content});\n`;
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
  code += `${indent}const ${sizeVar}_temp = new (this.constructor as any)() as BitStreamEncoder;\n`;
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
      code += `${indent}this.writeLengthBits(${computedVar}, ${field.size});\n`;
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
    const arrayName = target.replace(/^(\.\.\/)+/, "");
    const isPlaced = isPlacedItem(arrayName, elementType, schema);
    const itemContext = needsEncodeContext(elementType, schema) ? `, ${measuringContext(itemsContext, schema)}` : "";
    const encoder = `encoder_${fieldName}`;
    if (!isPlaced) code += `${indent}const ${encoder} = new ${encoderClassName(elementType)}();\n`;
    code += `${indent}for (const item of __bs.itemsOf(${itemsContext}.arrays, "${arrayName}", "${elementType}")) {\n`;
    code += `${indent}  ${computedVar} += ${isPlaced
      ? `__bs.itemSize(item, ${contextVar}.measuring${field.type === "varlength" ? "" : ", 0"})`
      : `${encoder}.calculateSize(item.value${itemContext})`};\n`;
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
    const computedVar = makeUniqueComputedVar(fieldName);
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
      targetFieldDef = selector.rest === "" ? { type: selector.itemType } : fieldOfType(selector.itemType, selector.rest.slice(1), schema);
      if (targetFieldDef && isFieldConditional(targetFieldDef)) written = `${targetPath} !== undefined`;
    } else {
      targetPath = resolveComputedFieldPath(targetField, baseObjectPath);
      code += parentAccessCheck(targetPath, indent);
      written = writtenCondition(targetField, targetPath, baseObjectPath, containingFields, schema);
      const targetFieldName = targetField.split('/')[0]; // Handle paths like "field/subfield"
      targetFieldDef = containingFields?.find(f => (f as any).name === targetFieldName);
    }

    const offset: number = computed.offset ?? 0;
    const plusOffset = offset !== 0 ? ` + ${offset}` : "";
    const isPlaced = !selector && currentItemVar === undefined && !computed.encoding
      && placedSizeFields(containingFields ?? [], schema).includes(targetFieldDef);
    if (isPlaced) written = undefined; // its FieldSize knows

    if (written) {
      code += `${indent}if (${written}) {\n`;
      indent += "  ";
    }

    if (selector && selector.rest === "" && !computed.encoding && isPlacedItem(selector.array, selector.itemType, schema)) {
      const standIn = field.type === "varlength" ? "" : `, ${Math.max(0, -offset)}`;
      code += `${indent}${computedVar} = __bs.itemSize(${fieldName}_item, ${contextVar}.measuring${standIn})${plusOffset};\n`;
    } else if (isPlaced) {
      code += `${indent}${computedVar} = ${fieldSizeVar(targetFieldDef)}.get(${contextVar}.measuring)${plusOffset};\n`;
    } else if (!computed.encoding && targetFieldDef && hasEncodedLength(targetFieldDef, schema)) {
      code += generateEncodedSize(targetFieldDef, targetPath, computedVar, indent, contextVar, schema);
      if (offset !== 0) code += `${indent}${computedVar} += ${offset};\n`;
    } else {
      const encoding = lengthTargetEncoding(field, containingFields, schema);
      const contentLength = `__bs.lengthOf(${targetPath}, "${encoding}"${offset !== 0 ? `, ${offset}` : ""})`;
      const [, levelsUp] = targetPath.match(/^context\.parents\[context\.parents\.length - (\d+)\]/) ?? [];
      const parentPath = targetField.replace(/^(\.\.\/)+/, "");
      if (levelsUp && !computed.encoding && measuredParentPaths(schema).has(parentPath)) {
        // Which of the two it is depends on the struct that this one is in
        const standIn = field.type === "varlength" ? "" : `, ${Math.max(0, -offset)}`;
        const size = `context.parentSizes[context.parentSizes.length - ${levelsUp}]["${parentPath}"]`;
        code += `${indent}const ${fieldName}_size = ${size};\n`;
        code += `${indent}${computedVar} = ${fieldName}_size !== undefined ? ${fieldName}_size.get(${hasPlacedSizes(schema) ? "context.measuring" : "false"}${standIn})${plusOffset} : ${contentLength};\n`;
      } else {
        code += `${indent}${computedVar} = ${contentLength};\n`;
      }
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
