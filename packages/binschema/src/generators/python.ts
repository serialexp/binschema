// ABOUTME: Generates Python encoder/decoder code from BinSchema definitions
// ABOUTME: Produces byte-for-byte compatible code with TypeScript runtime
// ABOUTME: Reference: src/generators/typescript.ts is the canonical implementation

import { type BinarySchema, type Field, type Endianness, isEnumType, isSignedVarlengthEncoding } from "../schema/binary-schema.js";
import { assertNever, isBuiltinFieldType } from "../schema/field-types.js";
import { monomorphizeTemplates } from "../schema/monomorphize.js";
import { minArrayItemBits } from "./min-encoded-bits.js";
import { nestingTypes } from "./recursion.js";

export interface GeneratedPythonCode {
  code: string;
  typeName: string;
}

export interface PythonGeneratorOptions {
  /** Module name for the runtime import (default: "binschema_runtime") */
  runtimeModule?: string;
}

/**
 * Convert a camelCase or PascalCase name to snake_case
 */
function toSnakeCase(name: string): string {
  return name
    .replace(/-/g, '_')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

/**
 * Convert to PascalCase for class names
 */
function toPascalCase(name: string): string {
  // Already PascalCase? Return as-is. Hyphens disqualify since they're
  // not valid in Python identifiers — we must transform them.
  if (/^[A-Z]/.test(name) && !name.includes('_') && !name.includes('-')) return name;
  return name
    .split(/[-_]/)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join('');
}

// Unique counter for generated variable names to avoid collisions in nested arrays
let _varCounter = 0;
function uniqueVar(prefix: string): string {
  return `${prefix}_${_varCounter++}`;
}

/**
 * Convert a dotted field path to Python dict access
 * e.g., "flags.count" with basePath "result" -> result["flags"]["count"]
 */
function pyFieldAccess(basePath: string, fieldPath: string): string {
  const parts = fieldPath.split('.');
  let access = basePath;
  for (const part of parts) {
    access += `["${part}"]`;
  }
  return access;
}

/**
 * Convert a dotted field path to a Python expression that resolves against
 * either the local `result` dict or the top-level `_root` dict. This is used
 * for decode-time field references (length_field, count_field, discriminator
 * field, etc.) which may live in a parent scope.
 *
 * Rules:
 *   - Paths starting with "_root." are resolved against `_root`.
 *   - Other paths are tried against `result` first, then `_root`. We emit a
 *     conditional expression so the lookup falls through at runtime.
 *
 * This mirrors the Kaitai-style "walk up the scope chain" behavior the TS
 * reference relies on via context threading.
 */
function pyFieldAccessWithRootFallback(fieldPath: string): string {
  const parts = fieldPath.split('.');
  if (parts[0] === '_root') {
    let access = '_root';
    for (const part of parts.slice(1)) access += `[${JSON.stringify(part)}]`;
    return access;
  }
  const firstKey = JSON.stringify(parts[0]);
  const suffix = parts.map(p => `[${JSON.stringify(p)}]`).join('');
  // (result if "X" in result else _root)["X"]...
  // Relies on _root being initialized at the top of decode_X to `result` when
  // no caller passed one in (top-level decode case), so this is always safe.
  return `(result if ${firstKey} in result else _root)${suffix}`;
}

/**
 * Map endianness string to Python string literal
 */
function pyEndianness(endianness: string): string {
  return `"${endianness}"`;
}

/**
 * If `type` names a Python primitive readable directly from the decoder,
 * return the decode expression (e.g. "decoder.read_uint16(\"big_endian\")").
 * Returns null for non-primitive types.
 */
function pythonPrimitiveDecodeExpr(type: string, endianness: string): string | null {
  const e = pyEndianness(endianness);
  switch (type) {
    case "bool":    return `decoder.read_uint8() != 0`;
    case "uint8":   return `decoder.read_uint8()`;
    case "uint16":  return `decoder.read_uint16(${e})`;
    case "uint32":  return `decoder.read_uint32(${e})`;
    case "uint64":  return `decoder.read_uint64(${e})`;
    case "int8":    return `decoder.read_int8()`;
    case "int16":   return `decoder.read_int16(${e})`;
    case "int32":   return `decoder.read_int32(${e})`;
    case "int64":   return `decoder.read_int64(${e})`;
    case "float32": return `decoder.read_float32(${e})`;
    case "float64": return `decoder.read_float64(${e})`;
    default:        return null;
  }
}

/**
 * Map field type to Python type hint
 */
function mapFieldToPythonType(field: any, schema: BinarySchema): string {
  if (!field || typeof field !== 'object') return "Any";

  // User-defined type references resolve before the switch so the switch stays
  // exhaustive over the built-in keywords (see schema/field-types.ts).
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    // Type reference - check if it's a known type in the schema
    if (fieldType && schema.types[fieldType]) {
      return toPascalCase(fieldType);
    }
    return "Any";
  }

  switch (fieldType) {
    case "bit":
    case "int":
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "varlength":
      return "int";
    case "float32":
    case "float64":
      return "float";
    case "bool":
      return "bool";
    case "string":
      return "str";
    case "bytes":
      return "list[int]";
    case "array": {
      const itemType = mapFieldToPythonType(field.items, schema);
      return `list[${itemType}]`;
    }
    case "bitfield":
      return "dict[str, int]";
    case "discriminated_union":
      return "dict[str, Any]";
    case "choice":
      return "dict[str, Any]";
    case "optional": {
      const vt = field.value_type;
      const valueType = typeof vt === "object"
        ? mapFieldToPythonType(vt, schema)
        : mapFieldToPythonType({ type: vt }, schema);
      return `${valueType} | None`;
    }
    case "back_reference":
      return "Any";
    case "compressed": {
      // The logical value is the inner type — framing is consumed, not part
      // of the value.
      const vt = field.value_type;
      return typeof vt === "object"
        ? mapFieldToPythonType(vt, schema)
        : mapFieldToPythonType({ type: vt }, schema);
    }
    case "padding":
      return "None";
    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Python type mapping");
  }
}

/**
 * Get the fields from a type definition
 */
function getTypeFields(typeDef: any): any[] {
  if ('sequence' in typeDef) {
    return typeDef.sequence;
  }
  return [];
}

/**
 * Check if a field is conditional
 */
function isFieldConditional(field: any): boolean {
  return field.conditional !== undefined;
}

/**
 * Convert conditional expression to Python
 */
function convertConditionalToPython(condition: string, basePath: string = "value"): string {
  // Replace logical operators (order matters - do multi-char first)
  let expr = condition
    .replace(/&&/g, ' and ')
    .replace(/\|\|/g, ' or ')
    .replace(/!==/g, ' != ')
    .replace(/===/g, ' == ')
    .replace(/!=/g, ' != ')
    .replace(/==/g, ' == ')
    .replace(/\btrue\b/g, 'True')
    .replace(/\bfalse\b/g, 'False');

  // Replace ! (not) but not != which was already handled
  expr = expr.replace(/!(?!=)/g, 'not ');

  // Handle hex literals (preserve them)
  // Replace field references like "header.flags" -> basePath["header"]["flags"]
  // and simple references like "flags" -> basePath["flags"]
  const reserved = new Set(['True', 'False', 'None', 'and', 'or', 'not', 'in', 'is', 'if', 'else']);
  const identifierRegex = /\b([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\b/g;

  expr = expr.replace(identifierRegex, (match) => {
    if (reserved.has(match)) return match;
    if (/^\d/.test(match)) return match;
    if (match === basePath || match.startsWith(`${basePath}.`)) return match;

    // Convert dotted path to nested dict access. Use .get() chains so that
    // missing parent fields short-circuit to None (Python truthiness handles
    // it), letting conditionals like `header.flags & 0x01` evaluate False
    // when `header` itself is absent.
    const parts = match.split('.');
    if (parts.length === 1) {
      return `${basePath}.get(${JSON.stringify(parts[0])}, 0)`;
    }
    let access = basePath;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      if (isLast) {
        access = `(${access} or {}).get(${JSON.stringify(part)}, 0)`;
      } else {
        access = `(${access} or {}).get(${JSON.stringify(part)})`;
      }
    }
    return access;
  });

  return expr;
}

/**
 * Generate Python encode expression for a single field
 */
function generateFieldEncode(field: any, valuePath: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string, parentFields?: any[]): string {
  let code = '';

  // Handle conditional fields
  if (field.conditional) {
    const condition = convertConditionalToPython(field.conditional, valuePath.split('.')[0]);
    // For conditional fields, we need to check if the field exists
    code += `${indent}if ${condition}:\n`;
    indent += '    ';
  }

  // Use .get() for conditional/optional fields to avoid KeyError when field is absent
  const useGet = isFieldConditional(field) || field.type === 'optional';
  const fieldAccess = field.name
    ? (useGet ? `${valuePath}.get("${field.name}")` : `${valuePath}["${field.name}"]`)
    : valuePath;
  if (field.const !== undefined) {
    code += generateConstEncode(field, indent, endianness);
    return code;
  }

  // Handle computed fields
  if (field.computed) {
    code += generateComputedFieldEncode(field, valuePath, indent, endianness, schema, parentFields);
    return code;
  }

  // User-defined type references resolve before the switch so the switch stays
  // exhaustive over the built-in keywords (see schema/field-types.ts).
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    // Type reference - delegate to that type's encoder
    if (fieldType && schema.types[fieldType]) {
      code += generateTypeRefEncode(field, fieldAccess, indent, endianness, schema, bitOrder, valuePath);
    } else {
      throw new Error(`Python generator: unsupported field type '${fieldType}' on field '${field.name}'`);
    }
    return code;
  }

  switch (fieldType) {
    case "padding":
      code += generatePaddingEncode(field, indent);
      break;
    case "bit":
    case "int":
      code += `${indent}encoder.write_bits(${fieldAccess}, ${field.size || 1})\n`;
      break;
    case "bool":
      code += `${indent}encoder.write_uint8(1 if ${fieldAccess} else 0)\n`;
      break;
    case "uint8":
      code += `${indent}encoder.write_uint8(${fieldAccess})\n`;
      break;
    case "uint16": {
      const e = field.endianness || endianness;
      code += `${indent}encoder.write_uint16(${fieldAccess}, ${pyEndianness(e)})\n`;
      break;
    }
    case "uint32": {
      const e = field.endianness || endianness;
      code += `${indent}encoder.write_uint32(${fieldAccess}, ${pyEndianness(e)})\n`;
      break;
    }
    case "uint64": {
      const e = field.endianness || endianness;
      code += `${indent}encoder.write_uint64(${fieldAccess}, ${pyEndianness(e)})\n`;
      break;
    }
    case "int8":
      code += `${indent}encoder.write_int8(${fieldAccess})\n`;
      break;
    case "int16": {
      const e = field.endianness || endianness;
      code += `${indent}encoder.write_int16(${fieldAccess}, ${pyEndianness(e)})\n`;
      break;
    }
    case "int32": {
      const e = field.endianness || endianness;
      code += `${indent}encoder.write_int32(${fieldAccess}, ${pyEndianness(e)})\n`;
      break;
    }
    case "int64": {
      const e = field.endianness || endianness;
      code += `${indent}encoder.write_int64(${fieldAccess}, ${pyEndianness(e)})\n`;
      break;
    }
    case "float32": {
      const e = field.endianness || endianness;
      code += `${indent}encoder.write_float32(${fieldAccess}, ${pyEndianness(e)})\n`;
      break;
    }
    case "float64": {
      const e = field.endianness || endianness;
      code += `${indent}encoder.write_float64(${fieldAccess}, ${pyEndianness(e)})\n`;
      break;
    }
    case "varlength":
      code += generateVarlengthEncode(field, fieldAccess, indent);
      break;
    case "string":
      code += generateStringEncode(field, fieldAccess, indent, endianness);
      break;
    case "bytes":
      code += generateBytesEncode(field, fieldAccess, indent, endianness);
      break;
    case "array":
      code += generateArrayEncode(field, fieldAccess, indent, endianness, schema, bitOrder);
      break;
    case "bitfield":
      code += generateBitfieldEncode(field, fieldAccess, indent, bitOrder);
      break;
    case "discriminated_union":
      code += generateDiscriminatedUnionEncode(field, fieldAccess, indent, endianness, schema, bitOrder);
      break;
    case "choice":
      code += generateChoiceEncode(field, fieldAccess, indent, endianness, schema, bitOrder);
      break;
    case "optional":
      code += generateOptionalEncode(field, fieldAccess, indent, endianness, schema, bitOrder);
      break;
    case "compressed":
      code += generateCompressedEncode(field, fieldAccess, indent, endianness, schema);
      break;
    case "back_reference":
      // Not implemented in the Python generator. Previously this fell into the
      // type-reference default and emitted a placeholder comment, so the
      // field vanished from the generated encoder and the output silently did
      // not match the schema. Failing at generation time is the honest answer.
      throw new Error(
        "Python generator does not support 'back_reference' fields (offset/pointer semantics are unimplemented)",
      );

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Python field encoding");
  }

  return code;
}

function generateConstEncode(field: any, indent: string, endianness: string): string {
  let code = '';
  const value = field.const;

  if (field.type === "string") {
    // String const - encode as fixed-length ASCII
    const encoding = field.encoding || "utf8";
    const length = field.length;
    if (length !== undefined) {
      code += `${indent}const_str = "${value}"\n`;
      code += `${indent}encoded = const_str.encode("${encoding === 'utf8' ? 'utf-8' : encoding}")\n`;
      code += `${indent}if len(encoded) > ${length}:\n`;
      code += `${indent}    raise ValueError(f"String const '{const_str}' is {len(encoded)} bytes, max is ${length}")\n`;
      code += `${indent}encoder.write_bytes(encoded)\n`;
      // Pad with zeros if needed
      code += `${indent}for _ in range(${length} - len(encoded)):\n`;
      code += `${indent}    encoder.write_uint8(0)\n`;
    } else {
      code += `${indent}encoder.write_bytes("${value}".encode("${encoding === 'utf8' ? 'utf-8' : encoding}"))\n`;
    }
    return code;
  }

  switch (field.type) {
    case "uint8":
      code += `${indent}encoder.write_uint8(${value})\n`;
      break;
    case "uint16":
      code += `${indent}encoder.write_uint16(${value}, ${pyEndianness(field.endianness || endianness)})\n`;
      break;
    case "uint32":
      code += `${indent}encoder.write_uint32(${value}, ${pyEndianness(field.endianness || endianness)})\n`;
      break;
    case "uint64":
      code += `${indent}encoder.write_uint64(${value}, ${pyEndianness(field.endianness || endianness)})\n`;
      break;
    case "bit":
      code += `${indent}encoder.write_bits(${value}, ${field.size || 1})\n`;
      break;
    case "array": {
      if (!Array.isArray(value)) {
        throw new Error(`Python generator: const array field '${field.name}' must have an array value`);
      }
      const itemType = field.items?.type;
      const itemEndian = pyEndianness(field.items?.endianness || endianness);
      const writeMap: Record<string, string> = {
        uint8: "encoder.write_uint8(_v)",
        int8: "encoder.write_int8(_v)",
        uint16: `encoder.write_uint16(_v, ${itemEndian})`,
        int16: `encoder.write_int16(_v, ${itemEndian})`,
        uint32: `encoder.write_uint32(_v, ${itemEndian})`,
        int32: `encoder.write_int32(_v, ${itemEndian})`,
        uint64: `encoder.write_uint64(_v, ${itemEndian})`,
        int64: `encoder.write_int64(_v, ${itemEndian})`,
      };
      const writeStmt = writeMap[itemType];
      if (!writeStmt) {
        throw new Error(`Python generator: unsupported const array item type '${itemType}' for field '${field.name}'`);
      }
      code += `${indent}for _v in [${value.join(", ")}]:\n`;
      code += `${indent}    ${writeStmt}\n`;
      break;
    }
    default:
      // A `const` field the const-encoder has no case for used to emit a bare
      // comment, so the value was silently never written and the encoded bytes
      // did not match the schema. Fail at generation time instead. (The schema
      // allows `const` on uint8/uint16/uint32/bytes and on strings, which are
      // handled above.)
      throw new Error(
        `Python generator cannot encode a const value for field type '${field.type}'`,
      );
  }
  return code;
}

function generatePaddingEncode(field: any, indent: string): string {
  const size = field.size || 1;
  // The schema field is `align_to` (matches TS/Rust/Go). `pad_to` was a
  // pre-existing typo and is accepted as a fallback.
  const alignTo = field.align_to ?? field.pad_to;
  let code = '';
  if (alignTo) {
    code += `${indent}padding_needed = (${alignTo} - (encoder.byte_offset % ${alignTo})) % ${alignTo}\n`;
    code += `${indent}for _ in range(padding_needed):\n`;
    code += `${indent}    encoder.write_uint8(0)\n`;
  } else {
    code += `${indent}for _ in range(${size}):\n`;
    code += `${indent}    encoder.write_uint8(0)\n`;
  }
  return code;
}

function generateBytesEncode(field: any, fieldAccess: string, indent: string, endianness: string): string {
  let code = '';
  const kind = field.kind;

  if (kind === "length_prefixed") {
    const lengthType = pyLengthPrefixType(field);
    code += generateLengthPrefixEncode(lengthType, `len(${fieldAccess})`, indent, endianness);
  } else if (kind === "fixed" && field.length !== undefined) {
    // Fixed length - pad or truncate
    code += `${indent}encoder.write_bytes(${fieldAccess}[:${field.length}])\n`;
    code += `${indent}for _ in range(${field.length} - len(${fieldAccess})):\n`;
    code += `${indent}    encoder.write_uint8(0)\n`;
    return code;
  }
  code += `${indent}encoder.write_bytes(${fieldAccess})\n`;
  return code;
}

function pyEncodingName(encoding: string, endianness: string): string {
  switch (encoding) {
    case "utf8": return "utf-8";
    case "ascii": return "ascii";
    case "latin1": return "latin-1";
    case "utf16":
      return endianness === "little_endian" ? "utf-16-le" : "utf-16-be";
    case "utf16_be":
    case "utf16be":
      return "utf-16-be";
    case "utf16_le":
    case "utf16le":
      return "utf-16-le";
    default:
      return "utf-8";
  }
}

function isUtf16Encoding(encoding: string): boolean {
  return encoding === "utf16" || encoding === "utf16_be" || encoding === "utf16be" ||
         encoding === "utf16_le" || encoding === "utf16le";
}

function generateVarlengthEncode(field: any, fieldAccess: string, indent: string): string {
  const encoding = field.encoding || "der";
  switch (encoding) {
    case "der":
      return `${indent}encoder.write_varlength_der(${fieldAccess})\n`;
    case "leb128":
    case "leb128_canonical":
      return `${indent}encoder.write_varlength_leb128(${fieldAccess})\n`;
    case "ebml":
      return `${indent}encoder.write_varlength_ebml(${fieldAccess})\n`;
    case "vlq":
      return `${indent}encoder.write_varlength_vlq(${fieldAccess})\n`;
    case "zigzag":
      return `${indent}encoder.write_varlength_zigzag(${fieldAccess})\n`;
    case "leb128_signed":
      return `${indent}encoder.write_varlength_sleb128(${fieldAccess})\n`;
    default:
      return `${indent}encoder.write_varlength_der(${fieldAccess})\n`;
  }
}

