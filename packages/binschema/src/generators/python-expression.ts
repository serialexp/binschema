// ABOUTME: Translates schema expressions to Python
// ABOUTME: The operators are the functions of python/runtime/expr.py, which generated code imports as `_expr`

import type { BinarySchema, Field } from "../schema/binary-schema.js";
import {
  parseCondition, parseCount, resolveCondition,
  type ComparisonOperator, type Condition, type Operand,
} from "../schema/expression.js";
import type { StatedLength } from "./stated-length.js";

const OPERATIONS = { "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "rem", "&": "and_", "|": "or_", "^": "xor" } as const;

const COMPARISONS: Record<ComparisonOperator, string> = { "==": "eq", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge" };

/** The code that reads the field at a path, `None` when it is not there. */
type Access = (path: string[]) => string;

function operandToPython(operand: Operand, access: Access): string {
  switch (operand.kind) {
    case "int":
      return `${operand.value}`;
    case "string":
      return JSON.stringify(operand.value);
    case "path":
      return access(operand.path);
    case "operation":
      return `_expr.${OPERATIONS[operand.operator]}(${operandToPython(operand.left, access)}, ${operandToPython(operand.right, access)})`;
  }
}

function conditionToPython(condition: Condition, access: Access, isNumber: boolean): string {
  switch (condition.kind) {
    case "constant":
      return condition.value ? "True" : "False";
    case "all": case "any":
      return `(${condition.terms.map((term) => conditionToPython(term, access, isNumber)).join(condition.kind === "all" ? " and " : " or ")})`;
    case "truth":
      return `_expr.${condition.expected ? "is_true" : "is_false"}(${operandToPython(condition.operand, access)})`;
    case "comparison": {
      const { left, right, operator } = condition;
      const code = [left, right].map((side) => operandToPython(side, access));
      return isNumber && [left, right].every((side) => side.kind !== "operation")
        ? `${code[0]} ${operator} ${code[1]}`
        : `_expr.${COMPARISONS[operator]}(${code.join(", ")})`;
    }
  }
}

const accessIn = (basePath: string): Access => (path) => {
  const names = path.map((name) => JSON.stringify(name)).join(", ");
  return path.length === 1 ? `${basePath}.get(${names})` : `_expr.get(${basePath}, ${names})`;
};

/**
 * The Python for the `conditional` of a field in the dict `basePath`. An encoder passes
 * the fields of its struct: it may have been given a value for a field whose own
 * condition fails, and that field is not there. A decoder never has one.
 */
export function convertConditionalToPython(condition: string, basePath: string, scope?: { fields: Field[]; schema: BinarySchema }): string {
  const tree = scope ? resolveCondition(condition, scope.fields, scope.schema) : parseCondition(condition);
  return conditionToPython(tree, accessIn(basePath), false);
}

/** The Python for the `when` of a variant; `isNumber` when `value` is known to be one. */
export function convertWhenToPython(when: string, value: string, isNumber: boolean): string {
  return conditionToPython(parseCondition(when), () => value, isNumber);
}

/** The Python for a `count_expr` over the fields in the dict `basePath`: an int, or it raises. */
export function convertCountToPython(expression: string, basePath: string): string {
  return `_expr.count(${operandToPython(parseCount(expression), accessIn(basePath))}, ${JSON.stringify(expression)})`;
}

/** The arguments that tell the runtime about a stated length: its value in the dict `basePath`, and its expression. */
export function statedArguments({ expression }: StatedLength, basePath: string): string {
  return `${operandToPython(parseCount(expression), accessIn(basePath))}, ${JSON.stringify(expression)}`;
}
