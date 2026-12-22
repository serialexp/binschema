/**
 * Bits of the number a `field_id_delta` field decodes to. The field holds the
 * delta on the wire and the id in memory, so for a bit field the id may be larger
 * than the field: it takes the smallest of 8, 16, 32 and 64 bits that holds one.
 */
export function fieldIdBits(field: { type: string; size?: number }): 8 | 16 | 32 | 64 {
  switch (field.type) {
    case "uint8": return 8;
    case "uint16": return 16;
    case "uint32": return 32;
    case "bit": {
      const size = field.size ?? 1;
      return size <= 8 ? 8 : size <= 16 ? 16 : size <= 32 ? 32 : 64;
    }
    default: return 64;
  }
}
