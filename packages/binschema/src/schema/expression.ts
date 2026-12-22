// ABOUTME: Parses and type-checks the expressions of a schema: `conditional`, `when` and `count_expr`
// ABOUTME: Every generator lowers the tree this returns, so all targets agree on what an expression means

import type { BinarySchema, Field } from "./binary-schema.js";
import { isEnumType, isSignedVarlengthEncoding } from "./binary-schema.js";
import { isBuiltinFieldType } from "./field-types.js";

/*
 * What an expression means, in every target language:
 *
 * - Integers are exact, whatever the widths of the fields. A result beyond
 *   ±(2^64 - 1) cannot be evaluated. `/` truncates toward zero, and `%` takes the
 *   sign of its left side.
 * - Dividing by zero, a bitwise operator on a negative number, and a field that is not
 *   there cannot be evaluated either.
 * - A comparison that cannot be evaluated is neither true nor false, and so is its
 *   negation. A condition holds only when it is true: `x / n == 2 || n == 0` holds for
 *   n = 0, while `!(x / n == 2)` does not. Order does not matter.
 * - A count that cannot be evaluated, or is negative, is an INVALID_VALUE error.
 * - An integer is true when it is not zero, a string never stands for a condition.
 * - Precedence is that of JavaScript, but `flags & 1 == 1` is an error, not a surprise.
 */

/** The largest magnitude an integer in an expression can have. */
export const EXPRESSION_LIMIT = 2n ** 64n - 1n;

export type ArithmeticOperator = "+" | "-" | "*" | "/" | "%";
export type BitwiseOperator = "&" | "|" | "^";
export type ComparisonOperator = "==" | "!=" | "<" | "<=" | ">" | ">=";

/**
 * A value: an integer or a string. `P` is what the caller knows about a field path, which
 * starts at the struct that has the expression.
 */
export type Operand<P = unknown> =
  | { kind: "int"; value: bigint }
  | { kind: "string"; value: string }
  | { kind: "path"; path: string[]; target: P }
  | { kind: "operation"; operator: ArithmeticOperator | BitwiseOperator; left: Operand<P>; right: Operand<P> };

/** A condition without negations: those are worked into the comparisons. */
export type Condition<P = unknown> =
  | { kind: "all" | "any"; terms: Condition<P>[] }
  | { kind: "constant"; value: boolean }
  | { kind: "comparison"; operator: ComparisonOperator; left: Operand<P>; right: Operand<P> }
  /** Whether `operand`, a boolean or an integer, is true, or false when `expected` is. */
  | { kind: "truth"; operand: Operand<P>; expected: boolean };

export class ExpressionError extends Error {
  constructor(text: string, problem: string) {
    super(`Invalid expression '${text}': ${problem}`);
    this.name = "ExpressionError";
  }
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type Node =
  | Operand
  | { kind: "boolean"; value: boolean }
  | { kind: "not"; operand: Node }
  | { kind: "logical"; operator: "&&" | "||"; left: Node; right: Node }
  | { kind: "comparison"; operator: ComparisonOperator; left: Node; right: Node };

/** The binary operators, loosest first. All of them group to the left. */
const PRECEDENCE: readonly (readonly string[])[] = [
  ["||"], ["&&"], ["|"], ["^"], ["&"], ["==", "!="], ["<", "<=", ">", ">="], ["+", "-"], ["*", "/", "%"],
];

const TOKEN = /\s*(?:(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|[0-9]+)(?![\w.])|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)|'([^'\\]*)'|"([^"\\]*)"|(===|!==|==|!=|<=|>=|&&|\|\||[-+*\/%&|^<>!()]))/y;

