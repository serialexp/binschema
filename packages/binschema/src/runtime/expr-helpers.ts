/**
 * The operators of schema expressions (`conditional`, `when`, `count_expr`) for generated
 * TypeScript code, which imports the ones it uses. `src/schema/expression.ts` says what
 * an expression means; the `__bs_` prefix keeps these names apart from those of a schema.
 *
 * A value that cannot be evaluated (a field that is not there, a division by zero, a
 * result beyond 64 bits) is `undefined`, which every operator passes on and every
 * comparison answers with `false`.
 */

import { BinSchemaError, ErrorCode } from "./errors.js";

type Integer = number | bigint;

const LIMIT = 0xFFFFFFFFFFFFFFFFn;

function integer(value: unknown): Integer | undefined {
  if (typeof value === "number") return Number.isInteger(value) ? value : undefined;
  if (typeof value === "bigint") return value;
  return typeof value === "boolean" ? Number(value) : undefined;
}

function limited(value: bigint): bigint | undefined {
  return value > LIMIT || value < -LIMIT ? undefined : value;
}

export function __bs_add(left: unknown, right: unknown): Integer | undefined {
  const a = integer(left), b = integer(right);
  if (a === undefined || b === undefined) return undefined;
  if (typeof a === "number" && typeof b === "number" && Number.isSafeInteger(a + b)) return a + b;
  return limited(BigInt(a) + BigInt(b));
}

export function __bs_sub(left: unknown, right: unknown): Integer | undefined {
  const a = integer(left), b = integer(right);
  if (a === undefined || b === undefined) return undefined;
  if (typeof a === "number" && typeof b === "number" && Number.isSafeInteger(a - b)) return a - b;
  return limited(BigInt(a) - BigInt(b));
}

export function __bs_mul(left: unknown, right: unknown): Integer | undefined {
  const a = integer(left), b = integer(right);
  if (a === undefined || b === undefined) return undefined;
  if (typeof a === "number" && typeof b === "number" && Number.isSafeInteger(a * b)) return a * b;
  return limited(BigInt(a) * BigInt(b));
}

/** Truncates toward zero. */
export function __bs_div(left: unknown, right: unknown): Integer | undefined {
  const a = integer(left), b = integer(right);
  if (a === undefined || b === undefined || b == 0) return undefined;
  if (typeof a === "number" && typeof b === "number") return Math.trunc(a / b);
  return BigInt(a) / BigInt(b);
}

/** Has the sign of `left`. */
export function __bs_rem(left: unknown, right: unknown): Integer | undefined {
  const a = integer(left), b = integer(right);
  if (a === undefined || b === undefined || b == 0) return undefined;
  if (typeof a === "number" && typeof b === "number") return a % b;
  return BigInt(a) % BigInt(b);
}

export function __bs_and(left: unknown, right: unknown): Integer | undefined {
  const a = integer(left), b = integer(right);
  if (a === undefined || b === undefined || a < 0 || b < 0) return undefined;
  // `&` on numbers looks at 32 bits, and the result is only right below the sign bit
  if (typeof a === "number" && typeof b === "number" && (a <= 0x7FFFFFFF || b <= 0x7FFFFFFF)) return a & b;
  return BigInt(a) & BigInt(b);
}

export function __bs_or(left: unknown, right: unknown): Integer | undefined {
  const a = integer(left), b = integer(right);
  if (a === undefined || b === undefined || a < 0 || b < 0) return undefined;
  if (typeof a === "number" && typeof b === "number" && a <= 0x7FFFFFFF && b <= 0x7FFFFFFF) return a | b;
  return BigInt(a) | BigInt(b);
}

export function __bs_xor(left: unknown, right: unknown): Integer | undefined {
  const a = integer(left), b = integer(right);
  if (a === undefined || b === undefined || a < 0 || b < 0) return undefined;
  if (typeof a === "number" && typeof b === "number" && a <= 0x7FFFFFFF && b <= 0x7FFFFFFF) return a ^ b;
  return BigInt(a) ^ BigInt(b);
}

function isThere(value: unknown): boolean {
  return value !== undefined && value !== null;
}

// `==` and `<` on a number and a bigint compare their values, as `===` would not.

export function __bs_eq(left: any, right: any): boolean {
  return isThere(left) && isThere(right) && left == right;
}

export function __bs_ne(left: any, right: any): boolean {
  return isThere(left) && isThere(right) && left != right;
}

export function __bs_lt(left: any, right: any): boolean {
  return isThere(left) && isThere(right) && left < right;
}

export function __bs_le(left: any, right: any): boolean {
  return isThere(left) && isThere(right) && left <= right;
}

export function __bs_gt(left: any, right: any): boolean {
  return isThere(left) && isThere(right) && left > right;
}

export function __bs_ge(left: any, right: any): boolean {
  return isThere(left) && isThere(right) && left >= right;
}

/** Whether `value` is there and true, or not zero. */
export function __bs_true(value: unknown): boolean {
  return isThere(value) && Boolean(value);
}

/** Whether `value` is there and false, or zero. */
export function __bs_false(value: unknown): boolean {
  return isThere(value) && !value;
}

/** Refuse a number of items that is not the one that `expression`, with this `value`, states. */
export function __bs_check_count(value: unknown, expression: string, items: number): void {
  const stated = __bs_count(value, expression);
  if (stated === items) return;
  throw new BinSchemaError(ErrorCode.INVALID_VALUE, `'${expression}' is ${stated}, but there are ${items} items`);
}

/** Refuse a number of bits that is not that of the bytes that `expression`, with this `value`, states. */
export function __bs_check_size(value: unknown, expression: string, bits: number): void {
  const stated = __bs_count(value, expression);
  if (stated === bits / 8) return;
  throw new BinSchemaError(ErrorCode.INVALID_VALUE, `'${expression}' is ${stated}, but there are ${bits / 8} bytes`);
}

/** The value of a `count_expr`, which has to be a count. */
export function __bs_count(value: unknown, expression: string): number {
  const count = Number(integer(value) ?? NaN);
  if (Number.isSafeInteger(count) && count >= 0) return count;
  throw new BinSchemaError(ErrorCode.INVALID_VALUE,
    Number.isNaN(count) ? `count '${expression}' cannot be evaluated` : `count '${expression}' is ${value}`);
}