function generateStringEncode(field: any, fieldAccess: string, indent: string, endianness: string): string {
  let code = '';
  const encoding = field.encoding || "utf8";
  const fieldEndianness = field.endianness || endianness;
  const pyEncoding = pyEncodingName(encoding, fieldEndianness);
  const isUtf16 = isUtf16Encoding(encoding);
  const kind = field.kind;

  if (kind === "fixed" && field.length !== undefined) {
    code += `${indent}_str_bytes = ${fieldAccess}.encode("${pyEncoding}")\n`;
    code += `${indent}encoder.write_bytes(_str_bytes[:${field.length}])\n`;
    code += `${indent}for _ in range(${field.length} - len(_str_bytes)):\n`;
    code += `${indent}    encoder.write_uint8(0)\n`;
  } else if (kind === "null_terminated" || field.terminator !== undefined) {
    const terminator = field.terminator !== undefined ? field.terminator : 0;
    code += `${indent}encoder.write_bytes(${fieldAccess}.encode("${pyEncoding}"))\n`;
    if (isUtf16) {
      // UTF-16 null terminator is 2 bytes
      code += `${indent}encoder.write_uint8(${terminator})\n`;
      code += `${indent}encoder.write_uint8(${terminator})\n`;
    } else {
      code += `${indent}encoder.write_uint8(${terminator})\n`;
    }
  } else if (kind === "length_prefixed") {
    const lengthType = pyLengthPrefixType(field);
    code += `${indent}_str_bytes = ${fieldAccess}.encode("${pyEncoding}")\n`;
    code += generateLengthPrefixEncode(lengthType, 'len(_str_bytes)', indent, endianness);
    code += `${indent}encoder.write_bytes(_str_bytes)\n`;
  } else if (kind === "field_referenced") {
    // Length from another field - just write the raw bytes
    code += `${indent}encoder.write_bytes(${fieldAccess}.encode("${pyEncoding}"))\n`;
  } else if (field.length !== undefined) {
    // Fixed-length (without explicit kind)
    code += `${indent}_str_bytes = ${fieldAccess}.encode("${pyEncoding}")\n`;
    code += `${indent}encoder.write_bytes(_str_bytes[:${field.length}])\n`;
    code += `${indent}for _ in range(${field.length} - len(_str_bytes)):\n`;
    code += `${indent}    encoder.write_uint8(0)\n`;
  } else if (field.terminator !== undefined) {
    code += `${indent}encoder.write_bytes(${fieldAccess}.encode("${pyEncoding}"))\n`;
    code += `${indent}encoder.write_uint8(${field.terminator})\n`;
  } else {
    // Raw string
    code += `${indent}encoder.write_bytes(${fieldAccess}.encode("${pyEncoding}"))\n`;
  }
  return code;
}

/**
 * The prefix kind the length-prefix helpers switch on: the fixed width, or
 * `varlength_<encoding>` for a varlength prefix (`length_encoding`, default DER).
 */
function pyLengthPrefixType(field: any): string {
  const lengthType = field.length_type || "uint8";
  return lengthType === "varlength" ? `varlength_${field.length_encoding || "der"}` : lengthType;
}

/**
 * Emit the write of a length, count, size or position in the integer type that
 * carries it (see pyLengthPrefixType). The generated code raises when the type
 * cannot hold the value.
 */
function generateLengthPrefixEncode(prefixType: string, lengthExpr: string, indent: string, endianness: string): string {
  switch (prefixType) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
      return `${indent}encoder.write_length(${lengthExpr}, "${prefixType}", ${pyEndianness(endianness)})\n`;
    case "varlength":
    case "varlength_der":
      return `${indent}encoder.write_varlength_der(${lengthExpr})\n`;
    case "varlength_leb128":
    case "varlength_leb128_canonical":
      return `${indent}encoder.write_varlength_leb128(${lengthExpr})\n`;
    case "varlength_ebml":
      return `${indent}encoder.write_varlength_ebml(${lengthExpr})\n`;
    case "varlength_vlq":
      return `${indent}encoder.write_varlength_vlq(${lengthExpr})\n`;
    default:
      throw new Error(`Python generator: unsupported length type '${prefixType}'`);
  }
}

/**
 * Emit Python lines that record each array item's (byte_offset, item) into
 * _ctx["array_offsets"][arrname] and bump iteration state in
 * _ctx["array_iterations"][arrname]. Used by computed-field selectors
 * (first<T>/last<T>/corresponding<T>) and parent-ref resolution to look up
 * encoded positions and iteration indices at back-patch time.
 *
 * Emits nothing when arrName is empty (anonymous/inline arrays — those can't
 * be the target of a named selector anyway).
 */
/**
 * Returns true if any type in `schema` reads from `_ctx` during encoding
 * (parent `../` refs, `first<T>`/`last<T>`/`corresponding<T>` selectors, or
 * `back_reference` compression dictionaries). Schemas without those skip all
 * per-call `_ctx` dict and per-field offset-dict allocations.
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

function generateArrayIterationTracking(arrName: string | undefined, itemVar: string, indent: string, idxVar: string, needsCtx: boolean): string {
  if (!arrName || !needsCtx) return '';
  let c = '';
  c += `${indent}_ctx["array_offsets"]["${arrName}"].append((encoder.byte_offset, ${itemVar}))\n`;
  c += `${indent}_ctx["array_iterations"]["${arrName}"]["index"] = ${idxVar}\n`;
  c += `${indent}_it_t = ${itemVar}.get("type") if isinstance(${itemVar}, dict) else None\n`;
  c += `${indent}if _it_t is not None:\n`;
  c += `${indent}    _ctx["array_iterations"]["${arrName}"]["typeIndices"][_it_t] = _ctx["array_iterations"]["${arrName}"]["typeIndices"].get(_it_t, 0) + 1\n`;
  return c;
}

/** Reset the named array's tracking buckets in _ctx (called before the loop). */
function generateArrayIterationInit(arrName: string | undefined, indent: string, needsCtx: boolean): string {
  if (!arrName || !needsCtx) return '';
  let c = '';
  c += `${indent}_ctx["array_offsets"]["${arrName}"] = []\n`;
  c += `${indent}_ctx["array_iterations"]["${arrName}"] = {"index": 0, "typeIndices": {}, "done": False}\n`;
  // Save/restore the current_array marker so cross-array corresponding<T>
  // resolution can ask "what array am I in right now?"
  c += `${indent}_prev_curr_arr_${arrName} = _ctx.get("current_array")\n`;
  c += `${indent}_ctx["current_array"] = "${arrName}"\n`;
  return c;
}

/** Mark the named array as fully encoded (called right after the loop). */
function generateArrayIterationDone(arrName: string | undefined, indent: string, needsCtx: boolean): string {
  if (!arrName || !needsCtx) return '';
  let c = '';
  c += `${indent}_ctx["array_iterations"]["${arrName}"]["done"] = True\n`;
  c += `${indent}_ctx["current_array"] = _prev_curr_arr_${arrName}\n`;
  return c;
}

function generateArrayEncode(field: any, fieldAccess: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';
  const items = field.items;
  const needsCtx = schemaNeedsEncodeContext(schema);
  const kind = field.kind;
  const arrName = field.name;

  // Length prefix based on kind
  if (kind === "length_prefixed") {
    const lengthType = pyLengthPrefixType(field);
    code += generateLengthPrefixEncode(lengthType, `len(${fieldAccess})`, indent, endianness);
  } else if (kind === "packed_count") {
    // Thrift packed collection header: (count<<4)|element_type_tag, with a 0xF
    // nibble escape + unsigned LEB128 count when count >= 15.
    const tag = (field.element_type_tag ?? 0) & 0xF;
    code += `${indent}# Thrift packed collection header (count<<4 | type_tag, 0xF escape)\n`;
    code += `${indent}if len(${fieldAccess}) < 15:\n`;
    code += `${indent}    encoder.write_uint8((len(${fieldAccess}) << 4) | ${tag})\n`;
    code += `${indent}else:\n`;
    code += `${indent}    encoder.write_uint8(0xF0 | ${tag})\n`;
    code += `${indent}    encoder.write_varlength_leb128(len(${fieldAccess}))\n`;
  } else if (kind === "byte_length_prefixed") {
    const lengthType = pyLengthPrefixType(field);
    // Encode the items into an encoder of their own; its size is the prefix.
    // Names are numbered because nested arrays of this kind share the scope.
    const uid = _varCounter++;
    const framedEncoder = `_framed_encoder_${uid}`;
    const framedItem = `_framed_item_${uid}`;
    const framedBytes = `_framed_bytes_${uid}`;
    const framedPrev = `_framed_prev_${uid}`;
    const isDelta = field.transform === "delta";
    code += `${indent}${framedEncoder} = BitStreamEncoder("${bitOrder}")\n`;
    if (isDelta) {
      code += `${indent}${framedPrev} = 0\n`;
    }
    code += `${indent}for ${framedItem} in ${fieldAccess}:\n`;
    const itemCode = generateArrayItemEncode(items, isDelta ? `(${wrapToItem(items, `${framedItem} - ${framedPrev}`)})` : framedItem, indent + '    ', endianness, schema, bitOrder);
    code += itemCode.replace(/\bencoder\b/g, framedEncoder);
    if (isDelta) {
      code += `${indent}    ${framedPrev} = ${framedItem}\n`;
    }
    code += `${indent}${framedEncoder}.whole_byte_length()\n`;
    code += `${indent}${framedBytes} = ${framedEncoder}.finish()\n`;
    code += generateLengthPrefixEncode(lengthType, `len(${framedBytes})`, indent, endianness);
    code += `${indent}encoder.write_bytes(${framedBytes})\n`;
    return code;
  } else if (kind === "length_prefixed_items") {
    const lengthType = pyLengthPrefixType(field);
    code += generateLengthPrefixEncode(lengthType, `len(${fieldAccess})`, indent, endianness);

    // Each item gets its own byte-length prefix
    const itemLengthType = field.item_length_type || "uint32";
    code += `${indent}for _item in ${fieldAccess}:\n`;
    // Encode item to temp buffer to measure byte length
    code += `${indent}    _item_encoder = BitStreamEncoder("${bitOrder}")\n`;
    if (items && typeof items === 'object' && items.type) {
      const itemEncCode = generateFieldEncode({ ...items, name: undefined }, '_item', indent + '    ', endianness, schema, bitOrder);
      code += itemEncCode.replace(/\bencoder\b/g, '_item_encoder');
    }
    code += `${indent}    _item_bytes = _item_encoder.finish()\n`;
    code += generateLengthPrefixEncode(itemLengthType, 'len(_item_bytes)', indent + '    ', endianness);
    code += `${indent}    encoder.write_bytes(_item_bytes)\n`;
    return code;
  }

  // Use unique variable names for array iteration
  const encUid = _varCounter++;
  const encItemVar = `_item_${encUid}`;

  const idxVar = `_i_${encUid}`;

  // Variant-terminated arrays: write all items including terminal variant
  if (kind === "variant_terminated") {
    code += generateArrayIterationInit(arrName, indent, needsCtx);
    code += `${indent}for ${idxVar}, ${encItemVar} in enumerate(${fieldAccess}):\n`;
    code += generateArrayIterationTracking(arrName, encItemVar, indent + '    ', idxVar, needsCtx);
    code += generateArrayItemEncode(items, encItemVar, indent + '    ', endianness, schema, bitOrder);
    code += generateArrayIterationDone(arrName, indent, needsCtx);
    return code;
  }

  // Signature-terminated arrays: write items until signature
  if (kind === "signature_terminated") {
    code += generateArrayIterationInit(arrName, indent, needsCtx);
    code += `${indent}for ${idxVar}, ${encItemVar} in enumerate(${fieldAccess}):\n`;
    code += generateArrayIterationTracking(arrName, encItemVar, indent + '    ', idxVar, needsCtx);
    code += generateArrayItemEncode(items, encItemVar, indent + '    ', endianness, schema, bitOrder);
    code += generateArrayIterationDone(arrName, indent, needsCtx);
    return code;
  }

  // Null-terminated arrays write a terminator after all items
  if (kind === "null_terminated") {
    code += generateArrayIterationInit(arrName, indent, needsCtx);
    code += `${indent}for ${idxVar}, ${encItemVar} in enumerate(${fieldAccess}):\n`;
    code += generateArrayIterationTracking(arrName, encItemVar, indent + '    ', idxVar, needsCtx);
    code += generateArrayItemEncode(items, encItemVar, indent + '    ', endianness, schema, bitOrder);
    const terminator = field.terminator !== undefined ? field.terminator : 0;
    // `terminal_variants`: when the LAST element of the array has a variant type
    // that is itself terminal (e.g. DNS LabelPointer ends the chain implicitly),
    // skip the null terminator. Matches RFC 1035 wire format for DNS compression.
    const terminalVariants: string[] = field.terminal_variants || [];
    if (terminalVariants.length > 0) {
      const variantList = terminalVariants.map(v => `"${v}"`).join(", ") + (terminalVariants.length === 1 ? "," : "");
      code += `${indent}_term_skip = False\n`;
      code += `${indent}if ${fieldAccess} and isinstance(${fieldAccess}[-1], dict) and ${fieldAccess}[-1].get("type") in (${variantList}):\n`;
      code += `${indent}    _term_skip = True\n`;
      code += `${indent}if not _term_skip:\n`;
      code += `${indent}    encoder.write_uint8(${terminator})\n`;
    } else {
      code += `${indent}encoder.write_uint8(${terminator})\n`;
    }
    code += generateArrayIterationDone(arrName, indent, needsCtx);
    return code;
  }

  // Delta transform: loop-local accumulator holding the previous absolute value.
  // Each element is written as value[i] - prev using the item's own encoding; the
  // logical array is absolutes on both sides.
  const isDeltaTransform = field.transform === "delta";
  const deltaPrevVar = `_delta_prev_${encUid}`;

  // Iterate over elements
  code += generateArrayIterationInit(arrName, indent, needsCtx);
  if (isDeltaTransform) {
    code += `${indent}${deltaPrevVar} = 0\n`;
  }
  code += `${indent}for ${idxVar}, ${encItemVar} in enumerate(${fieldAccess}):\n`;
  code += generateArrayIterationTracking(arrName, encItemVar, indent + '    ', idxVar, needsCtx);
  let encItemForItem = encItemVar;
  if (isDeltaTransform) {
    const deltaVar = `_delta_${encUid}`;
    code += `${indent}    ${deltaVar} = ${wrapToItem(items, `${encItemVar} - ${deltaPrevVar}`)}\n`;
    code += `${indent}    ${deltaPrevVar} = ${encItemVar}\n`;
    encItemForItem = deltaVar;
  }
  code += generateArrayItemEncode(items, encItemForItem, indent + '    ', endianness, schema, bitOrder);
  code += generateArrayIterationDone(arrName, indent, needsCtx);

  return code;
}

function generateArrayItemEncode(items: any, itemVarName: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  if (items && typeof items === 'object' && items.type) {
    return generateFieldEncode({ ...items, name: undefined }, itemVarName, indent, endianness, schema, bitOrder);
  } else if (typeof items === 'string') {
    return generateFieldEncode({ type: items }, itemVarName, indent, endianness, schema, bitOrder);
  }
  return `${indent}pass  # unknown item type\n`;
}

function generateBitfieldEncode(field: any, fieldAccess: string, indent: string, bitOrder: string): string {
  let code = '';
  for (const subfield of (field.fields || [])) {
    code += `${indent}encoder.write_bits(${fieldAccess}["${subfield.name}"], ${subfield.size || 1})\n`;
  }
  return code;
}

function generateDiscriminatedUnionEncode(field: any, fieldAccess: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';
  const variants = field.variants || [];
  const discriminatorField = field.discriminator?.field || "type";

  code += `${indent}_disc_type = ${fieldAccess}["type"]\n`;

  for (let i = 0; i < variants.length; i++) {
    const variant = variants[i];
    const cond = i === 0 ? 'if' : 'elif';
    code += `${indent}${cond} _disc_type == "${variant.type}":\n`;

    // Encode discriminator
    if (field.discriminator?.type) {
      const discType = field.discriminator.type;
      const discValue = variant.value !== undefined ? variant.value : i;
      switch (discType) {
        case "uint8":
          code += `${indent}    encoder.write_uint8(${discValue})\n`;
          break;
        case "uint16":
          code += `${indent}    encoder.write_uint16(${discValue}, ${pyEndianness(field.discriminator.endianness || endianness)})\n`;
          break;
        case "uint32":
          code += `${indent}    encoder.write_uint32(${discValue}, ${pyEndianness(field.discriminator.endianness || endianness)})\n`;
          break;
      }
    }

    // Encode the variant value
    if (schema.types[variant.type]) {
      const needsCtx = schemaNeedsEncodeContext(schema);
      code += `${indent}    _variant_data = ${fieldAccess}["value"]\n`;
      if (needsCtx) {
        // Compression-dict tracking: when the variant target is a string-typed
        // standalone definition (DNS-style Label) reachable by a sibling
        // back_reference variant, record this value's absolute offset BEFORE
        // encoding so that a later pointer can resolve to it.
        const vTypeDef = schema.types[variant.type] as any;
        const isBackRef = vTypeDef && vTypeDef.type === 'back_reference';
        const isStringType = vTypeDef && vTypeDef.type === 'string';
        if (!isBackRef && isStringType) {
          code += `${indent}    if "compression_dict" not in _ctx:\n`;
          code += `${indent}        _ctx["compression_dict"] = {}\n`;
          code += `${indent}    _cd_key = __import__("json").dumps(_variant_data, sort_keys=True, default=str)\n`;
          code += `${indent}    _cd_abs = _ctx.get("absolute_byte_offset", 0) + encoder.byte_offset\n`;
          code += `${indent}    _ctx["compression_dict"][_cd_key] = _cd_abs\n`;
        }
        code += `${indent}    _sub_encoder = ${toPascalCase(variant.type)}Encoder()\n`;
        code += `${indent}    _sub_pos_before = encoder.byte_offset\n`;
        code += `${indent}    _sub_dp_before = len(_ctx["deferred_patches"])\n`;
        code += `${indent}    _saved_abs_off = _ctx.get("absolute_byte_offset", 0)\n`;
        code += `${indent}    _ctx["absolute_byte_offset"] = _saved_abs_off + encoder.byte_offset\n`;
        code += `${indent}    _sub_bytes = _sub_encoder.encode(_variant_data, value, _ctx)\n`;
        code += `${indent}    _ctx["absolute_byte_offset"] = _saved_abs_off\n`;
        code += `${indent}    encoder.write_bytes(_sub_bytes)\n`;
        code += `${indent}    for _dp in _ctx["deferred_patches"][_sub_dp_before:]:\n`;
        code += `${indent}        _dp["local_offset"] += _sub_pos_before\n`;
        code += `${indent}        _dp["owner_encoder"] = encoder\n`;
      } else {
        code += `${indent}    _sub_encoder = ${toPascalCase(variant.type)}Encoder()\n`;
        code += `${indent}    encoder.write_bytes(_sub_encoder.encode(_variant_data))\n`;
      }
    }
  }

  code += `${indent}else:\n`;
  code += `${indent}    raise BinSchemaError(ErrorCode.INVALID_VARIANT, f"Unknown variant type: {_disc_type}")\n`;

  return code;
}

function generateChoiceEncode(field: any, fieldAccess: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';
  const choices = field.choices || [];

  code += `${indent}_choice_type = ${fieldAccess}["type"]\n`;

  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i];
    const cond = i === 0 ? 'if' : 'elif';
    code += `${indent}${cond} _choice_type == "${choice.type}":\n`;

    if (nestingTypes(schema).has(choice.type)) {
      code += generateTypeRefEncode({ type: choice.type }, fieldAccess, indent + '    ', endianness, schema, bitOrder);
    } else if (schema.types[choice.type]) {
      const typeDef = schema.types[choice.type];
      if ('sequence' in typeDef) {
        const needsCtx = schemaNeedsEncodeContext(schema);
        if (needsCtx) {
          // Make the current variant's type name available for corresponding<T>
          // resolution inside computed fields emitted in this arm.
          code += `${indent}    _self_variant_type = "${choice.type}"\n`;
          // Push the arm value as a logical "self" frame so `../` from inside
          // the variant resolves to the enclosing struct rather than skipping it.
          code += `${indent}    _ctx["parents"].append(${fieldAccess})\n`;
          code += `${indent}    _ctx["field_offset_stacks"].append({})\n`;
        }
        for (const subfield of typeDef.sequence) {
          const sfAny = subfield as any;
          if (needsCtx && sfAny.name) {
            code += `${indent}    _ctx["field_offset_stacks"][-1]["${sfAny.name}"] = {"start": encoder.byte_offset}\n`;
          }
          code += generateFieldEncode(subfield, fieldAccess, indent + '    ', endianness, schema, bitOrder, typeDef.sequence);
          if (needsCtx && sfAny.name) {
            code += `${indent}    _ctx["field_offset_stacks"][-1]["${sfAny.name}"]["end"] = encoder.byte_offset\n`;
          }
        }
        if (needsCtx) {
          code += `${indent}    _ctx["parents"].pop()\n`;
          code += `${indent}    _ctx["field_offset_stacks"].pop()\n`;
        }
      }
    }
  }

  code += `${indent}else:\n`;
  code += `${indent}    raise BinSchemaError(ErrorCode.INVALID_VARIANT, f"Unknown choice type: {_choice_type}")\n`;

  return code;
}

