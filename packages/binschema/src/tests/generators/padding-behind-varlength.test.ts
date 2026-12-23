// ABOUTME: A length of variable width in front of content with padding is refused
// ABOUTME: How much padding there is depends on that width, and the width on how much padding there is

import { generateGo } from "../../generators/go.js";
import { generatePython } from "../../generators/python.js";
import { generateRust } from "../../generators/rust.js";
import { generateTypeScript } from "../../generators/typescript.js";
import { generateZig } from "../../generators/zig/index.js";
import type { BinarySchema } from "../../schema/binary-schema.js";
import { runChecks, type TestResult } from "../../test-runner/checks.js";

const varlength = { type: "varlength", encoding: "leb128" };

const FIELDS: Record<string, object[]> = {
  "the length of a struct": [{ name: "size", ...varlength, computed: { type: "length_of", target: "body" } }, { name: "body", type: "Padded" }],
  "the length of all that follows": [{ name: "size", ...varlength, computed: { type: "length_of", from_after_field: "size" } }, { name: "body", type: "Padded" }],
  "the length of items in bytes": [
    { name: "items", type: "array", kind: "byte_length_prefixed", length_type: "varlength", length_encoding: "leb128", items: { type: "Padded" } },
  ],
};

const GENERATORS: Record<string, (schema: BinarySchema) => unknown> = {
  typescript: (schema) => generateTypeScript(schema),
  go: (schema) => generateGo(schema, "Message"),
  rust: (schema) => generateRust(schema, "Message"),
  python: (schema) => generatePython(schema, "Message"),
  zig: (schema) => generateZig(schema, "Message"),
};

const tests = Object.entries(GENERATORS).flatMap(([language, generate]) =>
  Object.entries(FIELDS).map(([what, sequence]) => ({ name: `${language} refuses ${what}`, generate, sequence, expected: "refused" })));

export function runPaddingBehindVarlengthTests(): TestResult {
  return runChecks(tests, ({ generate, sequence }) => {
    const padded = { sequence: [{ name: "x", type: "uint8" }, { name: "gap", type: "padding", align_to: 4 }, { name: "y", type: "uint8" }] };
    try {
      generate({ config: { endianness: "big_endian" }, types: { Message: { sequence }, Padded: padded } } as BinarySchema);
      return "generated";
    } catch (error) {
      return /padding|width/.test(String(error)) ? "refused" : String(error);
    }
  });
}
