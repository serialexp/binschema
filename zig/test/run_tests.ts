// ABOUTME: Batched Zig cross-language test harness driver (bun/TS).
// ABOUTME: Loads the shared JSON corpus, generates Zig per suite, compiles+runs one batch.
//
// Why TS and not Zig: the generator is TypeScript, and Zig cannot synthesize
// types from JSON at runtime — code must be generated at build time. So, like
// every language harness, this one is written in a language that can both call
// the generator and emit target-language source. It mirrors go/test/compile_batch.go
// and python/test/run_tests.py.
//
// Batching trick (simpler than Go/Rust): each suite's generated code is written
// to its own gen_<i>.zig and imported under a unique alias, so suite type-name
// collisions are impossible WITHOUT the per-type name-prefixing the Go/Rust
// harnesses need (verified: a file-import resolves the root module's `binschema`
// dependency).
//
// Env:
//   ZIG_TEST_FILTER  case-insensitive REGEX matched against the suite name
//                    (unanchored, so a bare word still works as a substring, and
//                    `a|b` selects either — matching the Go/Rust/Python harnesses)
//   ZIG_TEST_REPORT  "" | summary | failing-tests | json
//   DEBUG_GENERATED  dir to keep generated sources (else tmp-zig is reused/cleaned)
//   DEBUG_CONSTRUCT  log why a test value was not constructible (construct-skip)

import { readdirSync, statSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { generateZig, ZigNotImplemented } from "../../packages/binschema/src/generators/zig/index.js";
import { inlineOptionals } from "../../packages/binschema/src/schema/inline-optionals.js";
import { loadJson5File } from "../../packages/binschema/src/test-runner/json5-load.js";
import { zigTypeName, zigFieldName } from "../../packages/binschema/src/generators/zig/naming.js";
import { classifyVariant, unionTypeName } from "../../packages/binschema/src/generators/zig/union.js";
import { isPointer, isRecursiveArray, withBoxes, withoutBox } from "../../packages/binschema/src/generators/zig/recursion.js";
import { instanceFieldShape } from "../../packages/binschema/src/generators/zig/instances.js";
import {
  zigPrimitiveType,
  resolveAlias,
  resolveAliasName,
  classifyTypeDef,
  varlengthIsSigned,
} from "../../packages/binschema/src/generators/zig/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
const TESTS_DIR = process.env.BINSCHEMA_TESTS_DIR || join(REPO_ROOT, "packages", "binschema", ".generated", "tests-json");
/** Where to leave what the encoders wrote for the cases without pinned bytes, for `just test-interop`. */
const ENCODINGS_DIR = process.env.BINSCHEMA_ENCODINGS_DIR || "";
const RUNTIME_ROOT = join(REPO_ROOT, "zig", "runtime", "binschema.zig");

const FILTER_SRC = process.env.ZIG_TEST_FILTER || "";
// Compile the filter as a case-insensitive regex. Unanchored, so a plain word
// behaves like the old substring match while `a|b` now selects either suite —
// parity with the regex filters in the Go/Rust/Python harnesses. An invalid
// pattern is a hard error rather than a silent "matches nothing".
let FILTER_RE: RegExp | null = null;
if (FILTER_SRC) {
  try {
    FILTER_RE = new RegExp(FILTER_SRC, "i");
  } catch (e: any) {
    console.error(`ZIG_TEST_FILTER is not a valid regex: ${e?.message ?? e}`);
    process.exit(2);
  }
}
const REPORT = process.env.ZIG_TEST_REPORT || "";
const DEBUG_DIR = process.env.DEBUG_GENERATED || "";
const BUILD_DIR = DEBUG_DIR
  ? resolve(REPO_ROOT, "zig", DEBUG_DIR)
  : join(__dirname, "tmp-zig");

// ---------------------------------------------------------------------------
// Corpus loading
// ---------------------------------------------------------------------------

function collectJsonFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...collectJsonFiles(p));
    else if (entry.endsWith(".test.json")) out.push(p);
  }
  return out;
}

interface TestCase {
  description?: string;
  value?: any;
  decoded_value?: any;
  bytes?: number[];
  bits?: number[];
  should_error?: boolean;
  should_error_on_encode?: boolean;
  /** Set for every case that expects an error */
  error_code?: string;
  round_trip_only?: boolean;
  decode_only?: boolean;
}

interface Suite {
  name: string;
  schema: any;
  test_type: string;
  test_cases: TestCase[];
  /** The schema is intentionally invalid; this is a TS-validator test, not a
   *  codegen target. The Zig generator is not expected to produce code for it. */
  schemaValidationError?: boolean;
}

function bitsToBytes(bits: number[], bitOrder: string): number[] {
  const numBytes = Math.ceil(bits.length / 8);
  const bytes = new Array(numBytes).fill(0);
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) {
      const byteIdx = Math.floor(i / 8);
      const bitIdx = bitOrder === "lsb_first" ? i % 8 : 7 - (i % 8);
      bytes[byteIdx] |= 1 << bitIdx;
    }
  }
  return bytes;
}

function loadSuite(path: string): Suite | null {
  const raw = loadJson5File<any>(path);
  const name: string = raw.name ?? path;
  const cases: TestCase[] = raw.test_cases ?? raw.tests ?? [];
  const bitOrder = raw.schema?.config?.bit_order ?? "msb_first";
  for (const tc of cases) {
    if ((!tc.bytes || tc.bytes.length === 0) && tc.bits && tc.bits.length > 0) {
      tc.bytes = bitsToBytes(tc.bits, bitOrder);
    }
  }
  if (!raw.test_type || !raw.schema) return null;
  return {
    name,
    // The generated fields of a named optional have the optional itself
    schema: raw.schema_validation_error ? raw.schema : inlineOptionals(raw.schema),
    test_type: raw.test_type,
    test_cases: cases,
    schemaValidationError: raw.schema_validation_error === true,
  };
}

