// ABOUTME: Translates schema expressions to Go
// ABOUTME: Computes in the type of the fields where that is exact, and in the runtime's Int elsewhere

import type { BinarySchema, Field } from "../schema/binary-schema.js";
import {
  comparesStrings, fitsFieldType, resolveCondition, resolveCount, resolveWhen,
  type ComparisonOperator, type Condition, type Operand, type ResolvedPath, type ScalarType,
} from "../schema/expression.js";
import type { StatedLength } from "./stated-length.js";
import { goFieldIsPointer, isStringTypeAlias, toGoFieldName } from "./go.js";

const OPERATIONS = { "+": "Add", "-": "Sub", "*": "Mul", "/": "Div", "%": "Rem", "&": "And", "|": "Or", "^": "Xor" } as const;

const COMPARISONS: Record<ComparisonOperator, string> = { "==": "Eq", "!=": "Ne", "<": "Lt", "<=": "Le", ">": "Gt", ">=": "Ge" };

/** Go code for a field, and what must not be nil before that code can run. */
type Access = (target: ResolvedPath) => { code: string; pointers: string[] };

/** The operand in the type of its fields, see `fitsFieldType`. */
function nativeOperand(operand: Operand<ResolvedPath>, access: Access): string {
  switch (operand.kind) {
    case "int": return `${operand.value}`;
    case "string": return JSON.stringify(operand.value);
    case "path": return access(operand.target).code;
    case "operation": return `(${nativeOperand(operand.left, access)} ${operand.operator} ${nativeOperand(operand.right, access)})`;
  }
}

/** The operand as a `runtime.Int`. */
function intOperand(operand: Operand<ResolvedPath>, access: Access): string {
  switch (operand.kind) {
    case "int":
      return operand.value < 0n ? `runtime.UintOf(0).Sub(runtime.UintOf(${-operand.value}))` : `runtime.UintOf(${operand.value})`;
    case "string":
      throw new Error("a string is not an integer");
    case "path": {
      const { type } = operand.target;
      const { code } = access(operand.target);
      if (type.kind === "bool") return `runtime.BoolInt(${code})`;
      return type.kind === "int" && type.min < 0n ? `runtime.IntOf(int64(${code}))` : `runtime.UintOf(uint64(${code}))`;
    }
    case "operation":
      return `${intOperand(operand.left, access)}.${OPERATIONS[operand.operator]}(${intOperand(operand.right, access)})`;
  }
}

function pointersIn(operand: Operand<ResolvedPath>, access: Access): string[] {
  if (operand.kind === "path") return access(operand.target).pointers;
  return operand.kind === "operation" ? [...pointersIn(operand.left, access), ...pointersIn(operand.right, access)] : [];
}

function comparison(operator: ComparisonOperator, left: Operand<ResolvedPath>, right: Operand<ResolvedPath>, access: Access): string {
  return comparesStrings(left, right) || fitsFieldType(left, right)
    ? `${nativeOperand(left, access)} ${operator} ${nativeOperand(right, access)}`
    : `${intOperand(left, access)}.${COMPARISONS[operator]}(${intOperand(right, access)})`;
}

function conditionToGo(condition: Condition<ResolvedPath>, access: Access): string {
  switch (condition.kind) {
    case "constant":
      return `${condition.value}`;
    case "all": case "any":
      return `(${condition.terms.map((term) => conditionToGo(term, access)).join(condition.kind === "all" ? " && " : " || ")})`;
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
      const pointers = [...new Set(operands.flatMap((operand) => pointersIn(operand, access)))];
      return pointers.length ? `(${[...pointers.map((pointer) => `${pointer} != nil`), code].join(" && ")})` : code;
    }
  }
}

/** Access to the fields of the struct in the variable `struct`. */
const accessIn = (struct: string, schema: BinarySchema): Access => ({ steps }) => {
  let code = struct;
  const pointers: string[] = [];
  steps.forEach((step, i) => {
    code += `.${toGoFieldName(step.name)}`;
    if (step.isOptional || goFieldIsPointer(step.containingType, step.field, schema)) pointers.push(code);
    const wrappers = step.aliases.filter((alias) => !isStringTypeAlias(alias, schema));
    if (wrappers.length) code += ".Value".repeat(wrappers.length);
    else if (step.isOptional && i === steps.length - 1) code = `*${code}`;
  });
  return { code, pointers };
};

/** The Go for the `conditional` of a field in a struct with these fields, held by the variable `struct`. */
export function convertConditionalToGo(condition: string, struct: string, fields: Field[], schema: BinarySchema, containingType: string | undefined): string {
  return conditionToGo(resolveCondition(condition, fields, schema, containingType), accessIn(struct, schema));
}

/** The Go for the `when` of a variant, where `value` is Go code of this type. */
export function convertWhenToGo(when: string, value: string, type: ScalarType): string {
  return conditionToGo(resolveWhen(when, type), () => ({ code: value, pointers: [] }));
}

/** The value of a `count_expr` as a `runtime.Int`, and what has to hold for it to have one. */
export function goCountValue(expression: string, struct: string, fields: Field[], schema: BinarySchema, containingType: string | undefined): { value: string; needed: string[] } {
  const { count, present } = resolveCount(expression, fields, schema, containingType);
  const access = accessIn(struct, schema);
  return {
    value: intOperand(count, access),
    needed: [...present.map((condition) => conditionToGo(condition, access)), ...pointersIn(count, access).map((pointer) => `${pointer} != nil`)],
  };
}

/** Lines that declare `variable`, an int, as the value of a `count_expr`. */
export function goCount(variable: string, expression: string, struct: string, fields: Field[], schema: BinarySchema, containingType: string | undefined, indent: string): string[] {
  const { value, needed } = goCountValue(expression, struct, fields, schema, containingType);
  const text = JSON.stringify(expression);
  const missing = needed.length ? [
    `${indent}if !(${needed.join(" && ")}) {`,
    `${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "count '%s' cannot be evaluated", ${text})`,
    `${indent}}`,
  ] : [];
  return [
    ...missing,
    `${indent}${variable}, err := ${value}.Count(${text})`,
    `${indent}if err != nil {`,
    `${indent}\treturn nil, err`,
    `${indent}}`,
  ];
}

/**
 * Lines that refuse a field whose length, given by the Go expression `actual`, is not the one that
 * the fields of `struct` state.
 */
export function goCheckStated({ expression, unit }: StatedLength, actual: string, struct: string, fields: Field[], schema: BinarySchema, containingType: string | undefined, indent: string): string[] {
  const { value, needed } = goCountValue(expression, struct, fields, schema, containingType);
  const text = JSON.stringify(expression);
  const check = (at: string): string[] => [
    `${at}if err := ${value}.${unit === "items" ? "CheckCount" : "CheckSize"}(${text}, ${actual}); err != nil {`,
    `${at}\treturn nil, err`,
    `${at}}`,
  ];
  if (needed.length === 0) return check(indent);
  return [
    `${indent}if !(${needed.join(" && ")}) {`,
    `${indent}\treturn nil, runtime.NewErrorf(runtime.ErrorInvalidValue, "count '%s' cannot be evaluated", ${text})`,
    `${indent}}`,
    ...check(indent),
  ];
}
