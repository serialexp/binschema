/**
 * What generators need to know to emit a size calculation: which sizes follow
 * from a value field by field, and which only from encoding it.
 */

import { type BinarySchema, type Field, isEnumType } from "../schema/binary-schema.js";
import { needsEncodeContext } from "./encode-context.js";
import { referencedTypes } from "./recursion.js";

/** Encoded bytes of a type that always takes the same whole number of them, or undefined. */
export function fixedWidthOf(typeName: string, schema?: BinarySchema): number | undefined {
  switch (typeName) {
    case "uint8":
    case "int8":
    case "bool":
      return 1;
    case "uint16":
    case "int16":
      return 2;
    case "uint32":
    case "int32":
    case "float32":
      return 4;
    case "uint64":
    case "int64":
    case "float64":
      return 8;
  }
  const typeDef = schema?.types[typeName] as any;
  return typeDef && isEnumType(typeDef) ? fixedWidthOf(typeDef.repr) : undefined;
}

/** Width in bits of a `bit`, `int` or `bitfield`, which is what its encoder writes. */
export function bitWidthOf(field: any): number {
  return field.type === "bitfield"
    ? field.fields.reduce((sum: number, sub: any) => sum + sub.size, 0)
    : field.size;
}

/**
 * The fields with each run of adjacent bit fields as one, so runs of whole bytes have a
 * size. Fields of a fixed width inside a run, which start in the middle of a byte, are
 * part of it.
 */
export function joinBitRuns(fields: Field[], schema: BinarySchema): Field[] {
  const joined: any[] = [];
  let run: { name: string; type: "bit"; size: number } | undefined;
  for (const field of fields as any[]) {
    const isBits = !field.conditional && ["bit", "int", "bitfield"].includes(field.type);
    const bytes = run && run.size % 8 !== 0 && !field.conditional ? fixedWidthOf(field.type, schema) : undefined;
    const size = isBits ? bitWidthOf(field) : bytes && bytes * 8;
    if (size === undefined) {
      run = undefined;
      joined.push(field);
    } else if (run) {
      run.name += `_${field.name}`;
      run.size += size;
    } else {
      run = { name: field.name, type: "bit", size };
      joined.push(run);
    }
  }
  return joined;
}

/**
 * Whether a value of this definition may take a number of bits that is not a
 * multiple of 8, so that what comes after it starts in the middle of a byte.
 */
function mayEndMidByte(definition: any, schema: BinarySchema, seen: ReadonlySet<string> = new Set()): boolean {
  const inner = (nested: any) => mayEndMidByte(nested, schema, seen);
  switch (definition.type) {
    case "bit":
    case "int":
    case "bitfield":
      return bitWidthOf(definition) % 8 !== 0;
    case "optional":
      return definition.presence_type === "bit"
        || inner(typeof definition.value_type === "object" ? definition.value_type : { type: definition.value_type });
    case "array":
      // A count of items with a byte length of their own is whole bytes, and so is a frame.
      return !["byte_length_prefixed", "length_prefixed_items"].includes(definition.kind) && inner(definition.items ?? {});
    case "choice":
      return definition.choices.some(inner);
    case "discriminated_union":
      return definition.variants.some((variant: any) => inner({ type: variant.type }));
  }
  const typeDef = schema.types[definition.type] as any;
  if (!typeDef || isEnumType(typeDef) || seen.has(definition.type)) return false;
  const within = new Set([...seen, definition.type]);
  return typeDef.sequence
    ? joinBitRuns(typeDef.sequence, schema).some((field) => mayEndMidByte(field, schema, within))
    : mayEndMidByte(typeDef, schema, within);
}

/** Whether the field at `index` may start in the middle of a byte, in a struct that starts at a byte. */
export function mayStartMidByte(fields: Field[], index: number, schema: BinarySchema): boolean {
  return joinBitRuns(fields.slice(0, index), schema).some((field) => mayEndMidByte(field, schema));
}

/**
 * The fields of a struct up to the value of the one at `index`, to add up their sizes: the
 * mark of presence of an optional counts as a field in front of it. Returns those fields,
 * with the ones behind it, and the index of the value.
 */
export function fieldsBeforeValue(fields: Field[], index: number): { fields: Field[]; index: number } {
  const { type, name, presence_type } = fields[index] as any;
  if (type !== "optional") return { fields, index };
  const presence: any = { name: `${name}_presence`, ...(presence_type === "bit" ? { type: "bit", size: 1 } : { type: "uint8" }) };
  return { fields: [...fields.slice(0, index), presence, ...fields.slice(index)], index: index + 1 };
}

