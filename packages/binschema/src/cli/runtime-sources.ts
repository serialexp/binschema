import { existsSync, readdirSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

export type RuntimeLanguage = "ts" | "go" | "rust" | "python" | "zig";

export interface RuntimeSource {
  /** Where the files live in the repository, relative to its root. */
  repoDir: string;
  /** Where packing puts them, relative to the package root. */
  packagedDir: string;
  /** Which files of the directory are part of the runtime. */
  includes: (file: string) => boolean;
}

/**
 * The runtime of each target language. `binschema generate` copies these next
 * to the generated code, and `scripts/package-files.ts` puts them in the
 * published package, so both agree on what a runtime consists of.
 */
export const RUNTIME_SOURCES: Record<RuntimeLanguage, RuntimeSource> = {
  ts: {
    repoDir: "packages/binschema/src/runtime",
    packagedDir: "ts-runtime",
    includes: (file) => /\.(ts|js)$/.test(file) && !file.endsWith(".test.ts"),
  },
  go: {
    repoDir: "go/runtime",
    packagedDir: "go-runtime",
    includes: (file) => file.endsWith(".go") && !file.endsWith("_test.go"),
  },
  rust: {
    repoDir: "rust/src",
    packagedDir: "rust-runtime",
    includes: (file) => file.endsWith(".rs") && file !== "test_schema.rs",
  },
  python: {
    repoDir: "python/runtime",
    packagedDir: "python-runtime",
    includes: (file) => file.endsWith(".py"),
  },
  zig: {
    repoDir: "zig/runtime",
    packagedDir: "zig-runtime",
    includes: (file) => file.endsWith(".zig"),
  },
};

/** The root of this package, seen from `src/cli/` and `dist/cli/` alike. */
export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The repository this package is running from, or null when it is an installed
 * copy. Only the repository has `src/`: it is not published.
 */
export function findRepoRoot(): string | null {
  return existsSync(join(packageRoot, "src", "cli")) ? resolve(packageRoot, "..", "..") : null;
}

/** Names of the runtime files of a language in `dir`, sorted. */
export function listRuntimeFiles(language: RuntimeLanguage, dir: string): string[] {
  return readdirSync(dir).filter(RUNTIME_SOURCES[language].includes).sort();
}

/**
 * The directory holding the runtime of a language. In the repository that is
 * always the source itself, never a copy left behind by packing.
 */
export function runtimeDir(language: RuntimeLanguage): string {
  const source = RUNTIME_SOURCES[language];
  const repoRoot = findRepoRoot();
  const dir = repoRoot ? join(repoRoot, source.repoDir) : join(packageRoot, source.packagedDir);
  if (!existsSync(dir)) {
    throw new Error(`The ${language} runtime files are missing: ${dir} does not exist.`);
  }
  return dir;
}
