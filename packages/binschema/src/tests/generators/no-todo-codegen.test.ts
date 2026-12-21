/**
 * Guard test: no generator may contain `TODO: unsupported` or emit `TODO:` comments
 * into generated code. Silent placeholder comments hide missing codegen features
 * and cause generated encoders/decoders to silently skip fields or corrupt wire output.
 */

import { readdirSync, readFileSync, statSync } from "fs";
import { dirname, join, relative } from "path";
import { fileURLToPath } from "url";

interface TestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const GENERATORS_DIR = join(__dirname, "../../generators");

function collectGeneratorFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      files.push(...collectGeneratorFiles(fullPath));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

export function runNoTodoCodegenTests(): {
  passed: number;
  failed: number;
  checks: TestCheck[];
} {
  const checks: TestCheck[] = [];
  const files = collectGeneratorFiles(GENERATORS_DIR);

  checks.push({
    description: "Discovered generator source files",
    passed: files.length > 0,
    message: files.length > 0 ? undefined : `No .ts files found in ${GENERATORS_DIR}`,
  });

  const unsupportedMatches: string[] = [];
  const emittedTodoMatches: string[] = [];

  for (const file of files) {
    const rel = relative(GENERATORS_DIR, file);
    const lines = readFileSync(file, "utf-8").split("\n");

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;

      if (/TODO:\s*unsupported/i.test(line)) {
        unsupportedMatches.push(`${rel}:${lineNo}: ${line.trim()}`);
      }

      // Catch emitted TODO comments inside string/template literals pushed to generated output
      // (e.g., `code += "... // TODO: ..."`, `lines.push("... # TODO: ...")`, `return "... // TODO: ..."`).
      const trimmed = line.trim();
      const isSourceComment =
        trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
      if (!isSourceComment && /["'`][^"'`]*(?:\/\/|#)\s*TODO\b/i.test(line)) {
        emittedTodoMatches.push(`${rel}:${lineNo}: ${trimmed}`);
      }
    }
  }

  checks.push({
    description: "No generator contains 'TODO: unsupported'",
    passed: unsupportedMatches.length === 0,
    message:
      unsupportedMatches.length === 0
        ? undefined
        : `Found ${unsupportedMatches.length} 'TODO: unsupported' occurrence(s):\n  ${unsupportedMatches.join("\n  ")}`,
  });

  checks.push({
    description: "No generator emits TODO comments into generated code",
    passed: emittedTodoMatches.length === 0,
    message:
      emittedTodoMatches.length === 0
        ? undefined
        : `Found ${emittedTodoMatches.length} emitted TODO comment(s):\n  ${emittedTodoMatches.join("\n  ")}`,
  });

  const passed = checks.filter((c) => c.passed).length;
  const failed = checks.length - passed;
  return { passed, failed, checks };
}

if (import.meta.main) {
  const result = runNoTodoCodegenTests();
  for (const check of result.checks) {
    console.log(`${check.passed ? "✓" : "✗"} ${check.description}`);
    if (check.message) console.log(`  ${check.message}`);
  }
  console.log(`\n${result.passed} passed, ${result.failed} failed`);
  if (result.failed > 0) process.exit(1);
}
