/**
 * Size Calculation Code Generation
 *
 * Generates calculateSize() methods for encoder classes.
 * Used for:
 * - computed lengths of composite targets
 * - Buffer pre-allocation optimization
 * - Test validation: the corpus runner compares it with every encoded length
 *
 * Sizes are added up from the value where each field's width follows from the
 * field alone. Where it does not (bits that pack with their neighbours, the
 * output of a compressor, a back-reference), the generated method encodes the
 * value and returns the length: see `mustEncodeToMeasure`.
 */

import type { Field, BinarySchema } from "../../schema/binary-schema.js";
import { encoderClassName, valueTypeName } from "./type-utils.js";
import { convertConditionalToTypeScript, generatePresenceCheck, isFieldConditional } from "./conditional.js";
import { deltaBetween, deltaOperand, deltaZero } from "./delta.js";
import { hasBackReferences } from "../encode-context.js";
import { fieldsOf, lengthTargetEncoding, measuresInContext } from "../length-target.js";
import { bitWidthOf, fixedWidthOf, hasPadding, joinBitRuns, mayStartMidByte, measurableFields, measuredSibling, mustEncodeToMeasure, refusePaddingBehindLength } from "../measurable-size.js";
import { assertNever, isBuiltinFieldType } from "../../schema/field-types.js";

/** The locals with the size of a field, by its name, for the fields that a length counted before them measures. */
type KnownSizes = ReadonlyMap<string, string>;

/**
 * Where a size is added up, for values with padding: the expression for the place in the
 * message that the total counts from, or nothing if the total is a place in the message
 * itself, and the context for values that take one.
 */
export interface Place {
  start?: string;
  context: string;
}

/** That of a calculateSize() method. */
const OWN_PLACE: Place = { start: "context.byteOffset", context: "context" };

function positionIn(place: Place, total: string): string {
  return place.start === undefined ? total : `${place.start} + ${total}`;
}

/** The context argument for the size of a value that starts where `total` got to. Only one with padding takes that. */
export function sizeArgument(typeName: string, total: string, place: Place, schema: BinarySchema): string {
  return hasPadding({ type: typeName }, schema) ? `, { ...${place.context}, byteOffset: ${positionIn(place, total)} }` : "";
}

/** Expression for the encoded size of a field of a named type, 0 if it is not written. */
function siblingSize(sibling: any, schema: BinarySchema, objectPath: string, containingFields: Field[]): string {
  const valueExpr = `${objectPath}.${sibling.name}`;
  return whereWritten(sibling, `new ${encoderClassName(sibling.type)}().calculateSize(${valueExpr})`, schema, objectPath, containingFields);
}

function whereWritten(sibling: any, length: string, schema: BinarySchema, objectPath: string, containingFields: Field[]): string {
  if (!isFieldConditional(sibling)) return length;
  const condition = convertConditionalToTypeScript(sibling.conditional, objectPath, { fields: containingFields, schema });
  return `(${condition} && ${objectPath}.${sibling.name} !== undefined ? ${length} : 0)`;
}

/**
 * Generate size calculation code for fields of the object at `objectPath`. The generated
 * code adds to a variable named `size`. What a length measures is measured once, for the
 * width of the length and for itself: twice would double the work at every level of nesting.
 */
function generateFieldSizeCalculations(
  fields: Field[],
  schema: BinarySchema,
  indent: string,
  objectPath: string,
  containingFields: Field[],
  place: Place
): string {
  const known = new Map<string, string>();
  let code = "";
  for (const field of fields as any[]) {
    if (field.computed?.type !== "length_of" || field.computed.encoding || fixedWidthOf(field.type) !== undefined) continue;
    const sibling = measuredSibling(field, containingFields);
    if (!sibling || known.has(sibling.name) || !schema.types[sibling.type]) continue;
    if (hasPadding(sibling, schema)) {
      if (!fields.slice(0, fields.indexOf(field)).includes(sibling)) {
        throw new Error(
          `TypeScript generator: cannot tell the width of '${field.name}', because that depends on the size of '${sibling.name}', `
          + `which has padding in it and so depends on where it starts`
        );
      }
      known.set(sibling.name, localName(sibling.name, "encodedSize"));
      code += `${indent}let ${known.get(sibling.name)} = 0;\n`;
      continue;
    }
    if (!fields.includes(sibling)) continue;
    known.set(sibling.name, localName(sibling.name, "encodedSize"));
    code += `${indent}const ${known.get(sibling.name)} = ${siblingSize(sibling, schema, objectPath, containingFields)};\n`;
  }
  return code + fields.map((field) => generateFieldSizeCalculation(field, schema, indent, objectPath, containingFields, known, place)).join("");
}

