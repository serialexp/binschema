/**
 * The TypeScript writers take any number or bigint, so they have to reject what
 * their encoding cannot hold. Nothing may be written when they do.
 */

import { BitStreamEncoder } from "../../runtime/bit-stream.js";
import { BinSchemaError, ErrorCode } from "../../runtime/errors.js";

const U64 = 1n << 64n;
const I64 = 1n << 63n;
const NOT_INTEGERS = [1.5, NaN, Infinity, 2 ** 53];

const REJECTED: Record<string, (number | bigint)[]> = {
  writeVarlengthDER: [-1, U64, ...NOT_INTEGERS],
  writeVarlengthLEB128: [-1, U64, ...NOT_INTEGERS],
  writeVarlengthEBML: [-1, (1n << 56n) - 1n, U64, ...NOT_INTEGERS],
  writeVarlengthVLQ: [-1, 0x10000000, U64, ...NOT_INTEGERS],
  writeVarlengthZigZag: [I64, -I64 - 1n, ...NOT_INTEGERS],
  writeVarlengthSLEB128: [I64, -I64 - 1n, ...NOT_INTEGERS],
};

export function runVarlengthRangeTests() {
  const checks: { description: string; passed: boolean; message?: string }[] = [];
  for (const [method, values] of Object.entries(REJECTED)) {
    for (const value of values) {
      const encoder = new BitStreamEncoder();
      let outcome = "no error";
      try {
        (encoder as any)[method](value);
      } catch (e) {
        outcome = e instanceof BinSchemaError ? e.code : String(e);
      }
      const written = encoder.finish().length;
      const passed = outcome === ErrorCode.INVALID_VALUE && written === 0;
      checks.push({
        description: `${method} rejects ${value}`,
        passed,
        message: passed ? undefined : `Got ${outcome}, ${written} bytes written`,
      });
    }
  }
  const passed = checks.filter((check) => check.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
