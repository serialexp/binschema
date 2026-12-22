import { describe, expect, test } from "bun:test";
import { encodeContextNeeds, needsEncodeContext } from "./encode-context.js";
import { generateGo } from "./go.js";
import { generatePython } from "./python.js";
import { generateRust } from "./rust.js";
import { generateTypeScript } from "./typescript.js";
import { generateZig } from "./zig/index.js";
import type { BinarySchema } from "../schema/binary-schema.js";

/** `Ref` points into an array of the struct around it; `Track` and `Point` have nothing to do with that. */
const schema = {
  config: { endianness: "big_endian" },
  types: {
    Point: { sequence: [{ name: "x", type: "uint16" }, { name: "y", type: "uint16" }] },
    Track: {
      sequence: [{ name: "points", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Point" } }],
    },
    Block: { sequence: [{ name: "size", type: "uint8" }] },
    Ref: {
      sequence: [
        { name: "offset", type: "uint16", computed: { type: "position_of", target: "../blocks[corresponding<Block>]" } },
      ],
    },
    File: {
      sequence: [
        { name: "track", type: "Track" },
        { name: "blocks", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Block" } },
        { name: "refs", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Ref" } },
      ],
    },
  },
} as BinarySchema;

/** The part of the generated code between two markers. */
function between(code: string, start: string, end: string): string {
  const from = code.indexOf(start);
  const to = code.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`No '${start}' … '${end}' in the generated code`);
  return code.slice(from, to);
}

const count = (code: string, needle: string): number => code.split(needle).length - 1;

describe("encode context", () => {
  test("only types with a reference inside them need it", () => {
    const needing = Object.keys(schema.types).filter((name) => needsEncodeContext(name, schema));
    expect(needing).toEqual(["Ref", "File"]);
    expect(encodeContextNeeds("Ref", schema)).toEqual({ references: true, correlates: true, offsets: true });
    expect(encodeContextNeeds("Block", schema)).toEqual({ references: false, correlates: false, offsets: false });
  });

  test("Go encodes other types without one, and lists the items of an array once", () => {
    const { code } = generateGo(schema, "File");
    expect(between(code, "func (m *Track) encodeContent", "func (m *Track) CalculateSize")).not.toMatch(/ctx\.|childCtx|WithByteOffset/);
    const file = between(code, "func (m *File) encodeContent", "func (m *File) CalculateSize");
    expect(file).toContain("m.Track.encodeContent(encoder.BeginNested(), nil)");
    expect(count(file, "range m.Blocks")).toBe(2); // to list them and to encode them
    expect(between(code, "func (m *Ref) encodeContent", "func (m *Ref) CalculateSize")).not.toContain("for ");
  });

  test("Python encodes other types without one, and lists the items of an array once", () => {
    const { code } = generatePython(schema, "File");
    expect(between(code, "class TrackEncoder", "def decode_track").replace(/_ctx: EncodeContext \| None = None/g, "")).not.toContain("_ctx");
    const file = between(code, "class FileEncoder", "def decode_file");
    expect(file).toContain('TrackEncoder().encode_content(_nested, value["track"])');
    expect(count(file, 'in value["blocks"]')).toBe(1);
    expect(between(code, "class RefEncoder", "def decode_ref")).not.toMatch(/\bfor /);
  });

  test("Rust encodes other types without one", () => {
    const { code } = generateRust(schema, "File");
    expect(between(code, "impl Track {", "pub struct Block")).not.toContain("ctx");
  });

  test("TypeScript encodes other types without one", () => {
    const code = generateTypeScript(schema);
    expect(between(code, "class TrackEncoder", "class TrackDecoder")).not.toMatch(/[cC]ontext/);
    expect(between(code, "class RefEncoder", "class RefDecoder")).not.toContain("for (");
  });

  test("Zig records frames and fields only where something looks them up", () => {
    const { code } = generateZig(schema, "File");
    expect(between(code, "pub const Track = struct", "pub const Block = struct")).not.toMatch(/pushParent|setLength|setRange/);
    expect(between(code, "pub const File = struct", "pub fn decode")).not.toMatch(/setLength|setRange/);
  });
});