function generateFieldSizeCalculation(
  field: Field,
  schema: BinarySchema,
  indent: string,
  objectPath: string,
  containingFields: Field[],
  known: KnownSizes,
  place: Place
): string {
  const fieldAny = field as any;
  const valueExpr = `${objectPath}.${fieldAny.name}`;
  if (!isFieldConditional(field)) {
    return generateUnconditionalFieldSize(fieldAny, valueExpr, schema, indent, objectPath, containingFields, known, place);
  }
  const condition = convertConditionalToTypeScript(fieldAny.conditional, objectPath, { fields: containingFields, schema });
  return `${indent}if (${condition}) {\n`
    // The encoder refuses the same values
    + generatePresenceCheck(field, valueExpr, `${indent}  `)
    + generateUnconditionalFieldSize(fieldAny, valueExpr, schema, indent + "  ", objectPath, containingFields, known, place)
    + `${indent}}\n`;
}

function generateUnconditionalFieldSize(
  field: any,
  valueExpr: string,
  schema: BinarySchema,
  indent: string,
  objectPath: string,
  containingFields: Field[],
  known: KnownSizes,
  place: Place
): string {
  const name = field.name;
  if (field.computed) {
    const width = fixedWidthOf(field.type);
    if (width !== undefined) return `${indent}size += ${width}; // ${name} (computed)\n`;

    const sibling = measuredSibling(field, containingFields);
    const targetExpr = `${objectPath}.${field.computed.target}`;
    // The number the encoder writes, see generateEncodeComputedField.
    let length: string;
    if (field.computed.type === "length_of" && !field.computed.encoding && schema.types[sibling.type]) {
      length = known.get(sibling.name) ?? siblingSize(sibling, schema, objectPath, containingFields);
    } else {
      const counted = field.computed.type === "count_of" || ["array", "bytes"].includes(sibling.type) && !field.computed.encoding ? `${targetExpr}.length`
        : field.computed.encoding || sibling.type === "string"
          ? `Number(__bs.lengthOf(${targetExpr}, "${lengthTargetEncoding(field, containingFields, schema)}"))`
          : `Number(${targetExpr})`;
      length = whereWritten(sibling, counted, schema, objectPath, containingFields);
    }
    if (field.computed.offset) length += ` + ${field.computed.offset}`;
    return `${indent}size += __bs.varlengthSize(${length}, "${field.encoding || "der"}"); // ${name} (computed ${field.computed.type} ${field.computed.target})\n`;
  }

  if (field.const !== undefined) {
    // The validator only allows constants whose size is fixed.
    const width = field.type === "string" ? field.length
      : field.type === "array" ? field.length * fixedWidthOf(field.items.type)!
      : fixedWidthOf(field.type);
    if (width === undefined) throw new Error(`calculateSize: no width for const field '${name}' of type '${field.type}'`);
    return `${indent}size += ${width}; // ${name} (const)\n`;
  }

  const knownSize = known.get(name);
  if (knownSize && !hasPadding(field, schema)) return `${indent}size += ${knownSize}; // ${name}\n`;
  const code = generateValueSize(field, valueExpr, name, schema, indent, "size", place);
  // The length that holds this size comes after it
  return knownSize ? `${indent}${knownSize} -= size;\n${code}${indent}${knownSize} += size;\n` : code;
}

/**
 * Generate code that adds the encoded size of the value at `valueExpr` to
 * `total`. `definition` is a field, or the definition of an array item, an
 * optional value or an alias. `name` is for comments and local variables. The parts of a
 * value are added in the order in which they are written, as the size of one may depend on
 * where it is.
 */
