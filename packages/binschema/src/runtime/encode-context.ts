/**
 * What the encoders of generated TypeScript code look up around the value they encode:
 * the items of arrays that `first<T>`, `last<T>` and `corresponding<T>` pick, and where
 * the fields of enclosing structs start; and what a `length_of` counts. Generated code
 * imports this when it uses any of that.
 */

import type { BitStreamEncoder } from "./bit-stream.js";
import { BinSchemaError, ErrorCode } from "./errors.js";

/** What an encoded value is looked up by: a string with a character for each byte. */
export function bytesKey(bytes: Uint8Array): string {
  let key = "";
  for (const byte of bytes) key += String.fromCharCode(byte);
  return key;
}

/** An item of an array that a selector can pick. */
export interface TrackedItem {
  readonly value: any;
  /** Where it starts in the message; 0 if no `position_of` asks for that. */
  readonly position: number;
  /** The array that it is in, and which item of that it is. */
  readonly array: TrackedArray;
  readonly index: number;
}

/** The items of an array by their type, and the next array further out. */
export class TrackedArray {
  readonly name: string;
  readonly outer: TrackedArray | undefined;
  /** The sizes of the items, if those depend on where the items are and something asks for one. */
  sizes: ItemSizes | undefined;
  private readonly items = new Map<string, TrackedItem[]>();
  private count = 0;

  constructor(name: string, outer: TrackedArray | undefined) {
    this.name = name;
    this.outer = outer;
  }

  /** List the next item. */
  add(type: string, value: unknown, position = 0): void {
    const item = { value, position, array: this, index: this.count++ };
    const items = this.items.get(type);
    if (items) items.push(item);
    else this.items.set(type, [item]);
  }

  itemsOf(type: string): readonly TrackedItem[] {
    return this.items.get(type) ?? [];
  }
}

/** The closest array with this name. */
function arrayNamed(arrays: TrackedArray | undefined, name: string): TrackedArray | undefined {
  let array = arrays;
  while (array !== undefined && array.name !== name) array = array.outer;
  return array;
}

/** Which item of an array is being encoded. */
export class ArrayIteration {
  /** Undefined if no selector looks into this array. */
  readonly array: TrackedArray | undefined;
  index = -1;
  /** How many items of the same type come before the current one. */
  occurrence = -1;
  private readonly seen = new Map<string, number>();

  constructor(arrays: TrackedArray | undefined, name: string) {
    this.array = arrayNamed(arrays, name);
  }

  /** Go to the next item. In an array of a union, `type` is the type of that item. */
  next(type?: string): void {
    this.index++;
    if (type === undefined) {
      this.occurrence = this.index;
      return;
    }
    this.occurrence = this.seen.get(type) ?? 0;
    this.seen.set(type, this.occurrence + 1);
  }
}

/**
 * The encoded sizes of the items of an array, for items whose size depends on where they are.
 * They are measured together, in order, when something asks for the first one. What counts
 * is the size that an item is written with.
 */
export class ItemSizes {
  private readonly sizes: (number | undefined)[] = [];
  /** How many of them are of items that are in the message. */
  private written = 0;
  /** Whether the others are of a trial run, which may know less of the message. */
  private isProvisional = false;
  private isMeasuring = false;
  /** Of which items a length in the message has the size. */
  private readonly isUsed: (true | undefined)[] = [];

  /** `measure` encodes the array in a trial run, which tells the sizes to itemWritten(). */
  constructor(private readonly measure: () => void) {}

  /** The size of an item, see FieldSize.get(). */
  get(index: number, whileMeasuring: boolean, standIn?: number): number {
    if (!this.isKnown(index, whileMeasuring)) {
      if (this.isMeasuring) {
        if (standIn !== undefined) return standIn;
        throw measuresItself();
      }
      this.measureAll(whileMeasuring);
    }
    if (!whileMeasuring) this.isUsed[index] = true;
    return this.sizes[index] ?? 0;
  }

  /** The items come next, and may hold the size of one behind something that they write. */
  starts(whileMeasuring: boolean): void {
    if (!whileMeasuring && !this.isKnown(0, false)) this.measureAll(false);
  }

  /** An item is written, with this many bits. Fails when a length before it says otherwise. */
  itemWritten(index: number, bits: number, whileMeasuring: boolean): void {
    const size = Math.ceil(bits / 8);
    if (whileMeasuring) {
      if (this.isMeasuring && index >= this.written) this.sizes[index] = size;
      return;
    }
    if (this.isUsed[index] && this.sizes[index] !== size) throw sizeChanged("an item of an array", this.sizes[index], size);
    this.sizes[index] = size;
    this.written = index + 1;
  }

