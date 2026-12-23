/**
 * `_root.<path>` as the length of an array or a string, or as the position of an instance,
 * shared by the generators whose decoders publish the values that nested types read from the message being decoded.
 *
 * The message is whatever type a decode starts with, so any type can be it. Only what the
 * schema refers to is published, and only types that can reach a reference take part.
 */

import type { BinarySchema, Field } from "../schema/binary-schema.js";
import { resolvePath } from "../schema/expression.js";
import { referencedTypes } from "./recursion.js";

const PREFIX = "_root.";

/** The path below the message that a `length_field` or `position` refers to, or undefined for one outside it. */
export function rootPath(reference: unknown): string | undefined {
  return typeof reference === "string" && reference.startsWith(PREFIX) ? reference.slice(PREFIX.length) : undefined;
}

function collectPaths(node: any, found: Set<string>): void {
  if (!node || typeof node !== "object") return;
  for (const reference of [node.length_field, node.position]) {
    const path = rootPath(reference);
    if (path !== undefined) found.add(path);
  }
  for (const entry of Object.values(node)) collectPaths(entry, found);
}

interface RootUse {
  paths: ReadonlySet<string>;
  /** The types that refer to the message, themselves or through what they contain. */
  readers: ReadonlySet<string>;
}

const cache = new WeakMap<BinarySchema, RootUse>();

function rootUse(schema: BinarySchema): RootUse {
  const cached = cache.get(schema);
  if (cached) return cached;

  const paths = new Set<string>();
  const readers = new Set<string>();
  const containers = new Map<string, string[]>();
  for (const [name, definition] of Object.entries(schema.types ?? {})) {
    const own = new Set<string>();
    collectPaths(definition, own);
    if (own.size) readers.add(name);
    for (const path of own) paths.add(path);
    for (const target of referencedTypes(definition, schema)) {
      containers.set(target, [...(containers.get(target) ?? []), name]);
    }
  }
  // A Set visits what is added to it during the loop
  for (const name of readers) {
    for (const container of containers.get(name) ?? []) readers.add(container);
  }

  const use = { paths, readers };
  cache.set(schema, use);
  return use;
}

/** Whether decoding this type can read a value of the message around it. */
export function readsRoot(typeName: string, schema: BinarySchema): boolean {
  return rootUse(schema).readers.has(typeName);
}

/** The fields a path can start with in a struct: those of its sequence and its instances. */
export function rootFields(sequence: Field[], instances: any[] | undefined): Field[] {
  return [...sequence, ...(instances ?? []).map(({ name, type }) => ({ name, type }) as Field)];
}

/** The paths, without `_root.`, that lead to an integer below the field `name`, one of `fields`. */
export function rootPathsBelow(name: string, fields: Field[], schema: BinarySchema): string[] {
  return [...rootUse(schema).paths].filter((path) => {
    if (path.split(".")[0] !== name) return false;
    try {
      return resolvePath(path.split("."), fields, schema).type.kind === "int";
    } catch {
      return false; // Meant for another type that a decode can start with
    }
  });
}
