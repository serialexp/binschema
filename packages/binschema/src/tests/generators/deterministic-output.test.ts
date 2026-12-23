// ABOUTME: Checks that generating code or documentation twice from one schema gives the same text
// ABOUTME: Output that differs shows up as a change wherever generated files are kept

import { readdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import JSON5 from "json5";
import { generateGo } from "../../generators/go.js";
import { generateHTML } from "../../generators/html.js";
import { generatePython } from "../../generators/python.js";
import { generateRust } from "../../generators/rust.js";
import { generateTypeScript } from "../../generators/typescript.js";
import { generateZig } from "../../generators/zig/index.js";
import { BinarySchemaSchema, type BinarySchema } from "../../schema/binary-schema.js";
import { transformProtocolToBinary } from "../../schema/protocol-to-binary.js";
import { runChecks, type TestResult } from "../../test-runner/checks.js";

const EXAMPLES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../../../examples");

const GENERATORS: Record<string, (schema: BinarySchema, type: string) => string> = {
  typescript: (schema) => generateTypeScript(schema, { debug: true }),
  go: (schema, type) => generateGo(schema, type).code,
  rust: (schema, type) => generateRust(schema, type).code,
  python: (schema, type) => generatePython(schema, type).code,
  zig: (schema, type) => generateZig(schema, type).code,
  html: (schema) => generateHTML(schema),
};

/** Every kind of conditional field takes part in the example data of the documentation. */
const conditionals: BinarySchema = {
  config: { endianness: "big_endian" },
  types: {
    Conditionals: {
      sequence: [
        { name: "flags", type: "uint8" },
        ...Array.from({ length: 16 }, (_, i) => ({ name: `part_${i}`, type: "uint8", conditional: `flags > ${i}` })),
      ],
    },
  },
} as unknown as BinarySchema;

export function runDeterministicOutputTests(): TestResult {
  const schemas: Array<[string, BinarySchema]> = [["conditionals", conditionals]];
  for (const file of readdirSync(EXAMPLES_DIR).filter((name) => name.endsWith(".schema.json")).sort()) {
    const schema = BinarySchemaSchema.parse(JSON5.parse(readFileSync(join(EXAMPLES_DIR, file), "utf-8"))) as BinarySchema;
    schemas.push([file, schema.protocol ? transformProtocolToBinary(schema) : schema]);
  }
  const tests = schemas.flatMap(([name, schema]) =>
    Object.entries(GENERATORS).map(([language, generate]) => ({ name: `${name}: ${language}`, schema, generate, expected: undefined })),
  );
  // The first line that differs, as the whole output would be too much to print
  return runChecks(tests, ({ schema, generate }) => {
    const type = Object.keys(schema.types)[0];
    const [first, second] = [generate(schema, type), generate(schema, type)].map((text) => text.split("\n"));
    const index = first.findIndex((line, i) => line !== second[i]);
    return index < 0 && first.length === second.length ? undefined : [first[index], second[index]];
  });
}
