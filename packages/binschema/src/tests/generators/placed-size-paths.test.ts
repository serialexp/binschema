// ABOUTME: A length of a field somewhere inside another struct, whose size depends on where it is, is refused
// ABOUTME: Generated code could only measure it in the wrong place, and would write a wrong length

import { generateGo } from "../../generators/go.js";
import { generatePython } from "../../generators/python.js";
import { generateRust } from "../../generators/rust.js";
import { generateTypeScript } from "../../generators/typescript.js";
import type { BinarySchema } from "../../schema/binary-schema.js";
import { runChecks, type TestResult } from "../../test-runner/checks.js";

/** The size of a `Tail` is that of a varlength that measures `body`, three structs further out. */
const schemaWith = (target: string): BinarySchema => ({
  config: { endianness: "big_endian" },
  types: {
    Tail: { sequence: [{ name: "body_size", type: "varlength", encoding: "leb128", computed: { type: "length_of", target: "../../body" } }] },
    Entry: { sequence: [{ name: "id", type: "uint8" }, { name: "tail", type: "Tail" }] },
    Index: { sequence: [{ name: "size", type: "uint16", computed: { type: "length_of", target } }] },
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
    generate, target,
    expected: "refused",
  })),
  ...["../head", "../items[first<Entry>]", "../items[first<Entry>].id"].map((target) => ({
    name: `${language} takes the length of ${target}`,
    generate, target,
    expected: "generated",
  })),
]);

export function runPlacedSizePathTests(): TestResult {
  return runChecks(tests, ({ generate, target }) => {
    try {
      generate(schemaWith(target));
      return "generated";
    } catch (error) {
      if (String(error).includes("depends on where it is")) return "refused";
      throw error;
    }
  });
}