function generateOptionalEncode(field: any, fieldAccess: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';
  const presenceType = field.presence_type || "uint8";
  const valueType = field.value_type;

  code += `${indent}if ${fieldAccess} is not None:\n`;
  // Write presence marker (1)
  switch (presenceType) {
    case "bit":
      code += `${indent}    encoder.write_bits(1, 1)\n`;
      break;
    default:
      code += `${indent}    encoder.write_uint8(1)\n`;
  }
  // Write value
  if (typeof valueType === 'string') {
    code += generateFieldEncode({ type: valueType, name: undefined }, fieldAccess, indent + '    ', endianness, schema, bitOrder);
  } else {
    code += generateFieldEncode({ ...valueType, name: undefined }, fieldAccess, indent + '    ', endianness, schema, bitOrder);
  }
  code += `${indent}else:\n`;
  // Write absence marker (0)
  switch (presenceType) {
    case "bit":
      code += `${indent}    encoder.write_bits(0, 1)\n`;
      break;
    default:
      code += `${indent}    encoder.write_uint8(0)\n`;
  }

  return code;
}

function generateTypeRefEncode(field: any, fieldAccess: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string, valuePath?: string): string {
  let code = '';
  const typeName = toPascalCase(field.type);
  const typeDef = schema.types[field.type];
  const parentPath = valuePath || 'value';

  if (isEnumType(typeDef)) {
    // Enum type - encode directly
    const repr = (typeDef as any).repr;
    switch (repr) {
      case "uint8":
        code += `${indent}encoder.write_uint8(${fieldAccess})\n`;
        break;
      case "uint16":
        code += `${indent}encoder.write_uint16(${fieldAccess}, ${pyEndianness(endianness)})\n`;
        break;
      case "uint32":
        code += `${indent}encoder.write_uint32(${fieldAccess}, ${pyEndianness(endianness)})\n`;
        break;
    }
  } else if ('sequence' in typeDef || (typeDef as any).type === 'discriminated_union' || (typeDef as any).type === 'choice' || nestingTypes(schema).has(field.type)) {
    const needsCtx = schemaNeedsEncodeContext(schema);
    code += `${indent}_sub_encoder = ${typeName}Encoder()\n`;
    if (needsCtx) {
      code += `${indent}_sub_pos_before = encoder.byte_offset\n`;
      code += `${indent}_sub_dp_before = len(_ctx["deferred_patches"])\n`;
      code += `${indent}_saved_abs_off = _ctx.get("absolute_byte_offset", 0)\n`;
      code += `${indent}_ctx["absolute_byte_offset"] = _saved_abs_off + encoder.byte_offset\n`;
      code += `${indent}_sub_bytes = _sub_encoder.encode(${fieldAccess}, ${parentPath}, _ctx)\n`;
      code += `${indent}_ctx["absolute_byte_offset"] = _saved_abs_off\n`;
      code += `${indent}encoder.write_bytes(_sub_bytes)\n`;
      code += `${indent}for _dp in _ctx["deferred_patches"][_sub_dp_before:]:\n`;
      code += `${indent}    _dp["local_offset"] += _sub_pos_before\n`;
      code += `${indent}    _dp["owner_encoder"] = encoder\n`;
    } else {
      code += `${indent}encoder.write_bytes(_sub_encoder.encode(${fieldAccess}))\n`;
    }
  } else if ((typeDef as any).type === 'string') {
    // String type alias
    code += generateStringEncode(typeDef as any, fieldAccess, indent, endianness);
  } else if ((typeDef as any).type === 'varlength') {
    // Varlength type alias (e.g., VLQ, DERLength)
    code += generateVarlengthEncode(typeDef as any, fieldAccess, indent);
  } else if ((typeDef as any).type === 'array') {
    // Array type alias
    code += generateArrayEncode(typeDef as any, fieldAccess, indent, endianness, schema, bitOrder);
  } else if (typeof (typeDef as any).type === 'string' && schema.types[(typeDef as any).type]) {
    // Alias: typeDef is { type: "OtherType" } - recurse with target type
    code += generateTypeRefEncode({ ...field, type: (typeDef as any).type }, fieldAccess, indent, endianness, schema, bitOrder, valuePath);
  } else {
    throw new Error(`Python generator: unsupported type reference encode for '${field.type}' on field '${field.name}'`);
  }

  return code;
}

/**
 * Return true if any type in the schema uses a `compressed` field, so the
 * generator can conditionally import the codec registry.
 */
function schemaUsesCompression(schema: BinarySchema): boolean {
  const seen = new Set<unknown>();
  const scan = (node: unknown): boolean => {
    if (node === null || typeof node !== "object") return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) return node.some(scan);
    const obj = node as Record<string, unknown>;
    if (obj.type === "compressed") return true;
    return Object.values(obj).some(scan);
  };
  return scan(schema.types);
}

/** Emit an expression reading a size/length value of the given width. */
function pyReadSize(sizeType: string, endianness: string): string {
  switch (sizeType) {
    case "uint8":  return `decoder.read_uint8()`;
    case "uint16": return `decoder.read_uint16(${pyEndianness(endianness)})`;
    case "uint64": return `decoder.read_uint64(${pyEndianness(endianness)})`;
    case "uint32":
    default:       return `decoder.read_uint32(${pyEndianness(endianness)})`;
  }
}

/**
 * Generate encoding for a `compressed` field: encode the inner type to a
 * self-contained buffer, compress via the named codec, then frame as
 * `[uncompressed_size][compressed_length][compressed_bytes]`.
 */
function generateCompressedEncode(field: any, fieldAccess: string, indent: string, endianness: string, schema: BinarySchema): string {
  const innerType = toPascalCase(typeof field.value_type === "string" ? field.value_type : "");
  const codec: string = field.codec;
  const sizeType: string = field.size_type || "uint32";
  const lengthType: string = field.length_type || "uint32";
  const suffix = (field.name || "field").replace(/[^a-zA-Z0-9_]/g, "_");
  const innerVar = `_inner_${suffix}`;
  const compVar = `_comp_${suffix}`;

  let code = "";
  code += `${indent}# Compressed region: encode inner type, compress, frame\n`;
  code += `${indent}${innerVar} = ${innerType}Encoder().encode(${fieldAccess})\n`;
  code += `${indent}${compVar} = resolve_codec(${JSON.stringify(codec)}).compress(${innerVar})\n`;
  code += generateLengthPrefixEncode(sizeType, `len(${innerVar})`, indent, endianness);
  code += generateLengthPrefixEncode(lengthType, `len(${compVar})`, indent, endianness);
  code += `${indent}encoder.write_bytes(${compVar})\n`;
  return code;
}

/**
 * Generate decoding for a `compressed` field: read framing, let the runtime read
 * and expand the region, then decode the inner type from a decoder of its own.
 */
function generateCompressedDecode(field: any, fieldAssign: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  const innerType = toPascalCase(typeof field.value_type === "string" ? field.value_type : "");
  const codec: string = field.codec;
  const sizeType: string = field.size_type || "uint32";
  const lengthType: string = field.length_type || "uint32";
  const suffix = (field.name || "field").replace(/[^a-zA-Z0-9_]/g, "_");
  const uSizeVar = `_usize_${suffix}`;
  const cLenVar = `_clen_${suffix}`;
  const decompVar = `_decomp_${suffix}`;
  const regionVar = `_region_${suffix}`;

  let code = "";
  code += `${indent}# Compressed region: read framing, decompress, decode inner type\n`;
  code += `${indent}${uSizeVar} = ${pyReadSize(sizeType, endianness)}\n`;
  code += `${indent}${cLenVar} = ${pyReadSize(lengthType, endianness)}\n`;
  code += `${indent}${decompVar} = decompress_region(decoder, ${JSON.stringify(codec)}, ${uSizeVar}, ${cLenVar})\n`;
  code += `${indent}${regionVar} = ${innerType}Decoder(${decompVar})\n`;
  code += `${indent}decoder.enter_region(${regionVar})\n`;
  code += `${indent}${fieldAssign} = ${regionVar}.decode()\n`;
  code += `${indent}decoder.leave_region(${regionVar})\n`;
  return code;
}

function generateComputedFieldEncode(field: any, valuePath: string, indent: string, endianness: string, schema: BinarySchema, parentFields?: any[]): string {
  let code = '';
  const computed = field.computed;
  const e = field.endianness || endianness;
  const bitOrder = schema.config?.bit_order || 'msb_first';

  // Computed fields are calculated during encoding
  if (computed.type === "field_id_delta") {
    // Stateful field-id delta: delta = id - last_emitted; last_emitted = id.
    // Only emitted (conditional-true) fields advance the accumulator. The
    // conditional wrap (if any) is handled by the caller.
    const id = computed.id ?? 0;
    code += `${indent}# Computed: field_id_delta (id=${id})\n`;
    code += `${indent}_fid_delta = ${id} - __field_id_acc\n`;
    code += `${indent}__field_id_acc = ${id}\n`;
    code += generateComputedWrite(field, "_fid_delta", indent, e);
    return code;
  } else if (computed.type === "count_of") {
    const target = computed.target;
    const targetAccess = resolveComputedTarget(target, valuePath);
    const lengthExpr = `len(${targetAccess})`;

    code += generateComputedWrite(field, lengthExpr, indent, e);
  } else if (computed.type === "length_of") {
    const target = computed.target;

    if (computed.from_after_field) {
      // Content-first encoding: write placeholder, will be back-patched by struct-level code
      code += `${indent}# Computed: length_of ${target} (from_after_field: ${computed.from_after_field})\n`;
      code += `${indent}_backpatch_pos_${field.name} = encoder.byte_offset\n`;
      code += generatePlaceholderWrite(field.type, indent, e);
      return code;
    }

    // Check for first/last selector: ../arr[first<T>].subfield
    const flInfo = parseFirstLastTarget(target);
    if (flInfo) {
      code += `${indent}# Computed: length_of ${target}\n`;
      code += generateSelectorLength(field, flInfo, target, valuePath, indent, e);
      return code;
    }

    // Check for corresponding<T> selector: ../arr[corresponding<T>].subfield
    const corrInfo = parseCorrespondingTarget(target);
    if (corrInfo) {
      code += `${indent}# Computed: length_of ${target}\n`;
      code += generateCorrespondingLength(field, corrInfo, indent, e);
      return code;
    }

    // Calculate length by trial encoding the target field
    const targetAccess = resolveComputedTarget(target, valuePath);
    code += `${indent}# Computed: length_of ${target}\n`;
    code += generateLengthCalculation(field, target, targetAccess, valuePath, indent, bitOrder, e, schema, parentFields);
  } else if (computed.type === "crc32_of") {
    const target = computed.target;
    const flInfo = parseFirstLastTarget(target);
    const corrInfo = parseCorrespondingTarget(target);
    if (flInfo || corrInfo) {
      // Selector-target CRC: look up the matching item from array_offsets, pull
      // the relevant sub-field from its Python value, and compute CRC32 over
      // its serialized bytes. This is synchronous at the call site — the array
      // must have been encoded before this point (Container encodes items
      // before summary).
      code += `${indent}# CRC32 of selector target ${target}\n`;
      code += generateSelectorCrc32(field, flInfo || corrInfo, !!corrInfo, valuePath, indent, e, schema);
    } else {
      code += `${indent}# CRC32 computed field - write placeholder, back-patch later\n`;
      code += `${indent}_crc_pos_${field.name} = encoder.byte_offset\n`;
      code += generatePlaceholderWrite(field.type, indent, e);
      if (target && target.startsWith('../')) {
        // Plain parent-ref crc32_of: capture parent's field dict for deferred
        // resolution. The resolver computes CRC32 of the field's byte range.
        let rem = target;
        let levels = 0;
        while (rem.startsWith('../')) { levels++; rem = rem.substring(3); }
        const fieldName = rem;
        code += `${indent}_ctx["deferred_patches"].append({` +
          `"local_offset": _crc_pos_${field.name}, ` +
          `"patch_type": "${field.type}", ` +
          `"endianness": "${e}", ` +
          `"alignment": 1, ` +
          `"operation": "crc32", ` +
          `"owner_encoder": encoder, ` +
          `"parent_field_dict": _ctx["field_offset_stacks"][${-(levels + 1)}], ` +
          `"parent_field_name": ${JSON.stringify(fieldName)}` +
          `})\n`;
      }
    }
  } else if (computed.type === "position_of") {
    const target = computed.target;
    // corresponding<T> refers to an already-encoded same-array peer, so resolve
    // synchronously via _ctx["array_offsets"]. No deferred patch needed.
    const corrInfo = target ? parseCorrespondingTarget(target) : null;
    if (corrInfo) {
      code += `${indent}# Position: ${target} (corresponding resolved inline)\n`;
      code += generateCorrespondingPositionOf(field, corrInfo, indent, e);
    } else {
      code += `${indent}# Position computed field - write placeholder, back-patch later\n`;
      code += `${indent}_pos_${field.name} = encoder.byte_offset\n`;
      code += generatePlaceholderWrite(field.type, indent, e);
      // first<T>/last<T> may reference forward (not yet encoded) elements, so
      // defer. The struct-level back-patch loop only fires for non-inlined
      // struct encodes; choice/DU inliners skip that loop, so we register
      // inline to cover both paths. The struct-level loop has been updated
      // to do the same registration — duplicate is harmless because the
      // resolver only finalizes once it can resolve a target.
      if (target && (target.includes('[first<') || target.includes('[last<'))) {
        const alignment = computed.alignment || 1;
        code += `${indent}_ctx["deferred_patches"].append({` +
          `"local_offset": _pos_${field.name}, ` +
          `"patch_type": "${field.type}", ` +
          `"endianness": "${e}", ` +
          `"alignment": ${alignment}, ` +
          `"owner_encoder": encoder, ` +
          `"target_spec": ${JSON.stringify(target)}` +
          `})\n`;
      } else if (target && target.startsWith('../')) {
        // Plain parent-ref position_of: capture the target parent's field-offset
        // dict by reference. Resolution kicks in when the parent encodes that
        // field (records the offset in the captured dict) and the resolver
        // runs at the parent's end-of-encode.
        let rem = target;
        let levels = 0;
        while (rem.startsWith('../')) { levels++; rem = rem.substring(3); }
        const fieldName = rem;
        const alignment = computed.alignment || 1;
        code += `${indent}_ctx["deferred_patches"].append({` +
          `"local_offset": _pos_${field.name}, ` +
          `"patch_type": "${field.type}", ` +
          `"endianness": "${e}", ` +
          `"alignment": ${alignment}, ` +
          `"owner_encoder": encoder, ` +
          `"parent_field_dict": _ctx["field_offset_stacks"][${-(levels + 1)}], ` +
          `"parent_field_name": ${JSON.stringify(fieldName)}` +
          `})\n`;
      }
    }
  } else if (computed.type === "sum_of_field_sizes" || computed.type === "sum_of_sizes") {
    const targets = computed.targets || [];
    const parentRefTargets = targets.filter((t: string) => typeof t === 'string' && t.startsWith('../'));
    const isAllParentRef = parentRefTargets.length === targets.length && targets.length > 0;
    if (isAllParentRef) {
      // Defer until the parent has recorded all field extents. Resolver sums
      // (end - start) across the captured parent dicts.
      code += `${indent}# Computed: ${computed.type} (deferred parent-ref sum)\n`;
      code += `${indent}_sum_pos_${field.name} = encoder.byte_offset\n`;
      code += generatePlaceholderWrite(field.type, indent, e);
      const tuples: string[] = [];
      for (const t of parentRefTargets) {
        let rem = t;
        let levels = 0;
        while (rem.startsWith('../')) { levels++; rem = rem.substring(3); }
        tuples.push(`(_ctx["field_offset_stacks"][${-(levels + 1)}], ${JSON.stringify(rem)})`);
      }
      code += `${indent}_ctx["deferred_patches"].append({` +
        `"local_offset": _sum_pos_${field.name}, ` +
        `"patch_type": "${field.type}", ` +
        `"endianness": "${e}", ` +
        `"alignment": 1, ` +
        `"operation": "sum_of_sizes", ` +
        `"owner_encoder": encoder, ` +
        `"parent_field_targets": [${tuples.join(', ')}]` +
        `})\n`;
    } else {
      code += `${indent}# Computed: sum_of_field_sizes\n`;
      const terms = targets.map((t: string) => {
        const tAccess = resolveComputedTarget(t, valuePath);
        return `len(${toPascalCase(getTargetFieldType(t, schema, valuePath))}Encoder().encode(${tAccess}, None, {"parents": [], "array_offsets": {}, "array_iterations": {}, "deferred_patches": [], "field_offset_stacks": [], "trial_mode": True}))`;
      });
      if (terms.length > 0) {
        code += generateComputedWrite(field, terms.join(' + '), indent, e);
      } else {
        code += generateComputedWrite(field, '0', indent, e);
      }
    }
  } else if (computed.type === "sum_of_type_sizes") {
    // Sum encoded sizes of array items matching element_type
    const target = computed.target;
    const elementType = computed.element_type;
    const arrAccess = resolveComputedTarget(target, valuePath);
    const sumVar = `_computed_sum_${field.name}`;
    code += `${indent}# Computed: sum_of_type_sizes ${target} (type=${elementType})\n`;
    code += `${indent}${sumVar} = 0\n`;
    code += `${indent}for _sot_item in (${arrAccess} or []):\n`;
    // Items may have a discriminator type tag (.type) for choice/DU arrays.
    // If the item has no type tag, treat the array as homogeneous and match all.
    code += `${indent}    _sot_item_type = _sot_item.get("type") if isinstance(_sot_item, dict) else None\n`;
    code += `${indent}    if _sot_item_type is None or _sot_item_type == "${elementType}":\n`;
    if (schema.types[elementType]) {
      // Items may be wrapped { type, value } for choice arrays — unwrap.
      code += `${indent}        _sot_payload = _sot_item.get("value", _sot_item) if isinstance(_sot_item, dict) else _sot_item\n`;
      code += `${indent}        ${sumVar} += len(${toPascalCase(elementType)}Encoder().encode(_sot_payload, None, {"parents": [], "array_offsets": {}, "array_iterations": {}, "deferred_patches": [], "field_offset_stacks": [], "trial_mode": True}))\n`;
    } else {
      code += `${indent}        ${sumVar} += 0  # unknown element_type ${elementType}\n`;
    }
    const offset = computed.offset || 0;
    if (offset) code += `${indent}${sumVar} += ${offset}\n`;
    code += generateComputedWrite(field, sumVar, indent, e);
  }

  return code;
}

function resolveComputedTarget(target: string, valuePath: string): string {
  if (target.startsWith('../')) {
    // Parent reference - count levels and resolve via the parents stack in _ctx.
    // _ctx["parents"][-1] is `value` (self); [-2] is the direct parent, etc.
    let remaining = target;
    let levels = 0;
    while (remaining.startsWith('../')) {
      levels++;
      remaining = remaining.substring(3);
    }
    // Walk dotted path segments: foo.bar.baz → ["foo"]["bar"]["baz"]
    const parts = remaining.split('.').filter(p => p);
    const stackIdx = -(levels + 1);
    let access = `_ctx["parents"][${stackIdx}]`;
    for (const p of parts) {
      access += `["${p}"]`;
    }
    return access;
  }
  return `${valuePath}["${target}"]`;
}

function getTargetFieldType(target: string, schema: BinarySchema, valuePath: string): string {
  // Best-effort field type lookup - returns the type name
  return target;
}

