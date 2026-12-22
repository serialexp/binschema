// ABOUTME: Loads the exported test corpus and generates code for every suite, in one process
// ABOUTME: For the harnesses that are not written in TypeScript (Python, Rust)

import { readdirSync } from "node:fs";
import { join } from "node:path";

import { type BinarySchema, BinarySchemaSchema } from "../schema/binary-schema.js";
import { formatValidationErrors, validateSchema } from "../schema/validator.js";
import { loadJson5File } from "./json5-load.js";

/** A suite as exported, with its generated code. A suite for the validator has neither. */
export type GeneratedSuite = Record<string, any> & { name: string; code?: string; code_error?: string };

/**
 * Load the suites below `testsDir` whose name matches `filter`, and run the same
 * checks as `binschema generate` and then `generate` on the schema of each.
 */
export function generateCorpus(
  testsDir: string,
  filter: RegExp,
  generate: (schema: BinarySchema, typeName: string) => { code: string },
): GeneratedSuite[] {
  return readdirSync(testsDir, { recursive: true, encoding: "utf-8" })
    .filter((path) => path.endsWith(".test.json"))
    .sort()
    .map((path) => loadJson5File<GeneratedSuite>(join(testsDir, path)))
    .filter((suite) => filter.test(suite.name))
    .map((suite) => {
      if (suite.schema_validation_error) return suite;
      try {
        const schema = BinarySchemaSchema.parse(suite.schema) as BinarySchema;
        const validation = validateSchema(schema);
        if (!validation.valid) return { ...suite, code_error: formatValidationErrors(validation) };
        return { ...suite, code: generate(schema, suite.test_type).code };
      } catch (error: any) {
        return { ...suite, code_error: error.stack ?? String(error) };
      }
    });
}