export function generateValueSize(
  definition: any,
  valueExpr: string,
  name: string,
  schema: BinarySchema,
  indent: string,
  total: string,
  place: Place
): string {
  const type: string = definition.type;
  const width = fixedWidthOf(type, schema);
  if (width !== undefined) return `${indent}${total} += ${width}; // ${name}\n`;

  if (!isBuiltinFieldType(type)) {
    return `${indent}${total} += new ${encoderClassName(type)}().calculateSize(${valueExpr}${sizeArgument(type, total, place, schema)}); // ${name}\n`;
  }

  switch (type) {
    case "varlength": {
      const encoding = definition.encoding || "der";
      return `${indent}${total} += __bs.varlengthSize(${valueExpr}, "${encoding}"); // ${name} (${encoding})\n`;
    }

    case "string":
      return generateStringSize(definition, valueExpr, name, indent, total);

    case "array":
      return generateArraySize(definition, definition.items, valueExpr, name, schema, indent, total, place);

    case "bytes":
      // Sugar for array<uint8>, as in generateEncodeFieldCoreImpl.
      return generateArraySize(definition, { type: "uint8" }, valueExpr, name, schema, indent, total, place);

    case "discriminated_union":
      return generateVariantSizes(definition.variants, valueExpr, `${valueExpr}.value`, name, schema, indent, total, place);

    case "choice":
      // A flat union: the value carries the tag itself, without a wrapper.
      return generateVariantSizes(definition.choices, valueExpr, undefined, name, schema, indent, total, place);

    case "padding":
      return `${indent}${total} += (${definition.align_to} - ((${positionIn(place, total)}) % ${definition.align_to})) % ${definition.align_to}; // ${name} (alignment padding)\n`;

    case "bit":
    case "int":
    case "bitfield":
      // Whole bytes only, see mustEncodeToMeasure.
      return `${indent}${total} += ${bitWidthOf(definition) / 8}; // ${name} (${type})\n`;

    case "optional": {
      // The presence indicator is written for an absent value too.
      const valueType = definition.value_type;
      const value = typeof valueType === "object" ? valueType : { type: valueType };
      return `${indent}${total} += 1; // ${name} presence indicator\n`
        + `${indent}if (${valueExpr} !== undefined && ${valueExpr} !== null) {\n`
        + generateValueSize(value, valueExpr, name, schema, indent + "  ", total, place)
        + `${indent}}\n`;
    }

    case "back_reference":
    case "compressed":
      throw new Error(`calculateSize: '${name}' (${type}) can only be measured by encoding it`);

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
      throw new Error(`calculateSize: fixedWidthOf has no width for '${type}'`);

    default:
      // Every keyword above is handled; a new entry in BUILTIN_FIELD_TYPES makes
      // this line a compile error until it is given a case.
      return assertNever(type, `size calculation for field '${name}'`);
  }
}

/** Expression for the size of a length prefix that holds `lengthExpr`. */
function lengthPrefixSize(lengthType: string, lengthEncoding: string | undefined, lengthExpr: string): string {
  const width = fixedWidthOf(lengthType);
  return width !== undefined ? String(width) : `__bs.varlengthSize(${lengthExpr}, "${lengthEncoding || "der"}")`;
}

function generateStringSize(definition: any, valueExpr: string, name: string, indent: string, total: string): string {
  const encoding = definition.encoding || "utf8";
  if (definition.kind === "fixed" && definition.length) {
    return `${indent}${total} += ${definition.length}; // ${name} (fixed-length string)\n`;
  }

  const byteLength = encoding === "utf8"
    ? `new globalThis.TextEncoder().encode(${valueExpr}).length`
    : encoding === "utf16" ? `${valueExpr}.length * 2` : `${valueExpr}.length`;

  if (definition.kind === "length_prefixed") {
    const lengthType = definition.length_type || "uint8";
    if (fixedWidthOf(lengthType) === undefined) {
      const lengthVar = localName(name, "byteLength");
      return `${indent}{\n`
        + `${indent}  const ${lengthVar} = ${byteLength};\n`
        + `${indent}  ${total} += ${lengthVar} + ${lengthPrefixSize(lengthType, definition.length_encoding, lengthVar)}; // ${name}\n`
        + `${indent}}\n`;
    }
    return `${indent}${total} += ${byteLength};\n`
      + `${indent}${total} += ${fixedWidthOf(lengthType)}; // ${name} length prefix (${lengthType})\n`;
  }
  return `${indent}${total} += ${byteLength};\n`
    + (definition.kind === "null_terminated"
      ? `${indent}${total} += ${encoding === "utf16" ? 2 : 1}; // ${name} terminator\n`
      : "");
}

