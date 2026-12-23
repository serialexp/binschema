// ABOUTME: Tests the encoder and annotator behind the examples in generated documentation
// ABOUTME: Holds them to every suite of the corpus that they know how to encode

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { annotateWireFormat } from "../../schema/annotate-wire-format.js";
import { encodeValue } from "../../schema/encoder.js";
import { generateHTML } from "../../generators/html.js";
import { protocolOfSchema } from "../../schema/protocol-schema.js";
import { runChecks, type TestResult } from "../../test-runner/checks.js";

const TESTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

const schema: any = {
  config: { endianness: "little_endian", bit_order: "lsb_first" },
  types: {
    Name: { type: "string", kind: "length_prefixed", length_type: "varlength", length_encoding: "leb128" },
    Point: { sequence: [{ name: "x", type: "uint8" }, { name: "y", type: "int16" }] },
    Message: {
      sequence: [
        { name: "id", type: "uint32", endianness: "big_endian" },
        { name: "size", type: "varlength", encoding: "der" },
        { name: "low", type: "bit", size: 3 },
        { name: "high", type: "bit", size: 5 },
        { name: "name", type: "Name" },
        { name: "samples", type: "array", kind: "length_prefixed", length_type: "uint16", items: { type: "uint16" } },
        { name: "points", type: "array", kind: "byte_length_prefixed", length_type: "varlength", items: { type: "Point" } },
        { name: "total", type: "uint64" },
        { name: "wide", type: "string", kind: "null_terminated", encoding: "utf16" },
      ],
    },
  },
};
const message = {
  id: 0x01020304,
  size: 200,
  low: 5,
  high: 17,
  name: "héllo",
  samples: [1, 258],
  points: [{ x: 7, y: -2 }],
  total: 0x0102030405060708n,
  wide: "é",
};
const messageBytes = [
  0x01, 0x02, 0x03, 0x04,
  0x81, 0xc8,
  0x8d, // 10001 101
  0x06, 0x68, 0xc3, 0xa9, 0x6c, 0x6c, 0x6f,
  0x02, 0x00, 0x01, 0x00, 0x02, 0x01,
  0x03, 0x07, 0xfe, 0xff,
  0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01,
  0xe9, 0x00, 0x00, 0x00,
];

export function runExampleEncodingTests(): TestResult {
  return runChecks<{ name: string; run: () => unknown; expected: unknown }>([
    { name: "encodes with the byte and bit order of the schema", run: () => encodeValue(schema, "Message", message), expected: messageBytes },
    {
      name: "annotates varlengths, wide items and nested structs",
      run: () => annotateWireFormat(messageBytes, "Message", schema, message)
        .map(({ offset, length, description }) => `${offset}+${length} ${description}`),
      expected: [
        "0+4 id (uint32): 16909060",
        "4+2 size (varlength der): 200",
        "6+1 Byte 6 (bits): low=5, high=17",
        "7+1 name length (varlength leb128): 6",
        "8+6 name (Name): 'héllo'",
        "14+2 samples length (uint16): 2",
        "16+4 samples (uint16[]): [1,258]",
        "20+1 points length (varlength der): 3",
        "21+1 points[0].x (uint8): 7",
        "22+2 points[0].y (int16): -2",
        "24+8 total (uint64): 72623859790382856",
        "32+2 wide (string): 'é'",
        "34+2 wide terminator (uint16): 0",
      ],
    },
    {
      name: "refuses a value that is missing",
      run: () => {
        try {
          encodeValue(schema, "Point", { x: 1 });
        } catch (error) {
          return (error as Error).message;
        }
      },
      expected: `No value for "Point.y"`,
    },
  ], test => test.run());
}

