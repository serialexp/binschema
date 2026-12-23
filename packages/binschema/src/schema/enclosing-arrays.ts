// ABOUTME: Finds how many structs lie between a type and the arrays in the structs around it
// ABOUTME: Tells the validator whether a path like '../../items' says where the array is

import type { BinarySchema } from "./binary-schema.js";
import { resolveAlias } from "./type-alias.js";
import { referencedTypes } from "../generators/recursion.js";

/** The structs that hold a value of each struct, directly or in an array, optional, alias or union. */
function structsAround(schema: BinarySchema): Map<string, Set<string>> {
  const around = new Map<string, Set<string>>();
  for (const [outer, definition] of Object.entries<any>(schema.types)) {
    if (!definition.sequence) continue;
    // A set is iterated over in order, including what is added meanwhile. The fields only: instances are not encoded.
    const inside = new Set(referencedTypes(definition.sequence, schema));
    for (const name of inside) {
      const inner: any = schema.types[name];
      if (inner.sequence) around.set(name, (around.get(name) ?? new Set()).add(outer));
      else for (const further of referencedTypes(inner, schema)) inside.add(further);
    }
  }
  return around;
}

function isArray(field: any, schema: BinarySchema): boolean {
  const definition = resolveAlias(field, schema);
  if (definition?.type !== "optional") return definition?.type === "array";
  const value = definition.value_type;
  return resolveAlias(typeof value === "string" ? { type: value } : value, schema)?.type === "array";
}

/** Where a type finds the closest array of a name, counted in structs: 1 for `../`. */
interface ArrayPlace {
  /** Whether it is at the stated level, in one of the places where the type is used at least. */
  isAtLevel: boolean;
  /** The nearest level where it is instead. Undefined if no struct around the type has the array. */
  otherLevel?: number;
}

/**
 * Prepares the lookup for a schema without templates. The result is undefined for a
 * type that no struct holds, which tells nothing about what is around it.
 */
export function arrayPlaces(schema: BinarySchema): (typeName: string, arrayName: string, level: number) => ArrayPlace | undefined {
  const around = structsAround(schema);
  return (typeName, arrayName, statedLevel) => {
    if (!around.has(typeName)) return undefined;
    let otherLevel: number | undefined;
    let reached: ReadonlySet<string> = around.get(typeName)!;
    // Structs that hold themselves have no last level, but every struct is reached within as many levels as there are
    const lastLevel = Math.max(statedLevel, around.size + 1);
    for (let level = 1; level <= lastLevel && reached.size > 0; level++) {
      if (level > statedLevel && otherLevel !== undefined) break;
      const further = new Set<string>();
      for (const name of reached) {
        const fields: any[] = (schema.types[name] as any).sequence;
        if (!fields.some((field) => field.name === arrayName && isArray(field, schema))) {
          around.get(name)?.forEach((outer) => further.add(outer));
        } else if (level === statedLevel) {
          return { isAtLevel: true };
        } else {
          otherLevel ??= level;
        }
      }
      reached = further;
    }
    return { isAtLevel: false, otherLevel };
  };
}
