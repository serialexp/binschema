/**
 * Size Calculation Code Generation
 *
 * Generates calculateSize() methods for encoder classes.
 * Used for:
 * - from_after_field computed lengths (ASN.1/DER)
 * - Buffer pre-allocation optimization
 * - Test validation
 */

import type { Field, BinarySchema, Endianness } from "../../schema/binary-schema.js";
import { encoderClassName } from "./type-utils.js";
import { assertNever, isBuiltinFieldType } from "../../schema/field-types.js";

/**
 * Emit a generated-code throw for a field whose width is not a whole number of
 * bytes.
 *
 * `size` here is a running byte count, so a 3-bit field has no honest value to
 * add. Neighbouring bit fields usually pack together into whole bytes, but this
 * function sees one field at a time and cannot know that. Throwing in the
 * generated code puts the failure at the call that actually needs a size, and
 * says which field and how wide — rather than silently rounding, which would
 * corrupt any `from_after_field` length computed from it.
 */
function generateSubByteUnsupported(
  fieldName: string,
  what: string,
  bits: number,
  indent: string
): string {
  return (
    `${indent}throw new Error("calculateSize cannot size ${what} field '${fieldName}': ` +
    `${bits} bit(s) is not a whole number of bytes");\n`
  );
}

/**
 * Size of a bit-width field (`bit`, `int`, `bitfield`), whose `size` is in bits.
 *
 * Whole bytes are exact; anything else is refused (see above).
 */
function generateBitWidthSizeCalc(
  bits: number | undefined,
  fieldName: string,
  kind: string,
  indent: string
): string {
  if (typeof bits !== "number") {
    return `${indent}throw new Error("calculateSize: ${kind} field '${fieldName}' has no size");\n`;
  }
  if (bits % 8 !== 0) {
    return generateSubByteUnsupported(fieldName, kind, bits, indent);
  }
  return `${indent}size += ${bits / 8}; // ${fieldName} (${kind}, ${bits} bits)\n`;
}

/**
 * Calculate the encoded size of a DER/BER length value
 * - Short form (0-127): 1 byte
 * - Long form (128+): 1 + N bytes, where N = number of bytes needed
 */
function calculateDERLengthSize(value: number): number {
  if (value < 128) {
    return 1; // Short form
  }
  // Long form: 0x80 + N, followed by N bytes
  // Calculate N = number of bytes needed to represent value
  let n = 0;
  let temp = value;
  while (temp > 0) {
    n++;
    temp = temp >> 8;
  }
  return 1 + n; // 1 byte for 0x80+N, then N bytes for value
}

/**
 * Generate runtime code to calculate DER length size
 */
function generateDERLengthSizeCalculation(valueExpr: string): string {
  return `((${valueExpr}) < 128 ? 1 : 1 + Math.ceil(Math.log2(Math.max(1, ${valueExpr})) / 8))`;
}

/**
 * Generate VLQ length size calculation (MIDI-style variable length quantity)
 * VLQ uses 7 bits per byte with MSB as continuation flag
 */
function generateVLQLengthSizeCalculation(valueExpr: string): string {
  // VLQ: 1 byte for 0-127, 2 for 128-16383, 3 for 16384-2097151, 4 for 2097152-268435455
  return `((${valueExpr}) < 0x80 ? 1 : (${valueExpr}) < 0x4000 ? 2 : (${valueExpr}) < 0x200000 ? 3 : 4)`;
}

/**
 * Runtime expression for the encoded byte width of a varlength value in the
 * given encoding. DER: one byte below 128, else 0x80|N plus N big-endian bytes.
 * LEB128 and VLQ: 7 value bits per byte. EBML: 7·n − 1 usable bits in n bytes
 * (the all-ones value of each width is reserved).
 */