type Token =
  | { kind: "int"; value: bigint }
  | { kind: "name"; value: string }
  | { kind: "string"; value: string }
  | { kind: "symbol"; value: string };

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const end = text.trimEnd().length;
  let position = 0;
  while (position < end) {
    TOKEN.lastIndex = position;
    const match = TOKEN.exec(text);
    if (!match) throw new ExpressionError(text, `unexpected '${text.slice(position).trim()}'`);
    position = TOKEN.lastIndex;
    const [, int, name, single, double, symbol] = match;
    if (int !== undefined) {
      const value = BigInt(int);
      if (value > EXPRESSION_LIMIT) throw new ExpressionError(text, `${int} does not fit in 64 bits`);
      tokens.push({ kind: "int", value });
    } else if (name !== undefined) {
      tokens.push({ kind: "name", value: name });
    } else if (symbol !== undefined) {
      tokens.push({ kind: "symbol", value: symbol === "===" ? "==" : symbol === "!==" ? "!=" : symbol });
    } else {
      tokens.push({ kind: "string", value: (single ?? double)! });
    }
  }
  return tokens;
}

function parse(text: string): Node {
  const tokens = tokenize(text);
  let next = 0;
  let depth = 0;
  const takeSymbol = (...symbols: string[]): string | undefined => {
    const token = tokens[next];
    if (token?.kind !== "symbol" || !symbols.includes(token.value)) return undefined;
    next++;
    return token.value;
  };

  const parsePrimary = (): Node => {
    if (++depth > 100) throw new ExpressionError(text, "nested too deeply");
    try {
      if (takeSymbol("!")) return { kind: "not", operand: parsePrimary() };
      if (takeSymbol("-")) {
        const operand = parsePrimary();
        if (operand.kind === "int") return { kind: "int", value: -operand.value };
        return { kind: "operation", operator: "-", left: { kind: "int", value: 0n }, right: toOperand(operand, text) };
      }
      if (takeSymbol("(")) {
        const inner = parseBinary(0);
        if (!takeSymbol(")")) throw new ExpressionError(text, "missing ')'");
        return inner;
      }
      const token = tokens[next++];
      if (!token) throw new ExpressionError(text, "incomplete expression");
      if (token.kind === "symbol") throw new ExpressionError(text, `unexpected '${token.value}'`);
      if (token.kind !== "name") return token;
      if (token.value === "true" || token.value === "false") return { kind: "boolean", value: token.value === "true" };
      return { kind: "path", path: token.value.split("."), target: undefined };
    } finally {
      depth--;
    }
  };

  const parseBinary = (level: number): Node => {
    if (level === PRECEDENCE.length) return parsePrimary();
    let left = parseBinary(level + 1);
    for (;;) {
      const operator = takeSymbol(...PRECEDENCE[level]!);
      if (!operator) return left;
      const right = parseBinary(level + 1);
      if (level < 2) {
        left = { kind: "logical", operator: operator as "&&" | "||", left, right };
      } else if (level === 5 || level === 6) {
        left = { kind: "comparison", operator: operator as ComparisonOperator, left, right };
      } else {
        left = {
          kind: "operation",
          operator: operator as ArithmeticOperator | BitwiseOperator,
          left: toOperand(left, text),
          right: toOperand(right, text),
        };
      }
    }
  };

  const tree = parseBinary(0);
  const rest = tokens[next];
  if (rest) throw new ExpressionError(text, `unexpected '${rest.value}'`);
  return tree;
}

/** The node as a value; a condition is none. */
function toOperand(node: Node, text: string): Operand {
  switch (node.kind) {
    case "int": case "string": case "path": case "operation":
      return node;
    default:
      throw new ExpressionError(text, "a condition cannot be used as a value (put parentheses around `a & b` to compare it)");
  }
}

const NEGATED: Record<ComparisonOperator, ComparisonOperator> = {
  "==": "!=", "!=": "==", "<": ">=", ">=": "<", ">": "<=", "<=": ">",
};

