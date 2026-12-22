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
// follows the terminator is left over from whatever was in it before.

export const fixedStringZeroUtf8TestSuite = defineTestSuite({
  name: "fixed_string_zero_utf8",
  description: "A fixed-length string ends at its first zero, not at its last",
  schema: stringSchema({ kind: "fixed", length: 4, encoding: "utf8" }),
  test_type: "Message",
  test_cases: [
    { description: "leftovers", value: { text: "A\0B", after: 7 }, decoded_value: { text: "A", after: 7 }, bytes: [0x41, 0, 0x42, 0, 7] },
    { description: "nothing but leftovers", value: { text: "\0AB", after: 7 }, decoded_value: { text: "", after: 7 }, bytes: [0, 0x41, 0x42, 0, 7] },
    { description: "no zero", value: { text: "ABCD", after: 7 }, bytes: [0x41, 0x42, 0x43, 0x44, 7] },
  ],
});

export const fixedStringZeroLatin1TestSuite = defineTestSuite({
  name: "fixed_string_zero_latin1",
  description: "The same in an encoding of one byte per character",
  schema: stringSchema({ kind: "fixed", length: 4, encoding: "latin1" }),
  test_type: "Message",
  test_cases: [
    { description: "leftovers", value: { text: "é\0B", after: 7 }, decoded_value: { text: "é", after: 7 }, bytes: [0xE9, 0, 0x42, 0, 7] },
  ],
});

export const fixedStringZeroUtf16TestSuite = defineTestSuite({
  name: "fixed_string_zero_utf16",
  description: "In UTF-16 the zero is a whole code unit",
  schema: stringSchema({ kind: "fixed", length: 8, encoding: "utf16" }),
  test_type: "Message",
  test_cases: [
    {
      description: "leftovers",
      value: { text: "A\0B", after: 7 },
      decoded_value: { text: "A", after: 7 },
      bytes: [0, 0x41, 0, 0, 0, 0x42, 0, 0, 7],
    },
    {
      description: "zero bytes that are not a code unit",
      value: { text: "Ā\u0001", after: 7 },
      // 01 00 | 00 01
      bytes: [1, 0, 0, 1, 0, 0, 0, 0, 7],
    },
  ],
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