  private isKnown(index: number, whileMeasuring: boolean): boolean {
    return index < this.written || (this.sizes[index] !== undefined && (whileMeasuring || !this.isProvisional));
  }

  private measureAll(whileMeasuring: boolean): void {
    this.sizes.length = this.written;
    this.isMeasuring = true;
    this.measure();
    this.isMeasuring = false;
    this.isProvisional = whileMeasuring;
  }
}

/** The encoded size of an item of an array that keeps those, see FieldSize.get(). */
export function itemSize({ array, index }: TrackedItem, whileMeasuring: boolean, standIn?: number): number {
  return array.sizes!.get(index, whileMeasuring, standIn);
}

/** The items of a type in the closest array with this name. */
export function itemsOf(arrays: TrackedArray | undefined, name: string, type: string): readonly TrackedItem[] {
  const array = arrayNamed(arrays, name);
  if (array === undefined) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `No struct around this one has an array '${name}'`);
  }
  return array.itemsOf(type);
}

/** The item that `name[first<type>]` picks. */
export function firstItem(arrays: TrackedArray | undefined, name: string, type: string): TrackedItem | undefined {
  return arrayNamed(arrays, name)?.itemsOf(type)[0];
}

/** The item that `name[last<type>]` picks. */
export function lastItem(arrays: TrackedArray | undefined, name: string, type: string): TrackedItem | undefined {
  const items = arrayNamed(arrays, name)?.itemsOf(type) ?? [];
  return items[items.length - 1];
}

/**
 * The item that `name[corresponding<type>]` picks for the item that is being encoded.
 * Within one array the nth item of a type goes with the nth item of another; between
 * arrays, items with the same index go together.
 */
export function correspondingItem(
  arrays: TrackedArray | undefined,
  current: ArrayIteration | undefined,
  name: string,
  type: string,
): TrackedItem {
  if (current === undefined) {
    throw new BinSchemaError(
      ErrorCode.INVALID_VALUE,
      `'${name}[corresponding<${type}>]' is a corresponding correlation which requires encoding within an array context`,
    );
  }
  const array = arrayNamed(arrays, name);
  const items = array?.itemsOf(type) ?? [];
  const index = array !== undefined && array === current.array ? current.occurrence : current.index;
  const item = items[index];
  if (item === undefined) {
    throw new BinSchemaError(
      ErrorCode.INVALID_VALUE,
      `corresponding<${type}> selector: index out of bounds, '${name}' has ${items.length} of them and this needs number ${index + 1}`,
    );
  }
  return item;
}

/** Where the field `name` of the struct `levelsUp` levels up starts in the message. */
export function parentPosition(
  positions: ReadonlyArray<Readonly<Record<string, number>>>,
  levelsUp: number,
  name: string,
): number {
  if (positions.length < levelsUp) {
    throw new BinSchemaError(
      ErrorCode.SCHEMA_MISMATCH,
      `Cannot access parent field '${name}': parent navigation exceeds available levels (need ${levelsUp}, have ${positions.length})`,
    );
  }
  const position = positions[positions.length - levelsUp][name];
  if (position === undefined) {
    throw new BinSchemaError(ErrorCode.SCHEMA_MISMATCH, `The struct ${levelsUp} levels up has no field '${name}'`);
  }
  return position;
}

function measuresItself(): BinSchemaError {
  return new BinSchemaError(ErrorCode.INVALID_VALUE, "A length of variable width measures something that it is a part of");
}

function sizeChanged(what: string, expected: number | undefined, actual: number): BinSchemaError {
  return new BinSchemaError(
    ErrorCode.INVALID_VALUE,
    `A length says that ${what} takes ${expected} bytes, but with what is written in between it takes ${actual}`,
  );
}

/**
 * The encoded size of a field, for the length_of fields that ask for it. It is measured
 * when the first one does. The size of a field that is `placed` depends on what comes
 * before it in the message, so what counts for that is the size it is written with.
 */
export class FieldSize {
  private size: number | undefined;
  /** Whether the size is of a trial run, which may know less of the message. */
  private isProvisional = false;
  private isMeasuring = false;
  private isUsed = false;

  constructor(private readonly measure: () => number, private readonly placed = false) {}

  /**
   * `whileMeasuring` tells that the length is for a trial run. When the size is needed to
   * measure itself, this gives `standIn`. A length of variable width has none, since it
   * cannot measure something it is in.
   */
  get(whileMeasuring = false, standIn?: number): number {
    if (this.size === undefined || (this.isProvisional && !whileMeasuring)) {
      if (this.isMeasuring) {
        if (standIn !== undefined) return standIn;
        throw measuresItself();
      }
      this.isMeasuring = true;
      this.size = this.measure();
      this.isMeasuring = false;
      this.isProvisional = this.placed && whileMeasuring;
    }
    if (!whileMeasuring) this.isUsed = true;
    return this.size;
  }

