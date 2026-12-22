// ABOUTME: Prints the generated Go of every suite in the test corpus, as JSON for compile_batch.go
// ABOUTME: Usage: bun generate_suites.ts <tests dir>

import { generateGo } from "../../packages/binschema/src/generators/go.js";
import { generateCorpus } from "../../packages/binschema/src/test-runner/generate-corpus.js";

const suites = generateCorpus(process.argv[2]!, /(?:)/, generateGo)
  .map(({ name, code, code_error }) => ({ name, code, code_error }));
await Bun.write(Bun.stdout, JSON.stringify(suites));
