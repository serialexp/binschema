// ABOUTME: Pre-pass that writes a type that is a `choice` as the union that peeks at the constant each member starts with
// ABOUTME: For the generators in which a named union has a type of its own, so that a named choice is one too

import type { BinarySchema } from "./binary-schema.js";

/**
 * Give every type that is a `choice` the form of the `discriminated_union` with the same
 * bytes. Values are not affected in a language where both are the variant itself. The
 * schema passed in is not changed.
 */
export function namedChoicesAsUnions(schema: BinarySchema): BinarySchema {
  const types = schema.types as Record<string, any>;
  if (!Object.values(types).some((definition) => definition.type === "choice")) return schema;

  const asUnion = ({ choices, ...definition }: any): any => {
    // The validator makes sure that they all start with an unsigned constant of one type.
    const tags = choices.map((choice: any) => types[choice.type].sequence[0]);
    return {
      ...definition,
      type: "discriminated_union",
      discriminator: { peek: tags[0].type, endianness: tags[0].endianness ?? schema.config?.endianness ?? "big_endian" },
      variants: choices.map((choice: any, index: number) => ({ type: choice.type, when: `value == ${tags[index].const}` })),
    };
  };
  const entries = Object.entries(types).map(([name, definition]) => [name, definition.type === "choice" ? asUnion(definition) : definition]);
  return { ...schema, types: Object.fromEntries(entries) };
}