// ---------------------------------------------------------------------------
// Value construction: JSON value -> Zig literal expression
// ---------------------------------------------------------------------------

class UnsupportedValue extends Error {}

/** For a value the generated type cannot hold, such as 8 in a `u3`: no program can hand it to the encoder. */
class OutsideType extends UnsupportedValue {}

function stripBigInt(s: string): string {
  return s.endsWith("n") ? s.slice(0, -1) : s;
}

function intLiteral(v: any): string {
  if (typeof v === "string") return stripBigInt(v);
  if (typeof v === "number" && Number.isInteger(v)) return String(v);
  throw new UnsupportedValue(`int literal from ${JSON.stringify(v)}`);
}

/** An integer literal for a `uN` or `iN`. */
function fittingLiteral(v: any, zigType: string): string {
  const literal = intLiteral(v);
  const bits = Number(zigType.slice(1));
  const fits = zigType.startsWith("i") ? BigInt.asIntN(bits, BigInt(literal)) : BigInt.asUintN(bits, BigInt(literal));
  if (fits !== BigInt(literal)) throw new OutsideType(`${literal} as ${zigType}`);
  return literal;
}

function floatLiteral(v: any, zigType: string): string {
  if (typeof v === "number" && Number.isFinite(v)) {
    if (Object.is(v, -0)) return "-0.0";
    // Ensure a decimal point or exponent so Zig parses it as a float literal.
    const s = String(v);
    return /[.e]/.test(s) ? s : `${s}.0`;
  }
  // Non-finite IEEE-754 values come through JSON5 as JS Infinity / -Infinity / NaN.
  if (v === Infinity) return `std.math.inf(${zigType})`;
  if (v === -Infinity) return `-std.math.inf(${zigType})`;
  if (typeof v === "number" && Number.isNaN(v)) return `std.math.nan(${zigType})`;
  throw new UnsupportedValue(`float literal from ${JSON.stringify(v)}`);
}

/**
 * `std.testing.expectEqualDeep`, except that NaN equals NaN and the two zeros
 * differ.
 */
const EXPECT_SAME = `
fn expectSame(comptime T: type, expected: T, actual: T) error{TestExpectedEqual}!void {
    switch (@typeInfo(T)) {
        .float => |info| {
            if (std.math.isNan(expected) and std.math.isNan(actual)) return;
            const Bits = @Int(.unsigned, info.bits);
            if (@as(Bits, @bitCast(expected)) != @as(Bits, @bitCast(actual))) {
                std.debug.print("expected {d}, found {d}\\n", .{ expected, actual });
                return error.TestExpectedEqual;
            }
        },
        .pointer => |info| switch (info.size) {
            .slice => {
                try std.testing.expectEqual(expected.len, actual.len);
                for (expected, actual) |e, a| try expectSame(info.child, e, a);
            },
            .one => try expectSame(info.child, expected.*, actual.*),
            else => @compileError("cannot compare " ++ @typeName(T)),
        },
        .array => |info| for (expected, actual) |e, a| try expectSame(info.child, e, a),
        .optional => |info| {
            try std.testing.expectEqual(expected == null, actual == null);
            if (expected) |e| try expectSame(info.child, e, actual.?);
        },
        .@"struct" => |info| inline for (info.field_names) |name| {
            expectSame(@FieldType(T, name), @field(expected, name), @field(actual, name)) catch |e| {
                std.debug.print("in field {s}\\n", .{name});
                return e;
            };
        },
        .@"union" => {
            try std.testing.expectEqual(std.meta.activeTag(expected), std.meta.activeTag(actual));
            switch (expected) {
                inline else => |e, tag| try expectSame(@TypeOf(e), e, @field(actual, @tagName(tag))),
            }
        },
        else => try std.testing.expectEqual(expected, actual),
    }
}
`;

/** Escape a JS string as a Zig string literal body. */
function zigStrLit(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0d) out += "\\r";
    else if (c === 0x09) out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return out + '"';
}

/** Whether a type definition is a number, fixed width or varlength. */
function isNumber(typeDef: any): boolean {
  return zigPrimitiveType(typeDef) !== null || typeDef?.type === "varlength";
}

/** The Zig value-literal type for a field, prefixing struct types with `alias.`. */
function zigValueType(field: any, schema: any, alias: string): string {
  if (isPointer(field)) return `*const ${zigValueType(withoutBox(field), schema, alias)}`;
  const prim = zigPrimitiveType(field);
  if (prim !== null) return prim;
  switch (field.type) {
    case "string": case "bytes": return "[]const u8";
    case "array": return `[]const ${zigValueType(itemField(field.items), schema, alias)}`;
    case "bitfield": return bitfieldType(field);
    case "optional": return `?${zigValueType(optionalInner(field), schema, alias)}`;
    case "varlength": return varlengthIsSigned(field) ? "i64" : "u64";
    case "choice": case "discriminated_union": return `${alias}.${unionTypeName(field)}`;
    case "compressed": return zigValueType(compressedInner(field), schema, alias);
    case "back_reference": return zigValueType({ type: field.target_type }, schema, alias);
  }
  const resolved = resolveAlias(schema, field.type);
  if (isNumber(resolved)) return zigValueType(resolved, schema, alias);
  const cls = classifyTypeDef(resolved);
  switch (cls) {
    case "struct": return `${alias}.${zigTypeName(field.type)}`;
    case "string": case "bytes": return "[]const u8";
    case "array":
      if (isRecursiveArray(field.type, schema)) return `${alias}.${zigTypeName(resolveAliasName(schema, field.type))}`;
      return `[]const ${zigValueType(itemField(resolved.items), schema, alias)}`;
    case "enum": return enumReprType(resolved);
    case "back_reference": return zigValueType({ type: resolved.target_type }, schema, alias);
    case "choice": case "discriminated_union": return `${alias}.${unionTypeName(resolved)}`;
    default: throw new UnsupportedValue(`value type for '${field.type}'`);
  }
}

