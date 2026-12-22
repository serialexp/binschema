// ABOUTME: Tests how the strict-tsc gate compares diagnostics with its baseline
// ABOUTME: A baselined suite used to be free to gain any number of new errors

import { isDeepStrictEqual } from "node:util";
import { compareCounts, countDiagnostics } from "../../test-runner/typecheck-output.js";

export function runTypecheckGateTests() {
  const checks: { description: string; passed: boolean; message?: string }[] = [];
  const same = (description: string, actual: unknown, expected: unknown) => {
    const passed = isDeepStrictEqual(actual, expected);
    checks.push({
      description,
      passed,
      message: passed ? undefined : `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    });
  };

  const diagnostic = (code: number) => ({ code, message: "" });
  same(
    "Counts per suite and code",
    countDiagnostics(new Map([["b", [2345, 2322, 2345].map(diagnostic)], ["a", [diagnostic(18048)]]])),
    { a: { TS18048: 1 }, b: { TS2322: 1, TS2345: 2 } },
  );

  const known = { a: { TS2322: 2 } };
  same("Nothing changed", compareCounts(known, known), { worse: [], better: [] });
  same("One more of a known code", compareCounts(known, { a: { TS2322: 3 } }), {
    worse: ["a: TS2322 2 → 3"],
    better: [],
  });
  same("Another code in a known suite", compareCounts(known, { a: { TS2322: 2, TS2345: 1 } }), {
    worse: ["a: TS2345 0 → 1"],
    better: [],
  });
  same("A new suite", compareCounts(known, { ...known, b: { TS1005: 1 } }), {
    worse: ["b: TS1005 0 → 1"],
    better: [],
  });
  same("A suite that passes now", compareCounts(known, {}), { worse: [], better: ["a: TS2322 2 → 0"] });

  const failed = checks.filter((check) => !check.passed).length;
  return { passed: checks.length - failed, failed, checks };
}
