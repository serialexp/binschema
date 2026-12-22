/**
 * Guard test: no generator may contain `TODO: unsupported` or emit comments into
 * generated code that stand in for something it cannot generate (`TODO`,
 * `unknown item type`, `not implemented`, ...). Such a stub silently skips a field
 * or writes a wrong value. What a generator cannot generate must throw instead.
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

/**
 * An emitted comment that admits to a gap. The comment marker must follow the
 * start of a string literal on the same line, which is how the generators emit.
 */
const EMITTED_STUB =
  /["'`][^"'`]*(?:\/\/|#)[^"'`]*\b(?:TODO|FIXME|XXX|stub|unsupported|unknown|unhandled|not (?:yet |fully |yet fully )?(?:implemented|supported|handled))\b/i;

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
  const emittedStubMatches: string[] = [];

  for (const file of files) {
    const rel = relative(GENERATORS_DIR, file);
    const lines = readFileSync(file, "utf-8").split("\n");

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;

      if (/TODO:\s*unsupported/i.test(line)) {
        unsupportedMatches.push(`${rel}:${lineNo}: ${line.trim()}`);
      }

      const trimmed = line.trim();
      const isSourceComment =
        trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
      if (!isSourceComment && EMITTED_STUB.test(line)) {
        emittedStubMatches.push(`${rel}:${lineNo}: ${trimmed}`);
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
    description: "No generator emits a stub comment into generated code",
    passed: emittedStubMatches.length === 0,
    message:
      emittedStubMatches.length === 0
        ? undefined
        : `Found ${emittedStubMatches.length} emitted stub comment(s):\n  ${emittedStubMatches.join("\n  ")}`,
  });

  // The scan itself, on lines that were once in a generator
  const stubs = [
    "  return `${indent}pass  # unknown item type\\n`;",
    "        lines.push(`${indent}\\t// Unsupported primitive type: ${itemType}`);",
    '    code += "  // TODO: write the field\\n";',
  ];
  const legitimate = [
    "  code += `${indent}pass  # Field not present - omit from result\\n`;",
    "  throw new Error(`Go generator: unsupported length type '${lengthType}'`);",
    '    default: return "uint32"; // Default for other types',
  ];
  const missed = stubs.filter((line) => !EMITTED_STUB.test(line));
  const wrong = legitimate.filter((line) => EMITTED_STUB.test(line));
  checks.push({
    description: "The scan tells stubs from ordinary output",
    passed: missed.length === 0 && wrong.length === 0,
    message:
      missed.length + wrong.length === 0
        ? undefined
        : `missed: ${JSON.stringify(missed)}, wrongly reported: ${JSON.stringify(wrong)}`,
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
