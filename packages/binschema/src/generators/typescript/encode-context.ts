/**
 * The context that generated encoders hand to the encoders of nested values: what those
 * refer to outside of themselves. `../encode-context.ts` tells which types take one, and
 * `runtime/encode-context.ts` has the lookups.
 */

import { type BinarySchema, type Field, isEnumType } from "../../schema/binary-schema.js";
import { isBuiltinFieldType } from "../../schema/field-types.js";
import {
  arrayDefinition, arraysNamed, contextReferencedNames, encodeContextNeeds, hasBackReferences,
  needsEncodeContext, positionedArrays, positionedFields, positionedPaths, selectedArrays,
} from "../encode-context.js";
import {
  type MeasuredParentField, fieldsOf, hasEncodedLength, hasParentSizes, heldFields, isMeasuredBeforeWritten, mayMeasureItself, measuredParentFields, measuresInContext, measuresItems,
  parentTargetPaths, pathSteps, placedSizeFields, usesEncodeContext, withoutCondition,
} from "../length-target.js";
import { fieldsBeforeValue, fixedWidthOf, hasPadding, measurableFields, mustEncodeToMeasure } from "../measurable-size.js";
import { convertConditionalToTypeScript, generatePresenceCheck, isFieldConditional } from "./conditional.js";
import { type Place, generateArrayHeaderSize, generateFieldsSize, generatePathOffset, generateValueSize, measuringContext, sizeArgument } from "./size-calculation.js";
import { encoderClassName, getTypeFields, sanitizeTypeName, unionPayloadTypes, valueTypeName } from "./type-utils.js";

/** The local that holds the context for what is inside a struct. */
const NESTED_CONTEXT = "nestedContext";

/** For a total that is a place in the message. */
const MESSAGE_PLACE: Place = { context: "context" };

/** The type of the fields with this name in the values that encoders take. */
function parentFieldType(name: string, schema: BinarySchema): string {
  const types = new Set(
    Object.values(schema.types).flatMap((typeDef) => getTypeFields(typeDef))
      .filter((field) => field.name === name && !(field as any).computed)
      .map((field) => inputType(field, schema))
  );
  return types.size === 1 ? [...types][0] : "any";
}

function inputType(field: any, schema: BinarySchema): string {
  switch (field.type) {
    case "uint8":
    case "uint16":
    case "uint32":
    case "int8":
    case "int16":
    case "int32":
      return "number";
    case "uint64":
    case "int64":
      return "bigint";
    case "string":
      return "string";
    case "array": {
      const item = inputType(field.items ?? {}, schema);
      return item === "any" ? "any[]" : `${item}[]`;
    }
  }
  const typeDef = schema.types[field.type];
  if (!typeDef) return "any";
  return isEnumType(typeDef) ? sanitizeTypeName(field.type) : valueTypeName(field.type, true);
}

