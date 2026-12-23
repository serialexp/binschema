// ABOUTME: Prints the generated Rust of every suite in the test corpus, as JSON for compile_batch.rs
// ABOUTME: Usage: bun generate_suites.ts <tests dir>

import { generateRust } from "../../packages/binschema/src/generators/rust.js";
import { TAKEN_TYPE_NAMES } from "../../packages/binschema/src/generators/rust-names.js";
import { generateCorpus } from "../../packages/binschema/src/test-runner/generate-corpus.js";

const suites = generateCorpus(process.argv[2]!, /(?:)/, generateRust)
  .map(({ name, code, code_error }) => ({ name, code, code_error }));
await Bun.write(Bun.stdout, JSON.stringify({ suites, taken_type_names: [...TAKEN_TYPE_NAMES] }));