function toCondition(node: Node, expected: boolean, text: string): Condition {
  switch (node.kind) {
    case "not":
      return toCondition(node.operand, !expected, text);
    case "boolean":
      return { kind: "constant", value: node.value === expected };
    case "logical":
      return {
        kind: (node.operator === "&&") === expected ? "all" : "any",
        terms: [toCondition(node.left, expected, text), toCondition(node.right, expected, text)],
      };
    case "comparison": {
      // `field == true` asks what the field itself says
      const { left, right } = node;
      const literal = right.kind === "boolean" ? right : left.kind === "boolean" ? left : undefined;
      if (literal && (node.operator === "==" || node.operator === "!=")) {
        const operand = toOperand(literal === right ? left : right, text);
        if (operand.kind !== "path") throw new ExpressionError(text, `only a field can be compared with ${literal.value}`);
        return { kind: "truth", operand, expected: (literal.value === (node.operator === "==")) === expected };
      }
      return {
        kind: "comparison",
        operator: expected ? node.operator : NEGATED[node.operator],
        left: toOperand(left, text),
        right: toOperand(right, text),
      };
    }
    case "string":
      throw new ExpressionError(text, "a string is not a condition");
    default:
      return { kind: "truth", operand: node, expected };
  }
}

/** Parses the text of a `conditional` or a `when`, without knowing the fields. */
export function parseCondition(text: string): Condition {
  return toCondition(parse(text), true, text);
}

/** Parses the text of a `count_expr`, without knowing the fields. */
export function parseCount(text: string): Operand {
  return toOperand(parse(text), text);
}

// ---------------------------------------------------------------------------
// Resolving fields
// ---------------------------------------------------------------------------

/** What a field in an expression holds. */
export type ScalarType =
  /** `name` tells types apart: that of the enum when `enumRepr`, the type of its integers, is there. */
  | { kind: "int"; name: string; min: bigint; max: bigint; enumRepr?: string }
  | { kind: "bool" }
  | { kind: "string" }
  /** For the discriminator of a union that lives in another struct. */
  | { kind: "unknown" };

/** One field on the way from a struct to the field that an expression names. */
export interface PathStep {
  name: string;
  field: Field;
  /** The type whose struct has the field, undefined for the members of a bitfield. */
  containingType: string | undefined;
  /** The names of the aliases between the field and what it holds, which some languages wrap. */
  aliases: string[];
  /** Whether the field is of type `optional`. */
  isOptional: boolean;
  /** Whether the field has a `conditional`. */
  isConditional: boolean;
}

export interface ResolvedPath {
  steps: PathStep[];
  type: ScalarType;
}

const unsigned = (name: string, bits: number): ScalarType => ({ kind: "int", name, min: 0n, max: 2n ** BigInt(bits) - 1n });
const signed = (name: string, bits: number): ScalarType =>
  ({ kind: "int", name, min: -(2n ** BigInt(bits - 1)), max: 2n ** BigInt(bits - 1) - 1n });

/** The type of a value that a union peeks at. */
export function peekedType(peek: "uint8" | "uint16" | "uint32"): ScalarType {
  return unsigned(peek, Number(peek.slice(4)));
}

/** The definition behind a field: aliases, optionals and compressed regions unwrapped. */
function valueOf(field: any, schema: BinarySchema): { definition: any; typeName: string | undefined; aliases: string[]; isOptional: boolean } {
  let definition = field;
  let typeName: string | undefined;
  let isOptional = false;
  const aliases: string[] = [];
  for (;;) {
    let target: any;
    if (definition.type === "optional") {
      isOptional = true;
      target = definition.value_type;
    } else if (definition.type === "compressed") {
      target = definition.value_type;
    } else if (definition.type === "back_reference") {
      target = definition.target_type;
    } else if (typeof definition.type === "string" && !isBuiltinFieldType(definition.type) && !isEnumType(definition)) {
      target = definition.type;
    } else {
      return { definition, typeName, aliases, isOptional };
    }
    if (typeName) aliases.push(typeName);
    if (typeof target === "object") {
      definition = target;
      typeName = undefined;
    } else if (isBuiltinFieldType(target)) {
      definition = { type: target };
      typeName = undefined;
    } else {
      if (!schema.types[target] || aliases.includes(target)) return { definition: undefined, typeName: target, aliases, isOptional };
      definition = schema.types[target];
      typeName = target;
      if (definition.sequence || isEnumType(definition)) return { definition, typeName, aliases, isOptional };
      if (isBuiltinFieldType(definition.type) && !["optional", "compressed", "back_reference"].includes(definition.type)) {
        aliases.push(typeName!);
        return { definition, typeName, aliases, isOptional };
      }
    }
  }
}