/** The Zig repr-integer type for a resolved enum typeDef (value boundary type). */
function enumReprType(typeDef: any): string {
  switch (typeDef?.repr) {
    case "uint8": return "u8";
    case "uint16": return "u16";
    case "uint32": return "u32";
    default: throw new UnsupportedValue(`enum repr '${typeDef?.repr}'`);
  }
}

function itemField(items: any): any {
  if (items == null) throw new UnsupportedValue("array without items");
  return typeof items === "string" ? { type: items } : items;
}

/** The inner value field of a compressed region (`value_type` as a field object). */
function compressedInner(field: any): any {
  const vt = field.value_type;
  return typeof vt === "string" ? { type: vt } : { ...vt };
}

/** The inner value field of an optional (`value_type` as a field object). */
function optionalInner(field: any): any {
  const vt = field.value_type;
  return { ...(typeof vt === "string" ? { type: vt } : vt), boxed: field.boxed };
}

/** Emit a Zig expression constructing the value for a field of the given shape. */
function valueExpr(field: any, value: any, schema: any, alias: string): string {
  if (isPointer(field)) {
    const inner = withoutBox(field);
    return `&@as(${zigValueType(inner, schema, alias)}, ${valueExpr(inner, value, schema, alias)})`;
  }
  const prim = zigPrimitiveType(field);
  if (prim !== null) {
    switch (field.type) {
      case "float32": return floatLiteral(value, "f32");
      case "float64": return floatLiteral(value, "f64");
      case "bool": return value ? "true" : "false";
      default: return fittingLiteral(value, prim);
    }
  }

  // Inline string/bytes/array shapes.
  if (field.type === "string") return stringValue(value);
  if (field.type === "bytes") return bytesValue(value);
  if (field.type === "array") return arrayValue(field.items, value, schema, alias);
  if (field.type === "bitfield") return bitfieldValue(field, value);
  // varlength: a plain integer (signed for zigzag/SLEB128, else unsigned). The
  // literal coerces to the declared i64/u64 field type.
  if (field.type === "varlength") return intLiteral(value);
  if (field.type === "optional") {
    if (value == null) return "null";
    return valueExpr(optionalInner(field), value, schema, alias);
  }
  if (field.type === "choice") return choiceValue(field, value, schema, alias);
  if (field.type === "discriminated_union") return duValue(field, value, schema, alias);
  // A compressed region's value is the inner type on both sides (the framing is
  // consumed, never in the value), so construct the inner value directly.
  if (field.type === "compressed") return valueExpr(compressedInner(field), value, schema, alias);
  // A pointer's value is what it points to.
  if (field.type === "back_reference") return valueExpr({ type: field.target_type }, value, schema, alias);

  // Type reference.
  const resolved = resolveAlias(schema, field.type);
  // Alias of a number (e.g. `Uint8 -> uint8`): build the number.
  if (isNumber(resolved)) return valueExpr(resolved, value, schema, alias);
  const cls = classifyTypeDef(resolved);
  switch (cls) {
    case "string": return stringValue(value);
    case "bytes": return bytesValue(value);
    case "array": {
      const items = arrayValue(resolved.items, value, schema, alias);
      return isRecursiveArray(field.type, schema) ? `${zigValueType(field, schema, alias)}{ .value = ${items} }` : items;
    }
    case "struct": return structValue(field.type, resolved, value, schema, alias);
    case "enum": return intLiteral(value);
    case "back_reference": return valueExpr({ type: resolved.target_type }, value, schema, alias);
    case "choice": return choiceValue(resolved, value, schema, alias);
    case "discriminated_union": return duValue(resolved, value, schema, alias);
    default: throw new UnsupportedValue(`value for type '${field.type}'`);
  }
}

/** Anonymous tagged-union literal for a `choice` value: `.{ .Variant = payload }`.
 *  Choice values are flat (the variant struct's fields spread next to `type`). */
function choiceValue(field: any, value: any, schema: any, alias: string): string {
  if (value == null || typeof value !== "object" || !value.type) {
    throw new UnsupportedValue(`choice value ${JSON.stringify(value)}`);
  }
  const variantType = value.type;
  const def = resolveAlias(schema, variantType);
  if (!def || !def.sequence) throw new UnsupportedValue(`choice variant '${variantType}' not a struct`);
  const payload = structValue(variantType, def, value, schema, alias);
  return `.{ .${zigTypeName(variantType)} = ${payload} }`;
}

/** Anonymous tagged-union literal for a discriminated_union value:
 *  `.{ .Variant = payload }` where payload is built from `value.value`. */