/**
 * Dispatch on the `.type` tag at `taggedExpr`. `payloadExpr` is the variant's
 * value, or undefined when the tagged object is that value itself.
 */
function generateVariantSizes(
  variants: Array<{ type: string }>,
  taggedExpr: string,
  payloadExpr: string | undefined,
  name: string,
  schema: BinarySchema,
  indent: string,
  total: string,
  place: Place
): string {
  let code = "";
  for (const type of new Set(variants.map((variant) => variant.type))) {
    const payload = payloadExpr ?? `${taggedExpr} as ${valueTypeName(type, true)}`;
    code += `${code === "" ? indent : " else "}if (${taggedExpr}.type === '${type}') {\n`;
    code += `${indent}  ${total} += new ${encoderClassName(type)}().calculateSize(${payload}${sizeArgument(type, total, place, schema)});\n`;
    code += `${indent}}`;
  }
  // `as any`: the tags are exhaustive, so the value is `never` here.
  return code + ` else {\n`
    + `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown variant type for ${name}: \${(${taggedExpr} as any).type}\`);\n`
    + `${indent}}\n`;
}

/** Name of a generated local that belongs to the field or item `name`. */
function localName(name: string, what: string): string {
  return `${name.replace(/[^A-Za-z0-9_$]/g, "_")}_${what}`;
}

/** Size of an `array`, or of `bytes`: its framing and its items. */
function generateArraySize(
  array: any,
  items: any,
  valueExpr: string,
  name: string,
  schema: BinarySchema,
  indent: string,
  total: string,
  place: Place
): string {
  const kind = array.kind;
  refusePaddingBehindLength(array, items, name, schema);

  if (kind === "byte_length_prefixed" && fixedWidthOf(array.length_type) === undefined) {
    // The width of the prefix depends on the byte length of the items.
    const itemsVar = localName(name, "itemsSize");
    return `${indent}{\n`
      + `${indent}  let ${itemsVar} = 0;\n`
      + generateItemsSize(array, items, valueExpr, name, schema, indent + "  ", itemsVar, place)
      + `${indent}  ${total} += ${itemsVar} + ${lengthPrefixSize(array.length_type, array.length_encoding, itemsVar)}; // ${name}\n`
      + `${indent}}\n`;
  }

  let code = generateArrayHeaderSize(array, items, valueExpr, name, schema, indent, total, place)
    + generateItemsSize(array, items, valueExpr, name, schema, indent, total, place);
  if (kind === "null_terminated") code += `${indent}${total} += 1; // ${name} terminator\n`;
  return code;
}

/** Code that adds the size of what an array has in front of its first item to `total`. */
export function generateArrayHeaderSize(
  array: any,
  items: any,
  valueExpr: string,
  name: string,
  schema: BinarySchema,
  indent: string,
  total: string,
  place: Place
): string {
  const count = `${valueExpr}.length`;
  refusePaddingBehindLength(array, items, name, schema);
  switch (array.kind) {
    case "byte_length_prefixed":
      if (fixedWidthOf(array.length_type) === undefined) {
        // The width of the prefix depends on the byte length of the items.
        const itemsVar = localName(name, "itemsSize");
        return `${indent}{\n`
          + `${indent}  let ${itemsVar} = 0;\n`
          + generateItemsSize(array, items, valueExpr, name, schema, indent + "  ", itemsVar, place)
          + `${indent}  ${total} += ${lengthPrefixSize(array.length_type, array.length_encoding, itemsVar)}; // ${name} length prefix\n`
          + `${indent}}\n`;
      }
      // falls through
    case "length_prefixed":
    case "length_prefixed_items":
      return `${indent}${total} += ${lengthPrefixSize(array.length_type, array.length_encoding, count)}; // ${name} length prefix (${array.length_type})\n`;
    case "packed_count":
      return `${indent}${total} += ${count} < 15 ? 1 : 1 + __bs.varlengthSize(${count}, "leb128"); // ${name} packed header\n`;
    default:
      return "";
  }
}

