#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { basename, resolve, join, dirname, relative } from "path";
import { spawn } from "child_process";
import JSON5 from "json5";
import {
  parseCLICommand,
  formatHelp,
  DocsBuildCommand,
  DocsServeCommand,
  GenerateCommand,
  HelpCommand,
  LlmCommand,
  ValidateCommand,
} from "./command-parser.js";
import type { BinarySchema } from "../schema/binary-schema.js";
import { transformProtocolToBinary } from "../schema/protocol-to-binary.js";
import { protocolOfSchema } from "../schema/protocol-schema.js";
import { copyRuntimeFile, vendoredRuntimeBanner } from "./vendored-runtime.js";
import { findRepoRoot, listRuntimeFiles, packageRoot, runtimeDir } from "./runtime-sources.js";

async function main() {
  const argv = process.argv.slice(2);
  const result = parseCLICommand(argv);

  if (!result.ok) {
    console.error(`Error: ${result.error.message}`);
    if (result.error.details) {
      console.error(result.error.details);
    }
    process.exitCode = 1;
    return;
  }

  const command = result.command;

  switch (command.type) {
    case "help":
      await handleHelp(command);
      break;
    case "docs":
      if (command.mode === "build") {
        await handleDocsBuild(command);
      } else {
        await handleDocsServe(command);
      }
      break;
    case "generate":
      await handleGenerate(command);
      break;
    case "validate":
      await handleValidate(command);
      break;
    case "llm":
      await handleLlm();
      break;
    default:
      // Exhaustiveness guard
      const neverCommand: never = command;
      throw new Error(`Unhandled command: ${JSON.stringify(neverCommand)}`);
  }
}

async function handleHelp(command: HelpCommand): Promise<void> {
  console.log(formatHelp(command.path));
}

async function handleLlm(): Promise<void> {
  console.log(readFileSync(join(findRepoRoot() ?? packageRoot, "llms.txt"), "utf-8"));
}

async function handleValidate(command: ValidateCommand): Promise<void> {
  console.log(`Validating schema: ${command.schemaPath}`);

  try {
    if (!(await loadValidSchema(command.schemaPath))) return;
    console.log("✓ Schema is valid");
  } catch (error) {
    console.error("Failed to validate schema:");
    if (error instanceof Error) {
      console.error(error.message);
    } else {
      console.error(String(error));
    }
    process.exitCode = 1;
  }
}

async function handleDocsBuild(command: DocsBuildCommand): Promise<void> {
  console.log(`Building documentation for schema: ${command.schemaPath}`);
  console.log(`→ Output: ${command.outputPath}`);

  try {
    const schema = await loadValidSchema(command.schemaPath);
    if (!schema) return;

    // Extract binary schema (always present)
    const binarySchema = {
      meta: schema.meta,
      config: schema.config,
      types: schema.types,
    };

    const { generateHTML } = await import("../generators/html.js");

    // Extract protocol schema if present
    const protocolSchema = schema.protocol ? protocolOfSchema(schema, basename(command.schemaPath)) : undefined;

    const html = generateHTML(binarySchema, protocolSchema);

    const outputPath = resolve(process.cwd(), command.outputPath!);
    writeFileSync(outputPath, html, "utf-8");

    console.log(`✓ Documentation generated successfully → ${outputPath}`);
  } catch (error) {
    console.error("Failed to generate documentation:");
    if (error instanceof Error) {
      console.error(error.message);
      if (error.stack) {
        console.error(error.stack);
      }
    } else {
      console.error(String(error));
    }
    process.exitCode = 1;
  }
}

async function handleDocsServe(command: DocsServeCommand): Promise<void> {
  console.log(`Serving documentation for schema: ${command.schemaPath}`);
  console.log(`→ Port: ${command.port}`);
  console.log(`→ Watch mode: ${command.watch ? "enabled" : "disabled"}`);
  if (command.outputPath) {
    console.log(`→ Initial output path: ${command.outputPath}`);
  }
  if (command.open) {
    console.log("→ Browser auto-open requested");
  }
  console.log("TODO: start dev server and file watcher");
}

