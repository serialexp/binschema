// ABOUTME: Tests that varlengthSize gives the number of bytes the encoder writes
// ABOUTME: Around every power of two, where a value starts to take another bit, as number and as bigint

import { BitStreamEncoder } from "../../runtime/bit-stream.js";
import { varlengthSize } from "../../runtime/encode-context.js";

const WRITERS = {
  der: "writeVarlengthDER",
  leb128: "writeVarlengthLEB128",
  leb128_canonical: "writeVarlengthLEB128",
  leb128_signed: "writeVarlengthSLEB128",
  zigzag: "writeVarlengthZigZag",
  ebml: "writeVarlengthEBML",
  vlq: "writeVarlengthVLQ",
} as const;
type Encoding = keyof typeof WRITERS;

/** From the least to the greatest value that an encoding can hold. */
const RANGES: Record<Encoding, [bigint, bigint]> = {
  der: [0n, 2n ** 64n - 1n],
  leb128: [0n, 2n ** 64n - 1n],
  leb128_canonical: [0n, 2n ** 64n - 1n],
  leb128_signed: [-(2n ** 63n), 2n ** 63n - 1n],
  zigzag: [-(2n ** 63n), 2n ** 63n - 1n],
  ebml: [0n, 2n ** 56n - 2n],
  vlq: [0n, 2n ** 28n - 1n],
};

function written(value: bigint, encoding: Encoding): number {
  const encoder = new BitStreamEncoder();
  encoder[WRITERS[encoding]](value);
  return encoder.finish().length;
}

export function runVarlengthSizeTests() {
  const powers = Array.from({ length: 65 }, (_, bit) => 2n ** BigInt(bit));
  const values = [...new Set([0n, ...powers.flatMap((power) => [power - 2n, power - 1n, power, power + 1n]).flatMap((value) => [value, -value])])];
  const checks = (Object.keys(WRITERS) as Encoding[]).map((encoding) => {
    const [least, greatest] = RANGES[encoding];
    const wrong = values.filter((value) => value >= least && value <= greatest).flatMap((value) => {
      const expected = written(value, encoding);
      const forms = Number.isSafeInteger(Number(value)) ? [value, Number(value)] : [value];
      return forms.flatMap((form) => {
        const size = varlengthSize(form, encoding);
        return size === expected ? [] : [`${typeof form} ${form}: ${size} instead of ${expected}`];
      });
    });
    return { description: `The size of a ${encoding} value`, passed: wrong.length === 0, message: wrong.slice(0, 5).join("; ") || undefined };
  });
  const failed = checks.filter((check) => !check.passed).length;
  return { passed: checks.length - failed, failed, checks };
}
