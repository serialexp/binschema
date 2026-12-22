/**
 * Puts the files in the package that live elsewhere in the repository, and
 * takes them out again.
 *
 *   bun run scripts/package-files.ts stage   (prepack)
 *   bun run scripts/package-files.ts clean   (postpack)
 *
 * `prepack` runs for `npm pack`, `pnpm pack`, `bun pm pack` and for publishing.
 */
import { copyFileSync, mkdirSync, rmSync } from "fs";
import { join, resolve } from "path";
import { listRuntimeFiles, packageRoot, RUNTIME_SOURCES, type RuntimeLanguage } from "../src/cli/runtime-sources.js";

const repoRoot = resolve(packageRoot, "..", "..");
const DOCUMENTS = ["README.md", "llms.txt"];
const languages = Object.keys(RUNTIME_SOURCES) as RuntimeLanguage[];

function clean(): void {
  for (const document of DOCUMENTS) {
    rmSync(join(packageRoot, document), { force: true });
  }
  for (const language of languages) {
    rmSync(join(packageRoot, RUNTIME_SOURCES[language].packagedDir), { recursive: true, force: true });
  }
}

function stage(): void {
  clean();
  // The build that follows writes dist/ anew. Without this, output of source
  // files that no longer exist would be published.
  rmSync(join(packageRoot, "dist"), { recursive: true, force: true });

  for (const document of DOCUMENTS) {
    copyFileSync(join(repoRoot, document), join(packageRoot, document));
  }
  for (const language of languages) {
    const { repoDir, packagedDir } = RUNTIME_SOURCES[language];
    const from = join(repoRoot, repoDir);
    const to = join(packageRoot, packagedDir);
    const files = listRuntimeFiles(language, from);
    if (files.length === 0) throw new Error(`No ${language} runtime files in ${from}`);
    mkdirSync(to);
    for (const file of files) copyFileSync(join(from, file), join(to, file));
  }
}

switch (process.argv[2]) {
  case "stage":
    stage();
    break;
  case "clean":
    clean();
    break;
  default:
    console.error("Usage: package-files.ts stage|clean");
    process.exitCode = 1;
}
