import { TestSuite, TestCase } from "../schema/test-schema.js";
import { generateTypeScript } from "../generators/typescript.js";
import { decoderClassName, encoderClassName } from "../generators/typescript/type-utils.js";
import { validateSchema, formatValidationErrors } from "../schema/validator.js";
import { writeFileSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import kleur from "kleur";

// Generated code imports the runtime by relative path, so it has to land in the
// directory run-tests.ts copies the runtime into, whatever the caller's cwd is.
const GENERATED_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../.generated");

/**
 * Test Runner
 *
 * Runs test suites by:
 * 1. Generating TypeScript code from schema
 * 2. Compiling to JavaScript
 * 3. Dynamically importing generated code
 * 4. Running encode/decode tests
 * 5. Comparing results with expected bytes/bits
 */

/**
 * Stringify with BigInt support
 * Converts BigInt to string with 'n' suffix
 */
function stringifyWithBigInt(value: any): string {
  return JSON.stringify(value, (key, val) =>
    typeof val === 'bigint' ? val.toString() + 'n' : val
  );
}

export interface TestResult {
  testSuite: string;
  passed: number;
  failed: number;
  failures: TestFailure[];
  phase: "schema" | "generation" | "execution" | "pass";
  /** What the encoder wrote for each `round_trip_only` case, by its description. */
  encodings?: Encodings;
}

export type Encodings = Record<string, number[]>;

export interface TestFailure {
  description: string;
  type: "encode" | "decode" | "validation" | "generation";
  expected: number[] | string;
  actual: number[] | string;
  message: string;
}

/**
 * Run a test suite
 */
export async function runTestSuite(suite: TestSuite, summaryMode = false): Promise<TestResult> {
  // Normalize: support both "tests" and "test_cases" field names
  const suiteAny = suite as any;
  if (suiteAny.tests && !suite.test_cases) {
    suite = { ...suite, test_cases: suiteAny.tests };
  }

  const result: TestResult = {
    testSuite: suite.name,
    passed: 0,
    failed: 0,
    failures: [],
    phase: "pass",
  };

  // Validate schema before generation
  const validation = validateSchema(suite.schema);
  if (!validation.valid) {
    // Don't log immediately - will be shown in Final Results

    // If this is a schema validation error test, this is expected
    if (suite.schema_validation_error) {
      const messages = validation.errors.map((error) => error.message);
      if (!suite.error_message || messages.some((message) => message.includes(suite.error_message!))) {
        result.passed = 1;
        result.phase = "pass";
        return result;
      }
      // Rejected for another reason than the one the suite is about.
      result.phase = "schema";
      result.failed = 1;
      result.failures.push({
        description: "Schema validation",
        type: "validation",
        expected: [],
        actual: [],
        message: `Expected a schema error with "${suite.error_message}", got: ${messages.join("; ")}`,
      });
      return result;
    }

    // Otherwise, unexpected schema validation failure
    result.phase = "schema";
    result.failed = suite.test_cases?.length ?? 0;
    const validationErrorMessage = formatValidationErrors(validation);
    for (const testCase of suite.test_cases ?? []) {
      result.failures.push({
        description: testCase.description,
        type: "validation",
        expected: [],
        actual: [],
        message: `Schema validation failed:\n${validationErrorMessage}`,
      });
    }
    return result;
  }

  // If this is a schema validation error test but schema passed, that's wrong
  if (suite.schema_validation_error) {
    result.phase = "schema";
    result.failed = 1;
    result.failures.push({
      description: "Schema validation",
      type: "validation",
      expected: [],
      actual: [],
      message: "Expected schema validation to fail, but it passed",
    });
    return result;
  }

  // Generate TypeScript code. If any test case in the suite uses chunked
  // streaming (`chunkSizes`), enable the streaming codegen so the runner's
  // streaming test path has a `decode{TypeName}Stream` to call.
  const needsStreaming = (suite.test_cases ?? []).some(tc => Array.isArray((tc as any).chunkSizes));
  let generatedCode: string;
  try {
    generatedCode = generateTypeScript(suite.schema, {
      addEncoderLogs: !!process.env.DEBUG_ENCODE,
      generate_streaming: needsStreaming,
    });
  } catch (error) {
    // Don't log immediately - will be shown in Final Results
    result.phase = "generation";
    result.failed = suite.test_cases?.length ?? 0;
    const errorMessage = error instanceof Error ? error.message : String(error);
    for (const testCase of suite.test_cases ?? []) {
      result.failures.push({
        description: testCase.description,
        type: "generation",
        expected: [],
        actual: [],
        message: `Code generation failed: ${errorMessage}`,
      });
    }
    return result;
  }

  // Write to .generated directory (use suite.name to avoid collisions between variants)
  mkdirSync(GENERATED_DIR, { recursive: true });
  const genFile = join(GENERATED_DIR, `${suite.name}.ts`);
  writeFileSync(genFile, generatedCode);

  // Dynamically import generated TypeScript code (bun supports .ts natively)
  // Force fresh import by adding timestamp to bypass cache
  let generatedModule: any;
  try {
    generatedModule = await import(pathToFileURL(genFile).href + `?t=${Date.now()}`);
  } catch (error) {
    // Report against this suite instead of aborting the whole run.
    result.phase = "generation";
    result.failed = Math.max(1, suite.test_cases?.length ?? 0);
    result.failures.push({
      description: "Generated code loads",
      type: "generation",
      expected: [],
      actual: [],
      message: `Generated code failed to load: ${error}`,
    });
    return result;
  }

  // Get encoder/decoder class names (use test_type, not first type in schema)
  const typeName = suite.test_type;
  const EncoderClass = generatedModule[encoderClassName(typeName)];
  const DecoderClass = generatedModule[decoderClassName(typeName)];

  if (!EncoderClass || !DecoderClass) {
    // Don't log immediately - will be shown in Final Results
    result.phase = "generation";
    result.failed = suite.test_cases?.length ?? 0;
    for (const testCase of suite.test_cases ?? []) {
      result.failures.push({
        description: testCase.description,
        type: "generation",
        expected: [],
        actual: [],
        message: `Could not find ${encoderClassName(typeName)} or ${decoderClassName(typeName)} in generated code`,
      });
    }
    return result;
  }

  // Check if test type has instance fields (position-based random access)
  const testTypeDef = (suite.schema.types as any)?.[typeName];
  const hasInstanceFields = testTypeDef && (testTypeDef.instances?.length ?? 0) > 0;

  // Run each test case
  for (const testCase of suite.test_cases ?? []) {
    // Run standard encode/decode test
    const testResult = await runTestCase(testCase, EncoderClass, DecoderClass, hasInstanceFields || testCase.decode_only);
    if (testResult.encoded) (result.encodings ??= {})[testCase.description] = testResult.encoded;
    if (testResult.passed) {
      result.passed++;
    } else {
      result.failed++;
      result.failures.push(...testResult.failures);
    }

    // If chunkSizes provided, also run streaming test
    if (testCase.chunkSizes && testCase.bytes) {
      const streamResult = await runStreamingTestCase(
        testCase,
        EncoderClass,
        DecoderClass,
        typeName,
        generatedModule
      );
      if (streamResult.passed) {
        result.passed++;
      } else {
        result.failed++;
        result.failures.push(...streamResult.failures);
      }
    }
  }

  // Mark phase as execution if there were failures during test execution
  if (result.failed > 0) {
    result.phase = "execution";
  }

  return result;
}

/**
 * Create a mock ReadableStream that delivers bytes in chunks
 */
function createChunkedStream(fullData: Uint8Array, chunkSizes: number[]): ReadableStream<Uint8Array> {
  let offset = 0;
  let chunkIndex = 0;

  return new ReadableStream({
    pull(controller) {
      if (offset >= fullData.length) {
        controller.close();
        return;
      }

      const chunkSize = chunkSizes[chunkIndex % chunkSizes.length];
      const end = Math.min(offset + chunkSize, fullData.length);
      const chunk = fullData.slice(offset, end);

      controller.enqueue(chunk);
      offset = end;
      chunkIndex++;
    }
  });
}

/**
 * Run streaming test case
 * Tests that data can be decoded when delivered in chunks
 */
async function runStreamingTestCase(
  testCase: TestCase,
  EncoderClass: any,
  DecoderClass: any,
  typeName: string,
  generatedModule: any
): Promise<{ passed: boolean; failures: TestFailure[] }> {
  const failures: TestFailure[] = [];

  try {
    const fullData = new Uint8Array(testCase.bytes!);
    const stream = createChunkedStream(fullData, testCase.chunkSizes!);
    const reader = stream.getReader();

    // Try to find streaming decoder function
    const streamDecoderFn = generatedModule[`decode${typeName}Stream`];

    if (!streamDecoderFn) {
      // `chunkSizes` asks for a streaming decode, so a missing decoder is a failure.
      return {
        passed: false,
        failures: [{
          description: `${testCase.description} (streaming)`,
          type: "generation",
          expected: `decode${typeName}Stream`,
          actual: "",
          message: `No streaming decoder was generated for ${typeName}`,
        }],
      };
    }

    // Decode using streaming API
    const items: any[] = [];
    for await (const item of streamDecoderFn(reader)) {
      items.push(item);
    }

    // Compare decoded items with expected value. For wrapper-struct test
    // cases (the streaming codegen pattern), the test value is `{ <arrayField>:
    // [...] }` — extract the inner array. Otherwise fall back to the raw
    // value (test cases that already pass items directly).
    let expectedItems: any[];
    if (Array.isArray(testCase.value)) {
      expectedItems = testCase.value;
    } else if (testCase.value && typeof testCase.value === "object") {
      const keys = Object.keys(testCase.value);
      if (keys.length === 1 && Array.isArray((testCase.value as any)[keys[0]])) {
        expectedItems = (testCase.value as any)[keys[0]];
      } else {
        expectedItems = [testCase.value];
      }
    } else {
      expectedItems = [testCase.value];
    }

    if (!deepEqual(items, expectedItems)) {
      failures.push({
        description: `${testCase.description} (streaming with chunks ${testCase.chunkSizes!.join(',')})`,
        type: "decode",
        expected: stringifyWithBigInt(expectedItems),
        actual: stringifyWithBigInt(items),
        message: "Streaming decode does not match expected value",
      });
    }

  } catch (error) {
    failures.push({
      description: `${testCase.description} (streaming)`,
      type: "decode",
      expected: stringifyWithBigInt(testCase.value),
      actual: "",
      message: `Streaming exception: ${error}`,
    });
  }

  return {
    passed: failures.length === 0,
    failures,
  };
}

/**
 * Run a single test case
 */
async function runTestCase(
  testCase: TestCase,
  EncoderClass: any,
  DecoderClass: any,
  skipEncoding: boolean = false
): Promise<{ passed: boolean; failures: TestFailure[]; encoded?: number[] }> {
  const failures: TestFailure[] = [];

  // Handle encoding error test cases (should_error_on_encode = true)
  if (testCase.should_error_on_encode) {
    try {
      const encoder = new EncoderClass();
      const encoded = encoder.encode(testCase.value);

      // If we got here, encode didn't throw - that's a failure
      failures.push({
        description: testCase.description,
        type: "validation",
        expected: `Error containing: ${testCase.error_message || "any error"}`,
        actual: `Encoded successfully to ${Array.from(encoded).length} bytes`,
        message: "Expected encode to throw an error, but it succeeded",
      });
    } catch (error) {
      // Error was thrown - check if message matches (if error_message specified)
      if (testCase.error_message) {
        const errorStr = String(error);
        if (!errorStr.includes(testCase.error_message)) {
          logger.debug(`Error message mismatch for "${testCase.description}":`);
          logger.debug(`  Expected substring: "${testCase.error_message}"`);
          logger.debug(`  Actual error: "${errorStr}"`);
          failures.push({
            description: testCase.description,
            type: "validation",
            expected: `Error containing: ${testCase.error_message}`,
            actual: errorStr,
            message: "Error was thrown but message doesn't match expected",
          });
        }
      }
      // Otherwise, any error is success
    }

    return {
      passed: failures.length === 0,
      failures,
    };
  }

  // Handle decoding error test cases (should_error = true)
  if (testCase.should_error) {
    try {
      if (testCase.bytes) {
        const decoder = new DecoderClass(new Uint8Array(testCase.bytes));
        const decoded = decoder.decode();

        // If we got here, decode didn't throw - that's a failure
        failures.push({
          description: testCase.description,
          type: "validation",
          expected: `Error containing: ${testCase.error_message || "any error"}`,
          actual: stringifyWithBigInt(decoded),
          message: "Expected decode to throw an error, but it succeeded",
        });
      }
    } catch (error) {
      // Error was thrown - check if message matches (if error_message specified)
      if (testCase.error_message) {
        const errorStr = String(error);
        if (!errorStr.includes(testCase.error_message)) {
          logger.debug(`Error message mismatch for "${testCase.description}":`);
          logger.debug(`  Expected substring: "${testCase.error_message}"`);
          logger.debug(`  Actual error: "${errorStr}"`);
          failures.push({
            description: testCase.description,
            type: "validation",
            expected: `Error containing: ${testCase.error_message}`,
            actual: errorStr,
            message: "Error was thrown but message doesn't match expected",
          });
        }
      }
      // Otherwise, any error is success
    }

    return {
      passed: failures.length === 0,
      failures,
    };
  }

  // Round-trip-only test case: encode → decode == value, no byte assertion.
  // Used for runtime-dependent encodings (e.g. real deflate) whose exact bytes
  // aren't stable across implementations.
  if (testCase.round_trip_only) {
    const debugTest = process.env.DEBUG_TEST === "1" || process.env.DEBUG_TEST === "true";
    let encoded: Uint8Array | undefined;
    try {
      const encoder = new EncoderClass();
      encoded = new Uint8Array(encoder.encode(testCase.value));
      failures.push(...checkCalculatedSize(EncoderClass, testCase, encoded.length));
      const decoder = new DecoderClass(encoded);
      const decoded = decoder.decode();
      const expectedDecoded = testCase.decoded_value !== undefined ? testCase.decoded_value : testCase.value;
      if (!deepEqual(decoded, expectedDecoded)) {
        failures.push({
          description: testCase.description,
          type: "decode",
          expected: stringifyWithBigInt(expectedDecoded),
          actual: stringifyWithBigInt(decoded),
          message: "Round-trip decode does not match expected value",
        });
      }
    } catch (error) {
      if (debugTest && error instanceof Error) {
        logger.debug("Round-trip exception stack:", error.stack);
      }
      failures.push({
        description: testCase.description,
        type: "encode",
        expected: stringifyWithBigInt(testCase.value),
        actual: "",
        message: `Round-trip exception: ${error}`,
      });
    }
    return { passed: failures.length === 0, failures, encoded: encoded && Array.from(encoded) };
  }

  // Normal test case (not error test)
  const format = testCase.bytes ? "bytes" : "bits";
  const debugTest = process.env.DEBUG_TEST === "1" || process.env.DEBUG_TEST === "true";

  try {
    // Test encoding (skip for types with instance fields - they're decode-only)
    if (!skipEncoding) {
      const encoder = new EncoderClass();

      if (debugTest) {
        logger.debug(`\n=== DEBUG: ${testCase.description} ===`);
        logger.debug("Input value:", stringifyWithBigInt(testCase.value));
      }

      let encoded: number[];
      let expected: number[];

      if (format === "bytes") {
        // Byte-level encoding
        encoded = Array.from(encoder.encode(testCase.value));
        expected = testCase.bytes!;
        failures.push(...checkCalculatedSize(EncoderClass, testCase, encoded.length));

        if (debugTest) {
          logger.debug("Expected bytes:", expected);
          logger.debug("Encoded bytes:", encoded);
          logger.debug("Match:", arraysEqual(encoded, expected));
        }
      } else {
        // Bit-level encoding - use finishBits() method
        encoder.encode(testCase.value);
        encoded = encoder.finishBits();
        expected = testCase.bits!;

        if (debugTest) {
          logger.debug("Expected bits:", expected);
          logger.debug("Encoded bits:", encoded);
          logger.debug("Match:", arraysEqual(encoded, expected));
        }
      }

      if (!arraysEqual(encoded, expected)) {
        failures.push({
          description: testCase.description,
          type: "encode",
          expected: expected,
          actual: encoded,
          message: `Encoded ${format} do not match`,
        });
      }
    }

    // Test decoding (round-trip)
    if (testCase.bytes) {
      const decoder = new DecoderClass(new Uint8Array(testCase.bytes));
      const decoded = decoder.decode();

      // Use decoded_value if present (for computed fields), otherwise use value
      const expectedDecoded = testCase.decoded_value !== undefined ? testCase.decoded_value : testCase.value;

      if (!deepEqual(decoded, expectedDecoded)) {
        failures.push({
          description: testCase.description,
          type: "decode",
          expected: stringifyWithBigInt(expectedDecoded),
          actual: stringifyWithBigInt(decoded),
          message: "Decoded value does not match expected",
        });
      }
    }
  } catch (error) {
    if (debugTest) {
      logger.debug("Exception during test:", error);
      if (error instanceof Error) {
        logger.debug("Stack trace:", error.stack);
      }
    }
    failures.push({
      description: testCase.description,
      type: "encode",
      expected: testCase.bytes || testCase.bits || [],
      actual: [],
      message: `Exception: ${error}`,
    });
  }

  return {
    passed: failures.length === 0,
    failures,
  };
}

/**
 * `calculateSize(value)` has to be the length of `encode(value)`: computed
 * lengths and pre-allocated buffers are built on it.
 */
function checkCalculatedSize(EncoderClass: any, testCase: TestCase, encodedLength: number): TestFailure[] {
  const fail = (actual: string): TestFailure[] => [{
    description: testCase.description,
    type: "encode",
    expected: String(encodedLength),
    actual,
    message: "calculateSize does not match the encoded length",
  }];
  try {
    const size = new EncoderClass().calculateSize(testCase.value);
    return size === encodedLength ? [] : fail(String(size));
  } catch (error) {
    return fail(`Exception: ${error}`);
  }
}

/**
 * Convert bytes to bits for comparison
 */
function bytesToBits(bytes: number[]): number[] {
  const bits: number[] = [];
  for (const byte of bytes) {
    for (let i = 7; i >= 0; i--) {
      bits.push((byte >> i) & 1);
    }
  }
  return bits;
}

/**
 * Compare two arrays for equality
 */
function arraysEqual<T>(a: T[], b: T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Whether a decoded number is the expected one. NaN equals NaN and the two zeros
 * differ. The expected value of a float32 field may be stated with more digits
 * than the field can hold, so rounding it to a float32 is allowed too.
 */
function sameNumber(decoded: number, expected: number): boolean {
  return Object.is(decoded, expected)
    || (!Number.isInteger(expected) && Object.is(decoded, Math.fround(expected)));
}

/**
 * Deep equality comparison of a decoded value `a` with the expected value `b`
 */
function deepEqual(a: any, b: any): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return sameNumber(a, b);
  }
  if (a === b) return true;

  // Special handling for bigint - allow comparison between bigint and number
  if (typeof a === "bigint" || typeof b === "bigint") {
    // Convert both to bigint for comparison
    try {
      const bigA = typeof a === "bigint" ? a : BigInt(a);
      const bigB = typeof b === "bigint" ? b : BigInt(b);
      return bigA === bigB;
    } catch {
      return false;
    }
  }

  if (typeof a !== typeof b) return false;
  if (typeof a !== "object" || a === null || b === null) return false;

  // Handle arrays
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  // Handle objects
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;

  for (const key of keysA) {
    if (!keysB.includes(key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }

  return true;
}

import { logger } from "../logger.js";

interface FunctionTestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

interface FunctionTestResult {
  name: string;
  passed: number;
  failed: number;
  checks?: FunctionTestCheck[];
}

/**
 * Pretty print test results
 */
export function printTestResults(results: TestResult[], functionResults: FunctionTestResult[] = [], summaryMode = false, failuresOnly = false): void {
  let totalPassed = 0;
  let totalFailed = 0;
  let schemaErrors = 0;
  let generationErrors = 0;
  let executionFailures = 0;

  for (const result of results) {
    totalPassed += result.passed;
    totalFailed += result.failed;

    // Count by phase
    if (result.phase === "schema") {
      schemaErrors++;
    } else if (result.phase === "generation") {
      generationErrors++;
    } else if (result.phase === "execution") {
      executionFailures++;
    }

    // Skip passing tests if --failures flag is set
    if (failuresOnly && result.failed === 0) {
      continue;
    }

    if (result.failed > 0) {
      // Show failures with condensed header
      logger.info(`${kleur.blue(result.testSuite)} (${kleur.green('✓')} ${result.passed} passed, ${kleur.red('✗')} ${result.failed} failed):`);
      for (const failure of result.failures) {
        // Format multi-line messages with proper indentation
        const lines = failure.message.split('\n');
        logger.info(`    - ${kleur.yellow(failure.description)}: ${lines[0]}`);
        // Indent continuation lines
        for (let i = 1; i < lines.length; i++) {
          if (lines[i].trim()) { // Skip empty lines
            logger.info(`      ${lines[i]}`);
          }
        }

        // Show expected vs actual only for actual byte/value tests
        if (failure.type === "encode") {
          logger.info(`      Expected bytes: [${failure.expected}]`);
          logger.info(`      Actual bytes:   [${failure.actual}]`);
        } else if (failure.type === "decode") {
          logger.info(`      Expected: ${failure.expected}`);
          logger.info(`      Actual:   ${failure.actual}`);
        }
        // For validation/generation errors, the message already contains the details
      }
    } else if (result.passed > 0) {
      // Show passing tests on a single line
      logger.info(`${kleur.blue(result.testSuite)} (${kleur.green('✓')} ${result.passed} passed)`);
    }
  }

  // Show function test results in Final Results
  for (const funcResult of functionResults) {
    // Skip passing tests if --failures flag is set
    if (failuresOnly && funcResult.failed === 0) {
      continue;
    }

    if (funcResult.failed > 0) {
      // Show failures with condensed header
      logger.info(`${kleur.blue(funcResult.name)} (${kleur.green('✓')} ${funcResult.passed} passed, ${kleur.red('✗')} ${funcResult.failed} failed):`);
      // Show failed checks in the same format as binary test failures
      if (funcResult.checks) {
        for (const check of funcResult.checks) {
          if (!check.passed) {
            // Format multi-line messages with proper indentation
            if (check.message) {
              const lines = check.message.split('\n');
              logger.info(`    - ${kleur.yellow(check.description)}: ${lines[0]}`);
              // Indent continuation lines
              for (let i = 1; i < lines.length; i++) {
                if (lines[i].trim()) { // Skip empty lines
                  logger.info(`      ${lines[i]}`);
                }
              }
            } else {
              logger.info(`    - ${kleur.yellow(check.description)}`);
            }
          }
        }
      }
    } else if (funcResult.passed > 0) {
      // Show passing tests on a single line
      logger.info(`${kleur.blue(funcResult.name)} (${kleur.green('✓')} ${funcResult.passed} passed)`);
    }
  }

  // Calculate totals
  let functionTestsPassed = 0;
  let functionTestsFailed = 0;
  for (const funcResult of functionResults) {
    functionTestsPassed += funcResult.passed;
    functionTestsFailed += funcResult.failed;
  }

  // Calculate totals including function tests
  const allTestsPassed = totalPassed + functionTestsPassed;
  const allTestsFailed = totalFailed + functionTestsFailed;

  // Count non-empty test suites
  const nonEmptyResults = results.filter(r => r.passed > 0 || r.failed > 0);
  const nonEmptyFunctionResults = functionResults.filter(fr => fr.passed > 0 || fr.failed > 0);
  const totalTests = nonEmptyResults.length + nonEmptyFunctionResults.length;

  // Count suites with failures
  const suitesWithFailures = results.filter(r => r.failed > 0).length + functionResults.filter(fr => fr.failed > 0).length;

  // Print combined summary
  if (!summaryMode) {
    logger.info(`\nTotal: ${kleur.green(allTestsPassed)} passed, ${allTestsFailed === 0 ? kleur.green(allTestsFailed) : kleur.red(allTestsFailed)} failed`);
  }

  logger.always(`${totalTests} test suites, ${kleur.green(allTestsPassed)} passed, ${allTestsFailed === 0 ? kleur.green(allTestsFailed) : kleur.red(allTestsFailed)} failed, ${schemaErrors === 0 ? kleur.green(schemaErrors) : kleur.red(schemaErrors)} schema errors, ${generationErrors === 0 ? kleur.green(generationErrors) : kleur.red(generationErrors)} generation errors, ${suitesWithFailures === 0 ? kleur.green(suitesWithFailures) : kleur.red(suitesWithFailures)} suites with failures`);
}
