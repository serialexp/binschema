// ABOUTME: Writes binschema.schema.json, which gives editors completion and checks for schema files
// ABOUTME: Run with `just json-schema` after a change to the Zod schema

import { writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { binarySchemaToJsonSchema } from "./schema/json-schema.js";

const outputPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../binschema.schema.json");
writeFileSync(outputPath, `${JSON.stringify(binarySchemaToJsonSchema(), null, 2)}\n`);
console.log(`Wrote ${outputPath}`);