const protocolSchema: any = {
  config: { endianness: "little_endian" },
  types: {
    Header: { sequence: [{ name: "size", type: "uint16" }, { name: "type", type: "uint8" }, { name: "stream", type: "varlength", encoding: "vlq" }] },
    Ping: { sequence: [{ name: "token", type: "uint16" }] },
  },
  protocol: {
    name: "Test",
    version: "1.0",
    header: "Header",
    header_size_field: "size",
    header_example: { decoded: { type: 1, stream: 300 } },
    discriminator: "type",
    messages: [{ code: "0x01", name: "PING", payload_type: "Ping", example: { description: "A ping", bytes: [5, 0], decoded: { token: 5 } } }],
  },
};

export function runExampleFrameTests(): TestResult {
  const html = generateHTML(protocolSchema, protocolOfSchema(protocolSchema, "test.schema.json"));
  // Tags fall away, so this does not depend on the markup
  const frame = html.slice(html.indexOf("Complete frame with PING")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  return runChecks([
    { name: "the size field counts the rest of the header and the payload", expected: "size (uint16): 5" },
    { name: "a varlength in the header has the size it takes", expected: "stream (varlength vlq): 300" },
    { name: "the payload follows the header", expected: "Bytes 5-6: token (uint16): 5" },
  ], test => (frame.includes(test.expected) ? test.expected : frame.slice(0, 600)));
}

/** Every suite in the test files. */
async function corpus(directory = TESTS_DIR): Promise<any[]> {
  const suites: any[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      suites.push(...await corpus(path));
    } else if (entry.name.endsWith("TestSuite.ts") || entry.name.endsWith(".test.ts")) {
      for (const [name, value] of Object.entries(await import(path))) {
        if (name.endsWith("TestSuite") && value) suites.push(value);
      }
    }
  }
  return suites;
}

/** What this encoder leaves to generated code, by the message it gives. */
const LEFT_OUT = /not supported in examples|^No value for/;

/** The fields of `decoded`, in it and in the structs and arrays inside it, with the values that `given` has for them. */
function asGiven(given: any, decoded: any): any {
  const isStruct = (value: any) => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
  if (Array.isArray(given) && Array.isArray(decoded) && given.length === decoded.length) return given.map((item, index) => asGiven(item, decoded[index]));
  if (!isStruct(given) || !isStruct(decoded)) return given;
  return Object.fromEntries(Object.entries(decoded).map(([name, value]) => [name, name in given ? asGiven(given[name], value) : value]));
}

export async function runExampleEncodingCorpusTests(): Promise<TestResult> {
  const wrong: string[] = [];
  let encoded = 0;
  for (const suite of await corpus()) {
    if (suite.schema_validation_error) continue;
    for (const test of suite.test_cases ?? suite.tests ?? []) {
      if (!test.bytes || test.value === undefined || test.should_error || test.should_error_on_encode) continue;
      // The decoded value has the fields that are on the wire, with the computed ones;
      // what those hold is as it was given
      const value = test.decoded_value ? asGiven(test.value, test.decoded_value) : test.value;
      const where = `${suite.name}: ${test.description}`;
      try {
        const bytes = encodeValue(suite.schema, suite.test_type, value);
        encoded++;
        if (!isDeepStrictEqual(bytes, [...test.bytes])) {
          wrong.push(`${where}: encoded ${bytes} instead of ${test.bytes}`);
          continue;
        }
        // The annotations have to cover all of the bytes, in order
        let end = 0;
        for (const { offset, length } of annotateWireFormat([...test.bytes], suite.test_type, suite.schema, value)) {
          if (offset > end) break;
          end = offset + length;
        }
        if (end !== test.bytes.length) wrong.push(`${where}: annotations end at ${end} of ${test.bytes.length}`);
      } catch (error) {
        if (!LEFT_OUT.test((error as Error).message)) wrong.push(`${where}: ${(error as Error).message}`);
      }
    }
  }
  return runChecks([
    { name: "agrees with the corpus wherever it encodes at all", actual: wrong, expected: [] as string[] },
    { name: "encodes a good part of the corpus", actual: encoded > 400, expected: true },
  ] as Array<{ name: string; actual: unknown; expected: unknown }>, test => test.actual);
}