function generateVarlengthSizeExpr(encoding: string, valueExpr: string): string {
  switch (encoding) {
    case "der":
      return `((raw: number | bigint) => { let v = BigInt(raw); if (v < 128n) return 1; let n = 0; while (v > 0n) { n++; v >>= 8n; } return 1 + n; })(${valueExpr})`;
    case "leb128":
    case "leb128_canonical":
    case "vlq":
      return `((raw: number | bigint) => { let v = BigInt(raw); let n = 1; while (v >= 128n) { n++; v >>= 7n; } return n; })(${valueExpr})`;
    case "ebml":
      return `((raw: number | bigint) => { const v = BigInt(raw); let n = 1; while (n < 8 && v >= (1n << BigInt(7 * n)) - 1n) n++; return n; })(${valueExpr})`;
    case "zigzag":
      return `((raw: number | bigint) => { const s = BigInt(raw); let u = s >= 0n ? (s << 1n) : ((-s << 1n) - 1n); let n = 1; while (u >= 128n) { n++; u >>= 7n; } return n; })(${valueExpr})`;
    case "leb128_signed":
      return `((raw: number | bigint) => { let v = BigInt(raw); let n = 0; while (true) { const b = v & 0x7fn; v >>= 7n; n++; if ((v === 0n && (b & 0x40n) === 0n) || (v === -1n && (b & 0x40n) !== 0n)) return n; } })(${valueExpr})`;
    default:
      throw new Error(`Unknown varlength encoding: ${encoding}`);
  }
}

/**
 * Generate size calculation code for a single field
 */