/**
 * Generate Python lines that encode a `length_of` + `from_after_field`
 * computed field into the named target encoder. Handles nested from_after_field
 * fields by recursing — when the outer's `fieldsAfter` contains another
 * from_after_field length field, we delegate the tail (including that length
 * field itself) to a nested invocation against a fresh temp encoder.
 *
 * Generated code shape (for outer encoder `enc`, indent `<I>`):
 *   <I># Content-first encoding for from_after_field <name>
 *   <I>_pieces_<uniq> = []
 *   <I>_total_<uniq> = 0
 *   <I>_temp_<uniq>_<af> = BitStreamEncoder(...)
 *   <I>... (encode field <af> into _temp_<uniq>_<af>) ...
 *   <I>_piece_<uniq>_<af> = _temp_<uniq>_<af>.finish()
 *   <I>_pieces_<uniq>.append(_piece_<uniq>_<af>)
 *   <I>_total_<uniq> += len(_piece_<uniq>_<af>)
 *   ... [repeat for each afterField, recursing into nested from_after_field] ...
 *   <I>enc.write_varlength_der(_total_<uniq>)   # the length field itself
 *   <I>for _p in _pieces_<uniq>:
 *   <I>    enc.write_bytes(_p)
 */
function generateFromAfterFieldEncode(
  lengthField: any,
  parentFields: any[],
  schema: BinarySchema,
  endianness: string,
  bitOrder: string,
  targetEncoder: string,
  indent: string
): string[] {
  const lines: string[] = [];
  const uniq = `${lengthField.name}_${_varCounter++}`;
  const fromAfterFieldName = lengthField.computed.from_after_field;
  const fromAfterIdx = parentFields.findIndex((f: any) => f.name === fromAfterFieldName);
  const fieldsAfter = parentFields
    .slice(fromAfterIdx + 1)
    .filter((f: any) => f.name !== lengthField.name);

  lines.push(`${indent}# Content-first encoding for from_after_field ${lengthField.name}`);
  lines.push(`${indent}_pieces_${uniq} = []`);
  lines.push(`${indent}_total_${uniq} = 0`);

  for (let i = 0; i < fieldsAfter.length; i++) {
    const af = fieldsAfter[i] as any;

    if (af.computed?.type === "length_of" && af.computed.from_after_field) {
      // Nested from_after_field: this field plus all remaining fields after it
      // get handled together by a recursive call. We collect their bytes into a
      // dedicated nested encoder, then add that as one big piece.
      const innerEnc = `_temp_${uniq}_${af.name}`;
      lines.push(`${indent}${innerEnc} = BitStreamEncoder("${bitOrder}")`);
      const nestedLines = generateFromAfterFieldEncode(
        af, parentFields, schema, endianness, bitOrder, innerEnc, indent
      );
      lines.push(...nestedLines);
      lines.push(`${indent}_piece_${uniq}_${af.name} = ${innerEnc}.finish()`);
      lines.push(`${indent}_pieces_${uniq}.append(_piece_${uniq}_${af.name})`);
      lines.push(`${indent}_total_${uniq} += len(_piece_${uniq}_${af.name})`);
      // Nested call handled the rest of the fields, stop the outer loop.
      break;
    }

    const innerEnc = `_temp_${uniq}_${af.name || `idx${i}`}`;
    lines.push(`${indent}${innerEnc} = BitStreamEncoder("${bitOrder}")`);
    const fieldCode = generateFieldEncode(af, 'value', indent, endianness, schema, bitOrder, parentFields);
    lines.push(fieldCode.replace(/\bencoder\b/g, innerEnc));
    lines.push(`${indent}_piece_${uniq}_${af.name || `idx${i}`} = ${innerEnc}.finish()`);
    lines.push(`${indent}_pieces_${uniq}.append(_piece_${uniq}_${af.name || `idx${i}`})`);
    lines.push(`${indent}_total_${uniq} += len(_piece_${uniq}_${af.name || `idx${i}`})`);
  }

  // Write the computed length to the OUTER encoder
  const e = lengthField.endianness || endianness;
  const writeLen = generateComputedWrite(lengthField, `_total_${uniq}`, indent, e).trimEnd();
  // generateComputedWrite hard-codes "encoder" as the target; rewrite to the
  // caller-supplied encoder name.
  lines.push(writeLen.replace(/\bencoder\b/g, targetEncoder));

  // Write content pieces to the OUTER encoder
  lines.push(`${indent}for _p in _pieces_${uniq}:`);
  lines.push(`${indent}    ${targetEncoder}.write_bytes(_p)`);

  return lines;
}

/**
 * Parse `[first<T>]` / `[last<T>]` selector syntax from a target path.
 *   "../items[first<DataChunk>].payload" → { arrayPath: "items", parents: 1,
 *     selector: "first", filterType: "DataChunk", remainingPath: ".payload" }
 *   "../items[first<DataChunk>]"          → ditto with remainingPath = ""
 *   Returns null if the target doesn't use the selector syntax.
 */
/**
 * Parse `[corresponding<T>]` correlation syntax.
 *   "../entries[corresponding<DataBlock>]" → { arrayPath: "entries",
 *     parents: 1, filterType: "DataBlock", remainingPath: "" }
 */
