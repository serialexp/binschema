// ABOUTME: Tests what a schema file may contain, for the Zod schema and for binschema.schema.json
// ABOUTME: The JSON Schema is generated from the Zod schema, so both must accept and reject the same

import Ajv from "ajv";
import { existsSync, readFileSync, readdirSync } from "fs";
import JSON5 from "json5";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { BinarySchemaSchema } from "../../schema/binary-schema.js";
import { binarySchemaToJsonSchema } from "../../schema/json-schema.js";
import { describeSchemaIssues } from "../../schema/schema-issues.js";

interface TestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

const withTypes = (types: Record<string, unknown>) => ({ config: { endianness: "big_endian" }, types });
const withField = (field: Record<string, unknown>) => withTypes({ "Test": { sequence: [{ name: "field", ...field }] } });

const accepted: Record<string, unknown> = {
  "no config": { types: { "Test": { sequence: [] } } },
  "a $schema property": { $schema: "./binschema.schema.json", ...withField({ type: "uint8" }) },
  "uint16 with endianness": withField({ type: "uint16", endianness: "little_endian" }),
  "uint64": withField({ type: "uint64" }),
  "int8": withField({ type: "int8" }),
  "float64": withField({ type: "float64" }),
  "bool": withField({ type: "bool" }),
  "bit": withField({ type: "bit", size: 4 }),
  "conditional bit": withField({ type: "bit", size: 4, conditional: "flags == 1" }),
  "string": withField({ type: "string", kind: "null_terminated" }),
  "conditional string": withField({ type: "string", kind: "null_terminated", conditional: "flags == 1" }),
  "bytes": withField({ type: "bytes", kind: "length_prefixed", length_type: "varlength", length_encoding: "leb128_canonical" }),
  "fixed array": withField({ type: "array", items: { type: "uint8" }, kind: "fixed", length: 10 }),
  "packed array": withField({
    type: "array", items: { type: "varlength", encoding: "zigzag" }, kind: "packed_count", element_type_tag: 5, transform: "delta",
  }),
  "varlength": withField({ type: "varlength", encoding: "leb128_signed" }),
  "optional": withField({ type: "optional", value_type: "uint8" }),
  "padding": withField({ type: "padding", align_to: 4 }),
  "compressed": withField({ type: "compressed", codec: "deflate", size_type: "uint32", length_type: "uint32", value_type: "Payload" }),
  "choice": withField({ type: "choice", choices: [{ type: "A" }, { type: "B" }], conditional: "flags == 1" }),
  "count_of": withField({ type: "uint8", computed: { type: "count_of", target: "items" } }),
  "field_id_delta": withField({ type: "uint8", computed: { type: "field_id_delta", id: 3 } }),
  "count_of with a named type": withField({ type: "Count", computed: { type: "count_of", target: "items" } }),
  "type reference with documentation": withField({ type: "Other", variants: ["A", "B"], notes: ["One of two"], description: "x" }),
  "generic type": withTypes({ "Optional<T>": { sequence: [{ name: "value", type: "T" }] } }),
  "notes on every kind of type": withTypes({
    "Struct": { notes: "one", sequence: [] },
    "Alias": { type: "uint8", notes: ["one", "two"] },
    "Color": { type: "enum", repr: "uint8", variants: { red: 0 }, notes: "one" },
  }),
};

