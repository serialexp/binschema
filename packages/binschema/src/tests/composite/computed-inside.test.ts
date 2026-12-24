/**
 * A struct without computed fields of its own that holds values which do have them, in
 * every way a field can hold a value.
 *
 * The length is up to the encoder wherever the value is. A caller that supplies one gets an
 * error, and in Rust the types for encoding have no field to put it in.
 */

import { defineTestSuite } from "../../schema/test-schema.js";
import { generateRust } from "../../generators/rust.js";
import { runChecks } from "../../test-runner/checks.js";

const BLOB = {
  sequence: [
    { name: "size", type: "uint8", computed: { type: "length_of", target: "data" } },
    { name: "data", type: "array", kind: "field_referenced", length_field: "size", items: { type: "uint8" } },
  ],
};

const UNION_TYPES = {
  Tagged: { sequence: [{ name: "tag", type: "uint8", const: 1 }, ...BLOB.sequence] },
  Plain: { sequence: [{ name: "tag", type: "uint8", const: 2 }, { name: "n", type: "uint8" }] },
};

const UNION = {
  type: "discriminated_union",
  discriminator: { peek: "uint8" },
  variants: [{ type: "Tagged", when: "value == 1" }, { type: "Plain", when: "value == 2" }],
};

const SCHEMA: any = {
  config: { endianness: "big_endian" },
  types: {
    Blob: BLOB,
    ...UNION_TYPES,
    Wrapped: { type: "Blob" },
    Blobs: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Blob" } },
    Either: UNION,
    Message: {
      sequence: [
        { name: "one", type: "Blob" },
        { name: "alias", type: "Wrapped" },
        { name: "many", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Blob" } },
        { name: "maybe", type: "optional", value_type: "Blob" },
        { name: "flag", type: "uint8" },
        { name: "when", type: "Blob", conditional: "flag == 1" },
        { name: "either", type: "Either" },
        { name: "inline", ...UNION },
        { name: "pick", type: "choice", choices: [{ type: "Tagged" }, { type: "Plain" }] },
        { name: "list", type: "Blobs" },
        { name: "rows", type: "array", kind: "length_prefixed", length_type: "uint8", items: UNION },
      ],
    },
  },
};

const blob = (...data: number[]) => ({ data });
const sized = (...data: number[]) => ({ size: data.length, data });

const INPUT = {
  one: blob(1, 2),
  alias: blob(3),
  many: [blob(), blob(4)],
  maybe: blob(5),
  flag: 1,
  when: blob(6),
  either: { type: "Tagged", value: blob(7) },
  inline: { type: "Plain", value: { n: 8 } },
  pick: { type: "Tagged", ...blob(9) },
  list: [blob(10)],
  rows: [{ type: "Tagged", value: blob() }, { type: "Plain", value: { n: 11 } }],
};

const refused = (place: string, supplied: object) => ({
  description: `A length supplied ${place}`,
  value: { ...INPUT, ...supplied },
  should_error_on_encode: true,
  error_code: "INVALID_VALUE" as const,
  error_message: "Field 'size' is computed and cannot be set manually",
});

export const computedInsideTestSuite = defineTestSuite({
  name: "computed_inside_every_shape",
  description: "Computed fields inside the fields of a struct that has none itself",
  schema: SCHEMA,
  test_type: "Message",
  test_cases: [
    {
      description: "All values there",
      value: INPUT,
      decoded_value: {
        one: sized(1, 2),
        alias: sized(3),
        many: [sized(), sized(4)],
        maybe: sized(5),
        flag: 1,
        when: sized(6),
        either: { type: "Tagged", value: { tag: 1, ...sized(7) } },
        inline: { type: "Plain", value: { tag: 2, n: 8 } },
        pick: { type: "Tagged", tag: 1, ...sized(9) },
        list: [sized(10)],
        rows: [{ type: "Tagged", value: { tag: 1, ...sized() } }, { type: "Plain", value: { tag: 2, n: 11 } }],
      },
      bytes: [
        2, 1, 2, // one
        1, 3, // alias
        2, 0, 1, 4, // many
        1, 1, 5, // maybe
        1, // flag
        1, 6, // when
        1, 1, 7, // either
        2, 8, // inline
        1, 1, 9, // pick
        1, 1, 10, // list
        2, 1, 0, 2, 11, // rows
      ],
    },
    refused("in a struct", { one: sized(1, 2) }),
    refused("in an alias of a struct", { alias: sized(3) }),
    refused("in an array item", { many: [blob(), sized(4)] }),
    refused("in an optional", { maybe: sized(5) }),
    refused("in a conditional field", { when: sized(6) }),
    refused("in a named union", { either: { type: "Tagged", value: sized(7) } }),
    refused("in an inline union", { inline: { type: "Tagged", value: sized(8) } }),
    refused("in a choice", { pick: { type: "Tagged", ...sized(9) } }),
    refused("in an array with a name", { list: [sized(10)] }),
    refused("in an array of unions", { rows: [{ type: "Tagged", value: sized() }] }),
  ],
});

/** The type with the computed field is reached through a type that holds itself. */
export const computedInsideRecursiveTestSuite = defineTestSuite({
  name: "computed_inside_recursive",
  description: "Computed fields inside a struct that holds itself",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      Blob: BLOB,
      Tree: {
        sequence: [
          { name: "next", type: "optional", value_type: "Tree" },
          { name: "branches", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Tree" } },
          { name: "leaf", type: "Blob" },
        ],
      },
    },
  } as any,
  test_type: "Tree",
  test_cases: [
    {
      description: "Three levels",
      value: {
        next: { branches: [], leaf: blob(1) },
        branches: [{ branches: [{ branches: [], leaf: blob() }], leaf: blob(2, 3) }],
        leaf: blob(4),
      },
      decoded_value: {
        next: { branches: [], leaf: sized(1) },
        branches: [{ branches: [{ branches: [], leaf: sized() }], leaf: sized(2, 3) }],
        leaf: sized(4),
      },
      bytes: [
        1, 0, 0, 1, 1, // next
        1, // branches
        0, 1, 0, 0, 0, 2, 2, 3,
        1, 4, // leaf
      ],
    },
    {
      description: "A length supplied two levels down",
      value: { branches: [{ branches: [], leaf: sized(2) }], leaf: blob(4) },
      should_error_on_encode: true,
      error_code: "INVALID_VALUE",
      error_message: "Field 'size' is computed and cannot be set manually",
    },
  ],
});

