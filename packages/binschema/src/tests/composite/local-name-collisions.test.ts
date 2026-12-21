// ABOUTME: Field names that generated code is likely to want for its own variables.
// ABOUTME: Every one of them is a legal name in a schema, so every one must work.

import { defineTestSuite } from "../../schema/test-schema.js";

const uint8Fields = (names: string[]): any[] => names.map((name) => ({ name, type: "uint8" }));

// Each list is followed by a counted array and a string, so that the generated
// code still needs its own variables, imports and builtins after the fields.
const suite = (name: string, description: string, names: string[]) => {
  const values = Object.fromEntries(names.map((n, i) => [n, i + 1]));
  return defineTestSuite({
    name,
    description,
    schema: {
      config: { endianness: "big_endian" },
      types: {
        "Colliding": {
          sequence: [
            ...uint8Fields(names),
            { name: "how_many", type: "uint8" },
            { name: "numbers", type: "array", kind: "field_referenced", length_field: "how_many", items: { type: "uint16" } },
            { name: "word", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
            { name: "extra", type: "optional", value_type: "uint8" },
          ],
        },
      },
    },
    test_type: "Colliding",
    test_cases: [
      {
        description: "All fields set",
        value: { ...values, how_many: 2, numbers: [0x0102, 0x0304], word: "hi", extra: 9 },
        bytes: [...names.map((_, i) => i + 1), 2, 1, 2, 3, 4, 2, 0x68, 0x69, 1, 9],
      },
    ],
  });
};

export const localNamesCodecTestSuite = suite(
  "local_names_codec",
  "Fields named like the variables of an encoder or decoder",
  ["result", "decoder", "encoder", "err", "ctx", "context", "stream", "reader", "writer", "buffer", "bytes",
    "input", "output", "out", "root", "parent", "item", "items", "i", "n", "start", "end", "pos", "offset"],
);

export const localNamesBuiltinsTestSuite = suite(
  "local_names_builtins",
  "Fields named like builtin functions and constants",
  ["len", "append", "make", "cap", "copy", "new", "nil", "none", "null", "true", "false", "error", "iota",
    "print", "min", "max", "sum", "range", "list", "dict", "object", "map", "set", "undefined"],
);

export const localNamesTypesTestSuite = suite(
  "local_names_types",
  "Fields named like types and imported packages",
  ["string", "int", "byte", "bool", "uint8", "uint16", "uint32", "u8", "u16", "usize", "vec", "option", "ok",
    "some", "fmt", "runtime", "reflect", "std", "allocator", "struct", "self", "this", "type", "value"],
);