  /** The field comes next, and may hold its own length behind something that it writes. */
  starts(): void {
    if (this.isProvisional) this.size = undefined;
    this.get(true);
    this.isProvisional = false;
  }

  /** The field is written, with this many bits. Fails when a length before it says otherwise. */
  written(bits: number): void {
    const size = Math.ceil(bits / 8);
    if (this.isUsed && this.size !== size) {
      throw sizeChanged("a field", this.size, size);
    }
    this.size = size;
    this.isProvisional = false;
  }
}

/**
 * A field that is encoded to measure it. What that wrote is kept, to be written after the
 * length: encoding the field again would double the work at every level of nesting.
 */
export class HeldContent {
  private held: BitStreamEncoder | undefined;

  /** `encode` writes the field to an encoder of its own. */
  constructor(private readonly encode: () => BitStreamEncoder) {}

  /** The size of the field in bytes. */
  size(): number {
    this.held ??= this.encode();
    return this.held.contentSize;
  }

  /** What the field takes in the message, or undefined if nothing asked for its size. */
  get content(): BitStreamEncoder | undefined {
    return this.held;
  }
}

/**
 * The size of a field of the struct `levelsUp` levels up that a `sum_of_sizes` counts: that
 * of what the field holds, or its encoded size if it has a type of its own or is a union.
 */
export function summedSize(
  sizes: ReadonlyArray<Readonly<Record<string, FieldSize | undefined>>>,
  levelsUp: number,
  path: string,
): FieldSize {
  const struct = sizes[sizes.length - levelsUp];
  const size = struct?.[`${path}:content`] ?? struct?.[path];
  if (size === undefined) {
    throw new BinSchemaError(ErrorCode.SCHEMA_MISMATCH, `The struct ${levelsUp} levels up has no field '${path}'`);
  }
  return size;
}

const utf8 = new TextEncoder();

/**
 * What a `length_of` field holds for a value that is not encoded for it, plus `offset`:
 * the bytes of a string in its encoding, the number of items of an array, or a number
 * itself. A negative number is no length.
 */
export function lengthOf(value: unknown, encoding: "ascii" | "utf8" | "utf16" | "latin1" = "utf8", offset = 0): number | bigint {
  switch (typeof value) {
    case "number":
    case "bigint":
      if (value < 0) throw new BinSchemaError(ErrorCode.INVALID_VALUE, `A length_of a number cannot be negative, got ${value}`);
      return typeof value === "bigint" ? value + BigInt(offset) : value + offset;
    case "string":
      if (encoding === "utf8") return utf8.encode(value).length + offset;
      return value.length * (encoding === "utf16" ? 2 : 1) + offset;
  }
  const length = (value as ArrayLike<unknown> | null | undefined)?.length;
  if (typeof length !== "number") {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `A length_of needs an array, a string, bytes or a number, not ${value === null ? "null" : typeof value}`);
  }
  return length + offset;
}

/** The number of bits up to and including the highest one that is set, of a number that is not negative. */
function bitLength(value: number | bigint): number {
  if (typeof value === "bigint") {
    if (value > 0xFFFFFFFFn) return 32 + bitLength(value >> 32n);
    value = Number(value);
  }
  // clz32 looks at the lowest 32 bits of the whole part
  return value > 0xFFFFFFFF ? 64 - Math.clz32(value / 0x100000000) : 32 - Math.clz32(value);
}

/** The number of bytes that a varlength takes for a value. Whether it can hold the value is for the encoder to check. */
export function varlengthSize(
  value: number | bigint,
  encoding: "der" | "leb128" | "leb128_canonical" | "leb128_signed" | "zigzag" | "ebml" | "vlq",
): number {
  switch (encoding) {
    case "der":
      // From 128 on, the number of bytes comes first
      return value < 128 ? 1 : 1 + Math.ceil(bitLength(value) / 8);
    case "leb128":
    case "leb128_canonical":
    case "vlq":
      return Math.max(1, Math.ceil(bitLength(value) / 7));
    case "ebml":
      // The value with all bits set is reserved in every width
      return Math.max(1, Math.ceil(bitLength(typeof value === "bigint" ? value + 1n : value + 1) / 7));
    case "zigzag":
    case "leb128_signed": {
      // A bit for the sign, and a negative number counts from -1
      const magnitude = value >= 0 ? value : typeof value === "bigint" ? -value - 1n : -value - 1;
      return Math.floor(bitLength(magnitude) / 7) + 1;
    }
  }
}