function duValue(field: any, value: any, schema: any, alias: string): string {
  if (value == null || typeof value !== "object" || !value.type) {
    throw new UnsupportedValue(`discriminated_union value ${JSON.stringify(value)}`);
  }
  const variantType = value.type;
  const def = resolveAlias(schema, variantType);
  if (def && def.sequence) {
    const payload = structValue(variantType, def, value.value ?? {}, schema, alias);
    return `.{ .${zigTypeName(variantType)} = ${payload} }`;
  }
  const payload = valueExpr(classifyVariant(variantType, schema).payload, value.value, schema, alias);
  return `.{ .${zigTypeName(variantType)} = ${payload} }`;
}

/** Anonymous Zig struct type for a bitfield field (one uN per sub-field). */
function bitfieldType(field: any): string {
  const parts = (field.fields || []).map((f: any) => `${zigFieldName(f.name)}: u${f.size || 1}`);
  return `struct { ${parts.join(", ")} }`;
}

/** Anonymous Zig struct literal for a bitfield value (coerces to the field type). */
function bitfieldValue(field: any, value: any): string {
  if (value == null || typeof value !== "object") throw new UnsupportedValue(`bitfield value ${JSON.stringify(value)}`);
  const parts = (field.fields || []).map(
    (f: any) => `.${zigFieldName(f.name)} = ${fittingLiteral(value[f.name], `u${f.size || 1}`)}`,
  );
  return parts.length === 0 ? ".{}" : `.{ ${parts.join(", ")} }`;
}

function stringValue(value: any): string {
  if (typeof value !== "string") throw new UnsupportedValue(`string value ${JSON.stringify(value)}`);
  return zigStrLit(value);
}

function bytesValue(value: any): string {
  if (!Array.isArray(value)) throw new UnsupportedValue(`bytes value ${JSON.stringify(value)}`);
  if (value.length === 0) return "&[_]u8{}";
  return `&[_]u8{ ${value.map((b) => String(Number(b) & 0xff)).join(", ")} }`;
}

function arrayValue(items: any, value: any, schema: any, alias: string): string {
  if (!Array.isArray(value)) throw new UnsupportedValue(`array value ${JSON.stringify(value)}`);
  const itf = itemField(items);
  const elemType = zigValueType(itf, schema, alias);
  if (value.length === 0) return `&[_]${elemType}{}`;
  const parts = value.map((v) => valueExpr(itf, v, schema, alias));
  return `&[_]${elemType}{ ${parts.join(", ")} }`;
}

/**
 * Set only while building an expected decoded literal (see decodedValueExpr):
 * computed fields are then emitted from the value, not omitted as encode input.
 */
let emitComputedFields = false;

function structValue(typeName: string, typeDef: any, value: any, schema: any, alias: string): string {
  if (!typeDef || !typeDef.sequence) throw new UnsupportedValue("non-struct value");
  const parts: string[] = [];
  const structName = resolveAliasName(schema, typeName);
  for (const field of withBoxes(typeDef.sequence, structName, schema)) {
    // Computed/const fields are omitted from the encode input.
    if (field.computed || field.const !== undefined) {
      if (!emitComputedFields) continue;
      // The decoded struct carries these: a const is its schema value, a computed
      // field is whatever the expected decoded value states.
      // A const that is conditional is only there when the value lists it.
      const fv = field.const !== undefined && !field.conditional ? field.const : value?.[field.name];
      // A conditional computed field whose condition is false is absent (null), as
      // for any conditional field below.
      if ((fv === undefined || fv === null) && field.conditional) {
        parts.push(`.${zigFieldName(field.name)} = null`);
        continue;
      }
      if (fv === undefined) throw new UnsupportedValue(`computed field ${field.name} has no decoded value`);
      parts.push(`.${zigFieldName(field.name)} = ${valueExpr({ ...field, conditional: undefined }, fv, schema, alias)}`);
      continue;
    }
    // Padding is a pure wire spacer — not a struct member, not in the value.
    if (field.type === "padding") continue;
    const fv = value?.[field.name];
    // A conditional field is stored as `?T`; when the test value omits it the
    // field is absent (null), otherwise the bare value coerces to the optional.
    if (field.conditional && (fv === undefined || fv === null)) {
      parts.push(`.${zigFieldName(field.name)} = null`);
      continue;
    }
    parts.push(`.${zigFieldName(field.name)} = ${valueExpr({ ...field, conditional: undefined }, fv, schema, alias)}`);
  }
  // Instance (random-access) members: present in the decoded value (read from
  // their absolute offsets), so include them when constructing the expected
  // decoded literal. Built from the same field-shape the generator uses.
  for (const inst of (typeDef.instances || [])) {
    const fv = value?.[inst.name];
    parts.push(`.${zigFieldName(inst.name)} = ${valueExpr(withBoxes([instanceFieldShape(inst)], structName, schema)[0], fv, schema, alias)}`);
  }
  const tn = `${alias}.${zigTypeName(typeName)}`;
  return parts.length === 0 ? `${tn}{}` : `${tn}{ ${parts.join(", ")} }`;
}

/** Top-level struct value for a suite's test_type. */
function structValueExpr(alias: string, suite: Suite, value: any): string {
  return structValue(suite.test_type, suite.schema.types[suite.test_type], value, suite.schema, alias);
}

/** Top-level value for a suite's test_type that is no struct, with its type. */
function aliasValueExpr(alias: string, suite: Suite, value: any): string {
  const field = { type: suite.test_type };
  return `@as(${zigValueType(field, suite.schema, alias)}, ${valueExpr(field, value, suite.schema, alias)})`;
}

/** Expected decoded literal: like the encode input, but computed fields are included. */
function decodedValueExpr(alias: string, suite: Suite, value: any, isStruct: boolean): string {
  emitComputedFields = true;
  try {
    return (isStruct ? structValueExpr : aliasValueExpr)(alias, suite, value);
  } finally {
    emitComputedFields = false;
  }
}

