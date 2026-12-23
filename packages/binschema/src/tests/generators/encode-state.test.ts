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
        { name: "first", type: "Label" },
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

  const checks: TestCheck[] = [];
  const check = (description: string, encodes: () => Uint8Array[]) => {
    const expected = JSON.stringify([1, 97, 0xc0, 0]);
    try {
      const wrong = encodes().map((bytes) => JSON.stringify([...bytes])).find((bytes) => bytes !== expected);
      checks.push(wrong === undefined ? { description, passed: true } : { description, passed: false, message: `expected ${expected}, got ${wrong}` });
    } catch (error) {
      checks.push({ description, passed: false, message: String(error) });
    }
  };
  const value = { first: "a", second: "a" };
  const mod = await import(pathToFileURL(file).href + `?t=${Date.now()}`);

  check("A second encoder gives the same bytes as the first", () =>
    [1, 2].map(() => new mod.MessageEncoder().encode(value)));
  check("A second encode with one encoder gives the same bytes as the first", () => {
    const encoder = new mod.MessageEncoder();
    return [encoder.encode(value), encoder.encode(value)];
  });
  check("An encode that failed leaves nothing behind", () => {
    const encoder = new mod.MessageEncoder();
    try {
      encoder.encode({ first: "abc", second: "x".repeat(300) });
    } catch {
      return [encoder.encode(value)];
    }
    throw new Error("300 characters behind a uint8 length were encoded");
  });

  const passed = checks.filter((result) => result.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