/** The EncodingContext interface, or nothing if no type of the schema takes a context. */
export function generateContextInterface(schema: BinarySchema): string {
  const names = Object.keys(schema.types);
  if (!names.some((name) => needsEncodeContext(name, schema))) return "";

  const members: string[] = [];
  const empty: string[] = [];
  const parents = [...contextReferencedNames(schema)].sort();
  if (parents.length > 0) {
    members.push(
      "/** The structs around the value, outermost first */",
      `parents: ReadonlyArray<{ ${parents.map((name) => `${name}?: ${parentFieldType(name, schema)}`).join("; ")} }>;`
    );
    empty.push("parents: []");
  }
  if (hasParentSizes(schema)) {
    members.push("/** The encoded sizes of fields of those structs */", "parentSizes: ReadonlyArray<{ [path: string]: __bs.FieldSize | undefined }>;");
    empty.push("parentSizes: []");
  }
  if (measuresInContext(schema)) {
    members.push("/** Whether the output is only measured, possibly before all that comes before it is known */", "measuring: boolean;");
    empty.push("measuring: false");
  }
  if (positionedFields(schema).size > 0) {
    members.push("/** Where fields of those structs start in the message */", "parentPositions: ReadonlyArray<{ [name: string]: number }>;");
    empty.push("parentPositions: []");
  }
  if (selectedArrays(schema).size > 0) {
    members.push(
      "/** The arrays of those structs that selectors look into, the closest first */",
      "arrays?: __bs.TrackedArray;",
      "/** The item that is being encoded of the closest array around the value */",
      "currentItem?: __bs.ArrayIteration;"
    );
  }
  if (names.some((name) => encodeContextNeeds(name, schema).offsets)) {
    members.push("/** Where the encoder that takes this started in the message */", "byteOffset: number;");
    empty.push("byteOffset: 0");
  }
  if (hasBackReferences(schema)) {
    members.push("/** Where values start that a back_reference can point to, by their bytes, shared by all encoders of a message. Without it every value is written in full */", "compressionDict: Map<string, number> | undefined;");
    empty.push("compressionDict: new Map()");
  }

  // A top-level encode starts from a new one each time: what encoders record in it
  // means nothing to the next encode.
  return `interface EncodingContext {\n${members.map((line) => `  ${line}\n`).join("")}}\n\n`
    + `const emptyContext = (): EncodingContext => ({${empty.length > 0 ? ` ${empty.join(", ")} ` : ""}});\n\n`;
}

/**
 * Condition for a trial run in which only the number of bytes matters, so that lengths of a
 * fixed width need no value. Undefined if a struct with these fields is never encoded in one.
 * What back references are looked up by is measured too, but has to be exact.
 */
export function trialCondition(fields: Field[], schema: BinarySchema): string | undefined {
  if (!measuresInContext(schema) || !usesEncodeContext(fields, schema)) return undefined;
  return hasBackReferences(schema) ? "context.measuring && context.compressionDict !== undefined" : "context.measuring";
}

/**
 * When a held field goes in the message as it was measured, or undefined if it always does.
 * The positions in it are only right once the length in front of it is written, and so are
 * the back references, so with those that is only while measuring.
 */
function holdCondition(field: Field, schema: BinarySchema): string | undefined {
  if (!usesEncodeContext(field, schema)) return undefined;
  return hasBackReferences(schema) ? "context.measuring && context.compressionDict === undefined" : "context.measuring";
}

/**
 * The context for encoding or measuring a field from an encoder that has nothing in front of
 * it, with the code that declares it: with padding in the field it matters where that starts.
 */
function startContext(field: Field, fields: Field[], contextVar: string, schema: BinarySchema, indent: string): { code: string; contextVar: string } {
  const index = fields.findIndex(({ name }) => name === field.name);
  if (index < 0 || !hasPadding(field, schema)) return { code: "", contextVar };
  if ("unmeasurable" in measurableFields(fields, 0, index, schema) && !isMeasuredBeforeWritten(fields[index], fields, schema)) {
    return { code: "", contextVar }; // nothing asks for its size until that is known
  }
  const start = `${field.name}_starts`;
  const context = `${field.name}_context`;
  return {
    code: `${indent}let ${start} = context.byteOffset;\n`
      + generateFieldsSize(start, fields, 0, index, "", schema, indent)
      + `${indent}const ${context}: EncodingContext = { ...${contextVar}, byteOffset: ${start} };\n`,
    contextVar: context,
  };
}

/** The local with the HeldContent of a field. */
function heldVar(field: Field): string {
  return `held_${field.name}`;
}

/** Code that declares the HeldContent of each field that has one. It is used after the nested context is there. */
export function generateHeldContents(fields: Field[], schema: BinarySchema, contextVar: string, indent: string, encodeField: EncodeField): string {
  return heldFields(fields, schema).map((field) => {
    const inner = `${indent}  `;
    const start = startContext(field, fields, contextVar, schema, inner);
    return `${indent}const ${heldVar(field)} = new __bs.HeldContent(() => {\n`
      + generatePresenceCheck(field, `value.${field.name}`, inner)
      + `${start.code}${inner}const content = this.newContent();\n`
      + encodeField(withoutCondition(field), start.contextVar, inner).replace(/\bthis\./g, "content.")
      + `${inner}return content;\n${indent}});\n`;
  }).join("");
}

