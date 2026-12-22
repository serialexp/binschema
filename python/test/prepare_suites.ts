// ABOUTME: Prints the test corpus with the generated Python of every suite, as JSON for run_tests.py
// ABOUTME: Usage: bun prepare_suites.ts <tests dir> [<case-insensitive regex on the suite name>]

import { generatePython } from "../../packages/binschema/src/generators/python.js";
import { generateCorpus } from "../../packages/binschema/src/test-runner/generate-corpus.js";

/** JSON as Python reads it: with NaN, the infinities and negative zero. */
function toPythonJson(value: any): string {
  if (typeof value === "number") return Object.is(value, -0) ? "-0.0" : String(value);
  if (Array.isArray(value)) return `[${value.map(toPythonJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).map(([key, member]) => `${JSON.stringify(key)}:${toPythonJson(member)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const [testsDir, pattern] = process.argv.slice(2);
await Bun.write(Bun.stdout, toPythonJson(generateCorpus(testsDir!, new RegExp(pattern ?? "", "i"), generatePython)));
