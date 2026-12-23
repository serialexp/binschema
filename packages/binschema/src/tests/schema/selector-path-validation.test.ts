// ABOUTME: Tests that the path of a selector states the struct that has the array
// ABOUTME: Encoders take the closest array of that name, so another number of `../`s would be a lie

import { validateSchema } from "../../schema/validator.js";

const uint8 = { name: "value", type: "uint8" };
const arrayOf = (name: string, type: string) => ({ name, type: "array", kind: "length_prefixed", length_type: "uint8", items: { type } });
const struct = (...sequence: object[]) => ({ sequence });
/** A struct with the position of the first Item of an array. */
const locator = (target: string) => struct({ name: "at", type: "uint8", computed: { type: "position_of", target } });
const Item = struct(uint8);
/** A variant of a choice, which its first byte tells. */
const variant = (tag: number, type: { sequence: object[] }) => struct({ name: "tag", type: "uint8", const: tag }, ...type.sequence);
const MISSING = "no struct around 'Locator' has an array of that name";

/** The types, and a part of the message that rejects them. Without one they are accepted. */
const cases: Array<{ description: string; types: Record<string, unknown>; error?: string }> = [
  {
    description: "one struct out",
    types: { Item, Locator: locator("../items[first<Item>]"), Message: struct(arrayOf("items", "Item"), { name: "locator", type: "Locator" }) },
  },
  {
    description: "too far out",
    types: { Item, Locator: locator("../../items[first<Item>]"), Message: struct(arrayOf("items", "Item"), { name: "locator", type: "Locator" }) },
    error: "'../../items[first<Item>]' in type 'Locator': the closest array of that name is at '../items'",
  },
  {
    description: "not far enough out",
    types: {
      Item, Locator: locator("../items[last<Item>]"), Footer: struct({ name: "locator", type: "Locator" }),
      Message: struct(arrayOf("items", "Item"), { name: "footer", type: "Footer" }),
    },
    error: "the closest array of that name is at '../../items'",
  },
  {
    description: "past a closer array of that name",
    types: {
      Item, Locator: locator("../../items[first<Item>]"), Footer: struct(arrayOf("items", "Item"), { name: "locator", type: "Locator" }),
      Message: struct(arrayOf("items", "Item"), { name: "footer", type: "Footer" }),
    },
    error: "the closest array of that name is at '../items'",
  },
  {
    description: "right in the deeper one of two places",
    types: {
      Item, Locator: locator("../../items[first<Item>]"), Footer: struct({ name: "locator", type: "Locator" }),
      Message: struct(arrayOf("items", "Item"), { name: "locator", type: "Locator" }, { name: "footer", type: "Footer" }),
    },
  },
  {
    description: "wrong in both of two places",
    types: {
      Item, Locator: locator("../../../items[first<Item>]"), Footer: struct({ name: "locator", type: "Locator" }),
      Message: struct(arrayOf("items", "Item"), { name: "locator", type: "Locator" }, { name: "footer", type: "Footer" }),
    },
    error: "the closest array of that name is at '../items'",
  },
  {
    description: "no array of that name",
    types: { Item, Locator: locator("../itms[first<Item>]"), Message: struct(arrayOf("items", "Item"), { name: "locator", type: "Locator" }) },
    error: MISSING,
  },
  {
    description: "a field of that name that is no array",
    types: { Item, Locator: locator("../items[first<Item>]"), Message: struct({ name: "items", type: "uint8" }, { name: "locator", type: "Locator" }) },
    error: MISSING,
  },
  { description: "a struct that no other one holds", types: { Item, Locator: locator("../items[first<Item>]") } },
  {
    description: "from inside an array, an optional, an alias and a union, which are no structs",
    types: {
      Item: variant(1, Item), Locator: variant(2, locator("../items[first<Item>]")), Alias: { type: "Locator" }, Either: { type: "choice", choices: [{ type: "Item" }, { type: "Alias" }] },
      Rows: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Either" } },
      Message: struct(arrayOf("items", "Item"), { name: "rows", type: "optional", value_type: "Rows" }),
    },
  },
  {
    description: "an array of a named type, and one that is optional",
    types: {
      Item, Locator: locator("../items[first<Item>]"), Items: { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Item" } },
      Named: struct({ name: "items", type: "Items" }, { name: "locator", type: "Locator" }),
      Maybe: struct({ name: "items", type: "optional", value_type: "Items" }, { name: "locator", type: "Locator" }),
    },
  },
  {
    description: "corresponding<T> from the items of the array itself",
    types: { Item: variant(1, Item), Locator: variant(2, locator("../items[corresponding<Item>]")), Message: struct({ ...arrayOf("items", ""), items: { type: "choice", choices: [{ type: "Item" }, { type: "Locator" }] } }) },
  },
  {
    description: "through a template, which is a struct of its own",
    types: { Item, Locator: locator("../../items[first<Item>]"), "Box<T>": struct({ name: "value", type: "T" }), Message: struct(arrayOf("items", "Item"), { name: "box", type: "Box<Locator>" }) },
  },
  {
    description: "from a struct that holds itself",
    types: {
      Item, Group: struct(...locator("../../../items[first<Item>]").sequence, arrayOf("groups", "Group")),
      Message: struct(arrayOf("items", "Item"), { name: "group", type: "Group" }),
    },
  },
  {
    description: "from a struct that holds itself, to no array at all",
    types: {
      Item, Locator: struct(...locator("../items[first<Item>]").sequence, arrayOf("groups", "Locator")),
      Message: struct({ name: "group", type: "Locator" }),
    },
    error: MISSING,
  },
  {
    description: "sum_of_type_sizes at the wrong depth",
    types: {
      Item, Total: struct({ name: "size", type: "uint8", computed: { type: "sum_of_type_sizes", target: "../../items", element_type: "Item" } }),
      Message: struct(arrayOf("items", "Item"), { name: "total", type: "Total" }),
    },
    error: "'../../items' in type 'Total': the closest array of that name is at '../items'",
  },
];

export function runSelectorPathValidationTests() {
  const checks = cases.map(({ description, types, error }) => {
    const actual = validateSchema({ config: { endianness: "big_endian" }, types } as any).errors.map(({ message }) => message);
    const passed = error === undefined ? actual.length === 0 : actual.length === 1 && actual[0].includes(error);
    return {
      description: `${error === undefined ? "accepts" : "rejects"}: ${description}`,
      passed,
      message: passed ? undefined : `Expected ${error ?? "no error"}, got ${JSON.stringify(actual)}`,
    };
  });
  const failed = checks.filter((check) => !check.passed).length;
  return { passed: checks.length - failed, failed, checks };
}
