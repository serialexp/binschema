/**
 * In which encoding a `length_of` measures a string, shared by the generators: the bytes
 * that the string takes in the message are what counts, not its characters.
 */

import type { BinarySchema, Field } from "../schema/binary-schema.js";

type StringEncoding = "ascii" | "utf8" | "utf16" | "latin1";

/** The encoding of a field that is a string, also when its type is an alias of one. */
function stringEncoding(field: any, schema: BinarySchema): StringEncoding | undefined {
  const seen = new Set<string>();
  let definition = field;
  while (definition && definition.type !== "string" && !seen.has(definition.type)) {
    seen.add(definition.type);
    definition = schema.types[definition.type];
  }
  return definition?.type === "string" ? definition.encoding ?? "utf8" : undefined;
}

function fieldsOf(typeName: string, schema: BinarySchema): any[] {
  return (schema.types[typeName] as any)?.sequence ?? [];
}

/**
 * The encoding of the string that a `length_of` field counts the bytes of. It is "utf8"
 * if the target is no string, which then does not matter. `fields` are those of the
 * struct with the field.
 */
export function lengthTargetEncoding(field: Field, fields: readonly Field[] | undefined, schema: BinarySchema): StringEncoding {
  const { target, encoding } = (field as any).computed;
  if (encoding) return encoding;
  if (typeof target !== "string") return "utf8";

  const [, itemType, itemPath] = target.match(/\[\w+<(\w+)>\]\.(.+)$/) ?? [];
  let candidates: any[];
  if (itemType) {
    candidates = fieldAt(itemPath.split("."), fieldsOf(itemType, schema), schema);
  } else if (target.startsWith("../")) {
    // Which struct is meant depends on where this one is used
    const path = target.replace(/^(\.\.\/)+/, "").split(".");
    candidates = Object.keys(schema.types).flatMap((name) => fieldAt(path, fieldsOf(name, schema), schema));
  } else {
    candidates = fieldAt(target.split("."), fields ?? [], schema);
  }

  const encodings = new Set(candidates.map((candidate) => stringEncoding(candidate, schema)).filter((found) => found !== undefined));
  if (encodings.size > 1) {
    throw new Error(
      `length_of '${target}' in field '${field.name}': fields of that name have different encodings (${[...encodings].join(", ")}). `
      + `Say which one with 'encoding' next to 'target'`
    );
  }
  return [...encodings][0] ?? "utf8";
}

/** The field at the end of a path of field names, as a list of one or none. */
function fieldAt(path: string[], fields: readonly any[], schema: BinarySchema): any[] {
  const field = fields.find((candidate) => candidate.name === path[0]);
  if (!field || path.length === 1) return field ? [field] : [];
  return fieldAt(path.slice(1), fieldsOf(field.type, schema), schema);
}