/** The code that encodes a field, or adds what it was measured as if that is held. */
export function generateHeldWrite(field: Field, fields: Field[], schema: BinarySchema, contextVar: string, indent: string, encodeCode: string): string {
  if (!heldFields(fields, schema).includes(field)) return encodeCode;
  // Something in it may ask for its size, so if that is held it comes first
  const condition = holdCondition(field, schema);
  const measureFirst = condition && hasBackReferences(schema) && mayMeasureItself(field, schema)
    ? `${indent}if (${condition}) ${contextVar}.parentSizes[${contextVar}.parentSizes.length - 1]["${field.name}"]!.get(true);\n`
    : "";
  return `${measureFirst}${indent}if (${heldVar(field)}.content !== undefined) {\n`
    + `${indent}  this.appendContent(${heldVar(field)}.content);\n`
    + `${indent}} else {\n${encodeCode.replace(/^(?=.)/gm, "  ")}${indent}}\n`;
}

/** Code that sets `resultVar` to the encoded size of a field of the struct, which holds what it writes for that if it can. */
export function generateFieldLength(
  field: Field, fields: Field[], valuePath: string, resultVar: string, indent: string, contextVar: string, schema: BinarySchema
): string {
  const measured = (at: string) => generateEncodedSize(field, valuePath, resultVar, at, contextVar, schema);
  if (!heldFields(fields, schema).includes(field)) return measured(indent);
  const held = (at: string) => `${at}${resultVar} = ${heldVar(field)}.size();\n`;
  const condition = holdCondition(field, schema);
  if (!condition) return held(indent);
  return `${indent}if (${condition}) {\n${held(`${indent}  `)}${indent}} else {\n${measured(`${indent}  `)}${indent}}\n`;
}

/** The variable with the context for what is inside a value of a struct type. */
export function nestedContextVar(typeName: string, schema: BinarySchema): string {
  return encodeContextNeeds(typeName, schema).references ? NESTED_CONTEXT : "context";
}

/** The context argument for measuring a value of a type, or nothing if that takes none. */
export function contextArgument(typeName: string, contextVar: string, schema: BinarySchema): string {
  return needsEncodeContext(typeName, schema) ? `, ${contextVar}` : "";
}

/** The context argument for encoding a value of a type at the place where this encoder is. */
export function nestedContextArgument(typeName: string, contextVar: string, schema: BinarySchema): string {
  if (!needsEncodeContext(typeName, schema)) return "";
  return encodeContextNeeds(typeName, schema).offsets
    ? `, { ...${contextVar}, byteOffset: ${contextVar}.byteOffset + this.byteOffset }`
    : `, ${contextVar}`;
}

/**
 * The key of a value of a named type for the back_references that can point to it: its
 * bytes without any back reference in it. That a nested one is written in full makes
 * this take as many steps as the value has bytes, and not twice as many for each level.
 */
export function backReferenceKey(typeName: string, valueExpr: string, contextVar: string, schema: BinarySchema): string {
  const measuring = measuresInContext(schema) ? ", measuring: true" : "";
  const context = needsEncodeContext(typeName, schema)
    ? `, { ...${contextVar}, byteOffset: 0, compressionDict: undefined${measuring} }`
    : "";
  return `__bs.bytesKey(new ${encoderClassName(typeName)}().encode(${valueExpr}${context}))`;
}

/**
 * Code that sets `resultVar` to the encoded size of a value of a named type or a union.
 * The value of a choice has the fields of the variant next to its type.
 */