export function generateFieldSizeCalculation(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string = "    ",
  valuePrefix: string = "value.",
  containingFields?: Field[]
): string {
  const fieldAny = field as any;
  const fieldName = fieldAny.name;
  let code = "";

  // For computed fields, we need to account for the space they take in the output
  if (fieldAny.computed) {
    const computedType = fieldAny.computed.type;

    // length_of, position_of, count_of, crc32_of, sum_of_sizes, etc. all write data
    // We need to calculate the size of the written field
    if (computedType === "length_of" || computedType === "position_of" ||
        computedType === "count_of" || computedType === "crc32_of" ||
        computedType === "sum_of_sizes" || computedType === "sum_of_type_sizes") {

      const fieldType = fieldAny.type;

      // Fixed-size types
      if (fieldType === "uint8" || fieldType === "int8") {
        code += `${indent}size += 1; // ${fieldName} (computed)\n`;
      } else if (fieldType === "uint16" || fieldType === "int16") {
        code += `${indent}size += 2; // ${fieldName} (computed)\n`;
      } else if (fieldType === "uint32" || fieldType === "int32" || fieldType === "float32") {
        code += `${indent}size += 4; // ${fieldName} (computed)\n`;
      } else if (fieldType === "uint64" || fieldType === "int64" || fieldType === "float64") {
        code += `${indent}size += 8; // ${fieldName} (computed)\n`;
      } else if (fieldType === "varlength") {
        // For varlength fields, calculate the encoded width using the target value and encoding
        const encoding = fieldAny.encoding || "der";

        if (fieldAny.computed.from_after_field) {
          // from_after_field: handled at type level by calling encode()
          code += `${indent}// ${fieldName} (from_after_field): handled by type-level encode()\n`;
        } else if (computedType === "length_of") {
          const target = fieldAny.computed.target;
          const offset = fieldAny.computed.offset || 0;
          if (typeof target === "string" && target.startsWith("../")) {
            code += `${indent}throw new Error("calculateSize cannot measure parent-relative length_of target '${target}' without parent context");\n`;
            return code;
          }
          code += `${indent}// ${fieldName} (computed length_of ${target}${offset !== 0 ? `, offset ${offset}` : ''})\n`;
          code += `${indent}{\n`;
          code += `${indent}  let ${fieldName}_targetSize: number;\n`;

          let targetFieldDef: any = null;
          if (containingFields) {
            targetFieldDef = containingFields.find(f => (f as any).name === target);
          }

          const isCompositeType = targetFieldDef &&
                                  (targetFieldDef as any).type &&
                                  schema.types[(targetFieldDef as any).type] !== undefined &&
                                  (targetFieldDef as any).type !== 'array';

          if (isCompositeType) {
            const typeName = (targetFieldDef as any).type;
            code += `${indent}  const ${fieldName}_encoder = new ${encoderClassName(typeName)}();\n`;
            code += `${indent}  ${fieldName}_targetSize = ${fieldName}_encoder.calculateSize(${valuePrefix}${target});\n`;
          } else {
            code += `${indent}  const ${fieldName}_targetVal: unknown = ${valuePrefix}${target};\n`;
            code += `${indent}  if (typeof ${fieldName}_targetVal === 'number' || typeof ${fieldName}_targetVal === 'bigint') {\n`;
            code += `${indent}    ${fieldName}_targetSize = Number(${fieldName}_targetVal);\n`;
            code += `${indent}  } else if (Array.isArray(${fieldName}_targetVal) || ${fieldName}_targetVal instanceof Uint8Array) {\n`;
            code += `${indent}    ${fieldName}_targetSize = ${fieldName}_targetVal.length;\n`;
            code += `${indent}  } else if (typeof ${fieldName}_targetVal === 'string') {\n`;
            code += `${indent}    ${fieldName}_targetSize = new globalThis.TextEncoder().encode(${fieldName}_targetVal).length;\n`;
            code += `${indent}  } else {\n`;
            code += `${indent}    throw new BinSchemaError(ErrorCode.INVALID_VARIANT, "Unknown target type for length_of computation");\n`;
            code += `${indent}  }\n`;
          }
          if (offset !== 0) {
            code += `${indent}  ${fieldName}_targetSize += ${offset}; // Apply offset\n`;
          }
          code += `${indent}  size += ${generateVarlengthSizeExpr(encoding, `${fieldName}_targetSize`)};\n`;
          code += `${indent}}\n`;
        } else if (computedType === "count_of" && fieldAny.computed.target) {
          const target = fieldAny.computed.target;
          code += `${indent}size += ${generateVarlengthSizeExpr(encoding, `${valuePrefix}${target}.length`)}; // ${fieldName} (computed count_of)\n`;
        } else {
          code += `${indent}throw new Error("calculateSize does not support computed ${computedType} for varlength field '${fieldName}'");\n`;
        }
      }

      return code;
    }

    // Other computed types (like discriminators) might not write anything
    return "";
  }

  const fieldType = fieldAny.type;

  // Handle const fields (fixed size, always encoded)
  if (fieldAny.const !== undefined) {
    // Const fields have fixed size based on type
    switch (fieldType) {
      case "uint8":
      case "int8":
        code += `${indent}size += 1; // ${fieldName} (const)\n`;
        return code;
      case "uint16":
      case "int16":
        code += `${indent}size += 2; // ${fieldName} (const)\n`;
        return code;
      case "uint32":
      case "int32":
      case "float32":
        code += `${indent}size += 4; // ${fieldName} (const)\n`;
        return code;
      case "uint64":
      case "int64":
      case "float64":
        code += `${indent}size += 8; // ${fieldName} (const)\n`;
        return code;
      case "string":
        if (fieldAny.kind === "fixed") {
          code += `${indent}size += ${fieldAny.length}; // ${fieldName} (string const)\n`;
        }
        return code;
      case "array": {
        const itemType = fieldAny.items?.type;
        const itemSizes: Record<string, number> = {
          uint8: 1, int8: 1, bool: 1,
          uint16: 2, int16: 2,
          uint32: 4, int32: 4, float32: 4,
          uint64: 8, int64: 8, float64: 8,
        };
        const len = fieldAny.length ?? (Array.isArray(fieldAny.const) ? fieldAny.const.length : 0);
        const elemSize = itemSizes[itemType];
        if (elemSize !== undefined) {
          code += `${indent}size += ${len * elemSize}; // ${fieldName} (array const)\n`;
          return code;
        }
        throw new Error(`Unsupported const array item type '${itemType}' for field '${fieldName}'`);
      }
      default:
        throw new Error(`Unsupported const field type '${fieldType}' for field '${fieldName}'`);
    }
  }

  // Handle conditional fields (only calculate if condition is true)
  if (fieldAny.if) {
    code += `${indent}if (${fieldAny.if}) {\n`;
    indent += "  ";
  }

  // A field type is either a built-in keyword or a reference to a user-defined
  // type, and nothing in the string distinguishes them. Peel the type reference
  // off here so the switch below sees only keywords and can be exhaustive —
  // letting a keyword fall through to the type-reference path is what produced
  // `new optionalEncoder()`, a class that never existed, for five field types.
  if (!isBuiltinFieldType(fieldType)) {
    code += `${indent}// ${fieldName}: custom type (${fieldType})\n`;
    code += `${indent}const ${fieldName}_encoder = new ${encoderClassName(fieldType)}();\n`;
    code += `${indent}size += ${fieldName}_encoder.calculateSize(${valuePrefix}${fieldName});\n`;
    if (fieldAny.if) {
      indent = indent.substring(2);
      code += `${indent}}\n`;
    }
    return code;
  }

  // Generate size calculation based on field type
  switch (fieldType) {
    case "uint8":
    case "int8":
      code += `${indent}size += 1; // ${fieldName}\n`;
      break;

    case "uint16":
    case "int16":
      code += `${indent}size += 2; // ${fieldName}\n`;
      break;

    case "uint32":
    case "int32":
    case "float32":
      code += `${indent}size += 4; // ${fieldName}\n`;
      break;

    case "uint64":
    case "int64":
    case "float64":
      code += `${indent}size += 8; // ${fieldName}\n`;
      break;

    case "varlength": {
      const encoding = fieldAny.encoding || "der";
      code += `${indent}// ${fieldName}: varlength (${encoding})\n`;
      code += `${indent}size += ${generateVarlengthSizeExpr(encoding, `${valuePrefix}${fieldName}`)};\n`;
      break;
    }

    case "string": {
      const encoding = fieldAny.encoding || "utf8";
      code += `${indent}// ${fieldName}: string (${encoding})\n`;

      let byteLengthExpr: string;
      if (encoding === "utf8") {
        // UTF-8 can use multi-byte encoding, use TextEncoder for accurate byte count
        byteLengthExpr = `new globalThis.TextEncoder().encode(${valuePrefix}${fieldName}).length`;
      } else if (encoding === "ascii" || encoding === "latin1") {
        // ASCII and Latin-1 are 1:1 byte mappings, string length = byte length
        byteLengthExpr = `${valuePrefix}${fieldName}.length`;
      } else {
        code += `${indent}throw new Error("Size calculation for ${encoding} string encoding not yet implemented");\n`;
        break;
      }
      code += `${indent}size += ${byteLengthExpr};\n`;
      // A length_prefixed string's prefix holds its byte length.
      if (fieldAny.kind === "length_prefixed") {
        code += emitCountPrefixSize(fieldAny.length_type || "uint8", fieldAny.length_encoding, byteLengthExpr, indent);
      }
      break;
    }

    case "array": {
      code += generateArrayLikeSizeCalc(fieldAny, fieldAny.items, fieldName, indent, valuePrefix, schema, globalEndianness);
      break;
    }

    case "bytes": {
      // `bytes` is sugar for array<uint8>. Reuse the array size logic so encode
      // (which delegates bytes to the array encoder with implicit uint8 items —
      // see generateEncodeFieldCore) and calculateSize stay in lockstep, instead
      // of falling through to the composite-type `new <Type>Encoder()` default
      // and emitting a non-existent `bytesEncoder`.
      code += generateArrayLikeSizeCalc(fieldAny, { type: "uint8" }, fieldName, indent, valuePrefix, schema, globalEndianness);
      break;
    }

    case "discriminated_union": {
      // Dispatch on variant .type and call each variant's calculateSize
      const variants = fieldAny.variants || [];
      const duPath = `${valuePrefix}${fieldName}`;
      for (let i = 0; i < variants.length; i++) {
        const v = variants[i];
        const ifKw = i === 0 ? "if" : "else if";
        if (v.when) {
          code += `${indent}${ifKw} (${duPath}.type === '${v.type}') {\n`;
        } else {
          code += `${indent}else {\n`;
        }
        code += `${indent}  const _enc = new ${encoderClassName(v.type)}();\n`;
        code += `${indent}  size += _enc.calculateSize(${duPath}.value);\n`;
        code += `${indent}}\n`;
      }
      const hasFallback = variants.some((v: any) => !v.when);
      if (!hasFallback) {
        code += `${indent}else {\n`;
        // Cast to any: the variant union is exhaustive, so TS narrows this
        // fallthrough to `never` and a bare `.type` access would be a type error.
        code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown variant type for ${fieldName}: \${(${duPath} as any).type}\`);\n`;
        code += `${indent}}\n`;
      }
      break;
    }

    case "padding": {
      // Alignment padding writes zero bytes to reach an `align_to` boundary; it
      // has no value field, so size is derived from the current position rather
      // than from input. Mirrors generateEncodeFieldCore's padding case. Uses
      // the accumulated `size` as the position — exact when the struct starts on
      // an aligned boundary (the common case), which is all the relative size
      // model can express.
      const alignTo = fieldAny.align_to;
      code += `${indent}size += (${alignTo} - (size % ${alignTo})) % ${alignTo}; // ${fieldName} (alignment padding)\n`;
      break;
    }

    case "bool":
      // generateEncodeFieldCore writes a whole byte (`writeUint8(v ? 1 : 0)`),
      // not a bit.
      code += `${indent}size += 1; // ${fieldName} (bool)\n`;
      break;

    case "bit":
    case "int":
      code += generateBitWidthSizeCalc(fieldAny.size, fieldName, fieldType, indent);
      break;

    case "bitfield":
      // `size` is the bitfield's total width in bits; the sub-fields carve it up
      // and add nothing of their own.
      code += generateBitWidthSizeCalc(fieldAny.size, fieldName, "bitfield", indent);
      break;

    case "optional": {
      // The presence indicator is written unconditionally — 0 for absent, 1 for
      // present (see generateEncodeOptional) — so it is counted outside the
      // guard. Only the value itself is conditional.
      const presenceType = fieldAny.presence_type || "uint8";
      code += `${indent}// ${fieldName}: optional (presence: ${presenceType})\n`;
      if (presenceType === "bit") {
        code += generateSubByteUnsupported(fieldName, "optional with presence_type 'bit'", 1, indent);
        break;
      }
      code += `${indent}size += 1; // ${fieldName} presence indicator\n`;
      code += `${indent}if (${valuePrefix}${fieldName} !== undefined && ${valuePrefix}${fieldName} !== null) {\n`;
      // Mirror generateEncodeOptional: the value is sized as a synthetic field
      // built from value_type, so an inline `{type: "bytes", ...}` and a named
      // type reference both take the path they would take on their own.
      const valueType = fieldAny.value_type;
      const syntheticField: any =
        typeof valueType === "object"
          ? { name: fieldName, ...valueType }
          : { name: fieldName, type: valueType };
      if (fieldAny.endianness) syntheticField.endianness = fieldAny.endianness;
      code += generateFieldSizeCalculation(
        syntheticField,
        schema,
        globalEndianness,
        indent + "  ",
        valuePrefix,
        containingFields
      );
      code += `${indent}}\n`;
      break;
    }

    case "choice": {
      // A choice is a flat discriminated union: the value carries a `.type` tag
      // and no `.value` wrapper (see generateEncodeChoice).
      const choices = fieldAny.choices || [];
      const choicePath = `${valuePrefix}${fieldName}`;
      for (let i = 0; i < choices.length; i++) {
        const ifKw = i === 0 ? "if" : "else if";
        code += `${indent}${ifKw} (${choicePath}.type === '${choices[i].type}') {\n`;
        code += `${indent}  const _enc = new ${encoderClassName(choices[i].type)}();\n`;
        code += `${indent}  size += _enc.calculateSize(${choicePath} as any);\n`;
        code += `${indent}}\n`;
      }
      code += `${indent}else {\n`;
      code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown variant type for ${fieldName}: \${(${choicePath} as any).type}\`);\n`;
      code += `${indent}}\n`;
      break;
    }

    case "back_reference": {
      // Only the offset lands here; the referenced value lives elsewhere in the
      // message and is counted where it is actually written.
      const storage = fieldAny.storage;
      const width = storage === "uint32" ? 4 : storage === "uint16" ? 2 : 1;
      code += `${indent}size += ${width}; // ${fieldName} (back_reference offset, ${storage})\n`;
      break;
    }

    case "compressed":
      // The encoded length is whatever the compressor produces, which cannot be
      // known without running it. Fail loudly rather than return a wrong number
      // that a from_after_field length would then bake into the output.
      code += `${indent}throw new Error("calculateSize is not supported for compressed field '${fieldName}' — its size is only known after compression");\n`;
      break;

    default:
      // Every keyword above is handled; a new entry in BUILTIN_FIELD_TYPES makes
      // this line a compile error until it is given a case.
      assertNever(fieldType, `size calculation for field '${fieldName}'`);
  }

  if (fieldAny.if) {
    indent = indent.substring(2);
    code += `${indent}}\n`;
  }

  return code;
}

