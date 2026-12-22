// ABOUTME: Tests that the schema only accepts whole numbers for sizes, offsets and positions
// ABOUTME: A fraction in one of these has no meaning in the bytes

import { BinarySchemaSchema } from "../../schema/binary-schema.js";

const field = (extra: Record<string, unknown>) => ({ sequence: [{ name: "data", ...extra }] });

const definitions: Array<[description: string, build: (value: number) => Record<string, unknown>, whole: number]> = [
  ["offset of a computed length", (offset) => ({
    sequence: [
      { name: "size", type: "uint8", computed: { type: "length_of", target: "text", offset } },
      { name: "text", type: "string", kind: "field_referenced", length_field: "size" },
    ],
  }), -1],
  ["terminator_value", (terminator_value) => field({
    type: "array", kind: "signature_terminated", terminator_type: "uint8", terminator_value, items: { type: "uint8" },
  }), 255],
  ["position of an instance", (position) => ({ sequence: [], instances: [{ name: "late", type: "Point", position }] }), -4],
  ["size of an instance", (size) => ({ sequence: [], instances: [{ name: "late", type: "Point", position: 0, size }] }), 4],
];

const accepts = (definition: Record<string, unknown>): boolean =>
  BinarySchemaSchema.safeParse({
    config: { endianness: "big_endian" },
    types: { Message: definition, Point: { sequence: [{ name: "x", type: "uint8" }] } },
  }).success;

export function runWholeNumberTests() {
  const checks = definitions.flatMap(([description, build, whole]) =>
    [whole, whole + 0.5].map((value) => {
      const expected = Number.isInteger(value);
      const passed = accepts(build(value)) === expected;
      return {
        description: `${expected ? "accepts" : "rejects"} ${value} as ${description}`,
        passed,
        message: passed ? undefined : `Expected ${value} to be ${expected ? "accepted" : "rejected"}`,
      };
    })
  );
  const failed = checks.filter((check) => !check.passed).length;
  return { passed: checks.length - failed, failed, checks };
}
