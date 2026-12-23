// ABOUTME: The size of a field inside another struct, or of the content of an array, is refused if it depends on where that is
// ABOUTME: Generated code could only measure it in the wrong place, and would write a wrong length

import { generateGo } from "../../generators/go.js";
import { generatePython } from "../../generators/python.js";
import { generateRust } from "../../generators/rust.js";
import { generateTypeScript } from "../../generators/typescript.js";
import type { BinarySchema } from "../../schema/binary-schema.js";
import { runChecks, type TestResult } from "../../test-runner/checks.js";

/** The size of a `Tail` is that of a varlength that measures `body`, three structs further out. */
const schemaWith = (computed: object): BinarySchema => ({
  config: { endianness: "big_endian" },
  types: {
    Tail: { sequence: [{ name: "body_size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../../body" } }] },
    Entry: { sequence: [{ name: "id", type: "uint8" }, { name: "tail", type: "Tail" }] },
    Index: { sequence: [{ name: "size", type: "uint16", computed }] },
    Message: {
      sequence: [
        { name: "index", type: "Index" },
        { name: "head", type: "Entry" },
        { name: "items", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
        { name: "body", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint8" } },
      ],
    },
  },
} as BinarySchema);

const GENERATORS: Record<string, (schema: BinarySchema) => unknown> = {
  typescript: (schema) => generateTypeScript(schema),
  go: (schema) => generateGo(schema, "Message"),
  rust: (schema) => generateRust(schema, "Message"),
  python: (schema) => generatePython(schema, "Message"),
};

const tests = Object.entries(GENERATORS).flatMap(([language, generate]) => [
  ...["../head.tail", "../items[first<Entry>].tail"].map((target) => ({
    name: `${language} refuses the length of ${target}`,
    generate, computed: { type: "length_of", target },
    expected: "refused",
  })),
  {
    name: `${language} refuses the sum of the items`,
    generate, computed: { type: "sum_of_sizes", targets: ["../body", "../items"] },
    expected: "refused",
  },
  {
    name: `${language} takes the sum of other fields`,
    generate, computed: { type: "sum_of_sizes", targets: ["../body", "../head"] },
    expected: "generated",
  },
  ...["../head", "../items[first<Entry>]", "../items[first<Entry>].id"].map((target) => ({
    name: `${language} takes the length of ${target}`,
    generate, computed: { type: "length_of", target },
    expected: "generated",
  })),
]);

export function runPlacedSizePathTests(): TestResult {
  return runChecks(tests, ({ generate, computed }) => {
    try {
      generate(schemaWith(computed));
      return "generated";
    } catch (error) {
      if (String(error).includes("depends on where it is")) return "refused";
      throw error;
    }
  });
}
