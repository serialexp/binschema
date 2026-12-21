/**
 * How little input a decoded value can take, shared by all generators.
 */

import type { BinarySchema } from "../schema/binary-schema.js";

const LENGTH_TYPE_BITS: Record<string, number> = {
  uint8: 8, uint16: 16, uint32: 32, uint64: 64, varlength: 8,
};

const PRIMITIVE_BITS: Record<string, number> = {
  uint8: 8, int8: 8, bool: 8,
  uint16: 16, int16: 16,
  uint32: 32, int32: 32, float32: 32,
  uint64: 64, int64: 64, float64: 64,
  varlength: 8,
};

function lengthTypeBits(lengthType: string | undefined, fallback: string): number {
  return LENGTH_TYPE_BITS[lengthType || fallback] ?? 0;
}

/**
 * A lower bound on how many bits one value of `field` takes on the wire.
 * Decoders reject an item count the rest of the input cannot hold, so this may
 * be too low but never too high; anything it cannot work out is 0, which means
 * "may take no input at all". `seen` breaks cycles through recursive types.
 */
export function minEncodedBits(field: any, schema: BinarySchema, seen: ReadonlySet<string> = new Set()): number {
  if (typeof field === "string") return minEncodedBits({ type: field }, schema, seen);
  if (!field || field.conditional !== undefined) return 0;
  const type: string = field.type;
  if (PRIMITIVE_BITS[type] !== undefined) return PRIMITIVE_BITS[type];

  switch (type) {
    case "bit":
    case "int":
    case "bitfield":
      return typeof field.size === "number" ? field.size : 0;
    case "bytes":
    case "string":
      if (field.kind === "fixed") return (field.length || 0) * 8;
      if (field.kind === "length_prefixed") return lengthTypeBits(field.length_type, "uint8");
      if (field.kind === "null_terminated") return 8;
      return 0;
    case "array":
      switch (field.kind) {
        case "fixed": return (field.length || 0) * minEncodedBits(field.items, schema, seen);
        case "length_prefixed":
        case "length_prefixed_items":
        case "byte_length_prefixed": return lengthTypeBits(field.length_type, "uint8");
        case "packed_count": return 8;
        default: return 0;
      }
    case "optional":
      return (field.presence_type || "uint8") === "bit" ? 1 : 8;
    case "compressed":
      return lengthTypeBits(field.size_type, "uint32") + lengthTypeBits(field.length_type, "uint32");
    case "enum":
      return lengthTypeBits(field.repr, "uint8");
    case "discriminated_union":
    case "choice": {
      const arms: any[] = field.variants ?? field.choices ?? [];
      if (arms.length === 0) return 0;
      return Math.min(...arms.map((arm) => minEncodedBits({ type: arm.type }, schema, seen)));
    }
  }

  const typeDef = (schema.types as any)?.[type];
  if (!typeDef || seen.has(type)) return 0;
  const inner = new Set(seen).add(type);
  if (Array.isArray(typeDef.sequence)) {
    return typeDef.sequence.reduce((sum: number, member: any) => sum + minEncodedBits(member, schema, inner), 0);
  }
  return typeof typeDef.type === "string" ? minEncodedBits(typeDef, schema, inner) : 0;
}

/** `minEncodedBits` of one item of an array, with its own length prefix if the array kind has those. */
export function minArrayItemBits(array: any, schema: BinarySchema): number {
  const prefix = array.kind === "length_prefixed_items" ? LENGTH_TYPE_BITS[array.item_length_type] ?? 0 : 0;
  return prefix + minEncodedBits(array.items, schema);
}
