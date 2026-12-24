/**
 * Packs both published packages, installs the tarballs in an empty project
 * outside the repository and checks that they work there:
 *
 *  - the package's main entry loads,
 *  - `binschema llm` prints the guide,
 *  - `binschema generate` writes, for every language, exactly what it writes
 *    when run from the repository, runtime files included,
 *  - the generated TypeScript round-trips a value.
 *
 *   just test-package
 *
 * The language suites compile and run the generated code; this only has to show
 * that the installed package produces the same code.
 */
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, relative, resolve } from "path";
import { packageRoot, RUNTIME_SOURCES } from "../src/cli/runtime-sources.js";

const extractorRoot = resolve(packageRoot, "..", "zod-metadata-extractor");

// `compressed` makes the TypeScript output need the codecs as well.
const SCHEMA = {
  config: { endianness: "big_endian" },
  types: {
    Packet: {
      sequence: [
        { name: "id", type: "uint16" },
        { name: "body", type: "compressed", codec: "deflate", size_type: "uint32", length_type: "uint32", value_type: "Body" },
      ],
    },
    Body: { sequence: [{ name: "values", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "uint16" } }] },
  },
};

function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} (in ${cwd}) exited with ${result.status}\n${result.stdout}${result.stderr}`);
  }
  return result.stdout;
}

/** Packs with pnpm, which the release uses and which fills in `workspace:*`. */
function pack(dir: string, destination: string): string {
  const before = new Set(readdirSync(destination));
  const args = ["pack", "--pack-destination", destination];
  if (Bun.which("pnpm")) run("pnpm", args, dir);
  else run("bun", ["x", "--bun", "pnpm@10", ...args], dir);
  const created = readdirSync(destination).filter((file) => file.endsWith(".tgz") && !before.has(file));
  if (created.length !== 1) throw new Error(`Expected one tarball from ${dir}, got: ${created.join(", ") || "none"}`);
  return join(destination, created[0]);
}

/** Every file under `dir`, as relative path → contents. */
function readTree(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(relative(dir, path), readFileSync(path, "utf-8"));
  }
  return files;
}

function assertSameTree(language: string, installedDir: string, repoDir: string): void {
  const installed = readTree(installedDir);
  const repo = readTree(repoDir);
  const differing = [...new Set([...installed.keys(), ...repo.keys()])]
    .filter((path) => installed.get(path) !== repo.get(path))
    .map((path) => (!installed.has(path) ? `${path} (missing)` : !repo.has(path) ? `${path} (extra)` : `${path} (different)`));
  if (repo.size === 0) throw new Error(`${language}: nothing was generated`);
  if (differing.length > 0) {
    throw new Error(`${language}: the installed package generates something else than the repository:\n  ${differing.join("\n  ")}`);
  }
  console.log(`✓ generate --language ${language}: ${repo.size} files, same as from the repository`);
}

const work = mkdtempSync(join(tmpdir(), "binschema-package-"));
try {
  const extractor = pack(extractorRoot, work);
  const binschema = pack(packageRoot, work);
  console.log("✓ packed");

  const project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), JSON.stringify({
    name: "binschema-package-smoke",
    private: true,
    type: "module",
    dependencies: { "@serialexp/binschema": `file:${binschema}`, "@serialexp/zod-metadata-extractor": `file:${extractor}` },
    // The version binschema asks for may not be released yet.
    overrides: { "@serialexp/zod-metadata-extractor": `file:${extractor}` },
  }));
  run("bun", ["install", "--no-save"], project);
  const installed = join(project, "node_modules", "@serialexp", "binschema");
  if (existsSync(join(installed, "src"))) throw new Error("The package contains src/, so it takes itself for the repository");
  console.log("✓ installed");

  // The command has a node shebang; Bun stands in where Node is not installed.
  const js = Bun.which("node") ?? "bun";
  writeFileSync(join(project, "main.js"), [
    'import * as binschema from "@serialexp/binschema";',
    'for (const name of ["generateTypeScript", "validateSchema", "BitStreamEncoder", "registerCodec"]) {',
    '  if (typeof binschema[name] !== "function") throw new Error(`binschema does not export ${name}`);',
    "}",
  ].join("\n"));
  run(js, ["main.js"], project);
  console.log("✓ main entry loads");

  const installedCli = join(installed, "dist", "cli", "index.js");
  const guide = readFileSync(resolve(packageRoot, "..", "..", "llms.txt"), "utf-8");
  if (run(js, [installedCli, "llm"], project).trimEnd() !== guide.trimEnd()) {
    throw new Error("`binschema llm` does not print llms.txt");
  }
  console.log("✓ binschema llm");

  const schemaPath = join(project, "schema.json");
  writeFileSync(schemaPath, JSON.stringify(SCHEMA));
  for (const language of Object.keys(RUNTIME_SOURCES)) {
    // The Go import path follows from the directory, so both runs write to a
    // directory of the same name.
    const outputs = ["installed", "repository"].map((from) => join(work, from, language));
    const command = ["generate", "--language", language, "--schema", schemaPath, "--out"];
    run(js, [installedCli, ...command, outputs[0]], project);
    run("bun", ["run", join(packageRoot, "src", "cli", "index.ts"), ...command, outputs[1]], packageRoot);
    assertSameTree(language, outputs[0], outputs[1]);
  }

  const roundTrip = join(work, "installed", "ts", "round-trip.ts");
  writeFileSync(roundTrip, [
    'import { PacketEncoder, PacketDecoder } from "./generated.js";',
    "const value = { id: 7, body: { values: [1, 2, 65535] } };",
    "const bytes = new PacketEncoder().encode(value);",
    "const decoded = new PacketDecoder(bytes).decode();",
    "if (!Bun.deepEquals(decoded, value)) throw new Error(`decoded ${JSON.stringify(decoded)}`);",
  ].join("\n"));
  run("bun", ["run", roundTrip], project);
  console.log("✓ generated TypeScript round-trips a value");
} finally {
  rmSync(work, { recursive: true, force: true });
}
