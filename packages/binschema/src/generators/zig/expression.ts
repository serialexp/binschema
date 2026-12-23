// ABOUTME: Translates schema expressions to Zig
// ABOUTME: Computes in the type of the fields where that is exact, and with the runtime's expr module elsewhere

import type { BinarySchema, Field } from "../../schema/binary-schema.js";
import {
  comparesStrings, fitsFieldType, resolveCondition, resolveCount, resolveWhen,
  type ComparisonOperator, type Condition, type Operand, type ResolvedPath, type ScalarType,
} from "../../schema/expression.js";
import { RT } from "./context.js";
import { zigFieldName } from "./naming.js";

const OPERATIONS = { "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "rem", "&": "bitAnd", "|": "bitOr", "^": "bitXor" } as const;

const COMPARISONS: Record<ComparisonOperator, string> = { "==": "eq", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge" };

/** Zig code for a field, and what must not be null before that code can run, outermost first. */
type Access = (target: ResolvedPath) => { code: string; optionals: string[] };

/** The operand in the type of its fields, see `fitsFieldType`. */
function nativeOperand(operand: Operand<ResolvedPath>, access: Access): string {
  switch (operand.kind) {
    case "int": return `${operand.value}`;
    case "string": return JSON.stringify(operand.value);
    case "path": return access(operand.target).code;
    case "operation": return `(${nativeOperand(operand.left, access)} ${operand.operator} ${nativeOperand(operand.right, access)})`;
  }
}

/** The operand as a `?i128`. */
function intOperand(operand: Operand<ResolvedPath>, access: Access): string {
  switch (operand.kind) {
    case "int": return `${operand.value}`;
    case "string": throw new Error("a string is not an integer");
    case "path": {
      const { code } = access(operand.target);
      return operand.target.type.kind === "bool" ? `@intFromBool(${code})` : code;
    }
    case "operation":
      return `${RT}.expr.${OPERATIONS[operand.operator]}(${intOperand(operand.left, access)}, ${intOperand(operand.right, access)})`;
  }
}

function optionalsIn(operand: Operand<ResolvedPath>, access: Access): string[] {
  if (operand.kind === "path") return access(operand.target).optionals;
  return operand.kind === "operation" ? [...optionalsIn(operand.left, access), ...optionalsIn(operand.right, access)] : [];
}

function comparison(operator: ComparisonOperator, left: Operand<ResolvedPath>, right: Operand<ResolvedPath>, access: Access): string {
  if (comparesStrings(left, right)) {
    return `${operator === "==" ? "" : "!"}std.mem.eql(u8, ${nativeOperand(left, access)}, ${nativeOperand(right, access)})`;
  }
  return fitsFieldType(left, right)
    ? `${nativeOperand(left, access)} ${operator} ${nativeOperand(right, access)}`
    : `${RT}.expr.${COMPARISONS[operator]}(${intOperand(left, access)}, ${intOperand(right, access)})`;
}

function conditionToZig(condition: Condition<ResolvedPath>, access: Access): string {
  switch (condition.kind) {
    case "constant":
      return `${condition.value}`;
    case "all": case "any":
      return `(${condition.terms.map((term) => conditionToZig(term, access)).join(condition.kind === "all" ? " and " : " or ")})`;
    case "truth": case "comparison": {
      let code: string;
      let operands: Operand<ResolvedPath>[];
      if (condition.kind === "comparison") {
        operands = [condition.left, condition.right];
        code = comparison(condition.operator, condition.left, condition.right, access);
      } else {
        const { operand, expected } = condition;
        operands = [operand];
        code = operand.kind === "path" && operand.target.type.kind === "bool"
          ? `${expected ? "" : "!"}${access(operand.target).code}`
          : comparison(expected ? "!=" : "==", operand, { kind: "int", value: 0n }, access);
      }
      const optionals = [...new Set(operands.flatMap((operand) => optionalsIn(operand, access)))];
      return optionals.length ? `(${[...optionals.map((optional) => `${optional} != null`), code].join(" and ")})` : code;
    }
  }
}

/** Access to the fields of the struct in the variable `struct`. */
const accessIn = (struct: string): Access => ({ steps }) => {
  let code = struct;
  const optionals: string[] = [];
  for (const step of steps) {
    code += `.${zigFieldName(step.name)}`;
    for (const isOptional of [step.isConditional && step.field.type !== "optional", step.isOptional]) {
      if (!isOptional) continue;
      optionals.push(code);
      code += ".?";
    }
  }
  return { code, optionals };
};

/** The Zig for the `conditional` of a field in a struct with these fields, held by the variable `struct`. */
export function translateConditional(condition: string, struct: string, fields: Field[] | undefined, schema: BinarySchema): string {
  return conditionToZig(resolveCondition(condition, fields ?? [], schema), accessIn(struct));
}

/** The Zig for the `when` of a variant, where `value` is Zig code of this type. */
export function translateWhen(when: string, value: string, type: ScalarType): string {
  return conditionToZig(resolveWhen(when, type), () => ({ code: value, optionals: [] }));
}

/** The Zig for a `count_expr`: a usize, or an error when it is not a count. */
export function translateCount(expression: string, struct: string, fields: Field[] | undefined, schema: BinarySchema): string {
  return `try ${RT}.expr.count(${translateCountValue(expression, struct, fields, schema)})`;
}

/** The value of a `count_expr` as a `?i128`: null without the fields that it needs. */
export function translateCountValue(expression: string, struct: string, fields: Field[] | undefined, schema: BinarySchema): string {
  const { count, present } = resolveCount(expression, fields ?? [], schema);
  const access = accessIn(struct);
  const value = intOperand(count, access);
  const needed = [
    ...present.map((condition) => conditionToZig(condition, access)),
    ...new Set(optionalsIn(count, access).map((optional) => `${optional} != null`)),
  ];
  return needed.length ? `if (${needed.join(" and ")}) ${value} else null` : value;
}