function parseCorrespondingTarget(target: string): {
  arrayPath: string;
  parents: number;
  filterType: string;
  remainingPath: string;
} | null {
  if (typeof target !== "string") return null;
  const m = target.match(/^((?:\.\.\/)*)([^[]+)\[corresponding<(\w+)>\](.*)$/);
  if (!m) return null;
  return {
    parents: (m[1].match(/\.\.\//g) || []).length,
    arrayPath: m[2],
    filterType: m[3],
    remainingPath: m[4] || "",
  };
}

function parseFirstLastTarget(target: string): {
  arrayPath: string;
  parents: number;
  selector: "first" | "last";
  filterType: string;
  remainingPath: string;
} | null {
  if (typeof target !== "string") return null;
  const m = target.match(/^((?:\.\.\/)*)([^[]+)\[(first|last)<(\w+)>\](.*)$/);
  if (!m) return null;
  return {
    parents: (m[1].match(/\.\.\//g) || []).length,
    arrayPath: m[2],
    selector: m[3] as "first" | "last",
    filterType: m[4],
    remainingPath: m[5] || "",
  };
}

/** The array a first/last selector looks through: N levels up the parents stack, or a sibling. */
function selectorArrayAccess(info: { arrayPath: string; parents: number }, valuePath: string): string {
  return info.parents > 0
    ? `_ctx["parents"][${-(info.parents + 1)}]["${info.arrayPath}"]`
    : `${valuePath}["${info.arrayPath}"]`;
}

/**
 * Statements for a selector that found no item: nothing was measured, so there is no
 * value to write. A trial encode only sizes the output and may run before the array
 * is known, so it carries on with a placeholder.
 */
function selectorMissing(field: any, resultVar: string, selector: string, arrayPath: string, indent: string): string {
  const message = `Field '${field.name}': ${field.computed.type} found no ${selector} in '${arrayPath}'`;
  return (
    `${indent}if not _ctx.get("trial_mode"):\n` +
    `${indent}    raise BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(message)})\n` +
    `${indent}${resultVar} = 0\n`
  );
}

/**
 * Generate code that looks up the first/last array item matching a type,
 * then sets `_computed_length_<field>` to the byte length of the addressed
 * sub-value. The array is fetched from `_parent_value` for `../` references
 * or `value` for same-scope references. A selector that matches no item fails
 * the encode (see selectorMissing).
 */
function generateSelectorLength(
  field: any,
  flInfo: ReturnType<typeof parseFirstLastTarget>,
  target: string,
  valuePath: string,
  indent: string,
  endianness: string
): string {
  if (!flInfo) return '';
  let code = '';
  const { arrayPath, selector, filterType, remainingPath } = flInfo;
  const lengthVar = `_computed_length_${field.name}`;
  code += `${indent}_sel_arr_${field.name} = ${selectorArrayAccess(flInfo, valuePath)} or []\n`;
  code += `${indent}_sel_target_${field.name} = None\n`;
  const iter = selector === "first"
    ? `_sel_arr_${field.name}`
    : `reversed(_sel_arr_${field.name})`;
  code += `${indent}for _sel_item in ${iter}:\n`;
  code += `${indent}    _sel_t = _sel_item.get("type") if isinstance(_sel_item, dict) else None\n`;
  code += `${indent}    if _sel_t is None or _sel_t == "${filterType}":\n`;
  code += `${indent}        _sel_target_${field.name} = _sel_item\n`;
  code += `${indent}        break\n`;
  code += `${indent}if _sel_target_${field.name} is None:\n`;
  code += selectorMissing(field, lengthVar, `${selector}<${filterType}>`, arrayPath, `${indent}    `);
  code += `${indent}else:\n`;
  // Resolve remainingPath (e.g. ".payload" → ["payload"])
  // Unwrap choice/DU `{type, value}` wrapping first if remainingPath traverses
  // into the variant.
  if (remainingPath) {
    const parts = remainingPath.split('.').filter(p => p);
    code += `${indent}    _sel_v = _sel_target_${field.name}\n`;
    code += `${indent}    if isinstance(_sel_v, dict) and "value" in _sel_v and "type" in _sel_v:\n`;
    code += `${indent}        _sel_v = _sel_v["value"]\n`;
    for (const p of parts) {
      code += `${indent}    _sel_v = _sel_v["${p}"]\n`;
    }
    // For lists/strs/bytes use len; numerics use the value itself.
    code += `${indent}    if isinstance(_sel_v, (list, bytes, bytearray)):\n`;
    code += `${indent}        ${lengthVar} = len(_sel_v)\n`;
    code += `${indent}    elif isinstance(_sel_v, str):\n`;
    code += `${indent}        ${lengthVar} = len(_sel_v.encode("utf-8"))\n`;
    code += `${indent}    else:\n`;
    code += `${indent}        ${lengthVar} = int(_sel_v)\n`;
  } else {
    // No sub-path: measure the whole item by trial-encoding via its type encoder.
    code += `${indent}    _sel_v = _sel_target_${field.name}\n`;
    code += `${indent}    _sel_payload = _sel_v.get("value", _sel_v) if isinstance(_sel_v, dict) else _sel_v\n`;
    code += `${indent}    ${lengthVar} = len(${toPascalCase(filterType)}Encoder().encode(_sel_payload, None, {"parents": [], "array_offsets": {}, "array_iterations": {}, "deferred_patches": [], "field_offset_stacks": [], "trial_mode": True}))\n`;
  }
  if (field.computed.offset) {
    code += `${indent}    ${lengthVar} += ${field.computed.offset}\n`;
  }
  code += generateComputedWrite(field, lengthVar, indent, endianness);
  return code;
}

/**
 * Generate inline length_of for a corresponding<T> selector.
 * Same-array same-index correlation: look up array_offsets[arr], find the Nth
 * T where N = current iteration's typeIndices[T]. If a remainingPath is given
 * (e.g. ".payload"), traverse it on the matched item; otherwise measure the
 * whole item by trial-encoding.
 */
function generateCorrespondingLength(
  field: any,
  corrInfo: ReturnType<typeof parseCorrespondingTarget>,
  indent: string,
  endianness: string
): string {
  if (!corrInfo) return '';
  const { arrayPath, filterType, remainingPath } = corrInfo;
  const lengthVar = `_computed_length_${field.name}`;
  let code = '';
  code += `${indent}_corr_arr_${field.name} = _ctx["array_offsets"].get("${arrayPath}", [])\n`;
  // Same-array: use self-variant occurrence index. Cross-array: use the
  // current outer array's iteration index (1-based).
  code += `${indent}if _ctx.get("current_array") == "${arrayPath}":\n`;
  code += `${indent}    _corr_n_${field.name} = _ctx["array_iterations"].get("${arrayPath}", {}).get("typeIndices", {}).get(_self_variant_type, _ctx["array_iterations"].get("${arrayPath}", {}).get("typeIndices", {}).get("${filterType}", 0))\n`;
  code += `${indent}else:\n`;
  code += `${indent}    _corr_n_${field.name} = _ctx["array_iterations"].get(_ctx.get("current_array") or "", {}).get("index", 0) + 1\n`;
  code += `${indent}_corr_seen_${field.name} = 0\n`;
  code += `${indent}_corr_target_${field.name} = None\n`;
  code += `${indent}for _coff, _citem in _corr_arr_${field.name}:\n`;
  code += `${indent}    _ct = _citem.get("type") if isinstance(_citem, dict) else None\n`;
  code += `${indent}    if _ct == "${filterType}" or _ct is None:\n`;
  code += `${indent}        _corr_seen_${field.name} += 1\n`;
  code += `${indent}        if _corr_seen_${field.name} == _corr_n_${field.name}:\n`;
  code += `${indent}            _corr_target_${field.name} = _citem\n`;
  code += `${indent}            break\n`;
  code += `${indent}if _corr_target_${field.name} is None:\n`;
  code += selectorMissing(field, lengthVar, `corresponding<${filterType}>`, arrayPath, `${indent}    `);
  code += `${indent}if _corr_target_${field.name} is not None:\n`;
  if (remainingPath) {
    const parts = remainingPath.split('.').filter(p => p);
    code += `${indent}    _corr_v = _corr_target_${field.name}\n`;
    code += `${indent}    if isinstance(_corr_v, dict) and "value" in _corr_v and "type" in _corr_v and isinstance(_corr_v.get("value"), dict):\n`;
    code += `${indent}        _corr_v = _corr_v["value"]\n`;
    for (const p of parts) {
      code += `${indent}    _corr_v = _corr_v["${p}"]\n`;
    }
    code += `${indent}    if isinstance(_corr_v, (list, bytes, bytearray)):\n`;
    code += `${indent}        ${lengthVar} = len(_corr_v)\n`;
    code += `${indent}    elif isinstance(_corr_v, str):\n`;
    code += `${indent}        ${lengthVar} = len(_corr_v.encode("utf-8"))\n`;
    code += `${indent}    else:\n`;
    code += `${indent}        ${lengthVar} = int(_corr_v)\n`;
  } else {
    code += `${indent}    _corr_payload = _corr_target_${field.name}.get("value", _corr_target_${field.name}) if isinstance(_corr_target_${field.name}, dict) else _corr_target_${field.name}\n`;
    code += `${indent}    ${lengthVar} = len(${toPascalCase(filterType)}Encoder().encode(_corr_payload, None, {"parents": [], "array_offsets": {}, "array_iterations": {}, "deferred_patches": [], "field_offset_stacks": [], "trial_mode": True}))\n`;
  }
  if (field.computed.offset) {
    code += `${indent}    ${lengthVar} += ${field.computed.offset}\n`;
  }
  code += generateComputedWrite(field, lengthVar, indent, endianness);
  return code;
}

/**
 * Generate inline position_of for a corresponding<T> selector.
 * Resolution: look up the Nth T in array_offsets[arr] (N = current
 * typeIndices[T]), then write its byte offset directly to the field.
 */
function generateCorrespondingPositionOf(
  field: any,
  corrInfo: ReturnType<typeof parseCorrespondingTarget>,
  indent: string,
  endianness: string
): string {
  if (!corrInfo) return '';
  const { arrayPath, filterType } = corrInfo;
  const posVar = `_corr_pos_${field.name}`;
  let code = '';
  code += `${indent}_corr_arr_${field.name} = _ctx["array_offsets"].get("${arrayPath}", [])\n`;
  code += `${indent}if _ctx.get("current_array") == "${arrayPath}":\n`;
  code += `${indent}    _corr_n_${field.name} = _ctx["array_iterations"].get("${arrayPath}", {}).get("typeIndices", {}).get(_self_variant_type, _ctx["array_iterations"].get("${arrayPath}", {}).get("typeIndices", {}).get("${filterType}", 0))\n`;
  code += `${indent}else:\n`;
  code += `${indent}    _corr_n_${field.name} = _ctx["array_iterations"].get(_ctx.get("current_array") or "", {}).get("index", 0) + 1\n`;
  code += `${indent}_corr_seen_${field.name} = 0\n`;
  code += `${indent}${posVar} = 0\n`;
  code += `${indent}_corr_found_${field.name} = False\n`;
  code += `${indent}for _coff, _citem in _corr_arr_${field.name}:\n`;
  code += `${indent}    _ct = _citem.get("type") if isinstance(_citem, dict) else None\n`;
  code += `${indent}    if _ct == "${filterType}" or _ct is None:\n`;
  code += `${indent}        _corr_seen_${field.name} += 1\n`;
  code += `${indent}        if _corr_seen_${field.name} == _corr_n_${field.name}:\n`;
  code += `${indent}            ${posVar} = _coff\n`;
  code += `${indent}            _corr_found_${field.name} = True\n`;
  code += `${indent}            break\n`;
  code += `${indent}if not _corr_found_${field.name} and not _ctx.get("trial_mode"):\n`;
  code += `${indent}    raise BinSchemaError(ErrorCode.INVALID_VALUE, "Field '${field.name}': position_of found no corresponding<${filterType}> in '${arrayPath}'")\n`;
  const alignment = field.computed?.alignment || 1;
  if (alignment > 1) {
    code += `${indent}${posVar} = ${posVar} // ${alignment}\n`;
  }
  code += generateComputedWrite(field, posVar, indent, endianness);
  return code;
}

/**
 * Generate inline CRC32 for a first<T>/last<T>/corresponding<T> selector.
 * Resolves the target array item (via _ctx[array_offsets] for corresponding<T>,
 * in the array itself for first/last, which may be encoded later), traverses any
 * remainingPath, serializes (or coerces) to bytes, and writes CRC32 directly.
 */
function generateSelectorCrc32(
  field: any,
  info: any,
  isCorresponding: boolean,
  valuePath: string,
  indent: string,
  endianness: string,
  schema: BinarySchema
): string {
  if (!info) return '';
  let code = '';
  const { arrayPath, filterType, remainingPath } = info;
  const itemVar = `_crc_item_${field.name}`;
  code += `${indent}${itemVar} = None\n`;
  if (isCorresponding) {
    code += `${indent}_crc_arr_${field.name} = _ctx["array_offsets"].get("${arrayPath}", [])\n`;
    code += `${indent}if _ctx.get("current_array") == "${arrayPath}":\n`;
    code += `${indent}    _crc_n_${field.name} = _ctx["array_iterations"].get("${arrayPath}", {}).get("typeIndices", {}).get(_self_variant_type, _ctx["array_iterations"].get("${arrayPath}", {}).get("typeIndices", {}).get("${filterType}", 0))\n`;
    code += `${indent}else:\n`;
    code += `${indent}    _crc_n_${field.name} = _ctx["array_iterations"].get(_ctx.get("current_array") or "", {}).get("index", 0) + 1\n`;
    code += `${indent}_crc_seen_${field.name} = 0\n`;
    code += `${indent}for _coff, _citem in _crc_arr_${field.name}:\n`;
    code += `${indent}    _ct = _citem.get("type") if isinstance(_citem, dict) else None\n`;
    code += `${indent}    if _ct == "${filterType}" or _ct is None:\n`;
    code += `${indent}        _crc_seen_${field.name} += 1\n`;
    code += `${indent}        if _crc_seen_${field.name} == _crc_n_${field.name}:\n`;
    code += `${indent}            ${itemVar} = _citem\n`;
    code += `${indent}            break\n`;
  } else {
    const sel = info.selector;
    const iter = sel === "first" ? `_crc_arr_${field.name}` : `reversed(_crc_arr_${field.name})`;
    code += `${indent}_crc_arr_${field.name} = ${selectorArrayAccess(info, valuePath)} or []\n`;
    code += `${indent}for _citem in ${iter}:\n`;
    code += `${indent}    _ct = _citem.get("type") if isinstance(_citem, dict) else None\n`;
    code += `${indent}    if _ct == "${filterType}" or _ct is None:\n`;
    code += `${indent}        ${itemVar} = _citem\n`;
    code += `${indent}        break\n`;
  }
  code += `${indent}if ${itemVar} is None:\n`;
  code += selectorMissing(field, `_crc_val_${field.name}`, `${isCorresponding ? "corresponding" : info.selector}<${filterType}>`, arrayPath, `${indent}    `);
  code += `${indent}else:\n`;
  // Traverse remainingPath if any
  if (remainingPath) {
    const parts = remainingPath.split('.').filter((p: string) => p);
    code += `${indent}    _crc_v = ${itemVar}\n`;
    code += `${indent}    if isinstance(_crc_v, dict) and "value" in _crc_v and "type" in _crc_v and isinstance(_crc_v.get("value"), dict):\n`;
    code += `${indent}        _crc_v = _crc_v["value"]\n`;
    for (const p of parts) {
      code += `${indent}    _crc_v = _crc_v["${p}"]\n`;
    }
    code += `${indent}    if isinstance(_crc_v, (bytes, bytearray)):\n`;
    code += `${indent}        _crc_bytes = bytes(_crc_v)\n`;
    code += `${indent}    elif isinstance(_crc_v, list):\n`;
    code += `${indent}        _crc_bytes = bytes(_crc_v)\n`;
    code += `${indent}    elif isinstance(_crc_v, str):\n`;
    code += `${indent}        _crc_bytes = _crc_v.encode("utf-8")\n`;
    code += `${indent}    else:\n`;
    code += `${indent}        _crc_bytes = bytes([int(_crc_v)])\n`;
    code += `${indent}    _crc_val_${field.name} = compute_crc32(_crc_bytes)\n`;
  } else {
    // No sub-path: CRC the whole item by trial-encoding via its type encoder
    code += `${indent}    _crc_payload = ${itemVar}.get("value", ${itemVar}) if isinstance(${itemVar}, dict) else ${itemVar}\n`;
    code += `${indent}    _crc_val_${field.name} = compute_crc32(${toPascalCase(filterType)}Encoder().encode(_crc_payload, None, {"parents": [], "array_offsets": {}, "array_iterations": {}, "deferred_patches": [], "field_offset_stacks": [], "trial_mode": True}))\n`;
  }
  code += generateComputedWrite(field, `_crc_val_${field.name}`, indent, endianness);
  return code;
}

function generateLengthCalculation(field: any, target: string, targetAccess: string, valuePath: string, indent: string, bitOrder: string, endianness: string, schema: BinarySchema, parentFields?: any[]): string {
  let code = '';
  const outerIndent = indent;
  const lengthVar = `_computed_length_${field.name}`;
  const offset = field.computed.offset || 0;

  // Look up the target field's static type AND full field def in the parent
  // struct's sequence. The field def is what we need for inline DU/choice/array
  // trial encoding; the type name is what we need to dispatch to a top-level
  // encoder class.
  let targetType: string | undefined;
  let targetFieldDef: any = undefined;
  if (parentFields) {
    // Strip "../" prefixes from target — those are parent-relative refs.
    const cleanTarget = target.replace(/^(\.\.\/)+/, '');
    const tf = parentFields.find((f: any) => f && f.name === cleanTarget);
    if (tf) {
      targetFieldDef = tf;
      targetType = (tf as any).type;
    }
  }

  // Nothing is written for a conditional target whose condition fails
  if (targetFieldDef?.conditional && !target.startsWith("../")) {
    const written = convertConditionalToPython(targetFieldDef.conditional, valuePath.split('.')[0]);
    code += `${indent}_target_val_${field.name} = ${valuePath}.get("${target}") if ${written} else None\n`;
    code += `${indent}if _target_val_${field.name} is None:\n`;
    code += `${indent}    ${lengthVar} = 0\n`;
    code += `${indent}else:\n`;
    indent += "    ";
  } else {
    code += `${indent}_target_val_${field.name} = ${targetAccess}\n`;
  }

  // Resolve alias chain: { type: "OtherType" } → follow until we hit a real type
  let resolvedType = targetType;
  while (resolvedType && schema.types[resolvedType]) {
    const td = schema.types[resolvedType] as any;
    if (typeof td.type === 'string' && schema.types[td.type]) {
      resolvedType = td.type;
    } else {
      break;
    }
  }

  // Decide which trial-encode strategy to use:
  //   1. Schema-typed target: dispatch to its top-level encoder class
  //   2. Inline DU/choice/array: trial-encode the field def against a temp encoder
  //   3. Primitive: use fixed size
  //   4. Fallback: isinstance-based runtime measurement
  // Only inline DU/choice need trial-encoding for length_of — arrays use
  // element count (len(list)), strings use UTF-8 byte length, bytes use len().
  // Those scalar cases are handled by the isinstance fallback below.
  const isInlineComposite = targetFieldDef && (
    targetFieldDef.type === 'discriminated_union' ||
    targetFieldDef.type === 'choice'
  );

  if (resolvedType && schema.types[resolvedType]) {
    // Schema-typed target — trial-encode via the dedicated encoder.
    const encClass = `${toPascalCase(resolvedType)}Encoder`;
    code += `${indent}if isinstance(_target_val_${field.name}, (list, bytes, bytearray)):\n`;
    code += `${indent}    ${lengthVar} = len(_target_val_${field.name})\n`;
    code += `${indent}elif isinstance(_target_val_${field.name}, str):\n`;
    code += `${indent}    ${lengthVar} = len(_target_val_${field.name}.encode("utf-8"))\n`;
    code += `${indent}else:\n`;
    code += `${indent}    ${lengthVar} = len(${encClass}().encode(_target_val_${field.name}))\n`;
  } else if (isInlineComposite) {
    // Inline DU/choice/array/string: trial-encode the target field def against
    // a temp encoder and measure. Pass valuePath as-is so the generated code
    // can still access "value[target]" the same way the real encode would.
    const tempEnc = `_trial_enc_${field.name}`;
    code += `${indent}${tempEnc} = BitStreamEncoder("${bitOrder}")\n`;
    const targetCode = generateFieldEncode(targetFieldDef, valuePath, indent, endianness, schema, bitOrder, parentFields);
    code += targetCode.replace(/\bencoder\b/g, tempEnc);
    code += `${indent}${lengthVar} = len(${tempEnc}.finish())\n`;
  } else {
    code += `${indent}if isinstance(_target_val_${field.name}, (list, bytes, bytearray)):\n`;
    code += `${indent}    ${lengthVar} = len(_target_val_${field.name})\n`;
    code += `${indent}elif isinstance(_target_val_${field.name}, str):\n`;
    code += `${indent}    ${lengthVar} = len(_target_val_${field.name}.encode("utf-8"))\n`;
    code += `${indent}elif isinstance(_target_val_${field.name}, (int, float)):\n`;
    code += `${indent}    ${lengthVar} = int(_target_val_${field.name})\n`;
    code += `${indent}else:\n`;
    code += `${indent}    ${lengthVar} = 0  # unknown target type for length_of\n`;
  }

  indent = outerIndent;
  if (offset) {
    code += `${indent}${lengthVar} += ${offset}\n`;
  }

  code += generateComputedWrite(field, lengthVar, indent, endianness);
  return code;
}

function generateComputedWrite(field: any, valueExpr: string, indent: string, endianness: string): string {
  if (field.type === "bit") {
    return `${indent}encoder.write_bits(${valueExpr}, ${field.size ?? 8})\n`;
  }
  const lengthType = field.type === "varlength" ? `varlength_${field.encoding || "der"}` : field.type;
  return generateLengthPrefixEncode(lengthType, valueExpr, indent, endianness);
}

function generatePatchCall(fieldType: string, offsetVar: string, valueExpr: string, indent: string, endianness: string): string {
  return `${indent}encoder.patch_length(${offsetVar}, ${valueExpr}, "${fieldType}", ${pyEndianness(endianness)})\n`;
}

/** Reserve the bytes of a computed field whose value is patched in later. */
function generatePlaceholderWrite(fieldType: string, indent: string, endianness: string): string {
  switch (fieldType) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
      return `${indent}encoder.write_length(0, "${fieldType}", ${pyEndianness(endianness)})  # placeholder\n`;
    default:
      throw new Error(`Python generator: a computed field that is patched in later must have a fixed width, not '${fieldType}'`);
  }
}

/**
 * Generate Python decode expression for a single field
 */
function generateFieldDecode(field: any, resultPath: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';

  // Handle conditional fields
  if (field.conditional) {
    const condition = convertConditionalToPython(field.conditional, resultPath);
    code += `${indent}if ${condition}:\n`;
    indent += '    ';
  }

  const fieldAssign = field.name ? `${resultPath}["${field.name}"]` : resultPath;

  // Handle const fields - read and validate
  if (field.const !== undefined) {
    code += generateConstDecode(field, fieldAssign, indent, endianness);
    return code;
  }

  // field_id_delta: read the wire delta, then reconstruct the absolute id by
  // adding the running accumulator. The decoded value is the absolute id.
  if (field.computed?.type === "field_id_delta") {
    const e = field.endianness || endianness;
    let readExpr: string;
    switch (field.type) {
      case "uint8": readExpr = "decoder.read_uint8()"; break;
      case "uint16": readExpr = `decoder.read_uint16(${pyEndianness(e)})`; break;
      case "uint32": readExpr = `decoder.read_uint32(${pyEndianness(e)})`; break;
      case "uint64": readExpr = `decoder.read_uint64(${pyEndianness(e)})`; break;
      case "varlength": {
        const enc = field.encoding || "leb128";
        const methodMap: { [k: string]: string } = {
          der: "read_varlength_der", leb128: "read_varlength_leb128",
          leb128_canonical: "read_varlength_leb128_canonical",
          ebml: "read_varlength_ebml", vlq: "read_varlength_vlq",
          zigzag: "read_varlength_zigzag", leb128_signed: "read_varlength_sleb128",
        };
        readExpr = `decoder.${methodMap[enc] || "read_varlength_leb128"}()`;
        break;
      }
      default:
        throw new Error(`field_id_delta unsupported field type '${field.type}'`);
    }
    code += `${indent}_fid_delta = ${readExpr}\n`;
    code += `${indent}${fieldAssign} = __field_id_acc + _fid_delta\n`;
    code += `${indent}__field_id_acc = ${fieldAssign}\n`;
    return code;
  }

  // Handle computed fields - read normally (the value is in the byte stream)
  // No special handling needed for decode

  // User-defined type references resolve before the switch so the switch stays
  // exhaustive over the built-in keywords (see schema/field-types.ts).
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    // Type reference
    if (fieldType && schema.types[fieldType]) {
      code += generateTypeRefDecode(field, fieldAssign, indent, endianness, schema, bitOrder);
    } else {
      throw new Error(`Python generator: unsupported decode field type '${fieldType}' on field '${field.name}'`);
    }
    return code;
  }

  switch (fieldType) {
    case "padding":
      code += generatePaddingDecode(field, indent);
      break;
    case "bit":
    case "int":
      code += `${indent}${fieldAssign} = decoder.read_bits(${field.size || 1})\n`;
      break;
    case "bool":
      code += `${indent}${fieldAssign} = decoder.read_uint8() != 0\n`;
      break;
    case "uint8":
      code += `${indent}${fieldAssign} = decoder.read_uint8()\n`;
      break;
    case "uint16": {
      const e = field.endianness || endianness;
      code += `${indent}${fieldAssign} = decoder.read_uint16(${pyEndianness(e)})\n`;
      break;
    }
    case "uint32": {
      const e = field.endianness || endianness;
      code += `${indent}${fieldAssign} = decoder.read_uint32(${pyEndianness(e)})\n`;
      break;
    }
    case "uint64": {
      const e = field.endianness || endianness;
      code += `${indent}${fieldAssign} = decoder.read_uint64(${pyEndianness(e)})\n`;
      break;
    }
    case "int8":
      code += `${indent}${fieldAssign} = decoder.read_int8()\n`;
      break;
    case "int16": {
      const e = field.endianness || endianness;
      code += `${indent}${fieldAssign} = decoder.read_int16(${pyEndianness(e)})\n`;
      break;
    }
    case "int32": {
      const e = field.endianness || endianness;
      code += `${indent}${fieldAssign} = decoder.read_int32(${pyEndianness(e)})\n`;
      break;
    }
    case "int64": {
      const e = field.endianness || endianness;
      code += `${indent}${fieldAssign} = decoder.read_int64(${pyEndianness(e)})\n`;
      break;
    }
    case "float32": {
      const e = field.endianness || endianness;
      code += `${indent}${fieldAssign} = decoder.read_float32(${pyEndianness(e)})\n`;
      break;
    }
    case "float64": {
      const e = field.endianness || endianness;
      code += `${indent}${fieldAssign} = decoder.read_float64(${pyEndianness(e)})\n`;
      break;
    }
    case "varlength":
      code += generateVarlengthDecode(field, fieldAssign, indent);
      break;
    case "string":
      code += generateStringDecode(field, fieldAssign, resultPath, indent, endianness);
      break;
    case "bytes":
      code += generateBytesDecode(field, fieldAssign, resultPath, indent, endianness);
      break;
    case "array":
      code += generateArrayDecode(field, fieldAssign, resultPath, indent, endianness, schema, bitOrder);
      break;
    case "bitfield":
      code += generateBitfieldDecode(field, fieldAssign, indent, bitOrder);
      break;
    case "discriminated_union":
      code += generateDiscriminatedUnionDecode(field, fieldAssign, indent, endianness, schema, bitOrder, resultPath);
      break;
    case "choice":
      code += generateChoiceDecode(field, fieldAssign, indent, endianness, schema, bitOrder);
      break;
    case "optional":
      code += generateOptionalDecode(field, fieldAssign, indent, endianness, schema, bitOrder);
      break;
    case "compressed":
      code += generateCompressedDecode(field, fieldAssign, indent, endianness, schema, bitOrder);
      break;
    case "back_reference":
      // See the encode side: unimplemented, and silently dropped before.
      throw new Error(
        "Python generator does not support 'back_reference' fields (offset/pointer semantics are unimplemented)",
      );

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Python field decoding");
  }

  return code;
}

function generateConstDecode(field: any, fieldAssign: string, indent: string, endianness: string): string {
  let code = '';

  if (field.type === "string") {
    const encoding = field.encoding || "utf8";
    const pyEncoding = pyEncodingName(encoding, field.endianness || endianness);
    if (field.length !== undefined) {
      code += `${indent}_const_bytes = decoder.read_bytes_slice(${field.length})\n`;
      code += `${indent}${fieldAssign} = _decode_text(_const_bytes.rstrip(b'\\x00'), "${pyEncoding}")\n`;
    } else {
      const constLen = Buffer.byteLength(field.const, 'utf8');
      code += `${indent}_const_bytes = decoder.read_bytes_slice(${constLen})\n`;
      code += `${indent}${fieldAssign} = _decode_text(_const_bytes, "${pyEncoding}")\n`;
    }
    return code;
  }

  switch (field.type) {
    case "uint8":
      code += `${indent}${fieldAssign} = decoder.read_uint8()\n`;
      break;
    case "uint16":
      code += `${indent}${fieldAssign} = decoder.read_uint16(${pyEndianness(field.endianness || endianness)})\n`;
      break;
    case "uint32":
      code += `${indent}${fieldAssign} = decoder.read_uint32(${pyEndianness(field.endianness || endianness)})\n`;
      break;
    case "uint64":
      code += `${indent}${fieldAssign} = decoder.read_uint64(${pyEndianness(field.endianness || endianness)})\n`;
      break;
    case "bit":
      code += `${indent}${fieldAssign} = decoder.read_bits(${field.size || 1})\n`;
      break;
    case "array": {
      const length = field.length ?? (Array.isArray(field.const) ? field.const.length : 0);
      const itemType = field.items?.type;
      const itemEndian = pyEndianness(field.items?.endianness || endianness);
      const readMap: Record<string, string> = {
        uint8: "decoder.read_uint8()",
        int8: "decoder.read_int8()",
        uint16: `decoder.read_uint16(${itemEndian})`,
        int16: `decoder.read_int16(${itemEndian})`,
        uint32: `decoder.read_uint32(${itemEndian})`,
        int32: `decoder.read_int32(${itemEndian})`,
        uint64: `decoder.read_uint64(${itemEndian})`,
        int64: `decoder.read_int64(${itemEndian})`,
      };
      const readExpr = readMap[itemType];
      if (!readExpr) {
        throw new Error(`Python generator: unsupported const array item type '${itemType}' for field '${field.name}'`);
      }
      code += `${indent}${fieldAssign} = [${readExpr} for _ in range(${length})]\n`;
      break;
    }
    default:
      // See generateConstEncode: silently skipping a const field desynchronises
      // the decoder from the byte stream, which is worse than refusing.
      throw new Error(
        `Python generator cannot decode a const value for field type '${field.type}'`,
      );
  }

  return code;
}

function generatePaddingDecode(field: any, indent: string): string {
  const size = field.size || 1;
  const alignTo = field.align_to ?? field.pad_to;
  if (alignTo) {
    let code = '';
    code += `${indent}_padding_needed = (${alignTo} - (decoder.position % ${alignTo})) % ${alignTo}\n`;
    code += `${indent}for _ in range(_padding_needed):\n`;
    code += `${indent}    decoder.read_uint8()\n`;
    return code;
  }
  return `${indent}for _ in range(${size}):\n${indent}    decoder.read_uint8()\n`;
}

function generateVarlengthDecode(field: any, fieldAssign: string, indent: string): string {
  const encoding = field.encoding || "der";
  switch (encoding) {
    case "der":
      return `${indent}${fieldAssign} = decoder.read_varlength_der()\n`;
    case "leb128":
      return `${indent}${fieldAssign} = decoder.read_varlength_leb128()\n`;
    case "leb128_canonical":
      return `${indent}${fieldAssign} = decoder.read_varlength_leb128_canonical()\n`;
    case "ebml":
      return `${indent}${fieldAssign} = decoder.read_varlength_ebml()\n`;
    case "vlq":
      return `${indent}${fieldAssign} = decoder.read_varlength_vlq()\n`;
    case "zigzag":
      return `${indent}${fieldAssign} = decoder.read_varlength_zigzag()\n`;
    case "leb128_signed":
      return `${indent}${fieldAssign} = decoder.read_varlength_sleb128()\n`;
    default:
      return `${indent}${fieldAssign} = decoder.read_varlength_der()\n`;
  }
}

function generateStringDecode(field: any, fieldAssign: string, resultPath: string, indent: string, endianness: string): string {
  let code = '';
  const encoding = field.encoding || "utf8";
  const fieldEndianness = field.endianness || endianness;
  const pyEncoding = pyEncodingName(encoding, fieldEndianness);
  const isUtf16 = isUtf16Encoding(encoding);
  const kind = field.kind;

  if (kind === "fixed" && field.length !== undefined) {
    code += `${indent}_str_bytes = decoder.read_bytes_slice(${field.length})\n`;
    if (isUtf16) {
      code += `${indent}${fieldAssign} = _decode_text(_str_bytes, "${pyEncoding}").rstrip("\\x00")\n`;
    } else {
      code += `${indent}${fieldAssign} = _decode_text(_str_bytes.rstrip(b'\\x00'), "${pyEncoding}")\n`;
    }
  } else if (kind === "null_terminated" || field.terminator !== undefined) {
    const terminator = field.terminator !== undefined ? field.terminator : 0;
    if (isUtf16) {
      // UTF-16: read 2-byte code units until we see 0x0000
      code += `${indent}_str_buf = bytearray()\n`;
      code += `${indent}while True:\n`;
      code += `${indent}    _b0 = decoder.read_uint8()\n`;
      code += `${indent}    _b1 = decoder.read_uint8()\n`;
      code += `${indent}    if _b0 == ${terminator} and _b1 == ${terminator}:\n`;
      code += `${indent}        break\n`;
      code += `${indent}    _str_buf.append(_b0)\n`;
      code += `${indent}    _str_buf.append(_b1)\n`;
      code += `${indent}${fieldAssign} = _decode_text(bytes(_str_buf), "${pyEncoding}")\n`;
    } else {
      code += `${indent}_str_buf = bytearray()\n`;
      code += `${indent}while True:\n`;
      code += `${indent}    _ch = decoder.read_uint8()\n`;
      code += `${indent}    if _ch == ${terminator}:\n`;
      code += `${indent}        break\n`;
      code += `${indent}    _str_buf.append(_ch)\n`;
      code += `${indent}${fieldAssign} = _decode_text(bytes(_str_buf), "${pyEncoding}")\n`;
    }
  } else if (kind === "length_prefixed") {
    const lengthType = pyLengthPrefixType(field);
    code += generateLengthPrefixDecode(lengthType, '_str_len', indent, endianness);
    code += `${indent}_str_bytes = decoder.read_bytes_slice(_str_len)\n`;
    code += `${indent}${fieldAssign} = _decode_text(_str_bytes, "${pyEncoding}")\n`;
  } else if (kind === "field_referenced" && field.length_field) {
    code += `${indent}_str_len = ${pyFieldAccessWithRootFallback(field.length_field)}\n`;
    code += `${indent}_str_bytes = decoder.read_bytes_slice(_str_len)\n`;
    code += `${indent}${fieldAssign} = _decode_text(_str_bytes, "${pyEncoding}")\n`;
  } else if (field.length !== undefined) {
    // Fallback fixed-length
    code += `${indent}_str_bytes = decoder.read_bytes_slice(${field.length})\n`;
    if (isUtf16) {
      code += `${indent}${fieldAssign} = _decode_text(_str_bytes, "${pyEncoding}").rstrip("\\x00")\n`;
    } else {
      code += `${indent}${fieldAssign} = _decode_text(_str_bytes.rstrip(b'\\x00'), "${pyEncoding}")\n`;
    }
  } else if (field.length_field) {
    code += `${indent}_str_len = ${pyFieldAccessWithRootFallback(field.length_field)}\n`;
    code += `${indent}_str_bytes = decoder.read_bytes_slice(_str_len)\n`;
    code += `${indent}${fieldAssign} = _decode_text(_str_bytes, "${pyEncoding}")\n`;
  } else {
    code += `${indent}_remaining = decoder.remaining_bytes\n`;
    code += `${indent}_str_bytes = decoder.read_bytes_slice(_remaining)\n`;
    code += `${indent}${fieldAssign} = _decode_text(_str_bytes, "${pyEncoding}")\n`;
  }
  return code;
}

function generateBytesDecode(field: any, fieldAssign: string, resultPath: string, indent: string, endianness: string): string {
  let code = '';
  const kind = field.kind;

  if (kind === "fixed" && field.length !== undefined) {
    code += `${indent}${fieldAssign} = list(decoder.read_bytes_slice(${field.length}))\n`;
  } else if (kind === "length_prefixed") {
    const lengthType = pyLengthPrefixType(field);
    code += generateLengthPrefixDecode(lengthType, '_bytes_len', indent, endianness);
    code += `${indent}${fieldAssign} = list(decoder.read_bytes_slice(_bytes_len))\n`;
  } else if (kind === "field_referenced" && field.length_field) {
    code += `${indent}_bytes_len = ${pyFieldAccessWithRootFallback(field.length_field)}\n`;
    code += `${indent}${fieldAssign} = list(decoder.read_bytes_slice(_bytes_len))\n`;
  } else if (field.length !== undefined) {
    code += `${indent}${fieldAssign} = list(decoder.read_bytes_slice(${field.length}))\n`;
  } else if (field.length_field) {
    code += `${indent}_bytes_len = ${pyFieldAccessWithRootFallback(field.length_field)}\n`;
    code += `${indent}${fieldAssign} = list(decoder.read_bytes_slice(_bytes_len))\n`;
  } else {
    code += `${indent}_remaining = decoder.remaining_bytes\n`;
    code += `${indent}${fieldAssign} = list(decoder.read_bytes_slice(_remaining))\n`;
  }
  return code;
}

function generateLengthPrefixDecode(prefixType: string, varName: string, indent: string, endianness: string): string {
  switch (prefixType) {
    case "uint8":
      return `${indent}${varName} = decoder.read_uint8()\n`;
    case "uint16":
      return `${indent}${varName} = decoder.read_uint16(${pyEndianness(endianness)})\n`;
    case "uint32":
      return `${indent}${varName} = decoder.read_uint32(${pyEndianness(endianness)})\n`;
    case "uint64":
      return `${indent}${varName} = decoder.read_uint64(${pyEndianness(endianness)})\n`;
    case "varlength":
    case "varlength_der":
      return `${indent}${varName} = decoder.read_varlength_der()\n`;
    case "varlength_leb128":
      return `${indent}${varName} = decoder.read_varlength_leb128()\n`;
    case "varlength_leb128_canonical":
      return `${indent}${varName} = decoder.read_varlength_leb128_canonical()\n`;
    case "varlength_ebml":
      return `${indent}${varName} = decoder.read_varlength_ebml()\n`;
    case "varlength_vlq":
      return `${indent}${varName} = decoder.read_varlength_vlq()\n`;
    default:
      return `${indent}${varName} = decoder.read_uint8()\n`;
  }
}

function generateArrayDecode(field: any, fieldAssign: string, resultPath: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';
  const items = field.items;
  const kind = field.kind;

  // Use unique variable names to avoid collisions in nested arrays
  const uid = _varCounter++;
  const lenVar = `_arr_len_${uid}`;
  const countVar = `_arr_count_${uid}`;
  const iVar = `_i_${uid}`;
  const itemVar = `_arr_item_${uid}`;

  // Delta transform: loop-local running accumulator. Each wire value is a delta;
  // the decoded element is the running sum (absolute). The validator restricts
  // delta to numeric/varlength items, so it never reaches the nested-array path.
  const isDeltaTransform = field.transform === "delta";
  const deltaRunVar = `_delta_run_${uid}`;
  const deltaArg = isDeltaTransform ? deltaRunVar : undefined;
  if (isDeltaTransform) {
    code += `${indent}${deltaRunVar} = 0\n`;
  }

  // Items that may take no input: no count or terminator bounds how many follow.
  // (A byte_length_prefixed array checks this in its frame.)
  const minItemBits = minArrayItemBits(field, schema);
  const guardsProgress = minItemBits === 0 && kind !== "fixed" && kind !== "byte_length_prefixed";
  const cursorVar = `_arr_cursor_${uid}`;
  if (guardsProgress) {
    code += `${indent}${cursorVar} = -1\n`;
  }
  const itemCode = (guardsProgress ? `${indent}    ${cursorVar} = decoder.next_item(${cursorVar})\n` : '')
    + generateArrayItemDecode(items, fieldAssign, itemVar, indent + '    ', endianness, schema, bitOrder, deltaArg);

  if (kind === "fixed" && field.length !== undefined) {
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}for ${iVar} in range(${field.length}):\n`;
    code += itemCode;
  } else if (kind === "length_prefixed") {
    const lengthType = pyLengthPrefixType(field);
    code += generateLengthPrefixDecode(lengthType, lenVar, indent, endianness);
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}for ${iVar} in range(decoder.check_item_count(${lenVar}, ${minItemBits})):\n`;
    code += itemCode;
  } else if (kind === "field_referenced" && field.length_field) {
    code += `${indent}${countVar} = ${pyFieldAccessWithRootFallback(field.length_field)}\n`;
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}for ${iVar} in range(decoder.check_item_count(${countVar}, ${minItemBits})):\n`;
    code += itemCode;
  } else if (kind === "computed_count") {
    const countExpr = field.count_expr;
    const countField = field.count_field || field.length_field;
    if (countExpr) {
      const intDivExpr = countExpr.replace(/(?<!\/)\/(?!\/)/g, '//');
      const pyExpr = intDivExpr.replace(/\b([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\b/g, (match: string) => {
        if (/^\d/.test(match)) return match;
        if (['and', 'or', 'not', 'True', 'False', 'None'].includes(match)) return match;
        const parts = match.split('.');
        return `${resultPath}${parts.map((p: string) => `[${JSON.stringify(p)}]`).join('')}`;
      });
      code += `${indent}${countVar} = ${pyExpr}\n`;
    } else if (countField) {
      code += `${indent}${countVar} = ${pyFieldAccessWithRootFallback(countField)}\n`;
    } else {
      code += `${indent}${countVar} = 0  # computed_count without field reference\n`;
    }
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}for ${iVar} in range(decoder.check_item_count(${countVar}, ${minItemBits})):\n`;
    code += itemCode;
  } else if (kind === "packed_count") {
    // Thrift packed collection header: high nibble is the count (low nibble is
    // the element type tag, ignored on decode); 0xF high nibble escapes to a
    // following unsigned LEB128 count.
    const headerVar = `_packed_hdr_${uid}`;
    code += `${indent}${headerVar} = decoder.read_uint8()\n`;
    code += `${indent}${countVar} = (${headerVar} >> 4) & 0x0F\n`;
    code += `${indent}if ${countVar} == 0x0F:\n`;
    code += `${indent}    ${countVar} = decoder.read_varlength_leb128()\n`;
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}for ${iVar} in range(decoder.check_item_count(${countVar}, ${minItemBits})):\n`;
    code += itemCode;
  } else if (kind === "length_prefixed_items") {
    const lengthType = pyLengthPrefixType(field);
    const itemLengthType = field.item_length_type || "uint32";
    code += generateLengthPrefixDecode(lengthType, lenVar, indent, endianness);
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}for ${iVar} in range(decoder.check_item_count(${lenVar}, ${minItemBits})):\n`;
    const itemByteLenVar = `_item_byte_len_${uid}`;
    code += generateLengthPrefixDecode(itemLengthType, itemByteLenVar, indent + '    ', endianness);
    code += itemCode;
  } else if (kind === "byte_length_prefixed") {
    const lengthType = pyLengthPrefixType(field);
    const byteLenVar = `_arr_byte_len_${uid}`;
    const frameVar = `_arr_frame_${uid}`;
    code += generateLengthPrefixDecode(lengthType, byteLenVar, indent, endianness);
    code += `${indent}${frameVar} = decoder.enter_frame(${byteLenVar})\n`;
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}while decoder.next_in_frame(${frameVar}):\n`;
    code += itemCode;
    code += `${indent}decoder.leave_frame(${frameVar})\n`;
  } else if (kind === "variant_terminated") {
    const terminalVariants = field.terminal_variants || [];
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}while True:\n`;
    code += itemCode;
    if (terminalVariants.length > 0) {
      const checks = terminalVariants.map((v: string) => `${fieldAssign}[-1].get("type") == "${v}"`).join(' or ');
      code += `${indent}    if ${checks}:\n`;
      code += `${indent}        break\n`;
    } else {
      code += `${indent}    break  # no terminal variants specified\n`;
    }
  } else if (kind === "signature_terminated") {
    // Peek the typed terminator at the current position; stop when it
    // matches. Mirrors the TS generator: `terminator_value` /
    // `terminator_type` (+ optional `terminator_endianness`) describe the
    // sentinel; the array's own bytes are followed by a *sibling* field
    // that consumes the sentinel itself, so we don't read it here.
    const terminatorValue = (field as any).terminator_value;
    const terminatorType = (field as any).terminator_type;
    const terminatorEndianness = (field as any).terminator_endianness || endianness;
    if (terminatorValue === undefined || terminatorType === undefined) {
      throw new Error(
        `signature_terminated array '${field.name}' requires terminator_value and terminator_type`
      );
    }
    const peekArgs = terminatorType === "uint8" ? "" : `"${terminatorEndianness}"`;
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}while True:\n`;
    code += `${indent}    # Peek the typed terminator without consuming it.\n`;
    code += `${indent}    if not decoder.has_more():\n`;
    code += `${indent}        break\n`;
    code += `${indent}    if decoder.peek_${terminatorType}(${peekArgs}) == ${terminatorValue}:\n`;
    code += `${indent}        break\n`;
    code += itemCode;
  } else if (kind === "null_terminated") {
    const terminator = field.terminator !== undefined ? field.terminator : 0;
    const terminalVariants: string[] = field.terminal_variants || [];
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}while True:\n`;
    code += `${indent}    if not decoder.has_more():\n`;
    code += `${indent}        break\n`;
    code += `${indent}    if decoder.peek_uint8() == ${terminator}:\n`;
    code += `${indent}        decoder.read_uint8()  # consume terminator\n`;
    code += `${indent}        break\n`;
    code += itemCode;
    if (terminalVariants.length > 0) {
      const variantList = terminalVariants.map(v => `"${v}"`).join(", ") + (terminalVariants.length === 1 ? "," : "");
      code += `${indent}    # terminal_variants: stop after reading one of ${terminalVariants.join('/')}\n`;
      code += `${indent}    if isinstance(${fieldAssign}[-1], dict) and ${fieldAssign}[-1].get("type") in (${variantList}):\n`;
      code += `${indent}        break\n`;
    }
  } else if (kind === "eof_terminated") {
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}while decoder.has_more():\n`;
    code += itemCode;
  } else if (field.length !== undefined) {
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}for ${iVar} in range(${field.length}):\n`;
    code += itemCode;
  } else if (field.length_field) {
    code += `${indent}${countVar} = ${pyFieldAccessWithRootFallback(field.length_field)}\n`;
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}for ${iVar} in range(decoder.check_item_count(${countVar}, ${minItemBits})):\n`;
    code += itemCode;
  } else {
    code += `${indent}${fieldAssign} = []\n`;
    code += `${indent}while decoder.has_more():\n`;
    code += itemCode;
  }

  return code;
}

/**
 * Reduce an integer expression to the range of a `transform: "delta"` item, 64
 * bits for a varlength. Differences wrap around as they do in the other targets,
 * and Python integers do not do so by themselves.
 */
function wrapToItem(item: any, expr: string): string {
  const signed = item.type === "varlength" ? isSignedVarlengthEncoding(item.encoding) : item.type.startsWith("int");
  const bits = item.type === "varlength" ? 64 : Number(item.type.match(/\d+$/)[0]);
  const mask = `0x${((1n << BigInt(bits)) - 1n).toString(16)}`;
  if (!signed) return `(${expr}) & ${mask}`;
  const half = `0x${(1n << BigInt(bits - 1)).toString(16)}`;
  return `((${expr} + ${half}) & ${mask}) - ${half}`;
}

function generateArrayItemDecode(items: any, arrayVar: string, itemVar: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string, deltaRunVar?: string): string {
  let code = '';

  // For delta arrays the decoded value is a delta; reconstruct the absolute via
  // the running accumulator, then append the absolute.
  const appendValue = (v: string) => {
    if (deltaRunVar) {
      code += `${indent}${deltaRunVar} = ${wrapToItem(items, `${deltaRunVar} + ${v}`)}\n`;
      code += `${indent}${arrayVar}.append(${deltaRunVar})\n`;
    } else {
      code += `${indent}${arrayVar}.append(${v})\n`;
    }
  };

  if (items && typeof items === 'object' && items.type) {
    const itemField = { ...items, name: undefined };
    code += generateFieldDecode(itemField, itemVar, indent, endianness, schema, bitOrder);
    appendValue(itemVar);
  } else if (typeof items === 'string') {
    code += generateFieldDecode({ type: items, name: undefined }, itemVar, indent, endianness, schema, bitOrder);
    appendValue(itemVar);
  }

  return code;
}

function generateBitfieldDecode(field: any, fieldAssign: string, indent: string, bitOrder: string): string {
  let code = '';
  code += `${indent}${fieldAssign} = {}\n`;
  for (const subfield of (field.fields || [])) {
    code += `${indent}${fieldAssign}["${subfield.name}"] = decoder.read_bits(${subfield.size || 1})\n`;
  }
  return code;
}

function generateDiscriminatedUnionDecode(field: any, fieldAssign: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string, resultPath?: string): string {
  let code = '';
  const variants = field.variants || [];

  // With a byte_budget the union, a peeked discriminator included, is decoded
  // from exactly that many bytes, consumed whether or not it uses them all.
  const budget = field.byte_budget?.field;
  const dec = budget ? "_budget_region" : "decoder";
  if (budget) {
    code += `${indent}${dec} = SeekableBitStreamDecoder(decoder.read_bytes_slice(${pyFieldAccessWithRootFallback(budget)}), "${bitOrder}")\n`;
    code += `${indent}decoder.enter_region(${dec})\n`;
  }

  // Read discriminator
  if (field.discriminator?.type) {
    const discType = field.discriminator.type;
    const e = field.discriminator.endianness || endianness;
    switch (discType) {
      case "uint8":
        code += `${indent}_disc_val = decoder.read_uint8()\n`;
        break;
      case "uint16":
        code += `${indent}_disc_val = decoder.read_uint16(${pyEndianness(e)})\n`;
        break;
      case "uint32":
        code += `${indent}_disc_val = decoder.read_uint32(${pyEndianness(e)})\n`;
        break;
    }
  } else if (field.discriminator?.peek) {
    const peekType = field.discriminator.peek;
    const e = field.discriminator.endianness || endianness;
    switch (peekType) {
      case "uint8":
        code += `${indent}_disc_val = ${dec}.peek_uint8()\n`;
        break;
      case "uint16":
        code += `${indent}_disc_val = ${dec}.peek_uint16(${pyEndianness(e)})\n`;
        break;
      case "uint32":
        code += `${indent}_disc_val = ${dec}.peek_uint32(${pyEndianness(e)})\n`;
        break;
    }
  } else if (field.discriminator?.field) {
    // Discriminator references a previously decoded field
    const discField = field.discriminator.field;
    const rp = resultPath || 'result';
    code += `${indent}_disc_val = ${pyFieldAccessWithRootFallback(discField)}\n`;
  }

  // Check if variants use `when` conditions or `value` matching
  const usesWhen = variants.some((v: any) => v.when);

  if (usesWhen) {
    // When-based matching: convert `when` expressions to Python
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i];
      const cond = i === 0 ? 'if' : 'elif';
      if (variant.when) {
        // Convert "value === 0xFF" style to Python
        let pyWhen = variant.when
          .replace(/\bvalue\b/g, '_disc_val')
          .replace(/===/g, '==')
          .replace(/!==/g, '!=')
          .replace(/&&/g, ' and ')
          .replace(/\|\|/g, ' or ');
        code += `${indent}${cond} ${pyWhen}:\n`;
      } else {
        code += `${indent}${cond} True:\n`;
      }
      code += `${indent}    ${fieldAssign} = {"type": "${variant.type}", "value": decode_${toSnakeCase(variant.type)}(${dec}, _root)}\n`;
    }
  } else {
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i];
      const discValue = variant.value !== undefined ? variant.value : i;
      const cond = i === 0 ? 'if' : 'elif';
      code += `${indent}${cond} _disc_val == ${discValue}:\n`;
      code += `${indent}    ${fieldAssign} = {"type": "${variant.type}", "value": decode_${toSnakeCase(variant.type)}(${dec}, _root)}\n`;
    }
  }
  if (!usesWhen || variants.every((v: any) => v.when)) {
    code += `${indent}else:\n`;
    code += `${indent}    raise BinSchemaError(ErrorCode.INVALID_VARIANT, f"Unknown discriminator value: {_disc_val}")\n`;
  }
  if (budget) {
    code += `${indent}decoder.leave_region(${dec})\n`;
  }

  return code;
}

function generateChoiceDecode(field: any, fieldAssign: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';
  const choices = field.choices || [];

  // Find discriminator by looking at first field's const in each choice type
  let discriminatorType = "uint8";
  let discriminatorEndianness = endianness;

  for (const choice of choices) {
    if (schema.types[choice.type] && 'sequence' in schema.types[choice.type]) {
      const firstField = (schema.types[choice.type] as any).sequence[0];
      if (firstField && firstField.const !== undefined) {
        discriminatorType = firstField.type;
        discriminatorEndianness = firstField.endianness || endianness;
        break;
      }
    }
  }

  // Peek at discriminator
  switch (discriminatorType) {
    case "uint8":
      code += `${indent}_choice_disc = decoder.peek_uint8()\n`;
      break;
    case "uint16":
      code += `${indent}_choice_disc = decoder.peek_uint16(${pyEndianness(discriminatorEndianness)})\n`;
      break;
    case "uint32":
      code += `${indent}_choice_disc = decoder.peek_uint32(${pyEndianness(discriminatorEndianness)})\n`;
      break;
  }

  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i];
    const cond = i === 0 ? 'if' : 'elif';

    // Find the const value for this choice
    let constValue: any = i;
    if (schema.types[choice.type] && 'sequence' in schema.types[choice.type]) {
      const firstField = (schema.types[choice.type] as any).sequence[0];
      if (firstField && firstField.const !== undefined) {
        constValue = firstField.const;
      }
    }

    code += `${indent}${cond} _choice_disc == ${constValue}:\n`;
    code += `${indent}    _choice_result = decode_${toSnakeCase(choice.type)}(decoder, _root)\n`;
    code += `${indent}    _choice_result["type"] = "${choice.type}"\n`;
    code += `${indent}    ${fieldAssign} = _choice_result\n`;
  }

  code += `${indent}else:\n`;
  code += `${indent}    raise BinSchemaError(ErrorCode.INVALID_VARIANT, f"Unknown choice discriminator: {_choice_disc}")\n`;

  return code;
}

function generateOptionalDecode(field: any, fieldAssign: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';
  const presenceType = field.presence_type || "uint8";
  const valueType = field.value_type;

  // Read presence marker
  switch (presenceType) {
    case "bit":
      code += `${indent}_present = decoder.read_bits(1) != 0\n`;
      break;
    default:
      code += `${indent}_present = decoder.read_uint8() != 0\n`;
  }

  code += `${indent}if _present:\n`;
  if (typeof valueType === 'string') {
    code += generateFieldDecode({ type: valueType, name: undefined }, fieldAssign, indent + '    ', endianness, schema, bitOrder);
  } else {
    code += generateFieldDecode({ ...valueType, name: undefined }, fieldAssign, indent + '    ', endianness, schema, bitOrder);
  }
  code += `${indent}else:\n`;
  code += `${indent}    pass  # Field not present - omit from result\n`;

  return code;
}

