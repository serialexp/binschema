/**
 * Every schema shipped as `examples/*.schema.json` must
 *   1. parse with `BinarySchemaSchema` and pass `validateSchema`
 *   2. have a suite `example_<name>` in the shared corpus, made from the schema as
 *      shipped. That is what compiles and runs its generated code: each language's
 *      own harness does it with its own compiler, and fails if there is none.
 *   3. state messages in its `protocol` section whose bytes and decoded values agree
 */

import { readdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { isDeepStrictEqual } from "util";
import JSON5 from "json5";
import { BinarySchemaSchema, type BinarySchema } from "../../schema/binary-schema.js";
import { transformProtocolToBinary } from "../../schema/protocol-to-binary.js";
import { describeSchemaIssues } from "../../schema/schema-issues.js";
import type { TestSuite } from "../../schema/test-schema.js";
import { validateSchema } from "../../schema/validator.js";
import { impliedLengths } from "../../schema/implied-lengths.js";
import { leaveOutComputed } from "../../test-runner/leave-out-computed.js";
import { runTestSuite } from "../../test-runner/runner.js";
import * as shippedExamples from "../examples/shipped-examples.test.js";

interface TestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

const EXAMPLES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../../../examples");

export async function runExamplesMatrixTests(): Promise<{
  passed: number;
  failed: number;
  checks: TestCheck[];
}> {
  const checks: TestCheck[] = [];
  const check = (description: string, problem: string | undefined) =>
    checks.push({ description, passed: problem === undefined, message: problem });

  const suites = new Map(
    (Object.values(shippedExamples) as TestSuite[]).map((suite) => [suite.name, suite]),
  );
  const files = readdirSync(EXAMPLES_DIR)
    .filter((file) => file.endsWith(".schema.json"))
    .sort();
  check(
    "Discovered example schema files",
    files.length > 0 ? undefined : `No *.schema.json files found in ${EXAMPLES_DIR}`,
  );

  for (const file of files) {
    const raw = JSON5.parse(readFileSync(join(EXAMPLES_DIR, file), "utf-8"));
    const parsed = BinarySchemaSchema.safeParse(raw);
    check(`${file}: BinarySchemaSchema.parse`, parsed.success ? undefined : describeSchemaIssues(parsed.error).join("; "));
    if (!parsed.success) continue;
    const schema = parsed.data as BinarySchema;

    const validation = validateSchema(schema);
    check(
      `${file}: validateSchema`,
      validation.valid ? undefined : validation.errors.map((e) => `${e.path}: ${e.message}`).join("; "),
    );

    const binary = schema.protocol ? transformProtocolToBinary(schema) : schema;
    const suiteName = `example_${file.replace(".schema.json", "")}`;
    const suite = suites.get(suiteName);
    let problem: string | undefined;
    if (!suite) problem = `add a suite '${suiteName}' to tests/examples/shipped-examples.test.ts`;
    else if (!isDeepStrictEqual(suite.schema.types, binary.types)) problem = `'${suiteName}' does not test the schema as shipped`;
    else if (!suite.test_cases?.length) problem = `'${suiteName}' has no cases, so no harness compiles it`;
    check(`${file}: in the shared corpus`, problem);

    if (!schema.protocol) continue;
    const { protocol: _, ...rest } = schema;
    const types = impliedLengths(rest as BinarySchema);
    for (const message of schema.protocol.messages) {
      const example = message.example;
      if (!example?.decoded) continue;
      const result = await runTestSuite(
        {
          name: `example_message_${message.name}`,
          description: "Example in the protocol section",
          schema: types,
          test_type: message.payload_type,
          test_cases: [
            leaveOutComputed(
              { description: message.name, value: example.decoded, bytes: example.bytes },
              message.payload_type,
              types,
            ),
          ],
        },
        true,
      );
      check(
        `${file}: bytes of the ${message.name} example`,
        result.failed === 0
          ? undefined
          : result.failures.map((f) => `${f.message} (expected ${f.expected}, got ${f.actual})`).join("; "),
      );
    }
  }

  const passed = checks.filter((c) => c.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