function scalarType(definition: any, typeName: string | undefined): ScalarType | undefined {
  if (!definition) return undefined;
  if (isEnumType(definition)) {
    const enumRepr = (definition as any).repr;
    return { ...peekedType(enumRepr), name: typeName!, enumRepr } as ScalarType;
  }
  switch (definition.type) {
    case "uint8": case "uint16": case "uint32": case "uint64":
      return unsigned(definition.type, Number(definition.type.slice(4)));
    case "int8": case "int16": case "int32": case "int64":
      return signed(definition.type, Number(definition.type.slice(3)));
    case "bit":
      return unsigned(`bit${definition.size ?? 1}`, definition.size ?? 1);
    case "int":
      return signed(`int_${definition.size ?? 8}`, definition.size ?? 8);
    case "bitfield":
      return definition.fields?.length ? undefined : unsigned(`bitfield${definition.size}`, definition.size);
    case "varlength":
      return isSignedVarlengthEncoding(definition.encoding) ? signed("int64", 64) : unsigned("uint64", 64);
    case "bool":
      return { kind: "bool" };
    case "string":
      return { kind: "string" };
    default:
      return undefined;
  }
}

/** Finds the field that `path` names in a struct with these fields. Throws an Error when there is none that has a value. */
export function resolvePath(path: string[], fields: Field[], schema: BinarySchema, containingType?: string): ResolvedPath {
  const steps: PathStep[] = [];
  let siblings: any[] = fields;
  let container = containingType;
  for (let i = 0; i < path.length; i++) {
    const name = path[i]!;
    const field = siblings.find((f) => f.name === name);
    if (!field) throw new Error(`there is no field '${path.slice(0, i + 1).join(".")}'`);
    // The members of a bitfield have only a size
    const member = field.type === undefined ? { type: "bit", size: field.size } : field;
    const { definition, typeName, aliases, isOptional } = valueOf(member, schema);
    steps.push({ name, field: member, containingType: container, aliases, isOptional, isConditional: field.conditional != null });
    if (i === path.length - 1) {
      const type = scalarType(definition, typeName);
      if (!type) throw new Error(`'${path.join(".")}' is not an integer, a boolean or a string`);
      return { steps, type };
    }
    siblings = definition?.sequence ?? definition?.fields;
    if (!siblings) throw new Error(`'${path.slice(0, i + 1).join(".")}' has no fields`);
    container = definition.sequence ? typeName : undefined;
  }
  throw new Error("empty path");
}

// ---------------------------------------------------------------------------
// Checking types
// ---------------------------------------------------------------------------

/** Tells what a path in an expression refers to, or throws an Error with the problem. */
type Lookup = (path: string[]) => ResolvedPath;

function typeOf(operand: Operand<ResolvedPath>): "int" | "bool" | "string" | "unknown" {
  if (operand.kind === "operation") return "int";
  return operand.kind === "path" ? operand.target.type.kind : operand.kind;
}

