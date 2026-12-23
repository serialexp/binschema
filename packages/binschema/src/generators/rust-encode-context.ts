// ABOUTME: Works out which types need an EncodeContext when they are encoded in Rust,
// ABOUTME: and what an enclosing struct has to put in it for the types nested in it

import type { BinarySchema, Field } from "../schema/binary-schema.js";
import { isPathIntoSibling, isPointedTo } from "./encode-context.js";

// ===== Computed field targets =====

export interface ParentTarget {
  levelsUp: number;
  /** The path that follows the `../`s. */
  fieldName: string;
}

export interface SelectorTarget {
  levelsUp: number;
  arrayPath: string;
  selector: "first" | "last" | "corresponding";
  filterType: string;
  /** The field of the selected item, or "" for the item as a whole. */
  itemField: string;
}

/** A parent reference like "../field" or "../../field", or null for another target. */
export function parseParentPath(target: string): ParentTarget | null {
  const match = target.match(/^((?:\.\.\/)+)(.*)$/);
  return match && { levelsUp: match[1].length / 3, fieldName: match[2] };
}

/** A selector like "../sections[first<FileData>]" or "../sections[corresponding<FileData>].payload", or null. */
export function parseSelector(target: string): SelectorTarget | null {
  const match = target.match(/^((?:\.\.\/)+)([^\[]+)\[(first|last|corresponding)<(\w+)>\](?:\.(.*))?$/);
  return match && {
    levelsUp: match[1].length / 3,
    arrayPath: match[2],
    selector: match[3] as SelectorTarget["selector"],
    filterType: match[4],
    itemField: match[5] ?? "",
  };
}

/** The targets of a computed field: none, one, or those of a sum_of_sizes. */
function computedTargets(computed: any): string[] {
  if (computed == null) return [];
  return [computed.target, ...(computed.targets ?? [])].filter((target) => typeof target === "string");
}

// ===== What encoding a type needs =====

/** What encoding a value takes from the context it gets. */
export interface ContextNeeds {
  /** Something in it refers to an enclosing struct with `../`. */
  parents: boolean;
  /** It may hold back references, which look up earlier values. */
  dictionary: boolean;
  /** Back references that follow may point into it, so it remembers where values are. */
  records: boolean;
  /** Something in it selects the item that corresponds to the array item it is in. */
  correlation: boolean;
  /** Its bytes depend on the offset it is written at. An encoder knows that by itself, without a context. */
  offset: boolean;
}

export const NO_NEEDS: ContextNeeds = { parents: false, dictionary: false, records: false, correlation: false, offset: false };

export function combineNeeds(all: ContextNeeds[]): ContextNeeds {
  return {
    parents: all.some((needs) => needs.parents),
    dictionary: all.some((needs) => needs.dictionary),
    records: all.some((needs) => needs.records),
    correlation: all.some((needs) => needs.correlation),
    offset: all.some((needs) => needs.offset),
  };
}

/** The types that may stand where this union-like definition does. Several conditions may select the same one. */
export function unionMembers(definition: any): string[] {
  const members: { type: string }[] = definition.choices ?? definition.variants ?? [];
  return [...new Set(members.map((member) => member.type))];
}

/** The named types whose encoders a value of this shape calls with a context. */
function referencedTypes(shape: any, schema: BinarySchema): string[] {
  if (shape == null) return [];
  if (typeof shape === "string") return schema.types[shape] ? [shape] : [];
  switch (shape.type) {
    case "array":
      return referencedTypes(shape.items, schema);
    case "optional":
      return referencedTypes(shape.value_type, schema);
    case "choice":
    case "discriminated_union":
      return unionMembers(shape);
    case "back_reference":
      return referencedTypes(shape.target_type, schema);
    // This encodes what it holds on its own
    case "compressed":
      return [];
    default:
      return referencedTypes(shape.type, schema);
  }
}

/** Whether encoding the field, or telling the types nested next to it where it is, takes the current offset. */
function usesOffset(field: Field, schema: BinarySchema): boolean {
  const { computed } = field as any;
  if (field.type === "padding") return true;
  if (computed?.type === "position_of") return parseParentPath(computed.target) === null;
  const { positions, fieldPositions } = outerReads(schema);
  return positions.has(field.name) || [...fieldPositions].some((path) => path.split(".")[0] === field.name);
}

/** Whether a field has the position of one inside another field of the struct, which the frame of the struct has. */
export function findsPathsIntoSiblings(fields: Field[]): boolean {
  return fields.some((field) => isPathIntoSibling((field as any).computed));
}

/** What the fields of a struct themselves need, besides the types they refer to. */
export function ownNeeds(fields: Field[], schema: BinarySchema): ContextNeeds {
  const targets = fields.flatMap((field) => computedTargets((field as any).computed));
  return {
    parents: targets.some((target) => parseParentPath(target) !== null) || findsPathsIntoSiblings(fields),
    dictionary: false,
    records: false,
    correlation: targets.some((target) => parseSelector(target)?.selector === "corresponding"),
    offset: fields.some((field) => usesOffset(field, schema)),
  };
}

/** What writing a value of this shape needs for the sake of back references, besides what the encoders of the types in it do. */
function backReferenceNeeds(shape: any, schema: BinarySchema): ContextNeeds {
  if (typeof shape === "string") return backReferenceNeeds({ type: shape }, schema);
  if (shape?.type === "array") return backReferenceNeeds(shape.items, schema);
  if (shape?.type === "optional") return backReferenceNeeds(shape.value_type, schema);
  if (shape?.type === "back_reference") return { ...NO_NEEDS, dictionary: true, records: true, offset: true };
  const written = Array.isArray(shape?.variants ?? shape?.choices) ? unionMembers(shape) : [shape?.type];
  return written.some((type) => isPointedTo(type, schema)) ? { ...NO_NEEDS, records: true, offset: true } : NO_NEEDS;
}

interface TypeNode {
  own: ContextNeeds;
  references: string[];
}

function describeType(typeName: string, schema: BinarySchema): TypeNode {
  const definition = schema.types[typeName] as any;
  if (definition.sequence) {
    return {
      own: combineNeeds([ownNeeds(definition.sequence, schema), ...definition.sequence.map((field: Field) => backReferenceNeeds(field, schema))]),
      references: definition.sequence.flatMap((field: Field) => referencedTypes(field, schema)),
    };
  }
  // The variants of an enum are numbers by name
  if (definition.variants && !Array.isArray(definition.variants)) return { own: NO_NEEDS, references: [] };
  if (definition.variants) return { own: backReferenceNeeds(definition, schema), references: unionMembers(definition) };
  return { own: backReferenceNeeds(definition, schema), references: referencedTypes(definition, schema) };
}

const needsCache = new WeakMap<BinarySchema, Map<string, ContextNeeds>>();

/** What encoding a value of the named type needs, including what the types it refers to do. */
export function typeContextNeeds(typeName: string, schema: BinarySchema): ContextNeeds {
  let cache = needsCache.get(schema);
  if (!cache) {
    cache = new Map();
    needsCache.set(schema, cache);
  }
  const known = cache.get(typeName);
  if (known) return known;

  const reached = new Set([typeName]);
  const needs: ContextNeeds[] = [];
  // A set is iterated over in order, including what is added meanwhile
  for (const name of reached) {
    if (!schema.types[name]) continue;
    const node = describeType(name, schema);
    needs.push(node.own);
    for (const reference of node.references) reached.add(reference);
  }
  const combined = combineNeeds(needs);
  cache.set(typeName, combined);
  return combined;
}

/** What encoding a value of this shape (a field or array items) takes where it stands, which includes remembering where that is. */
export function contextNeeds(shape: any, schema: BinarySchema): ContextNeeds {
  return combineNeeds([backReferenceNeeds(shape, schema), ...referencedTypes(shape, schema).map((name) => typeContextNeeds(name, schema))]);
}

/** What the encoder of the type of this shape, a named type or an inline union, takes. */
export function encoderNeeds(shape: any, schema: BinarySchema): ContextNeeds {
  return schema.types[shape.type] ? typeContextNeeds(shape.type, schema) : contextNeeds(shape, schema);
}

/** Whether something with these needs remembers where values are, or looks that up. */
export function usesCompression(needs: ContextNeeds): boolean {
  return needs.dictionary || needs.records;
}

/** Whether the encoder of something with these needs takes a context. */
export function takesContext(needs: ContextNeeds): boolean {
  return needs.parents || usesCompression(needs);
}

// ===== What nested types read =====

/**
 * What a computed field can read of a field that another struct holds: its number or count
 * of items ("value"), what a length_of it gives, its encoded size, its encoded content, or
 * the size of its text in an encoding that the length_of states.
 */
export type Aspect = "value" | "length" | "size" | "content" | `text_${string}`;

/** What the computed fields of a schema read of a field that another struct holds. */
export type FieldReads = Set<Aspect>;

function aspectOf({ type, encoding }: any): Aspect {
  switch (type) {
    case "crc32_of": return "content";
    case "sum_of_sizes": return "size";
    case "length_of": return encoding ? `text_${encoding}` : "length";
    default: return "value";
  }
}

/** The name in the context of an aspect of the field `name`. */
export function aspectName(name: string, aspect: Aspect): string {
  return aspect === "value" ? name : `${name}:${aspect}`;
}

/** The name in the context of what a computed field reads of the field `name`. */
export function readName(name: string, computed: any): string {
  return aspectName(name, aspectOf(computed));
}

/** What they read of an array item. */
export interface ItemReads {
  size: boolean;
  fields: Map<string, FieldReads>;
}

export interface OuterReads {
  /** Of the fields of an enclosing struct, by name. */
  fields: Map<string, FieldReads>;
  /** Of the items of an array of an enclosing struct, by the name of the array. */
  items: Map<string, ItemReads>;
  /** The arrays whose items have to have their positions known. */
  positions: Set<string>;
  /** The paths, like `body` or `head.body`, of the fields that have to have their own position known. */
  fieldPositions: Set<string>;
  /** Whether the size of some position depends on its value. */
  positionsVaryInSize: boolean;
}

function entry<V>(map: Map<string, V>, key: string, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

const readsCache = new WeakMap<BinarySchema, OuterReads>();

/** What the computed fields of the whole schema read through `../`. Only names are known, not which struct is meant. */
export function outerReads(schema: BinarySchema): OuterReads {
  const cached = readsCache.get(schema);
  if (cached) return cached;

  const reads: OuterReads = { fields: new Map(), items: new Map(), positions: new Set(), fieldPositions: new Set(), positionsVaryInSize: false };
  const readField = (fields: Map<string, FieldReads>, name: string, computed: any) => {
    entry(fields, name, () => new Set()).add(aspectOf(computed));
  };
  const itemReads = (array: string) => entry(reads.items, array, () => ({ size: false, fields: new Map() }));

  for (const definition of Object.values(schema.types) as any[]) {
    for (const { type, computed } of definition.sequence ?? []) {
      if (computed?.type === "position_of" && type === "varlength") reads.positionsVaryInSize = true;
      for (const target of computedTargets(computed)) {
        const selector = parseSelector(target);
        const parent = parseParentPath(target);
        if (selector) {
          const { arrayPath, itemField } = selector;
          if (computed.type === "position_of") reads.positions.add(arrayPath);
          else if (computed.type === "sum_of_type_sizes" || !itemField) itemReads(arrayPath).size = true;
          else readField(itemReads(arrayPath).fields, itemField, computed);
        } else if (parent && computed.type === "sum_of_type_sizes") {
          itemReads(parent.fieldName).size = true;
        } else if (parent && computed.type === "position_of") {
          reads.fieldPositions.add(parent.fieldName);
        } else if (isPathIntoSibling(computed)) {
          reads.fieldPositions.add(target);
        } else if (parent) {
          readField(reads.fields, parent.fieldName, computed);
        }
      }
    }
  }
  readsCache.set(schema, reads);
  return reads;
}
