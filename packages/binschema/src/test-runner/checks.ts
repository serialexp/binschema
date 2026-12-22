// ABOUTME: Turns a table of expected results into the checks that the test runner reports
// ABOUTME: For tests of functions, as opposed to suites of values and bytes

import { isDeepStrictEqual, inspect } from "node:util";

export interface TestResult {
  passed: number;
  failed: number;
  checks: Array<{ description: string; passed: boolean; message?: string }>;
}

/** Compare what `actual` makes of each test with its `expected`. */
export function runChecks<T extends { name: string; expected: unknown }>(tests: T[], actual: (test: T) => unknown): TestResult {
  const checks = tests.map(test => {
    try {
      const result = actual(test);
      return isDeepStrictEqual(result, test.expected)
        ? { description: test.name, passed: true }
        : { description: test.name, passed: false, message: `Expected ${inspect(test.expected, { depth: 6 })}, got ${inspect(result, { depth: 6 })}` };
    } catch (error) {
      return { description: test.name, passed: false, message: `Exception: ${error instanceof Error ? error.message : error}` };
    }
  });
  const passed = checks.filter(check => check.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