function generateItemsSize(
  array: any,
  items: any,
  valueExpr: string,
  name: string,
  schema: BinarySchema,
  indent: string,
  total: string,
  place: Place
): string {
  const count = `${valueExpr}.length`;
  const prefixType = array.kind === "length_prefixed_items" ? array.item_length_type : undefined;
  const prefixWidth = prefixType ? fixedWidthOf(prefixType)! : 0;

  const itemWidth = fixedWidthOf(items.type, schema);
  if (itemWidth !== undefined) {
    const each = itemWidth + prefixWidth;
    return `${indent}${total} += ${count}${each === 1 ? "" : ` * ${each}`};\n`;
  }

  const itemVar = localName(name, "item");
  // Where an item starts matters if there is padding in it
  const prefixEach = prefixWidth > 0 && hasPadding(items, schema);
  let before = "";
  let loop = prefixEach ? `${indent}    ${total} += ${prefixWidth}; // its length prefix\n` : "";
  if (array.transform === "delta") {
    // The wire carries the differences, and those are what has a size.
    const previousVar = localName(name, "previous");
    const deltaVar = localName(name, "delta");
    before = `${indent}  let ${previousVar} = ${deltaZero(items)};\n`;
    loop += `${indent}    const ${deltaVar} = ${deltaBetween(items, itemVar, previousVar)};\n`
      + `${indent}    ${previousVar} = ${deltaOperand(items, itemVar)};\n`
      + generateValueSize(items, deltaVar, itemVar, schema, indent + "    ", total, place);
  } else if (!isBuiltinFieldType(items.type)) {
    // Sizing keeps no state in the encoder, so one does for all items.
    const encoderVar = localName(name, "encoder");
    before = `${indent}  const ${encoderVar} = new ${encoderClassName(items.type)}();\n`;
    loop += `${indent}    ${total} += ${encoderVar}.calculateSize(${itemVar}${sizeArgument(items.type, total, place, schema)});\n`;
  } else {
    loop += generateValueSize(items, itemVar, itemVar, schema, indent + "    ", total, place);
  }

  return `${indent}{\n${before}`
    + `${indent}  for (const ${itemVar} of ${valueExpr}) {\n${loop}${indent}  }\n`
    + `${indent}}\n`
    + (prefixWidth && !prefixEach ? `${indent}${total} += ${count}${prefixWidth === 1 ? "" : ` * ${prefixWidth}`}; // ${name} item length prefixes\n` : "");
}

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
  body: string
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

/**
 * Code that adds the bytes that the fields from `from` up to, not including, `to`
 * take to `total`, which is where in the message the byte is that the first one starts in.
 */
export function generateFieldsSize(
  total: string,
  fields: Field[],
  from: number,
  to: number,
  typeName: string,
  schema: BinarySchema,
  indent: string,
  objectPath = "value"
): string {
  const measured = measurableFields(fields, from, to, schema);
  if ("unmeasurable" in measured) {
    throw new Error(
      `TypeScript generator: cannot tell the position of '${fields[to].name}' in '${typeName}', `
      + `because the size of '${measured.unmeasurable}' before it is only known once it is encoded`
    );
  }
  const { code, sole } = foldConstantSizeLines(
    generateFieldSizeCalculations(measured, schema, indent + "  ", objectPath, fields, { start: total, context: "context" })
  );
  if (code === "") return "";
  if (sole) return `${indent}${total} += ${sole.value};${sole.comment ? ` // ${sole.comment}` : ""}\n`;
  return `${indent}{\n${indent}  let size = 0;\n${code}${indent}  ${total} += size;\n${indent}}\n`;
}

/**
 * Code that adds to `total`, where the struct starts in the message, how far the field at a
 * path like `head.body` is from there. In a struct that is absent, that is where the struct would be.
 */
