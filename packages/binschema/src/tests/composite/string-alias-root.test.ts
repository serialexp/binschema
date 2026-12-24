import { defineTestSuite } from "../../schema/test-schema.js";

/**
 * A named string as the whole message, in each way a string can tell its own length. Go
 * has no struct for such a type, and had no way to encode or decode one on its own.
 */
const textMessage = (definition: object) => ({
  config: { endianness: "big_endian" as const },
  types: { Text: { type: "string" as const, ...definition } },
}) as any;

export const stringAliasRootNullTerminatedTestSuite = defineTestSuite({
  name: "string_alias_root_null_terminated",
  description: "A null-terminated UTF-8 string as the message",
  schema: textMessage({ kind: "null_terminated", encoding: "utf8" }),
  test_type: "Text",
  test_cases: [
    { description: "Characters of one to four bytes", value: "aé€😀", bytes: [0x61, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0] },
    { description: "Empty", value: "", bytes: [0] },
    { description: "No terminator", value: undefined, bytes: [0x61, 0x62], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const stringAliasRootUtf16TestSuite = defineTestSuite({
  name: "string_alias_root_utf16",
  description: "A UTF-16 string behind its length in bytes as the message",
  schema: textMessage({ kind: "length_prefixed", length_type: "uint16", encoding: "utf16" }),
  test_type: "Text",
  test_cases: [
    { description: "A surrogate pair", value: "a😀", bytes: [0, 6, 0, 0x61, 0xd8, 0x3d, 0xde, 0x00] },
    { description: "Shorter than its length", value: undefined, bytes: [0, 4, 0, 0x61], should_error: true, error_code: "INCOMPLETE_DATA" },
  ],
});

export const stringAliasRootFixedTestSuite = defineTestSuite({
  name: "string_alias_root_fixed",
  description: "A string of a fixed length as the message",
  schema: textMessage({ kind: "fixed", length: 4, encoding: "ascii" }),
  test_type: "Text",
  test_cases: [
    { description: "Filled up with zeros", value: "ab", bytes: [0x61, 0x62, 0, 0] },
    { description: "All of it", value: "abcd", bytes: [0x61, 0x62, 0x63, 0x64] },
  ],
});
