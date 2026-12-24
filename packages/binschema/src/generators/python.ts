// ABOUTME: Generates Python encoder/decoder code from BinSchema definitions
// ABOUTME: Produces byte-for-byte compatible code with TypeScript runtime
// ABOUTME: Reference: src/generators/typescript.ts is the canonical implementation

import { type BinarySchema, type Field, type Endianness, isEnumType, isSignedVarlengthEncoding } from "../schema/binary-schema.js";
import { assertNever, isBuiltinFieldType } from "../schema/field-types.js";
import { fieldIdBits } from "../schema/field-id.js";
import { inlineComputedNumbers } from "../schema/inline-numbers.js";
import { inlineOptionals } from "../schema/inline-optionals.js";
import { monomorphizeTemplates } from "../schema/monomorphize.js";
import { impliedLengths } from "../schema/implied-lengths.js";
import { missingConditionalMessage, needsConditionalValue } from "./conditional-value.js";
import { requiredItems, wrongLengthMessage } from "./fixed-length.js";
import { nothingToPointTo, pointerLayout } from "./back-reference.js";
import { constMismatchMessage } from "./const-message.js";
import { convertConditionalToPython, convertCountToPython, convertWhenToPython, statedArguments } from "./python-expression.js";
import { statedLength } from "./stated-length.js";
import { minArrayItemBits } from "./min-encoded-bits.js";
import { arrayDefinition, arraysNamed, definitionContextNeeds, encodeContextNeeds, finalType, hasBackReferences, isPointedTo, isRequiredPointer, needsEncodeContext, pointsToLatest, positionedArrays, positionedFields, positionedPaths, selectedArrays } from "./encode-context.js";
import { fixedWidthOf, hasPadding } from "./measurable-size.js";
import { nestingTypes } from "./recursion.js";
import { rootPath } from "./root-values.js";
import { type MeasuredParentField, fieldByPath, fieldOfType, hasEncodedLength, heldFields, holdsEncodedSize, isPathIntoSibling, isPlacedItem, itemsMayMeasure, lengthTargetEncoding, mayMeasureItself, measuredParentFields, measuresItems, optionalValue, parentPath, parentTargetPaths, pathSteps, placedSizeFields } from "./length-target.js";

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

/**
 * What the names of the classes for a schema type start with. The runtime has classes
 * called `BitStreamEncoder` and `SeekableBitStreamDecoder`, which those of a type with
 * such a name would replace, so they get a `_`.
 */
function pyClassName(name: string): string {
  const pascal = toPascalCase(name);
  return pascal === "BitStream" || pascal === "SeekableBitStream" ? `${pascal}_` : pascal;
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
    return `_referenced(_root, "${parts.slice(1).join(".")}")`;
  }
  const firstKey = JSON.stringify(parts[0]);
  // Relies on _root being initialized at the top of decode_X to `result` when
  // no caller passed one in (top-level decode case), so this is always safe.
  return `_referenced(result if ${firstKey} in result else _root, "${fieldPath}")`;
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
      return pyClassName(fieldType);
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
 * Generate Python encode expression for a single field
 */
function generateFieldEncode(field: any, valuePath: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string, parentFields?: any[]): string {
  let code = '';

  // Handle conditional fields
  if (field.conditional) {
    const condition = convertConditionalToPython(field.conditional, valuePath.split('.')[0], parentFields && { fields: parentFields, schema });
    // For conditional fields, we need to check if the field exists
    code += `${indent}if ${condition}:\n`;
    indent += '    ';
  }

  // Use .get() for conditional/optional fields to avoid KeyError when field is absent
  const useGet = isFieldConditional(field) || field.type === 'optional';
  let fieldAccess = field.name
    ? (useGet ? `${valuePath}.get("${field.name}")` : `${valuePath}["${field.name}"]`)
    : valuePath;
  // A const field is written like any other, but from the schema's value.
  if (field.const !== undefined) {
    code += `${indent}_const = ${JSON.stringify(field.const)}\n`;
    fieldAccess = "_const";
  }

  if (needsConditionalValue(field)) {
    code += `${indent}if ${fieldAccess} is None:\n`;
    code += `${indent}    raise BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(missingConditionalMessage(field))})\n`;
  }

  // Handle computed fields
  if (field.computed) {
    code += generateComputedFieldEncode(field, valuePath, indent, endianness, schema, parentFields);
    return code;
  }

  const encode = generateValueEncode(field, fieldAccess, indent, endianness, schema, bitOrder);
  const stated = field.const === undefined ? statedLength(field, parentFields, schema) : undefined;
  if (!stated) return code + encode;

  // It has to have the length that the caller states for it
  const length = statedArguments(stated, valuePath.split('.')[0]);
  if (stated.unit === "items") return `${code}${indent}_expr.check_count(${length}, len(${fieldAccess}))\n${encode}`;
  const { references, offsets } = definitionContextNeeds(field, schema);
  return `${code}${indent}_from_${field.name} = encoder.bit_position\n${encode}`
    // While a value is only measured, what it takes from around it may not be known yet
    + `${indent}${references || offsets ? "if not _ctx.trial_mode: " : ""}_expr.check_size(${length}, encoder.bit_position - _from_${field.name})\n`;
}

/** Generate the Python code that encodes the value `fieldAccess` as the type of a field, which may be that in an optional. */
function generateValueEncode(field: any, fieldAccess: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = '';

  // User-defined type references resolve before the switch so the switch stays
  // exhaustive over the built-in keywords (see schema/field-types.ts).
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    // Type reference - delegate to that type's encoder
    if (fieldType && schema.types[fieldType]) {
      code += generateTypeRefEncode(field, fieldAccess, indent, endianness, schema, bitOrder);
    } else {
      throw new Error(`Python generator: unsupported field type '${fieldType}' on field '${field.name}'`);
    }
    return code;
  }

  switch (fieldType) {
    case "padding":
      code += generatePaddingEncode(field, indent);
      break;
    case "int":
      code += `${indent}encoder.write_signed_bits(${fieldAccess}, ${field.size})\n`;
      break;
    case "bit":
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
      code += generateBackReferenceEncode(field, fieldAccess, indent, endianness, schema);
      break;

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Python field encoding");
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
    code += `${indent}padding_needed = (${alignTo} - ((_ctx.absolute_byte_offset + encoder.byte_offset) % ${alignTo})) % ${alignTo}\n`;
    code += `${indent}for _ in range(padding_needed):\n`;
    code += `${indent}    encoder.write_uint8(0)\n`;
  } else {
    code += `${indent}for _ in range(${size}):\n`;
    code += `${indent}    encoder.write_uint8(0)\n`;
  }
  return code;
}

/** Fail unless a fixed-length value has as many items as it should. */
function generateLengthCheck(field: any, value: string, indent: string): string {
  if (requiredItems(field) === undefined) return '';
  return (
    `${indent}if len(${value}) != ${field.length}:\n` +
    `${indent}    raise BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(wrongLengthMessage(field))} + str(len(${value})))\n`
  );
}

function generateBytesEncode(field: any, fieldAccess: string, indent: string, endianness: string): string {
  let code = generateLengthCheck(field, fieldAccess, indent);
  const kind = field.kind;

  if (kind === "length_prefixed") {
    const lengthType = pyLengthPrefixType(field);
    code += generateLengthPrefixEncode(lengthType, `len(${fieldAccess})`, indent, endianness);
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
    default:
      return "utf-8";
  }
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
      throw new Error(`Python generator: unknown varlength encoding '${encoding}'`);
  }
}

function generateStringEncode(field: any, fieldAccess: string, indent: string, endianness: string): string {
  const encoding = pyEncodingName(field.encoding || "utf8", field.endianness || endianness);
  switch (field.kind) {
    case "length_prefixed":
      return `${indent}_str_bytes = _encode_text(${fieldAccess}, "${encoding}")\n`
        + generateLengthPrefixEncode(pyLengthPrefixType(field), "len(_str_bytes)", indent, endianness)
        + `${indent}encoder.write_bytes(_str_bytes)\n`;
    case "null_terminated":
      return `${indent}encoder.write_terminated_text(${fieldAccess}, "${encoding}")\n`;
    case "fixed":
      return `${indent}encoder.write_padded_text(${fieldAccess}, ${field.length}, "${encoding}")\n`;
    // Another field holds the length
    case "field_referenced":
      return `${indent}encoder.write_bytes(_encode_text(${fieldAccess}, "${encoding}"))\n`;
    default:
      throw new Error(`Unknown string kind: ${field.kind}`);
  }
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
  }
  const [, encoding] = /^varlength(?:_(\w+))?$/.exec(prefixType) ?? [];
  if (!prefixType.startsWith("varlength")) throw new Error(`Python generator: unsupported length type '${prefixType}'`);
  return generateVarlengthEncode({ encoding }, lengthExpr, indent);
}

/** The type of an array's item, as a Python expression: unions carry it, other items are all the same. */
function arrayItemTypeExpr(items: any, itemVar: string, schema: BinarySchema): string {
  let definition = typeof items === "string" ? { type: items } : items;
  let name: string = definition.type;
  while (schema.types[definition.type]) {
    name = definition.type;
    definition = schema.types[name];
  }
  return definition.type === "choice" || definition.type === "discriminated_union" ? `${itemVar}["type"]` : JSON.stringify(name);
}

/**
 * What an array does for the selectors (`first<T>`, `last<T>`, `corresponding<T>`)
 * in the types around it and inside its items: it records where its items start if
 * one looks them up, and which item it is at if one needs to know. Behind an item
 * (`written`) it keeps the size of that, if a computed field needs it. All empty for
 * other arrays, and those without a name, which no selector can point to.
 * `encoder` is what the items are written to, which starts where the context says.
 */
