/**
 * What a `length_of` measures, shared by the generators. A field of a named type, or a
 * union, counts as all bytes that it takes in the message, with its prefix or terminator.
 * A string counts as the bytes of its text, and an array as its number of items.
 */

import { type BinarySchema, type Field, isEnumType } from "../schema/binary-schema.js";

import { bitWidthOf, dependsOnPlace, fixedWidthOf, hasPadding, hasVarlengthPosition, isMeasuredByEncoding, mayStartMidByte } from "./measurable-size.js";
import { isBuiltinFieldType } from "../schema/field-types.js";
import { definitionContextNeeds, hasBackReferences, hasRequiredPointers, needsEncodeContext } from "./encode-context.js";
import { referencedTypes } from "./recursion.js";

type StringEncoding = "ascii" | "utf8" | "utf16" | "latin1";

/** Whether the length of a field is its encoded size, instead of what it holds. */
export function hasEncodedLength(field: any, schema: BinarySchema): boolean {
  if (field.type === "choice" || field.type === "discriminated_union") return true;
  const typeDef = schema.types[field.type];
  return typeDef !== undefined && !isEnumType(typeDef);
}

/** Whether the field is an inline whole number, whose length is its value. */
export function isNumberField(field: any): boolean {
  return ["bit", "int", "varlength"].includes(field?.type) || /^u?int(8|16|32|64)$/.test(field?.type);
}

/** A field whose size nested types ask for with a `../` path. */
export interface MeasuredParentField {
  /** The name of the size in the context */
  key: string;
  /** From the struct on, like `body` or `head.body` */
  path: string;
  /** What to measure: the field itself or, for a sum_of_sizes, what counts of it, see summedContent() */
  field: Field;
  /** The size, if it is the same for all values. The field may then be one that no value has. */
  width?: number;
  /** Whether the value may be absent, and `field` describes one that is there. */
  isOptional?: boolean;
}

/**
 * Whether this is the position or the length of a field inside another field of the same
 * struct, like `head.name`. The struct tells its own fields that just as it tells the types
 * inside it.
 */
export function isPathIntoSibling(computed: any): boolean {
  return ["position_of", "length_of"].includes(computed?.type) && /^\w+(\.\w+)+$/.test(computed.target);
}

const targetPaths = new WeakMap<BinarySchema, ReadonlySet<string>>();
const measuredPaths = new WeakMap<BinarySchema, ReadonlySet<string>>();

/** The paths, without the `../`, of what computed fields take the length, size, count or checksum of through the context. */
export function parentTargetPaths(schema: BinarySchema): ReadonlySet<string> {
  const known = targetPaths.get(schema);
  if (known) return known;

  const paths = new Set<string>();
  const visit = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (["length_of", "count_of", "crc32_of"].includes(node.computed?.type) && typeof node.computed.target === "string") {
      const path = node.computed.target.replace(/^(\.\.\/)+/, "");
      if ((path !== node.computed.target && /^[\w.]+$/.test(path)) || isPathIntoSibling(node.computed)) paths.add(path);
    }
    Object.values(node).forEach(visit);
  };
  visit(schema.types);
  for (const path of summedPaths(schema)) paths.add(path);
  targetPaths.set(schema, paths);
  return paths;
}

const itemPaths = new WeakMap<BinarySchema, ReadonlySet<string>>();

/** The paths from an item on, like `head.name`, of what computed fields take the length or checksum of in an item that a selector picks. */
export function selectedItemPaths(schema: BinarySchema): ReadonlySet<string> {
  const known = itemPaths.get(schema);
  if (known) return known;
  const paths = new Set<string>();
  for (const { computed } of Object.keys(schema.types).flatMap((name) => fieldsOf(name, schema))) {
    const [, path] = typeof computed?.target === "string" ? computed.target.match(/\[\w+<\w+>\]\.(\w+(?:\.\w+)*)$/) ?? [] : [];
    if (path) paths.add(path);
  }
  itemPaths.set(schema, paths);
  return paths;
}

const sumPaths = new WeakMap<BinarySchema, ReadonlySet<string>>();

/** The paths, without the `../`, of what sum_of_sizes fields add up. */
export function summedPaths(schema: BinarySchema): ReadonlySet<string> {
  const known = sumPaths.get(schema);
  if (known) return known;
  const paths = new Set<string>();
  for (const { computed } of Object.keys(schema.types).flatMap((name) => fieldsOf(name, schema))) {
    if (computed?.type !== "sum_of_sizes") continue;
    for (const target of computed.targets as string[]) paths.add(parentPath(target).path);
  }
  sumPaths.set(schema, paths);
  return paths;
}

