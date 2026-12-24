// ABOUTME: Translates schema expressions to TypeScript
// ABOUTME: Shared by the encoder, the decoder, computed fields and size calculation

import type { BinarySchema, Field } from "../../schema/binary-schema.js";
import {
  parseCondition, parseCount, resolveCondition,
  type ComparisonOperator, type Condition, type Operand,
} from "../../schema/expression.js";
import { missingConditionalMessage, needsConditionalValue } from "../conditional-value.js";
import type { StatedLength } from "../stated-length.js";

/** Whether the field is only there when its `conditional` holds. */
export function isFieldConditional(field: Field): boolean {
  return 'conditional' in field && field.conditional !== undefined;
}

const OPERATIONS = {
  "+": "__bs_add", "-": "__bs_sub", "*": "__bs_mul", "/": "__bs_div", "%": "__bs_rem",
  "&": "__bs_and", "|": "__bs_or", "^": "__bs_xor",
} as const;

const COMPARISONS: Record<ComparisonOperator, string> = {
  "==": "__bs_eq", "!=": "__bs_ne", "<": "__bs_lt", "<=": "__bs_le", ">": "__bs_gt", ">=": "__bs_ge",
};

/** The functions of `runtime/expr-helpers.ts` that generated code may call. */
export const EXPRESSION_HELPERS: readonly string[] = [
  ...Object.values(OPERATIONS), ...Object.values(COMPARISONS), "__bs_true", "__bs_false", "__bs_count",
  "__bs_check_count", "__bs_check_size",
];

/** The code that reads the field at a path, `undefined` when it is not there. */
type Access = (path: string[]) => string;

function operandToTypeScript(operand: Operand, access: Access): string {
  switch (operand.kind) {
    case "int":
      return Number.isSafeInteger(Number(operand.value)) ? `${operand.value}` : `${operand.value}n`;
    case "string":
      return JSON.stringify(operand.value);
    case "path":
      return access(operand.path);
    case "operation":
      return `${OPERATIONS[operand.operator]}(${operandToTypeScript(operand.left, access)}, ${operandToTypeScript(operand.right, access)})`;
  }
}

function conditionToTypeScript(condition: Condition, access: Access, isNumber: boolean): string {
  switch (condition.kind) {
    case "constant":
      return `${condition.value}`;
    case "all": case "any":
      return `(${condition.terms.map((term) => conditionToTypeScript(term, access, isNumber)).join(condition.kind === "all" ? " && " : " || ")})`;
    case "truth":
      return `${condition.expected ? "__bs_true" : "__bs_false"}(${operandToTypeScript(condition.operand, access)})`;
    case "comparison": {
      const { left, right } = condition;
      const code = [left, right].map((side) => operandToTypeScript(side, access));
      if (isNumber && [left, right].every((side) => side.kind !== "operation")) {
        const operator = { "==": "===", "!=": "!==" }[condition.operator as string] ?? condition.operator;
        return `${code[0]} ${operator} ${code[1]}`;
      }
      return `${COMPARISONS[condition.operator]}(${code.join(", ")})`;
    }
  }
}

const accessIn = (basePath: string): Access => (path) => `${basePath}.${path.join("?.")}`;

/**
 * The TypeScript for the `conditional` of a field in the object at `basePath`, like
 * `value` or `value.maybe_id`.
 *
 * An encoder passes the fields of that object: it may have been given a value for a field
 * whose own condition fails, and that field is not there. A decoder never has one.
 */
export function convertConditionalToTypeScript(
  condition: string,
  basePath: string = "value",
  scope?: { fields: Field[]; schema: BinarySchema }
): string {
  const tree = scope ? resolveCondition(condition, scope.fields, scope.schema) : parseCondition(condition);
  return conditionToTypeScript(tree, accessIn(basePath), false);
}

/** The TypeScript for the `when` of a variant; `isNumber` when `value` is known to be one. */
export function convertWhenToTypeScript(when: string, value: string, isNumber: boolean): string {
  return conditionToTypeScript(parseCondition(when), () => value, isNumber);
}

/** The TypeScript for a `count_expr` over the fields of the object at `basePath`: a number, or it throws. */
export function convertCountToTypeScript(expression: string, basePath: string): string {
  return `__bs_count(${operandToTypeScript(parseCount(expression), accessIn(basePath))}, ${JSON.stringify(expression)})`;
}

/** The arguments that tell the runtime about a stated length: its value in the object at `basePath`, and its expression. */
export function statedArguments({ expression }: StatedLength, basePath: string): string {
  return `${operandToTypeScript(parseCount(expression), accessIn(basePath))}, ${JSON.stringify(expression)}`;
}

/** Code that refuses a value without this field, for where its condition holds. */
export function generatePresenceCheck(field: Field, valueExpr: string, indent: string): string {
  if (!needsConditionalValue(field)) return "";
  return `${indent}if (${valueExpr} == null) throw new BinSchemaError(ErrorCode.INVALID_VALUE, ${JSON.stringify(missingConditionalMessage(field))});\n`;
}
