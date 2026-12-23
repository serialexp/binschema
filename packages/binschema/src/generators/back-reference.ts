// ABOUTME: How the pointer of a back_reference is laid out, the same in every target language
// ABOUTME: Which bits hold the offset, which ones mark a pointer, and what the offset counts from

export interface PointerLayout {
  storage: "uint8" | "uint16" | "uint32";
  /** The size of the pointer in bytes. */
  size: number;
  /** The bits that hold the offset, as a hexadecimal literal. An offset with any other bit does not fit. */
  mask: string;
  /**
   * What is set in a pointer besides its offset, as a hexadecimal literal: the two
   * highest bits, which tell it from what may stand there instead, unless the offset
   * has them.
   */
  marker: string;
  /**
   * Whether the offset is the distance from the target to the end of the pointer,
   * and not the position of the target in the message.
   */
  relative: boolean;
}

const POINTER_SIZES = { uint8: 1, uint16: 2, uint32: 4 };

export function pointerLayout(definition: any): PointerLayout {
  const { storage = "uint16", offset_mask: mask = "0x3FFF", offset_from: offsetFrom } = definition;
  const size = POINTER_SIZES[storage as keyof typeof POINTER_SIZES];
  if (size === undefined) throw new Error(`Unsupported back_reference storage '${storage}'`);
  const highestTwo = 3n << BigInt(size * 8 - 2);
  return {
    storage,
    size,
    mask,
    marker: `0x${(highestTwo & ~BigInt(mask)).toString(16).toUpperCase()}`,
    relative: offsetFrom === "current_position",
  };
}

/** The message of the error for a back reference that has to be a pointer and finds nothing before it. */
export function nothingToPointTo(definition: any): string {
  return `Nothing to point to: no '${definition.target_type}' with this value was written before it, where the back_reference can reach`;
}