/**
 * Emit `size += <prefix bytes>` for an inline element-count length prefix of the
 * given length_type. Shared by every array-like kind that writes one.
 */
function emitCountPrefixSize(
  lengthType: string | undefined,
  lengthEncoding: string | undefined,
  countExpr: string,
  indent: string
): string {
  switch (lengthType) {
    case "uint8":
      return `${indent}size += 1; // length prefix (uint8)\n`;
    case "uint16":
      return `${indent}size += 2; // length prefix (uint16)\n`;
    case "uint32":
      return `${indent}size += 4; // length prefix (uint32)\n`;
    case "uint64":
      return `${indent}size += 8; // length prefix (uint64)\n`;
    case "varlength": {
      const encoding = lengthEncoding || "der";
      return `${indent}size += ${generateVarlengthSizeExpr(encoding, countExpr)}; // length prefix (${encoding})\n`;
    }
    default:
      return "";
  }
}

/**
 * Generate size-calculation code for an array-like field (`array` or its sugar
 * `bytes`, which is array<uint8>). `items` is the element descriptor — explicit
 * for `array`, `{ type: "uint8" }` for `bytes`.
 *
 * Kept as one routine so `array` and `bytes` compute identical sizes for the
 * same wire format and cannot drift apart (the prior `bytes` fall-through into
 * the composite default emitted a non-existent `<type>Encoder`).
 */
