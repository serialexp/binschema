// ABOUTME: Tests for the size that length_of fields get of a field that depends on what is written before it
// ABOUTME: A length must never say something else than the size that the field turns out to have

import { FieldSize } from "../../runtime/encode-context.js";
import { runChecks, type TestResult } from "../../test-runner/checks.js";

/** What `use` makes of a field size whose measured value it can change with `set`. */
const placed = (use: (size: FieldSize, set: (next: number) => void) => unknown) => () => {
  let next = 4;
  return use(new FieldSize(() => next, true), (value) => { next = value; });
};

const outcome = (run: () => unknown): unknown => {
  try {
    return run();
  } catch {
    return "error";
  }
};

const tests: Array<{ name: string; actual: () => unknown; expected: unknown }> = [
  {
    name: "a length behind the field has the size it was written with",
    actual: placed((size, set) => {
      const before = size.get();
      size.written(32);
      set(2);
      return [before, size.get()];
    }),
    expected: [4, 4],
  },
  {
    name: "a length in front of the field that turns out wrong is an error",
    actual: placed((size) => {
      size.get();
      return outcome(() => size.written(16));
    }),
    expected: "error",
  },
  {
    name: "a size from a trial run is measured again for the message",
    actual: placed((size, set) => {
      const trial = size.get(true);
      set(3);
      return [trial, size.get()];
    }),
    expected: [4, 3],
  },
  {
    name: "a size that only a trial run asked for may differ, and counts whole bytes",
    actual: placed((size) => {
      size.get(true);
      size.written(17);
      return size.get();
    }),
    expected: 3,
  },
  {
    name: "a length in the field has the size from before the field started",
    actual: placed((size, set) => {
      size.get(true);
      set(5);
      size.starts();
      set(2);
      return size.get();
    }),
    expected: 5,
  },
  {
    name: "a length in what is being measured gets the stand-in",
    actual: () => {
      const size: FieldSize = new FieldSize(() => 1 + size.get(false, 7));
      return size.get();
    },
    expected: 8,
  },
  {
    name: "a length of variable width in what is being measured is an error",
    actual: () => {
      const size: FieldSize = new FieldSize(() => 1 + size.get());
      return outcome(() => size.get());
    },
    expected: "error",
  },
];

export function runFieldSizeTests(): TestResult {
  return runChecks(tests, (test) => test.actual());
}
