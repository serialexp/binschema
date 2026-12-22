/**
 * Which types contain themselves, shared by all generators.
 */

import type { BinarySchema } from "../schema/binary-schema.js";

/** Parts of a type definition that hold values or names, never the type of a field. */
const NOT_TYPE_REFERENCES = new Set(["computed", "const", "conditional", "description", "discriminator", "name"]);

/** Keys whose string value names a type. */
const TYPE_NAME_KEYS = new Set(["type", "value_type", "target_type", "items"]);

function addTypeName(name: string, schema: BinarySchema, found: Set<string>): void {
  const types = schema.types as Record<string, unknown>;
  if (types[name]) found.add(name);
  const generic = name.match(/^(\w+)<(.+)>$/);
  if (generic) {
    if (types[`${generic[1]}<T>`]) found.add(`${generic[1]}<T>`);
    addTypeName(generic[2], schema, found);
  }
}

function collectReferences(node: any, schema: BinarySchema, found: Set<string>): void {
  if (Array.isArray(node)) {
    for (const entry of node) collectReferences(entry, schema, found);
    return;
  }
  if (!node || typeof node !== "object") return;
  for (const key of Object.keys(node)) {
    if (NOT_TYPE_REFERENCES.has(key)) continue;
    const entry = node[key];
    if (typeof entry === "string") {
      if (TYPE_NAME_KEYS.has(key)) addTypeName(entry, schema, found);
    } else {
      collectReferences(entry, schema, found);
    }
  }
}

/** The names of the schema types that a definition refers to directly. */
export function referencedTypes(node: any, schema: BinarySchema): ReadonlySet<string> {
  const found = new Set<string>();
  collectReferences(node, schema, found);
  return found;
}

/** The names that can reach themselves by following `edges` (Tarjan's strongly connected components). */
function namesOnCycles(edges: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const onCycle = new Set<string>();
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();

  const visit = (name: string): void => {
    index.set(name, index.size);
    low.set(name, index.get(name)!);
    stack.push(name);
    onStack.add(name);
    for (const target of edges.get(name)!) {
      if (!edges.has(target)) continue;
      if (!index.has(target)) {
        visit(target);
        low.set(name, Math.min(low.get(name)!, low.get(target)!));
      } else if (onStack.has(target)) {
        low.set(name, Math.min(low.get(name)!, index.get(target)!));
      }
    }
    if (low.get(name) !== index.get(name)) return;
    const component = stack.splice(stack.indexOf(name));
    for (const member of component) onStack.delete(member);
    if (component.length > 1 || edges.get(name)!.has(name)) {
      for (const member of component) onCycle.add(member);
    }
  };
  for (const name of edges.keys()) {
    if (!index.has(name)) visit(name);
  }
  return onCycle;
}

const cache = new WeakMap<BinarySchema, ReadonlySet<string>>();

/**
 * The types whose decoders count towards the nesting limit. The input decides
 * how deep a value of a recursive type goes, so without a limit a small input
 * could exhaust the stack.
 *
 * These are the structs that contain themselves, directly or through other
 * types. A cycle without a struct (an array of itself, a union with a
 * back-reference to itself) counts all its types. Either way every cycle passes
 * through a counted type, so a generator that inlines types can inline all
 * others.
 */
export function nestingTypes(schema: BinarySchema): ReadonlySet<string> {
  const cached = cache.get(schema);
  if (cached) return cached;

  const types = (schema.types ?? {}) as Record<string, any>;
  const edges = new Map<string, Set<string>>();
  for (const name of Object.keys(types)) {
    const found = new Set<string>();
    collectReferences(types[name], schema, found);
    edges.set(name, found);
  }

  const counted = new Set<string>();
  for (const name of namesOnCycles(edges)) {
    if (Array.isArray(types[name].sequence)) counted.add(name);
  }
  for (const name of counted) edges.delete(name);
  for (const name of namesOnCycles(edges)) counted.add(name);

  cache.set(schema, counted);
  return counted;
}
