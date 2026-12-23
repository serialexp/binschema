// ABOUTME: Lengths in front of values that hold lengths themselves, many levels deep
// ABOUTME: An encoder that measures each value anew at every level would need 2^depth steps, and never finish

import { defineTestSuite } from "../../schema/test-schema.js";

const DEPTH = 60;
/** What each body starts with, which no input has: that way Rust computes the lengths in it from the input. */
const MARK = 0x4E;

const bigEndian = (value: number, width: number): number[] =>
  Array.from({ length: width }, (_, i) => Math.floor(value / 2 ** (8 * (width - 1 - i))) % 256);
const leb128 = (value: number): number[] => (value < 128 ? [value] : [(value % 128) + 128, ...leb128(Math.floor(value / 128))]);

interface Shape {
  name: string;
  description: string;
  /** The field with the length, without its name */
  size: object;
  sizeBytes: (length: number) => number[];
  /** Where that field is: next to the body, in a header in front of it, or in the body itself */
  place?: "node" | "head" | "body";
  /** What the body has between its mark and its children, given where the body starts */
  extra?: { fields: object[]; value: object; decoded: (start: number) => object; bytes: (start: number) => number[] };
}

/** A node with a body, which has a node in it, and so on. */
function nested({ name, description, size, sizeBytes, place = "node", extra }: Shape) {
  const levels = Array.from({ length: DEPTH + 1 }, (_, level) => level);
  // What a node takes does not depend on where it is
  const bodyLengths: number[] = [];
  for (const level of levels) {
    const child = level === 0 ? 0 : (place === "body" ? 0 : sizeBytes(bodyLengths[level - 1]).length) + bodyLengths[level - 1];
    bodyLengths.push((place === "body" ? sizeBytes(0).length : 0) + 1 + (extra?.bytes(0).length ?? 0) + 1 + child);
  }

  const bytes: number[] = [];
  const starts: number[] = [];
  for (const level of [...levels].reverse()) {
    if (place === "body") starts[level] = bytes.length;
    bytes.push(...sizeBytes(bodyLengths[level]));
    if (place !== "body") starts[level] = bytes.length;
    bytes.push(MARK, ...(extra?.bytes(starts[level]) ?? []), level === 0 ? 0 : 1);
  }

  let value: object | undefined;
  let decoded: object | undefined;
  for (const level of levels) {
    const size = { size: bodyLengths[level] };
    value = { ...(place === "head" ? { head: {} } : {}), body: { ...extra?.value, children: value ? [value] : [] } };
    decoded = {
      ...(place === "head" ? { head: size } : place === "node" ? size : {}),
      body: { ...(place === "body" ? size : {}), mark: MARK, ...extra?.decoded(starts[level]), children: decoded ? [decoded] : [] },
    };
  }

  const sizeField = { name: "size", ...size, computed: { type: "length_of", target: place === "node" ? "body" : "../body" } };
  const body = { name: "body", type: "Body" };

  return defineTestSuite({
    name,
    description,
    schema: {
      config: { endianness: "big_endian", bit_order: "msb_first" },
      types: {
        "Node": { sequence: place === "node" ? [sizeField, body] : place === "head" ? [{ name: "head", type: "Head" }, body] : [body] },
        ...(place === "head" ? { "Head": { sequence: [sizeField] } } : {}),
        "Body": { sequence: [...(place === "body" ? [sizeField] : []), { name: "mark", type: "uint8", const: MARK }, ...(extra?.fields ?? []), { name: "children", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Node" } }] },
        "Byte": { sequence: [{ name: "value", type: "uint8" }] },
      },
    } as any,
    test_type: "Node",
    test_cases: [{ description: `${DEPTH} levels`, value, decoded_value: decoded, bytes }],
  });
}

const fixed = { size: { type: "uint32" }, sizeBytes: (length: number) => bigEndian(length, 4) };
const varlength = { size: { type: "varlength", encoding: "leb128" }, sizeBytes: leb128 };

const bits = {
  fields: [{ name: "high", type: "bit", size: 2 }, { name: "low", type: "bit", size: 6 }],
  value: { high: 1, low: 2 }, decoded: () => ({ high: 1, low: 2 }), bytes: () => [0x42],
};
/** Only compressing it tells how many bytes it takes. */
const region = {
  fields: [{ name: "packed", type: "compressed", codec: "store", size_type: "uint8", length_type: "uint8", value_type: "Byte" }],
  value: { packed: { value: 7 } }, decoded: () => ({ packed: { value: 7 } }), bytes: () => [1, 1, 7],
};
/** Needs the node around it. */
const position = {
  fields: [{ name: "at", type: "uint16", computed: { type: "position_of", target: "../body" } }],
  value: {}, decoded: (start: number) => ({ at: start }), bytes: (start: number) => bigEndian(start, 2),
};

/** Points to a field next to it, behind the mark and itself. */
const ownPosition = {
  fields: [{ name: "at", type: "uint16", computed: { type: "position_of", target: "children" } }],
  value: {}, decoded: (start: number) => ({ at: start + 3 }), bytes: (start: number) => bigEndian(start + 3, 2),
};

const regionAndPosition = {
  fields: [...region.fields, ...position.fields],
  value: region.value,
  decoded: (start: number) => ({ ...region.decoded(), ...position.decoded(start) }),
  bytes: (start: number) => [...region.bytes(), ...position.bytes(start)],
};

export const nestedLengthsFixedTestSuite = nested({ name: "nested_lengths_fixed", description: "Lengths of a fixed width", ...fixed });
export const nestedLengthsVarlengthTestSuite = nested({ name: "nested_lengths_varlength", description: "Lengths of which the width depends on the length", ...varlength });
export const nestedLengthsBitsTestSuite = nested({ name: "nested_lengths_bits", description: "Varlengths, with bits next to the nodes", ...varlength, extra: bits });
export const nestedLengthsRegionFixedTestSuite = nested({ name: "nested_lengths_region_fixed", description: "Lengths of a fixed width, with compressed regions next to the nodes", ...fixed, extra: region });
export const nestedLengthsRegionVarlengthTestSuite = nested({ name: "nested_lengths_region_varlength", description: "Varlengths, with compressed regions next to the nodes", ...varlength, extra: region });
export const nestedLengthsPositionFixedTestSuite = nested({ name: "nested_lengths_position_fixed", description: "Lengths of a fixed width, with positions in the bodies", ...fixed, extra: position });
export const nestedLengthsPositionVarlengthTestSuite = nested({ name: "nested_lengths_position_varlength", description: "Varlengths, with positions in the bodies", ...varlength, extra: position });
export const nestedLengthsHeadFixedTestSuite = nested({ name: "nested_lengths_head_fixed", description: "Lengths of a fixed width, in a header in front of what they measure", ...fixed, place: "head" });
export const nestedLengthsInsideTestSuite = nested({ name: "nested_lengths_inside", description: "Lengths that are part of what they measure", ...fixed, place: "body" });
export const nestedLengthsInsideRegionTestSuite = nested({ name: "nested_lengths_inside_region", description: "Lengths that are part of what they measure, with compressed regions next to the nodes", ...fixed, place: "body", extra: region });
export const nestedLengthsRegionPositionTestSuite = nested({ name: "nested_lengths_region_position", description: "Lengths of a fixed width, with compressed regions and positions in the bodies", ...fixed, extra: regionAndPosition });
export const nestedLengthsOwnPositionTestSuite = nested({ name: "nested_lengths_own_position", description: "Lengths of a fixed width, with positions of a field of the same struct", ...fixed, extra: ownPosition });

/** The position of a field behind the children, which the encoder has to measure for that. */
function nestedPositionsBehind() {
  const HEAD = 5; // the position and the number of children
  const NODE = HEAD + 1;
  const bytes: number[] = [];
  let value: object | undefined;
  let decoded: object | undefined;
  for (let level = 0; level <= DEPTH; level++) {
    const start = HEAD * (DEPTH - level);
    const end = start + NODE * (level + 1) - 1;
    value = { children: value ? [value] : [], tail: 7 };
    decoded = { end, children: decoded ? [decoded] : [], tail: 7 };
    bytes.unshift(...bigEndian(end, 4), level === 0 ? 0 : 1);
    bytes.push(7);
  }
  return defineTestSuite({
    name: "nested_positions_behind",
    description: "Positions of a field with nodes in front of it that have such positions as well",
    schema: {
      config: { endianness: "big_endian", bit_order: "msb_first" },
      types: {
        "Node": {
          sequence: [
            { name: "end", type: "uint32", computed: { type: "position_of", target: "tail" } },
            { name: "children", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Node" } },
            { name: "tail", type: "uint8" },
          ],
        },
      },
    } as any,
    test_type: "Node",
    test_cases: [{ description: `${DEPTH} levels`, value, decoded_value: decoded, bytes }],
  });
}

export const nestedPositionsBehindTestSuite = nestedPositionsBehind();
