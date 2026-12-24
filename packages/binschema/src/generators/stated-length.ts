// ABOUTME: Finds the length that the caller states for a field, as opposed to one that is computed
// ABOUTME: An encoder checks it against the data, so that it never writes a message that says something else

import type { BinarySchema, Field } from "../schema/binary-schema.js";
import { parseCount, resolvePath, type Operand } from "../schema/expression.js";

/** The length that a decoder will give a field, from the values that the caller gives for other fields. */
export interface StatedLength {
  /** A `count_expr` over the fields of the struct that has the field. */
  expression: string;
  /** What it counts: the items of an array, or the bytes that a string or a union is written as. */
  unit: "items" | "bytes";
}

/**
 * The stated length of a field in a struct with these `fields`. There is none if the length
 * is a computed value, which always fits, or if it is in a struct further out.
 */
export function statedLength(field: Field, fields: readonly Field[] | undefined, schema: BinarySchema): StatedLength | undefined {
  const { kind, count_expr, length_field, byte_budget, type } = field as any;
  const text: string | undefined = kind === "computed_count" ? count_expr : kind === "field_referenced" ? length_field : byte_budget?.field;
  if (!text || !fields || text.startsWith("_root.")) return undefined;
  const expression = suppliedExpression(parseCount(text), [...fields], schema);
  return expression === undefined ? undefined : { expression, unit: type === "array" ? "items" : "bytes" };
}

/** An expression with the values of `const` fields filled in, or undefined if the caller does not give all the others. */
function suppliedExpression(operand: Operand, fields: Field[], schema: BinarySchema): string | undefined {
  switch (operand.kind) {
    case "int": return operand.value < 0n ? `(0 - ${-operand.value})` : `${operand.value}`;
    case "string": return undefined;
    case "operation": {
      const sides = [operand.left, operand.right].map((side) => suppliedExpression(side, fields, schema));
      return sides.includes(undefined) ? undefined : `(${sides[0]} ${operand.operator} ${sides[1]})`;
    }
    case "path": {
      const path = operand.path.join(".");
      const field = fieldAt(operand.path, fields, schema);
      if (!field || field.computed) return undefined;
      return field.const === undefined ? path : suppliedExpression({ kind: "int", value: BigInt(field.const) }, fields, schema);
    }
  }
}

/** The number at a path from a struct with these fields, or undefined if it is not in there. */
function fieldAt(path: string[], fields: Field[], schema: BinarySchema): any {
  if (!fields.some(({ name }) => name === path[0])) return undefined;
  const { steps, type } = resolvePath(path, fields, schema);
  return type.kind === "int" ? steps.at(-1)!.field : undefined;
}