function generateTypeRefDecode(field: any, fieldAssign: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';
  const typeDef = schema.types[field.type];

  // Primitive type fast-path: when field.type is a primitive (uint8/uint16/...),
  // typeDef is undefined — emit a direct decoder.read_* call.
  if (!typeDef) {
    const e = field.endianness || endianness;
    const ee = pyEndianness(e);
    switch (field.type) {
      case "bool":    return `${indent}${fieldAssign} = decoder.read_uint8() != 0\n`;
      case "uint8":   return `${indent}${fieldAssign} = decoder.read_uint8()\n`;
      case "uint16":  return `${indent}${fieldAssign} = decoder.read_uint16(${ee})\n`;
      case "uint32":  return `${indent}${fieldAssign} = decoder.read_uint32(${ee})\n`;
      case "uint64":  return `${indent}${fieldAssign} = decoder.read_uint64(${ee})\n`;
      case "int8":    return `${indent}${fieldAssign} = decoder.read_int8()\n`;
      case "int16":   return `${indent}${fieldAssign} = decoder.read_int16(${ee})\n`;
      case "int32":   return `${indent}${fieldAssign} = decoder.read_int32(${ee})\n`;
      case "int64":   return `${indent}${fieldAssign} = decoder.read_int64(${ee})\n`;
      case "float32": return `${indent}${fieldAssign} = decoder.read_float32(${ee})\n`;
      case "float64": return `${indent}${fieldAssign} = decoder.read_float64(${ee})\n`;
    }
    throw new Error(`Python generator: unknown type reference '${field.type}' on field '${field.name}'`);
  }

  if (isEnumType(typeDef)) {
    const repr = (typeDef as any).repr;
    const e = field.endianness || endianness;
    switch (repr) {
      case "uint8":
        code += `${indent}${fieldAssign} = decoder.read_uint8()\n`;
        break;
      case "uint16":
        code += `${indent}${fieldAssign} = decoder.read_uint16(${pyEndianness(e)})\n`;
        break;
      case "uint32":
        code += `${indent}${fieldAssign} = decoder.read_uint32(${pyEndianness(e)})\n`;
        break;
    }
  } else if ('sequence' in typeDef || nestingTypes(schema).has(field.type)) {
    code += `${indent}${fieldAssign} = decode_${toSnakeCase(field.type)}(decoder, _root)\n`;
  } else if ((typeDef as any).type === 'string') {
    code += generateStringDecode(typeDef as any, fieldAssign, '', indent, endianness);
  } else if ((typeDef as any).type === 'varlength') {
    code += generateVarlengthDecode(typeDef as any, fieldAssign, indent);
  } else if ((typeDef as any).type === 'array') {
    code += generateArrayDecode(typeDef as any, fieldAssign, '', indent, endianness, schema, bitOrder);
  } else if ((typeDef as any).type === 'discriminated_union') {
    // Discriminated union - inline decode
    code += generateDiscriminatedUnionDecode(typeDef as any, fieldAssign, indent, endianness, schema, bitOrder, '');
  } else if ((typeDef as any).type === 'choice') {
    code += generateChoiceDecode(typeDef as any, fieldAssign, indent, endianness, schema, bitOrder);
  } else if (typeof (typeDef as any).type === 'string' && schema.types[(typeDef as any).type]) {
    // Alias: typeDef is { type: "OtherType" } - recurse with target type
    code += generateTypeRefDecode({ ...field, type: (typeDef as any).type }, fieldAssign, indent, endianness, schema, bitOrder);
  } else {
    throw new Error(`Python generator: unsupported type reference decode for '${field.type}' on field '${field.name}'`);
  }

  return code;
}

