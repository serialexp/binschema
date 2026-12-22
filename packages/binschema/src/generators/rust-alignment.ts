// ABOUTME: Works out which fields of a schema always start at a byte boundary
// ABOUTME: Those are read and written by methods that do not check, which corrupt data at any other place

import type { BinarySchema, Field } from "../schema/binary-schema.js";
import { unionMembers } from "./rust-encode-context.js";
import { toRustTypeName } from "./rust-names.js";

/**
 * How far past a byte boundary an encoding that starts at one ends: 0 to 7 bits, null if
 * that depends on the value, or undefined while a type that it refers to is not known yet.
 */
type Excess = number | null | undefined;

const WHOLE_BYTES = new Set([
  "uint8", "int8", "bool", "uint16", "int16", "uint32", "int32", "float32", "uint64", "int64", "float64",
  "varlength", "string", "bytes", "padding", "compressed", "back_reference",
]);

function sum(parts: Excess[]): Excess {
  if (parts.includes(null)) return null;
  if (parts.includes(undefined)) return undefined;
  return (parts as number[]).reduce((total, part) => total + part, 0) % 8;
}

/** The excess of either one of these. What is not known yet does not count. */
function either(parts: Excess[]): Excess {
  const known = new Set(parts.filter((part) => part !== undefined));
  return known.size > 1 ? null : [...known][0];
}

function excessOf(shape: any, types: Map<string, Excess>): Excess {
  if (shape.conditional !== undefined) return either([0, excessOf({ ...shape, conditional: undefined }, types)]);
  if (WHOLE_BYTES.has(shape.type)) return 0;
  switch (shape.type) {
    case "bit": return (shape.size || 1) % 8;
    case "int": return (shape.size || 8) % 8;
    case "bitfield": return Array.isArray(shape.fields)
      ? shape.fields.reduce((total: number, field: any) => total + (field.size || 1), 0) % 8
      : (shape.size || 8) % 8;
    case "optional": {
      const presence = shape.presence_type === "bit" ? 1 : 0;
      return either([presence, sum([presence, excessOf(valueShape(shape), types)])]);
    }
    case "array": {
      // Items with a length of their own, and items within one, are padded
      if (shape.kind === "length_prefixed_items" || shape.kind === "byte_length_prefixed") return 0;
      const item = excessOf(shape.items, types);
      if (!item) return item;
      return shape.kind === "fixed" ? (item * (shape.length || 0)) % 8 : null;
    }
    case "choice":
    case "discriminated_union":
      return either(unionMembers(shape).map((type) => types.get(type)));
    default:
      return types.get(shape.type);
  }
}

function valueShape({ value_type: value }: any): any {
  return typeof value === "string" ? { type: value } : value;
}

function excessOfDefinition(definition: any, types: Map<string, Excess>): Excess {
  if (definition.sequence) return sum(definition.sequence.filter((field: any) => field.type).map((field: any) => excessOf(field, types)));
  // The variants of an enum are numbers by name
  if (definition.variants && !Array.isArray(definition.variants)) return 0;
  return excessOf(definition, types);
}

interface Alignment {
  excess: Map<string, Excess>;
  /** The Rust names of the types that something refers to at a place that may not be a byte boundary. */
  unaligned: Set<string>;
}

function analyze(schema: BinarySchema): Alignment {
  const definitions = Object.entries(schema.types) as [string, any][];
  const excess = new Map<string, Excess>();
  // An excess only goes from unknown to a number to null, so this ends
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, definition] of definitions) {
      const before = excess.get(name);
      const after = either([before, excessOfDefinition(definition, excess)]);
      if (after !== before) {
        excess.set(name, after);
        changed = true;
      }
    }
  }

  const unaligned = new Set<string>();
  const mark = (shape: any, aligned: boolean): void => {
    switch (shape.type) {
      case "optional":
        return mark(valueShape(shape), aligned && shape.presence_type !== "bit");
      case "array":
        return mark(shape.items, aligned && excessOf(shape.items, excess) === 0);
      case "choice":
      case "discriminated_union":
        return unionMembers(shape).forEach((type) => mark({ type }, aligned));
      case "back_reference":
        return mark({ type: shape.target_type }, aligned);
      default: {
        const definition = schema.types[shape.type] as any;
        const name = toRustTypeName(shape.type);
        if (aligned || !definition || unaligned.has(name)) return;
        unaligned.add(name);
        // Whatever it holds may then start anywhere too
        for (const field of definition.sequence ?? [definition]) if (field.type) mark(field, false);
      }
    }
  };
  for (const [, definition] of definitions) {
    if (!definition.sequence) {
      if (definition.type) mark(definition, true);
      continue;
    }
    startsOf(definition.sequence, excess).forEach((start, index) => {
      if (definition.sequence[index].type) mark(definition.sequence[index], start === 0);
    });
  }
  return { excess, unaligned };
}

/** How far past a byte boundary each field starts, in a struct that starts at one. */
function startsOf(fields: Field[], types: Map<string, Excess>): Excess[] {
  let start: Excess = 0;
  return fields.map((field) => {
    const at = start;
    if (field.type) start = sum([start, excessOf(field, types)]);
    return at;
  });
}

const cache = new WeakMap<BinarySchema, Alignment>();

function alignmentOf(schema: BinarySchema): Alignment {
  let alignment = cache.get(schema);
  if (!alignment) {
    alignment = analyze(schema);
    cache.set(schema, alignment);
  }
  return alignment;
}

/** Whether every value of the type `typeName`, by its schema or Rust name, starts at a byte boundary. */
export function startsAligned(typeName: string, schema: BinarySchema): boolean {
  return !alignmentOf(schema).unaligned.has(toRustTypeName(typeName));
}

/** For each of the fields of the type `typeName`, whether it always starts at a byte boundary. */
export function fieldAlignments(fields: Field[], typeName: string, schema: BinarySchema): boolean[] {
  const aligned = startsAligned(typeName, schema);
  return startsOf(fields, alignmentOf(schema).excess).map((start) => aligned && start === 0);
}

/** Whether all items of an array that starts at a byte boundary do so too. */
export function itemsAligned(array: any, schema: BinarySchema): boolean {
  return excessOf(array.items, alignmentOf(schema).excess) === 0;
}