/** The path of a target like `../../head.body`, and how many structs further out it starts. */
export function parentPath(target: string): { levelsUp: number; path: string } {
  const [, up, path] = target.match(/^((?:\.\.\/)+)(\w+(?:\.\w+)*)$/) ?? [];
  if (!path) throw new Error(`'${target}' is no path to a field of a struct around this one, like '../field'`);
  return { levelsUp: up.length / 3, path };
}

/** The name in the context of the size that a sum_of_sizes counts of a field, if that is not its encoded size. */
export function contentKey(path: string): string {
  return `${path}:content`;
}

/** Whether a sum_of_sizes can count this field: it holds a value, of whole bytes that belong to the message. */
export function isSummable(field: any): boolean {
  if (["padding", "compressed", "back_reference"].includes(field.type)) return false;
  return !["bit", "int", "bitfield"].includes(field.type) || bitWidthOf(field) % 8 === 0;
}

/** The type that an optional has a value of, as the definition of a field. */
export function optionalValue(field: any): any {
  const { value_type: type } = field;
  return { name: field.name, ...(typeof type === "object" ? type : { type }) };
}

/**
 * What a sum_of_sizes counts of an inline field: the text of a string, the items of an array
 * and the bytes of a number, without what is around them on the wire. It is given as the
 * definition of a field that is encoded as just that.
 */
export function summedContent(field: any, schema: BinarySchema): Pick<MeasuredParentField, "field" | "width" | "isOptional"> | undefined {
  if (!isSummable(field)) return undefined;
  const width = fixedWidthOf(field.type, schema);
  if (width !== undefined) return { field, width };
  if (field.const !== undefined && field.type === "string") return { field, width: field.length };
  if (field.const !== undefined && field.type === "array") return { field, width: field.const.length * fixedWidthOf(field.items.type)! };
  if (field.const !== undefined || field.computed) {
    throw new Error(`Cannot tell another struct how many bytes '${field.name}' takes: that depends on its computed value`);
  }

  const isOptional = field.type === "optional";
  const value = isOptional ? optionalValue(field) : field;
  const { length, length_field, terminator, terminal_variants, ...rest } = value;
  const content = value.type === "string" || value.type === "bytes" ? { ...rest, kind: "field_referenced" }
    : value.type === "array" ? { ...rest, kind: "eof_terminated" }
    : value;
  if (dependsOnPlace(content, schema)) {
    throw new Error(`Cannot tell another struct how many bytes the content of '${field.name}' takes: that depends on where it is`);
  }
  return { field: content, isOptional };
}

/** Whether a struct has to tell the types inside it the size of any of its fields. */
export function hasParentSizes(schema: BinarySchema): boolean {
  return measuredParentPaths(schema).size > 0 || summedPaths(schema).size > 0;
}

/** Those of the paths that may lead to a field with an encoded length. */
export function measuredParentPaths(schema: BinarySchema): ReadonlySet<string> {
  const known = measuredPaths.get(schema);
  if (known) return known;

  const structs = Object.keys(schema.types).map((name) => fieldsOf(name, schema));
  const paths = new Set([...parentTargetPaths(schema)].filter((path) => structs.some((fields) => measuredField(path, fields, schema))));
  measuredPaths.set(schema, paths);
  return paths;
}

function measuredField(path: string, fields: readonly any[], schema: BinarySchema): any {
  return fieldAt(path.split("."), fields, schema).find((field) => hasEncodedLength(field, schema));
}

/** What a struct with these fields has to tell the size of, for a `length_of` or `sum_of_sizes` in the types inside it. */
export function measuredParentFields(fields: readonly any[], schema: BinarySchema): MeasuredParentField[] {
  const summed = [...summedPaths(schema)].flatMap((path) => {
    const [field] = fieldAt(path.split("."), fields, schema);
    const content = field && !hasEncodedLength(field, schema) ? summedContent(field, schema) : undefined;
    return content ? [{ key: contentKey(path), path, ...content }] : [];
  });
  const measured = [...measuredParentPaths(schema)].flatMap((path) => {
    const field = measuredField(path, fields, schema);
    if (field && path.includes(".") && dependsOnPlace(field, schema)) {
      throw new Error(`Cannot tell the length of '${path}' from another struct: the size of a '${field.type}' depends on where it is`);
    }
    return field ? [{ key: path, path, field }] : [];
  });
  return [...measured, ...summed];
}

