// ABOUTME: Has every language decode what the encoders of all languages wrote, for the cases without pinned bytes
// ABOUTME: Usage: bun interop.ts, after run-tests.ts exported the corpus. `just test-interop` does both

/*
 * A case with pinned `bytes` needs none of this: every encoder has to write those very
 * bytes and every decoder reads them. That leaves the `round_trip_only` cases, whose
 * encoding may differ per language (a real deflate). Here each language first encodes
 * them, and then decodes them as each of the languages wrote them.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import JSON5 from "json5";
import type { TestSuite } from "../schema/test-schema.js";
import { loadJson5File } from "./json5-load.js";
import { runTestSuite, type Encodings } from "./runner.js";

const GENERATED_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../.generated");
const REPO_ROOT = resolve(GENERATED_DIR, "../../..");
const CORPUS_DIR = join(GENERATED_DIR, "tests-json");
const INTEROP_DIR = join(GENERATED_DIR, "interop");

/** The languages with a harness of their own, each a `just test-<language>`. */
const HARNESSES = ["go", "rust", "python", "zig"];

function suiteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return suiteFiles(path);
    return entry.endsWith(".test.json") ? [path] : [];
  });
}

/** Write a corpus of `suites` and return its directory. */
function writeCorpus(name: string, suites: TestSuite[]): string {
  const dir = join(INTEROP_DIR, name);
  mkdirSync(dir, { recursive: true });
  for (const suite of suites) writeFileSync(join(dir, `${suite.name}.test.json`), JSON5.stringify(suite));
  return dir;
}

/** Run the suites in `corpus` in every language. Returns what each encoder wrote, by language and suite. */
async function runEverywhere(suites: TestSuite[], corpus: string): Promise<Record<string, Record<string, Encodings>>> {
  const written: Record<string, Record<string, Encodings>> = { typescript: {} };
  let failed = false;

  for (const suite of suites) {
    const result = await runTestSuite(suite);
    written.typescript[suite.name] = result.encodings ?? {};
    for (const failure of result.failures) {
      failed = true;
      console.error(`typescript ${suite.name}: ${failure.description}: ${failure.message}`);
    }
  }

  for (const language of HARNESSES) {
    const { status, stdout, stderr } = spawnSync("just", [`test-${language}`], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      maxBuffer: 1 << 28,
      env: { ...process.env, BINSCHEMA_TESTS_DIR: corpus, BINSCHEMA_ENCODINGS_DIR: INTEROP_DIR },
    });
    if (status !== 0) {
      failed = true;
      console.error(`just test-${language} exited with ${status}:\n${stdout}${stderr}`);
      continue;
    }
    written[language] = JSON.parse(readFileSync(join(INTEROP_DIR, `${language}.json`), "utf-8"));
  }

  if (failed) process.exit(1);
  return written;
}

rmSync(INTEROP_DIR, { recursive: true, force: true });

const suites = suiteFiles(CORPUS_DIR)
  .map((path) => loadJson5File<TestSuite>(path))
  .map((suite) => ({ ...suite, test_cases: suite.test_cases?.filter((testCase) => testCase.round_trip_only) }))
  .filter((suite) => suite.test_cases?.length);
if (suites.length === 0) {
  console.error(`No round_trip_only cases in ${CORPUS_DIR}`);
  process.exit(1);
}

const written = await runEverywhere(suites, writeCorpus("encode", suites));
const languages = Object.keys(written);

const exchanged = suites.map((suite) => ({
  ...suite,
  test_cases: suite.test_cases!.flatMap(({ round_trip_only: _, ...testCase }) => languages.map((language) => {
    const bytes = written[language][suite.name]?.[testCase.description];
    if (!bytes) throw new Error(`${language} did not say what it wrote for ${suite.name}: ${testCase.description}`);
    return { ...testCase, description: `${testCase.description}, written by ${language}`, bytes, decode_only: true };
  })),
}));
await runEverywhere(exchanged, writeCorpus("decode", exchanged));

const cases = exchanged.reduce((count, suite) => count + suite.test_cases.length, 0);
console.log(`Interop: ${languages.length} languages each decoded ${cases} encodings (${cases / languages.length} cases, each written by ${languages.join(", ")})`);