/** The sibling a computed varlength field measures, when that needs nothing but the sibling. */
export function measuredSibling(field: any, containingFields: Field[] | undefined): any {
  const { type, target, from_after_field } = field.computed;
  if (!["length_of", "count_of"].includes(type) || from_after_field || typeof target !== "string") return undefined;
  const sibling = containingFields?.find((f) => (f as any).name === target) as any;
  if (!sibling || ["choice", "discriminated_union"].includes(sibling.type)) return undefined;
  return sibling;
}

/**
 * Whether the width of this field can only be told by encoding it with its
 * neighbours. `field` may also be an item or value definition without a name.
 */
function needsEncodingItself(field: any, schema: BinarySchema, containingFields?: Field[], seen: ReadonlySet<string> = new Set()): boolean {
  if (field.computed) {
    if (fixedWidthOf(field.type) !== undefined) return false;
    return field.type !== "varlength" || !measuredSibling(field, containingFields);
  }
  const inner = (definition: any) => needsEncodingItself(definition, schema, undefined, seen);
  switch (field.type) {
    case "bit":
    case "int":
    case "bitfield":
      return bitWidthOf(field) % 8 !== 0;
    case "compressed":
    case "back_reference":
      return true;
    case "optional":
      return field.presence_type === "bit"
        || inner(typeof field.value_type === "object" ? field.value_type : { type: field.value_type });
    case "array":
      // The encoder stops at a terminal variant, and leaves the terminator out.
      return !!field.terminal_variants?.length || inner(field.items ?? {});
    case "choice":
      return field.choices.some(inner);
    case "discriminated_union":
      return field.variants.some((variant: any) => inner({ type: variant.type }));
  }
  // The bits of a nested value pack with the neighbours. A struct that takes
  // whole bytes can tell how many itself.
  const typeDef = schema.types[field.type] as any;
  if (!typeDef || isEnumType(typeDef) || seen.has(field.type)) return false;
  if (typeDef.sequence) return mayEndMidByte(field, schema);
  return needsEncodingItself(typeDef, schema, undefined, new Set([...seen, field.type]));
}

/** Whether what a computed field holds follows from the struct that it is in alone. */
function isInsideStruct({ type, target }: any): boolean {
  return target === undefined || (type === "position_of" ? /^\w+$/ : /^\w+(\.\w+)*$/).test(target);
}

/** Whether the size of a value of this type depends on the message around it. */
export function dependsOnSurroundings(definition: any, schema: BinarySchema, visited: Set<string> = new Set()): boolean {
  const contains = (node: any): boolean => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(contains);
    if (node.type === "back_reference") return true;
    if (node.type === "varlength" && node.computed && !isInsideStruct(node.computed)) return true;
    return Object.values(node).some(contains);
  };
  if (contains(definition)) return true;
  for (const name of referencedTypes(definition, schema)) {
    if (visited.has(name)) continue;
    visited.add(name);
    if (dependsOnSurroundings(schema.types[name], schema, visited)) return true;
  }
  return false;
}

/** Whether this, or a type inside it, has a position in as many bytes as that takes. */
export function hasVarlengthPosition(definition: any, schema: BinarySchema): boolean {
  const contains = (node: any): boolean => !!node && typeof node === "object"
    && ((node.type === "varlength" && node.computed?.type === "position_of") || Object.values(node).some(contains));
  if (contains(definition)) return true;
  const types = new Set(referencedTypes(definition, schema));
  for (const name of types) {
    if (contains(schema.types[name])) return true;
    for (const inside of referencedTypes(schema.types[name], schema)) types.add(inside);
  }
  return false;
}

const paddedTypes = new WeakMap<BinarySchema, ReadonlySet<string>>();

/** What of a definition is written in place: not its instances, nor compressed regions, which are messages of their own. */
function writtenInPlace(node: any): any {
  if (Array.isArray(node)) return node.map(writtenInPlace);
  if (!node || typeof node !== "object") return node;
  if (node.type === "compressed") return undefined;
  return Object.fromEntries(Object.entries(node).flatMap(([key, value]) => (key === "instances" ? [] : [[key, writtenInPlace(value)]])));
}

function isPadded(definition: any, schema: BinarySchema, padded: ReadonlySet<string>): boolean {
  const contains = (node: any): boolean => !!node && typeof node === "object" && (node.type === "padding" || Object.values(node).some(contains));
  return contains(definition) || [...referencedTypes(definition, schema)].some((name) => padded.has(name));
}

/**
 * Whether there is padding in this, or in a type inside it. That counts from the start of the
 * message, so the size of a value then depends on where it starts. It takes no encoding to
 * tell, if that place is known.
 */
export function hasPadding(definition: any, schema: BinarySchema): boolean {
  let padded = paddedTypes.get(schema);
  if (!padded) {
    const types = Object.entries(schema.types).map(([name, typeDef]) => [name, writtenInPlace(typeDef)] as const);
    const found = new Set<string>();
    for (let before = -1; before !== found.size;) {
      before = found.size;
      for (const [name, typeDef] of types) {
        if (isPadded(typeDef, schema, found)) found.add(name);
      }
    }
    paddedTypes.set(schema, padded = found);
  }
  return isPadded(writtenInPlace(definition), schema, padded);
}

