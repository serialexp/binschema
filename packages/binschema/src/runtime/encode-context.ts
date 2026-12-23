/**
 * What the encoders of generated TypeScript code look up around the value they encode:
 * the items of arrays that `first<T>`, `last<T>` and `corresponding<T>` pick, and where
 * the fields of enclosing structs start; and what a `length_of` counts. Generated code
 * imports this when it uses any of that.
 */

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
}

/** The items of an array by their type, and the next array further out. */
export class TrackedArray {
  readonly name: string;
  readonly outer: TrackedArray | undefined;
  private readonly items = new Map<string, TrackedItem[]>();

  constructor(name: string, outer: TrackedArray | undefined) {
    this.name = name;
    this.outer = outer;
  }

  /** List the next item. */
  add(type: string, value: unknown, position = 0): void {
    const items = this.items.get(type);
    if (items) items.push({ value, position });
    else this.items.set(type, [{ value, position }]);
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
      ErrorCode.INVALID_VALUE,
      `Cannot access parent field '${name}': parent navigation exceeds available levels (need ${levelsUp}, have ${positions.length})`,
    );
  }
  const position = positions[positions.length - levelsUp][name];
  if (position === undefined) {
    throw new BinSchemaError(ErrorCode.INVALID_VALUE, `The struct ${levelsUp} levels up has no field '${name}'`);
  }
  return position;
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
        throw new BinSchemaError(ErrorCode.INVALID_VALUE, "A length of variable width measures something that it is a part of");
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
      throw new BinSchemaError(
        ErrorCode.INVALID_VALUE,
        `A length says that a field takes ${this.size} bytes, but with what is written in between it takes ${size}`,
      );
    }
    this.size = size;
    this.isProvisional = false;
  }
}

const utf8 = new TextEncoder();

/**
 * What a `length_of` field holds for a value that is not encoded for it, plus `offset`:
 * the bytes of a string in its encoding, the number of items of an array, or a number
 * itself.
 */
export function lengthOf(value: unknown, encoding: "ascii" | "utf8" | "utf16" | "latin1" = "utf8", offset = 0): number | bigint {
  switch (typeof value) {
    case "number": return value + offset;
    case "bigint": return value + BigInt(offset);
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
