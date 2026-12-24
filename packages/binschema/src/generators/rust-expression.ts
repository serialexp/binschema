// ABOUTME: Translates schema expressions to Rust
// ABOUTME: Computes in the type of the fields where that is exact, and with the runtime's expr module elsewhere

import type { BinarySchema, Field } from "../schema/binary-schema.js";
import {
  comparesStrings, fitsFieldType, resolveCondition, resolveCount, resolvePath, resolveWhen,
  type ComparisonOperator, type Condition, type Operand, type ResolvedPath, type ScalarType,
} from "../schema/expression.js";
import { toRustFieldName, toRustLocalName } from "./rust-names.js";

const EXPR = "binschema_runtime::expr";

const OPERATIONS = { "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "rem", "&": "and", "|": "or", "^": "xor" } as const;

const COMPARISONS: Record<ComparisonOperator, string> = { "==": "eq", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge" };

/** Rust code for a field: its place, or an `Option<&T>` when the field may not be there. */
interface Place {
  code: string;
  isOption: boolean;
}

type Access = (target: ResolvedPath) => Place;

/** `place`, which is not an Option, as an integer that is not an enum. */
const asInteger = (place: string, type: ScalarType) =>
  type.kind === "int" && type.enumRepr ? `(${place} as ${mapRepr(type.enumRepr)})` : place;

const mapRepr = (repr: string) => ({ uint8: "u8", uint16: "u16", uint32: "u32" })[repr];

/** The operand in the type of its fields, see `fitsFieldType`. No field in it is an Option. */
function nativeOperand(operand: Operand<ResolvedPath>, access: Access): string {
  switch (operand.kind) {
    case "int": return `${operand.value}`;
    case "string": return JSON.stringify(operand.value);
    case "path": {
      const { code } = access(operand.target);
      return operand.target.type.kind === "string" ? `&*${code}` : asInteger(code, operand.target.type);
    }
    case "operation": return `(${nativeOperand(operand.left, access)} ${operand.operator} ${nativeOperand(operand.right, access)})`;
  }
}

/** The operand as an `Option<i128>`, or an `Option<&str>` for a string. */
function optionOperand(operand: Operand<ResolvedPath>, access: Access): string {
  switch (operand.kind) {
    case "int": return `Some(${operand.value})`;
    case "string": return `Some(${JSON.stringify(operand.value)})`;
    case "path": {
      const { type } = operand.target;
      const { code, isOption } = access(operand.target);
      if (type.kind === "string") return isOption ? `${code}.map(|v| &**v)` : `Some(&*${code})`;
      return isOption ? `${code}.and_then(|v| ${EXPR}::int(${asInteger("*v", type)}))` : `${EXPR}::int(${asInteger(code, type)})`;
    }
    case "operation":
      return `${EXPR}::${OPERATIONS[operand.operator]}(${optionOperand(operand.left, access)}, ${optionOperand(operand.right, access)})`;
  }
}

function hasOption(operand: Operand<ResolvedPath>, access: Access): boolean {
  if (operand.kind === "path") return access(operand.target).isOption;
  return operand.kind === "operation" && (hasOption(operand.left, access) || hasOption(operand.right, access));
}

function comparison(operator: ComparisonOperator, left: Operand<ResolvedPath>, right: Operand<ResolvedPath>, access: Access): string {
  const areStrings = comparesStrings(left, right);
  return (areStrings || fitsFieldType(left, right)) && !hasOption(left, access) && !hasOption(right, access)
    ? `${nativeOperand(left, access)} ${operator} ${nativeOperand(right, access)}`
    : `${EXPR}::${areStrings ? "str_" : ""}${COMPARISONS[operator]}(${optionOperand(left, access)}, ${optionOperand(right, access)})`;
}

function conditionToRust(condition: Condition<ResolvedPath>, access: Access, isNested = false): string {
  switch (condition.kind) {
    case "constant":
      return `${condition.value}`;
    case "all": case "any": {
      const code = condition.terms.map((term) => conditionToRust(term, access, true)).join(condition.kind === "all" ? " && " : " || ");
      return isNested ? `(${code})` : code;
    }
    case "comparison":
      return comparison(condition.operator, condition.left, condition.right, access);
    case "truth": {
      const { operand, expected } = condition;
      if (operand.kind === "path" && operand.target.type.kind === "bool") {
        const { code, isOption } = access(operand.target);
        return isOption ? `${code} == Some(&${expected})` : `${expected ? "" : "!"}${code}`;
      }
      return comparison(expected ? "!=" : "==", operand, { kind: "int", value: 0n }, access);
    }
  }
}

/** Whether a field is only on the wire when its condition holds. */
export function isFieldConditional(field: Field): boolean {
  const fieldAny = field as any;
  // Check for conditional property that is not null/undefined
  // (Rust serde serializes Option::None as null in JSON)
  return 'conditional' in fieldAny && fieldAny.conditional != null;
}

/**
 * Whether a struct holds the field as an `Option` because of its condition. An
 * optional is one already, which is `None` for either reason.
 */
export function isOptionByCondition(field: Field): boolean {
  return isFieldConditional(field) && field.type !== "optional" && field.type !== "padding";
}

/**
 * Access to the fields of a struct: `base` is what comes before the name of a field, like
 * "self.", or "" while decoding, when the fields are local variables.
 */
const accessIn = (base: string, schema: BinarySchema): Access => ({ steps }) => {
  let code = base;
  let isOption = false;
  steps.forEach((step, i) => {
    const name = i === 0 && base === "" ? toRustLocalName(step.name) : toRustFieldName(step.name);
    const layers = (isOptionByCondition(step.field) ? 1 : 0) + (step.isOptional ? 1 : 0);
    // An alias is a struct around the value. The one of a string dereferences to it.
    const wrappers = step.aliases.map((alias) => (schema.types[alias] as any).type)
      .map((type) => (type === "string" ? "" : type === "back_reference" ? ".0" : ".value"))
      .join("");
    if (isOption) {
      code += layers ? `.and_then(|v| v.${name}.as_ref())` : `.map(|v| &v.${name}${wrappers})`;
    } else {
      code += `${i === 0 ? "" : "."}${name}${layers ? ".as_ref()" : wrappers}`;
    }
    if (layers) {
      isOption = true;
      if (layers === 2) code += ".and_then(|v| v.as_ref())";
      if (wrappers) code += `.map(|v| &v${wrappers})`;
    }
  });
  return { code, isOption };
};

/** The Rust for the `conditional` of a field in a struct with these fields. `base` is that of `accessIn`. */
export function convertConditionalToRust(condition: string, base: string, fields: Field[], schema: BinarySchema): string {
  return conditionToRust(resolveCondition(condition, fields, schema), accessIn(base, schema));
}

/** The Rust for the `when` of a variant, where `value` is Rust code of this type. */
export function convertWhenToRust(when: string, value: Place, type: ScalarType): string {
  return conditionToRust(resolveWhen(when, type), () => value);
}

/** A decoded discriminator field: its place, and its type. */
export function rustDiscriminator(path: string, fields: Field[], schema: BinarySchema): { value: Place; type: ScalarType } {
  const target = resolvePath(path.split("."), fields, schema);
  return { value: accessIn("", schema)(target), type: target.type };
}

/**
 * The value of a `count_expr` as an `Option<i128>`: None without the fields that it needs.
 * `base` is that of `accessIn`, by default for decoded fields.
 */
export function rustCountValue(expression: string, fields: Field[], schema: BinarySchema, base = ""): string {
  const { count, present } = resolveCount(expression, fields, schema);
  const access = accessIn(base, schema);
  const value = optionOperand(count, access);
  const needed = present.map((condition) => conditionToRust(condition, access, present.length > 1)).join(" && ");
  return needed ? `if ${needed} { ${value} } else { None }` : value;
}

/** Lines that declare `variable`, a usize, as the value of a `count_expr` over decoded fields. */
export function rustCount(variable: string, expression: string, fields: Field[], schema: BinarySchema, indent: string): string[] {
  return [`${indent}let ${variable} = ${EXPR}::count(${rustCountValue(expression, fields, schema)}, ${JSON.stringify(expression)})?;`];
}