export function generateEncodedSize(field: any, valuePath: string, resultVar: string, indent: string, contextVar: string, schema: BinarySchema): string {
  const sizeOf = (type: string, path: string) =>
    `${resultVar} = new ${encoderClassName(type)}().calculateSize(${path}${contextArgument(type, contextVar, schema)});\n`;
  const union = field.type === "choice" || field.type === "discriminated_union" ? unionItems(field, schema) : undefined;
  if (!union) return `${indent}${sizeOf(field.type, valuePath)}`;

  let code = "";
  for (const type of union.types) {
    code += `${code === "" ? indent : " else "}if (${valuePath}.type === '${type}') {\n`;
    code += `${indent}  ${sizeOf(type, valuePath + union.payload)}`;
    code += `${indent}}`;
  }
  code += ` else {\n`;
  code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown variant type: \${(${valuePath} as any).type}\`);\n`;
  return code + `${indent}}\n`;
}

/**
 * Whether these items are of a union, and if so how the value of a variant is reached.
 * The items of other arrays are all of the declared type, also when they have a field
 * called `type`.
 */
export function unionItems(items: any, schema: BinarySchema): { types: string[]; payload: string } | undefined {
  const union: any = isBuiltinFieldType(items.type) ? items : schema.types[items.type];
  switch (union?.type) {
    case "choice": return { types: unionPayloadTypes(union.choices), payload: "" };
    case "discriminated_union": return { types: unionPayloadTypes(union.variants), payload: ".value" };
    default: return undefined;
  }
}

/** The local with the FieldSize of a field whose size depends on where it is. */
export function fieldSizeVar(field: Field): string {
  return `size_${field.name}`;
}

/** A function that gives the size of a field from the struct on. A field that is not written has none. */
function generateMeasureFunction(
  { path, field, width, isOptional }: Omit<MeasuredParentField, "key">,
  fields: Field[], contextVar: string, schema: BinarySchema, indent: string, encodeField?: EncodeField,
): string {
  const inner = `${indent}  `;
  const absent: string[] = [];
  let struct = "value";
  let code = `() => {\n`;
  pathSteps(path, fields, schema).forEach((step, index, { length }) => {
    if (isFieldConditional(step.field)) {
      absent.push(`!(${convertConditionalToTypeScript(step.field.conditional, struct, { fields: [...step.fields], schema })})`);
    }
    if (index === length - 1) return;
    code += `${inner}${absent.length > 0 ? `if (${absent.pop()}) return 0;\n${inner}` : ""}const struct_${index} = ${struct}.${step.field.name};\n`;
    struct = `struct_${index}`;
    code += `${inner}if (${struct} === undefined) return 0;\n`;
  });
  if (width !== undefined) {
    if (absent.length > 0) code += `${inner}if (${absent.join(" || ")}) return 0;\n`;
    return code + `${inner}return ${width};\n${indent}}`;
  }

  code += `${inner}const target = ${struct}.${field.name};\n`;
  absent.push("target === undefined", ...(isOptional ? ["target === null"] : []));
  code += `${inner}if (${absent.join(" || ")}) return 0;\n`;
  if (hasEncodedLength(field, schema) && !isOptional) {
    const siblings = path.includes(".") ? [] : fields;
    const start = startContext(field, siblings, contextVar, schema, inner);
    code += `${start.code}${inner}let size: number;\n` + generateFieldLength(field, siblings, "target", "size", inner, start.contextVar, schema);
    return code + `${inner}return size;\n${indent}}`;
  }

  const content = { ...field, conditional: undefined } as Field;
  if (!mustEncodeToMeasure([content], schema)) {
    code += `${inner}let size = 0;\n` + generateValueSize(content, "target", field.name, schema, inner, "size", MESSAGE_PLACE);
    return code + `${inner}return size;\n${indent}}`;
  }
  // The bits of the items add up, whichever bytes they are in
  code += `${inner}const content = this.newContent();\n`;
  code += `${inner}{\n${inner}  const value = { ${field.name}: target };\n`;
  code += encodeField!(content, contextVar, `${inner}  `).replace(/\bthis\./g, "content.");
  return code + `${inner}}\n${inner}return content.finish().length;\n${indent}}`;
}