function arrayTracking(
  field: any,
  itemVar: string,
  indexVar: string,
  uid: number,
  schema: BinarySchema,
  encoder = "encoder"
): { enter: string; item: string; written: string; leave: string } {
  const selected = selectedArrays(schema).has(field.name);
  if (!field.name || !(selected || definitionContextNeeds(field.items, schema).correlates)) return { enter: "", item: "", written: "", leave: "" };
  const keepsSizes = measuresItems(field.name, field.items, schema);
  const start = `_item_start_${uid}`;
  const outer = `_outer_array_${uid}`;
  const array = `_array_${uid}`;
  return {
    enter: `${outer} = _ctx.enter_array(${selected ? `_ctx.tracked_array("${field.name}")` : ""})\n${array} = _ctx.current_array\n`
      + (keepsSizes && itemsMayMeasure(field.name, field.items, schema) ? `_ctx.items_start()\n` : ""),
    item:
      `${array}.index = ${indexVar}\n` +
      (selected ? `${array}.start_item(${arrayItemTypeExpr(field.items, itemVar, schema)}, _ctx.absolute_byte_offset + ${encoder}.byte_offset)\n` : "") +
      (keepsSizes ? `${start} = ${encoder}.bit_position\n` : ""),
    written: keepsSizes ? `${array}.item_written(${encoder}.bit_position - ${start})\n` : "",
    leave: `_ctx.leave_array(${outer})\n`,
  };
}

/**
 * Around the fields of a struct: the structs inside can ask for the struct itself,
 * its fields and its arrays.
 */
function structScope(name: string, fields: any[], valueVar: string, schema: BinarySchema, endianness: string, bitOrder: string): { enter: string; leave: string } {
  const startVar = `_start_of_${name}`;
  const start = hasPadding(fields, schema) ? `${startVar} = _ctx.absolute_byte_offset + encoder.byte_offset\n` : "";
  const placed = placedSizeFields(fields, schema);
  const placedSizes = placed.map((field) => {
    const measure = `_measure${placedSizeVar(field, schema)}`;
    return generateMeasureFunction(measure, field.name, field, fields, valueVar, endianness, schema, bitOrder, { startVar })
      + `${placedSizeVar(field, schema)} = _FieldSize(${measure}, placed=True)\n`;
  }).join("");
  const held = heldFields(fields, schema, true).map((field) => {
    const encode = `_encode${heldVar(field, schema)}`;
    const before = generateFieldsBefore(field, fields, valueVar, startVar, "_before", endianness, schema, bitOrder);
    return `def ${encode}(encoder, _ctx):\n`
      + (before ? `${before}    _ctx.absolute_byte_offset += _before.byte_offset\n` : "")
      + generateFieldEncode(field, valueVar, "    ", endianness, schema, bitOrder, fields)
      + `${heldVar(field, schema)} = _HeldField(${encode})\n`;
  }).join("");
  if (!encodeContextNeeds(name, schema).references) return { enter: start + held + placedSizes, leave: "" };
  const arrays = arraysNamed(selectedArrays(schema), fields, schema);
  const uid = _varCounter++;
  let measureItems = "";
  const tracked = arrays.map((array) => {
    const field = fields.find((candidate) => candidate.name === array);
    const { items } = arrayDefinition(field, schema.types);
    // The items of a discriminated union have their fields one level down
    let definition = items;
    while (schema.types[definition.type]) definition = schema.types[definition.type];
    const item = definition.type === "discriminated_union" ? `_i["value"]` : "_i";
    const written = field.conditional ? ` if ${convertConditionalToPython(field.conditional, valueVar, { fields, schema })} else []` : "";
    const values = field.type === "optional" ? `${valueVar}.get("${array}") or []` : `${valueVar}["${array}"]`;
    let measure = "";
    if (measuresItems(array, items, schema)) {
      const name = `_measure_items_${uid}_${array}`;
      measureItems += generateMeasureFunction(name, array, field, fields, valueVar, endianness, schema, bitOrder, { startVar });
      measure = `, ${name}`;
    }
    return `_ctx.track_array("${array}", [(${arrayItemTypeExpr(items, "_i", schema)}, ${item}) for _i in ${values}]${written}${measure})\n`;
  });
  const measured = measuredParentFields(fields, schema).map((parentField, index) => {
    const { key, path, field } = parentField;
    if (placed.includes(field)) return { key, size: placedSizeVar(field, schema), code: "" };
    const name = `_size_${uid}_${index}`;
    return { key, size: `_FieldSize(${name})`, code: generateMeasureFunction(name, path, field, fields, valueVar, endianness, schema, bitOrder, parentField) };
  });
  const sizes = measured.map(({ key, size }) => `"${key}": ${size}`).join(", ");
  return {
    enter: start + held + placedSizes + measured.map(({ code }) => code).join("") + measureItems
      + `_ctx.enter_struct(${offeredValue(valueVar, fields, [...parentTargetPaths(schema)], schema)}${sizes ? `, {${sizes}}` : ""})\n` + tracked.join(""),
    leave: `_ctx.leave_struct()\n`,
  };
}

/**
 * The variable with the _FieldSize of a field whose size depends on where it is. It has the
 * name of the struct in it, since the code for a variant goes into that of the struct around it.
 */
function placedSizeVar(field: Field, schema: BinarySchema): string {
  return `_placed_${nameInStruct(field, schema)}`;
}

/** The variable with the _HeldField of a field, see heldFields(). */
function heldVar(field: Field, schema: BinarySchema): string {
  return `_held_${nameInStruct(field, schema)}`;
}

function nameInStruct(field: Field, schema: BinarySchema): string {
  const struct = Object.keys(schema.types).find((name) => (schema.types[name] as any).sequence?.includes(field));
  return `${struct}_${field.name}`;
}

/**
 * When a held field goes in the message as it was measured, or undefined if it always does.
 * The positions in it are filled in later and the back references depend on where it is, so
 * with those that is only while measuring.
 */
function holdCondition(field: Field, schema: BinarySchema, context = "_ctx"): string | undefined {
  const { references, offsets } = definitionContextNeeds(field, schema);
  if (!references && !offsets) return undefined;
  return hasBackReferences(schema) ? `${context}.trial_mode and ${context}.compression_dict is None` : `${context}.trial_mode`;
}

/** The code that encodes a field of a struct, and that keeps its size if a length needs that. */
function generateStructFieldEncode(field: any, valuePath: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string, fields: any[]): string {
  let code = generateFieldEncode(field, valuePath, indent, endianness, schema, bitOrder, fields);
  if (heldFields(fields, schema, true).includes(field)) {
    const held = heldVar(field, schema);
    // Something in it may ask for its size, so if that is held it comes first
    const condition = holdCondition(field, schema);
    const measureFirst = condition && hasBackReferences(schema) && mayMeasureItself(field, schema)
      ? `${indent}if ${condition}:\n${indent}    _ctx.parent_length(0, "${field.name}", "utf-8")\n`
      : "";
    code = `${measureFirst}${indent}if ${held}.content is not None:\n${indent}    encoder.append_content(${held}.content)\n`
      + `${indent}else:\n${indentLines(code, "    ")}`;
  }
  if (!placedSizeFields(fields, schema).includes(field)) return code;
  const size = placedSizeVar(field, schema);
  // The lengths in it need its size, except where only sizes matter
  const starts = mayMeasureItself(field, schema) ? `${indent}if not _ctx.only_sizes:\n${indent}    ${size}.starts(_ctx.measuring)\n` : "";
  return `${starts}${indent}_start${size} = encoder.bit_position\n${code}${indent}${size}.written(encoder.bit_position - _start${size})\n`;
}

/**
 * For a field with padding in it, the code that writes what comes before it in its struct to
 * a new encoder, with `_ctx` set to where that starts. How much padding there is depends on
 * how much that is. Empty for other fields. A length before the field that measures it counts
 * with its own width only, whatever it holds.
 */
function generateFieldsBefore(field: any, fields: any[] | undefined, valueVar: string, startVar: string, encoder: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  const index = fields?.findIndex(({ name }) => name === field.name) ?? -1;
  if (index < 0 || !hasPadding(field, schema)) return "";
  const before = fields!.slice(0, index);
  const placed = placedSizeFields(fields!, schema);
  let code = `    _ctx.absolute_byte_offset = ${startVar}\n    ${encoder} = BitStreamEncoder("${bitOrder}")\n`;
  if (before.some(({ computed }) => computed?.type === "field_id_delta")) code += `    __field_id_acc = 0\n`;
  for (const other of before) {
    if (other.computed?.type === "length_of" && other.computed.target === field.name && fixedWidthOf(other.type) === undefined) {
      throw new Error(`Python generator: cannot tell the length of '${field.name}': it has padding, and where it starts depends on how many bytes '${other.name}' takes`);
    }
    if (other.computed?.from_after_field) {
      const written = other.conditional ? convertConditionalToPython(other.conditional, valueVar, { fields: fields!, schema }) : undefined;
      if (written) code += `    if ${written}:\n`;
      code += generateComputedWrite(other, "0", written ? "        " : "    ", other.endianness || endianness);
    } else {
      // What is kept of a placed field is for where the message has it
      const encode = placed.includes(other) ? generateFieldEncode : generateStructFieldEncode;
      code += encode(other, valueVar, "    ", endianness, schema, bitOrder, fields!);
    }
  }
  return code.replace(/\bencoder\b/g, encoder);
}

/**
 * A Python function that gives the number of bytes that a field takes, when it is
 * encoded in the context that the function is called with. `path` leads to the field
 * from the struct with `fields`, which starts at `startVar`. A field that is not written
 * takes none, and one with a `width` always that.
 */
function generateMeasureFunction(
  name: string, path: string, field: any, fields: any[] | undefined, valueVar: string, endianness: string, schema: BinarySchema, bitOrder: string,
  { width, isOptional, startVar }: Partial<Pick<MeasuredParentField, "width" | "isOptional">> & { startVar?: string } = {},
): string {
  const isHeld = !path.includes(".") && fields !== undefined && heldFields(fields, schema, true).includes(field);
  const condition = isHeld ? holdCondition(field, schema, "_asking") : undefined;
  let code = `def ${name}(_ctx${condition ? ", _asking=_ctx" : ""}):\n`;
  if (isHeld) {
    code += condition ? `    if ${condition}:\n        return ${heldVar(field, schema)}.size(encoder, _ctx)\n`
      : `    return ${heldVar(field, schema)}.size(encoder)\n`;
    if (!condition) return code;
  }
  let struct = valueVar;
  let structFields = fields;
  for (const segment of path.split(".").slice(0, -1)) {
    const conditional = structFields?.find((candidate) => candidate.name === segment)?.conditional;
    if (conditional) code += `    if not (${convertConditionalToPython(conditional, struct, { fields: structFields!, schema })}):\n        return 0\n`;
    code += `    if ${struct}.get("${segment}") is None:\n        return 0\n`;
    struct += `["${segment}"]`;
    const type = structFields?.find((candidate) => candidate.name === segment)?.type;
    structFields = (schema.types[type] as any)?.sequence;
  }
  if (width !== undefined) {
    const written = field.conditional ? convertConditionalToPython(field.conditional, struct, { fields: structFields!, schema }) : undefined;
    return code + `    return ${written ? `${width} if ${written} else 0` : width}\n`;
  }
  if (isOptional) code += `    if ${struct}.get("${field.name}") is None:\n        return 0\n`;
  // The names of the code around this one stay as they are
  const encode = generateFieldEncode(field, struct, "    ", endianness, schema, bitOrder, structFields).replace(/\bencoder\b/g, "_measured");
  const before = startVar ? generateFieldsBefore(field, structFields, struct, startVar, "_measured", endianness, schema, bitOrder) : "";
  if (before) {
    return code + `${before}    _before = _measured.bit_position\n${encode}    return (_measured.bit_position - _before + 7) // 8\n`;
  }
  return code + `    _measured = BitStreamEncoder("${bitOrder}")\n${encode}    return len(_measured.finish())\n`;
}

