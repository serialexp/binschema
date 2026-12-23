/**
 * Which types read the encode context, shared by the generators that hand one
 * from encoder to encoder. A type that needs nothing from it, and holds no type
 * that does, is encoded without, whatever the rest of the schema uses.
 */

import type { BinarySchema } from "../schema/binary-schema.js";
import { pointerLayout } from "./back-reference.js";
import { fieldByPath, optionalValue } from "./length-target.js";
import { nestingTypes, referencedTypes } from "./recursion.js";
import { isBuiltinFieldType } from "../schema/field-types.js";

/** What encoding a type takes from the context, for itself or for a type inside it. */
export interface EncodeContextNeeds {
  /** The structs around it (`../`), or the items of an array (`first<T>`, `last<T>`, `corresponding<T>`) */
  readonly references: boolean;
  /** Which item of an array is being encoded (`corresponding<T>`) */
  readonly correlates: boolean;
  /** Where it starts in the output, for what a back_reference or position_of can point to */
  readonly offsets: boolean;
}

interface ContextAnalysis {
  types: Record<string, any>;
  needs: ReadonlyMap<string, EncodeContextNeeds>;
  selectedArrays: ReadonlySet<string>;
  positionedArrays: ReadonlySet<string>;
  positionedFields: ReadonlySet<string>;
  positionedNames: ReadonlySet<string>;
  referencedNames: ReadonlySet<string>;
  selectedFields: ReadonlySet<string>;
  hasBackReferences: boolean;
  hasRelativeBackReferences: boolean;
  /** The types whose values a back_reference points to: no aliases, and what a union holds instead of the union. */
  targets: ReadonlySet<string>;
  /** The definitions of back references that stand where their target may stand too. */
  optionalPointers: ReadonlySet<unknown>;
  hasRequiredPointers: boolean;
}

const NONE: EncodeContextNeeds = { references: false, correlates: false, offsets: false };