/** The name of a test as a literal. Zig refuses a zero in a name, so control characters are spelled out. */
function zigTestName(name: string): string {
  return zigStrLit(name.replace(/[\x00-\x1f\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`));
}

function byteArrayLiteral(bytes: number[]): string {
  if (!bytes || bytes.length === 0) return "[_]u8{}";
  return `[_]u8{ ${bytes.map((b) => String(b & 0xff)).join(", ")} }`;
}

/** The end of a test: the error that `code` stands for, INVALID_VALUE for error.InvalidValue. */
function expectRejected(code: string): string[] {
  const name = code.toLowerCase().replace(/(?:^|_)(\w)/g, (_, letter: string) => letter.toUpperCase());
  return [
    `    } else |e| {`,
    `        try std.testing.expectEqual(@as(anyerror, error.${name}), e);`,
    `    }`,
  ];
}

/** The bytes must not decode, and what was decoded before the error must be freed. */
function decodeErrorTest(testName: string, decodeFn: string, bytes: number[], code: string): string {
  return [
    `test ${zigTestName(testName)} {`,
    `    const bytes = ${byteArrayLiteral(bytes)};`,
    `    if (${decodeFn}(std.testing.allocator, &bytes)) |_| {`,
    `        return error.ExpectedDecodeError;`,
    ...expectRejected(code),
    `}`,
  ].join("\n");
}

/** The value must not encode. */
function encodeErrorTest(testName: string, value: string, encodeCall: string, code: string): string {
  return [
    `test ${zigTestName(testName)} {`,
    `    const a = std.testing.allocator;`,
    `    const v = ${value};`,
    `    if (${encodeCall}) |bytes| {`,
    `        a.free(bytes);`,
    `        return error.ExpectedEncodeError;`,
    ...expectRejected(code),
    `}`,
  ].join("\n");
}

/** Whether a value sets a computed field anywhere (see SuiteResult.inexpressible). */
function valueSuppliesComputed(field: any, value: any, schema: any): boolean {
  if (value == null || typeof value !== "object") return false;
  if (field.type === "array") {
    return Array.isArray(value) && value.some((v) => valueSuppliesComputed(itemField(field.items), v, schema));
  }
  if (field.type === "optional" || field.type === "compressed") {
    const inside = field.value_type;
    return valueSuppliesComputed(typeof inside === "string" ? { type: inside } : inside, value, schema);
  }
  if (field.type === "choice" || field.type === "discriminated_union") {
    return value.type !== undefined && valueSuppliesComputed({ type: value.type }, value.value ?? value, schema);
  }
  const def = resolveAlias(schema, field.type);
  if (!def) return false;
  if (!def.sequence) return def.type !== field.type && valueSuppliesComputed(def, value, schema);
  return def.sequence.some((f: any) =>
    value[f.name] !== undefined && (f.computed !== undefined || valueSuppliesComputed(f, value[f.name], schema)));
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

interface SuiteResult {
  name: string;
  status: "ok" | "codegen_skip" | "error" | "validation";
  reason?: string;
  cases: number;
  emittedCases: number;
  /** Cases skipped because the harness couldn't build the Zig value (not error cases). */
  constructSkips?: number;
  /** Encode-error cases whose mistake a Zig value cannot express: they supply a
   *  computed field, which `encode` recomputes, or a number outside the field's
   *  integer type. Named, never reported as passing. */
  inexpressible?: string[];
  /** Emitted cases that compare only re-encoded bytes, never the decoded value. */
  reencodeOnly?: number;
}

function main() {
  const files = collectJsonFiles(TESTS_DIR).sort();
  const suites: Suite[] = [];
  for (const f of files) {
    const s = loadSuite(f);
    if (!s) continue;
    if (FILTER_RE && !FILTER_RE.test(s.name)) continue;
    suites.push(s);
  }

  if (existsSync(BUILD_DIR)) rmSync(BUILD_DIR, { recursive: true, force: true });
  mkdirSync(BUILD_DIR, { recursive: true });

  const results: SuiteResult[] = [];
  const rootLines: string[] = [];
  rootLines.push(`const std = @import("std");`);
  const imports: string[] = [];
  const testBlocks: string[] = [];
  /** The cases of which the test program prints the encoding, by the number it prints with it. */
  const printed: { suite: string; description: string }[] = [];

  let suiteIdx = 0;
  for (const suite of suites) {
    // Suites whose schema is intentionally invalid are TS-validator tests, not
    // codegen targets — the Zig generator legitimately may refuse them. Don't
    // attempt generation or count them as a feature gap.
    if (suite.schemaValidationError) {
      results.push({ name: suite.name, status: "validation", cases: suite.test_cases.length, emittedCases: 0 });
      continue;
    }
    let code: string;
    try {
      code = generateZig(suite.schema, suite.test_type).code;
    } catch (e: any) {
      if (e instanceof ZigNotImplemented) {
        results.push({ name: suite.name, status: "codegen_skip", reason: e.message, cases: suite.test_cases.length, emittedCases: 0 });
      } else {
        results.push({ name: suite.name, status: "error", reason: e?.message ?? String(e), cases: suite.test_cases.length, emittedCases: 0 });
      }
      continue;
    }

    const alias = `s${suiteIdx}`;
    const genFile = `gen_${suiteIdx}.zig`;
    writeFileSync(join(BUILD_DIR, genFile), code);
    imports.push(`const ${alias} = @import("${genFile}");`);

    // Is the test_type a struct (has its own Zig type + methods) or a top-level
    // string/bytes/array alias (encoded via free encode<Name>/decode<Name>)?
    const ttDef = suite.schema.types[suite.test_type];
    const ttIsStruct = ttDef != null && "sequence" in ttDef;
    // A type with `instances` (random-access fields) is decode-only: the encoder
    // writes just the sequence, never the position-referenced instance payloads,
    // so encode(value) would be shorter than the full wire bytes. Verify decode
    // against the expected value by deep equality instead of round-tripping bytes.
    const ttHasInstances = ttIsStruct && Array.isArray((ttDef as any).instances) && (ttDef as any).instances.length > 0;
    const tn = zigTypeName(suite.test_type);

    let emitted = 0;
    let constructSkips = 0;
    const inexpressible: string[] = [];
    let reencodeOnly = 0;
    for (let ci = 0; ci < suite.test_cases.length; ci++) {
      const tc = suite.test_cases[ci];
      if (tc.should_error || tc.should_error_on_encode) {
        const testName = `${suite.name}__${ci}: ${tc.description ?? ""}`;
        if (tc.should_error) {
          const decodeCall = ttIsStruct ? `${alias}.${tn}.decode` : `${alias}.decode${tn}`;
          testBlocks.push(decodeErrorTest(testName, decodeCall, tc.bytes ?? [], tc.error_code!));
        } else if (valueSuppliesComputed({ type: suite.test_type }, tc.value, suite.schema)) {
          inexpressible.push(tc.description ?? `#${ci}`);
          continue;
        } else {
          let value: string;
          try {
            value = ttIsStruct
              ? structValueExpr(alias, suite, tc.value)
              : aliasValueExpr(alias, suite, tc.value);
          } catch (e: any) {
            if (e instanceof OutsideType) {
              inexpressible.push(tc.description ?? `#${ci}`);
              continue;
            }
            if (process.env.DEBUG_CONSTRUCT) console.error(`CONSTRUCT-SKIP(error) ${suite.name}#${ci}: ${e?.message}`);
            constructSkips++;
            continue;
          }
          const encodeCall = ttIsStruct ? `v.encode(a)` : `${alias}.encode${tn}(v, a)`;
          testBlocks.push(encodeErrorTest(testName, value, encodeCall, tc.error_code!));
        }
        emitted++;
        continue;
      }

      // Instance suites: decode the full bytes and deep-compare to the expected
      // value (sequence fields + instance fields), no encode/re-encode.
      if (ttHasInstances || tc.decode_only) {
        let expectedExpr: string;
        try {
          expectedExpr = decodedValueExpr(alias, suite, tc.decoded_value ?? tc.value, ttIsStruct);
        } catch (e:any) {
          if (process.env.DEBUG_CONSTRUCT) console.error(`CONSTRUCT-SKIP(inst) ${suite.name}#${ci}: ${e?.message}\n${e?.stack?.split("\n").slice(1,5).join("\n")}`);
          constructSkips++;
          continue;
        }
        const expected = tc.bytes ?? [];
        const testName = `${suite.name}__${ci}: ${tc.description ?? ""}`;
        const block: string[] = [];
        block.push(`test ${zigTestName(testName)} {`);
        block.push(`    const a = std.testing.allocator;`);
        block.push(`    const bytes = ${byteArrayLiteral(expected)};`);
        block.push(`    const result = try ${ttIsStruct ? `${alias}.${tn}.decode` : `${alias}.decode${tn}`}(a, &bytes);`);
        block.push(`    defer result.deinit();`);
        block.push(`    const decoded = result.value;`);
        block.push(`    const expected = ${expectedExpr};`);
        block.push(`    try expectSame(@TypeOf(decoded), expected, decoded);`);
        block.push(`}`);
        testBlocks.push(block.join("\n"));
        emitted++;
        continue;
      }

      let valueExprStr: string;
      let encodeCall: string;
      let decodeCall: string;
      let reencodeCall: string;
      try {
        if (ttIsStruct) {
          valueExprStr = structValueExpr(alias, suite, tc.value);
          encodeCall = `v.encode(a)`;
          decodeCall = `${alias}.${tn}.decode(a, bytes)`;
          reencodeCall = `decoded.encode(a)`;
        } else {
          valueExprStr = aliasValueExpr(alias, suite, tc.value);
          encodeCall = `${alias}.encode${tn}(v, a)`;
          decodeCall = `${alias}.decode${tn}(a, bytes)`;
          reencodeCall = `${alias}.encode${tn}(decoded, a)`;
        }
      } catch (e:any) {
        if (process.env.DEBUG_CONSTRUCT) console.error(`CONSTRUCT-SKIP ${suite.name}#${ci}: ${e?.message}\n${e?.stack?.split("\n").slice(1,4).join("\n")}`);
        constructSkips++;
        continue; // value shape not yet constructible by the harness
      }
      // The decoded value must equal the expected value (`decoded_value` when the
      // wire form carries computed fields, otherwise `value`). If it cannot be
      // built, the case still checks its bytes but is counted as not value-checked.
      let expectedDecodedExpr: string | undefined;
      try {
        const dv = tc.decoded_value ?? tc.value;
        expectedDecodedExpr = decodedValueExpr(alias, suite, dv, ttIsStruct);
      } catch (e:any) {
        if (process.env.DEBUG_CONSTRUCT) console.error(`CONSTRUCT-SKIP(decoded) ${suite.name}#${ci}: ${e?.message}`);
      }
      const expected = tc.bytes ?? [];
      const testName = `${suite.name}__${ci}: ${tc.description ?? ""}`;
      const block: string[] = [];
      block.push(`test ${zigTestName(testName)} {`);
      block.push(`    const a = std.testing.allocator;`);
      block.push(`    const v = ${valueExprStr};`);
      block.push(`    const bytes = try ${encodeCall};`);
      block.push(`    defer a.free(bytes);`);
      // Expected-value check, emitted right after each decode (below).
      const checkDecoded = expectedDecodedExpr === undefined
        ? []
        : [`    const expectedDecoded = ${expectedDecodedExpr};`, `    try expectSame(@TypeOf(decoded), expectedDecoded, decoded);`];
      if (tc.round_trip_only) {
        // No byte pinning (output not stable across impls, e.g. real deflate):
        // assert encode -> decode -> re-encode reproduces the first encoding.
        if (ENCODINGS_DIR) {
          block.push(`    std.debug.print("\\nENCODED ${printed.length} {x}\\n", .{bytes});`);
          printed.push({ suite: suite.name, description: tc.description ?? "" });
        }
        block.push(`    const result = try ${decodeCall};`);
        block.push(`    defer result.deinit();`);
        block.push(`    const decoded = result.value;`);
        block.push(...checkDecoded);
        block.push(`    const rebytes = try ${reencodeCall};`);
        block.push(`    defer a.free(rebytes);`);
        block.push(`    try std.testing.expectEqualSlices(u8, bytes, rebytes);`);
      } else {
        block.push(`    const expected = ${byteArrayLiteral(expected)};`);
        block.push(`    try std.testing.expectEqualSlices(u8, &expected, bytes);`);
        block.push(`    const result = try ${decodeCall};`);
        block.push(`    defer result.deinit();`);
        block.push(`    const decoded = result.value;`);
        block.push(...checkDecoded);
        block.push(`    const rebytes = try ${reencodeCall};`);
        block.push(`    defer a.free(rebytes);`);
        if (tc.decoded_value === undefined || expectedDecodedExpr === undefined) {
          block.push(`    try std.testing.expectEqualSlices(u8, &expected, rebytes);`);
        } else {
          // Decoding may drop what does not count, such as what follows the zero
          // in a fixed-length string, so only the value has to stay the same.
          block.push(`    const again = try ${decodeCall.replace(/\bbytes\)$/, "rebytes)")};`);
          block.push(`    defer again.deinit();`);
          block.push(`    try expectSame(@TypeOf(decoded), expectedDecoded, again.value);`);
        }
      }
      block.push(`}`);
      testBlocks.push(block.join("\n"));
      emitted++;
      if (expectedDecodedExpr === undefined) reencodeOnly++;
    }

    results.push({ name: suite.name, status: "ok", cases: suite.test_cases.length, emittedCases: emitted, constructSkips, inexpressible, reencodeOnly });
    suiteIdx++;
  }

  rootLines.push(...imports, EXPECT_SAME, ...testBlocks, "");
  writeFileSync(join(BUILD_DIR, "root.zig"), rootLines.join("\n"));

  // Compile + run the batch.
  const args = [
    "test",
    "--dep", "binschema",
    `-Mroot=${join(BUILD_DIR, "root.zig")}`,
    `-Mbinschema=${RUNTIME_ROOT}`,
  ];
  const run = spawnSync("zig", args, { encoding: "utf-8" });
  const encodings: Record<string, Record<string, number[]>> = {};
  const output = ((run.stdout ?? "") + (run.stderr ?? "")).replace(/\nENCODED (\d+) ([0-9a-f]*)\n/g, (_, index, hex) => {
    const { suite, description } = printed[Number(index)]!;
    (encodings[suite] ??= {})[description] = [...Buffer.from(hex, "hex")];
    return "";
  });
  if (ENCODINGS_DIR) writeFileSync(join(ENCODINGS_DIR, "zig.json"), JSON.stringify(encodings));

  report(results, output, run.status ?? -1);

  if (!DEBUG_DIR) {
    // keep tmp-zig for inspection only when something failed
    if ((run.status ?? -1) === 0) rmSync(BUILD_DIR, { recursive: true, force: true });
  }

  process.exit(harnessFailures(results, run.status ?? -1).length === 0 ? 0 : 1);
}

