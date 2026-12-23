// ABOUTME: Tests which count_of fields the validator accepts
// ABOUTME: A count_of counts an array of the same type, or with `../` one of an enclosing type

import { validateSchema } from "../../schema/validator.js";

const types = {
  "Samples": { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } },
  "Readings": { type: "Samples" },
  "Count": { type: "varlength", encoding: "vlq" },
  "Balance": { type: "varlength", encoding: "zigzag" },
  "Point": { sequence: [{ name: "x", type: "uint8" }] },
};

const messages = (field: Record<string, unknown>): string[] =>
  validateSchema({
    config: { endianness: "big_endian" },
    types: {
      ...types,
      "Message": {
        sequence: [
          { name: "count", type: "uint8", ...field },
          { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
          { name: "readings", type: "Readings" },
          { name: "point", type: "Point" },
          { name: "label", type: "string", kind: "null_terminated" },
        ],
      },
    },
  } as any).errors.map((error) => error.message);

/** The computed field, and a part of the message that rejects it. Without one it is accepted. */
const cases: Array<[description: string, field: Record<string, unknown>, message?: string]> = [
  ["array", { computed: { type: "count_of", target: "items" } }],
  ["alias of an alias of an array", { computed: { type: "count_of", target: "readings" } }],
  ["array of an enclosing type", { computed: { type: "count_of", target: "../../items" } }],
  ["varlength count", { type: "varlength", encoding: "leb128", computed: { type: "count_of", target: "items" } }],
  ["named varlength count", { type: "Count", computed: { type: "count_of", target: "items" } }],
  ["named signed varlength count", { type: "Balance", computed: { type: "count_of", target: "items" } }, "needs an unsigned varlength encoding, got 'zigzag'"],
  ["struct as count", { type: "Point", computed: { type: "count_of", target: "items" } }, "must have unsigned integer or varlength type"],
  ["signed count", { type: "int8", computed: { type: "count_of", target: "items" } }, "must have unsigned integer or varlength type"],
  ["no target", { computed: { type: "count_of" } }, "missing 'target'"],
  ["unknown target", { computed: { type: "count_of", target: "itms" } }, "'itms' not found in type 'Message'"],
  ["string", { computed: { type: "count_of", target: "label" } }, "must be an array, got 'string'"],
  ["struct", { computed: { type: "count_of", target: "point" } }, "must be an array, got 'Point'"],
  ["path into a field", { computed: { type: "count_of", target: "point.x" } }, "must be the name of an array field"],
  ["selector", { computed: { type: "count_of", target: "../items[first<Point>]" } }, "must be the name of an array field"],
  ["offset", { computed: { type: "count_of", target: "items", offset: 1 } }, "cannot have 'offset'"],
];

export function runCountOfValidationTests() {
  const checks = cases.map(([description, field, expected]) => {
    const actual = messages(field);
    const passed = expected === undefined ? actual.length === 0 : actual.length === 1 && actual[0].includes(expected);
    return {
      description: `${expected === undefined ? "accepts" : "rejects"} count_of: ${description}`,
      passed,
      message: passed ? undefined : `Expected ${expected ?? "no error"}, got ${JSON.stringify(actual)}`,
    };
  });
  const failed = checks.filter((check) => !check.passed).length;
  return { passed: checks.length - failed, failed, checks };
}
