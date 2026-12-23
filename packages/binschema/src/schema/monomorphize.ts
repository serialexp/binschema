// ABOUTME: Pre-pass that monomorphizes parameterized templates like Optional<T>
// ABOUTME: into concrete named types (e.g. OptionalUint64), so downstream
// ABOUTME: consumers see only ordinary type references.

import type { BinarySchema } from "./binary-schema.js";

/**
 * Capitalize the first character — used to mangle a type-arg into a
 * Rust/Go/Python-friendly suffix. e.g. "uint64" → "Uint64",
 * "String" → "String" (already capitalized).
 */
function capitalizeFirst(s: string): string {
  if (s.length === 0) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The properties that hold the name of a type. */
const TYPE_KEYS: ReadonlySet<string> = new Set(["type", "value_type", "target_type", "element_type"]);

/** A selector in the target of a computed field, whose argument is a type: `../items[first<Chunk>]`. */
const SELECTOR = /\b(first|last|corresponding)<(.+?)>(?=\])/g;

/** Type arguments nested deeper than this come from a template that instantiates itself with ever larger ones. */
const MAX_ARGUMENT_DEPTH = 16;

/**
 * Pre-pass: monomorphize parameterized templates like `Optional<T>`.
 *
 * The schema author may declare a generic template (e.g. `"Optional<T>"`) and
 * refer to it as `Optional<uint64>` wherever a type can be named. The
 * generators have no notion of generics; before code generation this gives each
 * instantiation a type of its own (a copy of the template named
 * `OptionalUint64`, with `uint64` for every `T`) and refers to that instead.
 * Arguments may be instantiations too: `Optional<List<X>>` becomes
 * `OptionalListX`. The templates themselves are left out.
 *
 * @param schemaInput  The user-authored schema (NOT mutated).
 * @returns A schema without templates; `schemaInput` itself when it has none.
 */
export function monomorphizeTemplates(schemaInput: BinarySchema): BinarySchema {
  const templates = new Map<string, any>();
  const declared: [string, any][] = [];
  for (const [name, definition] of Object.entries(schemaInput.types ?? {})) {
    const template = name.match(/^(\w+)<T>$/);
    if (template) templates.set(template[1], definition);
    else declared.push([name, definition]);
  }
  if (templates.size === 0) return schemaInput;

  const types: Record<string, any> = {};
  /** What each name stands for: itself, or the instantiation it was made for. */
  const origins = new Map<string, string>(declared.map(([name]) => [name, name]));

  /** The name of the ordinary type that `name` stands for, which is made if need be. */
  const resolve = (name: string): string => {
    const generic = name.match(/^(\w+)<(.+)>$/);
    const template = generic && templates.get(generic[1]);
    if (!template) return name;
    if (name.split("<").length > MAX_ARGUMENT_DEPTH) {
      throw new Error(`Template '${generic[1]}<T>' is used with ever larger type arguments, such as '${name}'`);
    }

    const typeArg = resolve(generic[2]);
    const instantiation = `${generic[1]}<${typeArg}>`;
    const mangled = generic[1] + capitalizeFirst(typeArg);
    const origin = origins.get(mangled);
    if (origin !== undefined && origin !== instantiation) {
      throw new Error(`Type '${name}' needs the name '${mangled}', which '${origin}' already has`);
    }
    if (origin === undefined) {
      // Registered first, as the template may refer to this same instantiation
      origins.set(mangled, instantiation);
      types[mangled] = rewrite(template, (type) => resolve(type.replace(/^T$|(?<=<)T(?=>)/g, generic[2])));
    }
    return mangled;
  };

  /** A copy of part of a definition, with every type name in it replaced by what `typeName` makes of it. */
  const rewrite = (node: any, typeName: (name: string) => string): any => {
    if (Array.isArray(node)) return node.map((item) => rewrite(item, typeName));
    if (!node || typeof node !== "object") return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => {
        if (typeof value !== "string") return [key, rewrite(value, typeName)];
        if (TYPE_KEYS.has(key)) return [key, typeName(value)];
        if (key === "target") return [key, value.replace(SELECTOR, (_, selector, type) => `${selector}<${typeName(type)}>`)];
        return [key, value];
      }),
    );
  };

  for (const [name, definition] of declared) types[name] = rewrite(definition, resolve);
  return { ...schemaInput, types };
}
