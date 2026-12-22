/**
 * What generators need to know to emit a size calculation: which sizes follow
 * from a value field by field, and which only from encoding it.
 */

import { type BinarySchema, type Field, isEnumType } from "../schema/binary-schema.js";
import { referencedTypes } from "./recursion.js";

/** Encoded bytes of a type that always takes the same whole number of them, or undefined. */
export function fixedWidthOf(typeName: string, schema?: BinarySchema): number | undefined {
  switch (typeName) {
    case "uint8":
    case "int8":
    case "bool":
      return 1;
    case "uint16":
    case "int16":
      return 2;
    case "uint32":
    case "int32":
    case "float32":
      return 4;
    case "uint64":
    case "int64":
    case "float64":
      return 8;
  }
  const typeDef = schema?.types[typeName] as any;
  return typeDef && isEnumType(typeDef) ? fixedWidthOf(typeDef.repr) : undefined;
}

/** Width in bits of a `bit`, `int` or `bitfield`, which is what its encoder writes. */
export function bitWidthOf(field: any): number {
  return field.type === "bitfield"
    ? field.fields.reduce((sum: number, sub: any) => sum + sub.size, 0)
    : field.size;
}

/** The sibling a computed varlength field measures, when that needs nothing but the sibling. */
export function measuredSibling(field: any, containingFields: Field[] | undefined): any {
  const { type, target, from_after_field } = field.computed;
  if (!["length_of", "count_of"].includes(type) || from_after_field || typeof target !== "string") return undefined;
  const sibling = containingFields?.find((f) => (f as any).name === target) as any;
  if (!sibling || ["choice", "discriminated_union"].includes(sibling.type)) return undefined;
  return sibling;
}

/**
 * Whether the width of this field can only be told by encoding it with its
 * neighbours. `field` may also be an item or value definition without a name.
 */
function needsEncodingItself(field: any, schema: BinarySchema, containingFields?: Field[], seen: ReadonlySet<string> = new Set()): boolean {
  if (field.computed) {
    if (fixedWidthOf(field.type) !== undefined) return false;
    return field.type !== "varlength" || !measuredSibling(field, containingFields);
  }
  const inner = (definition: any) => needsEncodingItself(definition, schema, undefined, seen);
  switch (field.type) {
    case "bit":
    case "int":
    case "bitfield":
      return bitWidthOf(field) % 8 !== 0;
    case "compressed":
    case "back_reference":
      return true;
    case "optional":
      return field.presence_type === "bit"
        || inner(typeof field.value_type === "object" ? field.value_type : { type: field.value_type });
    case "array":
      // The encoder stops at a terminal variant, and leaves the terminator out.
      return !!field.terminal_variants?.length || inner(field.items ?? {});
    case "choice":
      return field.choices.some(inner);
    case "discriminated_union":
      return field.variants.some((variant: any) => inner({ type: variant.type }));
  }
  // An alias is encoded inline, so its bits pack with the neighbours too. A
  // struct has an encoder of its own and always takes whole bytes.
  const typeDef = schema.types[field.type] as any;
  if (!typeDef || typeDef.sequence || isEnumType(typeDef) || seen.has(field.type)) return false;
  return needsEncodingItself(typeDef, schema, undefined, new Set([...seen, field.type]));
}

/** Whether the size of a value of this type depends on the message around it. */
function dependsOnSurroundings(definition: any, schema: BinarySchema, visited: Set<string>): boolean {
  const contains = (node: any): boolean => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(contains);
    if (node.type === "back_reference") return true;
    if (node.type === "varlength" && node.computed && !/^\w+$/.test(node.computed.target ?? "_")) return true;
    return Object.values(node).some(contains);
  };
  if (contains(definition)) return true;
  for (const name of referencedTypes(definition, schema)) {
    if (visited.has(name)) continue;
    visited.add(name);
    if (dependsOnSurroundings(schema.types[name], schema, visited)) return true;
  }
  return false;
}

/** Whether calculateSize() of a type with these fields has to encode the value. */
export function mustEncodeToMeasure(fields: Field[], schema: BinarySchema): boolean {
  return fields.some((field) => needsEncodingItself(field, schema, fields))
    || dependsOnSurroundings(fields, schema, new Set());
}