async function handleGenerate(command: GenerateCommand): Promise<void> {
  if (command.watch) {
    console.warn("Watch mode for code generation is not implemented yet; proceeding with a single build.");
  }

  let schema = await loadValidSchema(command.schemaPath);
  if (!schema) return;

  // If schema has a protocol section, transform it into binary types (Frame + MessageCode)
  if (schema.protocol) {
    schema = transformProtocolToBinary(schema, {
      combinedTypeName: schema.protocol.frame_type_name,
      messageCodeTypeName: schema.protocol.message_code_type_name,
    });
  }

  const absoluteOut = resolve(process.cwd(), command.outputDir);

  // Validate that --out is not an existing file (it must be a directory)
  if (existsSync(absoluteOut) && !statSync(absoluteOut).isDirectory()) {
    console.error(`Error: --out path is a file, not a directory: ${absoluteOut}`);
    console.error("The generate command writes to a directory. Use --out <dir> to specify an output directory.");
    process.exitCode = 1;
    return;
  }

  mkdirSync(absoluteOut, { recursive: true });

  switch (command.language) {
    case "go": {
      const typeName = resolveTypeName(schema);
      if (!typeName) {
        throw new Error("Schema does not define any types; cannot generate Go code.");
      }
      await runGoGenerator({
        schema,
        typeName,
        outputDir: absoluteOut,
      });
      console.log(`Generated Go sources → ${join(absoluteOut, "generated.go")}`);
      break;
    }
    case "ts": {
      const { generateTypeScript } = await import("../generators/typescript.js");
      const code = generateTypeScript(schema, { debug: command.debug });
      const outputPath = join(absoluteOut, "generated.ts");
      writeFileSync(outputPath, code, "utf-8");

      // Copy runtime dependencies. errors.ts is imported
      // unconditionally by the generated code (and by bit-stream.ts itself), so
      // it must always travel with the output.
      const runtimeFiles = [
        "bit-stream.ts",
        "seekable-bit-stream.ts",
        "binary-reader.ts",
        // node-file.ts is node-only (imports `node:fs`) but is NOT imported by
        // generated.ts, so it stays off the browser bundle's import graph. It
        // ships so Node consumers can `import './node-file.js'` for file-path
        // reads (openFileSync / seekableDecoderFromFile).
        "node-file.ts",
        "crc32.ts",
        "errors.ts",
        // The operators of schema expressions (__bs_*). Imported by generated
        // code only when it uses one, but copied unconditionally so the import
        // always resolves when present.
        "expr-helpers.ts",
        // What array selectors and ../ positions look up, copied for the same reason
        "encode-context.ts",
      ];
      // The codec registry (and its vendored fflate source) is only needed when
      // the schema actually uses a `compressed` region — the generated code
      // imports `./codecs.js` conditionally.
      const { schemaUsesCompression } = await import("../generators/typescript/compressed-support.js");
      if (schemaUsesCompression(schema)) {
        runtimeFiles.push("codecs.ts", "fflate.js", "fflate.d.ts");
      }
      const runtimeSrcDir = runtimeDir("ts");
      for (const file of runtimeFiles) {
        copyRuntimeFile(
          join(runtimeSrcDir, file),
          join(absoluteOut, file),
          "packages/binschema/src/runtime/",
        );
      }

      console.log(`Generated TypeScript sources → ${outputPath}`);
      console.log(`Copied runtime dependencies → ${absoluteOut}/`);
      break;
    }
    case "rust": {
      const typeName = resolveTypeName(schema);
      if (!typeName) {
        throw new Error("Schema does not define any types; cannot generate Rust code.");
      }
      await runRustGenerator({
        schema,
        typeName,
        outputDir: absoluteOut,
      });
      console.log(`Generated Rust sources → ${join(absoluteOut, "src", "generated.rs")}`);
      break;
    }
    case "python": {
      const typeName = resolveTypeName(schema);
      if (!typeName) {
        throw new Error("Schema does not define any types; cannot generate Python code.");
      }
      await runPythonGenerator({
        schema,
        typeName,
        outputDir: absoluteOut,
      });
      console.log(`Generated Python sources → ${join(absoluteOut, "generated.py")}`);
      break;
    }
    case "zig": {
      const typeName = resolveTypeName(schema);
      if (!typeName) {
        throw new Error("Schema does not define any types; cannot generate Zig code.");
      }
      await runZigGenerator({
        schema,
        typeName,
        outputDir: absoluteOut,
      });
      console.log(`Generated Zig sources → ${join(absoluteOut, "generated.zig")}`);
      break;
    }
    default:
      console.error(`Unsupported language: ${command.language}`);
      process.exitCode = 1;
  }
}

function loadSchema(schemaPath: string): BinarySchema {
  const absolute = resolve(process.cwd(), schemaPath);
  const raw = readFileSync(absolute, "utf-8");
  return JSON5.parse(raw) as BinarySchema;
}

