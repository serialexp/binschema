// ABOUTME: Pre-pass that marks the fields which hold the length of another field as computed
// ABOUTME: So an encoder takes the length of an array, string or bounded union from the data, not from the caller

import type { BinarySchema, ComputedField, Field } from "./binary-schema.js";
import { resolveCondition, resolvePath, type Condition, type Operand, type ResolvedPath } from "./expression.js";
import { resolveAlias } from "./type-alias.js";

/** What can hold a computed length. */
const LENGTH_TYPES = new Set(["uint8", "uint16", "uint32", "uint64", "varlength"]);

/** A use of a field as a length: `computed` is what the field then holds, if that is known. */
interface LengthUse {
  /** The names from the struct on to the field, like `["header", "size"]`. */
  path: string[];
  computed: ComputedField | undefined;
}

/**
 * Give every field that a `length_field` or a `byte_budget` names, and that says nothing
 * about where its value comes from, the `computed` that follows from it: the number of
 * items of the array, or the bytes of the text or the union.
 *
 * Some lengths stay values that the caller gives:
 * - one that several fields take their length from, as those may disagree
 * - one that a condition or the tag of a union depends on, as an encoder needs it for that
 * - one in a type that cannot hold a computed length, like `int32` or a member of a bitfield
 * - one in a struct that is used in several places, or that has a condition of its own
 * - one found through `_root.` or in a struct further out
 *
 * Expects a schema without templates. The schema passed in is not changed.
 */
export function impliedLengths(schema: BinarySchema): BinarySchema {
  const types = schema.types as Record<string, any>;
  const taken = fieldsThatDecide(schema);
  const places = typePlaces(schema);
  const implied = new Map<Field, ComputedField>();

  for (const definition of Object.values(types)) {
    const fields: Field[] = definition.sequence ?? [];
    const uses = new Map<string, LengthUse[]>();
    for (const use of fields.flatMap(lengthUses)) {
      const path = use.path.join(".");
      uses.set(path, [...(uses.get(path) ?? []), use]);
    }
    for (const [{ path, computed }, ...others] of uses.values()) {
      if (others.length > 0 || !computed) continue;
      const field = lengthField(path, fields, schema, places);
      if (field && !taken.has(field)) implied.set(field, computed);
    }
  }
  if (implied.size === 0) return schema;

  const marked = Object.entries(types).map(([name, definition]) => [name, definition.sequence ? {
    ...definition,
    sequence: definition.sequence.map((field: Field) => (implied.has(field) ? { ...field, computed: implied.get(field) } : field)),
  } : definition]);
  return { ...schema, types: Object.fromEntries(marked) };
}

/** The uses of other fields as a length in this field of a struct. */
function lengthUses(field: any): LengthUse[] {
  const uses = nestedLengthFields([field.items, field.value_type, field.variants, field.choices])
    .map((name) => ({ path: name.split("."), computed: undefined as ComputedField | undefined }));
  const use = (name: string, type: "count_of" | "length_of"): void => {
    const path = name.split(".");
    uses.push({ path, computed: field.name && { type, target: "../".repeat(path.length - 1) + field.name } });
  };
  if (field.length_field !== undefined) use(field.length_field, field.type === "array" ? "count_of" : "length_of");
  if (field.byte_budget) use(field.byte_budget.field, "length_of");
  return uses;
}

/** Every field that something below a node of the schema takes its length from. */
function nestedLengthFields(node: any): string[] {
  if (!node || typeof node !== "object") return [];
  const own = [node.length_field, node.byte_budget?.field].filter((name) => typeof name === "string");
  return [...own, ...Object.values(node).flatMap(nestedLengthFields)];
}

/** The field at `path`, if its value can be computed from a field of the struct that the path starts in. */
function lengthField(path: string[], fields: Field[], schema: BinarySchema, places: Map<string, number>): Field | undefined {
  let siblings = fields;
  for (const [i, name] of path.entries()) {
    const field: any = siblings.find((candidate) => candidate.name === name);
    if (!field || field.computed || field.const !== undefined) return undefined;
    if (i === path.length - 1) return LENGTH_TYPES.has(resolveAlias(field, schema).type) ? field : undefined;
    const struct = (schema.types as Record<string, any>)[field.type];
    if (!struct?.sequence || field.conditional !== undefined || places.get(field.type) !== 1) return undefined;
    siblings = struct.sequence;
  }
  return undefined;
}

/** In how many places of the schema each type is used. */
function typePlaces(schema: BinarySchema): Map<string, number> {
  const places = new Map<string, number>();
  const visit = (node: unknown): void => {
    if (typeof node === "string" && Object.hasOwn(schema.types, node)) places.set(node, (places.get(node) ?? 0) + 1);
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === "object" || ["type", "items", "value_type", "target_type"].includes(key)) visit(value);
    }
  };
  Object.values(schema.types).forEach(visit);
  return places;
}

/** The fields that the condition of a field or the tag of a union depends on, and those that a computed field covers. */
function fieldsThatDecide(schema: BinarySchema): Set<Field> {
  const deciding = new Set<Field>();
  for (const [typeName, definition] of Object.entries(schema.types as Record<string, any>)) {
    const fields: Field[] = definition.sequence ?? [];
    const add = (path: string[]): void => {
      deciding.add(resolvePath(path, fields, schema, typeName).steps.at(-1)!.field);
    };
    for (const field of fields as any[]) {
      if (field.conditional !== undefined) pathsIn(resolveCondition(field.conditional, fields, schema, typeName)).forEach(add);
      const tag: string | undefined = field.discriminator?.field ?? field.items?.discriminator?.field;
      if (tag && fields.some((candidate) => candidate.name === tag.split(".")[0])) add(tag.split("."));
      const target: string | undefined = field.computed?.target;
      const covered = fields.find((candidate) => candidate.name === target);
      if (covered) deciding.add(covered);
    }
  }
  return deciding;
}

/** The paths of the fields in an expression. */
function pathsIn(node: Condition<ResolvedPath> | Operand<ResolvedPath>): string[][] {
  switch (node.kind) {
    case "path": return [node.path];
    case "operation": case "comparison": return [...pathsIn(node.left), ...pathsIn(node.right)];
    case "truth": return pathsIn(node.operand);
    case "all": case "any": return node.terms.flatMap(pathsIn);
    default: return [];
  }
}
