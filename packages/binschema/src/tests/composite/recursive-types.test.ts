// ABOUTME: Types that contain themselves, directly or through another type.
// ABOUTME: Covers every way a recursive type can end and the limit on how deep a decoded value may go.

import { defineTestSuite } from "../../schema/test-schema.js";

/** How deep decoders let values of recursive types nest unless told otherwise. */
const LIMIT = 128;

/** `levels` of a value nested in itself, built from the innermost one out. */
function nest<T>(levels: number, innermost: T, wrap: (inner: T) => T): T {
  let value = innermost;
  for (let level = 1; level < levels; level++) value = wrap(value);
  return value;
}

/** `bytes`, `times` times over. */
function repeat(times: number, bytes: number[]): number[] {
  return Array.from({ length: times }, () => bytes).flat();
}

export const recursiveConditionalTestSuite = defineTestSuite({
  name: "recursive_conditional",
  description: "Linked list whose next node is present when a flag says so",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Node": {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "has_next", type: "uint8" },
          { name: "next", type: "Node", conditional: "has_next == 1" },
        ],
      },
    },
  },
  test_type: "Node",
  test_cases: [
    {
      description: "One node",
      value: { id: 1, has_next: 0 },
      bytes: [1, 0],
    },
    {
      description: "Three nodes",
      value: { id: 1, has_next: 1, next: { id: 2, has_next: 1, next: { id: 3, has_next: 0 } } },
      bytes: [1, 1, 2, 1, 3, 0],
    },
    {
      description: "As deep as allowed",
      value: nest<object>(LIMIT, { id: 5, has_next: 0 }, (next) => ({ id: 5, has_next: 1, next })),
      bytes: [...repeat(LIMIT - 1, [5, 1]), 5, 0],
    },
    {
      description: "One level too deep",
      value: { id: 5, has_next: 0 },
      bytes: [...repeat(LIMIT, [5, 1]), 5, 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const recursiveOptionalTestSuite = defineTestSuite({
  name: "recursive_optional",
  description: "Linked list whose next node is an optional",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Node": {
        sequence: [
          { name: "id", type: "uint16" },
          { name: "next", type: "optional", value_type: "Node" },
        ],
      },
    },
  },
  test_type: "Node",
  test_cases: [
    {
      description: "One node",
      value: { id: 0x0102 },
      bytes: [1, 2, 0],
    },
    {
      description: "Three nodes",
      value: { id: 1, next: { id: 2, next: { id: 3 } } },
      bytes: [0, 1, 1, 0, 2, 1, 0, 3, 0],
    },
    {
      description: "As deep as allowed",
      value: nest<object>(LIMIT, { id: 5 }, (next) => ({ id: 5, next })),
      bytes: [...repeat(LIMIT - 1, [0, 5, 1]), 0, 5, 0],
    },
    {
      description: "One level too deep",
      value: { id: 5 },
      bytes: [...repeat(LIMIT, [0, 5, 1]), 0, 5, 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const recursiveArrayTestSuite = defineTestSuite({
  name: "recursive_array",
  description: "Tree whose children are an array of trees",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Tree": {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "children", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Tree" } },
        ],
      },
    },
  },
  test_type: "Tree",
  test_cases: [
    {
      description: "A leaf",
      value: { id: 1, children: [] },
      bytes: [1, 0],
    },
    {
      description: "Two levels",
      value: { id: 1, children: [{ id: 2, children: [{ id: 3, children: [] }] }, { id: 4, children: [] }] },
      bytes: [1, 2, 2, 1, 3, 0, 4, 0],
    },
    {
      description: "More siblings than levels allowed",
      value: { id: 1, children: Array.from({ length: 200 }, () => ({ id: 2, children: [] })) },
      bytes: [1, 200, ...repeat(200, [2, 0])],
    },
    {
      description: "As deep as allowed",
      value: nest<object>(LIMIT, { id: 5, children: [] }, (child) => ({ id: 5, children: [child] })),
      bytes: [...repeat(LIMIT - 1, [5, 1]), 5, 0],
    },
    {
      description: "One level too deep",
      value: { id: 5, children: [] },
      bytes: [...repeat(LIMIT, [5, 1]), 5, 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const recursiveUnionTestSuite = defineTestSuite({
  name: "recursive_union",
  description: "Expression tree: a union with a variant that holds two of the same union",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Literal": {
        sequence: [
          { name: "tag", type: "uint8", const: 1 },
          { name: "number", type: "uint8" },
        ],
      },
      "Add": {
        sequence: [
          { name: "tag", type: "uint8", const: 2 },
          { name: "lhs", type: "Expr" },
          { name: "rhs", type: "Expr" },
        ],
      },
      "Expr": {
        type: "discriminated_union",
        discriminator: { peek: "uint8" },
        variants: [
          { when: "value == 1", type: "Literal" },
          { when: "value == 2", type: "Add" },
        ],
      },
      "Program": {
        sequence: [
          { name: "version", type: "uint8" },
          { name: "body", type: "Expr" },
        ],
      },
    },
  } as any,
  test_type: "Program",
  test_cases: [
    {
      description: "A literal",
      value: { version: 9, body: { type: "Literal", value: { number: 5 } } },
      decoded_value: { version: 9, body: { type: "Literal", value: { tag: 1, number: 5 } } },
      bytes: [9, 1, 5],
    },
    {
      description: "(1 + 2) + 3",
      value: {
        version: 9,
        body: {
          type: "Add",
          value: {
            lhs: {
              type: "Add",
              value: { lhs: { type: "Literal", value: { number: 1 } }, rhs: { type: "Literal", value: { number: 2 } } },
            },
            rhs: { type: "Literal", value: { number: 3 } },
          },
        },
      },
      decoded_value: {
        version: 9,
        body: {
          type: "Add",
          value: {
            tag: 2,
            lhs: {
              type: "Add",
              value: {
                tag: 2,
                lhs: { type: "Literal", value: { tag: 1, number: 1 } },
                rhs: { type: "Literal", value: { tag: 1, number: 2 } },
              },
            },
            rhs: { type: "Literal", value: { tag: 1, number: 3 } },
          },
        },
      },
      bytes: [9, 2, 2, 1, 1, 1, 2, 1, 3],
    },
    {
      // Only `Add` contains itself, so the literals do not count.
      description: "One level too deep",
      value: { version: 9, body: { type: "Literal", value: { number: 5 } } },
      bytes: [9, ...repeat(LIMIT + 1, [2]), ...repeat(LIMIT + 2, [1, 5])],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "As deep as allowed",
      value: {
        version: 9,
        body: nest<object>(LIMIT + 1, { type: "Literal", value: { number: 5 } }, (lhs) => ({
          type: "Add",
          value: { lhs, rhs: { type: "Literal", value: { number: 5 } } },
        })),
      },
      decoded_value: {
        version: 9,
        body: nest<object>(LIMIT + 1, { type: "Literal", value: { tag: 1, number: 5 } }, (lhs) => ({
          type: "Add",
          value: { tag: 2, lhs, rhs: { type: "Literal", value: { tag: 1, number: 5 } } },
        })),
      },
      bytes: [9, ...repeat(LIMIT, [2]), ...repeat(LIMIT + 1, [1, 5])],
    },
  ],
});

export const recursiveMutualTestSuite = defineTestSuite({
  name: "recursive_mutual",
  description: "Two types that contain each other",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Folder": {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "entries", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Entry" } },
        ],
      },
      "Entry": {
        sequence: [
          { name: "size", type: "uint8" },
          { name: "folder", type: "optional", value_type: "Folder" },
        ],
      },
    },
  },
  test_type: "Folder",
  test_cases: [
    {
      description: "A folder with a file and a folder",
      value: { id: 1, entries: [{ size: 7 }, { size: 8, folder: { id: 2, entries: [{ size: 9 }] } }] },
      bytes: [1, 2, 7, 0, 8, 1, 2, 1, 9, 0],
    },
    {
      // Folders and entries both count, so a folder in a folder is two levels.
      description: "As deep as allowed",
      value: nest<object>(LIMIT / 2, { id: 5, entries: [{ size: 6 }] }, (folder) => ({ id: 5, entries: [{ size: 6, folder }] })),
      bytes: [...repeat(LIMIT / 2 - 1, [5, 1, 6, 1]), 5, 1, 6, 0],
    },
    {
      description: "One level too deep",
      value: { id: 5, entries: [] },
      bytes: [...repeat(LIMIT / 2, [5, 1, 6, 1]), 5, 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const recursiveChoiceTestSuite = defineTestSuite({
  name: "recursive_choice",
  description: "Lists of a choice between a number and another list",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Num": {
        sequence: [
          { name: "tag", type: "uint8", const: 1 },
          { name: "number", type: "uint16" },
        ],
      },
      "List": {
        sequence: [
          { name: "tag", type: "uint8", const: 2 },
          {
            name: "items",
            type: "array",
            kind: "length_prefixed",
            length_type: "uint8",
            items: { type: "choice", choices: [{ type: "Num" }, { type: "List" }] },
          },
        ],
      },
    },
  },
  test_type: "List",
  test_cases: [
    {
      description: "[1, [], [2]]",
      value: {
        tag: 2,
        items: [
          { type: "Num", tag: 1, number: 1 },
          { type: "List", tag: 2, items: [] },
          { type: "List", tag: 2, items: [{ type: "Num", tag: 1, number: 2 }] },
        ],
      },
      bytes: [2, 3, 1, 0, 1, 2, 0, 2, 1, 1, 0, 2],
    },
    {
      description: "As deep as allowed",
      value: {
        tag: 2,
        items: [nest<object>(LIMIT - 1, { type: "List", tag: 2, items: [] }, (inner) => ({ type: "List", tag: 2, items: [inner] }))],
      },
      bytes: [...repeat(LIMIT - 1, [2, 1]), 2, 0],
    },
    {
      description: "One level too deep",
      value: { tag: 2, items: [] },
      bytes: [...repeat(LIMIT, [2, 1]), 2, 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

// The `store` codec keeps each region as it is, behind its size (written twice).
function storedBoxes(levels: number): number[] {
  let bytes = [5, 0];
  for (let level = 1; level < levels; level++) {
    const size = [bytes.length >> 8, bytes.length & 0xff];
    bytes = [5, 1, ...size, ...size, ...bytes];
  }
  return bytes;
}

export const recursiveCompressedTestSuite = defineTestSuite({
  name: "recursive_compressed",
  description: "Compressed regions that contain one another: the limit holds across the decoders of the regions",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Box": {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "full", type: "uint8" },
          {
            name: "inner",
            type: "compressed",
            codec: "store",
            value_type: "Box",
            size_type: "uint16",
            length_type: "uint16",
            conditional: "full == 1",
          },
        ],
      },
    },
  },
  test_type: "Box",
  test_cases: [
    {
      description: "Two boxes",
      value: { id: 1, full: 1, inner: { id: 2, full: 0 } },
      bytes: [1, 1, 0, 2, 0, 2, 2, 0],
    },
    {
      description: "As deep as allowed",
      value: nest<object>(LIMIT, { id: 5, full: 0 }, (inner) => ({ id: 5, full: 1, inner })),
      bytes: storedBoxes(LIMIT),
    },
    {
      description: "One level too deep",
      value: { id: 5, full: 0 },
      bytes: storedBoxes(LIMIT + 1),
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const recursiveAliasTestSuite = defineTestSuite({
  name: "recursive_alias",
  description: "An array type whose items are arrays of the same type, with no struct in between",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Nested": { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Nested" } },
      "Holder": {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "root", type: "Nested" },
        ],
      },
    },
  } as any,
  test_type: "Holder",
  test_cases: [
    {
      description: "[[], [[]]]",
      value: { id: 7, root: [[], [[]]] },
      bytes: [7, 2, 0, 1, 0],
    },
    {
      description: "As deep as allowed",
      value: { id: 7, root: nest<unknown[]>(LIMIT, [], (inner) => [inner]) },
      bytes: [7, ...repeat(LIMIT - 1, [1]), 0],
    },
    {
      description: "One level too deep",
      value: { id: 7, root: [] },
      bytes: [7, ...repeat(LIMIT, [1]), 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const recursiveNamedAliasTestSuite = defineTestSuite({
  name: "recursive_named_alias",
  description: "A type that contains itself under another name: the alias adds no level of its own",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Node": {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "has_next", type: "uint8" },
          { name: "next", type: "NextNode", conditional: "has_next == 1" },
        ],
      },
      "NextNode": { type: "Node" },
    },
  } as any,
  test_type: "Node",
  test_cases: [
    {
      description: "Three nodes",
      value: { id: 1, has_next: 1, next: { id: 2, has_next: 1, next: { id: 3, has_next: 0 } } },
      bytes: [1, 1, 2, 1, 3, 0],
    },
    {
      description: "As deep as allowed",
      value: nest<object>(LIMIT, { id: 5, has_next: 0 }, (next) => ({ id: 5, has_next: 1, next })),
      bytes: [...repeat(LIMIT - 1, [5, 1]), 5, 0],
    },
    {
      description: "One level too deep",
      value: { id: 5, has_next: 0 },
      bytes: [...repeat(LIMIT, [5, 1]), 5, 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const recursiveConstTestSuite = defineTestSuite({
  name: "recursive_const",
  description: "A recursive type with a fixed field, held by conditional, optional and compressed fields",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Node": {
        sequence: [
          { name: "tag", type: "uint8", const: 7 },
          { name: "flags", type: "uint8" },
          { name: "next", type: "Node", conditional: "flags == 1" },
          { name: "packed", type: "compressed", codec: "store", value_type: "Node", size_type: "uint8", length_type: "uint8", conditional: "flags == 2" },
          { name: "other", type: "optional", value_type: "Node" },
        ],
      },
    },
  } as any,
  test_type: "Node",
  test_cases: [
    {
      description: "One node",
      value: { flags: 0 },
      decoded_value: { tag: 7, flags: 0 },
      bytes: [7, 0, 0],
    },
    {
      description: "Every field holds a node",
      value: { flags: 1, next: { flags: 2, packed: { flags: 0 } }, other: { flags: 0 } },
      decoded_value: {
        tag: 7,
        flags: 1,
        next: { tag: 7, flags: 2, packed: { tag: 7, flags: 0 } },
        other: { tag: 7, flags: 0 },
      },
      bytes: [7, 1, 7, 2, 3, 3, 7, 0, 0, 0, 1, 7, 0, 0],
    },
    {
      description: "One level too deep",
      value: { flags: 0 },
      bytes: [...repeat(LIMIT, [7, 1]), 7, 0, ...repeat(LIMIT + 1, [0])],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const recursivePointerTestSuite = defineTestSuite({
  name: "recursive_pointer",
  description: "A name that is text or a pointer to another name",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Text": { type: "string", kind: "length_prefixed", length_type: "uint8", encoding: "utf8" },
      "Pointer": {
        type: "back_reference",
        storage: "uint16",
        offset_mask: "0x3FFF",
        offset_from: "message_start",
        target_type: "Name",
        endianness: "big_endian",
      },
      "Name": {
        type: "discriminated_union",
        discriminator: { peek: "uint8" },
        variants: [
          { when: "value < 0xC0", type: "Text" },
          { when: "value >= 0xC0", type: "Pointer" },
        ],
      },
      "Message": {
        sequence: [
          { name: "first", type: "Name" },
          { name: "second", type: "Name" },
        ],
      },
    },
  } as any,
  test_type: "Message",
  test_cases: [
    {
      description: "Two texts",
      value: { first: { type: "Text", value: "a" }, second: { type: "Text", value: "b" } },
      bytes: [1, 97, 1, 98],
    },
    {
      description: "A pointer to itself",
      value: { first: { type: "Text", value: "a" }, second: { type: "Text", value: "b" } },
      bytes: [1, 97, 0xc0, 2],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
    {
      description: "Two pointers to each other",
      value: { first: { type: "Text", value: "a" }, second: { type: "Text", value: "b" } },
      bytes: [0xc0, 2, 0xc0, 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

// Generated TypeScript calls these types `Error_` and `Map_`

export const recursiveReservedNameTestSuite = defineTestSuite({
  name: "recursive_reserved_name",
  description: "The limit also holds for a struct that is renamed because its name is taken",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Error": {
        sequence: [
          { name: "code", type: "uint8" },
          { name: "has_cause", type: "uint8" },
          { name: "cause", type: "Error", conditional: "has_cause == 1" },
        ],
      },
    },
  },
  test_type: "Error",
  test_cases: [
    {
      description: "Error with a cause",
      value: { code: 1, has_cause: 1, cause: { code: 2, has_cause: 0 } },
      bytes: [1, 1, 2, 0],
    },
    {
      description: "One level too deep",
      value: { code: 5, has_cause: 0 },
      bytes: [...repeat(LIMIT, [5, 1]), 5, 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});

export const recursiveReservedAliasTestSuite = defineTestSuite({
  name: "recursive_reserved_alias",
  description: "The limit also holds for an array type that is renamed because its name is taken",
  schema: {
    config: { endianness: "big_endian" },
    types: {
      "Map": { type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Map" } },
      "Holder": {
        sequence: [
          { name: "id", type: "uint8" },
          { name: "root", type: "Map" },
        ],
      },
    },
  },
  test_type: "Holder",
  test_cases: [
    {
      description: "Arrays of arrays",
      value: { id: 7, root: [[], [[]]] },
      bytes: [7, 2, 0, 1, 0],
    },
    {
      description: "One level too deep",
      value: { id: 7, root: [] },
      bytes: [7, ...repeat(LIMIT, [1]), 0],
      should_error: true,
      error_code: "INVALID_VALUE",
    },
  ],
});