/**
 * The fields of a struct that a `length_of` or `sum_of_sizes` measures, in the struct or in the types inside
 * it, and whose size depends on where they are: with a back reference in it, on the names
 * written before, and with padding on where it starts. A length behind such a field holds the size that it turned out to have.
 */
export function placedSizeFields(fields: readonly any[], schema: BinarySchema): Field[] {
  if (!hasBackReferences(schema) && !hasVarlengthPosition(schema.types, schema) && !hasPadding(schema.types, schema)) return [];
  return measuredFields(fields, schema).filter((field) => dependsOnPlace(field, schema));
}

/** The fields of a struct of which a `length_of` or `sum_of_sizes`, in the struct or in the types inside it, takes the encoded size. */
function measuredFields(fields: readonly any[], schema: BinarySchema): Field[] {
  const measured = new Set(measuredParentPaths(schema));
  for (const { computed } of fields) {
    if (computed?.type === "length_of" && !computed.from_after_field && !computed.encoding) measured.add(computed.target);
  }
  return fields.filter((field) => measured.has(field.name) && !field.computed && field.const === undefined
    && hasEncodedLength(field, schema));
}

/**
 * Those of the measured fields that are encoded to measure them, and of which that output is
 * written after the length. To encode them again for that would double the work at every
 * level of nesting. The output has to start at the same bit as where it was measured, so
 * these are fields with whole bytes before them. `alwaysEncodes` is for a generator that
 * measures everything by encoding it.
 */
export function heldFields(fields: readonly any[], schema: BinarySchema, alwaysEncodes = false): Field[] {
  return measuredFields(fields, schema).filter((field) => !hasVarlengthPosition(field, schema)
    && (alwaysEncodes || isMeasuredByEncoding(withoutCondition(field), schema))
    && !mayStartMidByte([...fields], fields.indexOf(field), schema));
}

/** The field as it is where its condition holds. */
export function withoutCondition(field: any): any {
  const { conditional, ...content } = field;
  return content;
}

/**
 * Whether a type inside this field may hold the length of the field itself. The size then has
 * to be known before the first name in the field is written.
 */
export function mayMeasureItself(field: any, schema: BinarySchema): boolean {
  return someFieldInside(referencedTypes(field, schema), schema, ({ computed }) =>
    (computed?.type === "sum_of_sizes" ? computed.targets : computed?.type === "length_of" ? [computed.target] : [])
      .some((target: unknown) => typeof target === "string" && target.startsWith("../") && target.replace(/^(\.\.\/)+/, "") === field.name));
}

/** Whether a length asks for the size of this field, or of an item in it, before all of the field is written. */
export function isMeasuredBeforeWritten(field: any, fields: readonly any[], schema: BinarySchema): boolean {
  const asks = ({ computed }: any): boolean => ["length_of", "sum_of_sizes", "sum_of_type_sizes"].includes(computed?.type)
    && [computed.target, ...(computed.targets ?? [])].some((target: unknown) =>
      typeof target === "string" && target.match(/^(?:\.\.\/)*(\w+)/)?.[1] === field.name);
  return fields.slice(0, fields.indexOf(field) + 1)
    .some((before) => asks(before) || someFieldInside(referencedTypes(before, schema), schema, asks));
}

/** Whether this holds for a field of one of these types, or of a type inside them. */
function someFieldInside(types: Iterable<string>, schema: BinarySchema, holds: (field: any) => boolean): boolean {
  // A set is iterated over in order, including what is added meanwhile
  const names = new Set(types);
  for (const name of names) {
    if (fieldsOf(name, schema).some(holds)) return true;
    for (const inside of referencedTypes(schema.types[name], schema)) names.add(inside);
  }
  return false;
}

const measuredItems = new WeakMap<BinarySchema, ReadonlyMap<string, ReadonlySet<string>>>();

