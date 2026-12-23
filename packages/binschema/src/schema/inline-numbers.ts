// ABOUTME: Pre-pass that replaces references to a named number (`Count: { type: "uint8" }`) by the number itself
// ABOUTME: For the generators whose named types are structs, which cannot be used where a number is needed

import type { BinarySchema } from "./binary-schema.js";

const NUMBERS = new Set([
  "bit", "int", "bool", "varlength", "float32", "float64",
  "uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64",
]);

/** The definition of the number a type name stands for, following names of names. */
function numberBehind(name: unknown, types: Record<string, any>): any | undefined {
  const seen = new Set<unknown>();
  while (typeof name === "string" && Object.hasOwn(types, name) && !seen.has(name)) {
    seen.add(name);
    const definition = types[name];
    if (NUMBERS.has(definition.type)) return definition;
    name = definition.type;
  }
  return undefined;
}

/** `element`, of a named number type, with that number as its type. */
function withNumber(element: any, number: any): any {
  const { description: _, ...shape } = number;
  return { ...shape, ...element, type: number.type };
}

/**
 * Give every field, array item and optional value of a named number type the type
 * itself, so that lengths, conditions and union tags can use its value directly.
 *
 * The named types stay, for encoding one on its own, as a union variant and as an
 * instance. The schema passed in is not changed.
 */
export function inlineNumbers(schema: BinarySchema): BinarySchema {
  const types = schema.types as Record<string, any>;
  if (!Object.keys(types).some((name) => numberBehind(name, types))) return schema;

  const inline = (element: any): any => {
    const number = numberBehind(element.type, types);
    if (number) return withNumber(element, number);
    const result = { ...element };
    if (typeof element.items === "string") {
      const item = numberBehind(element.items, types);
      if (item) result.items = inline({ type: element.items });
    } else if (element.items) {
      result.items = inline(element.items);
    }
    if (typeof element.value_type === "string") {
      const value = numberBehind(element.value_type, types);
      if (value) {
        const { type, ...settings } = inline({ type: element.value_type });
        result.value_type = Object.keys(settings).length === 0 ? type : { type, ...settings };
      }
    } else if (element.value_type) {
      result.value_type = inline(element.value_type);
    }
    return result;
  };

  const inlined: Record<string, any> = {};
  for (const [name, definition] of Object.entries(types)) {
    if (numberBehind(name, types)) inlined[name] = definition;
    else if (definition.sequence) inlined[name] = { ...definition, sequence: definition.sequence.map(inline) };
    else inlined[name] = inline(definition);
  }
  return { ...schema, types: inlined };
}

/**
 * Give every computed field of a named number type the type itself, for generators
 * that otherwise use the named type. The schema passed in is not changed.
 */
export function inlineComputedNumbers(schema: BinarySchema): BinarySchema {
  const types = schema.types as Record<string, any>;
  const inline = (field: any): any => {
    const number = field.computed && numberBehind(field.type, types);
    return number ? withNumber(field, number) : field;
  };
  const inlined = Object.entries(types).map(([name, definition]) =>
    [name, definition.sequence ? { ...definition, sequence: definition.sequence.map(inline) } : definition]);
  return { ...schema, types: Object.fromEntries(inlined) };
}