/**
 * What to do around content of a field that is encoded into an encoder of its own,
 * behind its size: `before` it is encoded and `after` the size is written. The
 * context has to know where the content starts, and the values in it that are filled
 * in later have to follow.
 */
function framedContent(field: any, prefixType: string, uid: number, schema: BinarySchema): { before: string; after: string } {
  const { references, offsets } = definitionContextNeeds(field.items, schema);
  let before = "";
  let after = "";
  if (references) {
    before += `_first_patch_${uid} = len(_ctx.deferred_patches)\n`;
    after += `_ctx.move_patches(_first_patch_${uid}, encoder, encoder.byte_offset)\n`;
  }
  if (offsets || positionedArrays(schema).has(field.name)) {
    const width = fixedWidthOf(prefixType);
    if (width === undefined) {
      throw new Error(`Python generator: cannot tell where the items of '${field.name}' are: the width of their size prefix depends on them`);
    }
    before += `_ctx.absolute_byte_offset += encoder.byte_offset + ${width}\n`;
    after += `_ctx.absolute_byte_offset -= encoder.byte_offset\n`;
  }
  return { before, after };
}

function generateArrayEncode(field: any, fieldAccess: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  let code = generateLengthCheck(field, fieldAccess, indent);
  const items = field.items;
  const kind = field.kind;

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
    const framedPrev = `_framed_prev_${uid}`;
    const isDelta = field.transform === "delta";
    const framedIndex = `_framed_index_${uid}`;
    const tracking = arrayTracking(field, framedItem, framedIndex, uid, schema, framedEncoder);
    const patches = framedContent(field, lengthType, uid, schema);
    code += indentLines(patches.before + tracking.enter, indent);
    code += `${indent}${framedEncoder} = encoder.begin_content()\n`;
    if (isDelta) {
      code += `${indent}${framedPrev} = 0\n`;
    }
    code += tracking.item
      ? `${indent}for ${framedIndex}, ${framedItem} in enumerate(${fieldAccess}):\n` + indentLines(tracking.item, indent + '    ')
      : `${indent}for ${framedItem} in ${fieldAccess}:\n`;
    const itemCode = generateArrayItemEncode(items, isDelta ? `(${wrapToItem(items, `${framedItem} - ${framedPrev}`)})` : framedItem, indent + '    ', endianness, schema, bitOrder);
    code += itemCode.replace(/\bencoder\b/g, framedEncoder) + indentLines(tracking.written, indent + '    ');
    if (isDelta) {
      code += `${indent}    ${framedPrev} = ${framedItem}\n`;
    }
    code += indentLines(tracking.leave, indent);
    code += generateLengthPrefixEncode(lengthType, `${framedEncoder}.whole_byte_length()`, indent, endianness);
    code += indentLines(patches.after, indent);
    code += `${indent}encoder.append_content(${framedEncoder})\n`;
    return code;
  } else if (kind === "length_prefixed_items") {
    const lengthType = pyLengthPrefixType(field);
    code += generateLengthPrefixEncode(lengthType, `len(${fieldAccess})`, indent, endianness);

    // Each item gets its own byte-length prefix
    const itemLengthType = field.item_length_type || "uint32";
    const uid = _varCounter++;
    const [item, itemEncoder, index] = ["item", "item_encoder", "index"].map((name) => `_framed_${name}_${uid}`);
    const inner = indent + '    ';
    const tracking = arrayTracking(field, item, index, uid, schema, itemEncoder);
    const patches = framedContent(field, itemLengthType, uid, schema);
    const isDelta = field.transform === "delta";
    const previous = `_framed_prev_${uid}`;
    code += indentLines(tracking.enter, indent);
    if (isDelta) {
      code += `${indent}${previous} = 0\n`;
    }
    code += tracking.item
      ? `${indent}for ${index}, ${item} in enumerate(${fieldAccess}):\n`
      : `${indent}for ${item} in ${fieldAccess}:\n`;
    // Encode item to temp buffer to measure byte length
    code += indentLines(patches.before, inner);
    code += `${inner}${itemEncoder} = encoder.begin_content()\n`;
    code += indentLines(tracking.item, inner);
    const itemValue = isDelta ? `(${wrapToItem(items, `${item} - ${previous}`)})` : item;
    code += generateArrayItemEncode(items, itemValue, inner, endianness, schema, bitOrder).replace(/\bencoder\b/g, itemEncoder);
    code += indentLines(tracking.written, inner);
    if (isDelta) {
      code += `${inner}${previous} = ${item}\n`;
    }
    code += generateLengthPrefixEncode(itemLengthType, `${itemEncoder}.whole_byte_length()`, inner, endianness);
    code += indentLines(patches.after, inner);
    code += `${inner}encoder.append_content(${itemEncoder})\n`;
    return code + indentLines(tracking.leave, indent);
  }

  // Use unique variable names for array iteration
  const encUid = _varCounter++;
  const encItemVar = `_item_${encUid}`;

  const idxVar = `_i_${encUid}`;
  const tracking = arrayTracking(field, encItemVar, idxVar, encUid, schema);
  const enter = indentLines(tracking.enter, indent);
  const trackItem = indentLines(tracking.item, indent + '    ');
  const leave = indentLines(tracking.leave, indent);
  const loop = tracking.item
    ? `${indent}for ${idxVar}, ${encItemVar} in enumerate(${fieldAccess}):\n`
    : `${indent}for ${encItemVar} in ${fieldAccess}:\n`;

  // Delta transform: loop-local accumulator holding the previous absolute value.
  // Each element is written as value[i] - prev using the item's own encoding; the
  // logical array is absolutes on both sides.
  const isDeltaTransform = field.transform === "delta";
  const deltaPrevVar = `_delta_prev_${encUid}`;

  // Variant- and signature-terminated arrays need nothing more: whatever ends them is an item, or written by another field
  code += enter;
  if (isDeltaTransform) {
    code += `${indent}${deltaPrevVar} = 0\n`;
  }
  code += loop + trackItem;
  let encItemForItem = encItemVar;
  if (isDeltaTransform) {
    const deltaVar = `_delta_${encUid}`;
    code += `${indent}    ${deltaVar} = ${wrapToItem(items, `${encItemVar} - ${deltaPrevVar}`)}\n`;
    code += `${indent}    ${deltaPrevVar} = ${encItemVar}\n`;
    encItemForItem = deltaVar;
  }
  code += generateArrayItemEncode(items, encItemForItem, indent + '    ', endianness, schema, bitOrder);
  code += indentLines(tracking.written, indent + '    ');

  // Null-terminated arrays write a terminator after all items
  if (kind === "null_terminated") {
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
  }

  return code + leave;
}

function indentLines(code: string, indent: string): string {
  return code.replace(/^(?=.)/gm, indent);
}

/** Record where in the message a field starts, if a `../` path in the schema can ask for it. */
function positionRecording(field: any, structName: string, schema: BinarySchema): string {
  if (!field.name || !encodeContextNeeds(structName, schema).references || !positionedFields(schema).has(field.name)) return "";
  return `_ctx.field_positions[-1]["${field.name}"] = _ctx.absolute_byte_offset + encoder.byte_offset\n`;
}

/**
 * The paths by which a struct around one with these fields needs to know where something in
 * it is: `body`, if that struct tells where `head.body` is.
 */
function pathsForOuter(fields: readonly any[], schema: BinarySchema): string[] {
  const inside = [...positionedFields(schema)].flatMap((path) => path.split(".").map((_, index, names) => names.slice(index).join(".")).slice(1));
  return [...new Set(inside)].filter((path) => fieldByPath(path, fields, schema));
}

/**
 * Around the encoding of a field that a path to a position starts with or leads through. The
 * encoder of a struct notes in `_ctx.inside` where its fields are, for the one around it.
 */
function insideRecording(field: any, structName: string, fields: readonly any[], schema: BinarySchema): { start: string; end: string } {
  const isFromHere = (path: string) => path.split(".")[0] === field.name;
  const forOuter = pathsForOuter(fields, schema).filter(isFromHere);
  const forThis = encodeContextNeeds(structName, schema).references ? positionedPaths(fields, schema).filter(isFromHere) : [];
  const targets = [
    ...forOuter.map((path) => ({ path, assign: (position: string) => `_inside["${path}"] = ${position}\n` })),
    ...forThis.map((path) => ({ path, assign: (position: string) => `_ctx.field_positions[-1]["${path}"] = ${position}\n` })),
  ].filter(({ path }) => path.includes("."));

  const here = `_ctx.absolute_byte_offset + encoder.byte_offset`;
  const start = forOuter.includes(field.name) ? `_inside["${field.name}"] = ${here}\n` : "";
  if (targets.length === 0) return { start, end: "" };
  const at = `_at_${field.name}`;
  const inside = `_inside_${field.name}`;
  // Without the struct, what is in it would be where that would be
  const found = targets.map(({ path, assign }) => assign(`${inside}.get("${path.slice(field.name.length + 1)}", ${at})`));
  return { start: `${start}${at} = ${here}\n_ctx.inside = ${inside} = {}\n`, end: `_ctx.inside = None\n${found.join("")}` };
}

