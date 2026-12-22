/**
 * Strict-tsc gate for generated TypeScript output.
 *
 * Why this exists: nothing previously typechecked the code the TypeScript
 * generator emits, so whole classes of bug shipped silently — node-only globals
 * on the browser path, a `private` field the generator wrote to, computed-field
 * type mismatches, `new <builtin>Encoder()` for primitives, etc. A downstream
 * consumer (lune) was the first to run `tsc --noEmit` over vendored output and
 * filed two reports' worth of breakage.
 *
 * What it does: for every TestSuite with a `.schema`, generate TypeScript, drop
 * it into a temp dir alongside a single copy of the runtime, and run ONE
 * `ts.createProgram` over all of them under a strict, browser-targeted config
 * (no `@types/node`). One Program amortizes lib loading, so ~360 suites check in
 * a few seconds rather than minutes.
 *
 * Ratchet model: part of the corpus does not yet pass strict tsc. Rather than
 * block on fixing all of it at once, `typecheck-baseline.json` records how many
 * diagnostics of each code a suite has, and the gate fails on:
 *   - MORE than that, in a new suite or in one that already had some — a regression
 *   - FEWER than that — tighten the baseline so the win can't silently regress later
 * Run with `--update` to rewrite the baseline after an intentional change, and with
 * `--verbose` to see every diagnostic with the line of generated code it is about.
 *
 * What the gate cannot check is a failure too, never a skip, and has no baseline:
 * a test file that does not load, a suite whose code cannot be generated, two
 * suites of one name, and a diagnostic outside the generated files.
 */

import {
  readdirSync,
  statSync,
  mkdirSync,
  writeFileSync,
  copyFileSync,
  rmSync,
  readFileSync,
} from "fs";
import { join, relative, dirname } from "path";
import { fileURLToPath } from "url";
import ts from "typescript";
import { generateTypeScript } from "../generators/typescript.js";

const here = dirname(fileURLToPath(import.meta.url));
// src/test-runner -> package root
const packageRoot = join(here, "..", "..");
const testsDir = join(packageRoot, "src", "tests");
const runtimeDir = join(packageRoot, "src", "runtime");
const baselinePath = join(packageRoot, "typecheck-baseline.json");

/** Runtime module basenames that generated code imports as `./<name>.js`. */
const RUNTIME_IMPORTS = [
  "bit-stream",
  "seekable-bit-stream",
  "binary-reader",
  "crc32",
  "errors",
  "expr-helpers",
  "encode-context",
  "stream-decoder",
  "codecs",
];

interface SuiteDiag {
  code: number;
  message: string;
  source: string;
}

export interface TypecheckResult {
  /** All suite names that were generated and checked. */
  checked: string[];
  /** What kept a suite, or the whole program, from being checked. */
  problems: string[];
  /** code -> count across all suites. */
  byCode: Map<number, number>;
  /** code -> one sample message. */
  sampleByCode: Map<number, string>;
  /** suite name -> its diagnostics. */
  diagsBySuite: Map<string, SuiteDiag[]>;
}

function findTestFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const s = statSync(p);
    if (s.isDirectory()) out.push(...findTestFiles(p));
    else if (entry.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

/** Rewrite `from "./<runtime>.js"` to point at the copied `./_runtime/` dir. */
function rewriteRuntimeImports(code: string): string {
  let out = code;
  for (const mod of RUNTIME_IMPORTS) {
    out = out.split(`from "./${mod}.js"`).join(`from "./_runtime/${mod}.js"`);
  }
  return out;
}

/**
 * Generate every suite's TypeScript into `workDir`, copy the runtime once, and
 * batch-typecheck under a strict browser config. Pure: no baseline comparison.
 */
export async function typecheckGeneratedOutput(workDir: string): Promise<TypecheckResult> {
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(join(workDir, "_runtime"), { recursive: true });
  for (const f of readdirSync(runtimeDir)) {
    if (f.endsWith(".ts") || f.endsWith(".js")) {
      copyFileSync(join(runtimeDir, f), join(workDir, "_runtime", f));
    }
  }

  const roots: string[] = [];
  const fileToSuite = new Map<string, string>();
  const problems: string[] = [];
  const paths = new Map<string, string>();

  for (const tf of findTestFiles(testsDir)) {
    const rel = "./" + relative(here, tf).replace(/\.ts$/, ".js");
    let mod: any;
    try {
      mod = await import(rel);
    } catch (error) {
      problems.push(`${relative(packageRoot, tf)} does not load: ${error}`);
      continue;
    }
    for (const [key, val] of Object.entries(mod)) {
      if (!key.endsWith("TestSuite") || !val || typeof val !== "object") continue;
      const suite: any = val;
      const name = String(suite.name || key);
      // A schema the validator must reject has no code
      if (suite.schema_validation_error) continue;

      const safe = name.replace(/[^a-zA-Z0-9_]/g, "_");
      const outPath = join(workDir, `${safe}.ts`);
      const where = `${key} in ${relative(packageRoot, tf)}`;
      if (paths.has(outPath)) {
        problems.push(`suite '${name}' (${where}) has the name of ${paths.get(outPath)}`);
        continue;
      }
      paths.set(outPath, where);

      let code: string;
      try {
        const cases = suite.test_cases ?? suite.tests ?? [];
        code = generateTypeScript(suite.schema, {
          generate_streaming: cases.some((testCase: any) => testCase.chunkSizes),
        });
      } catch (error) {
        problems.push(`no code for suite '${name}' (${where}): ${error}`);
        continue;
      }
      writeFileSync(outPath, rewriteRuntimeImports(code));
      roots.push(outPath);
      fileToSuite.set(outPath, name);
    }
  }

  const program = ts.createProgram(roots, {
    strict: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.esnext.d.ts", "lib.dom.d.ts"],
    types: [], // no @types/node — mirrors a strict browser consumer
    noEmit: true,
    skipLibCheck: true,
  });

  const diagnostics = [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getOptionsDiagnostics(),
    ...program.getSemanticDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getGlobalDiagnostics(),
  ];

  const byCode = new Map<number, number>();
  const sampleByCode = new Map<number, string>();
  const diagsBySuite = new Map<string, SuiteDiag[]>();

  for (const d of diagnostics) {
    const message = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    const fileName = d.file?.fileName;
    const suite = fileName?.startsWith(join(workDir, "_runtime")) ? "_runtime" : fileToSuite.get(fileName ?? "");
    if (!suite) {
      problems.push(`${fileName ?? "tsc"}: TS${d.code} ${message}`);
      continue;
    }

    byCode.set(d.code, (byCode.get(d.code) || 0) + 1);
    if (!sampleByCode.has(d.code)) sampleByCode.set(d.code, message.slice(0, 100));
    const list = diagsBySuite.get(suite) || [];
    list.push({ code: d.code, message, source: sourceLine(d) });
    diagsBySuite.set(suite, list);
  }

  return {
    checked: roots.map((r) => fileToSuite.get(r)!).sort(),
    problems,
    byCode,
    sampleByCode,
    diagsBySuite,
  };
}

/** The line of generated code that a diagnostic is about. */
function sourceLine({ file, start }: ts.Diagnostic): string {
  if (!file || start === undefined) return "";
  const { line } = file.getLineAndCharacterOfPosition(start);
  return `${line + 1}: ${file.text.split("\n", line + 1)[line].trim()}`;
}

/** suite name -> diagnostic code (`TS2322`) -> how many of them it has. */
type Counts = Record<string, Record<string, number>>;

interface Baseline {
  /** The diagnostics known to exist. Sorted, so that a change of it reads well. */
  knownDiagnostics: Counts;
}

/** The diagnostics per suite and code, both sorted. */
export function countDiagnostics(diagsBySuite: Map<string, Pick<SuiteDiag, "code">[]>): Counts {
  const counts: Counts = {};
  for (const suite of [...diagsBySuite.keys()].sort()) {
    const codes = diagsBySuite.get(suite)!.map((d) => d.code).sort((a, b) => a - b);
    const byCode: Record<string, number> = {};
    for (const code of codes) byCode[`TS${code}`] = (byCode[`TS${code}`] ?? 0) + 1;
    counts[suite] = byCode;
  }
  return counts;
}

/** Where the counts differ from the baseline, one line per suite and code. */
export function compareCounts(known: Counts, found: Counts): { worse: string[]; better: string[] } {
  const worse: string[] = [];
  const better: string[] = [];
  for (const suite of [...new Set([...Object.keys(known), ...Object.keys(found)])].sort()) {
    const before = known[suite] ?? {};
    const after = found[suite] ?? {};
    for (const code of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      const was = before[code] ?? 0;
      const is = after[code] ?? 0;
      if (is !== was) (is > was ? worse : better).push(`${suite}: ${code} ${was} → ${is}`);
    }
  }
  return { worse, better };
}

function total(counts: Counts): number {
  return Object.values(counts).reduce((sum, codes) => sum + Object.values(codes).reduce((a, b) => a + b, 0), 0);
}

async function main(): Promise<void> {
  const update = process.argv.includes("--update");
  const verbose = process.argv.includes("--verbose");
  const workDir = join(packageRoot, "tmp", "typecheck-output");

  const result = await typecheckGeneratedOutput(workDir);
  rmSync(workDir, { recursive: true, force: true });

  if (result.problems.length > 0) {
    console.error(`❌ ${result.problems.length} problem(s) kept the gate from checking everything:`);
    for (const problem of result.problems) console.error(`   • ${problem}`);
    process.exit(1);
  }

  const found = countDiagnostics(result.diagsBySuite);
  const summary =
    `${result.checked.length} suites checked, ${Object.keys(found).length} of them with ` +
    `${total(found)} diagnostics`;

  if (update) {
    const baseline: Baseline = { knownDiagnostics: found };
    writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + "\n", "utf-8");
    console.log(`Updated baseline: ${summary}.`);
    return;
  }

  const { knownDiagnostics } = JSON.parse(readFileSync(baselinePath, "utf-8")) as Baseline;
  console.log(`Generated-output tsc gate: ${summary} (${total(knownDiagnostics)} baselined).`);

  if (verbose && result.byCode.size > 0) {
    console.log("\nby error code:");
    for (const [code, n] of [...result.byCode.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  TS${code} x${n}  e.g. ${result.sampleByCode.get(code)}`);
    }
    for (const suite of Object.keys(found)) {
      console.log(`\n${suite}:`);
      for (const d of result.diagsBySuite.get(suite)!) console.log(`  TS${d.code} ${d.message.split("\n")[0]}\n    ${d.source}`);
    }
  }

  const { worse, better } = compareCounts(knownDiagnostics, found);
  if (worse.length > 0) {
    console.error(`\n❌ New strict-tsc diagnostics in generated output (code, baseline → now):`);
    for (const line of worse) {
      console.error(`   • ${line}`);
      const [suite, code] = line.split(/: (TS\d+) /);
      const sample = result.diagsBySuite.get(suite)!.find((d) => `TS${d.code}` === code)!;
      console.error(`     ${sample.message.slice(0, 160)}`);
    }
    console.error(`\nFix the generated output, or, if intentional, run \`just test-ts-tsc-update\`.`);
  }
  if (better.length > 0) {
    // A failure as well, so that the baseline is tightened the moment it can be
    console.error(`\n⚠️  Fewer diagnostics than the baseline has (code, baseline → now):`);
    for (const line of better) console.error(`   • ${line}`);
    console.error(`\nRun \`just test-ts-tsc-update\` to record these wins.`);
  }
  if (worse.length + better.length > 0) process.exit(1);
  console.log("✅ No new strict-tsc regressions in generated output.");
}

// Run as a script (not when imported by a test).
const isMain = process.argv[1] && process.argv[1].endsWith("typecheck-output.ts");
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