/** Code that declares the FieldSize of each field that has one of its own. It goes in front of the nested context. */
export function generateFieldSizes(fields: Field[], contextVar: string, schema: BinarySchema, indent: string): string {
  return placedSizeFields(fields, schema).map((field) =>
    `${indent}const ${fieldSizeVar(field)} = new __bs.FieldSize(${generateMeasureFunction({ path: field.name, field }, fields, contextVar, schema, indent)}, true);\n`
  ).join("");
}

/**
 * The value of a struct as its computed fields and those of the types inside it may see it: a
 * field that one of these paths leads through is undefined if it is not written.
 */
function offeredValue(struct: string, fields: readonly any[], paths: readonly string[], schema: BinarySchema): string {
  const offered = [...new Set(paths.map((path) => path.split(".")[0]))].flatMap((name) => {
    const field = fields.find((candidate) => candidate.name === name);
    if (!field || field.computed) return [];
    const access = `${struct}.${name}`;
    if (field.type === "optional") return [`${name}: ${access}`];
    const further = paths.filter((path) => path.startsWith(`${name}.`)).map((path) => path.slice(name.length + 1));
    const inside = offeredValue(access, fieldsOf(field.type, schema), further, schema);
    if (!isFieldConditional(field)) return inside === access ? [] : [`${name}: ${inside}`];
    const written = [`(${convertConditionalToTypeScript(field.conditional, struct, { fields: [...fields], schema })})`];
    if (inside !== access) written.push(`${access} !== undefined`);
    return [`${name}: ${written.join(" && ")} ? ${inside} : undefined`];
  });
  return offered.length > 0 ? `{ ...${struct}, ${offered.join(", ")} }` : struct;
}

export type EncodeField = (field: Field, contextVar: string, indent: string) => string;

/**
 * Code that declares the context for what is inside a struct. It goes in front of the
 * code for the fields, which may refer to an array or a field after them. `encodeField`
 * gives the code for a field, with the name of a context for what is inside the struct.
 */
export function generateNestedContext(typeName: string, fields: Field[], schema: BinarySchema, indent: string, encodeField: EncodeField): string {
  const parents = contextReferencedNames(schema);
  const positioned = positionedPaths(fields, schema).map((path) => ({ path, variable: `position_${path.replaceAll(".", "$")}` }));

  let code = "";
  const members = ["...context"];
  if (parents.size > 0) {
    const offers = fields.some((field) => parents.has(field.name) && !(field as any).computed);
    members.push(`parents: [...context.parents, ${offers ? offeredValue("value", fields, [...parentTargetPaths(schema)], schema) : "{}"}]`);
  }
  if (hasParentSizes(schema)) {
    const placed = placedSizeFields(fields, schema);
    const sizes = measuredParentFields(fields, schema).map((measured) => `${indent}    "${measured.key}": ${
      placed.includes(measured.field) ? fieldSizeVar(measured.field)
        : `new __bs.FieldSize(${generateMeasureFunction(measured, fields, NESTED_CONTEXT, schema, `${indent}    `, encodeField)})`
    },\n`);
    members.push(sizes.length > 0 ? `parentSizes: [...context.parentSizes, {\n${sizes.join("")}${indent}  }]` : "parentSizes: [...context.parentSizes, {}]");
  }
  if (positionedFields(schema).size > 0) {
    for (const { path, variable } of positioned) {
      code += `${indent}let ${variable} = context.byteOffset;\n`;
      code += generatePathOffset(variable, path, fields, typeName, schema, indent);
    }
    const positions = positioned.map(({ path, variable }) => `"${path}": ${variable}`).join(", ");
    members.push(`parentPositions: [...context.parentPositions, {${positions ? ` ${positions} ` : ""}}]`);
  }
  code += `${indent}// For what is inside this struct\n`;
  code += `${indent}const ${NESTED_CONTEXT}: EncodingContext = { ${members.join(", ")} };\n`;
  for (let i = 0; i < fields.length; i++) code += generateTrackedArray(typeName, fields, i, schema, indent, encodeField);
  return code + "\n";
}