function generateArrayItemEncode(items: any, itemVarName: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  if (items && typeof items === 'object' && items.type) {
    return generateFieldEncode({ ...items, name: undefined }, itemVarName, indent, endianness, schema, bitOrder);
  } else if (typeof items === 'string') {
    return generateFieldEncode({ type: items }, itemVarName, indent, endianness, schema, bitOrder);
  }
  throw new Error(`Python generator: array items without a type: ${JSON.stringify(items)}`);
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
      code += `${indent}    _variant_data = ${fieldAccess}["value"]\n`;
      code += generateValueRecording(variant.type, "_variant_data", schema, indent + "    ");
      code += generateNestedEncode(variant.type, "_variant_data", schema, indent + "    ");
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
      code += generateValueRecording(choice.type, fieldAccess, schema, indent + '    ');
      const typeDef = schema.types[choice.type];
      if ('sequence' in typeDef) {
        // A struct of its own, so that `../` in it starts from the struct around the choice
        const scope = structScope(choice.type, typeDef.sequence, fieldAccess, schema, endianness, bitOrder);
        code += indentLines(scope.enter, indent + '    ');
        code += refuseComputedFields(typeDef.sequence, fieldAccess, indent + '    ').map((line) => `${line}\n`).join('');
        for (const subfield of typeDef.sequence) {
          code += indentLines(positionRecording(subfield, choice.type, schema), indent + '    ');
          code += generateStructFieldEncode(subfield, fieldAccess, indent + '    ', endianness, schema, bitOrder, typeDef.sequence);
        }
        code += indentLines(scope.leave, indent + '    ');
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
  code += generateValueEncode(optionalValue(field), fieldAccess, indent + '    ', endianness, schema, bitOrder);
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

/** Fail unless `value` is one that the enum has. */
function generateEnumCheck(enumName: string, value: string, indent: string): string {
  return (
    `${indent}if ${value} not in _${toSnakeCase(enumName)}_from_value:\n` +
    `${indent}    raise BinSchemaError(ErrorCode.INVALID_VALUE, f"Invalid ${pyClassName(enumName)} value: {${value.replace(/"/g, "'")}}")\n`
  );
}

function generateTypeRefEncode(field: any, fieldAccess: string, indent: string, endianness: string, schema: BinarySchema, bitOrder: string, valuePath?: string): string {
  let code = generateValueRecording(field.type, fieldAccess, schema, indent);
  const typeDef = schema.types[field.type];

  if (isEnumType(typeDef)) {
    const repr = (typeDef as any).repr;
    code += generateEnumCheck(field.type, fieldAccess, indent);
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
  } else if ('sequence' in typeDef || (typeDef as any).type === 'discriminated_union' || (typeDef as any).type === 'choice' || (typeDef as any).type === 'back_reference' || nestingTypes(schema).has(field.type)) {
    code += generateNestedEncode(field.type, fieldAccess, schema, indent);
  } else if ((typeDef as any).type === 'string') {
    // String type alias
    code += generateStringEncode(typeDef as any, fieldAccess, indent, endianness);
  } else if ((typeDef as any).type === 'varlength') {
    // Varlength type alias (e.g., VLQ, DERLength)
    code += generateVarlengthEncode(typeDef as any, fieldAccess, indent);
  } else if ((typeDef as any).type === 'array') {
    // Array type alias
    code += generateArrayEncode({ ...(typeDef as any), name: field.name }, fieldAccess, indent, endianness, schema, bitOrder);
  } else if (typeof (typeDef as any).type === 'string' && schema.types[(typeDef as any).type]) {
    // Alias: typeDef is { type: "OtherType" } - recurse with target type
    code += generateTypeRefEncode({ ...field, type: (typeDef as any).type }, fieldAccess, indent, endianness, schema, bitOrder, valuePath);
  } else if (isBuiltinFieldType((typeDef as any).type)) {
    // Alias of a built-in type (e.g. a named uint16)
    code += generateFieldEncode({ ...typeDef, name: undefined }, fieldAccess, indent, endianness, schema, bitOrder);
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
  const innerType = pyClassName(typeof field.value_type === "string" ? field.value_type : "");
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
  const innerType = pyClassName(typeof field.value_type === "string" ? field.value_type : "");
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
  code += `${indent}${fieldAssign} = decode_${toSnakeCase(field.value_type)}(${regionVar}, _root)\n`;
  code += `${indent}decoder.leave_region(${regionVar})\n`;
  return code;
}

function generateComputedFieldEncode(field: any, valuePath: string, indent: string, endianness: string, schema: BinarySchema, parentFields: any[] = []): string {
  const generate = (at: string) => generateComputedValueEncode(field, valuePath, at, endianness, schema, parentFields);
  const { references, offsets } = definitionContextNeeds(parentFields, schema);
  if (fixedWidthOf(field.type) === undefined || !(references || offsets) || !holdsEncodedSize(field, parentFields, schema)) return generate(indent);

  // To measure it for that as well would double the work at every level of nesting
  return `${indent}if _ctx.only_sizes:\n${generateComputedWrite(field, "0", `${indent}    `, field.endianness || endianness)}`
    + `${indent}else:\n${generate(`${indent}    `)}`;
}

function generateComputedValueEncode(field: any, valuePath: string, indent: string, endianness: string, schema: BinarySchema, parentFields: any[]): string {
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
    const counted = parentFields?.find((f: any) => f.name === target);
    const outer = target.startsWith("../") ? parentPath(target) : undefined;
    let countExpr = outer ? `_ctx.parent_count(${outer.levelsUp}, "${outer.path}")` : `len(${valuePath}["${target}"])`;
    if (counted?.conditional) {
      // Nothing is written for a conditional target whose condition fails
      const written = convertConditionalToPython(counted.conditional, valuePath, { fields: parentFields!, schema });
      countExpr = `(${countExpr} if ${written} and ${valuePath}.get("${target}") is not None else 0)`;
    }
    code += `${indent}# Computed: count_of ${target}\n`;
    code += generateComputedWrite(field, countExpr, indent, e);
  } else if (computed.type === "length_of") {
    const target = computed.target;

    const selected = parseSelector(target);
    if (selected) return code + generateSelectorLength(field, selected, indent, e, schema, bitOrder);

    code += `${indent}# Computed: length_of ${target}\n`;
    code += target.startsWith("../") ? generateParentLength(field, indent, e, schema)
      : isPathIntoSibling(computed) ? generateSiblingPathLength(field, valuePath, indent, e, schema, parentFields!)
      : generateLengthCalculation(field, target, `${valuePath}["${target}"]`, valuePath, indent, bitOrder, e, schema, parentFields);
  } else if (computed.type === "crc32_of") {
    const target = computed.target;
    const selected = parseSelector(target);
    if (selected) {
      code += generateSelectorCrc32(field, selected, indent, e, schema);
    } else {
      code += `${indent}# Computed: crc32_of ${target}\n`;
      code += generateComputedWrite(field, `compute_crc32(${checksummedBytes(target, valuePath, schema, parentFields)})`, indent, e);
    }
  } else if (computed.type === "position_of") {
    const target = computed.target;
    code += `${indent}# Position computed field - write placeholder, back-patch later\n`;
    code += `${indent}_pos_${field.name} = encoder.bit_position\n`;
    code += generatePlaceholderWrite(field.type, indent, e);
    // The target may come later: the patch waits until it is written
    const selected = target ? parseSelector(target) : null;
    if (selected) {
      code += `${indent}_selected_${field.name} = ${selectedItem(selected)}\n`;
      // For first<T> and last<T>, "no such item" has a value of its own
      if (selected.selector === "corresponding") {
        code += `${indent}if _selected_${field.name} is None and not _ctx.trial_mode:\n` + selectorMissing(field, selected, `${indent}    `);
      }
      code += `${indent}_ctx.deferred_patches.append({` +
        `"local_position": _pos_${field.name}, ` +
        `"patch_type": "${field.type}", ` +
        `"endianness": "${e}", ` +
        `"operation": "selector_position", ` +
        `"owner_encoder": encoder, ` +
        `"selected": _selected_${field.name}` +
        `})\n`;
    } else if (target.startsWith("../") || isPathIntoSibling(computed)) {
      // Plain parent-ref position_of: capture the target parent's field-offset
      // dict by reference. Resolution kicks in when the parent encodes that
      // field (records the offset in the captured dict) and the resolver
      // runs at the parent's end-of-encode. A path like `head.body` starts in
      // the struct with this field itself.
      const { levelsUp: levels, path: fieldName } = isPathIntoSibling(computed) ? { levelsUp: 0, path: target } : parentPath(target);
      code += `${indent}_ctx.deferred_patches.append({` +
        `"local_position": _pos_${field.name}, ` +
        `"patch_type": "${field.type}", ` +
        `"endianness": "${e}", ` +
        `"operation": "position", ` +
        `"owner_encoder": encoder, ` +
        `"positions": _ctx.field_positions[${-(levels + 1)}], ` +
        `"field": ${JSON.stringify(fieldName)}` +
        `})\n`;
    }
  } else if (computed.type === "sum_of_sizes") {
    const terms = computed.targets.map((summed: string) => {
      const { levelsUp, path } = parentPath(summed);
      return `_ctx.summed_size(${levelsUp}, "${path}")`;
    });
    code += `${indent}# Computed: sum_of_sizes\n`;
    code += generateComputedWrite(field, terms.join(" + "), indent, e);
  } else if (computed.type === "sum_of_type_sizes") {
    // Sum encoded sizes of array items matching element_type
    const target = computed.target;
    const elementType = computed.element_type;
    const arrayName = target.replace(/^(\.\.\/)+/, "");
    const sumVar = `_computed_sum_${field.name}`;
    code += `${indent}# Computed: sum_of_type_sizes ${target} (type=${elementType})\n`;
    if (!schema.types[elementType]) {
      throw new Error(`Python generator: sum_of_type_sizes of unknown element_type '${elementType}' on field '${field.name}'`);
    }
    if (isPlacedItem(arrayName, elementType, schema)) {
      const whileMeasuring = field.type === "varlength" ? ", while_measuring=None" : "";
      code += `${indent}${sumVar} = _ctx.item_sizes("${arrayName}", "${elementType}"${whileMeasuring})\n`;
    } else {
      code += `${indent}${sumVar} = 0\n`;
      code += `${indent}_array_${field.name} = _ctx.tracked_array("${arrayName}")\n`;
      code += `${indent}for _item in _array_${field.name}.of_type("${elementType}") if _array_${field.name} else ():\n`;
      code += `${indent}    ${sumVar} += len(${pyClassName(elementType)}Encoder().encode(_item, EncodeContext(trial_mode=True)))\n`;
    }
    const offset = computed.offset || 0;
    if (offset) code += `${indent}${sumVar} += ${offset}\n`;
    code += generateComputedWrite(field, sumVar, indent, e);
  }

  return code;
}

/**
 * An expression for the bytes that a crc32_of covers: what its target holds, without prefix
 * or terminator, and nothing for a target that is not written.
 */
function checksummedBytes(target: string, valuePath: string, schema: BinarySchema, fields?: any[]): string {
  if (target.startsWith("../")) {
    const { levelsUp, path } = parentPath(target);
    return `_ctx.parent_bytes(${levelsUp}, "${path}")`;
  }
  return `_as_bytes(${valueAtPath(target, valuePath, schema, fields ?? [])})`;
}

/** An expression for what a path leads to from the struct with these fields at `valuePath`: None if something on the way is not written. */
function valueAtPath(path: string, valuePath: string, schema: BinarySchema, fields: readonly any[]): string {
  let struct = valuePath;
  const conditions = pathSteps(path, fields, schema).flatMap((step) => {
    const { conditional, name } = step.field;
    const written = conditional ? [`(${convertConditionalToPython(conditional, struct, { fields: [...step.fields], schema })})`] : [];
    struct += `["${name}"]`;
    return written;
  });
  const value = path.includes(".") ? `_value_at(${valuePath}, "${path}")` : `${valuePath}.get("${path}")`;
  return conditions.length > 0 ? `${value} if ${conditions.join(" and ")} else None` : value;
}

/**
 * The value of a struct as its computed fields and those of the types inside it may see it: a
 * field that one of these paths leads through is None if it is not written.
 */
function offeredValue(struct: string, fields: readonly any[], paths: readonly string[], schema: BinarySchema): string {
  const offered = [...new Set(paths.map((path) => path.split(".")[0]))].flatMap((name) => {
    const field = fields.find((candidate) => candidate.name === name);
    if (!field || field.computed) return [];
    const value = `${struct}.get("${name}")`;
    if (field.type === "optional") return [`"${name}": ${value}`];
    const access = `${struct}["${name}"]`;
    const further = paths.filter((path) => path.startsWith(`${name}.`)).map((path) => path.slice(name.length + 1));
    const inside = offeredValue(access, (schema.types[field.type] as any)?.sequence ?? [], further, schema);
    if (!field.conditional) return inside === access ? [] : [`"${name}": ${inside}`];
    const written = `(${convertConditionalToPython(field.conditional, struct, { fields: [...fields], schema })})`;
    return [`"${name}": ${inside === access ? `${value} if ${written}` : `${inside} if ${written} and ${value} is not None`} else None`];
  });
  return offered.length > 0 ? `{**${struct}, ${offered.join(", ")}}` : struct;
}

/** What the code for the fields of a struct has to know about that struct. */
interface StructEncodeScope {
  name: string;
  fields: any[];
  /** Whether the start of each field is kept in a variable, for the back-patches after them */
  tracksOffsets: boolean;
  schema: BinarySchema;
  endianness: string;
  bitOrder: string;
}

/** The variable with the bit position of the zero that the value is patched into */
const placeholderOf = (field: any): string => `_pos_${field.name}`;
const isBackPatched = (field: any): boolean => field.computed?.type === "position_of";

/** Python code that encodes the fields of a struct from index `first` on. */
function generateFieldsEncode(first: number, scope: StructEncodeScope, indent: string): string {
  const { name, fields, schema, endianness, bitOrder } = scope;
  let code = "";
  for (let i = first; i < fields.length; i++) {
    const field = fields[i];
    if (scope.tracksOffsets && field.name) {
      code += `${indent}_field_offset_${field.name} = encoder.byte_offset\n`;
    }
    const inside = insideRecording(field, name, fields, schema);
    code += indentLines(positionRecording(field, name, schema) + inside.start, indent);
    if (field.computed?.type === "length_of" && field.computed.from_after_field) {
      // It covers all fields that are left
      return code + generateLengthAndContent(i, scope, indent);
    }
    code += generateStructFieldEncode(field, "value", indent, endianness, schema, bitOrder, fields);
    code += indentLines(inside.end, indent);
  }
  return code;
}

/**
 * Python code that encodes a from_after_field length and what it covers. That content
 * is written to an `encoder` of its own, since its size goes first. What was noted
 * about places in it has to follow when its bytes are added to the encoder around it.
 */
function generateLengthAndContent(index: number, scope: StructEncodeScope, indent: string): string {
  const { fields, schema, endianness } = scope;
  const field = fields[index];
  const covered = fields.slice(index + 1);
  const uniq = `${field.name}_${_varCounter++}`;
  const written = field.conditional ? convertConditionalToPython(field.conditional, "value", { fields, schema }) : undefined;
  const { references, offsets } = definitionContextNeeds(covered, schema);

  let code = `${indent}# What follows ${field.computed.from_after_field}, whose size goes first\n`;
  if (references) code += `${indent}_first_patch_${uniq} = len(_ctx.deferred_patches)\n`;
  if (offsets) {
    const width = fixedWidthOf(field.type);
    if (width === undefined) {
      throw new Error(`Python generator: cannot tell the positions of what '${field.name}' covers: the width of that length depends on them`);
    }
    code += `${indent}_start_${uniq} = encoder.byte_offset + ${written ? `(${width} if ${written} else 0)` : width}\n`;
    code += `${indent}_ctx.absolute_byte_offset += _start_${uniq}\n`;
  }
  code += `${indent}_outer_${uniq} = encoder\n`;
  code += `${indent}encoder = encoder.begin_content()\n`;
  code += generateFieldsEncode(index + 1, scope, indent);
  code += `${indent}_length_${uniq} = encoder.whole_byte_length()\n`;
  code += `${indent}_content_${uniq} = encoder\n`;
  code += `${indent}encoder = _outer_${uniq}\n`;
  if (offsets) code += `${indent}_ctx.absolute_byte_offset -= _start_${uniq}\n`;

  const length = `_length_${uniq}${field.computed.offset ? ` + ${field.computed.offset}` : ""}`;
  if (written) code += `${indent}if ${written}:\n`;
  code += generateComputedWrite(field, length, written ? indent + "    " : indent, field.endianness || endianness);

  if (references) code += `${indent}_ctx.move_patches(_first_patch_${uniq}, encoder, encoder.byte_offset)\n`;
  if (scope.tracksOffsets) {
    for (const f of covered) {
      if (f.name) code += `${indent}_field_offset_${f.name} += encoder.byte_offset\n`;
      if (!isBackPatched(f)) continue;
      if (f.conditional) code += `${indent}if ${placeholderOf(f)} is not None:\n    `;
      code += `${indent}${placeholderOf(f)} += encoder.byte_offset * 8\n`;
    }
  }
  return code + `${indent}encoder.append_content(_content_${uniq})\n`;
}

/** What a selector (`../items[first<Chunk>].payload`) picks, and the path from there. */
interface SelectorTarget {
  arrayPath: string;
  selector: "first" | "last" | "corresponding";
  filterType: string;
  path: string[];
}

/** Returns null for a target without a selector. */
function parseSelector(target: unknown): SelectorTarget | null {
  if (typeof target !== "string") return null;
  const m = target.match(/^(?:\.\.\/)*([^[]+)\[(first|last|corresponding)<(\w+)>\](?:\.(.+))?$/);
  return m && { arrayPath: m[1], selector: m[2] as SelectorTarget["selector"], filterType: m[3], path: m[4]?.split(".") ?? [] };
}

/** An expression for the item a selector picks, or None. */
function selectedItem({ arrayPath, selector, filterType }: SelectorTarget): string {
  return `_ctx.select("${arrayPath}", "${selector}", "${filterType}")`;
}

/** The statement for a selector that found no item: there is no value to write. */
function selectorMissing(field: any, { arrayPath, selector, filterType }: SelectorTarget, indent: string): string {
  const message = `Field '${field.name}': ${field.computed.type} found no ${selector}<${filterType}> in '${arrayPath}'`;
  return `${indent}raise BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(message)})\n`;
}

/**
 * Statements that set `resultVar` from the item a selector picks, with `fromItem` for
 * that item. A trial encode only sizes the output and may run without the struct that
 * has the array, so it carries on with 0.
 */
function generateFromSelected(field: any, selected: SelectorTarget, resultVar: string, fromItem: string, indent: string): string {
  const itemVar = `_selected_${field.name}`;
  return (
    `${indent}${itemVar} = ${selectedItem(selected)}\n` +
    `${indent}if ${itemVar} is not None:\n` +
    `${indent}    ${resultVar} = ${fromItem}\n` +
    `${indent}elif _ctx.trial_mode:\n` +
    `${indent}    ${resultVar} = 0\n` +
    `${indent}else:\n` +
    selectorMissing(field, selected, `${indent}    `)
  );
}

/** An expression for the value of a selected item, or of a field in it. */
function selectedValue(field: any, { path, filterType }: SelectorTarget, schema: BinarySchema): string {
  const item = `_selected_${field.name}.value`;
  return path.length === 0 ? item : valueAtPath(path.join("."), item, schema, (schema.types[filterType] as any)?.sequence ?? []);
}

function encodedSelectedItem(field: any, selected: SelectorTarget, schema: BinarySchema): string {
  return `${pyClassName(selected.filterType)}Encoder().encode(${selectedValue(field, selected, schema)}, EncodeContext(trial_mode=True))`;
}

/** Python's name for the encoding in which a length_of field counts the bytes of a string. */
function lengthTargetPyEncoding(field: any, parentFields: any[] | undefined, schema: BinarySchema): string {
  // The length is the same for both byte orders, but "utf-16" itself would add a byte order mark
  return pyEncodingName(lengthTargetEncoding(field, parentFields, schema), "big_endian");
}

/** length_of a selected item, or of a field in it. */
function generateSelectorLength(field: any, selected: SelectorTarget, indent: string, endianness: string, schema: BinarySchema, bitOrder: string): string {
  const lengthVar = `_computed_length_${field.name}`;
  const path = selected.path.join(".");
  const target: any = path && !field.computed.encoding ? fieldOfType(selected.filterType, path, schema) : undefined;
  let measure = "";
  let length: string;
  if (!path && isPlacedItem(selected.arrayPath, selected.filterType, schema)) {
    const whileMeasuring = field.type === "varlength" ? "None" : Math.max(0, -(field.computed.offset ?? 0));
    length = `_ctx.item_size(_selected_${field.name}, while_measuring=${whileMeasuring})`;
  } else if (!path) {
    length = `len(${encodedSelectedItem(field, selected, schema)})`;
  } else if (target && hasEncodedLength(target, schema)) {
    const item = `_selected_${field.name}.value`;
    const fields = (schema.types[selected.filterType] as any).sequence;
    measure = indentLines(generateMeasureFunction(`_size_${field.name}`, path, target, fields, item, endianness, schema, bitOrder), indent);
    length = `_size_${field.name}(EncodeContext(trial_mode=True))`;
  } else {
    length = `_logical_length(${selectedValue(field, selected, schema)}, ${JSON.stringify(lengthTargetPyEncoding(field, undefined, schema))})`;
  }
  const { offset } = field.computed;
  return (
    measure +
    generateFromSelected(field, selected, lengthVar, length + (offset ? ` + ${offset}` : ""), indent) +
    generateComputedWrite(field, lengthVar, indent, endianness)
  );
}

/** crc32_of the bytes that a field of a selected item holds. */
function generateSelectorCrc32(field: any, selected: SelectorTarget, indent: string, endianness: string, schema: BinarySchema): string {
  const crcVar = `_crc_val_${field.name}`;
  return (
    generateFromSelected(field, selected, crcVar, `compute_crc32(_as_bytes(${selectedValue(field, selected, schema)}))`, indent) +
    generateComputedWrite(field, crcVar, indent, endianness)
  );
}

/** length_of a field inside another field of the same struct, like `head.name`. */
function generateSiblingPathLength(field: any, valuePath: string, indent: string, endianness: string, schema: BinarySchema, fields: any[]): string {
  const { target, encoding, offset = 0 } = field.computed;
  const measured = pathSteps(target, fields, schema).at(-1)?.field;
  // The struct has told its context the encoded sizes that something asks for
  if (measured && !encoding && hasEncodedLength(measured, schema)) return generateParentLength(field, indent, endianness, schema);
  const lengthVar = `_computed_length_${field.name}`;
  const length = `_logical_length(${valueAtPath(target, valuePath, schema, fields)}, ${JSON.stringify(lengthTargetPyEncoding(field, fields, schema))})`;
  return `${indent}${lengthVar} = ${length}${offset ? ` + ${offset}` : ""}\n` + generateComputedWrite(field, lengthVar, indent, endianness);
}

/** length_of a field of a struct around this one, or of what this one told the context about itself. */
function generateParentLength(field: any, indent: string, endianness: string, schema: BinarySchema): string {
  const { target, encoding, offset = 0 } = field.computed;
  const lengthVar = `_computed_length_${field.name}`;
  const path = target.replace(/^(\.\.\/)+/, "");
  const levels = (target.length - path.length) / 3;
  const args = [levels, JSON.stringify(path), JSON.stringify(lengthTargetPyEncoding(field, undefined, schema))];
  if (encoding) {
    args.push("text=True");
  } else if (field.type === "varlength") {
    args.push("while_measuring=None");
  } else if (offset < 0) {
    args.push(`while_measuring=${-offset}`);
  }
  return `${indent}${lengthVar} = _ctx.parent_length(${args.join(", ")})${offset ? ` + ${offset}` : ""}\n`
    + generateComputedWrite(field, lengthVar, indent, endianness);
}

function generateLengthCalculation(field: any, target: string, targetAccess: string, valuePath: string, indent: string, bitOrder: string, endianness: string, schema: BinarySchema, parentFields?: any[]): string {
  let code = '';
  const outerIndent = indent;
  const lengthVar = `_computed_length_${field.name}`;
  const encoding = JSON.stringify(lengthTargetPyEncoding(field, parentFields, schema));
  const offset = field.computed.offset || 0;

  // Look up the target field's static type AND full field def in the parent
  // struct's sequence. The field def is what we need for inline DU/choice/array
  // trial encoding; the type name is what we need to dispatch to a top-level
  // encoder class.
  let targetType: string | undefined;
  let targetFieldDef: any = undefined;
  if (parentFields) {
    const tf = parentFields.find((f: any) => f && f.name === target);
    if (tf) {
      targetFieldDef = tf;
      targetType = (tf as any).type;
    }
  }

  if (!field.computed.encoding && placedSizeFields(parentFields ?? [], schema).includes(targetFieldDef)) {
    return `${indent}${lengthVar} = ${placedSizeVar(targetFieldDef, schema)}.get(_ctx.trial_mode, _ctx.measuring)${offset ? ` + ${offset}` : ""}\n`
      + generateComputedWrite(field, lengthVar, indent, endianness);
  }

  // Nothing is written for a conditional target whose condition fails
  if (targetFieldDef?.conditional) {
    const written = convertConditionalToPython(targetFieldDef.conditional, valuePath.split('.')[0], { fields: parentFields!, schema });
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
  //   4. Fallback: _logical_length of the runtime
  // Only inline DU/choice need trial-encoding for length_of — arrays use
  // element count (len(list)), strings use UTF-8 byte length, bytes use len().
  // Those scalar cases are handled by the fallback below.
  const isInlineComposite = targetFieldDef && (
    targetFieldDef.type === 'discriminated_union' ||
    targetFieldDef.type === 'choice'
  );

  const isHeld = targetFieldDef && !field.computed.encoding && heldFields(parentFields!, schema, true).includes(targetFieldDef);
  const condition = isHeld ? holdCondition(targetFieldDef, schema) : undefined;
  if (condition) {
    code += `${indent}if ${condition}:\n${indent}    ${lengthVar} = ${heldVar(targetFieldDef, schema)}.size(encoder, _ctx.measuring())\n${indent}else:\n`;
    indent += "    ";
  }

  if (field.computed.encoding) {
    code += `${indent}${lengthVar} = _logical_length(_target_val_${field.name}, ${encoding})\n`;
  } else if (isHeld && !condition) {
    code += `${indent}${lengthVar} = ${heldVar(targetFieldDef, schema)}.size(encoder)\n`;
  } else if (resolvedType && schema.types[resolvedType]) {
    // Schema-typed target — trial-encode via the dedicated encoder.
    const encClass = `${pyClassName(resolvedType)}Encoder`;
    const context = needsEncodeContext(resolvedType, schema) ? ", _ctx.measuring()" : "";
    code += `${indent}${lengthVar} = len(${encClass}().encode(_target_val_${field.name}${context}))\n`;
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
    code += `${indent}${lengthVar} = _logical_length(_target_val_${field.name}, ${encoding})\n`;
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
    return `${indent}encoder.write_bits(${valueExpr}, ${field.size})\n`;
  }
  const lengthType = field.type === "varlength" ? `varlength_${field.encoding || "der"}` : field.type;
  return generateLengthPrefixEncode(lengthType, valueExpr, indent, endianness);
}

function generatePatchCall(fieldType: string, positionVar: string, valueExpr: string, indent: string, endianness: string): string {
  return `${indent}encoder.patch_length(${positionVar}, ${valueExpr}, "${fieldType}", ${pyEndianness(endianness)})\n`;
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

  // A const field is read like any other, then compared with the schema's value.
  if (field.const !== undefined) {
    const { const: expected, conditional: _handled, ...plain } = field;
    code += generateFieldDecode(plain, resultPath, indent, endianness, schema, bitOrder);
    code += `${indent}if ${fieldAssign} != ${JSON.stringify(expected)}:\n`;
    code += `${indent}    raise BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(constMismatchMessage(field))} + repr(${fieldAssign}))\n`;
    return code;
  }

  // field_id_delta: read the wire delta, then reconstruct the absolute id by
  // adding the running accumulator. The decoded value is the absolute id.
  if (field.computed?.type === "field_id_delta") {
    const e = field.endianness || endianness;
    let readExpr: string;
    switch (field.type) {
      case "bit": readExpr = `decoder.read_bits(${field.size})`; break;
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
    const bits = fieldIdBits(field);
    code += `${indent}__field_id_acc += ${readExpr}\n`;
    code += `${indent}if __field_id_acc >> ${bits}:\n`;
    code += `${indent}    raise BinSchemaError(ErrorCode.INVALID_VALUE, f"Field id {__field_id_acc} does not fit in ${bits} bits")\n`;
    code += `${indent}${fieldAssign} = __field_id_acc\n`;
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
    case "int":
      code += `${indent}${fieldAssign} = decoder.read_signed_bits(${field.size})\n`;
      break;
    case "bit":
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
      code += generateBackReferenceDecode(field, fieldAssign, indent, endianness, schema);
      break;

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
      return assertNever(fieldType, "Python field decoding");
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
  const encoding = pyEncodingName(field.encoding || "utf8", field.endianness || endianness);
  const isUtf16 = field.encoding === "utf16";
  const decode = (bytes: string) => `${indent}${fieldAssign} = _decode_text(${bytes}, "${encoding}")\n`;
  switch (field.kind) {
    case "length_prefixed":
      return generateLengthPrefixDecode(pyLengthPrefixType(field), "_str_len", indent, endianness)
        + decode("decoder.read_bytes_slice(_str_len)");
    case "null_terminated":
      return decode(`decoder.read_terminated_bytes(${isUtf16 ? 2 : 1})`);
    case "fixed":
      return decode(`_until_zero(decoder.read_bytes_slice(${field.length}), ${isUtf16 ? 2 : 1})`);
    // Another field, read before this one, holds the length
    case "field_referenced":
      return `${indent}_str_len = ${pyFieldAccessWithRootFallback(field.length_field)}\n`
        + decode("decoder.read_bytes_slice(_str_len)");
    default:
      throw new Error(`Unknown string kind: ${field.kind}`);
  }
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
      code += `${indent}${countVar} = ${convertCountToPython(countExpr, resultPath)}\n`;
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
    const itemFrameVar = `_item_frame_${uid}`;
    code += generateLengthPrefixDecode(itemLengthType, itemByteLenVar, indent + '    ', endianness);
    code += `${indent}    ${itemFrameVar} = decoder.enter_frame(${itemByteLenVar})\n`;
    code += itemCode;
    code += `${indent}    decoder.leave_frame(${itemFrameVar})\n`;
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
  if (budget) {
    code += `${indent}_budget_frame = decoder.enter_frame(${pyFieldAccessWithRootFallback(budget)})\n`;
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
        code += `${indent}_disc_val = decoder.peek_uint8()\n`;
        break;
      case "uint16":
        code += `${indent}_disc_val = decoder.peek_uint16(${pyEndianness(e)})\n`;
        break;
      case "uint32":
        code += `${indent}_disc_val = decoder.peek_uint32(${pyEndianness(e)})\n`;
        break;
    }
  } else if (field.discriminator?.field) {
    // Discriminator references a previously decoded field
    const discField = field.discriminator.field;
    const rp = resultPath || 'result';
    code += `${indent}_disc_val = ${pyFieldAccessWithRootFallback(discField)}\n`;
  }

  code += pyVariantChain(variants, "_disc_val", field.discriminator?.peek !== undefined, indent, (variant, inner) =>
    `${inner}${fieldAssign} = {"type": "${variant.type}", "value": decode_${toSnakeCase(variant.type)}(decoder, _root)}\n`,
    "Unknown discriminator value");
  if (budget) {
    code += `${indent}decoder.skip_frame(_budget_frame)\n`;
  }

  return code;
}

/**
 * An if/elif chain over the variants of a union: `emit` gives the code for the first
 * one whose `when` holds for `value`, a Python expression: an int when it was peeked at.
 * The fallback, a variant without a `when`, takes what is left; without one that is an
 * INVALID_VARIANT error.
 */
function pyVariantChain(
  variants: any[],
  value: string,
  isPeeked: boolean,
  indent: string,
  emit: (variant: any, indent: string) => string,
  noMatch: string
): string {
  let code = "";
  for (const variant of variants.filter((v) => v.when)) {
    const condition = convertWhenToPython(variant.when, value, isPeeked);
    code += `${indent}${code === "" ? "if" : "elif"} ${condition}:\n${emit(variant, indent + "    ")}`;
  }
  const fallback = variants.find((v) => !v.when);
  code += `${indent}else:\n`;
  return code + (fallback
    ? emit(fallback, indent + "    ")
    : `${indent}    raise BinSchemaError(ErrorCode.INVALID_VARIANT, f"${noMatch}: {${value}}")\n`);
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
    code += generateEnumCheck(field.type, fieldAssign, indent);
  } else if ('sequence' in typeDef || (typeDef as any).type === 'back_reference' || nestingTypes(schema).has(field.type)) {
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
  } else if (isBuiltinFieldType((typeDef as any).type)) {
    // Alias of a built-in type (e.g. a named uint16)
    code += generateFieldDecode({ ...typeDef, name: undefined }, fieldAssign, indent, endianness, schema, bitOrder);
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
  const schema = inlineComputedNumbers(inlineOptionals(impliedLengths(monomorphizeTemplates(schemaInput))));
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
  lines.push(`from ${runtimeModule} import BitStreamEncoder, BitStreamDecoder, SeekableBitStreamDecoder, compute_crc32, EncodeContext, BinSchemaError, ErrorCode, _FieldSize, _HeldField, _as_bytes, _decode_text, _encode_text, _logical_length, _referenced, _until_zero, _value_at${codecImport}`);
  lines.push(``);
  lines.push(``);

  // Generate code for each type
  for (const [name, typeDef] of Object.entries(schema.types)) {
    if (name.includes('<')) continue; // Skip generic templates

    if ('sequence' in typeDef) {
      // Composite type
      lines.push(...generateStructCode(name, typeDef, schema, defaultEndianness, defaultBitOrder));
    } else if (isEnumType(typeDef)) {
      lines.push(...generateEnumCode(name, typeDef as any, schema, defaultEndianness));
    } else if ((typeDef as any).type === 'back_reference') {
      lines.push(...generateBackReferenceTypeCode(name, typeDef as any, schema, defaultEndianness, defaultBitOrder));
    } else {
      lines.push(...generateValueTypeCode(name, typeDef, schema, defaultEndianness, defaultBitOrder));
    }
    lines.push(``);
    lines.push(``);
  }

  let code = lines.join("\n");
  if (code.includes("_expr.")) {
    const imports = `from ${runtimeModule} import BitStreamEncoder`;
    code = code.replace(imports, `from ${runtimeModule} import expr as _expr\n${imports}`);
  }

  return {
    code,
    typeName,
  };
}

/** The statements that refuse a value for a field that the encoder computes. */
function refuseComputedFields(fields: any[], struct: string, indent: string): string[] {
  return fields.filter((field) => field.computed).flatMap(({ name }) => [
    `${indent}if "${name}" in ${struct}:`,
    `${indent}    raise BinSchemaError(ErrorCode.INVALID_VALUE, "Field '${name}' is computed and cannot be set manually")`,
  ]);
}

/**
 * Generate encoder class and decode function for a struct type
 */
function generateStructCode(name: string, typeDef: any, schema: BinarySchema, endianness: string, bitOrder: string): string[] {
  _varCounter = 0; // Reset counter for each struct
  const lines: string[] = [];
  const className = pyClassName(name);
  const fields = typeDef.sequence || [];

  // Encoder class
  lines.push(`class ${className}Encoder(BitStreamEncoder):`);
  lines.push(`    def __init__(self):`);
  lines.push(`        super().__init__("${bitOrder}")`);
  lines.push(``);
  const { references } = encodeContextNeeds(name, schema);
  lines.push(...encodeEntryPoint("dict[str, Any]", bitOrder, needsEncodeContext(name, schema)));
  if (references) {
    lines.push(`        _first_patch = len(_ctx.deferred_patches)`);
  }
  const scope = structScope(name, fields, "value", schema, endianness, bitOrder);
  if (scope.enter) lines.push(indentLines(scope.enter, "        ").trimEnd());
  if (pathsForOuter(fields, schema).length > 0) lines.push(`        _inside = _ctx.take_inside()`);

  lines.push(...refuseComputedFields(fields, "value", "        "));

  // Collect position_of fields for back-patching
  const positionOfFields = fields.filter((f: any) => f.computed?.type === "position_of");
  const needsFieldTracking = positionOfFields.length > 0;

  // Stateful accumulator for field_id_delta computed fields (Thrift-style field-id
  // deltas). One per struct, advances only for fields actually emitted.
  if (fields.some((f: any) => f.computed?.type === "field_id_delta")) {
    lines.push(`        __field_id_acc = 0`);
  }

  // Placeholders of fields that may be left out, for the back-patches below
  for (const f of positionOfFields) {
    if (f.conditional) lines.push(`        ${placeholderOf(f)} = None`);
  }

  const scopeOfFields = { name, fields, tracksOffsets: needsFieldTracking, schema, endianness, bitOrder };
  lines.push(generateFieldsEncode(0, scopeOfFields, "        ").trimEnd());

  // Mark end of encoding for field offset tracking
  if (needsFieldTracking) {
    lines.push(`        _field_offset__end = encoder.byte_offset`);
  }

  // A conditional field has a placeholder only when its condition held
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

    // Selectors and ../field paths go through the context: generateComputedEncode
    // looked them up, or left a patch for later.
    if (target.includes('/') || parseSelector(target) || isPathIntoSibling(pfAny.computed)) return lines;

    lines.push(`        # Back-patch position_of ${target}`);
    lines.push(generatePatchCall(pfAny.type, `_pos_${pfAny.name}`, `_ctx.absolute_byte_offset + _field_offset_${target}`, '        ', e));
    return lines;
  };
  for (const pf of positionOfFields) pushPatch(pf, positionPatch(pf));

  if (references) {
    // What still waits (for an array around this struct, say) is left to the
    // encoder around this one
    lines.push(indentLines(scope.leave, "        ").trimEnd());
    lines.push(`        _ctx.resolve_patches(encoder, _first_patch)`);
  }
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
      lines.push(...generateInstanceDecode(inst, schema, '    ', endianness));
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
function generateInstanceDecode(inst: any, schema: BinarySchema, indent: string, endianness: string): string[] {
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
    lines.push(`${indent}    raise BinSchemaError(ErrorCode.SCHEMA_MISMATCH, f"Instance '${name}' position field '${position}' is not numeric (got {type(_pos).__name__})")`);
  } else {
    throw new Error(`Unsupported instance position type for '${name}': ${JSON.stringify(position)}`);
  }

  // 2. Alignment validation
  if (alignment && alignment > 1) {
    lines.push(`${indent}if _pos % ${alignment} != 0:`);
    lines.push(`${indent}    raise BinSchemaError(ErrorCode.ALIGNMENT_REQUIRED, f"Instance '${name}' position {_pos} not aligned to ${alignment} bytes")`);
  }

  // 3. Seek and decode
  lines.push(`${indent}decoder.seek(_pos)`);

  if (typeof instType === 'string') {
    // Resolve alias chain in case instType is a wrapper around a primitive.
    let resolved: string = instType;
    let resolvedEndianness = endianness;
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
    if (union.byte_budget) {
      lines.push(`${indent}_budget_frame = decoder.enter_frame(${pyPositionPath(union.byte_budget.field)})`);
    }
    // Resolve discriminator value
    if (union.discriminator.field) {
      lines.push(`${indent}_disc = ${pyPositionPath(union.discriminator.field)}`);
    } else if (union.discriminator.peek) {
      const peekType = union.discriminator.peek;
      const peekEnd = union.discriminator.endianness || endianness;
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
    lines.push(pyVariantChain(union.variants, "_disc", union.discriminator.peek !== undefined, indent, (variant, inner) =>
      `${inner}result["${name}"] = {"type": "${variant.type}", "value": decode_${toSnakeCase(variant.type)}(decoder, _root)}\n`,
      `Unknown discriminator value for instance '${name}'`).trimEnd());
    if (union.byte_budget) lines.push(`${indent}decoder.skip_frame(_budget_frame)`);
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
  const inMessage = rootPath(path);
  return inMessage === undefined ? `_referenced(result, "${path}")` : `_referenced(_root, "${inMessage}")`;
}

function generateEnumCode(name: string, typeDef: any, schema: BinarySchema, endianness: string): string[] {
  const lines: string[] = [];
  const className = pyClassName(name);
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
  lines.push(...encodeEntryPoint("int", bitOrder, false));
  lines.push(generateEnumCheck(name, "value", "        ").trimEnd());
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
  lines.push(``);

  // Used where a union holds the enum
  lines.push(`def decode_${toSnakeCase(name)}(decoder: BitStreamDecoder, _root: dict[str, Any] | None = None) -> int:`);
  lines.push(generateTypeRefDecode({ type: name }, "result", "    ", endianness, schema, bitOrder));
  lines.push(`    return result`);
  lines.push(``);

  // Decoder class
  lines.push(`class ${className}Decoder(SeekableBitStreamDecoder):`);
  lines.push(`    def __init__(self, data: bytes | bytearray | list[int]):`);
  lines.push(`        super().__init__(data, "${bitOrder}")`);
  lines.push(``);
  lines.push(`    def decode(self) -> int:`);
  lines.push(`        return decode_${toSnakeCase(name)}(self)`);

  return lines;
}

/** The encoder class, decode function and decoder class of a type that is no struct, by which a union can hold it too. */
function generateValueTypeCode(name: string, typeDef: any, schema: BinarySchema, endianness: string, bitOrder: string): string[] {
  const className = pyClassName(name);
  // Named types are no Python types that an annotation could refer to
  const valueType = typeDef.type === "array" ? "list" : isBuiltinFieldType(typeDef.type) ? mapFieldToPythonType(typeDef, { ...schema, types: {} }) : "Any";
  const definition = { ...typeDef, name: undefined };
  // No frame of its own: `../` in a variant starts from the struct the union is in
  const { references } = encodeContextNeeds(name, schema);
  const resolves = references && typeDef.type === "array";

  const lines = [
    `class ${className}Encoder(BitStreamEncoder):`,
    `    def __init__(self):`,
    `        super().__init__("${bitOrder}")`,
    ``,
    ...encodeEntryPoint(valueType, bitOrder, needsEncodeContext(name, schema)),
    ...(resolves ? [`        _first_patch = len(_ctx.deferred_patches)`] : []),
    generateFieldEncode(definition, "value", "        ", endianness, schema, bitOrder),
    ...(resolves ? [`        _ctx.resolve_patches(encoder, _first_patch)`] : []),
    ``,
    `def decode_${toSnakeCase(name)}(decoder: BitStreamDecoder, _root: dict[str, Any] | None = None) -> ${valueType}:`,
  ];
  const bodyStart = lines.length;
  lines.push(
    `    result: Any = None`,
    generateFieldDecode(definition, "result", "    ", endianness, schema, bitOrder),
    `    return result`,
  );
  guardNesting(lines, bodyStart, name, schema);
  lines.push(
    ``,
    `class ${className}Decoder(SeekableBitStreamDecoder):`,
    `    def __init__(self, data: bytes | bytearray | list[int]):`,
    `        super().__init__(data, "${bitOrder}")`,
    ``,
    `    def decode(self) -> ${valueType}:`,
    `        return decode_${toSnakeCase(name)}(self)`,
  );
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

/**
 * `encode`, and the start of `encode_content`, which writes the value without
 * finishing the last byte so that whatever comes next can go on from there.
 */
function encodeEntryPoint(valueType: string, bitOrder: string, needsContext: boolean): string[] {
  const context = needsContext ? ", _ctx: EncodeContext | None = None" : "";
  return [
    `    def encode(self, value: ${valueType}, _ctx: EncodeContext | None = None) -> bytes:`,
    `        encoder = BitStreamEncoder("${bitOrder}")`,
    ...(needsContext
      ? [
        `        context = EncodeContext() if _ctx is None else _ctx`,
        `        self.encode_content(encoder, value, context)`,
        `        if _ctx is None:`,
        `            context.require_resolved()`,
      ]
      : [`        self.encode_content(encoder, value)`]),
    `        return encoder.finish()`,
    ``,
    `    def encode_content(self, encoder: BitStreamEncoder, value: ${valueType}${context}) -> None:`,
    `        """Write the value to an encoder from begin_nested."""`,
    ...(needsContext ? [`        if _ctx is None:`, `            _ctx = EncodeContext()`] : []),
  ];
}

/**
 * Write a value with the encoder class of its type, from the bit `encoder` is at.
 * Offsets that were recorded meanwhile are made relative to `encoder`.
 */
function generateNestedEncode(typeName: string, valueExpr: string, schema: BinarySchema, indent: string): string {
  const { references, offsets } = encodeContextNeeds(typeName, schema);
  const context = references || offsets ? ", _ctx" : "";
  const lines = [`_nested = encoder.begin_nested()`];
  if (references) lines.push(`_sub_pos_before = encoder.byte_offset`, `_sub_dp_before = len(_ctx.deferred_patches)`);
  if (offsets) lines.push(`_saved_abs_off = _ctx.absolute_byte_offset`, `_ctx.absolute_byte_offset += encoder.byte_offset`);
  lines.push(`${pyClassName(typeName)}Encoder().encode_content(_nested, ${valueExpr}${context})`);
  if (offsets) lines.push(`_ctx.absolute_byte_offset = _saved_abs_off`);
  lines.push(`encoder.end_nested(_nested)`);
  if (references) {
    lines.push(`_ctx.move_patches(_sub_dp_before, encoder, _sub_pos_before)`);
  }
  return lines.map((line) => `${indent}${line}\n`).join("");
}

/** Remember where a value of a named type starts, if a later back_reference may point to it. */
function generateValueRecording(typeName: string, valueExpr: string, schema: BinarySchema, indent: string): string {
  if (!isPointedTo(typeName, schema)) return '';
  return `${indent}_ctx.record_value(_ctx.value_key(${pyClassName(typeName)}Encoder(), ${valueExpr}), encoder${pointsToLatest(schema) ? ", latest=True" : ""})\n`;
}

/** The type that a back_reference points to, which has an encoder class and a decode function of its own. */
function pointerTarget(definition: any, schema: BinarySchema): string {
  const target = finalType(definition.target_type, schema.types as Record<string, any>);
  const typeDef = schema.types[target] as any;
  if (!typeDef || !('sequence' in typeDef || ["string", "array", "discriminated_union"].includes(typeDef.type))) {
    throw new Error(`Python generator does not support a back_reference to '${definition.target_type}'`);
  }
  return target;
}

/**
 * Encode a back_reference (DNS-style label compression). If the value was written before
 * (its bytes are in the context), at an offset that fits, this is a pointer to it.
 * Otherwise it is the value in full, or an error where the decoder expects a pointer.
 */
function generateBackReferenceEncode(definition: any, valueExpr: string, indent: string, endianness: string, schema: BinarySchema): string {
  const { storage, size, mask, marker, relative } = pointerLayout(definition);
  const target = pointerTarget(definition, schema);
  const endiannessArg = storage === "uint8" ? "" : `, "${definition.endianness || endianness}"`;
  const inFull = generateNestedEncode(target, valueExpr, schema, "    ").trimEnd();
  const lines = [
    `_key = _ctx.value_key(${pyClassName(target)}Encoder(), ${valueExpr})`,
    `_offset = _ctx.written_at(_key)`,
    ...(relative ? [
      `if _offset is not None:`,
      `    # Not negative: a value that is only measured may seem to come before its target`,
      `    _offset = max(0, _ctx.absolute_byte_offset + encoder.byte_offset + ${size} - _offset)`,
    ] : []),
    `if _offset is not None and _offset & ${mask} == _offset:`,
    `    encoder.write_${storage}(${marker} | _offset${endiannessArg})`,
    ...(isRequiredPointer(definition, schema) ? [
      `elif _key is None:`,
      `    # For the key of a value around this one`,
      inFull,
      `elif _ctx.trial_mode:`,
      `    # What it points to may come once this is written`,
      `    encoder.write_${storage}(${marker}${endiannessArg})`,
      `else:`,
      `    raise BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(nothingToPointTo(definition))})`,
    ] : [
      `else:`,
      `    _ctx.record_value(_key, encoder${pointsToLatest(schema) ? ", latest=True" : ""})`,
      inFull,
    ]),
  ];
  return indentLines(lines.join("\n") + "\n", indent);
}

/** Decode the value that a back_reference points to, and go on behind the pointer. */
function generateBackReferenceDecode(definition: any, fieldAssign: string, indent: string, endianness: string, schema: BinarySchema): string {
  const { storage, mask, relative } = pointerLayout(definition);
  const lines = [
    `_ref_val = decoder.read_${storage}(${storage === "uint8" ? "" : `"${definition.endianness || endianness}"`})`,
    `_offset = ${relative ? "decoder.position - " : ""}(_ref_val & ${mask})`,
    `_saved_pos = decoder.position`,
    `_saved_view = decoder.view_input()`,
    `decoder.seek(_offset)`,
    `${fieldAssign} = decode_${toSnakeCase(pointerTarget(definition, schema))}(decoder, _root)`,
    `decoder.seek(_saved_pos)`,
    `decoder.restore_view(_saved_view)`,
  ];
  return lines.map((line) => `${indent}${line}\n`).join("");
}

/** Generate encoder/decoder for a back_reference type. */
function generateBackReferenceTypeCode(
  name: string,
  typeDef: any,
  schema: BinarySchema,
  endianness: string,
  bitOrder: string
): string[] {
  const lines: string[] = [];
  const className = pyClassName(name);

  lines.push(`class ${className}Encoder(BitStreamEncoder):`);
  lines.push(`    def __init__(self):`);
  lines.push(`        super().__init__("${bitOrder}")`);
  lines.push(``);
  lines.push(...encodeEntryPoint("Any", bitOrder, true));
  lines.push(generateBackReferenceEncode(typeDef, "value", "        ", endianness, schema).trimEnd());
  lines.push(``);

  lines.push(`def decode_${toSnakeCase(name)}(decoder: BitStreamDecoder, _root: dict[str, Any] | None = None) -> Any:`);
  const bodyStart = lines.length;
  lines.push(generateBackReferenceDecode(typeDef, "_result", "    ", endianness, schema).trimEnd());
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
