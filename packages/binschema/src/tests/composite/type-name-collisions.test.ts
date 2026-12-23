// ABOUTME: Type names that generated code is likely to use for something else.
// ABOUTME: Every one of them is a legal name in a schema, so every one must work.

import { defineTestSuite } from "../../schema/test-schema.js";

// Each type wraps a number. The message holds one of each, next to fields that need the
// standard types of the language: an array, an optional, a string and a union.
const suite = (name: string, description: string, typeNames: string[]) => {
  const [first, second] = typeNames;
  return defineTestSuite({
    name,
    description,
    schema: {
      config: { endianness: "big_endian" },
      types: {
        ...Object.fromEntries(typeNames.map((typeName) => [typeName, { sequence: [{ name: "number", type: "uint8" }] }])),
        "Colliding": {
          sequence: [
            ...typeNames.map((type, i) => ({ name: `value_${i}`, type })),
            { name: "count", type: "uint8", computed: { type: "count_of", target: "list" } },
            { name: "list", type: "array", kind: "field_referenced", length_field: "count", items: { type: first } },
            { name: "extra", type: "optional", value_type: second },
            { name: "word", type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
            {
              name: "either",
              type: "discriminated_union",
              discriminator: { peek: "uint8" },
              variants: [{ when: "value < 10", type: first }, { when: "value >= 10", type: second }],
            },
          ] as any[],
        },
      },
    },
    test_type: "Colliding",
    test_cases: [
      {
        description: "One of each",
        value: {
          ...Object.fromEntries(typeNames.map((_, i) => [`value_${i}`, { number: i + 1 }])),
          list: [{ number: 7 }, { number: 8 }],
          extra: { number: 9 },
          word: "hi",
          either: { type: second, value: { number: 10 } },
        },
        decoded_value: {
          ...Object.fromEntries(typeNames.map((_, i) => [`value_${i}`, { number: i + 1 }])),
          count: 2,
          list: [{ number: 7 }, { number: 8 }],
          extra: { number: 9 },
          word: "hi",
          either: { type: second, value: { number: 10 } },
        },
        bytes: [...typeNames.map((_, i) => i + 1), 2, 7, 8, 1, 9, 2, 0x68, 0x69, 10],
      },
    ],
  });
};

export const typeNamesRustTestSuite = suite(
  "type_names_rust",
  "Types named like those of the Rust prelude",
  ["Vec", "Option", "Result", "Box", "String", "Some", "None", "Ok", "Err", "From", "Into", "Default", "Clone",
    "PartialEq", "Iterator", "ToString", "HashMap", "Self"],
);

export const typeNamesScriptTestSuite = suite(
  "type_names_script",
  "Types named like the globals of TypeScript and Python",
  ["Array", "Uint8Array", "Map", "Set", "Object", "Number", "BigInt", "Boolean", "Symbol", "Math", "Error", "Buffer",
    "DataView", "Function", "Record", "Partial", "Any", "Exception"],
);

export const typeNamesRuntimeTestSuite = suite(
  "type_names_runtime",
  "Types named like those of the BinSchema runtimes",
  ["BitStream", "SeekableBitStream", "BitStreamEncoder", "BitStreamDecoder", "BinSchemaError", "ErrorCode", "EncodeContext",
    "EncodingContext", "Endianness", "BitOrder", "FieldValue", "FieldSize", "Decoded", "Encoder", "Decoder", "Input", "Output"],
);

export const typeNamesKindsTestSuite = defineTestSuite({
  name: "type_names_kinds",
  description: "Taken names on an enum, a string, an array, a union and a type with instances",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Error": { type: "enum", repr: "uint8", variants: { None: 0, Some: 1, Ok: 2 } },
      "Option": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "ascii" },
      "Vec": { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Result" } },
      "Result": { sequence: [{ name: "error", type: "Error" }] },
      "Box": { sequence: [{ name: "at", type: "uint8" }] },
      "Set": {
        type: "discriminated_union",
        discriminator: { peek: "uint8" },
        variants: [{ when: "value == 1", type: "Result" }, { when: "value == 9", type: "Box" }],
      },
      "Map": { sequence: [{ name: "at", type: "uint8" }], instances: [{ name: "target", type: "Result", position: "at" }] },
      "Message": {
        sequence: [
          { name: "error", type: "Error" },
          { name: "option", type: "Option" },
          { name: "vec", type: "Vec" },
          { name: "set", type: "Set" },
          { name: "map", type: "Map" },
        ],
        instances: [{ name: "first", type: "Result", position: 0 }],
      },
    },
  },
  test_type: "Message",
  test_cases: [
    {
      description: "One of each",
      value: {
        error: 2, option: "x", vec: [{ error: 1 }, { error: 0 }], set: { type: "Box", value: { at: 9 } },
        map: { at: 4, target: { error: 1 } }, first: { error: 2 },
      },
      bytes: [2, 1, 0x78, 2, 1, 0, 9, 4],
    },
  ],
});