/** Code that lists the items of the array field at `index`, if there is a selector that may pick one. */
function generateTrackedArray(typeName: string, fields: Field[], index: number, schema: BinarySchema, indent: string, encodeField: EncodeField): string {
  const field = fields[index];
  if (arraysNamed(selectedArrays(schema), [field], schema).length === 0) return "";
  const array = arrayDefinition(field, schema.types);
  const { items } = array;
  const union = unionItems(items, schema);
  if (!union && isBuiltinFieldType(items.type)) return ""; // a selector names a type of the schema

  const { name } = field;
  const valueExpr = `value.${name}`;
  const hasPositions = positionedArrays(schema).has(name);
  if (hasPositions && mustEncodeToMeasure([{ name, ...items }], schema)) {
    throw new Error(
      `TypeScript generator: cannot tell the positions of the items of '${name}' in '${typeName}', `
      + `because the size of an item is only known once it is encoded`
    );
  }

  const inner = indent + "  ";
  let code = `${indent}{ // The items of ${name}, for the fields that refer to one\n`;
  code += `${inner}const tracked = ${NESTED_CONTEXT}.arrays = new __bs.TrackedArray("${name}", ${NESTED_CONTEXT}.arrays);\n`;
  if (hasPositions) {
    code += `${inner}let position = context.byteOffset;\n`;
    const before = fieldsBeforeValue(fields, index);
    code += generateFieldsSize("position", before.fields, 0, before.index, typeName, schema, inner);
  }

  let body = inner;
  const written = [
    ...(isFieldConditional(field) ? [convertConditionalToTypeScript((field as any).conditional, "value", { fields, schema })] : []),
    ...(isFieldConditional(field) || field.type === "optional" ? [`${valueExpr} !== undefined`] : []),
    ...(field.type === "optional" ? [`${valueExpr} !== null`] : []),
  ];
  if (written.length > 0) {
    code += `${inner}if (${written.join(" && ")}) {\n`;
    body += "  ";
  }
  if (hasPositions) code += generateArrayHeaderSize(array, items, valueExpr, name, schema, body, "position", MESSAGE_PLACE);
  const ownEncoder = hasPositions && !isBuiltinFieldType(items.type);
  if (ownEncoder) code += `${body}const encoder = new ${encoderClassName(items.type)}();\n`;
  code += `${body}for (const item of ${valueExpr}) {\n`;
  if (hasPositions && array.kind === "length_prefixed_items") {
    code += `${body}  position += ${fixedWidthOf(array.item_length_type)}; // its size prefix\n`;
  }
  const type = union ? "item.type" : `"${items.type}"`;
  code += `${body}  tracked.add(${type}, item${union?.payload ?? ""}${hasPositions ? ", position" : ""});\n`;
  if (ownEncoder) code += `${body}  position += encoder.calculateSize(item${sizeArgument(items.type, "position", MESSAGE_PLACE, schema)});\n`;
  else if (hasPositions) code += generateValueSize(items, "item", "item", schema, body + "  ", "position", MESSAGE_PLACE);
  code += `${body}}\n`;
  if (body !== inner) code += `${inner}}\n`;
  if (measuresItems(name, items, schema)) {
    const start = startContext(field, fields, NESTED_CONTEXT, schema, `${inner}  `);
    code += `${inner}tracked.sizes = new __bs.ItemSizes(() => {\n${start.code}`;
    code += `${inner}  const measuring: EncodingContext = ${measuringContext(start.contextVar, schema)};\n`;
    code += `${inner}  const content = this.newContent();\n`;
    code += encodeField(field, "measuring", `${inner}  `).replace(/\bthis\./g, "content.");
    code += `${inner}});\n`;
  }
  return code + `${indent}}\n`;
}
