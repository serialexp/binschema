// ABOUTME: Which text the bytes of a string stand for, where that is easy to get wrong.
// ABOUTME: Zeros within fixed-length strings, byte order marks, and long strings.

import { defineTestSuite } from "../../schema/test-schema.js";
import { BitStreamDecoder } from "../../runtime/bit-stream.js";

/** A struct with a string, and a byte after it that has to be found. */
function stringSchema(string: Record<string, unknown>) {
  return {
    config: { endianness: "big_endian" as const },
    types: {
      "Message": {
        sequence: [
          { name: "text", type: "string", ...string },
          { name: "after", type: "uint8" },
        ],
      },
    },
  } as any;
}

// A fixed-length string is a buffer that holds zero-terminated text, and what
// follows the terminator is left over from whatever was in it before. Encoders
// write no leftovers, so these are read at a position, which is for decoding only.

const leftovers = (name: string, description: string, encoding: string, length: number, cases: Record<string, [bytes: number[], text: string]>) =>
  defineTestSuite({
    name,
    description,
    schema: {
      config: { endianness: "big_endian" },
      types: {
        "Buffer": { sequence: [{ name: "text", type: "string", kind: "fixed", length, encoding }, { name: "after", type: "uint8" }] },
        "Message": { sequence: [{ name: "at", type: "uint8" }], instances: [{ name: "buffer", type: "Buffer", position: "at" }] },
      },
    } as any,
    test_type: "Message",
    test_cases: Object.entries(cases).map(([description, [bytes, text]]) => ({
      description,
      value: { at: 1, buffer: { text, after: 7 } },
      bytes: [1, ...bytes, 7],
    })),
  });

export const fixedStringZeroUtf8TestSuite = leftovers(
  "fixed_string_zero_utf8", "A fixed-length string ends at its first zero, not at its last", "utf8", 4, {
    "leftovers": [[0x41, 0, 0x42, 0], "A"],
    "nothing but leftovers": [[0, 0x41, 0x42, 0], ""],
    "leftovers that are not text": [[0x41, 0, 0xC3, 0xFF], "A"],
    "no zero": [[0x41, 0x42, 0x43, 0x44], "ABCD"],
  });

export const fixedStringZeroAsciiTestSuite = leftovers(
  "fixed_string_zero_ascii", "What is left over does not have to be ASCII", "ascii", 4, {
    "leftovers": [[0x41, 0, 0xE9, 0], "A"],
  });

export const fixedStringZeroLatin1TestSuite = leftovers(
  "fixed_string_zero_latin1", "The same in an encoding of one byte per character", "latin1", 4, {
    "leftovers": [[0xE9, 0, 0x42, 0], "é"],
  });

export const fixedStringZeroUtf16TestSuite = leftovers(
  "fixed_string_zero_utf16", "In UTF-16 the zero is a whole code unit", "utf16", 8, {
    "leftovers": [[0, 0x41, 0, 0, 0, 0x42, 0, 0], "A"],
    "leftovers that are not text": [[0, 0x41, 0, 0, 0xD8, 0x3D, 0, 0], "A"],
    "zero bytes that are not a code unit": [[1, 0, 0, 1, 0, 0, 0, 0], "Ā\u0001"],
  });

// A byte order mark is a character like any other: dropping it would change the text.

export const stringByteOrderMarkUtf8TestSuite = defineTestSuite({
  name: "string_byte_order_mark_utf8",
  description: "UTF-8 text that starts with a byte order mark",
  schema: stringSchema({ kind: "length_prefixed", length_type: "uint8", encoding: "utf8" }),
  test_type: "Message",
  test_cases: [
    { description: "mark and a letter", value: { text: "\uFEFFA", after: 7 }, bytes: [4, 0xEF, 0xBB, 0xBF, 0x41, 7] },
  ],
});

export const stringByteOrderMarkUtf16TestSuite = defineTestSuite({
  name: "string_byte_order_mark_utf16",
  description: "UTF-16 text that starts with a byte order mark",
  schema: stringSchema({ kind: "length_prefixed", length_type: "uint8", encoding: "utf16" }),
  test_type: "Message",
  test_cases: [
    { description: "mark and a letter", value: { text: "\uFEFFA", after: 7 }, bytes: [4, 0xFE, 0xFF, 0, 0x41, 7] },
  ],
});

/** Gives access to what generated decoders use. */
class TextDecoderProbe extends BitStreamDecoder {
  text(encoding: "latin1" | "utf16", endianness: "big_endian" | "little_endian"): string {
    return this.decodeText(this.bytes, encoding, endianness);
  }
}

export function runLongTextTests() {
  const checks: { description: string; passed: boolean; message?: string }[] = [];
  const check = (description: string, expected: string, decode: () => string) => {
    let message: string | undefined;
    try {
      const actual = decode();
      if (actual !== expected) message = `Got ${actual.length} characters that are not the expected ${expected.length}`;
    } catch (error: any) {
      message = `Exception: ${error.message}`;
    }
    checks.push({ description, passed: message === undefined, message });
  };

  const length = 1_000_003; // Far more than a call takes as arguments
  const bytes = Uint8Array.from({ length }, (_, i) => i % 251);
  check("a million latin1 characters", Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""),
    () => new TextDecoderProbe(bytes).text("latin1", "big_endian"));
  const wide = new Uint8Array(2 * length);
  const units: string[] = [];
  for (let i = 0; i < length; i++) {
    const unit = i % 0xD7FF;
    wide[2 * i] = unit & 0xFF;
    wide[2 * i + 1] = unit >> 8;
    units.push(String.fromCharCode(unit));
  }
  check("a million utf16 characters", units.join(""), () => new TextDecoderProbe(wide).text("utf16", "little_endian"));

  const passed = checks.filter((c) => c.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
