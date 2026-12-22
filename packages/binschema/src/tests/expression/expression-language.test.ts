// ABOUTME: Tests for the expressions of `conditional`, `when` and `count_expr`
// ABOUTME: What they evaluate to, and which ones the parser and the schema validator reject

import { convertConditionalToTypeScript, convertCountToTypeScript, EXPRESSION_HELPERS } from "../../generators/typescript/conditional.js";
import * as helpers from "../../runtime/expr-helpers.js";
import { validateSchema } from "../../schema/validator.js";

interface TestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

type Result = { passed: number; failed: number; checks: TestCheck[] };

function report(checks: TestCheck[]): Result {
  const passed = checks.filter((check) => check.passed).length;
  return { passed, failed: checks.length - passed, checks };
}

/** Runs generated code with `value` and the runtime's operators in scope. */
function run(code: string, value: unknown): unknown {
  return new Function("value", ...EXPRESSION_HELPERS, `return ${code};`)(
    value, ...EXPRESSION_HELPERS.map((name) => (helpers as Record<string, unknown>)[name]));
}

/** The count, or part of the message of the error. */
const COUNTS: [expression: string, value: Record<string, unknown>, expected: number | string][] = [
  ["a + b", { a: 10, b: 5 }, 15],
  ["a + b + c", { a: 1, b: 2, c: 3 }, 6],
  ["a - b", { a: 10, b: 3 }, 7],
  ["a - b", { a: 3, b: 10 }, "is -7"],
  ["a * b", { a: 100, b: 0 }, 0],
  ["a / b", { a: 7, b: 2 }, 3],
  ["a / b", { a: 10, b: 0 }, "cannot be evaluated"],
  ["a % b", { a: 10, b: 0 }, "cannot be evaluated"],
  ["a + b * c", { a: 2, b: 3, c: 4 }, 14],
  ["a - b / c", { a: 10, b: 6, c: 2 }, 7],
  ["(a + b) * c", { a: 2, b: 3, c: 4 }, 20],
  ["((a + b) * c) - d", { a: 1, b: 2, c: 3, d: 4 }, 5],
  ["a * b + c * d", { a: 2, b: 3, c: 4, d: 5 }, 26],
  ["a - b + c", { a: 10, b: 3, c: 5 }, 12],
  ["a * b / c", { a: 12, b: 3, c: 4 }, 9],
  ["-a + 5", { a: 3 }, 2],
  ["a - -2", { a: 3 }, 5],
  ["42", {}, 42],
  ["0x10 + 0b11 + 0o7", {}, 26],
  ["header.max - header.min + 1", { header: { max: 255, min: 0 } }, 256],
  ["a.b.c.d", { a: { b: { c: { d: 100 } } } }, 100],
  ["foo + bar", { foo: 10 }, "cannot be evaluated"],
  ["header.length", {}, "cannot be evaluated"],
  ["(max2 - min2 + 1) * (max1 - min1 + 1)", { max2: 127, min2: 32, max1: 1, min1: 0 }, 192],
  ["a * b", { a: 2 ** 32, b: 2 ** 32 }, "cannot be evaluated"],
  ["a - b", { a: 2n ** 64n - 1n, b: 2n ** 64n - 4n }, 3],
  ["a", { a: 2n ** 60n }, "is 1152921504606846976"],
  ["(a & 0xF0F0F0F0F0) / 0x1000000000", { a: 0xFFFFFFFFFF }, 15],
];

const CONDITIONS: [expression: string, value: Record<string, unknown>, expected: boolean][] = [
  ["a || b && c", { a: 1, b: 0, c: 0 }, true],
  ["(a || b) && c", { a: 1, b: 0, c: 0 }, false],
  ["!!a", { a: 7 }, true],
  ["!(a == 1 && b == 2)", { a: 1, b: 3 }, true],
  ["!(a < 5)", { a: 5 }, true],
  ["a & 0x80000000", { a: 0x80000000 }, true],
  ["(a & 0x80000000) == 0x80000000", { a: 0xFFFFFFFF }, true],
  ["(a | 0x80000000) == 0x80000001", { a: 1 }, true],
  ["(a ^ 0xFF) == 0x0F", { a: 0xF0n }, true],
  ["(a & 6) - 1 >= 5 && a % 4 == 3", { a: 7 }, true],
  ["1 + 2 * 3 == 7 && 7 - 2 - 1 == 4", {}, true],
  ["true && !false", {}, true],
  ["on == true", { on: true }, true],
  ["on != true", { on: true }, false],
  ["missing", {}, false],
  ["!missing", {}, false],
  ["missing == 0 || missing != 0", {}, false],
  ["!(missing == 0) || a", { a: 1 }, true],
  ["parent.child < 1", {}, false],
  ["a / 0 == 1 || a / 0 != 1", { a: 1 }, false],
];