const SELECTOR = /^(?:\.\.\/)*([^[]+)\[(?:first|last|corresponding)<\w+>\](?:\.(\w+))?/;

/** Whether a target or path is looked up in the context instead of in the struct itself. */
function isContextPath(path: unknown): path is string {
  return typeof path === "string" && /\.\.\/|[<[]/.test(path);
}

/**
 * Whether this is the position of a field inside another field of the same struct, like
 * `head.name`. The struct tells its own fields that just as it tells the types inside it.
 */
export function isPathIntoSibling(computed: any): boolean {
  return computed?.type === "position_of" && /^\w+(\.\w+)+$/.test(computed.target);
}

/** A path without the `../` in front. */
function bareName(path: string): string {
  return path.replace(/^(\.\.\/)+/, "");
}

/** Whether a field adds up the sizes of items, which it finds as a selector does. */
function isSumOfItems(node: any): boolean {
  return node.computed?.type === "sum_of_type_sizes" && typeof node.computed.target === "string";
}

/** The paths in a node, without those of the nodes inside it, that go through the context. */
function contextPaths(node: any): string[] {
  if (isSumOfItems(node)) return [node.computed.target];
  const paths = [node.computed?.target, ...(node.computed?.targets ?? []), node.length_field, node.count_field].filter(isContextPath);
  if (isPathIntoSibling(node.computed)) paths.push(node.computed.target);
  // `<` compares in a condition
  if (typeof node.conditional === "string" && node.conditional.includes("../")) paths.push(node.conditional);
  return paths;
}

function visitNodes(node: any, visit: (node: any) => void): void {
  if (Array.isArray(node)) {
    for (const entry of node) visitNodes(entry, visit);
  } else if (node && typeof node === "object") {
    visit(node);
    for (const value of Object.values(node)) visitNodes(value, visit);
  }
}

/** The definition of an array field, also when the array is a type of its own or in an optional. */
export function arrayDefinition(field: any, types: Record<string, any>): any {
  const seen = new Set<string>();
  let definition = field?.type === "optional" ? optionalValue(field) : field;
  while (definition && definition.type !== "array" && !seen.has(definition.type)) {
    seen.add(definition.type);
    definition = types[definition.type];
  }
  return definition?.type === "array" ? definition : undefined;
}

/** The type that a name stands for, which is another one if it is an alias. */
export function finalType(name: string, types: Record<string, any>): string {
  const seen = new Set<string>();
  while (types[name] && !isBuiltinFieldType(types[name].type) && types[types[name].type] && !seen.has(name)) {
    seen.add(name);
    name = types[name].type;
  }
  return name;
}

/** The types that a union can hold. */
function memberTypes(definition: any, types: Record<string, any>): string[] {
  return (definition?.variants?.length ? definition.variants : definition?.choices ?? [])
    .filter((member: any) => typeof member.type === "string")
    .map((member: any) => finalType(member.type, types));
}

/** The types a value of a type is written as. Those of a union are the ones it can hold in full. */
function writtenTypes(name: string, types: Record<string, any>, seen: ReadonlySet<string> = new Set()): string[] {
  const type = finalType(name, types);
  const members = memberTypes(types[type], types);
  if (members.length === 0 || seen.has(type)) return [type];
  return members
    .filter((member) => types[member]?.type !== "back_reference")
    .flatMap((member) => writtenTypes(member, types, new Set([...seen, type])));
}

/** The names of the types that a node itself says a value has. */
function namedTypes(node: any): string[] {
  return [node.type, node.items, node.value_type]
    .filter((name) => typeof name === "string")
    .map((name: string) => name.match(/^\w+<(.+)>$/)?.[1] ?? name);
}

/**
 * The definitions of named back references by how they are used. A union that peeks at what
 * comes next and has the target as a member too reads the value in full just as well. In
 * any other place the decoder expects a pointer.
 */
export function pointerUses(schema: BinarySchema): { optional: ReadonlyMap<unknown, string>; required: ReadonlyMap<unknown, string> } {
  const types = (schema.types ?? {}) as Record<string, any>;
  const optional = new Map<unknown, string>();
  const required = new Map<unknown, string>();
  const choosing = new Set<unknown>();
  const definitions = new Set<unknown>(Object.values(types));
  visitNodes(types, (node) => {
    if (node.variants?.length && node.discriminator?.peek) {
      const members = new Set(memberTypes(node, types));
      for (const variant of node.variants) {
        const pointer = types[finalType(variant.type, types)];
        if (pointer?.type !== "back_reference" || typeof pointer.target_type !== "string") continue;
        if (!writtenTypes(pointer.target_type, types).every((type) => members.has(type))) continue;
        optional.set(pointer, finalType(variant.type, types));
        choosing.add(variant);
      }
    }
    if (choosing.has(node)) return;
    // A definition that is only another name for one is no use of it
    const { type: _, ...contents } = node;
    const uses = namedTypes(definitions.has(node) ? contents : node);
    for (const name of [...uses, ...(typeof node.target_type === "string" ? [node.target_type] : [])]) {
      const type = finalType(name, types);
      if (types[type]?.type === "back_reference") required.set(types[type], type);
    }
  });
  return { optional, required };
}

const cache = new WeakMap<BinarySchema, ContextAnalysis>();

function analyze(schema: BinarySchema): ContextAnalysis {
  const cached = cache.get(schema);
  if (cached) return cached;

  const types = (schema.types ?? {}) as Record<string, any>;
  const selectedArrays = new Set<string>();
  const positionedArrays = new Set<string>();
  const positionedFields = new Set<string>();
  const referencedNames = new Set<string>();
  const selectedFields = new Set<string>();
  let hasBackReferences = false;
  let hasRelativeBackReferences = false;
  const targets = new Set<string>();
  const optionalPointers = new Set(pointerUses(schema).optional.keys());
  let hasRequiredPointers = false;
  visitNodes(types, (node) => {
    if (node.type === "back_reference") {
      hasBackReferences = true;
      if (!optionalPointers.has(node)) hasRequiredPointers = true;
      if (typeof node.target_type === "string") {
        for (const type of writtenTypes(node.target_type, types)) targets.add(type);
      }
      if (pointerLayout(node).relative) hasRelativeBackReferences = true;
    }
    for (const path of contextPaths(node)) {
      const [, array, itemField] = isSumOfItems(node) ? [path, bareName(path)] : path.match(SELECTOR) ?? [];
      if (array) selectedArrays.add(array);
      if (itemField) selectedFields.add(itemField);
      if (node.computed?.type === "position_of") {
        if (array) positionedArrays.add(array);
        else positionedFields.add(bareName(path));
      }
      // Selectors, positions and sizes to add up are looked up on their own, not in the fields around
      if (array || ["position_of", "sum_of_sizes"].includes(node.computed?.type)) continue;
      for (const name of path.match(/[A-Za-z_]\w*/g) ?? []) referencedNames.add(name);
    }
  });

  const positionedNames = new Set([...positionedFields].flatMap((path) => path.split(".")));
  const analysis = { types, needs: new Map<string, EncodeContextNeeds>(), selectedArrays, positionedArrays, positionedFields, positionedNames, referencedNames, selectedFields, hasBackReferences, hasRelativeBackReferences, targets, optionalPointers, hasRequiredPointers };
  const own = new Map<string, EncodeContextNeeds>();
  const users = new Map<string, string[]>(Object.keys(types).map((name) => [name, []]));
  for (const [name, typeDef] of Object.entries(types)) {
    own.set(name, ownNeeds(typeDef, types, analysis));
    for (const used of referencedTypes(typeDef, schema)) users.get(used)!.push(name);
  }
  // Every type needs what the types inside it need
  const spread = (need: keyof EncodeContextNeeds): Set<string> => {
    const found = new Set([...own].filter(([, needs]) => needs[need]).map(([name]) => name));
    for (const name of found) {
      for (const user of users.get(name)!) found.add(user);
    }
    return found;
  };
  const references = spread("references");
  const correlates = spread("correlates");
  const offsets = spread("offsets");
  for (const name of Object.keys(types)) {
    analysis.needs.set(name, { references: references.has(name), correlates: correlates.has(name), offsets: offsets.has(name) });
  }

  cache.set(schema, analysis);
  return analysis;
}

function canBePointedTo(typeName: string, { types, targets, hasBackReferences }: Omit<ContextAnalysis, "needs">): boolean {
  if (targets.has(typeName)) return true;
  // A text whose length is in another field cannot be read from somewhere else
  return hasBackReferences && types[typeName]?.type === "string" && types[typeName].kind !== "field_referenced";
}

function ownNeeds(definition: any, types: Record<string, any>, analysis: Omit<ContextAnalysis, "needs">): EncodeContextNeeds {
  let { references, correlates, offsets } = NONE;
  visitNodes(definition, (node) => {
    const paths = contextPaths(node);
    // The struct with the array records where its items are
    if (paths.length > 0 || (analysis.selectedArrays.has(node.name) && arrayDefinition(node, types))) references = true;
    if (paths.some((path) => path.includes("[corresponding<"))) correlates = true;
    if (node.type === "back_reference") offsets = true;
    // Positions count from the start of the message
    if (node.computed?.type === "position_of" || analysis.positionedArrays.has(node.name) || analysis.positionedNames.has(node.name)) offsets = true;
    if (namedTypes(node).some((type) => canBePointedTo(type, analysis))) offsets = true;
  });
  return { references, correlates, offsets };
}

/** What the encoder of a schema type takes from the context. */
export function encodeContextNeeds(typeName: string, schema: BinarySchema): EncodeContextNeeds {
  return analyze(schema).needs.get(typeName) ?? NONE;
}

/** What encoding a definition, such as the items of an array, takes from the context. */
export function definitionContextNeeds(definition: unknown, schema: BinarySchema): EncodeContextNeeds {
  const analysis = analyze(schema);
  const all = [
    ownNeeds(definition, schema.types as Record<string, any>, analysis),
    ...[...referencedTypes(definition, schema)].map((name) => encodeContextNeeds(name, schema)),
  ];
  return {
    references: all.some((needs) => needs.references),
    correlates: all.some((needs) => needs.correlates),
    offsets: all.some((needs) => needs.offsets),
  };
}

export function needsEncodeContext(typeName: string, schema: BinarySchema): boolean {
  const needs = encodeContextNeeds(typeName, schema);
  return needs.references || needs.offsets;
}

/** The arrays whose items a selector or a sum of sizes looks up. */
export function selectedArrays(schema: BinarySchema): ReadonlySet<string> {
  return analyze(schema).selectedArrays;
}

/** Those of them that a position_of points into. */
export function positionedArrays(schema: BinarySchema): ReadonlySet<string> {
  return analyze(schema).positionedArrays;
}

/** The paths, from the struct that has to know on, of the fields that a position_of finds through the context: `body` or `head.body`. */
export function positionedFields(schema: BinarySchema): ReadonlySet<string> {
  return analyze(schema).positionedFields;
}

/** The names in those paths. */
export function positionedNames(schema: BinarySchema): ReadonlySet<string> {
  return analyze(schema).positionedNames;
}

/** Those of the paths that lead to a field from a struct with these fields. */
export function positionedPaths(fields: readonly any[], schema: BinarySchema): string[] {
  return [...positionedFields(schema)].filter((path) => fieldByPath(path, fields, schema));
}

/** Those of a struct's fields that are arrays with one of these names. */
export function arraysNamed(names: ReadonlySet<string>, fields: readonly any[], schema: BinarySchema): string[] {
  const { types } = analyze(schema);
  const arrays = fields.filter((field) => names.has(field.name) && field.const === undefined && arrayDefinition(field, types));
  for (const field of arrays) {
    const { name, type } = field.type === "optional" ? optionalValue(field) : field;
    if (nestingTypes(schema).has(type)) throw new Error(`A selector cannot look into '${name}': its type '${type}' is an array that contains itself`);
  }
  return arrays.map((field) => field.name);
}

/** Whether the schema has a back_reference anywhere, and encoders have to remember what they wrote. */
export function hasBackReferences(schema: BinarySchema): boolean {
  return analyze(schema).hasBackReferences;
}

/**
 * Whether what writes a value of this type, by its name, remembers where that is, for the
 * back_references that follow. Those point to the same bytes, so to any text.
 */
export function isPointedTo(typeName: string, schema: BinarySchema): boolean {
  return canBePointedTo(typeName, analyze(schema));
}

/**
 * Whether a back reference with this definition, the one in the schema and no copy of it,
 * has to be a pointer, since the decoder reads one there and nothing else. Without anything
 * to point to it cannot be encoded.
 */
export function isRequiredPointer(definition: unknown, schema: BinarySchema): boolean {
  return !analyze(schema).optionalPointers.has(definition);
}

export function hasRequiredPointers(schema: BinarySchema): boolean {
  return analyze(schema).hasRequiredPointers;
}

/**
 * Whether encoders remember the latest place where a value was written in full, and not
 * the first one. The first is within reach of the most positions in a message, but the
 * latest is the closest to a pointer that holds a distance.
 */
export function pointsToLatest(schema: BinarySchema): boolean {
  return analyze(schema).hasRelativeBackReferences;
}

/** Every name in a path to a value further out: what a struct has to offer the types inside it. */
export function contextReferencedNames(schema: BinarySchema): ReadonlySet<string> {
  return analyze(schema).referencedNames;
}

/** The fields that a path takes from the item that a selector picks. */
export function selectedFields(schema: BinarySchema): ReadonlySet<string> {
  return analyze(schema).selectedFields;
}