function generateArrayLikeSizeCalc(
  fieldAny: any,
  items: any,
  fieldName: string,
  indent: string,
  valuePrefix: string,
  schema: BinarySchema,
  globalEndianness: Endianness
): string {
  const arrayKind = fieldAny.kind;
  const label = fieldAny.type === "bytes" ? "bytes" : "array";
  let code = `${indent}// ${fieldName}: ${label} (kind: ${arrayKind})\n`;

  // byte_length_prefixed: the prefix stores the byte length of the items, so we
  // tally items into a temp first (the DER prefix width depends on that tally).
  if (arrayKind === "byte_length_prefixed") {
    const lengthType = fieldAny.length_type;
    const lengthEncoding = fieldAny.length_encoding;

    // Unique suffix avoids collisions when the same field appears in encode() and calculateSize().
    const uniqueSuffix = `_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
    const itemsSizeVar = `${fieldName}_items_size${uniqueSuffix}`;
    code += `${indent}let ${itemsSizeVar} = 0;\n`;

    if (items) {
      if (items.type === "uint8") {
        code += `${indent}${itemsSizeVar} += ${valuePrefix}${fieldName}.length;\n`;
      } else if (items.type === "choice") {
        const choices = (items as any).choices || [];
        code += `${indent}for (const item of ${valuePrefix}${fieldName}) {\n`;
        for (let i = 0; i < choices.length; i++) {
          const choice = choices[i];
          const ifKeyword = i === 0 ? "if" : "} else if";
          code += `${indent}  ${ifKeyword} (item.type === '${choice.type}') {\n`;
          code += `${indent}    const itemEncoder = new ${encoderClassName(choice.type)}();\n`;
          code += `${indent}    ${itemsSizeVar} += itemEncoder.calculateSize(item as ${choice.type});\n`;
        }
        if (choices.length > 0) {
          code += `${indent}  } else {\n`;
          code += `${indent}    throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown choice type: \${(item as any).type}\`);\n`;
          code += `${indent}  }\n`;
        }
        code += `${indent}}\n`;
      } else {
        const itemTypeName = items.type;
        if (isInlineVariableItem(items)) {
          code += emitInlineItemsSize(items, fieldName, valuePrefix, schema, globalEndianness, indent, itemsSizeVar);
        } else {
        code += `${indent}for (const item of ${valuePrefix}${fieldName}) {\n`;
        if (isBuiltInType(itemTypeName)) {
          code += `${indent}  ${itemsSizeVar} += ${getBuiltInTypeSize(itemTypeName)};\n`;
        } else {
          code += `${indent}  const ${fieldName}_itemEncoder = new ${encoderClassName(itemTypeName)}();\n`;
          code += `${indent}  ${itemsSizeVar} += ${fieldName}_itemEncoder.calculateSize(item);\n`;
        }
        code += `${indent}}\n`;
        }
      }
    }

    // The byte_length_prefixed prefix counts the byte length (itemsSizeVar).
    code += emitCountPrefixSize(lengthType, lengthEncoding, itemsSizeVar, indent);
    code += `${indent}size += ${itemsSizeVar}; // array items\n`;
    return code;
  }

  // All other kinds: tally the items directly into `size`.
  if (items) {
    if (items.type === "uint8") {
      code += `${indent}size += ${valuePrefix}${fieldName}.length;\n`;
    } else if (items.type === "choice") {
      const choices = (items as any).choices || [];
      code += `${indent}for (const item of ${valuePrefix}${fieldName}) {\n`;
      for (let i = 0; i < choices.length; i++) {
        const choice = choices[i];
        const ifKeyword = i === 0 ? "if" : "} else if";
        code += `${indent}  ${ifKeyword} (item.type === '${choice.type}') {\n`;
        code += `${indent}    const itemEncoder = new ${encoderClassName(choice.type)}();\n`;
        code += `${indent}    size += itemEncoder.calculateSize(item as ${choice.type});\n`;
      }
      if (choices.length > 0) {
        code += `${indent}  } else {\n`;
        code += `${indent}    throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown choice type: \${(item as any).type}\`);\n`;
        code += `${indent}  }\n`;
      }
      code += `${indent}}\n`;
    } else {
      const itemTypeName = items.type;
      if (isInlineVariableItem(items)) {
        code += emitInlineItemsSize(items, fieldName, valuePrefix, schema, globalEndianness, indent, "size");
      } else {
      code += `${indent}for (const item of ${valuePrefix}${fieldName}) {\n`;
      if (isBuiltInType(itemTypeName)) {
        code += `${indent}  size += ${getBuiltInTypeSize(itemTypeName)};\n`;
      } else {
        code += `${indent}  const ${fieldName}_itemEncoder = new ${encoderClassName(itemTypeName)}();\n`;
        code += `${indent}  size += ${fieldName}_itemEncoder.calculateSize(item);\n`;
      }
      code += `${indent}}\n`;
      }
    }
  } else {
    code += `${indent}throw new Error("Array items not defined for ${fieldName}");\n`;
  }

  // length_prefixed writes an inline element-count prefix that the encoder emits
  // but the item tally above does not account for. (field_referenced/fixed read
  // their length elsewhere; null/signature_terminated add terminators, not a
  // count prefix — handled by their own encode paths, out of scope here.)
  if (arrayKind === "length_prefixed") {
    code += emitCountPrefixSize(
      fieldAny.length_type,
      fieldAny.length_encoding,
      `${valuePrefix}${fieldName}.length`,
      indent
    );
  }

  return code;
}