/** Whether the size of a value of this type is not the same everywhere in a message. */
export function dependsOnPlace(definition: any, schema: BinarySchema): boolean {
  return dependsOnSurroundings(definition, schema) || hasPadding(definition, schema);
}

/**
 * Refuse items with padding behind their length in bytes, if that has a variable width: how
 * much padding there is depends on that width, and the width on how much padding there is.
 */
export function refusePaddingBehindLength(array: any, items: any, name: string, schema: BinarySchema): void {
  if (array.kind !== "byte_length_prefixed" || fixedWidthOf(array.length_type) !== undefined || !hasPadding(items, schema)) return;
  throw new Error(`Cannot tell the length of '${name}' in bytes: its items have padding, and where they start depends on how many bytes that length takes`);
}

/**
 * Whether these fields have to be encoded to tell their size. `containingFields` are
 * those of their struct, if they are only some of them.
 */
export function mustEncodeToMeasure(fields: Field[], schema: BinarySchema, containingFields: Field[] = fields): boolean {
  return takesEncoding(fields, schema, containingFields)
    || fields.some((field: any) => encodesInContext(field.computed ? varlengthSibling(field, containingFields) : field, schema));
}

/** The sibling that the width of a computed field depends on. */
function varlengthSibling(field: any, containingFields: Field[]): any {
  return fixedWidthOf(field.type) === undefined ? measuredSibling(field, containingFields) : undefined;
}

function takesEncoding(fields: Field[], schema: BinarySchema, containingFields: Field[]): boolean {
  return fields.some((field) => needsEncodingItself(field, schema, containingFields))
    || dependsOnSurroundings(fields, schema);
}

/**
 * Whether something in this is encoded to measure it and refers to the structs around it for
 * that. Those only know what to tell it when they are encoded too.
 */
function encodesInContext(definition: any, schema: BinarySchema): boolean {
  if (!definition) return false;
  const encoded = typesMeasuredByEncoding(schema);
  return [...referencedTypes(definition, schema)].some((name) => encoded.has(name) && needsEncodeContext(name, schema));
}

const encodingTypes = new WeakMap<BinarySchema, ReadonlySet<string>>();

/** The types of which the size is only known by encoding a value, or something in it. */
function typesMeasuredByEncoding(schema: BinarySchema): ReadonlySet<string> {
  const known = encodingTypes.get(schema);
  if (known) return known;
  const users = new Map<string, string[]>();
  const found = new Set<string>();
  for (const [name, typeDef] of Object.entries(schema.types) as [string, any][]) {
    for (const used of referencedTypes(typeDef, schema)) users.set(used, [...(users.get(used) ?? []), name]);
    if (isEnumType(typeDef)) continue;
    const fields = typeDef.sequence ? joinBitRuns(typeDef.sequence, schema) : [typeDef];
    if (takesEncoding(fields, schema, typeDef.sequence ?? fields)) found.add(name);
  }
  // A set is iterated over in order, including what is added meanwhile
  for (const name of found) {
    for (const user of users.get(name) ?? []) found.add(user);
  }
  encodingTypes.set(schema, found);
  return found;
}

/** Whether telling the size of a value of this definition encodes it, or something in it. */
export function isMeasuredByEncoding(definition: any, schema: BinarySchema): boolean {
  if (takesEncoding([definition], schema, [definition])) return true;
  const types = typesMeasuredByEncoding(schema);
  return [...referencedTypes(definition, schema)].some((name) => types.has(name));
}

/**
 * The fields from `from` up to, not including, `to`, with runs of bits joined, to add up
 * their sizes. When the first starts inside a byte, the bits before it in that byte are
 * included: the sum then counts from where that byte starts, which is what the byte offset
 * of an encoder says there. Returns the name of the field that has to be encoded instead
 * if there is one.
 */
export function measurableFields(fields: Field[], from: number, to: number, schema: BinarySchema): Field[] | { unmeasurable: string } {
  const before = joinBitRuns(fields.slice(0, from), schema) as any[];
  const last = before.at(-1);
  const bitsBefore = last?.type === "bit" && !last.conditional ? last.size % 8 : 0;
  if (bitsBefore > 0) before.pop();
  const inexact = before.find((field) => mayEndMidByte(field, schema));
  if (inexact) return { unmeasurable: inexact.name };

  const start: any[] = bitsBefore > 0 ? [{ name: last.name, type: "bit", size: bitsBefore }] : [];
  const measured = joinBitRuns([...start, ...fields.slice(from, to)], schema);
  const encoded = measured.find((field) => mustEncodeToMeasure([field], schema, fields)) as any;
  return encoded ? { unmeasurable: encoded.name } : measured;
}