/** The array and the item type of which a computed field takes the encoded size, of one item or of all. */
function measuredItemsOf(computed: any): { array: string; itemType: string } | undefined {
  if (typeof computed?.target !== "string") return undefined;
  if (computed.type === "sum_of_type_sizes") {
    return { array: computed.target.replace(/^(\.\.\/)+/, ""), itemType: computed.element_type };
  }
  const [, array, itemType] = computed.target.match(/^(?:\.\.\/)*([^[/]+)\[\w+<(\w+)>\]$/) ?? [];
  return array && computed.type === "length_of" && !computed.encoding ? { array, itemType } : undefined;
}

/**
 * By the name of an array, the types of items of which a computed field takes the encoded
 * size, if that depends on where the item is. Only the array itself can measure those.
 */
function placedItemTypes(schema: BinarySchema): ReadonlyMap<string, ReadonlySet<string>> {
  const known = measuredItems.get(schema);
  if (known) return known;

  const placed = new Map<string, Set<string>>();
  for (const { computed } of Object.keys(schema.types).flatMap((name) => fieldsOf(name, schema))) {
    refusePlacedFieldOfItem(computed, schema);
    const measured = measuredItemsOf(computed);
    if (!measured || !dependsOnPlace({ type: measured.itemType }, schema)) continue;
    placed.set(measured.array, (placed.get(measured.array) ?? new Set()).add(measured.itemType));
  }
  measuredItems.set(schema, placed);
  return placed;
}

/** An array measures whole items, which does not tell the size of a field in one. */
function refusePlacedFieldOfItem(computed: any, schema: BinarySchema): void {
  if (computed?.type !== "length_of" || computed.encoding || typeof computed.target !== "string") return;
  const [, itemType, path] = computed.target.match(/\[\w+<(\w+)>\]\.(.+)$/) ?? [];
  const field = itemType && fieldOfType(itemType, path, schema);
  if (field && hasEncodedLength(field, schema) && dependsOnPlace(field, schema)) {
    throw new Error(`Cannot tell the length of '${computed.target}': the size of a '${field.type}' depends on where it is`);
  }
}

/** Whether the size of items of this type in an array of this name is what the array measured. */
export function isPlacedItem(array: string, itemType: string, schema: BinarySchema): boolean {
  return placedItemTypes(schema).get(array)?.has(itemType) ?? false;
}

/** The types that the items of an array may be of: more than one if they are of a union. */
export function itemTypesOf(items: any, schema: BinarySchema): string[] {
  const union: any = isBuiltinFieldType(items.type) ? items : schema.types[items.type];
  const members = union?.type === "choice" ? union.choices : union?.type === "discriminated_union" ? union.variants : undefined;
  return members ? [...new Set<string>(members.map((member: any) => member.type))] : [items.type];
}

/**
 * Whether an array with these items has to measure them. The code for an array with a type
 * of its own does not know the name, which is then undefined: some array may have to.
 */
export function measuresItems(array: string | undefined, items: any, schema: BinarySchema): boolean {
  const names = array === undefined ? [...placedItemTypes(schema).keys()] : [array];
  return names.some((name) => itemTypesOf(items, schema).some((type) => isPlacedItem(name, type, schema)));
}

/**
 * Whether an item of an array may ask for the size of an item of that array, like its own.
 * The sizes then have to be known before the first name in the array is written.
 */
export function itemsMayMeasure(array: string | undefined, items: any, schema: BinarySchema): boolean {
  return someFieldInside(itemTypesOf(items, schema), schema, ({ computed }) => {
    const measured = measuredItemsOf(computed);
    return measured !== undefined && (array === undefined || measured.array === array);
  });
}

/** Whether the size of something in the schema is that of the place where it is, see placedSizeFields() and isPlacedItem(). */
export function hasPlacedSizes(schema: BinarySchema): boolean {
  return placedItemTypes(schema).size > 0
    || Object.keys(schema.types).some((name) => placedSizeFields(fieldsOf(name, schema), schema).length > 0);
}

/** The field that a path leads to from a value of a type. */
export function fieldOfType(typeName: string, path: string, schema: BinarySchema): Field | undefined {
  return fieldAt(path.split("."), fieldsOf(typeName, schema), schema)[0];
}

/** The field that a path leads to from a struct with these fields. */
export function fieldByPath(path: string, fields: readonly any[], schema: BinarySchema): Field | undefined {
  return fieldAt(path.split("."), fields, schema)[0];
}

/** The encoding of a string field. A string of a named type has an encoded length instead. */
function stringEncoding(field: any): StringEncoding | undefined {
  return field.type === "string" ? field.encoding ?? "utf8" : undefined;
}

export function fieldsOf(typeName: string, schema: BinarySchema): any[] {
  return (schema.types[typeName] as any)?.sequence ?? [];
}

/**
 * The encoding of the string that a `length_of` field counts the bytes of. It is "utf8"
 * if the target is no string, which then does not matter. `fields` are those of the
 * struct with the field.
 */
export function lengthTargetEncoding(field: Field, fields: readonly Field[] | undefined, schema: BinarySchema): StringEncoding {
  const { target, encoding } = (field as any).computed;
  if (encoding) return encoding;
  if (typeof target !== "string") return "utf8";

  const encodings = new Set(targetFields(target, fields, schema).map(stringEncoding).filter((found) => found !== undefined));
  if (encodings.size > 1) {
    throw new Error(
      `length_of '${target}' in field '${field.name}': fields of that name have different encodings (${[...encodings].join(", ")}). `
      + `Say which one with 'encoding' next to 'target'`
    );
  }
  return [...encodings][0] ?? "utf8";
}

/** The fields that the target of a computed field in a struct with these `fields` may be. */
export function targetFields(target: string, fields: readonly Field[] | undefined, schema: BinarySchema): any[] {
  const [, itemType, itemPath] = target.match(/\[\w+<(\w+)>\]\.(.+)$/) ?? [];
  if (itemType) return fieldAt(itemPath.split("."), fieldsOf(itemType, schema), schema);
  if (target.startsWith("../")) {
    // Which struct is meant depends on where this one is used
    const path = target.replace(/^(\.\.\/)+/, "").split(".");
    return Object.keys(schema.types).flatMap((name) => fieldAt(path, fieldsOf(name, schema), schema));
  }
  return fieldAt(target.split("."), fields ?? [], schema);
}

/** A field on a path, with the struct it is in. */
export interface PathStep {
  field: any;
  fields: readonly any[];
  /** The type of that struct. Undefined for the first one if the caller did not say. */
  typeName: string | undefined;
}

/** The fields that a path leads through from a struct with these `fields`, the target last. None if it leads nowhere. */
export function pathSteps(path: string, fields: readonly any[], schema: BinarySchema, typeName?: string): PathStep[] {
  const [name, ...rest] = path.split(".");
  const field = fields.find((candidate) => candidate.name === name);
  if (!field) return [];
  const step = { field, fields, typeName };
  if (rest.length === 0) return [step];
  const inside = pathSteps(rest.join("."), fieldsOf(field.type, schema), schema, field.type);
  return inside.length > 0 ? [step, ...inside] : [];
}

/** The field at the end of a path of field names, as a list of one or none. */
function fieldAt(path: string[], fields: readonly any[], schema: BinarySchema): any[] {
  return pathSteps(path.join("."), fields, schema).slice(-1).map(({ field }) => field);
}
/** Whether an encoder may run only to measure a value that takes something from the context. */
export function measuresInContext(schema: BinarySchema): boolean {
  return hasPlacedSizes(schema) || hasRequiredPointers(schema)
    || Object.keys(schema.types).some((name) => needsEncodeContext(name, schema) && isMeasuredByEncoding({ type: name }, schema));
}

/**
 * Whether a computed field needs no value in a run that only measures: it has a fixed width,
 * and to measure what it holds would double the work at every level of nesting.
 */
export function isLeftOutOfTrials(field: any, fields: readonly Field[], schema: BinarySchema): boolean {
  return fixedWidthOf(field.type) !== undefined && usesEncodeContext(fields, schema) && measuresInContext(schema)
    && holdsEncodedSize(field, fields, schema);
}

/** Whether encoding a definition takes anything from the context. */
export function usesEncodeContext(definition: unknown, schema: BinarySchema): boolean {
  const { references, offsets } = definitionContextNeeds(definition, schema);
  return references || offsets;
}

/** Whether a computed field in a struct with these `fields` holds the encoded size of something, or a sum of those. */
export function holdsEncodedSize(field: any, fields: readonly Field[], schema: BinarySchema): boolean {
  const { type, target, encoding, from_after_field } = field.computed;
  if (type === "sum_of_type_sizes" || type === "sum_of_sizes") return true;
  if (type !== "length_of" || encoding || from_after_field || typeof target !== "string") return false;
  return target.endsWith("]") || targetFields(target, fields, schema).some((found) => hasEncodedLength(found, schema));
}
