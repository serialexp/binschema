// ABOUTME: Text that a string field cannot hold: an encode error, never different text.
// ABOUTME: And bytes that are no text in the encoding of the field, which decoders reject.

import { defineTestSuite, type TestCase } from "../../schema/test-schema.js";

type Shape = Record<string, unknown>;

const byLength = (encoding: string): Shape => ({ kind: "length_prefixed", length_type: "uint8", encoding });
const terminated = (encoding: string): Shape => ({ kind: "null_terminated", encoding });
const fixed = (encoding: string, length: number): Shape => ({ kind: "fixed", length, encoding });

const holds = (text: string, bytes: number[]): TestCase =>
  ({ description: `holds ${JSON.stringify(text)}`, value: { text, after: 7 }, bytes: [...bytes, 7] });
const refuses = (text: string, why: string): TestCase =>
  ({ description: why, value: { text, after: 7 }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" });
const rejects = (bytes: number[], why: string, error_code: TestCase["error_code"] = "INVALID_ENCODING"): TestCase =>
  ({ description: why, value: undefined, bytes: [...bytes, 7], should_error: true, error_code });

/** A struct with a string, and a byte after it that has to be found. */
function suite(name: string, description: string, string: Shape, test_cases: TestCase[]) {
  return defineTestSuite({
    name,
    description,
    schema: {
      config: { endianness: "big_endian" },
      types: {
        "Message": { sequence: [{ name: "text", type: "string", ...string }, { name: "after", type: "uint8" }] },
      },
    } as any,
    test_type: "Message",
    test_cases,
  });
}

// Characters that the encoding does not have

export const asciiLimitsTestSuite = suite("string_limits_ascii", "ASCII has the characters up to U+007F", byLength("ascii"), [
  holds("a\u007F", [2, 0x61, 0x7F]),
  holds("a\0b", [3, 0x61, 0, 0x62]),
  refuses("a\u0080", "the first character that is not ASCII"),
  refuses("é", "a character of Latin-1"),
  refuses("€", "a character of two bytes"),
  rejects([1, 0xE9], "a byte that is no ASCII character"),
]);

export const latin1LimitsTestSuite = suite("string_limits_latin1", "Latin-1 has the characters up to U+00FF", byLength("latin1"), [
  holds("aÿ", [2, 0x61, 0xFF]),
  refuses("aĀ", "the first character that is not in Latin-1"),
  refuses("😀", "a character that takes two UTF-16 code units"),
]);

export const utf8LimitsTestSuite = suite("string_limits_utf8", "Bytes that are not UTF-8", byLength("utf8"), [
  holds("a\0é", [4, 0x61, 0, 0xC3, 0xA9]),
  rejects([2, 0xC3, 0x28], "a sequence that does not go on", "INVALID_UTF8"),
  rejects([1, 0xC3], "a sequence that is cut off", "INVALID_UTF8"),
  rejects([3, 0xED, 0xA0, 0xBD], "a surrogate", "INVALID_UTF8"),
]);

export const utf16LimitsTestSuite = suite("string_limits_utf16", "Bytes that are not UTF-16", byLength("utf16"), [
  holds("😀", [4, 0xD8, 0x3D, 0xDE, 0x00]),
  rejects([3, 0, 0x41, 0], "half a code unit"),
  rejects([2, 0xD8, 0x3D], "half a surrogate pair at the end"),
  rejects([4, 0xD8, 0x3D, 0, 0x41], "half a surrogate pair before a letter"),
  rejects([2, 0xDE, 0x00], "the second half of a surrogate pair"),
]);

// Zeros in text that ends at the first one

export const asciiTerminatedLimitsTestSuite = suite("string_limits_ascii_terminated", "ASCII that ends at a zero", terminated("ascii"), [
  holds("ab", [0x61, 0x62, 0]),
  refuses("a\0b", "a zero in the text"),
  refuses("é", "a character that is not ASCII"),
  rejects([0xE9, 0], "a byte that is no ASCII character"),
]);

export const latin1TerminatedLimitsTestSuite = suite("string_limits_latin1_terminated", "Latin-1 that ends at a zero", terminated("latin1"), [
  holds("é", [0xE9, 0]),
  refuses("é\0", "a zero at the end of the text"),
  refuses("€", "a character that is not in Latin-1"),
]);

export const utf8TerminatedLimitsTestSuite = suite("string_limits_utf8_terminated", "UTF-8 that ends at a zero", terminated("utf8"), [
  holds("é", [0xC3, 0xA9, 0]),
  refuses("\0é", "a zero at the start of the text"),
  rejects([0xC3, 0], "a sequence that is cut off", "INVALID_UTF8"),
]);

export const utf16TerminatedLimitsTestSuite = suite("string_limits_utf16_terminated", "UTF-16 that ends at a zero", terminated("utf16"), [
  holds("Āa", [1, 0, 0, 0x61, 0, 0]),
  refuses("a\0b", "a zero in the text"),
  rejects([0xD8, 0x3D, 0, 0], "half a surrogate pair"),
]);

// More text than there is room for

export const asciiFixedLimitsTestSuite = suite("string_limits_ascii_fixed", "Four bytes of ASCII", fixed("ascii", 4), [
  holds("abcd", [0x61, 0x62, 0x63, 0x64]),
  refuses("abcde", "one character too many"),
  refuses("a\0b", "a zero, where the text would end"),
  refuses("é", "a character that is not ASCII"),
  rejects([0x61, 0xE9, 0, 0], "a byte that is no ASCII character"),
]);

export const latin1FixedLimitsTestSuite = suite("string_limits_latin1_fixed", "Four bytes of Latin-1", fixed("latin1", 4), [
  holds("éééé", [0xE9, 0xE9, 0xE9, 0xE9]),
  refuses("ééééé", "one character too many"),
  refuses("€", "a character that is not in Latin-1"),
]);

export const utf8FixedLimitsTestSuite = suite("string_limits_utf8_fixed", "Four bytes of UTF-8", fixed("utf8", 4), [
  holds("abé", [0x61, 0x62, 0xC3, 0xA9]),
  refuses("abcé", "four characters that take five bytes"),
  refuses("abc\0", "a zero, where the text would end"),
  rejects([0x61, 0xC3, 0, 0], "a sequence that is cut off", "INVALID_UTF8"),
]);

export const utf16FixedLimitsTestSuite = suite("string_limits_utf16_fixed", "Four bytes of UTF-16", fixed("utf16", 4), [
  holds("😀", [0xD8, 0x3D, 0xDE, 0x00]),
  refuses("abc", "one character too many"),
  refuses("a😀", "two characters that take six bytes"),
  refuses("a\0", "a zero, where the text would end"),
  rejects([0xD8, 0x3D, 0, 0], "half a surrogate pair"),
]);

export const utf16FixedOddTestSuite = defineTestSuite({
  name: "string_limits_utf16_odd",
  description: "Five bytes cannot be filled with UTF-16",
  schema: {
    types: { "Message": { sequence: [{ name: "text", type: "string", kind: "fixed", length: 5, encoding: "utf16" }] } },
  },
  test_type: "Message",
  schema_validation_error: true,
  error_message: "whole number of UTF-16 code units",
  test_cases: [{ description: "is refused", value: { text: "ab" }, bytes: [0, 0x61, 0, 0x62, 0] }],
});

// The other places that hold text

export const stringPlacesLimitsTestSuite = defineTestSuite({
  name: "string_limits_places",
  description: "The same limits for items, named types, optionals and lengths in other fields",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Tag": { type: "string", kind: "fixed", length: 2, encoding: "ascii" },
      "Message": {
        sequence: [
          { name: "tags", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Tag" } },
          { name: "names", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "string", kind: "null_terminated", encoding: "latin1" } },
          { name: "note", type: "optional", value_type: { type: "string", kind: "fixed", length: 3, encoding: "utf8" } },
          { name: "size", type: "uint8", computed: { type: "length_of", target: "text" } },
          { name: "text", type: "string", kind: "field_referenced", length_field: "size", encoding: "ascii" },
        ],
      },
    },
  } as any,
  test_type: "Message",
  test_cases: [
    {
      description: "text that fits everywhere",
      value: { tags: ["ab", "c"], names: ["é", ""], note: "é!", text: "ok" },
      decoded_value: { tags: ["ab", "c"], names: ["é", ""], note: "é!", size: 2, text: "ok" },
      bytes: [2, 0x61, 0x62, 0x63, 0, 2, 0xE9, 0, 0, 1, 0xC3, 0xA9, 0x21, 2, 0x6F, 0x6B],
    },
    { description: "an item of a named type that is too long", value: { tags: ["ab", "abc"], names: [], note: "", text: "" }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "an item with a zero", value: { tags: [], names: ["a\0"], note: "", text: "" }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "an optional that is too long", value: { tags: [], names: [], note: "éé", text: "" }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "text behind its length that is not ASCII", value: { tags: [], names: [], note: "", text: "é" }, bytes: [], should_error_on_encode: true, error_code: "INVALID_VALUE" },
    { description: "bytes behind their length that are not ASCII", value: undefined, bytes: [0, 0, 0, 1, 0xE9], should_error: true, error_code: "INVALID_ENCODING" },
  ],
});

/** JSON has no way to pass these to the other languages, whose strings mostly cannot hold them either. */
export async function runUnpairedSurrogateTests() {
  const { encodeText } = await import("../../runtime/bit-stream.js");
  const checks = (["utf8", "utf16", "latin1", "ascii"] as const).flatMap((encoding) =>
    ["\uD83D", "a\uDE00b", "\uDE00\uD83D"].map((text) => {
      const description = `${JSON.stringify(text)} is no text in ${encoding}`;
      try {
        const bytes = encodeText(text, encoding, "big_endian");
        return { description, passed: false, message: `Encoded as ${[...bytes]}` };
      } catch (error: any) {
        return error.code === "INVALID_VALUE" ? { description, passed: true } : { description, passed: false, message: String(error) };
      }
    }));
  const passed = checks.filter((check) => check.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
