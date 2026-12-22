// ABOUTME: Recursive types in Zig: pointers for values that hold their own type,
// ABOUTME: and named types and functions for aliases that contain themselves.

import type { BinarySchema } from "../../schema/binary-schema.js";
import { nestingTypes } from "../recursion.js";
import { ALLOC, DEC } from "./context.js";
import { uniqueVar, zigTypeName } from "./naming.js";
import { resolveAliasName } from "./types.js";

/** The names of the types whose values a field holds in place: not behind a slice. */
function typesHeldInPlace(shape: any): string[] {
  if (typeof shape === "string") return [shape];
  switch (shape?.type) {
    case "array": return [];
    case "optional":
    case "compressed": return typesHeldInPlace(shape.value_type);
    case "back_reference": return [shape.target_type];
    case "discriminated_union": return shape.variants.map((v: any) => v.type);
    case "choice": return shape.choices.map((c: any) => c.type);
    default: return typeof shape?.type === "string" ? [shape.type] : [];
  }
}

/** Whether a value of the field can hold a value of the struct `structName` in place. */
function holdsInPlace(field: any, structName: string, schema: BinarySchema): boolean {
  const reached = new Set(typesHeldInPlace(field));
  for (const name of reached) {
    if (name === structName) return true;
    const typeDef = schema.types[name] as any;
    if (!typeDef) continue;
    for (const member of [...(typeDef.sequence ?? [typeDef]), ...(typeDef.instances ?? [])]) {
      const shape = typeof member.type === "object" ? { type: "discriminated_union", ...member.type } : member;
      for (const held of typesHeldInPlace(shape)) reached.add(held);
    }
  }
  return false;
}

/**
 * The fields of a struct, with `boxed` set on those that would make the struct
 * contain itself. Such a field holds a pointer (`*const T`), inside the `?` of an
 * optional or conditional field.
 */
export function withBoxes(fields: any[], structName: string | undefined, schema: BinarySchema): any[] {
  if (!structName || !nestingTypes(schema).has(structName)) return fields;
  return fields.map((field) => holdsInPlace(field, structName, schema) ? { ...field, boxed: true } : field);
}

/** Whether the pointer of a boxed field starts at this shape: an optional has it around its value. */
export function isPointer(field: any): boolean {
  return field.boxed === true && !field.conditional && field.type !== "optional";
}

export function withoutBox(field: any): any {
  const { boxed: _, ...inner } = field;
  return inner;
}

/** Decode into newly allocated memory and point `lhs` at it. */
export function emitPointerDecode(
  valueType: string,
  lhs: string,
  indent: string,
  decodeInto: (lhs: string, indent: string) => string[],
): string[] {
  const box = uniqueVar("_box");
  return [
    `${indent}{`,
    `${indent}    const ${box} = try ${ALLOC}.create(${valueType});`,
    `${indent}    errdefer ${ALLOC}.destroy(${box});`,
    ...decodeInto(`${box}.*`, indent + "    "),
    `${indent}    ${lhs} = ${box};`,
    `${indent}}`,
  ];
}

/**
 * The type a reference names, if that type contains itself without a struct in
 * between (an array of itself, say). Other aliases are written out where they are
 * used; that would never end for these, so they are coded by functions. (Not a
 * back-reference: those only occur as union variants, which write them out.)
 */
export function recursiveAlias(typeName: string, schema: BinarySchema): string | null {
  const name = resolveAliasName(schema, typeName);
  const typeDef = schema.types[name] as any;
  if (!typeDef || typeDef.sequence || typeDef.type === "back_reference") return null;
  return nestingTypes(schema).has(name) ? name : null;
}

/**
 * Whether the type needs a Zig type of its own, a struct with the array as its
 * `value`: a slice type cannot name itself.
 */
export function isRecursiveArray(typeName: string, schema: BinarySchema): boolean {
  const name = recursiveAlias(typeName, schema);
  return name !== null && (schema.types[name] as any).type === "array";
}

/** Count a value of a recursive type towards the nesting limit until the end of the block. */
export function emitNestingGuard(typeName: string, schema: BinarySchema, indent: string): string[] {
  if (!nestingTypes(schema).has(typeName)) return [];
  return [
    `${indent}try ${DEC}.enterNested();`,
    `${indent}defer ${DEC}.leaveNested();`,
  ];
}

/** `encode<Name>Into` / `decode<Name>With` of a recursive alias. */
export function aliasFunctionName(kind: "encode" | "decode", typeName: string): string {
  return `${kind}${zigTypeName(typeName)}${kind === "encode" ? "Into" : "With"}`;
}