export function runExpressionEvaluationTests(): Result {
  const checks: TestCheck[] = [];
  const check = (expression: string, value: unknown, expected: unknown, actual: () => unknown) => {
    let result: unknown;
    try {
      result = actual();
    } catch (error) {
      result = (error as Error).message;
    }
    const passed = typeof expected === "string" ? String(result).includes(expected) : result === expected;
    const input = JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
    checks.push({ description: `${expression} for ${input}`, passed, message: passed ? undefined : `Expected ${expected}, got ${result}` });
  };
  for (const [expression, value, expected] of COUNTS) {
    check(expression, value, expected, () => run(convertCountToTypeScript(expression, "value"), value));
  }
  for (const [expression, value, expected] of CONDITIONS) {
    check(expression, value, expected, () => run(convertConditionalToTypeScript(expression), value));
  }
  return report(checks);
}

/** Expressions over the fields of `schemaWith`, with part of the error, or undefined for none. */
const VALIDATED: [property: "conditional" | "count_expr" | "when", expression: string, error?: string][] = [
  ["conditional", "flags & 1 && !(level > 2)"],
  ["conditional", "bits.mode == 1 || header.size >= 10"],
  ["conditional", "tag == 'AB'"],
  ["conditional", "on == true && on == 1"],
  ["conditional", "", "incomplete expression"],
  ["conditional", "flags +", "incomplete expression"],
  ["conditional", "* flags", "unexpected '*'"],
  ["conditional", "flags + + level", "unexpected '+'"],
  ["conditional", "(flags", "missing ')'"],
  ["conditional", "flags)", "unexpected ')'"],
  ["conditional", "()", "unexpected ')'"],
  ["conditional", "flags @ level", "unexpected '@ level'"],
  ["conditional", "flags = 1", "unexpected '= 1'"],
  ["conditional", "flags == 1.5", "unexpected"],
  ["conditional", "flags & 1 == 1", "put parentheses around"],
  ["conditional", "1 < flags < 3", "a condition cannot be used as a value"],
  ["conditional", "flags == 0x10000000000000000", "does not fit in 64 bits"],
  ["conditional", "nothing == 1", "there is no field 'nothing'"],
  ["conditional", "header.nothing == 1", "there is no field 'header.nothing'"],
  ["conditional", "flags.nothing == 1", "'flags' has no fields"],
  ["conditional", "header == 1", "'header' is not an integer"],
  ["conditional", "ratio > 1", "'ratio' is not an integer"],
  ["conditional", "tag", "a string is not a condition"],
  ["conditional", "tag == 1", "a string cannot be compared with a number"],
  ["conditional", "tag < 'B'", "strings can only be compared"],
  ["conditional", "tag + 1 == 2", "'+' needs integers"],
  ["conditional", "level & 1", "'&' needs unsigned integers"],
  ["conditional", "later == 1", "'later', which does not come before"],
  ["conditional", "field == 1", "depends on itself"],
  ["conditional", "version >= 2", "a const field"],
  ["conditional", "length > 0", "a computed field"],
  ["count_expr", "flags * header.size + length + version"],
  ["count_expr", "flags == 1", "a condition cannot be used as a value"],
  ["count_expr", "tag", "a count has to be an integer"],
  ["count_expr", "later", "'later', which does not come before"],
  ["when", "value & 1 || value > 0x10"],
  ["when", "value >= 0x80 &&", "incomplete expression"],
  ["when", "flags == 1", "is not 'value'"],
  ["when", "value == 'A'", "a string cannot be compared with a number"],
];

function schemaWith(property: string, expression: string): any {
  const field = property === "conditional" ? { type: "uint8", conditional: expression }
    : property === "count_expr" ? { type: "array", kind: "computed_count", count_expr: expression, items: { type: "uint8" } }
    : { type: "discriminated_union", discriminator: { peek: "uint8" }, variants: [{ when: expression, type: "Header" }] };
  return {
    config: { endianness: "big_endian" },
    types: {
      Header: { sequence: [{ name: "size", type: "uint16" }] },
      Test: {
        sequence: [
          { name: "version", type: "uint8", const: 2 },
          { name: "length", type: "uint8", computed: { type: "length_of", target: "data" } },
          { name: "data", type: "bytes", kind: "field_referenced", length_field: "length" },
          { name: "flags", type: "uint8" },
          { name: "level", type: "int8" },
          { name: "on", type: "bool" },
          { name: "ratio", type: "float32" },
          { name: "tag", type: "string", kind: "fixed", length: 2 },
          { name: "bits", type: "bitfield", size: 8, fields: [{ name: "mode", offset: 0, size: 8 }] },
          { name: "header", type: "Header" },
          { name: "field", ...field },
          { name: "later", type: "uint8" },
        ],
      },
    },
  };
}

export function runExpressionValidationTests(): Result {
  return report(VALIDATED.map(([property, expression, error]): TestCheck => {
    const messages = validateSchema(schemaWith(property, expression)).errors.map((e) => e.message);
    const passed = error === undefined ? messages.length === 0 : messages.some((message) => message.includes(error));
    return {
      description: `${property} "${expression}" is ${error === undefined ? "valid" : "rejected"}`,
      passed,
      message: passed ? undefined : `Expected ${error ?? "no error"}, got ${JSON.stringify(messages)}`,
    };
  }));
}
