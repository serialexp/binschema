// ABOUTME: Tests for the size that length_of fields get of a field or an item that depends on what is written before it
// ABOUTME: A length must never say something else than the size that it turns out to have

import { FieldSize, ItemSizes, summedSize } from "../../runtime/encode-context.js";
import { runChecks, type TestResult } from "../../test-runner/checks.js";

/** What `use` makes of a field size whose measured value it can change with `set`. */
const placed = (use: (size: FieldSize, set: (next: number) => void) => unknown) => () => {
  let next = 4;
  return use(new FieldSize(() => next, true), (value) => { next = value; });
};

/** The same for the sizes of items, in bytes. */
const items = (use: (sizes: ItemSizes, set: (next: number[]) => void) => unknown) => () => {
  let next = [4, 2];
  const sizes: ItemSizes = new ItemSizes(() => next.forEach((size, index) => sizes.itemWritten(index, size * 8, true)));
  return use(sizes, (value) => { next = value; });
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
  {
    name: "items are measured together, and those that are written keep their size",
    actual: items((sizes, set) => {
      const first = sizes.get(0, false);
      sizes.itemWritten(0, 32, false);
      set([9, 9]);
      return [first, sizes.get(0, false), sizes.get(1, false)];
    }),
    expected: [4, 4, 2],
  },
  {
    name: "a length in front of an item that turns out wrong is an error, but not for another item",
    actual: items((sizes) => {
      sizes.get(1, false);
      return [outcome(() => sizes.itemWritten(0, 8, false)), outcome(() => sizes.itemWritten(1, 8, false))];
    }),
    expected: [undefined, "error"],
  },
  {
    name: "sizes from a trial run are measured again for the message, except of items that are in it",
    actual: items((sizes, set) => {
      sizes.itemWritten(0, 24, false);
      const trial = [sizes.get(0, true), sizes.get(1, true)];
      set([7, 5]);
      return [trial, [sizes.get(0, false), sizes.get(1, false)]];
    }),
    expected: [[3, 2], [3, 5]],
  },
  {
    name: "items have the sizes from before the first one started",
    actual: items((sizes, set) => {
      sizes.get(0, true);
      set([6, 6]);
      sizes.starts(false);
      set([1, 1]);
      return [sizes.get(0, false), sizes.get(1, false)];
    }),
    expected: [6, 6],
  },
  {
    name: "an item gets the size of an earlier one while they are measured, and else the stand-in",
    actual: () => {
      const sizes: ItemSizes = new ItemSizes(() => {
        sizes.itemWritten(0, 8 * (1 + sizes.get(1, true, 7)), true);
        sizes.itemWritten(1, 8 * (1 + sizes.get(0, true)), true);
      });
      return [sizes.get(0, false), sizes.get(1, false)];
    },
    expected: [8, 9],
  },
  {
    name: "a sum counts the content of a field if that is known, and else its encoded size",
    actual: () => {
      const sizes = [{ text: new FieldSize(() => 9) }, { text: new FieldSize(() => 4), "text:content": new FieldSize(() => 3), pair: new FieldSize(() => 2) }];
      const size = (levelsUp: number, path: string) => outcome(() => summedSize(sizes, levelsUp, path).get());
      return [size(1, "text"), size(1, "pair"), size(2, "text"), size(2, "pair"), size(3, "text")];
    },
    expected: [3, 2, 9, "error", "error"],
  },
];

export function runFieldSizeTests(): TestResult {
  return runChecks(tests, (test) => test.actual());
}
