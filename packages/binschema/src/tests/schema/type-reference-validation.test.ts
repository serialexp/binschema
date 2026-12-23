/**
 * Which type references the validator accepts: targets have to exist wherever
 * they are named, and a type may only contain itself where a value can end.
 */

import { validateSchema } from "../../schema/validator.js";

interface TestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

const uint8 = { name: "value", type: "uint8" };
const self = (field: object) => ({ Node: { sequence: [uint8, { name: "next", ...field }] } });
const union = (...types: string[]) => ({
  type: "discriminated_union",
  discriminator: { peek: "uint8" },
  variants: types.map((type, i) => ({ when: `value == ${i}`, type })),
});
const pointer = (target_type: string) => ({
  type: "back_reference", storage: "uint8", offset_mask: "0x3F", offset_from: "message_start", target_type,
});

const BOX = { "Box<T>": { sequence: [{ name: "value", type: "T" }] } };

/** `error`: part of a message that must be reported. Without it the schema must be valid. */
const CASES: { description: string; types: Record<string, any>; error?: string }[] = [
  // Aliases
  { description: "Alias of an existing type", types: { A: { type: "B" }, B: { sequence: [uint8] } } },
  { description: "Alias of a missing type", types: { A: { type: "Missing" } }, error: "'Missing' not found" },
  { description: "Alias of a generic", types: { A: { type: "Box<uint8>" }, "Box<T>": { sequence: [{ name: "value", type: "T" }] } } },
  { description: "Alias of a missing generic", types: { A: { type: "Box<uint8>" } }, error: "'Box<T>' not found" },
  { description: "Missing type argument", types: { ...BOX, A: { type: "Box<Missing>" } }, error: "Type argument of 'Box<Missing>' 'Missing' not found" },
  { description: "Missing type argument of a type argument", types: { ...BOX, A: { type: "Box<Box<Missing>>" } }, error: "'Missing' not found" },
  { description: "Type argument that needs properties", types: { ...BOX, A: { type: "Box<string>" } }, error: "Type argument 'string' in 'Box<string>' has properties of its own" },
  { description: "Optional template", types: { "Maybe<T>": { type: "optional", value_type: "T" }, A: { type: "Maybe<uint8>" } } },
  { description: "Optional of a generic", types: { ...BOX, A: { type: "optional", value_type: "Box<uint8>" } } },
  { description: "Optional of a missing generic", types: { A: { type: "optional", value_type: "Box<uint8>" } }, error: "'Box<T>' not found" },
  { description: "Region of a generic with a missing argument", types: { ...BOX, A: { type: "compressed", codec: "store", value_type: "Box<Missing>" } }, error: "'Missing' not found" },
  { description: "Type parameter outside a template", types: { A: { sequence: [{ name: "value", type: "T" }] } }, error: "'T' can only be used inside a template" },
  { description: "Type parameter as an argument outside a template", types: { ...BOX, A: { type: "optional", value_type: "Box<T>" } }, error: "'Box<T>' can only be used inside a template" },
  { description: "A type of the schema named T", types: { T: { sequence: [uint8] }, A: { sequence: [{ name: "value", type: "T" }] } } },
  {
    description: "Array alias with items of a missing type",
    types: { A: { type: "array", kind: "fixed", length: 2, items: { type: "Missing" } } },
    error: "'Missing' not found",
  },
  { description: "Array alias without items", types: { A: { type: "array", kind: "fixed", length: 2 } }, error: "missing 'items'" },
  { description: "Optional alias of a missing type", types: { A: { type: "optional", value_type: "Missing" } }, error: "'Missing' not found" },
  {
    description: "Optional of an inline array with items of a missing type",
    types: self({ type: "optional", value_type: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Missing" } } }),
    error: "'Missing' not found",
  },
  // Types that never end
  { description: "Alias of itself", types: { A: { type: "A" } }, error: "A → A" },
  { description: "Aliases of each other", types: { A: { type: "B" }, B: { type: "A" } }, error: "A → B → A" },
  { description: "Struct with itself as a field", types: self({ type: "Node" }), error: "Node → Node" },
  {
    description: "Structs with each other as a field",
    types: { A: { sequence: [{ name: "b", type: "B" }] }, B: { sequence: [{ name: "a", type: "A" }] } },
    error: "A → B → A",
  },
  {
    description: "Struct that contains itself through an alias",
    types: { ...self({ type: "Alias" }), Alias: { type: "Node" } },
    error: "Node → Alias → Node",
  },
  { description: "Type that contains an endless type", types: { User: { sequence: [{ name: "node", type: "Node" }] }, ...self({ type: "Node" }) }, error: "User → Node → Node" },
  { description: "Fixed array of itself", types: self({ type: "array", kind: "fixed", length: 2, items: { type: "Node" } }), error: "Node → Node" },
  { description: "Compressed value of itself", types: self({ type: "compressed", codec: "store", value_type: "Node", kind: "length_prefixed", length_type: "uint8" }), error: "Node → Node" },
  { description: "Back reference to the struct that holds it", types: self(pointer("Node")), error: "Node → Node" },
  {
    description: "Generic that contains its argument, instantiated with the type that holds it",
    types: { ...self({ type: "Box<Node>" }), "Box<T>": { sequence: [{ name: "value", type: "T" }] } },
    error: "Node → Box<Node> → Node",
  },
  { description: "Generic that contains itself", types: { "Box<T>": { sequence: [{ name: "value", type: "Box<T>" }] } }, error: "Box<T> → Box<T>" },
  { description: "Union of nothing but the struct that holds it", types: self(union("Node", "Node")), error: "Node → Node" },
  { description: "Union type of itself", types: { A: union("A") }, error: "A → A" },
  { description: "Union type of structs that hold it", types: { A: union("B", "C"), B: { sequence: [{ name: "a", type: "A" }] }, C: { sequence: [{ name: "a", type: "A" }] } }, error: "A → B → A" },
  { description: "Choice of structs that hold it", types: { A: { type: "choice", choices: [{ type: "B" }, { type: "C" }] }, B: { sequence: [{ name: "tag", type: "uint8", const: 1 }, { name: "a", type: "A" }] }, C: { sequence: [{ name: "tag", type: "uint8", const: 2 }, { name: "a", type: "A" }] } }, error: "A → B → A" },
  { description: "Fixed array of unions of nothing but the struct that holds them", types: self({ type: "array", kind: "fixed", length: 1, items: union("Node") }), error: "Node → Node" },
  { description: "Union of a leaf and itself, next to a field of itself", types: { Node: { sequence: [{ name: "a", ...union("Leaf", "Node") }, { name: "b", type: "Node" }] }, Leaf: { sequence: [uint8] } }, error: "Node → Node" },
  // Recursion that can end
  { description: "Optional of itself", types: self({ type: "optional", value_type: "Node" }) },
  { description: "Conditional field of itself", types: self({ type: "Node", conditional: "value > 0" }) },
  { description: "Array of itself", types: self({ type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Node" } }) },
  { description: "Empty fixed array of itself", types: self({ type: "array", kind: "fixed", length: 0, items: { type: "Node" } }) },
  { description: "Union of a leaf and itself", types: { ...self(union("Leaf", "Node")), Leaf: { sequence: [uint8] } } },
  { description: "Union whose last variant is the leaf", types: { ...self(union("Node", "Other", "Leaf")), Other: { sequence: [{ name: "node", type: "Node" }] }, Leaf: { sequence: [uint8] } } },
  { description: "Choice of a leaf and a struct that holds it", types: { A: { type: "choice", choices: [{ type: "B" }, { type: "C" }] }, B: { sequence: [{ name: "tag", type: "uint8", const: 1 }, { name: "a", type: "A" }] }, C: { sequence: [{ name: "tag", type: "uint8", const: 2 }] } } },
  { description: "Union type that ends through a struct with an optional of it", types: { A: union("B"), B: { sequence: [{ name: "a", type: "optional", value_type: "A" }] } } },
  { description: "Generic with a conditional argument", types: { ...self({ type: "Maybe<Node>" }), "Maybe<T>": { sequence: [uint8, { name: "inner", type: "T", conditional: "value > 0" }] } } },
  { description: "Generic used twice, one inside the other", types: { A: { sequence: [{ name: "value", type: "Box<Box<uint8>>" }] }, "Box<T>": { sequence: [{ name: "value", type: "T" }] } } },
];

/** Every type refers to the next one twice, so there are 2^count paths through them. */
function diamond(count: number): Record<string, any> {
  const types: Record<string, any> = { [`T${count}`]: { sequence: [uint8] } };
  for (let i = 0; i < count; i++) {
    types[`T${i}`] = { sequence: [{ name: "a", type: `T${i + 1}` }, { name: "b", type: `T${i + 1}` }] };
  }
  return types;
}

export function runTypeReferenceValidationTests(): { passed: number; failed: number; checks: TestCheck[] } {
  const checks: TestCheck[] = [];
  const cases = [...CASES, { description: "Types that share their parts many times over", types: diamond(200), error: undefined }];
  for (const { description, types, error } of cases) {
    const messages = validateSchema({ config: { endianness: "big_endian" }, types } as any).errors.map((e) => e.message);
    const passed = error === undefined ? messages.length === 0 : messages.some((m) => m.includes(error));
    checks.push({
      description,
      passed,
      message: passed ? undefined : `Expected ${error ?? "no errors"}, got: ${messages.join("; ") || "no errors"}`,
    });
  }
  const passed = checks.filter((check) => check.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
