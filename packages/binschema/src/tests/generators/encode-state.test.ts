/**
 * An encode may not see anything of the encodes before it. Encoders share a
 * context to compress repeated values across nested types; when that context
 * outlived the encode, the next message pointed to offsets of the previous one.
 */

import { mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { generateTypeScript } from "../../generators/typescript.js";
import type { BinarySchema } from "../../schema/binary-schema.js";

interface TestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

const schema = {
  config: { endianness: "big_endian" },
  types: {
    Label: { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
    Pointer: {
      type: "back_reference",
      storage: "uint16",
      offset_mask: "0x3FFF",
      offset_from: "message_start",
      target_type: "Label",
      endianness: "big_endian",
    },
    Message: {
      sequence: [
        { name: "first", type: "Pointer" },
        { name: "second", type: "Pointer" },
      ],
    },
  },
} as unknown as BinarySchema;

export async function runEncodeStateTests(): Promise<{ passed: number; failed: number; checks: TestCheck[] }> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../tmp");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "encode-state.ts");
  writeFileSync(file, generateTypeScript(schema).replace(/from "\.\//g, 'from "../src/runtime/'));

  const description = "A second encode gives the same bytes as the first";
  let message: string | undefined;
  try {
    const mod = await import(pathToFileURL(file).href + `?t=${Date.now()}`);
    const expected = JSON.stringify([1, 97, 0xc0, 0]);
    for (const round of ["first", "second"]) {
      const actual = JSON.stringify([...new mod.MessageEncoder().encode({ first: "a", second: "a" })]);
      if (actual !== expected) message ??= `${round} encode: expected ${expected}, got ${actual}`;
    }
  } catch (error) {
    message = String(error);
  }
  const passed = message === undefined;
  return {
    passed: passed ? 1 : 0,
    failed: passed ? 0 : 1,
    checks: [passed ? { description, passed } : { description, passed, message: message! }],
  };
}
