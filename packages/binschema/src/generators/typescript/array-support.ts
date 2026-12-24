/**
 * Array encoding and decoding support.
 * Handles all array kinds: length_prefixed, fixed, field_referenced, null_terminated, signature_terminated, eof_terminated, variant_terminated.
 */

import { BinarySchema, Endianness, Field } from "../../schema/binary-schema.js";
import { isBuiltinFieldType } from "../../schema/field-types.js";
import { sanitizeVarName } from "./type-utils.js";
import { generateLengthWrite, getVarlengthReadMethod } from "./computed-fields.js";
import { ARRAY_ITER_SUFFIX } from "./shared.js";
import { convertCountToTypeScript } from "./conditional.js";
import { deltaBetween, deltaOperand, deltaZero, wrapToItem } from "./delta.js";
import { minArrayItemBits } from "../min-encoded-bits.js";
import { definitionContextNeeds } from "../encode-context.js";
import { requiredItems, wrongLengthMessage } from "../fixed-length.js";
import { fixedWidthOf, refusePaddingBehindLength } from "../measurable-size.js";
import { unionItems } from "./encode-context.js";
import { measuringContext } from "./size-calculation.js";
import { itemsMayMeasure, measuresItems } from "../length-target.js";

/**
 * Calculate the size of a fixed-size primitive type item for length_prefixed_items.
 */
export function getItemSize(itemDef: any, schema: BinarySchema, globalEndianness: Endianness): number {
  const itemType = itemDef.type;

  // Primitive types
  switch (itemType) {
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
      throw new Error(`length_prefixed_items: Cannot determine size for item type "${itemType}". Only fixed-size primitive types are supported.`);
  }
}

/**
 * Get the write method call for a primitive type (returns just the method call without value).
 */
function getWriteMethodForType(itemType: string, endianness: Endianness, valuePath: string): string {
  switch (itemType) {
    case "uint8":
      return `writeUint8(${valuePath})`;
    case "int8":
      return `writeInt8(${valuePath})`;
    case "uint16":
      return `writeUint16(${valuePath}, "${endianness}")`;
    case "int16":
      return `writeInt16(${valuePath}, "${endianness}")`;
    case "uint32":
      return `writeUint32(${valuePath}, "${endianness}")`;
    case "int32":
      return `writeInt32(${valuePath}, "${endianness}")`;
    case "float32":
      return `writeFloat32(${valuePath}, "${endianness}")`;
    case "uint64":
      return `writeUint64(BigInt(${valuePath}), "${endianness}")`;
    case "int64":
      return `writeInt64(BigInt(${valuePath}), "${endianness}")`;
    case "float64":
      return `writeFloat64(${valuePath}, "${endianness}")`;
    default:
      throw new Error(`Unknown primitive type: ${itemType}`);
  }
}

/** Whether encoding an item first, to put its size in front, is needed: not for these. */
const FIXED_SIZE_PRIMITIVES = new Set(["uint8", "int8", "uint16", "int16", "uint32", "int32", "float32", "uint64", "int64", "float64"]);

/**
 * Generate encoding code for arrays (class-based style).
 * `contextVar` names the context for what is inside the struct that the array is in.
 */