function resolveOperand(operand: Operand, lookup: Lookup, text: string): Operand<ResolvedPath> {
  switch (operand.kind) {
    case "path":
      try {
        const target = lookup(operand.path);
        return { ...operand, path: target.steps.length ? target.steps.map((step) => step.name) : operand.path, target };
      } catch (error) {
        throw new ExpressionError(text, (error as Error).message);
      }
    case "operation": {
      const left = resolveOperand(operand.left, lookup, text);
      const right = resolveOperand(operand.right, lookup, text);
      for (const side of [left, right]) {
        if (typeOf(side) === "string" || typeOf(side) === "bool") {
          throw new ExpressionError(text, `'${operand.operator}' needs integers`);
        }
        const isNegative = side.kind === "int" ? side.value < 0n
          : side.kind === "path" && side.target.type.kind === "int" && side.target.type.min < 0n;
        if (isNegative && ["&", "|", "^"].includes(operand.operator)) {
          throw new ExpressionError(text, `'${operand.operator}' needs unsigned integers`);
        }
      }
      return { ...operand, left, right };
    }
    default:
      return operand;
  }
}

function resolveWith(condition: Condition, lookup: Lookup, text: string): Condition<ResolvedPath> {
  switch (condition.kind) {
    case "constant":
      return condition;
    case "all": case "any":
      return { kind: condition.kind, terms: condition.terms.map((term) => resolveWith(term, lookup, text)) };
    case "truth": {
      const operand = resolveOperand(condition.operand, lookup, text);
      if (typeOf(operand) === "string") throw new ExpressionError(text, "a string is not a condition");
      return { ...condition, operand };
    }
    case "comparison": {
      const left = resolveOperand(condition.left, lookup, text);
      const right = resolveOperand(condition.right, lookup, text);
      const types = [typeOf(left), typeOf(right)];
      if (types.includes("string")) {
        if (types.some((type) => type === "int" || type === "bool")) {
          throw new ExpressionError(text, "a string cannot be compared with a number");
        }
        if (condition.operator !== "==" && condition.operator !== "!=") {
          throw new ExpressionError(text, `strings can only be compared with == and !=, not ${condition.operator}`);
        }
      }
      return { ...condition, left, right };
    }
  }
}

function pathsIn(operand: Operand<ResolvedPath>): ResolvedPath[] {
  if (operand.kind === "path") return [operand.target];
  return operand.kind === "operation" ? [...pathsIn(operand.left), ...pathsIn(operand.right)] : [];
}

/** The struct that an expression belongs to. */
interface Scope {
  fields: Field[];
  schema: BinarySchema;
  containingType: string | undefined;
  /** The conditional fields whose condition is being looked at. */
  visiting: readonly string[];
}

/** Conditions by the path of the field whose presence they stand for. */
type Presence = Map<string, Condition<ResolvedPath>>;

/** The conditions under which the fields on the way to `operand` are on the wire. */
function presenceOf(operand: Operand<ResolvedPath>, scope: Scope): Presence {
  const presence: Presence = new Map();
  for (const { steps } of pathsIn(operand)) {
    steps.forEach((step, i) => {
      if (!step.isConditional) return;
      const parents = steps.slice(0, i).map((parent) => parent.name);
      const key = [...parents, step.name].join(".");
      if (presence.has(key)) return;
      const text = (step.field as any).conditional as string;
      if (scope.visiting.includes(key)) throw new ExpressionError(text, `the condition of '${key}' depends on itself`);
      const lookup = (path: string[]) => resolvePath([...parents, ...path], scope.fields, scope.schema, scope.containingType);
      presence.set(key, withPresence(resolveWith(parseCondition(text), lookup, text), { ...scope, visiting: [...scope.visiting, key] }));
    });
  }
  return presence;
}

/** `condition` without what all of it needs to be there, which is in `needs`. */
function separatePresence(condition: Condition<ResolvedPath>, scope: Scope): { needs: Presence; rest: Condition<ResolvedPath> } {
  switch (condition.kind) {
    case "constant":
      return { needs: new Map(), rest: condition };
    case "truth":
      return { needs: presenceOf(condition.operand, scope), rest: condition };
    case "comparison":
      return { needs: new Map([...presenceOf(condition.left, scope), ...presenceOf(condition.right, scope)]), rest: condition };
    case "all": case "any": {
      const terms = condition.terms.map((term) => separatePresence(term, scope));
      // Checked once for the whole condition, so that a chain of conditional fields
      // that each look at the one before does not double at every link
      const isShared = (key: string) => condition.kind === "all" || terms.every((term) => term.needs.has(key));
      const needs: Presence = new Map(terms.flatMap((term) => [...term.needs]).filter(([key]) => isShared(key)));
      return {
        needs,
        rest: {
          kind: condition.kind,
          terms: terms.map((term) => requiring(term.rest, [...term.needs].filter(([key]) => !needs.has(key)).map(([, need]) => need))),
        },
      };
    }
  }
}

