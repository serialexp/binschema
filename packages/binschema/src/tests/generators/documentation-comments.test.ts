// ABOUTME: Descriptions of a schema as comments in the generated TypeScript
// ABOUTME: Whole lines, that cannot end the comment they are in

import { generateTypeScript } from "../../generators/typescript.js";
import type { BinarySchema } from "../../schema/binary-schema.js";
import { runChecks, type TestResult } from "../../test-runner/checks.js";

function generated(description: string): string {
  const schema = {
    config: { endianness: "big_endian" },
    types: {
      Body: { sequence: [{ name: "size", type: "uint8" }] },
      Message: {
        description,
        sequence: [{ name: "at", type: "uint8", description }],
        instances: [{ name: "body", type: "Body", position: "at", description }],
      },
    },
  } as unknown as BinarySchema;
  return generateTypeScript(schema);
}

/** How many lines of the generated code are exactly `line`, whatever their indent. */
const count = (code: string, line: string) => code.split("\n").filter((other) => other.trim() === line).length;

export function runDocumentationCommentTests(): TestResult {
  return runChecks([
    // The type and its field are in the input and the output, the instance is only in the output
    { name: "one line", expected: [5], actual: () => [count(generated("The size of it"), "* The size of it")] },
    { name: "two lines", expected: [5, 5], actual: () => ["* First", "* Second"].map((line) => count(generated("First\nSecond"), line)) },
    {
      name: "the end of a comment",
      expected: [5, false],
      actual: () => {
        const code = generated("As in /* this */ one");
        return [count(code, "* As in /* this *\\/ one"), code.includes("this */")];
      },
    },
  ], (test) => test.actual());
}
