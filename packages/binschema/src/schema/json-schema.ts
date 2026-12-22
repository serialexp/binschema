// ABOUTME: Derives the JSON Schema for editors from the Zod schema that the tools check files with
// ABOUTME: binschema.schema.json at the root of the repository is its output: `just json-schema`

import { z } from "zod";
import { BinarySchemaSchema } from "./binary-schema.js";

/** Metadata of the type reference on the website, which JSON Schema has no use for. */
const REFERENCE_ONLY = ["title", "use_for", "wire_format", "code_generation", "notes", "examples", "examples_values", "see_also", "since", "deprecated"];

/**
 * Whatever this accepts or rejects, `BinarySchemaSchema` does too, except for
 * what JSON Schema cannot say: the transformations and refinements in code.
 */
export function binarySchemaToJsonSchema(): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(BinarySchemaSchema, {
    target: "draft-7",
    io: "input",
    reused: "ref",
    override({ jsonSchema }) {
      for (const key of REFERENCE_ONLY) delete (jsonSchema as Record<string, unknown>)[key];
    },
  });
  return {
    $schema,
    $id: "https://binschema.net/schema.json",
    title: "BinSchema",
    description: "Definition of a binary format, from which BinSchema generates encoders and decoders for TypeScript, Go, Rust, Python and Zig.",
    ...rest,
  };
}
