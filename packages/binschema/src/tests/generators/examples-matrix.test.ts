/**
 * Matrix test: every shipped example schema under `examples/*.schema.json` must:
 *   1. Parse cleanly via `BinarySchemaSchema.safeParse`
 *   2. Pass `validateSchema`
 *   3. Generate code cleanly across ALL 5 generators (TypeScript, Go, Rust, Python, Zig)
 *   4. Emit zero `TODO:` markers in generated output
 *   5. Pass language syntax checks (TS transpiler, Python ast.parse, Go gofmt, Zig ast-check)
 */

import { readdirSync, readFileSync, existsSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";
import JSON5 from "json5";
import ts from "typescript";
import { BinarySchemaSchema, type BinarySchema } from "../../schema/binary-schema.js";
import { describeSchemaIssues } from "../../schema/schema-issues.js";
import { validateSchema } from "../../schema/validator.js";
import { transformProtocolToBinary } from "../../schema/protocol-to-binary.js";
import { generateTypeScript } from "../../generators/typescript.js";
import { generateGo } from "../../generators/go.js";
import { generateRust } from "../../generators/rust.js";
import { generatePython } from "../../generators/python.js";
import { generateZig } from "../../generators/zig/index.js";

interface TestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const EXAMPLES_DIR = join(__dirname, "../../../../../examples");

function findTool(candidates: string[]): string | null {
  for (const cmd of candidates) {
    if (cmd.includes("/")) {
      if (existsSync(cmd)) return cmd;
    } else {
      const res = spawnSync("which", [cmd], { encoding: "utf-8" });
      if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
    }
  }
  return null;
}

function checkTypeScriptSyntax(code: string): string | null {
  const sf = ts.createSourceFile("generated.ts", code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const parseDiagnostics: ts.DiagnosticWithLocation[] = (sf as any).parseDiagnostics || [];
  if (parseDiagnostics.length > 0) {
    const first = parseDiagnostics[0];
    const msg = ts.flattenDiagnosticMessageText(first.messageText, "\n");
    const pos = first.start !== undefined ? sf.getLineAndCharacterOfPosition(first.start) : null;
    return pos ? `line ${pos.line + 1}:${pos.character + 1}: ${msg}` : msg;
  }
  return null;
}

function checkPythonSyntaxBatch(sources: Array<{ name: string; code: string }>): Map<string, string> {
  const errors = new Map<string, string>();
  const pyBin = findTool(["python3", "python"]);
  if (!pyBin) return errors;

  const script = [
    "import ast, json, sys",
    "items = json.load(sys.stdin)",
    "errs = {}",
    "for item in items:",
    "    try:",
    "        ast.parse(item['code'], filename=item['name'])",
    "    except SyntaxError as e:",
    "        errs[item['name']] = f'line {e.lineno}: {e.msg}'",
    "print(json.dumps(errs))",
  ].join("\n");

  const res = spawnSync(pyBin, ["-c", script], {
    input: JSON.stringify(sources),
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    for (const s of sources) {
      errors.set(s.name, `python ast check failed: ${res.stderr || res.stdout}`);
    }
    return errors;
  }
  const parsed = JSON.parse(res.stdout || "{}") as Record<string, string>;
  for (const [k, v] of Object.entries(parsed)) {
    errors.set(k, v);
  }
  return errors;
}

function checkGoSyntax(gofmtBin: string | null, code: string): string | null {
  if (!gofmtBin) return null;
  const res = spawnSync(gofmtBin, ["-e"], {
    input: code,
    encoding: "utf-8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    const lines = (res.stderr || res.stdout || "").trim().split("\n");
    return lines.slice(0, 5).join("\n");
  }
  return null;
}

function checkZigSyntax(zigBin: string | null, code: string): string | null {
  if (!zigBin) return null;
  const res = spawnSync(zigBin, ["ast-check"], {
    input: code,
    encoding: "utf-8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    const lines = (res.stderr || res.stdout || "").trim().split("\n");
    return lines.slice(0, 5).join("\n");
  }
  return null;
}

/** Pick a concrete struct entry type when available, falling back to first type. */
function pickEntryType(schema: BinarySchema): string {
  const entries = Object.entries(schema.types || {});
  // Prefer a non-template struct (most generators emit full file for all types,
  // and require a valid entry type name).
  for (const [name, def] of entries) {
    if (!name.includes("<") && def && typeof def === "object" && "sequence" in def) {
      return name;
    }
  }
  return entries[0][0];
}

export function runExamplesMatrixTests(): {
  passed: number;
  failed: number;
  checks: TestCheck[];
} {
  const checks: TestCheck[] = [];
  const files = readdirSync(EXAMPLES_DIR)
    .filter((f) => f.endsWith(".schema.json"))
    .sort();

  checks.push({
    description: "Discovered example schema files",
    passed: files.length > 0,
    message: files.length > 0 ? undefined : `No *.schema.json files found in ${EXAMPLES_DIR}`,
  });

  const gofmtBin = findTool(["gofmt", "/usr/local/go/bin/gofmt"]);
  const zigBin = findTool(["zig"]);
  const pythonSources: Array<{ name: string; code: string }> = [];

  for (const file of files) {
    const fullPath = join(EXAMPLES_DIR, file);
    const raw = JSON5.parse(readFileSync(fullPath, "utf-8"));

    // 1. Zod parse
    const parsed = BinarySchemaSchema.safeParse(raw);
    checks.push({
      description: `${file}: BinarySchemaSchema.parse`,
      passed: parsed.success,
      message: parsed.success
        ? undefined
        : describeSchemaIssues(parsed.error).join("; "),
    });

    const baseSchema: BinarySchema = parsed.success ? parsed.data : raw;

    // 2. Semantic validation
    const validation = validateSchema(baseSchema);
    checks.push({
      description: `${file}: validateSchema`,
      passed: validation.valid,
      message: validation.valid
        ? undefined
        : validation.errors.map((e) => `${e.path}: ${e.message}`).join("; "),
    });

    // Apply protocol transformation if needed
    const schema: BinarySchema = (baseSchema as any).protocol
      ? transformProtocolToBinary(baseSchema)
      : baseSchema;
    const entryType = pickEntryType(schema);

    // 3. All 5 generators
    const generators: Array<{
      lang: string;
      run: () => string;
      syntaxCheck?: (code: string) => string | null;
    }> = [
      {
        lang: "TypeScript",
        run: () => generateTypeScript(schema),
        syntaxCheck: checkTypeScriptSyntax,
      },
      {
        lang: "Go",
        run: () => generateGo(schema, entryType).code,
        syntaxCheck: (code) => checkGoSyntax(gofmtBin, code),
      },
      {
        lang: "Rust",
        run: () => generateRust(schema, entryType).code,
      },
      {
        lang: "Python",
        run: () => generatePython(schema, entryType).code,
      },
      {
        lang: "Zig",
        run: () => generateZig(schema, entryType).code,
        syntaxCheck: (code) => checkZigSyntax(zigBin, code),
      },
    ];

    for (const gen of generators) {
      let code = "";
      let errorMsg: string | undefined;

      try {
        code = gen.run();
        if (!code || code.trim().length === 0) {
          errorMsg = "generator returned empty output";
        } else if (/(?:\/\/|#)\s*TODO\b/i.test(code)) {
          const todoLine = code.split("\n").find((l) => /(?:\/\/|#)\s*TODO\b/i.test(l));
          errorMsg = `generated code contains TODO marker: ${todoLine?.trim()}`;
        } else if (gen.syntaxCheck) {
          const syntaxErr = gen.syntaxCheck(code);
          if (syntaxErr) {
            errorMsg = `syntax error in generated ${gen.lang}: ${syntaxErr}`;
          }
        }
      } catch (err: any) {
        errorMsg = err?.message || String(err);
      }

      if (gen.lang === "Python" && !errorMsg) {
        pythonSources.push({ name: `${file} (Python)`, code });
      }

      checks.push({
        description: `${file}: ${gen.lang} codegen`,
        passed: errorMsg === undefined,
        message: errorMsg,
      });
    }
  }

  // Batch Python AST syntax check
  const pyErrors = checkPythonSyntaxBatch(pythonSources);
  for (const src of pythonSources) {
    const err = pyErrors.get(src.name);
    checks.push({
      description: `${src.name}: Python AST syntax`,
      passed: err === undefined,
      message: err,
    });
  }

  const passed = checks.filter((c) => c.passed).length;
  const failed = checks.length - passed;
  return { passed, failed, checks };
}

if (import.meta.main) {
  const result = runExamplesMatrixTests();
  for (const check of result.checks) {
    console.log(`${check.passed ? "✓" : "✗"} ${check.description}`);
    if (check.message) console.log(`  ${check.message}`);
  }
  console.log(`\n${result.passed} passed, ${result.failed} failed`);
  if (result.failed > 0) process.exit(1);
}