/**
 * Generate the complete Python module for a schema
 */
export function generatePython(
  schemaInput: BinarySchema,
  typeName: string,
  options?: PythonGeneratorOptions
): GeneratedPythonCode {
  const schema = monomorphizeTemplates(schemaInput);
  const runtimeModule = options?.runtimeModule || "binschema_runtime";

  if (!schema.types[typeName]) {
    throw new Error(`Type ${typeName} not found in schema`);
  }

  const defaultEndianness = schema.config?.endianness || "big_endian";
  const defaultBitOrder = schema.config?.bit_order || "msb_first";

  const lines: string[] = [];

  // Module header
  lines.push(`"""Generated by BinSchema - do not edit manually"""`);
  lines.push(``);
  lines.push(`from __future__ import annotations`);
  lines.push(`from typing import Any`);
  lines.push(`import math`);
  lines.push(`import struct`);
  const codecImport = schemaUsesCompression(schema) ? ", resolve_codec, decompress_region" : "";
  lines.push(`from ${runtimeModule} import BitStreamEncoder, BitStreamDecoder, SeekableBitStreamDecoder, compute_crc32, _resolve_deferred_patches, BinSchemaError, ErrorCode, _decode_text${codecImport}`);
  lines.push(``);
  lines.push(``);

  // Generate code for each type
  for (const [name, typeDef] of Object.entries(schema.types)) {
    if (name.includes('<')) continue; // Skip generic templates

    if ('sequence' in typeDef) {
      // Composite type
      lines.push(...generateStructCode(name, typeDef, schema, defaultEndianness, defaultBitOrder));
    } else if (isEnumType(typeDef)) {
      lines.push(...generateEnumCode(name, typeDef as any, defaultEndianness));
    } else if ((typeDef as any).type === 'discriminated_union') {
      lines.push(...generateDiscriminatedUnionCode(name, typeDef as any, schema, defaultEndianness, defaultBitOrder));
    } else if ((typeDef as any).type === 'string') {
      lines.push(...generateStringTypeCode(name, typeDef as any, defaultEndianness));
    } else if ((typeDef as any).type === 'array') {
      lines.push(...generateArrayTypeCode(name, typeDef as any, schema, defaultEndianness, defaultBitOrder));
    } else if ((typeDef as any).type === 'back_reference') {
      lines.push(...generateBackReferenceTypeCode(name, typeDef as any, schema, defaultEndianness, defaultBitOrder));
    }
    lines.push(``);
    lines.push(``);
  }

  return {
    code: lines.join("\n"),
    typeName,
  };
}

/**
 * Generate encoder class and decode function for a struct type
 */
function generateStructCode(name: string, typeDef: any, schema: BinarySchema, endianness: string, bitOrder: string): string[] {
  _varCounter = 0; // Reset counter for each struct
  const lines: string[] = [];
  const className = toPascalCase(name);
  const fields = typeDef.sequence || [];

  // Encoder class
  lines.push(`class ${className}Encoder(BitStreamEncoder):`);
  lines.push(`    def __init__(self):`);
  lines.push(`        super().__init__("${bitOrder}")`);
  lines.push(``);
  const needsCtx = schemaNeedsEncodeContext(schema);
  lines.push(`    def encode(self, value: dict[str, Any], _parent_value: dict[str, Any] | None = None, _ctx: dict | None = None) -> bytes:`);
  lines.push(`        encoder = BitStreamEncoder("${bitOrder}")`);
  if (needsCtx) {
    lines.push(`        if _ctx is None:`);
    lines.push(`            _ctx = {"parents": [], "array_offsets": {}, "array_iterations": {}, "deferred_patches": [], "field_offset_stacks": []}`);
    lines.push(`        if "field_offset_stacks" not in _ctx:`);
    lines.push(`            _ctx["field_offset_stacks"] = []`);
    lines.push(`        _ctx["parents"].append(value)`);
    lines.push(`        _ctx["field_offset_stacks"].append({})`);
    lines.push(`        _self_variant_type = "${className}"`);
  }

  // Validate: error if user provides computed fields
  const computedFields = fields.filter((f: any) => f.computed);
  if (computedFields.length > 0) {
    for (const cf of computedFields) {
      lines.push(`        if "${cf.name}" in value:`);
      lines.push(`            raise ValueError("Field '${cf.name}' is computed and cannot be set manually")`);
    }
  }

  // Check for from_after_field - these need content-first encoding
  const fromAfterFields = fields.filter((f: any) => f.computed?.type === "length_of" && f.computed.from_after_field);

  // Track which fields are consumed by from_after_field content-first encoding
  const consumedByFromAfter = new Set<string>();
  for (const faf of fromAfterFields) {
    const fromAfterIdx = fields.findIndex((f: any) => f.name === faf.computed.from_after_field);
    if (fromAfterIdx >= 0) {
      for (let i = fromAfterIdx + 1; i < fields.length; i++) {
        const f = fields[i] as any;
        if (f.name && f.name !== faf.name) {
          consumedByFromAfter.add(f.name);
        }
      }
    }
  }

  // Collect position_of and crc32_of fields for back-patching
  const positionOfFields = fields.filter((f: any) => f.computed?.type === "position_of");
  const crc32OfFields = fields.filter((f: any) => f.computed?.type === "crc32_of");
  const needsFieldTracking = positionOfFields.length > 0 || crc32OfFields.length > 0;

  // Stateful accumulator for field_id_delta computed fields (Thrift-style field-id
  // deltas). One per struct, advances only for fields actually emitted.
  if (fields.some((f: any) => f.computed?.type === "field_id_delta")) {
    lines.push(`        __field_id_acc = 0`);
  }

  // Placeholders of fields that may be left out, for the back-patches below
  for (const f of [...positionOfFields, ...crc32OfFields] as any[]) {
    if (f.conditional) lines.push(`        _${f.computed.type === "position_of" ? "pos" : "crc_pos"}_${f.name} = None`);
  }

  // Generate encoding for each field
  for (const field of fields) {
    const fieldAny = field as any;

    // Skip fields consumed by from_after_field (they'll be encoded in content-first block)
    if (consumedByFromAfter.has(fieldAny.name)) continue;

    // Track field byte offsets for position_of / crc32_of back-patching
    if (needsFieldTracking && fieldAny.name) {
      lines.push(`        _field_offset_${fieldAny.name} = encoder.byte_offset`);
    }
    // Record this field's start offset in the parents' field-extents dict so
    // children can resolve `../<fieldname>` parent-ref position_of / crc32_of
    // via deferred patches. End offset is recorded after the field is written.
    if (needsCtx && fieldAny.name) {
      lines.push(`        _ctx["field_offset_stacks"][-1]["${fieldAny.name}"] = {"start": encoder.byte_offset}`);
    }

    // Handle from_after_field length computed fields specially
    if (fieldAny.computed?.type === "length_of" && fieldAny.computed.from_after_field) {
      lines.push(...generateFromAfterFieldEncode(fieldAny, fields, schema, endianness, bitOrder, 'encoder', '        '));
      continue;
    }

    lines.push(generateFieldEncode(field, 'value', '        ', endianness, schema, bitOrder, fields));
    // Update end offset post-write so crc32_of ../<fieldname> can range over it.
    if (needsCtx && fieldAny.name) {
      lines.push(`        _ctx["field_offset_stacks"][-1]["${fieldAny.name}"]["end"] = encoder.byte_offset`);
    }
  }

  // Mark end of encoding for field offset tracking
  if (needsFieldTracking) {
    lines.push(`        _field_offset__end = encoder.byte_offset`);
  }

  // A conditional field has a placeholder only when its condition held
  const placeholderOf = (f: any) => `_${f.computed.type === "position_of" ? "pos" : "crc_pos"}_${f.name}`;
  const pushPatch = (f: any, patch: string[]) => {
    if (patch.length === 0 || !f.conditional) {
      lines.push(...patch);
      return;
    }
    lines.push(`        if ${placeholderOf(f)} is not None:`);
    lines.push(...patch.flatMap((chunk) => chunk.split("\n")).filter((line) => line !== "").map((line) => `    ${line}`));
  };

  // Back-patch position_of fields
  const positionPatch = (pf: any): string[] => {
    const lines: string[] = [];
    const pfAny = pf as any;
    const target = pfAny.computed.target;
    const e = pfAny.endianness || endianness;
    const alignment = pfAny.computed.alignment || 1;

    // Check for selector-style targets: ../arr[first<T>] / ../arr[last<T>] /
    // ../arr[corresponding<T>] — these resolve against _ctx["array_offsets"]
    // which the parent encoder populated as it walked the named array.
    const flInfo = parseFirstLastTarget(target);
    const corrInfo = parseCorrespondingTarget(target);

    // corresponding<T> is handled synchronously inline (no _pos_<name> var),
    // so don't try to register a deferred patch for it here.
    if (corrInfo) return lines;
    if (flInfo) {
      // first<T>/last<T> targets may reference array items not yet encoded
      // (forward reference). Defer the patch — record the placeholder's local
      // offset along with the target spec. A wrapper around every sub-encoder
      // call re-bases the offset to absolute in the outer buffer. At the end
      // of every struct encode, we try to resolve all deferred patches
      // against the current _ctx["array_offsets"]; the outermost encoder,
      // with the fullest data, resolves the rest.
      lines.push(`        # Defer position_of ${target} (selector resolved later)`);
      const patchEntry: any = {
        local_offset: `_pos_${pfAny.name}`,
        patch_type: pfAny.type,
        endianness: e,
        alignment,
        target_spec: target,
      };
      lines.push(`        _ctx["deferred_patches"].append({` +
        `"local_offset": _pos_${pfAny.name}, ` +
        `"patch_type": "${pfAny.type}", ` +
        `"endianness": "${e}", ` +
        `"alignment": ${alignment}, ` +
        `"owner_encoder": encoder, ` +
        `"target_spec": ${JSON.stringify(target)}` +
        `})`);
      return lines;
    }

    // Plain ../field parent ref (no selector): try ctx.parents for the parent's
    // own field offsets. We don't track per-field offsets cross-struct yet, so
    // this falls back to skipping.
    if (target.includes('/')) return lines;

    lines.push(`        # Back-patch position_of ${target}`);
    if (alignment > 1) {
      lines.push(`        _target_pos = _field_offset_${target}`);
      lines.push(`        _target_pos = _target_pos + (${alignment} - (_target_pos % ${alignment})) % ${alignment}`);
    } else {
      lines.push(`        _target_pos = _field_offset_${target}`);
    }
    lines.push(generatePatchCall(pfAny.type, `_pos_${pfAny.name}`, '_target_pos', '        ', e));
    return lines;
  };
  for (const pf of positionOfFields) pushPatch(pf, positionPatch(pf));

  // Back-patch crc32_of fields
  const crc32Patch = (cf: any): string[] => {
    const lines: string[] = [];
    const cfAny = cf as any;
    const target = cfAny.computed.target;
    const e = cfAny.endianness || endianness;

    // Skip parent references (../field) - these can't be back-patched within this encoder
    if (target.includes('/')) return lines;

    // Find the field after target to know where target bytes end
    const targetIdx = fields.findIndex((f: any) => f.name === target);
    const nextFieldWithName = fields.slice(targetIdx + 1).find((f: any) => (f as any).name);

    lines.push(`        # Back-patch crc32_of ${target}`);
    lines.push(`        _crc_start = _field_offset_${target}`);
    if (nextFieldWithName) {
      lines.push(`        _crc_end = _field_offset_${(nextFieldWithName as any).name}`);
    } else {
      lines.push(`        _crc_end = encoder.byte_offset`);
    }
    lines.push(`        _crc_data = bytes(encoder._bytes[_crc_start:_crc_end])`);
    lines.push(`        _crc_val = compute_crc32(_crc_data)`);
    lines.push(generatePatchCall(cfAny.type, `_crc_pos_${cfAny.name}`, '_crc_val', '        ', e));
    return lines;
  };
  for (const cf of crc32OfFields) pushPatch(cf, crc32Patch(cf));

  if (needsCtx) {
    // Try to resolve any deferred selector-target position_of patches. Pending
    // patches that can't yet be resolved (forward refs whose target array
    // hasn't been encoded yet) propagate up; the outermost encoder finishes.
    lines.push(`        _ctx["deferred_patches"] = _resolve_deferred_patches(encoder, _ctx["deferred_patches"], _ctx["array_offsets"], _ctx["array_iterations"])`);
    lines.push(`        _ctx["parents"].pop()`);
    lines.push(`        _ctx["field_offset_stacks"].pop()`);
  }
  lines.push(`        return encoder.finish()`);
  lines.push(``);

  // Decode function
  // Optional _root parameter lets nested instance fields resolve "_root.X"
  // paths to the top-level decoded result. When called from a top-level
  // decoder, _root defaults to the result of this very call.
  const instances = (typeDef.instances || []) as any[];
  const hasInstances = instances.length > 0;

  lines.push(``);
  lines.push(`def decode_${toSnakeCase(name)}(decoder: BitStreamDecoder, _root: dict[str, Any] | None = None) -> dict[str, Any]:`);
  const bodyStart = lines.length;
  lines.push(`    result: dict[str, Any] = {}`);
  // If we're the top of a decode (no _root passed), make `result` itself the
  // root. Subsequent field lookups can fall back to _root when a referenced
  // field doesn't live in the local scope.
  lines.push(`    if _root is None:`);
  lines.push(`        _root = result`);

  // Stateful accumulator for field_id_delta computed fields (mirrors encode).
  if (fields.some((f: any) => f.computed?.type === "field_id_delta")) {
    lines.push(`    __field_id_acc = 0`);
  }

  for (const field of fields) {
    lines.push(generateFieldDecode(field, 'result', '    ', endianness, schema, bitOrder));
  }

  // Decode instance (random-access) fields
  if (hasInstances) {
    lines.push(`    # Decode instance fields (position-based, random access)`);
    lines.push(`    _saved_pos = decoder.position`);
    lines.push(`    _saved_view = decoder.view_input()`);
    for (const inst of instances) {
      lines.push(...generateInstanceDecode(inst, schema, '    '));
    }
    lines.push(`    decoder.seek(_saved_pos)`);
    lines.push(`    decoder.restore_view(_saved_view)`);
  }

  lines.push(`    return result`);
  guardNesting(lines, bodyStart, name, schema);

  // Top-level decode (from bytes)
  lines.push(``);
  lines.push(`class ${className}Decoder(SeekableBitStreamDecoder):`);
  lines.push(`    def __init__(self, data: bytes | bytearray | list[int]):`);
  lines.push(`        super().__init__(data, "${bitOrder}")`);
  lines.push(``);
  lines.push(`    def decode(self) -> dict[str, Any]:`);
  lines.push(`        return decode_${toSnakeCase(name)}(self)`);

  return lines;
}

/**
 * Generate Python code that decodes a single instance (random-access lazy field)
 * after the sequence has been decoded. Seeks the decoder to the resolved
 * position, optionally validates alignment, decodes the typed payload, and
 * stores it under result[instance.name].
 *
 * The schema instance shape:
 *   { name, type, position: number | string, alignment?: number, description? }
 *
 * `position` may be:
 *   - a literal number (positive = absolute, negative = from EOF)
 *   - a field name reachable from `result` ("data_offset", "header.offset")
 *   - a "_root."-prefixed path resolved against `_root`
 */