/**
 * Every reason this run must not be reported as green. `zig test` only sees the
 * suites that generated, so a generator crash (or a corpus that is missing or
 * entirely skipped) would otherwise vanish from the result.
 */
function harnessFailures(results: SuiteResult[], zigExit: number): string[] {
  const reasons: string[] = [];
  if (zigExit !== 0) reasons.push(`zig test exited ${zigExit}`);
  for (const r of results) {
    if (r.status === "error") reasons.push(`codegen crashed for ${r.name}: ${r.reason}`);
    if (r.status === "codegen_skip") reasons.push(`codegen not implemented for ${r.name}: ${r.reason}`);
    if ((r.constructSkips ?? 0) > 0) {
      reasons.push(`${r.constructSkips} case(s) of ${r.name} not constructible by the harness (DEBUG_CONSTRUCT=1 for why)`);
    }
  }
  const emitted = results.reduce((n, r) => n + r.emittedCases, 0);
  if (results.length === 0 && FILTER_RE) {
    reasons.push(`no test suite matches the filter '${FILTER_SRC}'`);
  } else if (!FILTER_RE && emitted === 0) {
    reasons.push(`no test cases were emitted (is the corpus exported to ${TESTS_DIR}?)`);
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/**
 * Parse zig test output. Passing tests print `N/M <name>...OK`. A FAILING test
 * does NOT print `...FAIL` on that line — instead zig prints the assertion diff
 * plus a stack trace whose test frame reads `in test.<name> (root.zig)`, and a
 * final `X passed; Y skipped; Z failed.` summary line.
 */
function parseZigOutput(output: string): { passed: number; failed: number; failNames: string[]; compiled: boolean } {
  let passed = (output.match(/\.\.\.OK\s*$/gm) || []).length;
  let failed = 0;
  const summary = output.match(/(\d+)\s+passed;\s+(\d+)\s+skipped;\s+(\d+)\s+failed/);
  if (summary) {
    passed = parseInt(summary[1], 10);
    failed = parseInt(summary[3], 10);
  }
  const failNames = Array.from(
    new Set(Array.from(output.matchAll(/ in test\.(.+?) \(root\.zig\)/g)).map((m) => m[1])),
  );
  // If zig never produced a summary AND emitted a compile error, treat as compile failure.
  const compiled = summary !== null || /\.\.\.OK\s*$/m.test(output);
  return { passed, failed, failNames, compiled };
}

function report(results: SuiteResult[], output: string, exitCode: number) {
  const ok = results.filter((r) => r.status === "ok");
  const skipped = results.filter((r) => r.status === "codegen_skip");
  const errored = results.filter((r) => r.status === "error");
  const validation = results.filter((r) => r.status === "validation");
  // Validation-only suites are not codegen targets; exclude them from the
  // generated/skip denominator so the numbers reflect real feature coverage.
  const codegenTotal = results.length - validation.length;
  const emittedCases = ok.reduce((n, r) => n + r.emittedCases, 0);
  const constructSkipTotal = ok.reduce((n, r) => n + (r.constructSkips ?? 0), 0);
  const inexpressible = ok.flatMap((r) => (r.inexpressible ?? []).map((d) => `${r.name}: ${d}`));
  const reencodeOnlyTotal = ok.reduce((n, r) => n + (r.reencodeOnly ?? 0), 0);
  const codegenSkippedCases = skipped.reduce((n, r) => n + r.cases, 0);
  const { passed, failed, failNames, compiled } = parseZigOutput(output);

  if (REPORT === "json") {
    console.log(JSON.stringify({
      suites: { total: results.length, codegenTotal, ok: ok.length, codegen_skip: skipped.length, error: errored.length, validation: validation.length },
      cases: {
        emitted: emittedCases, passed, failed,
        not_run: { inexpressible, not_constructible: constructSkipTotal, in_codegen_skipped_suites: codegenSkippedCases },
        decoded_value_not_compared: reencodeOnlyTotal,
      },
      compiled,
      exitCode,
      failures: failNames,
    }, null, 2));
    return;
  }

  const validationNote = validation.length > 0 ? ` (+${validation.length} validation-only, not codegen targets)` : "";
  console.log(`\nZig harness: ${codegenTotal} codegen suites — ${ok.length} generated, ${skipped.length} codegen-skipped, ${errored.length} errored${validationNote}`);
  console.log(`Test cases: ${emittedCases} emitted, ${passed} passed, ${failed} failed (zig exit ${exitCode})`);
  console.log(`Not run: ${inexpressible.length} whose value the types cannot state (a computed field, or a number its field cannot hold), ${constructSkipTotal} not constructible, ${codegenSkippedCases} in codegen-skipped suites`);
  console.log(`Decoded value not compared (re-encoded bytes only): ${reencodeOnlyTotal}`);

  const failures = harnessFailures(results, exitCode);
  if (failures.length > 0) {
    console.log(`\n--- Harness FAILED ---`);
    for (const f of failures) console.log(`  ${f}`);
  }

  if (REPORT === "coverage") {
    // Suites that generated but emitted fewer cases than they have (excluding
    // inexpressible cases) — a value-construction gap worth surfacing.
    console.log(`\n--- Partially-emitted generated suites ---`);
    let any = false;
    for (const r of ok) {
      if ((r.constructSkips ?? 0) > 0) {
        any = true;
        console.log(`  ${r.name}: ${r.constructSkips} case(s) not constructible (${r.emittedCases} emitted)`);
      }
    }
    if (!any) console.log(`  (none)`);
    return;
  }

  if (REPORT === "skips") {
    // Bucket codegen-skipped suites by their ZigNotImplemented reason so the
    // remaining feature gaps are visible at a glance during phased work.
    const buckets = new Map<string, string[]>();
    for (const r of skipped) {
      const m = /Zig generator: (.*?) not implemented/.exec(r.reason ?? "");
      const key = (m ? m[1] : (r.reason ?? "")).replace(/'[^']*'/g, "'X'");
      (buckets.get(key) ?? buckets.set(key, []).get(key)!).push(r.name);
    }
    console.log(`\n--- Codegen-skipped suites by reason (${skipped.length} total) ---`);
    for (const [key, names] of [...buckets.entries()].sort((a, b) => b[1].length - a[1].length)) {
      console.log(`  [${names.length}] ${key}`);
      for (const n of names.slice(0, 4)) console.log(`        ${n}`);
      if (names.length > 4) console.log(`        … +${names.length - 4} more`);
    }
    return;
  }

  if (REPORT === "summary") return;

  if (!compiled && exitCode !== 0) {
    console.log(`\n--- Batch failed to compile — raw zig output tail ---`);
    console.log(output.split("\n").slice(-50).join("\n"));
  } else if (failNames.length > 0) {
    console.log(`\n--- Failing tests ---`);
    for (const n of failNames) console.log(`  FAIL ${n}`);
  }

  if (REPORT === "failing-tests") return;

}

main();