/** Each with what the author is told. */
const rejected: Record<string, { schema: unknown; issues: string[] }> = {
  "no types": {
    schema: { config: { endianness: "big_endian" } },
    issues: ["types: Invalid input: expected record, received undefined"],
  },
  "unknown endianness": {
    schema: { config: { endianness: "invalid" }, types: {} },
    issues: ['config.endianness: Invalid option: expected one of "big_endian"|"little_endian"'],
  },
  "type name in lowercase": {
    schema: withTypes({ "test": { sequence: [] } }),
    issues: [
      "types.test: User-defined types must start with an uppercase letter (e.g., 'String', 'MyType'). "
        + "This prevents conflicts with built-in types like 'string', 'uint8', 'array', etc.",
    ],
  },
  "misspelled conditional": {
    schema: withField({ type: "uint8", conditonal: "flags == 1" }),
    issues: ['types.Test.sequence.0: Unrecognized key: "conditonal"'],
  },
  "missing size, next to a conditional": {
    schema: withField({ type: "bit", conditional: "flags == 1" }),
    issues: ["types.Test.sequence.0.size: Invalid input: expected number, received undefined"],
  },
  "impossible size, next to a conditional": {
    schema: withField({ type: "bit", size: 65, conditional: "flags == 1" }),
    issues: ["types.Test.sequence.0.size: Too big: expected number to be <=64"],
  },
  "endianness on a type without one": {
    schema: withField({ type: "uint8", endianness: "big_endian" }),
    issues: ['types.Test.sequence.0: Unrecognized key: "endianness"'],
  },
  "property of a computed field that is not there": {
    schema: withField({ type: "uint8", computed: { type: "count_of", taget: "items" } }),
    issues: ['types.Test.sequence.0.computed: Unrecognized key: "taget"'],
  },
  "unknown top level property": {
    schema: { ...withTypes({}), typs: {} },
    issues: ['(root): Unrecognized key: "typs"'],
  },
};

/** Told less precisely, since there is no telling which type was meant. */
const rejectedOnly: Record<string, unknown> = {
  "unknown field type": withField({ type: "invalid_type_xyz" }),
  "array of a bare name": withField({ type: "array", items: "uint8", kind: "fixed", length: 10 }),
  "optional without value_type": withField({ type: "optional", inner_type: "uint8" }),
};

export function runJsonSchemaValidationTests(): { passed: number; failed: number; checks: TestCheck[] } {
  const checks: TestCheck[] = [];
  const check = (description: string, passed: boolean, message?: () => string) =>
    checks.push(passed ? { description, passed } : { description, passed, message: message?.() });

  const generated = binarySchemaToJsonSchema();
  const path = join(root, "binschema.schema.json");
  check(
    "binschema.schema.json is what the Zod schema generates",
    existsSync(path) && readFileSync(path, "utf-8") === `${JSON.stringify(generated, null, 2)}\n`,
    () => "It is out of date: run `just json-schema`",
  );

  const ajv = new Ajv({ strict: false });
  const matchesJsonSchema = ajv.compile(generated);

  const accept = (name: string, schema: unknown) => {
    const parsed = BinarySchemaSchema.safeParse(schema);
    check(`Zod accepts ${name}`, parsed.success, () => describeSchemaIssues(parsed.error!).join("; "));
    check(`JSON Schema accepts ${name}`, matchesJsonSchema(schema), () => ajv.errorsText(matchesJsonSchema.errors));
  };
  const reject = (name: string, schema: unknown, issues?: string[]) => {
    const parsed = BinarySchemaSchema.safeParse(schema);
    const actual = parsed.success ? [] : describeSchemaIssues(parsed.error);
    check(
      `Zod rejects ${name}`,
      !parsed.success && (issues === undefined || JSON.stringify(actual) === JSON.stringify(issues)),
      () => `Expected ${JSON.stringify(issues ?? "any issue")}, got ${JSON.stringify(actual)}`,
    );
    check(`JSON Schema rejects ${name}`, !matchesJsonSchema(schema), () => "It accepts it");
  };

  for (const file of readdirSync(join(root, "examples")).filter((f) => /\.b?schema\.json$/.test(f))) {
    accept(`examples/${file}`, JSON5.parse(readFileSync(join(root, "examples", file), "utf-8")));
  }
  for (const [name, schema] of Object.entries(accepted)) accept(name, schema);
  for (const [name, { schema, issues }] of Object.entries(rejected)) reject(name, schema, issues);
  for (const [name, schema] of Object.entries(rejectedOnly)) reject(name, schema);

  const failed = checks.filter((c) => !c.passed).length;
  return { passed: checks.length - failed, failed, checks };
}
