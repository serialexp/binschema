// ABOUTME: Follows type aliases to the definition they stand for
// ABOUTME: Shared by the validator and the generators

import type { BinarySchema } from "./binary-schema.js";

/** The definition behind `definition` when that names an alias, else `definition` itself. Stops at a cycle. */
export function resolveAlias(definition: any, schema: BinarySchema): any {
  const seen = new Set<string>();
  while (definition && typeof definition.type === "string" && schema.types[definition.type] && !seen.has(definition.type)) {
    seen.add(definition.type);
    definition = schema.types[definition.type];
  }
  return definition;
}

/** How many aliases lie between a type name and the array it stands for. 0 when it does not name an array. */
export function arrayAliasDepth(typeName: string | undefined, schema: BinarySchema): number {
  return aliasDepth(typeName, "array", schema);
}

/** How many aliases lie between a type name and the string, array or bytes it stands for. 0 when it names no such thing. */
export function aliasDepth(typeName: string | undefined, kind: "string" | "array" | "bytes", schema: BinarySchema): number {
  let depth = 0;
  for (let definition: any = { type: typeName }; ; depth++) {
    if (definition.type === kind) return depth;
    definition = schema.types[definition.type];
    if (!definition || depth > Object.keys(schema.types).length) return 0;
  }
}