export function generateEncodeArray(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  valuePath: string,
  indent: string,
  generateEncodeFieldCoreImpl: (field: Field, schema: BinarySchema, endianness: Endianness, valuePath: string, indent: string, contextVar?: string) => string,
  contextVar: string = 'context'
): string {
  // Safety check for items field
  if (!field.items || typeof field.items !== 'object' || !('type' in field.items)) {
    throw new Error(`Array field '${field.name ?? valuePath}' has no items, or items without a type`);
  }
  const itemNeeds = definitionContextNeeds(field.items, schema);

  let code = "";

  // Write length prefix if length_prefixed or length_prefixed_items
  if (field.kind === "length_prefixed" || field.kind === "length_prefixed_items") {
    code += generateLengthWrite(field.length_type, `${valuePath}.length`, globalEndianness, indent, field.length_encoding);
  }

  // Write Thrift packed collection header: (count<<4)|element_type_tag, with a
  // 0xF nibble escape + unsigned LEB128 count when count >= 15.
  if (field.kind === "packed_count") {
    const tag = (field.element_type_tag ?? 0) & 0xF;
    code += `${indent}// Thrift packed collection header (count<<4 | type_tag, 0xF escape)\n`;
    code += `${indent}if (${valuePath}.length < 15) {\n`;
    code += `${indent}  this.writeUint8((${valuePath}.length << 4) | ${tag});\n`;
    code += `${indent}} else {\n`;
    code += `${indent}  this.writeUint8(0xF0 | ${tag});\n`;
    code += `${indent}  this.writeVarlengthLEB128(${valuePath}.length);\n`;
    code += `${indent}}\n`;
  }

  // The byte length goes in front of the items, so those are encoded first
  if (field.kind === "byte_length_prefixed") {
    const local = valuePath.replace(/[.\[\]]/g, "_");
    const itemsVar = `${local}_items`;
    const prefixWidth = fixedWidthOf(field.length_type);
    // Without a fixed width, the items only know where they start once their size is
    // known: they are encoded a first time to measure them, and then in place.
    const inPlace = itemNeeds.offsets && prefixWidth === undefined;
    refusePaddingBehindLength(field, field.items, field.name ?? valuePath, schema);

    code += `${indent}// The items, on an encoder of their own${inPlace ? " to measure them" : ""}\n`;
    code += `${indent}const ${itemsVar} = this.newContent();\n`;
    let itemsContext = contextVar;
    if (inPlace) {
      itemsContext = `${local}_measuring`;
      code += `${indent}const ${itemsContext}: EncodingContext = ${measuringContext(contextVar, schema)};\n`;
    } else if (itemNeeds.offsets) {
      itemsContext = `${local}_context`;
      code += `${indent}const ${itemsContext}: EncodingContext = { ...${contextVar}, byteOffset: ${contextVar}.byteOffset + this.byteOffset + ${prefixWidth} };\n`;
    }
    const items = { ...field, kind: "eof_terminated" };
    code += `${indent}{\n`;
    code += generateEncodeArray(items, schema, globalEndianness, valuePath, indent + "  ", generateEncodeFieldCoreImpl, itemsContext)
      .replace(/\bthis\./g, `${itemsVar}.`);
    code += `${indent}}\n`;
    code += generateLengthWrite(field.length_type, `${itemsVar}.wholeByteLength()`, globalEndianness, indent, field.length_encoding);
    return code + (inPlace
      ? generateEncodeArray(items, schema, globalEndianness, valuePath, indent, generateEncodeFieldCoreImpl, contextVar)
      : `${indent}this.appendContent(${itemsVar});\n`);
  }

  // Note: field_referenced arrays don't write their own length -
  // the length field was already written earlier in the sequence

  if (requiredItems(field) !== undefined) {
    code += `${indent}if (${valuePath}.length !== ${field.length}) {\n`;
    code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(wrongLengthMessage(field))} + ${valuePath}.length);\n`;
    code += `${indent}}\n`;
  }

  const fieldName = field.name || valuePath.split('.').pop() || 'array';

  // Write array elements
  // Use unique variable name to avoid shadowing in nested arrays
  const itemVar = valuePath.replace(/[.\[\]]/g, "_") + ARRAY_ITER_SUFFIX;

  // For corresponding<T>: which item is being encoded
  const keepsSizes = measuresItems(fieldName, field.items, schema);
  const iterationVar = itemNeeds.correlates || keepsSizes ? `${itemVar}_iteration` : undefined;
  let itemContext = contextVar;
  if (iterationVar) {
    itemContext = `${itemVar}_context`;
    code += `${indent}const ${iterationVar} = new __bs.ArrayIteration(${contextVar}.arrays, "${fieldName}");\n`;
    code += `${indent}const ${itemContext}: EncodingContext = { ...${contextVar}, currentItem: ${iterationVar} };\n`;
  }
  if (keepsSizes && itemsMayMeasure(fieldName, field.items, schema)) {
    code += `${indent}${iterationVar}.array?.sizes?.starts(${contextVar}.measuring);\n`;
  }
  // A size that something may ask for is the one that the item is written with
  const keepSize = (bits: string) => keepsSizes
    ? `${indent}  ${iterationVar}.array?.sizes?.itemWritten(${itemVar}_index, ${bits}, ${contextVar}.measuring);\n` : "";

  // Track if we encounter a terminal variant (to skip null terminator for null_terminated, or to break for variant_terminated)
  const hasTerminalVariants = (field.kind === "null_terminated" || field.kind === "variant_terminated") && field.terminal_variants && Array.isArray(field.terminal_variants) && field.terminal_variants.length > 0;
  if (hasTerminalVariants) {
    const terminatedVar = valuePath.replace(/[.\[\]]/g, "_") + "_terminated";
    code += `${indent}let ${terminatedVar} = false;\n`;
  }

  // Delta transform: loop-local accumulator holding the previous absolute value.
  // Encode writes value[i] - prev; the logical array is absolutes on both sides.
  const isDeltaTransform = (field as any).transform === "delta";
  if (isDeltaTransform) {
    code += `${indent}let ${itemVar}_delta_prev = ${deltaZero(field.items)};\n`;
  }

  code += `${indent}for (let ${itemVar}_index = 0; ${itemVar}_index < ${valuePath}.length; ${itemVar}_index++) {\n`;
  code += `${indent}  const ${itemVar} = ${valuePath}[${itemVar}_index];\n`;
  if (iterationVar) {
    code += `${indent}  ${iterationVar}.next(${unionItems(field.items, schema) ? `${itemVar}.type` : ""});\n`;
  }

  // For delta arrays, write value[i] - prev using the item's own encoding;
  // the value passed to the item encoder is the delta, not the absolute.
  let encodeValueVar = itemVar;
  if (isDeltaTransform) {
    encodeValueVar = `${itemVar}_delta`;
    code += `${indent}  const ${encodeValueVar} = ${deltaBetween(field.items, itemVar, `${itemVar}_delta_prev`)};\n`;
    code += `${indent}  ${itemVar}_delta_prev = ${deltaOperand(field.items, itemVar)};\n`;
  }

  const framesItems = field.kind === "length_prefixed_items" && field.item_length_type;
  if (framesItems && !FIXED_SIZE_PRIMITIVES.has(field.items.type)) {
    // The size goes in front of the item, so that is encoded first
    const framedVar = `${itemVar}_content`;
    let framedContext = itemContext;
    if (itemNeeds.offsets) {
      framedContext = `${itemVar}_framed`;
      code += `${indent}  const ${framedContext}: EncodingContext = { ...${itemContext}, byteOffset: ${itemContext}.byteOffset + this.byteOffset + ${fixedWidthOf(field.item_length_type)} };\n`;
    }
    code += `${indent}  const ${framedVar} = this.newContent();\n`;
    code += generateEncodeFieldCoreImpl(field.items as Field, schema, globalEndianness, encodeValueVar, indent + "  ", framedContext)
      .replace(/\bthis\./g, `${framedVar}.`);
    code += generateLengthWrite(field.item_length_type, `${framedVar}.wholeByteLength()`, globalEndianness, indent + "  ");
    code += `${indent}  this.appendContent(${framedVar});\n`;
    code += keepSize(`${framedVar}.wholeByteLength() * 8`);
  } else {
    if (framesItems) {
      const itemSize = getItemSize(field.items, schema, globalEndianness);
      code += generateLengthWrite(field.item_length_type, `${itemSize}`, globalEndianness, indent + "  ");
    }
    if (keepsSizes) code += `${indent}  const ${itemVar}_start = this.bitPosition;\n`;
    code += generateEncodeFieldCoreImpl(field.items as Field, schema, globalEndianness, encodeValueVar, indent + "  ", itemContext);
    code += keepSize(`this.bitPosition - ${itemVar}_start`);
  }

  // Check if this is a terminal variant (for null_terminated or variant_terminated arrays with discriminated unions)
  if (hasTerminalVariants) {
    const terminatedVar = valuePath.replace(/[.\[\]]/g, "_") + "_terminated";
    code += `${indent}  // Check if item is a terminal variant\n`;
    const conditions = field.terminal_variants.map((v: string) => `${itemVar}.type === '${v}'`).join(' || ');
    code += `${indent}  if (${conditions}) {\n`;
    code += `${indent}    ${terminatedVar} = true;\n`;
    code += `${indent}    break;\n`;
    code += `${indent}  }\n`;
  }

  code += `${indent}}\n`;

  // Write null terminator if null_terminated and no terminal variant was encountered
  if (field.kind === "null_terminated") {
    if (hasTerminalVariants) {
      const terminatedVar = valuePath.replace(/[.\[\]]/g, "_") + "_terminated";
      code += `${indent}if (!${terminatedVar}) {\n`;
      code += `${indent}  this.writeUint8(0);\n`;
      code += `${indent}}\n`;
    } else {
      code += `${indent}this.writeUint8(0);\n`;
    }
  }

  return code;
}