/**
 * Array items that are built-in types, so have no encoder class of their own,
 * and that the fixed-width table does not size (strings, arrays, bytes,
 * varlength integers, bools, bit fields, optionals, ...). Choices are
 * dispatched by the callers.
 */
function isInlineVariableItem(items: any): boolean {
  return isBuiltinFieldType(items.type) && items.type !== "choice" && getBuiltInTypeSize(items.type) === 0;
}

/**
 * Tally inline variable-size items with the field-size routine itself, treating
 * each element as a field named `<field>_elem`. The inner code adds to `size`;
 * when the tally belongs elsewhere it runs in a block with its own `size`.
 */
function emitInlineItemsSize(
  items: any,
  fieldName: string,
  valuePrefix: string,
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string,
  targetVar: string
): string {
  // Items narrower than a byte pack together, so size the run, not each item.
  if (["bit", "int", "bitfield"].includes(items.type) && typeof items.size === "number" && items.size % 8 !== 0) {
    const bits = `${valuePrefix}${fieldName}.length * ${items.size}`;
    return `${indent}if ((${bits}) % 8 !== 0) {\n`
      + `${indent}  throw new Error(\`calculateSize cannot size array '${fieldName}': \${${bits}} bits is not a whole number of bytes\`);\n`
      + `${indent}}\n`
      + `${indent}${targetVar} += (${bits}) / 8;\n`;
  }
  const elemVar = `${fieldName.replace(/[^A-Za-z0-9_]/g, "_")}_elem`;
  const inner = generateFieldSizeCalculation({ ...items, name: elemVar } as Field, schema, globalEndianness, indent + "    ", "");
  let code = `${indent}for (const ${elemVar} of ${valuePrefix}${fieldName}) {\n`;
  if (targetVar === "size") {
    code += `${indent}  {\n${inner}${indent}  }\n`;
  } else {
    code += `${indent}  {\n${indent}    let size = 0;\n${inner}${indent}    ${targetVar} += size;\n${indent}  }\n`;
  }
  code += `${indent}}\n`;
  return code;
}

