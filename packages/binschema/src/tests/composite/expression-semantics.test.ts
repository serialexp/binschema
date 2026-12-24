// ABOUTME: What `conditional`, `when` and `count_expr` mean, the same in every language
// ABOUTME: Rounding, division by zero, mixed widths, truthiness, absent fields and 64-bit limits

import { defineTestSuite } from "../../schema/test-schema.js";

const config = { endianness: "big_endian" } as const;

/** -3 / 2 is -1, not -2; a negative count is an error. */
export const countTruncationTestSuite = defineTestSuite({
  name: "expression_count_truncation",
  description: "Division in a count truncates toward zero, also below it",
  schema: {
    config,
    types: {
      Counted: {
        sequence: [
          { name: "a", type: "uint8" },
          { name: "b", type: "uint8" },
          { name: "c", type: "uint8" },
          { name: "items", type: "array", kind: "computed_count", count_expr: "(a - b) / 2 + c", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Counted",
  test_cases: [
    { description: "(1 - 4) / 2 + 3 = 2", value: { a: 1, b: 4, c: 3, items: [7, 8] }, bytes: [1, 4, 3, 7, 8] },
    { description: "(4 - 1) / 2 + 0 = 1", value: { a: 4, b: 1, c: 0, items: [7] }, bytes: [4, 1, 0, 7] },
    { description: "(0 - 4) / 2 + 1 = -1 is an error", value: undefined, bytes: [0, 4, 1, 7, 8, 9], should_error: true, error_code: "INVALID_VALUE", error_message: "count" },
  ],
});

export const countRemainderTestSuite = defineTestSuite({
  name: "expression_count_remainder",
  description: "The remainder has the sign of its left side",
  schema: {
    config,
    types: {
      Counted: {
        sequence: [
          { name: "a", type: "uint8" },
          { name: "b", type: "uint8" },
          { name: "items", type: "array", kind: "computed_count", count_expr: "(a - b) % 4 + 3", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Counted",
  test_cases: [
    { description: "(0 - 5) % 4 + 3 = 2", value: { a: 0, b: 5, items: [7, 8] }, bytes: [0, 5, 7, 8] },
    { description: "(5 - 0) % 4 + 3 = 4", value: { a: 5, b: 0, items: [1, 2, 3, 4] }, bytes: [5, 0, 1, 2, 3, 4] },
  ],
});

export const countDivisionByZeroTestSuite = defineTestSuite({
  name: "expression_count_division_by_zero",
  description: "A count that divides by zero is an error, not a crash",
  schema: {
    config,
    types: {
      Counted: {
        sequence: [
          { name: "total", type: "uint8" },
          { name: "per", type: "uint8" },
          { name: "items", type: "array", kind: "computed_count", count_expr: "total / per", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Counted",
  test_cases: [
    { description: "7 / 3 = 2", value: { total: 7, per: 3, items: [1, 2] }, bytes: [7, 3, 1, 2] },
    { description: "7 / 0 is an error", value: undefined, bytes: [7, 0, 1, 2], should_error: true, error_code: "INVALID_VALUE", error_message: "count" },
  ],
});

export const countWideTestSuite = defineTestSuite({
  name: "expression_count_wide",
  description: "A count over 64-bit fields is exact, and one that leaves 64 bits an error",
  schema: {
    config,
    types: {
      Counted: {
        sequence: [
          { name: "end", type: "uint64" },
          { name: "start", type: "uint64" },
          { name: "scale", type: "uint8" },
          { name: "items", type: "array", kind: "computed_count", count_expr: "(end - start) * scale", items: { type: "uint8" } },
        ],
      },
    },
  },
  test_type: "Counted",
  test_cases: [
    {
      description: "(2^64-1 - (2^64-3)) * 1 = 2",
      value: { end: 0xFFFFFFFFFFFFFFFFn, start: 0xFFFFFFFFFFFFFFFDn, scale: 1, items: [5, 6] },
      bytes: [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFD, 1, 5, 6],
    },
    {
      description: "2^63 * 2 does not fit",
      value: undefined,
      bytes: [0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 5, 6],
      should_error: true,
      error_code: "INVALID_VALUE",
      error_message: "count",
    },
  ],
});

export const conditionDivisionTestSuite = defineTestSuite({
  name: "expression_condition_division",
  description: "A comparison that divides by zero is neither true nor false",
  schema: {
    config,
    types: {
      Divided: {
        sequence: [
          { name: "total", type: "uint8" },
          { name: "per", type: "uint8" },
          { name: "same", type: "uint8", conditional: "total / per == 2" },
          { name: "other", type: "uint8", conditional: "!(total / per == 2)" },
          { name: "either", type: "uint8", conditional: "total / per == 2 || per == 0" },
        ],
      },
    },
  },
  test_type: "Divided",
  test_cases: [
    { description: "7 / 3 == 2", value: { total: 7, per: 3, same: 0xA1, either: 0xA3 }, bytes: [7, 3, 0xA1, 0xA3] },
    { description: "7 / 2 != 2", value: { total: 7, per: 2, other: 0xA2 }, bytes: [7, 2, 0xA2] },
    { description: "7 / 0", value: { total: 7, per: 0, either: 0xA3 }, bytes: [7, 0, 0xA3] },
  ],
});

export const conditionMixedWidthsTestSuite = defineTestSuite({
  name: "expression_condition_mixed_widths",
  description: "Fields of different widths and signs compare by value",
  schema: {
    config,
    types: {
      Mixed: {
        sequence: [
          { name: "a", type: "uint8" },
          { name: "b", type: "uint32" },
          { name: "c", type: "uint64" },
          { name: "d", type: "int16" },
          { name: "e", type: "int64" },
          { name: "a_is_b", type: "uint8", conditional: "a == b" },
          { name: "d_below_a", type: "uint8", conditional: "d < a" },
          { name: "e_below_c", type: "uint8", conditional: "e < c" },
          { name: "beyond_a", type: "uint8", conditional: "a < 300 && d > -300 && a != -1" },
        ],
      },
    },
  },
  test_type: "Mixed",
  test_cases: [
    {
      description: "Negative values are below the unsigned ones, 2^63 is above every signed one",
      value: { a: 5, b: 5, c: 0x8000000000000000n, d: -1, e: -1n, a_is_b: 1, d_below_a: 2, e_below_c: 3, beyond_a: 4 },
      bytes: [5, 0, 0, 0, 5, 0x80, 0, 0, 0, 0, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 1, 2, 3, 4],
    },
    {
      description: "261 is not 5",
      value: { a: 5, b: 261, c: 0n, d: 5, e: 0n, beyond_a: 4 },
      bytes: [5, 0, 0, 1, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0, 0, 4],
    },
  ],
});

export const conditionTruthinessTestSuite = defineTestSuite({
  name: "expression_condition_truthiness",
  description: "An integer is true when it is not zero, wherever it is in the condition",
  schema: {
    config,
    types: {
      Truthy: {
        sequence: [
          { name: "flags", type: "uint8" },
          { name: "count", type: "uint16" },
          { name: "on", type: "bool" },
          { name: "both", type: "uint8", conditional: "flags & 1 && count" },
          { name: "not_masked", type: "uint8", conditional: "!(flags & 2)" },
          { name: "either", type: "uint8", conditional: "flags & 4 || on" },
          { name: "none", type: "uint8", conditional: "!count" },
          { name: "strict", type: "uint8", conditional: "(flags & 0x0F) === 3 && count !== 9" },
          { name: "flipped", type: "uint8", conditional: "!(flags & 1 && on == true) && (flags | 8) != (flags ^ 8)" },
          { name: "as_number", type: "uint8", conditional: "on == 1" },
        ],
      },
    },
  },
  test_type: "Truthy",
  test_cases: [
    {
      // 3 | 8 == 3 ^ 8, so `flipped` is out
      description: "flags 3, count 256, off",
      value: { flags: 3, count: 256, on: false, both: 1, strict: 5 },
      bytes: [3, 1, 0, 0, 1, 5],
    },
    {
      // 12 | 8 = 12, 12 ^ 8 = 4
      description: "flags 12, count 0, on",
      value: { flags: 12, count: 0, on: true, not_masked: 2, either: 3, none: 4, flipped: 6, as_number: 7 },
      bytes: [12, 0, 0, 1, 2, 3, 4, 6, 7],
    },
    {
      description: "flags 1, count 9, on",
      value: { flags: 1, count: 9, on: true, both: 1, not_masked: 2, either: 3, as_number: 7 },
      bytes: [1, 0, 9, 1, 1, 2, 3, 7],
    },
  ],
});

export const conditionAbsentParentTestSuite = defineTestSuite({
  name: "expression_condition_absent_parent",
  description: "A comparison with a field that is not there is neither true nor false",
  schema: {
    config,
    types: {
      Header: { sequence: [{ name: "flags", type: "uint8" }, { name: "level", type: "uint8", conditional: "flags & 0x10" }] },
      Parented: {
        sequence: [
          { name: "has", type: "uint8" },
          { name: "header", type: "Header", conditional: "has == 1" },
          { name: "masked", type: "uint8", conditional: "header.flags & 1" },
          { name: "not_masked", type: "uint8", conditional: "!(header.flags & 1)" },
          { name: "either", type: "uint8", conditional: "header.flags != 1 || has == 0" },
          { name: "leaf", type: "uint8", conditional: "header.level < 5" },
        ],
      },
    },
  },
  test_type: "Parented",
  test_cases: [
    { description: "No header", value: { has: 0, either: 0xA3 }, bytes: [0, 0xA3] },
    { description: "A header with the bit", value: { has: 1, header: { flags: 1 }, masked: 0xA1 }, bytes: [1, 1, 0xA1] },
    {
      description: "A header without the bit, but with a level",
      value: { has: 1, header: { flags: 0x10, level: 4 }, not_masked: 0xA2, either: 0xA3, leaf: 0xA4 },
      bytes: [1, 0x10, 4, 0xA2, 0xA3, 0xA4],
    },
  ],
});

export const conditionWideTestSuite = defineTestSuite({
  name: "expression_condition_wide",
  description: "64-bit fields keep all their bits",
  schema: {
    config,
    types: {
      Wide: {
        sequence: [
          { name: "a", type: "uint64" },
          { name: "b", type: "uint64" },
          { name: "next", type: "uint8", conditional: "a - b == 1" },
          { name: "before", type: "uint8", conditional: "b - a == -1" },
          { name: "sum", type: "uint8", conditional: "a + b > 0" },
          { name: "top", type: "uint8", conditional: "a & 0x8000000000000000" },
        ],
      },
    },
  },
  test_type: "Wide",
  test_cases: [
    {
      description: "2^64-1 and 2^64-2, whose sum does not fit in 64 bits",
      value: { a: 0xFFFFFFFFFFFFFFFFn, b: 0xFFFFFFFFFFFFFFFEn, next: 1, before: 2, top: 4 },
      bytes: [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFE, 1, 2, 4],
    },
    {
      description: "0 and 3",
      value: { a: 0n, b: 3n, sum: 3 },
      bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 3],
    },
  ],
});

export const conditionFieldTypesTestSuite = defineTestSuite({
  name: "expression_condition_field_types",
  description: "Bitfield members, enums, varints, aliases, optionals and strings in a condition",
  schema: {
    config,
    types: {
      Kind: { type: "enum", repr: "uint8", variants: { plain: 1, packed: 2 } },
      Level: { type: "uint16" },
      Typed: {
        sequence: [
          { name: "flags", type: "bitfield", size: 8, fields: [{ name: "mode", offset: 0, size: 4 }, { name: "rest", offset: 4, size: 4 }] },
          { name: "kind", type: "Kind" },
          { name: "size", type: "varlength", encoding: "leb128" },
          { name: "level", type: "Level" },
          { name: "maybe", type: "optional", value_type: "uint8" },
          { name: "tag", type: "string", kind: "fixed", length: 2, encoding: "ascii" },
          { name: "by_mode", type: "uint8", conditional: "flags.mode + flags.rest == 3" },
          { name: "by_kind", type: "uint8", conditional: "kind == 2" },
          { name: "by_size", type: "uint8", conditional: "size > level" },
          { name: "by_level", type: "uint8", conditional: "level >= 2" },
          { name: "by_maybe", type: "uint8", conditional: "maybe != 7" },
          { name: "by_tag", type: "uint8", conditional: "tag == 'OK' || tag == \"HI\"" },
          { name: "by_other_tag", type: "uint8", conditional: "!(tag == 'OK')" },
        ],
      },
    },
  },
  test_type: "Typed",
  test_cases: [
    {
      description: "Everything holds that can hold for OK",
      value: {
        flags: { mode: 1, rest: 2 }, kind: 2, size: 300, level: 2, maybe: 6, tag: "OK",
        by_mode: 1, by_kind: 2, by_size: 3, by_level: 4, by_maybe: 5, by_tag: 6,
      },
      bytes: [0x12, 2, 0xAC, 0x02, 0, 2, 1, 6, 0x4F, 0x4B, 1, 2, 3, 4, 5, 6],
    },
    {
      description: "An optional without a value is not different from 7 either",
      value: { flags: { mode: 0, rest: 0 }, kind: 1, size: 0, level: 0, maybe: undefined, tag: "NO", by_other_tag: 7 },
      decoded_value: { flags: { mode: 0, rest: 0 }, kind: 1, size: 0, level: 0, tag: "NO", by_other_tag: 7 },
      bytes: [0, 1, 0, 0, 0, 0, 0x4E, 0x4F, 7],
    },
  ],
});

/** The fields of a condition behind every wrapper that a generated type can have around them. */
export const wrappedFieldsTestSuite = defineTestSuite({
  name: "expression_condition_wrapped_fields",
  description: "Conditions on aliases, optionals and strings inside a conditional struct",
  schema: {
    config,
    types: {
      Code: { type: "uint8" },
      Name: { type: "string", kind: "fixed", length: 2, encoding: "ascii" },
      Switch: { type: "bool" },
      Inner: {
        sequence: [
          { name: "code", type: "Code" },
          { name: "maybe", type: "optional", value_type: "uint8" },
          { name: "name", type: "Name" },
        ],
      },
      Outer: {
        sequence: [
          { name: "flags", type: "uint8" },
          { name: "inner", type: "Inner", conditional: "flags & 1" },
          { name: "on", type: "Switch" },
          { name: "by_code", type: "uint8", conditional: "inner.code + 1 > 255" },
          { name: "by_maybe", type: "uint8", conditional: "inner.maybe == 3" },
          { name: "by_name", type: "uint8", conditional: "inner.name == 'OK'" },
          { name: "by_on", type: "uint8", conditional: "on" },
          { name: "by_off", type: "uint8", conditional: "!on" },
        ],
      },
    },
  },
  test_type: "Outer",
  test_cases: [
    {
      description: "All there",
      value: {
        flags: 1, inner: { code: 255, maybe: 3, name: "OK" }, on: true,
        by_code: 1, by_maybe: 2, by_name: 3, by_on: 5,
      },
      bytes: [1, 255, 1, 3, 0x4F, 0x4B, 1, 1, 2, 3, 5],
    },
    { description: "No struct there", value: { flags: 0, on: false, by_off: 6 }, bytes: [0, 0, 6] },
    {
      description: "Optional without a value",
      value: { flags: 1, inner: { code: 1, name: "NO" }, on: true, by_on: 5 },
      bytes: [1, 1, 0, 0x4E, 0x4F, 1, 5],
    },
  ],
});

/** A `when` has the same expressions, over the peeked value. */
export const whenExpressionTestSuite = defineTestSuite({
  name: "expression_when_peek",
  description: "A when with arithmetic, masks and negation",
  schema: {
    config,
    types: {
      Two: { sequence: [{ name: "tag", type: "uint8" }, { name: "two", type: "uint8" }] },
      Odd: { sequence: [{ name: "tag", type: "uint8" }, { name: "odd", type: "uint8" }] },
      Even: { sequence: [{ name: "tag", type: "uint8" }, { name: "even", type: "uint8" }] },
      Holder: {
        sequence: [
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { peek: "uint8" },
            variants: [
              { when: "value / 16 == 2", type: "Two" },
              { when: "value & 1", type: "Odd" },
              { when: "!(value & 1) && value !== 0", type: "Even" },
            ],
          },
        ],
      },
    },
  },
  test_type: "Holder",
  test_cases: [
    { description: "0x2F / 16 == 2", value: { body: { type: "Two", value: { tag: 0x2F, two: 9 } } }, bytes: [0x2F, 9] },
    { description: "0x31 is odd", value: { body: { type: "Odd", value: { tag: 0x31, odd: 9 } } }, bytes: [0x31, 9] },
    { description: "0x32 is even", value: { body: { type: "Even", value: { tag: 0x32, even: 9 } } }, bytes: [0x32, 9] },
    { description: "0 is no variant", value: undefined, bytes: [0, 9], should_error: true, error_code: "INVALID_VARIANT" },
  ],
});

export const whenStringTestSuite = defineTestSuite({
  name: "expression_when_string",
  description: "A when with several strings",
  schema: {
    config,
    types: {
      Short: { sequence: [{ name: "short", type: "uint8" }] },
      Long: { sequence: [{ name: "long", type: "uint16" }] },
      Holder: {
        sequence: [
          { name: "tag", type: "string", kind: "fixed", length: 2, encoding: "ascii" },
          {
            name: "body",
            type: "discriminated_union",
            discriminator: { field: "tag" },
            variants: [
              { when: "value == 'S1' || value == 'S2'", type: "Short" },
              { when: "!(value == 'XX')", type: "Long" },
            ],
          },
        ],
      },
    },
  },
  test_type: "Holder",
  test_cases: [
    { description: "S2", value: { tag: "S2", body: { type: "Short", value: { short: 9 } } }, bytes: [0x53, 0x32, 9] },
    { description: "LL", value: { tag: "LL", body: { type: "Long", value: { long: 9 } } }, bytes: [0x4C, 0x4C, 0, 9] },
    { description: "XX is no variant", value: undefined, bytes: [0x58, 0x58, 0, 9], should_error: true, error_code: "INVALID_VARIANT" },
  ],
});