function generateInstanceDecode(inst: any, schema: BinarySchema, indent: string): string[] {
  const lines: string[] = [];
  const name = inst.name;
  const position = inst.position;
  const alignment = inst.alignment;
  const instType = inst.type;

  // 1. Resolve position into a local _pos variable
  if (typeof position === 'number') {
    if (position < 0) {
      lines.push(`${indent}_pos = len(decoder._bytes) + (${position})`);
    } else {
      lines.push(`${indent}_pos = ${position}`);
    }
  } else if (typeof position === 'string') {
    lines.push(`${indent}_pos = ${pyPositionPath(position)}`);
    lines.push(`${indent}if not isinstance(_pos, int):`);
    lines.push(`${indent}    raise RuntimeError(f"Instance '${name}' position field '${position}' is not numeric (got {type(_pos).__name__})")`);
  } else {
    throw new Error(`Unsupported instance position type for '${name}': ${JSON.stringify(position)}`);
  }

  // 2. Alignment validation
  if (alignment && alignment > 1) {
    lines.push(`${indent}if _pos % ${alignment} != 0:`);
    lines.push(`${indent}    raise RuntimeError(f"Instance '${name}' position {_pos} not aligned to ${alignment} bytes")`);
  }

  // 3. Seek and decode
  lines.push(`${indent}decoder.seek(_pos)`);

  if (typeof instType === 'string') {
    // Resolve alias chain in case instType is a wrapper around a primitive.
    let resolved: string = instType;
    let resolvedEndianness = 'little_endian';
    const seen = new Set<string>();
    while (schema.types[resolved] && !seen.has(resolved)) {
      seen.add(resolved);
      const td: any = schema.types[resolved];
      if (typeof td.type === 'string' && !('sequence' in td) && !('variants' in td) && !('repr' in td)) {
        resolved = td.type;
        if (td.endianness) resolvedEndianness = td.endianness;
        continue;
      }
      break;
    }
    const prim = pythonPrimitiveDecodeExpr(resolved, resolvedEndianness);
    if (prim) {
      lines.push(`${indent}result["${name}"] = ${prim}`);
    } else {
      lines.push(`${indent}result["${name}"] = decode_${toSnakeCase(instType)}(decoder, _root)`);
    }
  } else if (instType && typeof instType === 'object' && instType.discriminator && Array.isArray(instType.variants)) {
    // Inline discriminated union
    const union = instType;
    // Resolve discriminator value
    if (union.discriminator.field) {
      lines.push(`${indent}_disc = ${pyPositionPath(union.discriminator.field)}`);
    } else if (union.discriminator.peek) {
      const peekType = union.discriminator.peek;
      const peekEnd = union.discriminator.endianness || 'little_endian';
      if (peekType === 'uint8') {
        lines.push(`${indent}_disc = decoder.peek_uint8()`);
      } else if (peekType === 'uint16') {
        lines.push(`${indent}_disc = decoder.peek_uint16("${peekEnd}")`);
      } else if (peekType === 'uint32') {
        lines.push(`${indent}_disc = decoder.peek_uint32("${peekEnd}")`);
      } else {
        throw new Error(`Unsupported peek discriminator type: ${peekType}`);
      }
    } else {
      throw new Error(`Inline DU instance '${name}' has no discriminator field/peek`);
    }
    let first = true;
    let hasFallback = false;
    for (const variant of union.variants) {
      if (!variant.when) {
        // Fallback
        lines.push(`${indent}else:`);
        lines.push(`${indent}    result["${name}"] = {"type": "${variant.type}", "value": decode_${toSnakeCase(variant.type)}(decoder, _root)}`);
        hasFallback = true;
        continue;
      }
      const cond = String(variant.when).replace(/\bvalue\b/g, '_disc');
      lines.push(`${indent}${first ? 'if' : 'elif'} (${cond}):`);
      lines.push(`${indent}    result["${name}"] = {"type": "${variant.type}", "value": decode_${toSnakeCase(variant.type)}(decoder, _root)}`);
      first = false;
    }
    if (!hasFallback) {
      lines.push(`${indent}else:`);
      lines.push(`${indent}    raise BinSchemaError(ErrorCode.INVALID_VARIANT, f"Unknown discriminator value {_disc} for instance '${name}'")`);
    }
  } else {
    throw new Error(`Unsupported instance type for '${name}': ${JSON.stringify(instType)}`);
  }

  return lines;
}

/**
 * Convert a dotted schema path like "data_offset", "header.offset",
 * "_root.file_header.offset" into a Python expression that resolves against
 * either `result` (local fields) or `_root` (top-level fields).
 */
function pyPositionPath(path: string): string {
  const parts = path.split('.');
  let root: string;
  let rest: string[];
  if (parts[0] === '_root') {
    root = '_root';
    rest = parts.slice(1);
  } else {
    root = 'result';
    rest = parts;
  }
  return root + rest.map(p => `[${JSON.stringify(p)}]`).join('');
}

function generateEnumCode(name: string, typeDef: any, endianness: string): string[] {
  const lines: string[] = [];
  const className = toPascalCase(name);
  const variants = typeDef.variants as Record<string, number>;
  const repr = typeDef.repr as string;
  const bitOrder = "msb_first"; // Enums don't use bit order

  // Generate constants
  lines.push(`# ${className} enum values`);
  for (const [variantName, value] of Object.entries(variants)) {
    lines.push(`${className}_${variantName.toUpperCase()} = ${value}`);
  }
  lines.push(``);

  // Reverse lookup
  lines.push(`_${toSnakeCase(name)}_from_value = {`);
  for (const [variantName, value] of Object.entries(variants)) {
    lines.push(`    ${value}: "${variantName}",`);
  }
  lines.push(`}`);
  lines.push(``);

  // Encoder class
  lines.push(`class ${className}Encoder(BitStreamEncoder):`);
  lines.push(`    def __init__(self):`);
  lines.push(`        super().__init__("${bitOrder}")`);
  lines.push(``);
  lines.push(`    def encode(self, value: int, _parent_value: dict[str, Any] | None = None, _ctx: dict | None = None) -> bytes:`);
  lines.push(`        encoder = BitStreamEncoder("${bitOrder}")`);
  switch (repr) {
    case "uint8":
      lines.push(`        encoder.write_uint8(value)`);
      break;
    case "uint16":
      lines.push(`        encoder.write_uint16(value, ${pyEndianness(endianness)})`);
      break;
    case "uint32":
      lines.push(`        encoder.write_uint32(value, ${pyEndianness(endianness)})`);
      break;
  }
  lines.push(`        return encoder.finish()`);
  lines.push(``);

  // Decoder class
  lines.push(`class ${className}Decoder(SeekableBitStreamDecoder):`);
  lines.push(`    def __init__(self, data: bytes | bytearray | list[int]):`);
  lines.push(`        super().__init__(data, "${bitOrder}")`);
  lines.push(``);
  lines.push(`    def decode(self) -> int:`);
  switch (repr) {
    case "uint8":
      lines.push(`        raw = self.read_uint8()`);
      break;
    case "uint16":
      lines.push(`        raw = self.read_uint16(${pyEndianness(endianness)})`);
      break;
    case "uint32":
      lines.push(`        raw = self.read_uint32(${pyEndianness(endianness)})`);
      break;
  }
  lines.push(`        if raw not in _${toSnakeCase(name)}_from_value:`);
  lines.push(`            raise ValueError(f"Invalid ${className} value: {raw}")`);
  lines.push(`        return raw`);

  return lines;
}

function generateDiscriminatedUnionCode(name: string, typeDef: any, schema: BinarySchema, endianness: string, bitOrder: string): string[] {
  const lines: string[] = [];
  const className = toPascalCase(name);

  // Encoder
  lines.push(`class ${className}Encoder(BitStreamEncoder):`);
  lines.push(`    def __init__(self):`);
  lines.push(`        super().__init__("${bitOrder}")`);
  lines.push(``);
  const needsCtx = schemaNeedsEncodeContext(schema);
  lines.push(`    def encode(self, value: dict[str, Any], _parent_value: dict[str, Any] | None = None, _ctx: dict | None = None) -> bytes:`);
  lines.push(`        encoder = BitStreamEncoder("${bitOrder}")`);
  if (needsCtx) {
    lines.push(`        if _ctx is None:`);
    lines.push(`            _ctx = {"parents": [], "array_offsets": {}, "array_iterations": {}, "deferred_patches": [], "field_offset_stacks": []}`);
    lines.push(`        if "field_offset_stacks" not in _ctx:`);
    lines.push(`            _ctx["field_offset_stacks"] = []`);
    lines.push(`        _ctx["parents"].append(value)`);
    lines.push(`        _ctx["field_offset_stacks"].append({})`);
  }
  lines.push(generateDiscriminatedUnionEncode(typeDef, 'value', '        ', endianness, schema, bitOrder));
  if (needsCtx) {
    lines.push(`        _ctx["parents"].pop()`);
    lines.push(`        _ctx["field_offset_stacks"].pop()`);
  }
  lines.push(`        return encoder.finish()`);
  lines.push(``);

  // Standalone decode function (so instance/nested call sites can use
  // `decode_<name>(decoder, _root)` uniformly, matching the convention for
  // struct types). The DU decode helper assigns its `{type, value}` dict
  // to the LHS we pass — here `result`, which we then return.
  lines.push(`def decode_${toSnakeCase(name)}(decoder: BitStreamDecoder, _root: dict[str, Any] | None = None) -> dict[str, Any]:`);
  const bodyStart = lines.length;
  lines.push(`    result: dict[str, Any] = {}`);
  lines.push(generateDiscriminatedUnionDecode(typeDef, 'result', '    ', endianness, schema, bitOrder));
  lines.push(`    return result`);
  guardNesting(lines, bodyStart, name, schema);
  lines.push(``);

  // Decoder
  lines.push(`class ${className}Decoder(SeekableBitStreamDecoder):`);
  lines.push(`    def __init__(self, data: bytes | bytearray | list[int]):`);
  lines.push(`        super().__init__(data, "${bitOrder}")`);
  lines.push(``);
  lines.push(`    def decode(self) -> dict[str, Any]:`);
  lines.push(`        return decode_${toSnakeCase(name)}(self)`);

  return lines;
}

/**
 * Make the decode function whose body starts at `lines[bodyStart]` count
 * towards the nesting limit, if its type is recursive.
 */
function guardNesting(lines: string[], bodyStart: number, name: string, schema: BinarySchema): void {
  if (!nestingTypes(schema).has(name)) return;
  const body = lines.splice(bodyStart).flatMap(chunk => chunk.split("\n"));
  lines.push(`    decoder.enter_nested()`);
  lines.push(`    try:`);
  for (const line of body) lines.push(line ? `    ${line}` : line);
  lines.push(`    finally:`);
  lines.push(`        decoder.leave_nested()`);
}

function generateStringTypeCode(name: string, typeDef: any, endianness: string): string[] {
  const lines: string[] = [];
  const className = toPascalCase(name);

  lines.push(`class ${className}Encoder(BitStreamEncoder):`);
  lines.push(`    def __init__(self):`);
  lines.push(`        super().__init__("msb_first")`);
  lines.push(``);
  lines.push(`    def encode(self, value: str, _parent_value: dict[str, Any] | None = None, _ctx: dict | None = None) -> bytes:`);
  lines.push(`        encoder = BitStreamEncoder("msb_first")`);
  lines.push(generateStringEncode(typeDef, 'value', '        ', endianness));
  lines.push(`        return encoder.finish()`);
  lines.push(``);

  // Standalone decode function so DU/choice/instance call sites can use the
  // uniform `decode_<name>(decoder, _root)` convention.
  lines.push(`def decode_${toSnakeCase(name)}(decoder: BitStreamDecoder, _root: dict[str, Any] | None = None) -> str:`);
  lines.push(`    result = ""`);
  lines.push(generateStringDecode(typeDef, 'result', '', '    ', endianness));
  lines.push(`    return result`);
  lines.push(``);

  lines.push(`class ${className}Decoder(SeekableBitStreamDecoder):`);
  lines.push(`    def __init__(self, data: bytes | bytearray | list[int]):`);
  lines.push(`        super().__init__(data, "msb_first")`);
  lines.push(``);
  lines.push(`    def decode(self) -> str:`);
  lines.push(`        return decode_${toSnakeCase(name)}(self)`);

  return lines;
}

function generateArrayTypeCode(name: string, typeDef: any, schema: BinarySchema, endianness: string, bitOrder: string): string[] {
  const lines: string[] = [];
  const className = toPascalCase(name);

  lines.push(`class ${className}Encoder(BitStreamEncoder):`);
  lines.push(`    def __init__(self):`);
  lines.push(`        super().__init__("${bitOrder}")`);
  lines.push(``);
  const needsCtx = schemaNeedsEncodeContext(schema);
  lines.push(`    def encode(self, value: list, _parent_value: dict[str, Any] | None = None, _ctx: dict | None = None) -> bytes:`);
  lines.push(`        encoder = BitStreamEncoder("${bitOrder}")`);
  if (needsCtx) {
    lines.push(`        if _ctx is None:`);
    lines.push(`            _ctx = {"parents": [], "array_offsets": {}, "array_iterations": {}, "deferred_patches": [], "field_offset_stacks": [], "compression_dict": {}}`);
    lines.push(`        if "compression_dict" not in _ctx:`);
    lines.push(`            _ctx["compression_dict"] = {}`);
  }
  lines.push(generateArrayEncode(typeDef, 'value', '        ', endianness, schema, bitOrder));
  if (needsCtx) {
    lines.push(`        _ctx["deferred_patches"] = _resolve_deferred_patches(encoder, _ctx["deferred_patches"], _ctx["array_offsets"], _ctx["array_iterations"])`);
  }
  lines.push(`        return encoder.finish()`);
  lines.push(``);

  // Standalone decode function so DU/choice/instance call sites can use the
  // uniform `decode_<name>(decoder, _root)` convention.
  lines.push(`def decode_${toSnakeCase(name)}(decoder: BitStreamDecoder, _root: dict[str, Any] | None = None) -> list:`);
  const bodyStart = lines.length;
  lines.push(`    result: list = []`);
  lines.push(generateArrayDecode(typeDef, 'result', '', '    ', endianness, schema, bitOrder));
  lines.push(`    return result`);
  guardNesting(lines, bodyStart, name, schema);
  lines.push(``);

  lines.push(`class ${className}Decoder(SeekableBitStreamDecoder):`);
  lines.push(`    def __init__(self, data: bytes | bytearray | list[int]):`);
  lines.push(`        super().__init__(data, "${bitOrder}")`);
  lines.push(``);
  lines.push(`    def decode(self) -> list:`);
  lines.push(`        return decode_${toSnakeCase(name)}(self)`);

  return lines;
}

/**
 * Generate encoder/decoder for a back_reference type (DNS-style label compression).
 *
 * Encode semantics:
 *   - If the value has been seen before (JSON-keyed in _ctx["compression_dict"]),
 *     emit a pointer: storage | (offset & offset_mask) with the top bits set
 *     (0xC0 / 0xC000 / 0xC0000000 depending on storage width).
 *   - Otherwise record the current absolute offset and encode the target_type
 *     value inline (via the target_type's encoder).
 *
 * Decode semantics:
 *   - Read the storage word, mask to get the offset, push position, seek to
 *     offset, decode the target_type at that position, then pop position.
 *   - Detect circular references via a visited-set.
 */
function generateBackReferenceTypeCode(
  name: string,
  typeDef: any,
  schema: BinarySchema,
  endianness: string,
  bitOrder: string
): string[] {
  const lines: string[] = [];
  const className = toPascalCase(name);
  const storage: string = typeDef.storage || "uint16";
  const offsetMask: string = typeDef.offset_mask || "0x3FFF";
  const targetType: string = typeDef.target_type;
  const fieldEndianness: string = typeDef.endianness || endianness;
  const offsetFrom: string = typeDef.offset_from || "message_start";

  // Top-bit pattern matches storage width: 0xC0 / 0xC000 / 0xC0000000.
  const topBits: string = storage === "uint8"
    ? "0xC0"
    : storage === "uint16"
      ? "0xC000"
      : "0xC0000000";

  // ---- Encoder ----
  lines.push(`class ${className}Encoder(BitStreamEncoder):`);
  lines.push(`    def __init__(self):`);
  lines.push(`        super().__init__("${bitOrder}")`);
  lines.push(``);
  lines.push(`    def encode(self, value: Any, _parent_value: dict[str, Any] | None = None, _ctx: dict | None = None) -> bytes:`);
  lines.push(`        encoder = BitStreamEncoder("${bitOrder}")`);
  lines.push(`        if _ctx is None:`);
  lines.push(`            _ctx = {"parents": [], "array_offsets": {}, "array_iterations": {}, "deferred_patches": [], "field_offset_stacks": [], "compression_dict": {}}`);
  lines.push(`        if "compression_dict" not in _ctx:`);
  lines.push(`            _ctx["compression_dict"] = {}`);
  lines.push(`        _compression_dict = _ctx["compression_dict"]`);
  lines.push(`        _key = __import__("json").dumps(value, sort_keys=True, default=str)`);
  lines.push(`        _existing_off = _compression_dict.get(_key)`);
  lines.push(`        if _existing_off is not None:`);
  lines.push(`            _ref_val = ${topBits} | (_existing_off & ${offsetMask})`);
  if (storage === "uint8") {
    lines.push(`            encoder.write_uint8(_ref_val)`);
  } else {
    lines.push(`            encoder.write_${storage}(_ref_val, "${fieldEndianness}")`);
  }
  lines.push(`        else:`);
  lines.push(`            _base_off = _ctx.get("absolute_byte_offset", 0)`);
  lines.push(`            _current_off = _base_off + encoder.byte_offset`);
  lines.push(`            _compression_dict[_key] = _current_off`);
  lines.push(`            _sub_encoder = ${toPascalCase(targetType)}Encoder()`);
  lines.push(`            _sub_pos_before = encoder.byte_offset`);
  lines.push(`            _sub_dp_before = len(_ctx["deferred_patches"])`);
  lines.push(`            _saved_abs_off = _ctx.get("absolute_byte_offset", 0)`);
  lines.push(`            _ctx["absolute_byte_offset"] = _saved_abs_off + encoder.byte_offset`);
  lines.push(`            _sub_bytes = _sub_encoder.encode(value, _parent_value, _ctx)`);
  lines.push(`            _ctx["absolute_byte_offset"] = _saved_abs_off`);
  lines.push(`            encoder.write_bytes(_sub_bytes)`);
  lines.push(`            for _dp in _ctx["deferred_patches"][_sub_dp_before:]:`);
  lines.push(`                _dp["local_offset"] += _sub_pos_before`);
  lines.push(`                _dp["owner_encoder"] = encoder`);
  lines.push(`        return encoder.finish()`);
  lines.push(``);

  // ---- Decoder ----
  lines.push(`def decode_${toSnakeCase(name)}(decoder: BitStreamDecoder, _root: dict[str, Any] | None = None) -> Any:`);
  const bodyStart = lines.length;
  if (storage === "uint8") {
    lines.push(`    _ref_val = decoder.read_uint8()`);
  } else {
    lines.push(`    _ref_val = decoder.read_${storage}("${fieldEndianness}")`);
  }
  lines.push(`    _offset = _ref_val & ${offsetMask}`);
  lines.push(`    if not hasattr(decoder, "_visited_offsets"):`);
  lines.push(`        decoder._visited_offsets = set()`);
  lines.push(`    if _offset in decoder._visited_offsets:`);
  lines.push(`        raise RuntimeError(f"Circular back_reference detected at offset {_offset}")`);
  lines.push(`    decoder._visited_offsets.add(_offset)`);
  lines.push(`    _saved_pos = decoder.position`);
  lines.push(`    _saved_view = decoder.view_input()`);
  if (offsetFrom === "current_position") {
    lines.push(`    decoder.seek(_saved_pos + _offset)`);
  } else {
    lines.push(`    decoder.seek(_offset)`);
  }
  lines.push(`    _result = decode_${toSnakeCase(targetType)}(decoder, _root)`);
  lines.push(`    decoder.seek(_saved_pos)`);
  lines.push(`    decoder.restore_view(_saved_view)`);
  lines.push(`    decoder._visited_offsets.discard(_offset)`);
  lines.push(`    return _result`);
  guardNesting(lines, bodyStart, name, schema);
  lines.push(``);

  // Top-level decoder class for standalone use.
  lines.push(`class ${className}Decoder(SeekableBitStreamDecoder):`);
  lines.push(`    def __init__(self, data: bytes | bytearray | list[int]):`);
  lines.push(`        super().__init__(data, "${bitOrder}")`);
  lines.push(``);
  lines.push(`    def decode(self) -> Any:`);
  lines.push(`        return decode_${toSnakeCase(name)}(self)`);

  return lines;
}
