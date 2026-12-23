/**
 * What a `length_of` measures, shared by the generators. A field of a named type, or a
 * union, counts as all bytes that it takes in the message, with its prefix or terminator.
 * A string counts as the bytes of its text, and an array as its number of items.
 */

import { type BinarySchema, type Field, isEnumType } from "../schema/binary-schema.js";

import { dependsOnSurroundings } from "./measurable-size.js";
import { referencedTypes } from "./recursion.js";

type StringEncoding = "ascii" | "utf8" | "utf16" | "latin1";

/** Whether the length of a field is its encoded size, instead of what it holds. */
export function hasEncodedLength(field: any, schema: BinarySchema): boolean {
  if (field.type === "choice" || field.type === "discriminated_union") return true;
  const typeDef = schema.types[field.type];
  return typeDef !== undefined && !isEnumType(typeDef);
}

/** A field that nested types refer to with a `../` path. */
export interface MeasuredParentField {
  /** From the struct on, like `body` or `head.body` */
  path: string;
  field: Field;
}

const targetPaths = new WeakMap<BinarySchema, ReadonlySet<string>>();
const measuredPaths = new WeakMap<BinarySchema, ReadonlySet<string>>();

/** The paths, without the `../`, of what computed fields take the length, count or checksum of. */
export function parentTargetPaths(schema: BinarySchema): ReadonlySet<string> {
  const known = targetPaths.get(schema);
  if (known) return known;

  const paths = new Set<string>();
  const visit = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (["length_of", "count_of", "crc32_of"].includes(node.computed?.type) && typeof node.computed.target === "string") {
      const path = node.computed.target.replace(/^(\.\.\/)+/, "");
      if (path !== node.computed.target && /^[\w.]+$/.test(path)) paths.add(path);
    }
    Object.values(node).forEach(visit);
  };
  visit(schema.types);
  targetPaths.set(schema, paths);
  return paths;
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

/** What a struct with these fields has to tell the encoded size of, for a `length_of` in the types inside it. */
export function measuredParentFields(fields: readonly any[], schema: BinarySchema): MeasuredParentField[] {
  return [...measuredParentPaths(schema)].flatMap((path) => {
    const field = measuredField(path, fields, schema);
    if (field && path.includes(".") && dependsOnSurroundings(field, schema)) {
      throw new Error(`Cannot tell the length of '${path}' from another struct: the size of a '${field.type}' depends on where it is`);
    }
    return field ? [{ path, field }] : [];
  });
}

/**
 * The fields of a struct that a `length_of` measures, in the struct or in the types inside
 * it, and whose size depends on where they are: with a back reference in it, on the names
 * written before. A length behind such a field holds the size that it turned out to have.
 */
export function placedSizeFields(fields: readonly any[], schema: BinarySchema): Field[] {
  const measured = new Set(measuredParentPaths(schema));
  for (const { computed } of fields) {
    if (computed?.type === "length_of" && !computed.from_after_field && !computed.encoding) measured.add(computed.target);
  }
  return fields.filter((field) => measured.has(field.name) && !field.computed && field.const === undefined
    && hasEncodedLength(field, schema) && dependsOnSurroundings(field, schema));
}

/**
 * Whether a type inside this field may hold the length of the field itself. The size then has
 * to be known before the first name in the field is written.
 */
export function mayMeasureItself(field: any, schema: BinarySchema): boolean {
  const seen = new Set<string>();
  const pending = [...referencedTypes(field, schema)];
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const isOwnLength = ({ computed }: any) => computed?.type === "length_of" && typeof computed.target === "string"
      && computed.target.startsWith("../") && computed.target.replace(/^(\.\.\/)+/, "") === field.name;
    if (fieldsOf(name, schema).some(isOwnLength)) return true;
    pending.push(...referencedTypes(schema.types[name], schema));
  }
  return false;
}

/** Whether a struct in the schema has fields whose size depends on where they are. */
export function hasPlacedSizes(schema: BinarySchema): boolean {
  return Object.keys(schema.types).some((name) => placedSizeFields(fieldsOf(name, schema), schema).length > 0);
}

/** The field that a path leads to from a value of a type. */
export function fieldOfType(typeName: string, path: string, schema: BinarySchema): Field | undefined {
  return fieldAt(path.split("."), fieldsOf(typeName, schema), schema)[0];
}

/** The encoding of a string field. A string of a named type has an encoded length instead. */
function stringEncoding(field: any): StringEncoding | undefined {
  return field.type === "string" ? field.encoding ?? "utf8" : undefined;
}

function fieldsOf(typeName: string, schema: BinarySchema): any[] {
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

/** The field at the end of a path of field names, as a list of one or none. */
function fieldAt(path: string[], fields: readonly any[], schema: BinarySchema): any[] {
  const field = fields.find((candidate) => candidate.name === path[0]);
  if (!field || path.length === 1) return field ? [field] : [];
  return fieldAt(path.slice(1), fieldsOf(field.type, schema), schema);
}