/** What every struct and enum of the generated code holds, by name. */
function members(code: string): Map<string, string> {
  return new Map([...code.matchAll(/^pub (?:struct|enum) (\w+) ?[{(]([\s\S]*?)[})];?$/gm)].map((found) => [found[1], found[2]]));
}

/**
 * The types for encoding have no computed field at any depth, so that supplying one does not
 * compile. The corpus can't show that: its harness leaves such cases out for Rust.
 */
export function runRustComputedInsideTests() {
  const code = generateRust({
    ...SCHEMA,
    types: {
      ...SCHEMA.types,
      Number: { sequence: [{ name: "n", type: "uint8" }] },
      Located: { sequence: [{ name: "at", type: "uint8" }], instances: [{ name: "found", type: "Number", position: "at" }] },
      Pointer: { type: "back_reference", storage: "uint16", offset_mask: "0x3FFF", offset_from: "message_start", endianness: "big_endian", target_type: "Blob" },
      Outer: {
        sequence: [
          { name: "message", type: "Message" },
          { name: "pointer", type: "Pointer" },
          { name: "packed", type: "compressed", codec: "deflate", value_type: "Blob" },
          { name: "number", type: "Number" },
          { name: "located", type: "Located" },
        ],
      },
    },
  }, "Outer").code;
  const types = members(code);
  const forEncoding = [...types].filter(([name]) => name.endsWith("Input"));
  const variantsOf = (name: string) => ["", "Input", "Output"].map((suffix) => name + suffix).filter((found) => types.has(found));

  return runChecks([
    ...["Blob", "Wrapped", "Blobs", "Either", "Message", "MessageInline", "MessagePick", "MessageRows", "Pointer", "Located", "Outer"].map((name) => ({
      name: `${name} has a type for encoding and one for decoding`,
      actual: () => variantsOf(name),
      expected: [`${name}Input`, `${name}Output`],
    })),
    {
      name: "A type without any computed or const field below it is the same for both",
      actual: () => variantsOf("Number"),
      expected: ["Number"],
    },
    {
      name: "No type for encoding holds one for decoding",
      actual: () => forEncoding.filter(([, held]) => /Output\b|\b(Blob|Tagged|Plain|Either|Blobs|Wrapped)\b(?!\()/.test(held)),
      expected: [],
    },
    {
      name: "No type for encoding has the computed field, or one that is read from a position",
      actual: () => forEncoding.filter(([, held]) => /\b(size|found):/.test(held)),
      expected: [],
    },
  ], ({ actual }) => actual());
}
