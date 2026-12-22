// ABOUTME: Tests which fields the validator lets carry a field_id_delta, and with which ids
// ABOUTME: The id has to fit the number the field decodes to, which for a bit field is wider than the delta

import { BinarySchemaSchema, type BinarySchema } from "../../schema/binary-schema.js";
import { validateSchema } from "../../schema/validator.js";

const id = (value?: number) => ({ type: "field_id_delta", id: value });

const cases: Array<[description: string, field: Record<string, unknown>, error?: string]> = [
  ["the largest id of a uint8", { type: "uint8", computed: id(255) }],
  ["an id too large for a uint8", { type: "uint8", computed: id(256) }, "between 0 and 2^8 - 1"],
  ["an id larger than a 4-bit delta", { type: "bit", size: 4, computed: id(255) }],
  ["an id too large for what a 4-bit delta decodes to", { type: "bit", size: 4, computed: id(256) }, "between 0 and 2^8 - 1"],
  ["an id that takes 16 bits in a 9-bit field", { type: "bit", size: 9, computed: id(65535) }],
  ["a negative id", { type: "uint8", computed: id(-1) }, "between 0 and 2^8 - 1"],
  ["no id", { type: "bit", size: 4, computed: id() }, "must have an 'id' property"],
  ["a varlength", { type: "varlength", encoding: "leb128", computed: id(300) }],
  ["a signed varlength", { type: "varlength", encoding: "zigzag", computed: id(1) }, "needs an unsigned varlength encoding"],
  ["a length in a bit field", { type: "bit", size: 8, computed: { type: "length_of", target: "data" } }, "got 'bit'"],
  ["a count in a bit field", { type: "bit", size: 8, computed: { type: "count_of", target: "data" } }, "got 'bit'"],
  ["a position in a bit field", { type: "bit", size: 8, computed: { type: "position_of", target: "data" } }, "got 'bit'"],
  ["a checksum in a bit field", { type: "bit", size: 32, computed: { type: "crc32_of", target: "data" } }, "got 'bit'"],
];

function errorsOf(field: Record<string, unknown>): string[] {
  const schema = {
    config: { endianness: "big_endian" },
    types: {
      Message: {
        sequence: [{ name: "header", ...field }, { name: "data", type: "array", kind: "fixed", length: 2, items: { type: "uint8" } }],
      },
    },
  };
  const parsed = BinarySchemaSchema.safeParse(schema);
  if (!parsed.success) return parsed.error.issues.map((issue) => issue.message);
  return validateSchema(schema as BinarySchema).errors.map((error) => error.message);
}

export function runFieldIdValidationTests() {
  const checks = cases.map(([description, field, expected]) => {
    const errors = errorsOf(field);
    const passed = expected ? errors.some((error) => error.includes(expected)) : errors.length === 0;
    return {
      description: `${expected ? "rejects" : "accepts"} ${description}`,
      passed,
      message: passed ? undefined : `Expected ${expected ? `an error with "${expected}"` : "no errors"}, got ${JSON.stringify(errors)}`,
    };
  });
  const failed = checks.filter((check) => !check.passed).length;
  return { passed: checks.length - failed, failed, checks };
}