export function generatePathOffset(
  total: string, path: string, fields: Field[], typeName: string, schema: BinarySchema, indent: string, objectPath = "value"
): string {
  const [name, ...inside] = path.split(".");
  const index = fields.findIndex((field) => field.name === name);
  const code = generateFieldsSize(total, fields, 0, index, typeName, schema, indent, objectPath);
  if (inside.length === 0) return code;

  if (mayStartMidByte(fields, index, schema)) {
    throw new Error(`TypeScript generator: cannot tell the position of '${path}' in '${typeName}', because '${name}' may start in the middle of a byte`);
  }
  const field = fields[index];
  const valueExpr = `${objectPath}.${name}`;
  const within = (at: string) => generatePathOffset(total, inside.join("."), fieldsOf(field.type, schema), field.type, schema, at, valueExpr);
  if (!isFieldConditional(field)) return code + within(indent);
  const condition = convertConditionalToTypeScript((field as any).conditional, objectPath, { fields, schema });
  return code + `${indent}if (${condition} && ${valueExpr} !== undefined) {\n${within(indent + "  ")}${indent}}\n`;
}

/**
 * The context for encoding a value only to measure it. Encoders record what a
 * back_reference can point to, and that of a trial run must not end up in the caller's.
 */
export function measuringContext(contextVar: string, schema: BinarySchema): string {
  const changes = [
    ...(hasBackReferences(schema) ? [`compressionDict: ${contextVar}.compressionDict && new Map(${contextVar}.compressionDict)`] : []),
    ...(measuresInContext(schema) ? ["measuring: true"] : []),
  ];
  return changes.length > 0 ? `{ ...${contextVar}, ${changes.join(", ")} }` : contextVar;
}

/** The calculateSize() method of the encoder of a struct. */
export function generateCalculateSizeMethod(
  typeName: string,
  fields: Field[],
  schema: BinarySchema,
  hasContext: boolean
): string {
  const joined = joinBitRuns(fields, schema);
  return calculateSizeMethod(typeName, mustEncodeToMeasure(joined, schema, fields), schema, hasContext, () =>
    generateFieldSizeCalculations(joined, schema, "    ", "value", fields, OWN_PLACE));
}

/** The calculateSize() method of the encoder of an alias, whose value is the aliased type's. */
export function generateAliasCalculateSizeMethod(
  typeName: string,
  aliasedType: any,
  schema: BinarySchema,
  hasContext: boolean
): string {
  return calculateSizeMethod(typeName, mustEncodeToMeasure([aliasedType], schema), schema, hasContext, () =>
    generateValueSize(aliasedType, "value", "value", schema, "    ", "size", OWN_PLACE));
}

function calculateSizeMethod(
  typeName: string,
  encodes: boolean,
  schema: BinarySchema,
  hasContext: boolean,
  generateBody: () => string
): string {
  let code = `\n  /**\n`;
  code += `   * Calculate the encoded size of a ${typeName} value.\n`;
  if (encodes) {
    code += `   * Its size does not follow from the value alone, so this encodes it.\n`;
  }
  code += `   */\n`;

  if (encodes) {
    const contextParam = hasContext ? ", context: EncodingContext = emptyContext()" : "";
    code += `  calculateSize(value: ${typeName}Input${contextParam}): number {\n`;
    code += `    return new ${encoderClassName(typeName)}().encode(value${hasContext ? `, ${measuringContext("context", schema)}` : ""}).length;\n`;
    return code + `  }\n`;
  }

  // Fold runs of constant addends so an all-fixed struct collapses to a bare
  // `return N` instead of a per-field ladder.
  const { code: folded, sole } = foldConstantSizeLines(generateBody());
  const uses = (name: RegExp) => name.test(folded.replace(/\/\/.*$/gm, ""));
  const valueParam = uses(/\bvalue\b/) ? "value" : "_value";
  const contextParam = uses(/\bcontext\b/) ? ", context: EncodingContext = emptyContext()" : hasContext ? ", _context?: EncodingContext" : "";
  code += `  calculateSize(${valueParam}: ${typeName}Input${contextParam}): number {\n`;
  if (sole !== null) {
    const comment = sole.comment ? ` // ${sole.comment}` : "";
    code += `    return ${sole.value};${comment}\n`;
  } else {
    code += `    let size = 0;\n`;
    code += folded;
    code += `    return size;\n`;
  }
  return code + `  }\n`;
}
