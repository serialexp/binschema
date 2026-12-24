// ABOUTME: Decides which schema types have one Rust type for encoding and another for decoding
// ABOUTME: Gives the names of both, so that the encoder, decoder and conversions agree on them

import type { BinarySchema } from "../schema/binary-schema.js";
import { inlineEnumName, toRustTypeName } from "./rust-names.js";
import { referencedTypes } from "./recursion.js";

/** `Input` is what a caller builds to encode, `Output` is what decoding gives. */
export type Direction = "Input" | "Output";

/** Whether decoding gives this field a value that the encoder does not take: it computes it, or the schema states it. */
function isDecodedOnly(field: any): boolean {
  return Boolean(field.name && field.type) && field.type !== "padding" && (field.computed != null || field.const != null);
}

const cache = new WeakMap<BinarySchema, ReadonlySet<string>>();

/** The types with a computed or const field or an instance, and all that hold one of those at any depth. */
function splitTypes(schema: BinarySchema): ReadonlySet<string> {
  const cached = cache.get(schema);
  if (cached) return cached;

  const holders = new Map<string, string[]>();
  const pending: string[] = [];
  for (const [name, definition] of Object.entries(schema.types as Record<string, any>)) {
    // An instance is read from its position and never encoded, whatever its type
    const { sequence: fields, instances = [] } = definition;
    for (const held of referencedTypes(fields ?? definition, schema)) {
      if (!holders.has(held)) holders.set(held, []);
      holders.get(held)!.push(name);
    }
    if (instances.length > 0 || fields?.some(isDecodedOnly)) pending.push(name);
  }

  const split = new Set<string>();
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (split.has(name)) continue;
    split.add(name);
    pending.push(...(holders.get(name) ?? []));
  }
  cache.set(schema, split);
  return split;
}

/** Whether a schema type has an `Input` and an `Output` type in Rust, rather than one for both. */
export function isSplit(typeName: string, schema: BinarySchema): boolean {
  return splitTypes(schema).has(typeName);
}

/** The same for what a field, array item or inline union holds. */
export function holdsSplit(shape: any, schema: BinarySchema): boolean {
  return [...referencedTypes(shape, schema)].some((name) => isSplit(name, schema));
}

/** The Rust type of a schema type. */
export function rustTypeFor(typeName: string, schema: BinarySchema, direction: Direction): string {
  return `${toRustTypeName(typeName)}${isSplit(typeName, schema) ? direction : ""}`;
}

/** The Rust enum of a union that is defined in the field `union.name` of a type. */
export function inlineEnumFor(parentTypeName: string, union: any, schema: BinarySchema, direction: Direction): string {
  return `${inlineEnumName(parentTypeName, union.name ?? "")}${holdsSplit(union, schema) ? direction : ""}`;
}