/**
 * Load a schema and check its structure (Zod) and its meaning (validator).
 * Reports what is wrong, sets the exit code and returns undefined if it cannot be used.
 */
async function loadValidSchema(schemaPath: string): Promise<BinarySchema | undefined> {
  const { BinarySchemaSchema } = await import("../schema/binary-schema.js");
  const { describeSchemaIssues } = await import("../schema/schema-issues.js");
  const { validateSchema, formatValidationErrors } = await import("../schema/validator.js");

  let raw: BinarySchema;
  try {
    raw = loadSchema(schemaPath);
  } catch (error) {
    console.error("Schema parse error:");
    console.error(`  ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return undefined;
  }

  const parsed = BinarySchemaSchema.safeParse(raw);
  if (!parsed.success) {
    console.error("Schema parse error:");
    for (const line of describeSchemaIssues(parsed.error)) {
      console.error(`  ${line}`);
    }
    process.exitCode = 1;
    return undefined;
  }

  const validation = validateSchema(parsed.data);
  if (!validation.valid) {
    console.error("Schema validation failed:");
    console.error(formatValidationErrors(validation));
    process.exitCode = 1;
    return undefined;
  }
  return parsed.data;
}

function resolveTypeName(schema: BinarySchema): string | undefined {
  // Skip generic-template definitions (e.g. "Optional<T>") — they're not
  // concrete types, the generators monomorphize them at reference sites.
  const names = Object.keys(schema.types ?? {}).filter((n) => !/<T>$/.test(n));
  return names.length > 0 ? names.sort()[0] : undefined;
}

/**
 * Walk up from a directory to find a go.mod file.
 * Returns the module name and the directory containing go.mod.
 */
function findGoModule(startDir: string): { moduleName: string; moduleDir: string } | null {
  let dir = resolve(startDir);
  while (true) {
    const goModPath = join(dir, "go.mod");
    if (existsSync(goModPath)) {
      const content = readFileSync(goModPath, "utf-8");
      const match = content.match(/^module\s+(\S+)/m);
      if (match) {
        return { moduleName: match[1], moduleDir: dir };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break; // filesystem root
    dir = parent;
  }
  return null;
}

async function runGoGenerator(opts: { schema: BinarySchema; typeName: string; outputDir: string }): Promise<void> {
  mkdirSync(opts.outputDir, { recursive: true });

  // Copy runtime files to outputDir/runtime/
  const runtimeSrcDir = runtimeDir("go");

  const runtimeDestDir = join(opts.outputDir, "runtime");
  mkdirSync(runtimeDestDir, { recursive: true });

  for (const file of listRuntimeFiles("go", runtimeSrcDir)) {
    copyRuntimeFile(join(runtimeSrcDir, file), join(runtimeDestDir, file), "go/runtime/");
  }

  // Determine the runtime import path
  let runtimeImport: string;
  const goMod = findGoModule(opts.outputDir);
  if (goMod) {
    // Compute import path from go.mod module + relative path to runtime dir
    const relPath = relative(goMod.moduleDir, runtimeDestDir);
    runtimeImport = goMod.moduleName + "/" + relPath.split("\\").join("/");
  } else {
    // No go.mod found - use a sensible default that works with the copied runtime
    runtimeImport = "github.com/serialexp/binschema/runtime";
    console.warn(
      "Warning: No go.mod found in output directory or its parents. " +
      "The generated import path may need adjustment. " +
      "Runtime files have been copied to: " + runtimeDestDir
    );
  }

  const { generateGo } = await import("../generators/go.js");
  const result = generateGo(opts.schema, opts.typeName, { runtimeImport });

  const outputPath = join(opts.outputDir, "generated.go");
  writeFileSync(outputPath, result.code);

  console.log(`Copied Go runtime files → ${runtimeDestDir}/`);
}

async function runRustGenerator(opts: { schema: BinarySchema; typeName: string; outputDir: string }): Promise<void> {
  mkdirSync(opts.outputDir, { recursive: true });

  // Copy runtime files to outputDir/binschema_runtime/ as a local crate
  const runtimeSrcDir = runtimeDir("rust");

  const runtimeCrateDir = join(opts.outputDir, "binschema_runtime");
  const runtimeCrateSrcDir = join(runtimeCrateDir, "src");
  mkdirSync(runtimeCrateSrcDir, { recursive: true });

  // Copy the runtime source files; lib.rs is rewritten below
  for (const file of listRuntimeFiles("rust", runtimeSrcDir)) {
    if (file === "lib.rs") continue;
    copyRuntimeFile(join(runtimeSrcDir, file), join(runtimeCrateSrcDir, file), "rust/src/");
  }

  // Write a lib.rs that excludes test_schema module
  const libRsContent = readFileSync(join(runtimeSrcDir, "lib.rs"), "utf-8");
  const strippedLibRs = libRsContent
    .replace(/pub mod test_schema;\n?/, "")
    .replace(/pub use test_schema[^\n]*\n?/g, "");
  writeFileSync(
    join(runtimeCrateSrcDir, "lib.rs"),
    vendoredRuntimeBanner("rust/src/") + strippedLibRs,
    "utf-8",
  );

  // Write Cargo.toml for the runtime crate. flate2 backs the built-in
  // deflate/gzip codecs used by `compressed` regions.
  const runtimeCargoToml = `[package]
name = "binschema-runtime"
version = "0.1.0"
edition = "2021"

[dependencies]
flate2 = "1.0"

[lib]
name = "binschema_runtime"
path = "src/lib.rs"
`;
  writeFileSync(join(runtimeCrateDir, "Cargo.toml"), runtimeCargoToml, "utf-8");

  // Generate the code
  const { generateRust } = await import("../generators/rust.js");
  const result = generateRust(opts.schema, opts.typeName);

  // Write generated code into src/
  const srcDir = join(opts.outputDir, "src");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, "generated.rs"), result.code, "utf-8");

  // Write a lib.rs that re-exports the generated module
  writeFileSync(join(srcDir, "lib.rs"), `pub mod generated;\n`, "utf-8");

  // Write Cargo.toml for the user's crate if one doesn't exist
  const userCargoPath = join(opts.outputDir, "Cargo.toml");
  if (!existsSync(userCargoPath)) {
    const userCargoToml = `[package]
name = "binschema-generated"
version = "0.1.0"
edition = "2021"

[dependencies]
binschema-runtime = { path = "binschema_runtime" }

[lib]
path = "src/lib.rs"
`;
    writeFileSync(userCargoPath, userCargoToml, "utf-8");
    console.log(`Generated Cargo.toml → ${userCargoPath}`);
  }

  console.log(`Copied Rust runtime crate → ${runtimeCrateDir}/`);
}

async function runPythonGenerator(opts: { schema: BinarySchema; typeName: string; outputDir: string }): Promise<void> {
  mkdirSync(opts.outputDir, { recursive: true });

  // Copy runtime files to outputDir/binschema_runtime/
  const runtimeSrcDir = runtimeDir("python");

  const runtimeDestDir = join(opts.outputDir, "binschema_runtime");
  mkdirSync(runtimeDestDir, { recursive: true });

  for (const file of listRuntimeFiles("python", runtimeSrcDir)) {
    copyRuntimeFile(join(runtimeSrcDir, file), join(runtimeDestDir, file), "python/runtime/", "#");
  }

  const { generatePython } = await import("../generators/python.js");
  const result = generatePython(opts.schema, opts.typeName);

  const outputPath = join(opts.outputDir, "generated.py");
  writeFileSync(outputPath, result.code);

  console.log(`Copied Python runtime files → ${runtimeDestDir}/`);
}

async function runZigGenerator(opts: { schema: BinarySchema; typeName: string; outputDir: string }): Promise<void> {
  mkdirSync(opts.outputDir, { recursive: true });

  // Copy runtime files to outputDir/binschema/ — the generated code imports the
  // "binschema" module (root file binschema.zig); the consumer's build.zig wires
  // that module to <out>/binschema/binschema.zig.
  const runtimeSrcDir = runtimeDir("zig");

  const runtimeDestDir = join(opts.outputDir, "binschema");
  mkdirSync(runtimeDestDir, { recursive: true });

  for (const file of listRuntimeFiles("zig", runtimeSrcDir)) {
    copyRuntimeFile(join(runtimeSrcDir, file), join(runtimeDestDir, file), "zig/runtime/");
  }

  const { generateZig } = await import("../generators/zig/index.js");
  const result = generateZig(opts.schema, opts.typeName);

  const outputPath = join(opts.outputDir, "generated.zig");
  writeFileSync(outputPath, result.code);

  console.log(`Copied Zig runtime files → ${runtimeDestDir}/`);
}

function execCommand(cmd: string, args: string[], options: { cwd: string }): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      stdio: "inherit",
    });

    child.on("exit", (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        reject(new Error(`${cmd} ${args.join(" ")} exited with code ${code}`));
      }
    });
    child.on("error", reject);
  });
}

main().catch((error) => {
  console.error("Unexpected error:", error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