function requiring(condition: Condition<ResolvedPath>, needs: Condition<ResolvedPath>[]): Condition<ResolvedPath> {
  return needs.length ? { kind: "all", terms: [...needs, condition] } : condition;
}

/** A field whose own condition fails is not there, even if the caller gave the encoder a value for it. */
function withPresence(condition: Condition<ResolvedPath>, scope: Scope): Condition<ResolvedPath> {
  const { needs, rest } = separatePresence(condition, scope);
  return requiring(rest, [...needs.values()]);
}

/** Parses the `conditional` of a field in a struct with these fields. */
export function resolveCondition(text: string, fields: Field[], schema: BinarySchema, containingType?: string): Condition<ResolvedPath> {
  const condition = resolveWith(parseCondition(text), (path) => resolvePath(path, fields, schema, containingType), text);
  return withPresence(condition, { fields, schema, containingType, visiting: [] });
}

/** Parses the `when` of a variant whose discriminator, called `value`, is of this type. */
export function resolveWhen(text: string, type: ScalarType): Condition<ResolvedPath> {
  return resolveWith(parseCondition(text), (path) => {
    if (path.length !== 1 || path[0] !== "value") throw new Error(`'${path.join(".")}' is not 'value', the discriminator`);
    return { steps: [], type };
  }, text);
}

/** Parses the `count_expr` of an array in a struct with these fields: the count, and what has to hold for it to exist. */
export function resolveCount(text: string, fields: Field[], schema: BinarySchema, containingType?: string): { count: Operand<ResolvedPath>; present: Condition<ResolvedPath>[] } {
  const count = resolveOperand(parseCount(text), (path) => resolvePath(path, fields, schema, containingType), text);
  if (typeOf(count) !== "int") throw new ExpressionError(text, "a count has to be an integer");
  return { count, present: [...presenceOf(count, { fields, schema, containingType, visiting: [] }).values()] };
}

/** The type of the field that a union has as its discriminator, `unknown` when that is not a field next to it. */
export function discriminatorType(path: string, fields: Field[] | undefined, schema: BinarySchema): ScalarType {
  try {
    return resolvePath(path.split("."), fields ?? [], schema).type;
  } catch {
    return { kind: "unknown" };
  }
}

// ---------------------------------------------------------------------------
// Helpers for typed languages
// ---------------------------------------------------------------------------

/** Whether a statically typed language can compute `operands` in the type of their fields. */
export function fitsFieldType(...operands: Operand<ResolvedPath>[]): boolean {
  const literals: bigint[] = [];
  const types: ScalarType[] = [];
  const visit = (operand: Operand<ResolvedPath>): boolean => {
    switch (operand.kind) {
      case "int": literals.push(operand.value); return true;
      case "path": types.push(operand.target.type); return true;
      case "operation": return ["&", "|", "^"].includes(operand.operator) && visit(operand.left) && visit(operand.right);
      default: return false;
    }
  };
  if (!operands.every(visit)) return false;
  const [first, ...others] = types;
  if (first?.kind === "unknown") return others.every((type) => type.kind === "unknown");
  if (first?.kind !== "int") return false;
  return others.every((type) => type.kind === "int" && type.name === first.name)
    && literals.every((value) => value >= first.min && value <= first.max);
}

/** Whether the two sides of a comparison are strings. */
export function comparesStrings(left: Operand<ResolvedPath>, right: Operand<ResolvedPath>): boolean {
  return typeOf(left) === "string" || typeOf(right) === "string";
}
