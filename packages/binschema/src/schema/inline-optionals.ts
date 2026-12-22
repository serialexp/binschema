// ABOUTME: Pre-pass that replaces references to a named optional (`Maybe: { type: "optional", … }`) by the optional itself
// ABOUTME: So a field of such a type can be left out, in every language, like one that is written as an optional

import type { BinarySchema } from "./binary-schema.js";
import { resolveAlias } from "./type-alias.js";

/**
 * Give every field, array item and nested value of a named optional type the
 * definition of that type.
 *
 * The named types stay, for encoding one on its own and as a union variant. The
 * schema passed in is not changed, and returned as it is when it has none.
 */
export function inlineOptionals(schema: BinarySchema): BinarySchema {
  const types = schema.types as Record<string, any>;
  const optionals = new Map<string, any>();
  for (const name of Object.keys(types)) {
    const definition = resolveAlias({ type: name }, schema);
    if (definition?.type === "optional") optionals.set(name, definition);
  }
  if (optionals.size === 0) return schema;

  // `within` holds the names being replaced: an optional of itself has no end
  const inline = (element: any, within: ReadonlySet<string>): any => {
    if (optionals.has(element.type) && !within.has(element.type)) {
      const { description: _, ...shape } = optionals.get(element.type);
      return inline({ ...shape, ...element, type: "optional" }, new Set([...within, element.type]));
    }
    const result = { ...element };
    for (const key of ["items", "value_type"]) {
      const nested = element[key];
      if (nested && typeof nested === "object") result[key] = inline(nested, within);
      else if (optionals.has(nested) && !within.has(nested)) result[key] = inline({ type: nested }, within);
    }
    return result;
  };

  const inlined: Record<string, any> = {};
  for (const [name, definition] of Object.entries(types)) {
    if (optionals.has(name)) inlined[name] = definition;
    else if (definition.sequence) inlined[name] = { ...definition, sequence: definition.sequence.map((field: any) => inline(field, new Set())) };
    else inlined[name] = inline(definition, new Set());
  }
  return { ...schema, types: inlined };
}