/**
 * Generate decoding code for arrays (class-based style).
 * Handles all array kinds: length_prefixed, fixed, field_referenced, null_terminated, signature_terminated, eof_terminated, variant_terminated.
 */
export function generateDecodeArray(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  fieldName: string,
  indent: string,
  addTraceLogs: boolean,
  getTargetPath: (fieldName: string) => string,
  generateDecodeFieldCore: (field: Field, schema: BinarySchema, endianness: Endianness, fieldName: string, indent: string, addTraceLogs: boolean) => string
): string {
  const target = getTargetPath(fieldName);
  let code = "";

  if (addTraceLogs) {
    code += `${indent}console.log('[TRACE] Decoding array field ${fieldName}');\n`;
  }

  code += `${indent}${target} = [];\n`;

  // Bounds a byte_length_prefixed array, or an item of length_prefixed_items, to its declared length.
  const frameVar = fieldName.replace(/[.\[\]]/g, "_") + "_frame";

  // Delta transform: loop-local running accumulator. Each wire value is a delta;
  // the decoded array is the running sum (absolutes), so value === decoded_value.
  const isDeltaTransform = (field as any).transform === "delta";
  const deltaRunVar = fieldName.replace(/[.\[\]]/g, "_") + "_delta_run";
  if (isDeltaTransform) {
    code += `${indent}let ${deltaRunVar} = ${deltaZero(field.items)};\n`;
  }

  const minItemBits = minArrayItemBits(field, schema);
  const countedLoop = (lengthVar: string): string =>
    `${indent}const ${lengthVar}_checked = this.checkItemCount(${lengthVar}, ${minItemBits});\n` +
    `${indent}for (let i = 0; i < ${lengthVar}_checked; i++) {\n`;

  // Items that may take no input: no count or terminator bounds how many follow.
  // (A byte_length_prefixed array checks this in its frame.)
  const guardsProgress = minItemBits === 0 && field.kind !== "fixed" && field.kind !== "byte_length_prefixed";
  const cursorVar = fieldName.replace(/[.\[\]]/g, "_") + "_cursor";
  if (guardsProgress) {
    code += `${indent}let ${cursorVar} = -1;\n`;
  }

  // Read length if length_prefixed or length_prefixed_items
  if (field.kind === "length_prefixed" || field.kind === "length_prefixed_items") {
    const lengthType = field.length_type;
    let lengthRead = "";
    switch (lengthType) {
      case "uint8":
        lengthRead = "this.readUint8()";
        break;
      case "uint16":
        lengthRead = `this.readUint16("${globalEndianness}")`;
        break;
      case "uint32":
        lengthRead = `this.readUint32("${globalEndianness}")`;
        break;
      case "uint64":
        lengthRead = `Number(this.readUint64("${globalEndianness}"))`;
        break;
      case "varlength":
        lengthRead = `Number(this.${getVarlengthReadMethod(field.length_encoding || "der")}())`;
        break;
    }
    // Sanitize fieldName for use in variable name (replace dots with underscores)
    const lengthVarName = fieldName.replace(/\./g, "_") + "_length";
    code += `${indent}const ${lengthVarName} = ${lengthRead};\n`;
    code += countedLoop(lengthVarName);

    // Read item length prefix if length_prefixed_items
    if (field.kind === "length_prefixed_items") {
      const itemLengthType = field.item_length_type;
      const itemLengthVarName = fieldName.replace(/\./g, "_") + "_item_length";
      let itemLengthRead = "";
      switch (itemLengthType) {
        case "uint8":
          itemLengthRead = "this.readUint8()";
          break;
        case "uint16":
          itemLengthRead = `this.readUint16("${globalEndianness}")`;
          break;
        case "uint32":
          itemLengthRead = `this.readUint32("${globalEndianness}")`;
          break;
        case "uint64":
          itemLengthRead = `Number(this.readUint64("${globalEndianness}"))`;
          break;
      }
      code += `${indent}  const ${itemLengthVarName} = ${itemLengthRead};\n`;
      code += `${indent}  const ${frameVar} = this.enterFrame(${itemLengthVarName});\n`;
      code += `${indent}  try {\n`;
    }
  } else if (field.kind === "fixed") {
    code += `${indent}for (let i = 0; i < ${field.length}; i++) {\n`;
  } else if (field.kind === "field_referenced") {
    // Length comes from a previously-decoded field
    const lengthField = field.length_field;
    const lengthVarName = fieldName.replace(/\./g, "_") + "_length";

    // Check for _root reference
    if (lengthField.startsWith('_root.')) {
      // A field of the message, see withRoot
      const rootPath = lengthField.substring(6); // Remove "_root."
      code += `${indent}const ${lengthVarName} = _root?.${rootPath.split(".").join("?.")};\n`;
      code += `${indent}if (${lengthVarName} === undefined) {\n`;
      code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VALUE, 'Field-referenced array length field "${lengthField}" not found in the message');\n`;
      code += `${indent}}\n`;
    } else {
      // Regular field reference - need to account for inline type decoding and array items
      // If fieldName is "local_file.entries", lengthField should be resolved relative to "local_file"
      // If fieldName is "entries_item.data", use "entries_item" directly (no "value." prefix)
      const isArrayItem = fieldName.endsWith(ARRAY_ITER_SUFFIX) || fieldName.includes(ARRAY_ITER_SUFFIX + ".");
      const parentPath = fieldName.includes('.') ? fieldName.substring(0, fieldName.lastIndexOf('.')) + '.' : '';
      const fullLengthPath = parentPath + lengthField;

      if (isArrayItem) {
        // For array items, the variable is already scoped (e.g., "entries_item")
        code += `${indent}const ${lengthVarName} = ${fullLengthPath} ?? this.context?.${lengthField};\n`;
      } else {
        // For regular fields, prefix with "value."
        code += `${indent}const ${lengthVarName} = value.${fullLengthPath} ?? this.context?.${lengthField};\n`;
      }
      code += `${indent}if (${lengthVarName} === undefined) {\n`;
      code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VALUE, 'Field-referenced array length field "${lengthField}" not found in value or context');\n`;
      code += `${indent}}\n`;
    }
    code += countedLoop(lengthVarName);
  } else if (field.kind === "computed_count") {
    // Length is computed from an expression referencing earlier fields
    const lengthVarName = fieldName.replace(/\./g, "_") + "_length";
    const isArrayItem = fieldName.endsWith(ARRAY_ITER_SUFFIX) || fieldName.includes(ARRAY_ITER_SUFFIX + ".");
    const parentPath = fieldName.includes('.') ? fieldName.substring(0, fieldName.lastIndexOf('.')) : undefined;
    const objectPath = isArrayItem ? parentPath ?? fieldName : parentPath === undefined ? "value" : `value.${parentPath}`;
    code += `${indent}const ${lengthVarName} = ${convertCountToTypeScript(field.count_expr, objectPath)};\n`;
    code += countedLoop(lengthVarName);
  } else if (field.kind === "packed_count") {
    // Thrift packed collection header: read one byte, take the high nibble as
    // the count (low nibble is the element type tag, ignored on decode). If the
    // high nibble is the 0xF escape, the real count follows as an unsigned LEB128.
    const lengthVarName = fieldName.replace(/\./g, "_") + "_length";
    const headerVarName = fieldName.replace(/\./g, "_") + "_header";
    code += `${indent}const ${headerVarName} = this.readUint8();\n`;
    code += `${indent}let ${lengthVarName} = (${headerVarName} >> 4) & 0x0F;\n`;
    code += `${indent}if (${lengthVarName} === 0x0F) {\n`;
    code += `${indent}  ${lengthVarName} = Number(this.readVarlengthLEB128());\n`;
    code += `${indent}}\n`;
    code += countedLoop(lengthVarName);
  } else if (field.kind === "byte_length_prefixed") {
    // Read byte length prefix, then read items until we've consumed N bytes (ASN.1 SEQUENCE pattern)
    const lengthVarName = fieldName.replace(/\./g, "_") + "_length";
    const lengthType = field.length_type;

    // Read the length prefix
    code += `${indent}// Read byte length prefix\n`;
    if (lengthType === "uint8") {
      code += `${indent}const ${lengthVarName} = this.readUint8();\n`;
    } else if (lengthType === "uint16") {
      code += `${indent}const ${lengthVarName} = this.readUint16("${globalEndianness}");\n`;
    } else if (lengthType === "uint32") {
      code += `${indent}const ${lengthVarName} = this.readUint32("${globalEndianness}");\n`;
    } else if (lengthType === "uint64") {
      code += `${indent}const ${lengthVarName} = Number(this.readUint64("${globalEndianness}"));\n`;
    } else if (lengthType === "varlength") {
      const encoding = field.length_encoding || "der";
      const methodName = getVarlengthReadMethod(encoding);
      code += `${indent}const ${lengthVarName} = Number(this.${methodName}());\n`;
    } else {
      throw new Error(`Unsupported length_type for byte_length_prefixed array: ${lengthType}`);
    }

    code += `${indent}const ${frameVar} = this.enterFrame(${lengthVarName});\n`;
    code += `${indent}try {\n`;
    code += `${indent}while (this.nextInFrame(${frameVar})) {\n`;
  } else if (field.kind === "null_terminated") {
    // For null-terminated arrays, we need to peek ahead to check for null terminator
    // If item type is uint8, we can optimize by reading bytes directly
    const itemType = field.items?.type;

    if (itemType === "uint8" && !isDeltaTransform) {
      // Optimized path for byte arrays
      code += `${indent}while (true) {\n`;
      code += `${indent}  const byte = this.readUint8();\n`;
      code += `${indent}  if (byte === 0) break;\n`;
      code += `${indent}  ${target}.push(byte);\n`;
      code += `${indent}}\n`;
      return code;
    } else {
      // For complex types, peek at the first byte to check for null terminator
      // This assumes the first byte of the item can distinguish null terminator
      code += `${indent}while (true) {\n`;
      code += `${indent}  const firstByte = this.readUint8();\n`;
      code += `${indent}  if (firstByte === 0) break;\n`;
      code += `${indent}  // Rewind one byte since we peeked ahead\n`;
      code += `${indent}  this.byteOffset--;\n`;
      // Fall through to normal item decoding below
    }
  } else if (field.kind === "signature_terminated") {
    // For signature-terminated arrays, peek ahead to check for terminator value
    const terminatorValue = (field as any).terminator_value;
    const terminatorType = (field as any).terminator_type;
    const terminatorEndianness = (field as any).terminator_endianness || globalEndianness;

    if (terminatorValue === undefined || terminatorType === undefined) {
      throw new Error(`signature_terminated array '${field.name}' requires terminator_value and terminator_type`);
    }

    // Generate peek method name based on terminator type
    const peekMethod = `peek${terminatorType.charAt(0).toUpperCase() + terminatorType.slice(1)}`;
    const endiannessArg = terminatorType !== "uint8" ? `"${terminatorEndianness}"` : "";

    code += `${indent}while (true) {\n`;
    code += `${indent}  // Peek ahead to check for terminator signature\n`;
    code += `${indent}  const signature = this.${peekMethod}(${endiannessArg});\n`;
    code += `${indent}  if (signature === ${terminatorValue}) break;\n`;
    // Fall through to normal item decoding below (inside the loop)
  } else if (field.kind === "eof_terminated") {
    // For EOF-terminated arrays, read items until end of stream
    code += `${indent}while (this.byteOffset < this.bytes.length) {\n`;
    // Fall through to normal item decoding below (inside the loop)
  } else if (field.kind === "variant_terminated") {
    // For variant-terminated arrays, read items until a terminal variant is encountered
    code += `${indent}while (true) {\n`;
    // Fall through to normal item decoding below (inside the loop)
    // Terminal variant check happens after the item is decoded
  }

  // Safety check for items field
  if (!field.items || typeof field.items !== 'object' || !('type' in field.items)) {
    code += `${indent}  // ERROR: Array items undefined\n`;
    if (field.kind === "null_terminated" || field.kind === "signature_terminated" || field.kind === "eof_terminated" || field.kind === "variant_terminated") {
      code += `${indent}}\n`;
    } else {
      code += `${indent}}\n`;
    }
    return code;
  }

  if (guardsProgress) {
    code += `${indent}  ${cursorVar} = this.nextItem(${cursorVar});\n`;
  }

  // Read array item
  // Use unique variable name to avoid shadowing in nested arrays
  const itemVar = fieldName.replace(/[.\[\]]/g, "_") + ARRAY_ITER_SUFFIX;
  const itemDecodeCode = generateDecodeFieldCore(
    field.items as Field,
    schema,
    globalEndianness,
    itemVar,
    indent + "  ",
    addTraceLogs
  );

  // For primitive types, directly push
  if (itemDecodeCode.includes(`${itemVar} =`)) {
    code += `${indent}  let ${itemVar}: any;\n`;
    code += itemDecodeCode;
    if (isDeltaTransform) {
      // The wire value is a delta; reconstruct the absolute via running sum.
      code += `${indent}  ${deltaRunVar} = ${wrapToItem(field.items, `${deltaRunVar} + ${deltaOperand(field.items, itemVar)}`)};\n`;
      code += `${indent}  ${target}.push(${field.items.type === "varlength" ? `this.numberIfSafe(${deltaRunVar})` : deltaRunVar});\n`;
    } else {
      code += `${indent}  ${target}.push(${itemVar});\n`;
    }

    // Check if this is a terminal variant (for null_terminated or variant_terminated arrays with discriminated unions)
    if ((field.kind === "null_terminated" || field.kind === "variant_terminated") && field.terminal_variants && Array.isArray(field.terminal_variants)) {
      code += `${indent}  // Check if item is a terminal variant\n`;
      const conditions = field.terminal_variants.map((v: string) => `${itemVar}.type === '${v}'`).join(' || ');
      code += `${indent}  if (${conditions}) {\n`;
      code += `${indent}    break;\n`;
      code += `${indent}  }\n`;
    }
  }

  const leaveFrame = (at: string): string =>
    `${at}} catch (error) {\n` +
    `${at}  throw this.frameError(error);\n` +
    `${at}}\n` +
    `${at}this.leaveFrame(${frameVar});\n`;
  if (field.kind === "length_prefixed_items") code += leaveFrame(indent + "  ");
  code += `${indent}}\n`;
  if (field.kind === "byte_length_prefixed") code += leaveFrame(indent);

  return code;
}

