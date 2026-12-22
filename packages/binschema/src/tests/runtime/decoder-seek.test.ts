/** Positions that are not whole numbers would make every later read return garbage. */

import { BitStreamDecoder } from "../../runtime/bit-stream.js";
import { BinSchemaError } from "../../runtime/errors.js";

const NOT_WHOLE = [NaN, 0.5, Infinity, -1];

export function runDecoderSeekTests() {
  const checks: { description: string; passed: boolean; message?: string }[] = [];
  const rejects = (description: string, move: (decoder: BitStreamDecoder) => void) => {
    const decoder = new BitStreamDecoder([1, 2, 3]);
    decoder.seek(1);
    let outcome = "no error";
    try {
      move(decoder);
    } catch (e) {
      outcome = e instanceof BinSchemaError ? "rejected" : String(e);
    }
    const next = decoder.readUint8();
    const passed = outcome === "rejected" && next === 2;
    checks.push({ description, passed, message: passed ? undefined : `Got ${outcome}, then read ${next}` });
  };
  for (const position of NOT_WHOLE) {
    rejects(`seek(${position})`, (decoder) => decoder.seek(position));
    rejects(`seekBits(${position}, 0)`, (decoder) => decoder.seekBits(position, 0));
    rejects(`seekBits(0, ${position})`, (decoder) => decoder.seekBits(0, position));
  }
  const passed = checks.filter((check) => check.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
