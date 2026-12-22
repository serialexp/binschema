// ABOUTME: Tests for which `const` values the schema validator accepts
// ABOUTME: A constant must fit its field, and its encoded size must be fixed

import { validateSchema } from "../../schema/validator.js";

interface TestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

interface ConstCase {
  description: string;
  /** The field that has the const, without its name. */
  field: Record<string, unknown>;
  /** Part of the expected error, or undefined when the const is valid. */
  error?: string;
}

const uint8Array = { type: "array", kind: "fixed", length: 2, items: { type: "uint8" } };
const text = { type: "string", kind: "fixed", length: 4 };

const CASES: ConstCase[] = [
  { description: "uint8", field: { type: "uint8", const: 255 } },
  { description: "uint8 out of range", field: { type: "uint8", const: 256 }, error: "out of range for uint8" },
  { description: "type without const support", field: { type: "float32", const: 1 }, error: "not supported on type 'float32'" },

  { description: "array", field: { ...uint8Array, const: [0, 255] } },
  { description: "array with too few items", field: { ...uint8Array, const: [1] }, error: "has 1 items, but the array's length is 2" },
  { description: "array with too many items", field: { ...uint8Array, const: [1, 2, 3] }, error: "has 3 items" },
  { description: "array without items", field: { ...uint8Array, length: 0, const: [] }, error: "has no items" },
  { description: "array item out of range", field: { ...uint8Array, const: [1, 256] }, error: "Item 1: Const 256 is out of range for uint8" },
  { description: "negative item in an unsigned array", field: { ...uint8Array, const: [-1, 1] }, error: "Item 0" },
  { description: "fractional array item", field: { ...uint8Array, const: [1.5, 1] }, error: "not an integer" },
  { description: "signed array", field: { ...uint8Array, items: { type: "int8" }, const: [-128, 127] } },
  { description: "signed array item out of range", field: { ...uint8Array, items: { type: "int8" }, const: [-129, 127] }, error: "out of range for int8" },
  { description: "64-bit item that a double cannot hold", field: { ...uint8Array, items: { type: "uint64" }, const: [2 ** 53, 1] }, error: "not an integer between" },
  { description: "array of floats", field: { ...uint8Array, items: { type: "float32" }, const: [1, 2] }, error: "not supported on type 'float32'" },
  {
    description: "array that is not fixed",
    field: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" }, const: [1, 2] },
    error: "only supported on fixed-length arrays",
  },
  { description: "array with a transform", field: { ...uint8Array, transform: "delta", const: [1, 2] }, error: "transform" },

  { description: "string", field: { ...text, const: "ABCD" } },
  { description: "string that is not fixed", field: { type: "string", kind: "null_terminated", const: "AB" }, error: "only supported on fixed-length strings" },
  { description: "utf8 string longer in bytes than in characters", field: { ...text, const: "ééé" }, error: "6 bytes in utf8" },
  { description: "utf16 string", field: { ...text, encoding: "utf16", const: "AB" } },
  { description: "utf16 string of two bytes per character", field: { ...text, encoding: "utf16", const: "ABC" }, error: "6 bytes in utf16" },
  { description: "latin1 string", field: { ...text, encoding: "latin1", const: "é" } },
  { description: "character outside ascii", field: { ...text, encoding: "ascii", const: "é" }, error: "outside ascii" },
  { description: "character outside latin1", field: { ...text, encoding: "latin1", const: "€" }, error: "outside latin1" },
  { description: "string with a zero character", field: { ...text, const: "A\0" }, error: "zero character" },
  { description: "string with an unpaired surrogate", field: { ...text, const: "\ud800" }, error: "unpaired surrogate" },
];

export function runConstValidationTests(): { passed: number; failed: number; checks: TestCheck[] } {
  const checks = CASES.map(({ description, field, error }): TestCheck => {
    const schema: any = {
      config: { endianness: "big_endian" },
      types: { Root: { sequence: [{ name: "constant", ...field }] } },
    };
    const messages = validateSchema(schema).errors.map((e) => e.message);
    const passed = error === undefined
      ? messages.length === 0
      : messages.length === 1 && messages[0]!.includes(error);
    return passed
      ? { description, passed }
      : { description, passed, message: `Expected ${error ?? "no error"}, got ${JSON.stringify(messages)}` };
  });
  const passed = checks.filter((check) => check.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
