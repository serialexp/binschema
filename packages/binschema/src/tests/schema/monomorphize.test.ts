// ABOUTME: Tests which types the templates of a schema turn into
// ABOUTME: Nested arguments, names that are already taken, and templates without an end

import { monomorphizeTemplates } from "../../schema/monomorphize.js";
import { runChecks } from "../../test-runner/checks.js";

const field = (name: string, type: string) => ({ name, type });
const BOX = { "Box<T>": { description: "Box<T>", sequence: [field("T", "T")] } };
const selecting = (type: string) => ({
  sequence: [{ name: "at", type: "uint8", computed: { type: "position_of", target: `../items[first<${type}>]` } }],
});

/** The types that come out, or the error. */
function outcome(types: Record<string, any>): unknown {
  try {
    return monomorphizeTemplates({ config: {}, types } as any).types;
  } catch (error) {
    return (error as Error).message;
  }
}

export function runMonomorphizeTests() {
  const boxOf = (type: string) => ({ description: "Box<T>", sequence: [field("T", type)] });
  return runChecks(
    [
      {
        name: "Only names of types are replaced",
        types: { ...BOX, A: { sequence: [field("a", "Box<uint8>")] } },
        expected: { A: { sequence: [field("a", "BoxUint8")] }, BoxUint8: boxOf("uint8") },
      },
      {
        name: "A template as the argument of a template",
        types: { ...BOX, A: { type: "Box<Box<uint8>>" } },
        expected: { A: { type: "BoxBoxUint8" }, BoxBoxUint8: boxOf("BoxUint8"), BoxUint8: boxOf("uint8") },
      },
      {
        name: "A template that uses another with its own argument",
        types: { ...BOX, "Crate<T>": { type: "optional", value_type: "Box<T>" }, A: { type: "Crate<uint8>" } },
        expected: { A: { type: "CrateUint8" }, CrateUint8: { type: "optional", value_type: "BoxUint8" }, BoxUint8: boxOf("uint8") },
      },
      {
        name: "A template that refers to itself",
        types: { "List<T>": { sequence: [field("value", "T"), { name: "next", type: "optional", value_type: "List<T>" }] }, A: { type: "List<uint8>" } },
        expected: {
          A: { type: "ListUint8" },
          ListUint8: { sequence: [field("value", "uint8"), { name: "next", type: "optional", value_type: "ListUint8" }] },
        },
      },
      {
        name: "Selectors",
        types: { ...BOX, "Index<T>": selecting("T"), A: selecting("Box<uint8>"), B: { type: "Index<Box<uint8>>" } },
        expected: { A: selecting("BoxUint8"), B: { type: "IndexBoxUint8" }, BoxUint8: boxOf("uint8"), IndexBoxUint8: selecting("BoxUint8") },
      },
      { name: "A template that is not used", types: { ...BOX, A: { sequence: [] } }, expected: { A: { sequence: [] } } },
      {
        name: "The name is taken by a declared type",
        types: { ...BOX, BoxUint8: { sequence: [] }, A: { type: "Box<uint8>" } },
        expected: "Type 'Box<uint8>' needs the name 'BoxUint8', which 'BoxUint8' already has",
      },
      {
        name: "The name is taken by another instantiation",
        types: { ...BOX, "BoxBox<T>": { sequence: [] }, A: { type: "Box<Box<uint8>>" }, B: { type: "BoxBox<uint8>" } },
        expected: "Type 'BoxBox<uint8>' needs the name 'BoxBoxUint8', which 'Box<BoxUint8>' already has",
      },
      {
        name: "A template without an end",
        types: { "Grow<T>": { type: "optional", value_type: "Grow<Grow<T>>" }, A: { type: "Grow<uint8>" } },
        expected: `Template 'Grow<T>' is used with ever larger type arguments, such as '${"Grow<".repeat(16)}uint8${">".repeat(16)}'`,
      },
    ],
    ({ types }) => outcome(types),
  );
}