/**
 * Check if a type is a built-in primitive type
 */
function isBuiltInType(typeName: string): boolean {
  const builtIns = [
    "uint8", "uint16", "uint32", "uint64",
    "int8", "int16", "int32", "int64",
    "float32", "float64", "string", "varlength"
  ];
  return builtIns.includes(typeName);
}

/**
 * Get the fixed size of a built-in type (or 0 if variable)
 */
function getBuiltInTypeSize(typeName: string): number {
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
      return 0; // Variable size
  }
}

/**
 * Generate a complete calculateSize() method for a composite type
 */
/**
 * Fold consecutive constant `size += N;` lines into a single addend.
 *
 * `generateFieldSizeCalculation` emits one `size += <n>;` line per fixed-size
 * field (and richer multi-line blocks for variable-size fields). For a struct
 * whose fields are all fixed, that produces a noisy ladder
 * (`size += 2; size += 4; …`) that is equivalent to a single constant. This
 * pass merges any run of pure-constant addends at the same indent into one
 * `size += <sum>;` line, preserving the per-field provenance in the trailing
 * comment. Any non-constant line (a wrapper `if`, a runtime expression, a
 * blank line, or a constant at a different indent) breaks the run.
 *
 * Returns the folded body plus, when the entire body folds to exactly one
 * constant addend, the `{ value, comment }` so the caller can emit a bare
 * `return <n>;`.
 */
