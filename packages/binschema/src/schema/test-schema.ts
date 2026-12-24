import { z } from "zod";
import { BinarySchemaSchema } from "./binary-schema.js";
import { ErrorCode } from "../runtime/errors.js";

/**
 * Test Case Schema
 *
 * Defines test cases for binary schemas with expected encoded output.
 * Tests are bidirectional: encode(value) → bytes/bits, decode(bytes/bits) → value
 */

/**
 * Single test case
 */
export const TestCaseSchema = z.object({
  description: z.string(),

  // The input value to encode (primitive, object, array, etc.)
  // Optional for error test cases (which only test decode)
  value: z.any().optional(),

  // Expected decoded value (if different from encoded value)
  // Used for computed fields where decode output includes fields omitted from encode input
  decoded_value: z.any().optional(),

  // Expected encoded output (provide one or both)
  bytes: z.array(
    z.number().int().min(0).max(255)
  ).optional(),

  bits: z.array(
    z.number().int().min(0).max(1) // Enforce 0 or 1
  ).optional(),

  // Optional: chunk sizes for streaming tests
  // If provided, bytes will be delivered in chunks of these sizes
  // Example: [3, 5, 10] means first chunk 3 bytes, second chunk 5 bytes, etc.
  chunkSizes: z.array(z.number().int().min(1)).optional(),

  // Optional: round-trip only (encode → decode == value), no byte assertion.
  // Used for runtime-dependent encodings whose exact bytes aren't stable across
  // implementations (e.g. a real `deflate` codec on a compressed region).
  // Requires `value` only; `bytes`/`bits` are not needed.
  // `just test-interop` has every language decode what the others encoded.
  round_trip_only: z.boolean().optional(),

  // Optional: only decode `bytes`, which some encoder may write differently.
  decode_only: z.boolean().optional(),

  // Optional: expect this test to error during decode
  should_error: z.boolean().optional(),

  // Optional: expect this test to error during encode
  should_error_on_encode: z.boolean().optional(),

  // Optional: the value leaves out a conditional field whose condition holds. In
  // Go such a field is a plain value and the zero value stands for "left out" as
  // well, so the Go harness reports the case instead of running it.
  needs_absent_value: z.boolean().optional(),

  // The code of the expected error, which is the same in every language
  error_code: z.enum(ErrorCode).optional(),

  // Optional: expected error message (partial match). Only TypeScript has these messages.
  error_message: z.string().optional(),
}).refine(
  (data) => (data.error_code !== undefined) === Boolean(data.should_error || data.should_error_on_encode),
  { message: "A test that expects an error needs the error_code of it, and no other test has one" },
).refine(
  (data) => {
    // Encoding error tests need value (to try encoding) but not bytes
    if (data.should_error_on_encode) {
      return data.value !== undefined;
    }
    // Round-trip-only tests need value only (bytes are runtime-dependent)
    if (data.round_trip_only) {
      return data.value !== undefined;
    }
    // Normal test cases need value AND (bytes or bits)
    if (!data.should_error) {
      return data.value !== undefined && (data.bytes !== undefined || data.bits !== undefined);
    }
    // Decoding error test cases only need bytes to try decoding (no value needed)
    return data.bytes !== undefined;
  },
  {
    message: "Normal tests need value + (bytes or bits). Encoding error tests need value only. Decoding error tests need bytes only. Round-trip-only tests need value only.",
  }
).refine(
  (data) => {
    // If chunkSizes provided, validate they sum to bytes.length
    if (data.chunkSizes && data.bytes) {
      const totalChunkSize = data.chunkSizes.reduce((sum, size) => sum + size, 0);
      return totalChunkSize === data.bytes.length;
    }
    return true;
  },
  {
    message: "chunkSizes must sum to exactly bytes.length",
  }
);
export type TestCase = z.infer<typeof TestCaseSchema>;

/**
 * Test suite for a binary schema
 */
export const TestSuiteSchema = z.object({
  name: z.string(),
  description: z.string().optional(),

  // The schema being tested
  schema: BinarySchemaSchema,

  // Type name to test (from schema.types)
  test_type: z.string(),

  // Test cases (omit for schema validation error tests)
  // Supports both "test_cases" and "tests" as field names
  test_cases: z.array(TestCaseSchema).min(1).optional(),
  tests: z.array(TestCaseSchema).min(1).optional(),

  // Optional: expect schema validation to fail
  schema_validation_error: z.boolean().optional(),

  // Optional: expected schema validation error message (partial match)
  error_message: z.string().optional(),
}).transform((data) => {
  // Normalize: if "tests" is provided but not "test_cases", copy it over
  if (data.tests && !data.test_cases) {
    return { ...data, test_cases: data.tests, tests: undefined };
  }
  return data;
}).refine(
  (data) => {
    // Either have test_cases OR be a schema validation error test
    const hasTests = (data.test_cases !== undefined && data.test_cases.length > 0) ||
                     (data.tests !== undefined && data.tests.length > 0);
    return hasTests || data.schema_validation_error === true;
  },
  {
    message: "Must provide either test_cases/tests or schema_validation_error=true",
  }
);
export type TestSuite = z.infer<typeof TestSuiteSchema>;

/**
 * Helper function to define a test suite with type checking
 *
 * Note: We validate but return the original object to preserve getters
 * (Zod 4 recursive schemas use getters which don't survive .parse())
 */
export function defineTestSuite(suite: TestSuite): TestSuite {
  TestSuiteSchema.parse(suite); // Validate
  return suite; // Return original with getters intact
}