function foldConstantSizeLines(
  body: string,
  baseIndent: string
): { code: string; sole: { value: number; comment: string } | null } {
  // Match `<indent>size += <int>;` with an optional `// comment`.
  const CONST_RE = /^(\s*)size \+= (\d+);(?:\s*\/\/\s*(.*))?$/;

  const rawLines = body.split("\n");
  // Drop a single trailing empty element produced by a final "\n".
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const out: string[] = [];
  let runSum = 0;
  let runComments: string[] = [];
  let runIndent = "";
  let runActive = false;

  const flush = () => {
    if (!runActive) return;
    const comment = runComments.length > 0 ? ` // ${runComments.join(" + ")}` : "";
    out.push(`${runIndent}size += ${runSum};${comment}`);
    runActive = false;
    runSum = 0;
    runComments = [];
    runIndent = "";
  };

  for (const line of rawLines) {
    const m = line.match(CONST_RE);
    // Only fold runs at a single indent level; a change in indent (e.g. a
    // constant nested inside an `if {}` block) breaks the run so conditional
    // additions never merge into the unconditional accumulator.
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

  // Detect a body that is exactly one constant addend (the all-fixed struct).
  const nonBlank = out.filter((l) => l.trim() !== "");
  let sole: { value: number; comment: string } | null = null;
  if (nonBlank.length === 1) {
    const m = nonBlank[0].match(CONST_RE);
    if (m) sole = { value: parseInt(m[2], 10), comment: m[3] ?? "" };
  }

  return { code: out.length > 0 ? out.join("\n") + "\n" : "", sole };
}

export function generateCalculateSizeMethod(
  typeName: string,
  fields: Field[],
  schema: BinarySchema,
  globalEndianness: Endianness,
  hasContext: boolean
): string {
  const contextParam = hasContext ? ', context?: EncodingContext' : '';

  // Check if this type has any from_after_field - if so, use encode() for size calculation
  const hasFromAfterField = fields.some(f => {
    const fieldAny = f as any;
    return fieldAny.computed?.type === "length_of" && fieldAny.computed.from_after_field;
  });

  let code = `\n  /**\n`;
  code += `   * Calculate the encoded size of a ${typeName} value.\n`;
  if (hasFromAfterField) {
    code += `   * This type uses from_after_field, so we encode to determine size.\n`;
  } else {
    code += `   * Used for from_after_field computed lengths and buffer pre-allocation.\n`;
  }
  code += `   */\n`;
  code += `  calculateSize(value: ${typeName}${contextParam}): number {\n`;

  if (hasFromAfterField) {
    // For types with from_after_field, just encode and return length
    code += `    // This type uses from_after_field - encode to get exact size\n`;
    code += `    return this.encode(value${contextParam ? ', context' : ''}).length;\n`;
  } else {
    // Normal size calculation.
    // For type aliases (single pseudo-field named 'value'), use empty prefix
    // For normal types, use "value." prefix to access fields
    const isTypeAlias = fields.length === 1 && (fields[0] as any).__typeAlias === true;
    const valuePrefix = isTypeAlias ? "" : "value.";

    // Generate size calculation for each field, then fold runs of constant
    // addends so an all-fixed struct collapses to a single `size += N` / a
    // bare `return N` instead of a per-field ladder.
    let fieldBody = "";
    for (const field of fields) {
      fieldBody += generateFieldSizeCalculation(field, schema, globalEndianness, "    ", valuePrefix, fields);
    }
    const { code: folded, sole } = foldConstantSizeLines(fieldBody, "    ");

    if (sole !== null) {
      // Entire body is one constant — return it directly, keeping provenance.
      const comment = sole.comment ? ` // ${sole.comment}` : "";
      code += `    return ${sole.value};${comment}\n`;
    } else {
      code += `    let size = 0;\n`;
      code += folded;
      code += `    return size;\n`;
    }
  }

  code += `  }\n`;

  return code;
}
