// ABOUTME: Computed-field encode emission for the Zig generator.
// ABOUTME: Phase 3. Same-struct length_of/count_of/position_of/crc32_of.
//
// The load-bearing two-pass primitives (placeholderU{8,16,32,64} / patch / the
// EncodeContext deferred-patch resolver) already live in the Zig runtime and are
// exercised by its unit tests. This module is where the GENERATOR emits calls to
// them.
//
// Phase 3a (this file, same-struct):
//   - length_of / count_of <sibling>  — value is the field's logical length
//     (string/bytes byte count, array element count), all == the Zig slice
//     `.len`, so it is written immediately (the value is known from the input).
//   - position_of <sibling>           — a fixed-width placeholder is written
//     now; the struct-level back-patch (emitComputedBackpatch) fills in the
//     target field's start offset once every field has been encoded.
//   - crc32_of <sibling>              — the CRC32 over the bytes that the target
//     holds, without prefix or terminator, which are known from the input as well.
//
// Cross-struct (`../parent`) and selector (`first<T>`/`last<T>`/`corresponding<T>`)
// targets need the threaded EncodeContext instead of local variables.

import { translateConditional } from "./expression.js";
import { RT, ENC, CTX, ERR } from "./context.js";
import { zigFieldLocal, zigFieldName, uniqueVar } from "./naming.js";
import { zigEndianness, zigPrimitiveType, resolveAlias, classifyTypeDef, varlengthWriteMethod } from "./types.js";
import { isRecursiveArray } from "./recursion.js";
import { hasPadding } from "../measurable-size.js";
import { referencedTypes } from "../recursion.js";
import { hasEncodedLength, isNumberField, isPathIntoSibling, measuredParentPaths, parentPath, parentTargetPaths, pathSteps, selectedItemPaths, summedPaths } from "../length-target.js";
import { ZigNotImplemented, type EmitCtx } from "./encode.js";
import { unionTypeSwitchExpr } from "./union.js";
import { arraysNamed, contextReferencedNames, definitionContextNeeds, hasBackReferences, positionedFields, positionedNames, selectedArrays } from "../encode-context.js";

/** Map a computed field's integer storage type to its placeholder method suffix. */
export const PLACEHOLDER_SUFFIX: Record<string, "U8" | "U16" | "U32" | "U64"> = {
  uint8: "U8",
  uint16: "U16",
  uint32: "U32",
  uint64: "U64",
};

/** Map a computed field's integer storage type to its runtime PatchWidth tag. */
const PATCH_WIDTH: Record<string, "u8" | "u16" | "u32" | "u64"> = {
  uint8: "u8",
  uint16: "u16",
  uint32: "u32",
  uint64: "u64",
};

/**
 * A plain `../field` parent reference (any number of `../`, then a single bare
 * identifier — no dotted path, no `[selector]`). Returns `{ levels, name }`
 * where `levels` is the number of `../` segments (1 = direct parent, matching
 * the runtime's `frameAtLevel`/`parentLength` level convention), or null if the
 * target isn't a plain parent ref (a selector, a `_root.` ref, or a dotted path).
 */
export function parsePlainParentRef(target: string | undefined): { levels: number; name: string } | null {
  if (!target || !target.startsWith("../")) return null;
  let rem = target;
  let levels = 0;
  while (rem.startsWith("../")) {
    levels++;
    rem = rem.slice(3);
  }
  // A bare identifier only — dotted paths and selectors aren't plain refs.
  if (rem.length === 0 || rem.includes(".") || rem.includes("[")) return null;
  return { levels, name: rem };
}

/** Is this target a cross-struct parent / root reference (handled in Phase 3b)? */
export function isParentRef(target: string | undefined): boolean {
  return !!target && (target.startsWith("../") || target.startsWith("_root"));
}

/** Does this target use a first/last/corresponding selector (Phase 3e)? */
export function isSelector(target: string | undefined): boolean {
  return !!target && (target.includes("[first<") || target.includes("[last<") || target.includes("[corresponding<"));
}

/** Strip any leading `../` segments, returning the bare (array) name. */
export function bareArrayName(target: string): string {
  let rem = target;
  while (rem.startsWith("../")) rem = rem.slice(3);
  return rem;
}

export interface SelectorTarget {
  /** Bare array field name the selector indexes into (e.g. "chunks"). */
  arrayName: string;
  /** Type filter inside the angle brackets (e.g. "DataChunk"). */
  filterType: string;
  selector: "first" | "last" | "corresponding";
  /** Dotted sub-path after the selector, if any (e.g. "payload"); "" when none. */
  subPath: string;
}

/**
 * Parse a `first<T>` / `last<T>` / `corresponding<T>` selector target. Mirrors
 * the reference parsers (parseFirstLastTarget / parseCorrespondingTarget in
 * src/generators/typescript/computed-fields.ts). Any number of leading `../`
 * segments are stripped — selector resolution is keyed on the bare array name in
 * the global position map, not on frame depth. Returns null for non-selectors.
 */
export function parseSelectorTarget(target: string | undefined): SelectorTarget | null {
  if (!target) return null;
  const m = target.match(/(?:\.\.\/)*([^[]+)\[(first|last|corresponding)<(\w+)>\](?:\.(.+))?$/);
  if (!m) return null;
  return {
    arrayName: m[1],
    selector: m[2] as "first" | "last" | "corresponding",
    filterType: m[3],
    subPath: m[4] ?? "",
  };
}

/** Whether every array of this name is in the output before the structs of the type that is being emitted. */
function isArrayWrittenBefore(arrayName: string, { schema, selfTypeName }: EmitCtx): boolean {
  if (!selfTypeName) return false;
  const holdsSelf = (definition: any, seen: Set<string>): boolean =>
    [...referencedTypes(definition, schema)].some((name) => {
      if (name === selfTypeName) return true;
      if (seen.has(name)) return false;
      seen.add(name);
      return holdsSelf(schema.types[name], seen);
    });
  return Object.values<any>(schema.types).every(({ sequence }) => {
    const index = sequence?.findIndex((field: any) => field.name === arrayName) ?? -1;
    return index < 0 || !holdsSelf(sequence.slice(0, index + 1), new Set());
  });
}

/** Those of a struct's own arrays that must record their items. */
export function trackedArrayFields(fields: any[], schema: any): Set<string> {
  return new Set(arraysNamed(selectedArrays(schema), fields, schema));
}

/** Local var holding the record of a tracked array's items. */
export function trackedArrayVar(name: string): string {
  return zigFieldLocal("_items_of_", name);
}

/**
 * The loop that encodes the items of an array. For a tracked array (see
 * `trackedArrayFields`) it records where each item starts and ends; if a type
 * inside the items uses `corresponding<T>` it also keeps track of the item it is
 * at. `before` and `after` are per-item framing, which is not part of the item.
 */
export function emitArrayLoop(
  field: any,
  value: string,
  itemVar: string,
  item: { before?: string[]; encode: string[]; after?: string[] },
  ctx: EmitCtx,
  indent: string,
): string[] {
  const { before = [], after = [] } = item;
  const encode = field.contentVar ? countBits(item.encode, field.contentVar, indent + "    ") : item.encode;
  const tracked = ctx.trackedArrays?.has(field.name) ? trackedArrayVar(field.name) : null;
  const loop = (body: string[]) => [`${indent}for (${value}) |${itemVar}| {`, ...body, `${indent}}`];
  if (!tracked && !definitionContextNeeds(field.items, ctx.schema).correlates) return loop([...before, ...encode, ...after]);

  const inner = indent + "    ";
  const items = typeof field.items === "string" ? { type: field.items } : field.items;
  const typeExpr = unionTypeSwitchExpr(items, ctx.schema, itemVar);
  const typeVar = `${itemVar}_type`;
  const typeArg = typeExpr ? typeVar : `"${items.type}"`;
  return [
    `${indent}try ${CTX}.enterArray(${tracked ?? "null"});`,
    ...loop([
      ...before,
      ...(typeExpr ? [`${inner}const ${typeVar} = ${typeExpr};`] : []),
      `${inner}${CTX}.nextItem(${typeArg});`,
      ...(tracked
        ? [
            `${inner}const ${itemVar}_start = ${ENC}.byteOffset();`,
            // The first frame pushed from here on is the item's own
            `${inner}const ${itemVar}_mark = ${CTX}.frameMark();`,
          ]
        : []),
      ...encode,
      ...(tracked
        ? [`${inner}try ${CTX}.trackItem(${tracked}, ${typeArg}, ${itemVar}_start, ${ENC}.byteOffset(), ${CTX}.frameAt(${itemVar}_mark));`]
        : []),
      ...after,
    ]),
    `${indent}${CTX}.leaveArray();`,
  ];
}

/** Add the bits that this code writes to a variable. */
export function countBits(encode: string[], variable: string, indent: string): string[] {
  const start = uniqueVar("_counted_from");
  return [
    `${indent}const ${start} = ${ENC}.bitPosition();`,
    ...encode,
    `${indent}${variable} += ${ENC}.bitPosition() - ${start};`,
  ];
}

/**
 * Whether a `sum_of_sizes` in another struct counts less of this field than all it takes in
 * the message. The code that encodes it then adds up the bits of its content in the variable
 * that is named in its `contentVar`.
 */
export function countsContent(field: any, schema: any): boolean {
  if (!["string", "bytes", "array", "optional"].includes(field.type) || field.const !== undefined) return false;
  return [...summedPaths(schema)].some((path) => path.split(".").pop() === field.name);
}

/** Local var holding a position/crc placeholder handle for field `name`. */
export function placeholderVar(name: string): string {
  return zigFieldLocal("_ph_", name);
}

/** Local var holding the start byte offset of a tracked target field. */
export function fieldOffVar(name: string): string {
  return zigFieldLocal("_field_off_", name);
}

/** Local var holding the start byte offset of a field, for parent-frame range recording. */
export function frameStartVar(name: string): string {
  return zigFieldLocal("_s_", name);
}

/**
 * The fields of a struct whose length and place in the output its frame records:
 * those with a name that some reference in the schema looks up, by `../` or in an
 * item that a selector picks.
 */
export function frameFields(fields: any[], schema: any): any[] {
  const onPaths = new Set([...summedPaths(schema), ...selectedItemPaths(schema)].flatMap((path) => path.split(".")));
  const names = [contextReferencedNames(schema), positionedNames(schema), onPaths];
  return fields.filter((field) => names.some((set) => set.has(field.name)));
}

/**
 * Does any struct field reference a sibling-length/count field by a *bare* name
 * that is NOT a field of its own struct? Such a reference resolves against an
 * ancestor scope — e.g. a DNS payload struct (`DnsQuery`) whose `questions`
 * array is `length_field: "qdcount"`, where `qdcount` lives in the outer header
 * (`DnsFrame`). When the ancestor is the schema's entry type, the already-present
 * `root` decode pointer resolves it (see `siblingRef`). `_root.`/`../`-prefixed
 * refs are handled elsewhere and ignored here.
 */
export function schemaHasAncestorFieldRefs(schema: any): boolean {
  const bareOuter = (ref: any, localNames: Set<string>): boolean => {
    if (typeof ref !== "string" || !ref) return false;
    if (ref.startsWith("_root") || ref.startsWith("../")) return false;
    const head = zigFieldName(ref.split(".")[0]);
    return !localNames.has(head);
  };
  for (const typeDef of Object.values(schema.types || {})) {
    const seq = (typeDef as any)?.sequence;
    if (!Array.isArray(seq)) continue;
    const localNames = new Set<string>(
      seq.filter((f: any) => f && f.name).map((f: any) => zigFieldName(f.name)),
    );
    for (const f of seq) {
      if (bareOuter(f?.length_field, localNames)) return true;
      if (bareOuter(f?.count_field, localNames)) return true;
      if (f?.items && (bareOuter(f.items.length_field, localNames) || bareOuter(f.items.count_field, localNames))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The call by which a parent registers a field's `length_of` value so a child's
 * `length_of ../field` resolves synchronously: array/string/bytes -> `.len`
 * (element/byte count), number -> the value itself (a negative one is not
 * registered, as it is no length). Returns null for fields that can't be a plain
 * synchronous length target (structs, bool/float) — a child referencing one will fault at runtime rather than silently
 * miscompute. With an `encoding`, it is the length of the text in that.
 */
function frameLengthCall(field: any, ctx: EmitCtx, frameVar: string, encoding?: string): string | null {
  if (!field.name || field.computed || field.const !== undefined) return null;
  const name = textName(field.name, encoding);
  const { schema } = ctx;
  const access = `${ctx.selfPath}.${zigFieldName(field.name)}`;
  const setLen = `setLength(${frameVar}, "${name}", ${lengthOf(field, access, ctx, encoding)})`;
  if (isNumberField(field)) {
    return `setScalarLength(${frameVar}, "${name}", ${field.conditional ? `(${access} orelse 0)` : access})`;
  }
  if (field.type === "string" || field.type === "bytes" || field.type === "array") {
    return setLen;
  }
  // Type reference resolving to a string/bytes/array alias also has a `.len`.
  if (typeof field.type === "string" && !zigPrimitiveType(field)) {
    const resolved = resolveAlias(schema, field.type);
    const cls = classifyTypeDef(resolved);
    if (cls === "string" || cls === "bytes" || cls === "array") return setLen;
  }
  return null;
}

/** The slice a string, bytes or array value consists of. */
function sliceOf(field: any, access: string, schema: any): string {
  return typeof field?.type === "string" && isRecursiveArray(field.type, schema) ? `${access}.value` : access;
}

/**
 * The bytes that a `crc32_of` covers for a field: what it holds, without prefix or
 * terminator, and none for a conditional one that is not written. Returns null for a
 * field whose value is not a slice of those bytes.
 */
function checksummedSlice(field: any, access: string, ctx: EmitCtx): string | null {
  const definition = field.type in ctx.schema.types ? resolveAlias(ctx.schema, field.type) : field;
  const isBytes = definition.type === "bytes"
    || (definition.type === "array" && definition.items?.type === "uint8")
    || (definition.type === "string" && ["utf8", "ascii"].includes(definition.encoding ?? "utf8"));
  if (!isBytes) return null;
  if (!field.conditional) return access;
  return `(if (${translateConditional(field.conditional, ctx.selfPath, ctx.fields, ctx.schema)}) (${access} orelse "") else "")`;
}

/**
 * An expression on the value of the field that a path leads to from the struct being encoded,
 * or `absent` if a struct on the way is. A condition on the field itself is up to `emit`.
 */
function atPath(path: string, ctx: EmitCtx, absent: string, emit: (field: any, access: string, place: EmitCtx) => string | null): string | null {
  const steps = pathSteps(path, ctx.fields ?? [], ctx.schema);
  const walk = (index: number, struct: string): string | null => {
    const { field, fields } = steps[index];
    const place = { ...ctx, selfPath: struct, fields: fields as any[] };
    const access = `${struct}.${zigFieldName(field.name)}`;
    if (index === steps.length - 1) return emit(field, access, place);
    if (!field.conditional) return walk(index + 1, access);
    const inside = walk(index + 1, `step_${index}`);
    return inside && `(if (${translateConditional(field.conditional, struct, place.fields, ctx.schema)}) (if (${access}) |step_${index}| ${inside} else ${absent}) else ${absent})`;
  };
  return steps.length > 0 ? walk(0, ctx.selfPath) : null;
}

/** What checksummedSlice() gives for the field that a path leads to. */
function checksummedPath(path: string, ctx: EmitCtx): string | null {
  return atPath(path, ctx, `""`, checksummedSlice);
}

const checksummedNamesCache = new WeakMap<object, ReadonlySet<string>>();

/** The names of the fields that a `crc32_of` in another struct covers. */
function checksummedNames(schema: any): ReadonlySet<string> {
  const known = checksummedNamesCache.get(schema);
  if (known) return known;
  const targets = Object.values<any>(schema.types)
    .flatMap(({ sequence }) => sequence ?? [])
    .filter(({ computed }: any) => computed?.type === "crc32_of" && (isParentRef(computed.target) || isSelector(computed.target)));
  const names = new Set<string>(targets.flatMap(({ computed }: any) => computed.target.match(/\w+$/) ?? []));
  checksummedNamesCache.set(schema, names);
  return names;
}

/** The name in a frame of a field, or of its text in an encoding that a length_of states. */
function textName(name: string, encoding: string | undefined): string {
  return encoding ? `${name}:${encoding}` : name;
}

const textEncodingsCache = new WeakMap<object, ReadonlyMap<string, ReadonlySet<string>>>();

/** The encodings in which a `length_of` in another struct counts the text of a field, by the name of the field. */
function textEncodings(schema: any): ReadonlyMap<string, ReadonlySet<string>> {
  const known = textEncodingsCache.get(schema);
  if (known) return known;
  const encodings = new Map<string, Set<string>>();
  for (const { sequence } of Object.values(schema.types) as any[]) {
    for (const { computed } of sequence ?? []) {
      if (computed?.type !== "length_of" || !computed.encoding || !(isParentRef(computed.target) || isSelector(computed.target))) continue;
      const [name] = computed.target.match(/\w+$/) ?? [];
      if (name) encodings.set(name, (encodings.get(name) ?? new Set()).add(computed.encoding));
    }
  }
  textEncodingsCache.set(schema, encodings);
  return encodings;
}

/**
 * The number of items of an array or bytes value, or of bytes that a string takes in
 * `textEncoding`, which is its own if not given.
 */
export function valueLength(field: any, access: string, schema: any, textEncoding?: string): string {
  const definition = field?.type in schema.types ? resolveAlias(schema, field.type) : field;
  const encoding = definition?.type === "string" ? textEncoding ?? definition.encoding ?? "utf8" : "utf8";
  if (encoding === "latin1") return `(try ${RT}.latin1Length(${access}))`;
  if (encoding === "utf16") return `(try ${RT}.utf16Length(${access}))`;
  return `${sliceOf(field, access, schema)}.len`;
}

/** The length of a string, bytes, array or number field; 0 for a conditional one that is not written. */
function lengthOf(field: any, access: string, ctx: EmitCtx, encoding?: string): string {
  const lengthAt = (place: string) => isNumberField(field) ? `(try ${RT}.numberLength(${place}))` : valueLength(field, place, ctx.schema, encoding);
  if (!field?.conditional) return lengthAt(access);
  const condition = translateConditional(field.conditional, ctx.selfPath, ctx.fields, ctx.schema);
  const length = `if (${access}) |present| ${lengthAt("present")} else 0`;
  return `(if (${condition}) (${length}) else 0)`;
}

/**
 * Emit the eager parent-frame registrations, run at the top of a struct's encode
 * (before any child is encoded): the lengths, so that `length_of ../field` children can
 * read the value synchronously, and the bytes that a `crc32_of` covers.
 */
export function emitFrameLengthRegistration(
  fields: any[],
  ctx: EmitCtx,
  frameVar: string,
  indent: string,
): string[] {
  const lines: string[] = [];
  for (const f of fields) {
    for (const encoding of [undefined, ...(textEncodings(ctx.schema).get(f.name) ?? [])]) {
      const call = frameLengthCall(f, ctx, frameVar, encoding);
      if (call !== null) lines.push(`${indent}try ${CTX}.${call};`);
    }
    if (hasEncodedLength(f, ctx.schema)) lines.push(`${indent}try ${CTX}.setMeasured(${frameVar}, "${f.name}");`);
    const covered = checksummedNames(ctx.schema).has(f.name) && !f.computed && f.const === undefined
      ? checksummedSlice(f, `${ctx.selfPath}.${zigFieldName(f.name)}`, ctx)
      : null;
    if (covered) lines.push(`${indent}try ${CTX}.setBytes(${frameVar}, "${f.name}", ${covered});`);
  }
  return lines;
}

/** Whether a path like `../head.name` or `../items[first<T>].head.name` may lead through the struct in the field `name`. */
export function isOnParentPath(name: string, schema: any): boolean {
  return [...parentTargetPaths(schema), ...selectedItemPaths(schema), ...positionedFields(schema)].some((path) => path.split(".").slice(0, -1).includes(name));
}

/** Local var with the frame history from before a field that is on such a path. */
export function frameMarkVar(name: string): string {
  return zigFieldLocal("_mark_", name);
}

/** Local var holding where the content that the varlength field `name` measures starts. */
export function contentStartVar(name: string): string {
  return zigFieldLocal("_content_", name);
}

/**
 * A call that puts the varlength `length` in front of what was written since `start`,
 * a variable with the result of `startContent`. Its value is by how much that moved.
 */
export function insertLengthCall(start: string, field: any, length: string): string {
  return `try ${CTX}.insertLength(${ENC}, ${start}, ${RT}.BitStreamEncoder.${varlengthWriteMethod(field)}, ${length})`;
}

/** Refuses content with back references or padding behind a varlength: the pointers in it, or how much padding there is, would have to change with its width. */
export function checkMovable(content: unknown, lengthName: string, schema: any): void {
  if (hasBackReferences(schema) && definitionContextNeeds(content, schema).offsets) {
    throw new ZigNotImplemented(`back references in what '${lengthName}' measures, behind a length of variable width,`);
  }
  if (hasPadding(content, schema)) throw new ZigNotImplemented(`padding in what '${lengthName}' measures, behind a length of variable width,`);
}

/** Local var holding the end byte offset of a field that a length measures. */
export function fieldEndVar(name: string): string {
  return zigFieldLocal("_field_end_", name);
}

/**
 * Does this same-struct `length_of` need a measure-then-patch (a u32
 * placeholder back-patched with the target's encoded byte span) rather than the
 * synchronous `.len` write? True when the target has a named type, whose length is
 * its encoded size, or is an inline discriminated_union / choice. Inline strings,
 * bytes and arrays are measured by their content, which is known up front, and so is any
 * text in an encoding that the length states.
 */
export function lengthOfNeedsMeasure({ target, encoding }: any, schema: any, fields: any[] | undefined): boolean {
  if (!fields || encoding) return false;
  const tf = fields.find((f) => f.name === target);
  if (!tf) return false;
  if (tf.type === "discriminated_union" || tf.type === "choice") return true;
  if (tf.type === "string" || tf.type === "bytes" || tf.type === "array") return false;
  if (zigPrimitiveType(tf) !== null) return false;
  return tf.type in schema.types;
}

// ---------------------------------------------------------------------------
// field_id_delta (Thrift-style stateful field-id deltas)
// ---------------------------------------------------------------------------

/**
 * Struct-scoped accumulator holding the last EMITTED absolute field id. Declared
 * once per encode/decode body when the struct has any `field_id_delta` field, and
 * advanced only by fields that are actually emitted (conditional-true), so a
 * dropped optional field makes the next delta jump across it.
 */
export const FIELD_ID_ACC = "__field_id_acc";

/** True if any field in the sequence is a `field_id_delta` computed field. */
export function structHasFieldIdDelta(fields: any[]): boolean {
  return fields.some((f: any) => f?.computed?.type === "field_id_delta");
}

/**
 * Encode a `field_id_delta` computed field: write `id - acc` (the gap since the
 * last emitted id) in the field's type, then advance the accumulator to `id`.
 * The caller wraps this in the field's conditional guard when present, so the
 * accumulator only advances for emitted fields.
 */
export function emitFieldIdDeltaEncode(field: any, ctx: EmitCtx, indent: string): string[] {
  const id = field.computed.id ?? 0;
  const delta = uniqueVar("_fid_delta");
  const write =
    field.type === "bit" ? [`${indent}try ${ENC}.writeBits(${delta}, ${field.size});`] :
    field.type === "varlength" ? [`${indent}try ${ENC}.${varlengthWriteMethod(field)}(${delta});`] :
    emitIntWrite(field.type, delta, zigEndianness(field.endianness, ctx.endianness), indent);
  return [
    // Ids that go backwards have no unsigned delta.
    `${indent}const ${delta} = std.math.sub(u64, ${id}, ${FIELD_ID_ACC}) catch return ${ERR}.InvalidValue;`,
    `${indent}${FIELD_ID_ACC} = ${id};`,
    ...write,
  ];
}

/**
 * Emit a write of a computed integer VALUE (`expr`) as an unsigned int type.
 * `writeLength` fails on a value that doesn't fit, where `@intCast` would trap
 * or, in ReleaseFast, write a wrong length.
 */
export function emitIntWrite(intType: string, expr: string, e: string, indent: string): string[] {
  const width = PATCH_WIDTH[intType];
  if (!width) throw new ZigNotImplemented(`length storage type '${intType}'`);
  return [`${indent}try ${ENC}.writeLength(${width}, ${expr}, ${e});`];
}

/** Whether emitComputedBackpatch fills in this computed field once its struct is written. */
export function isBackpatched(field: any, ctx: EmitCtx): boolean {
  const c = field.computed;
  if (field.type === "varlength") return false; // its width is not known before its value
  if (c?.from_after_field) return true;
  if (!c?.target || isParentRef(c.target) || isSelector(c.target) || isPathIntoSibling(c)) return false;
  return c.type === "position_of"
    || (c.type === "length_of" && lengthOfNeedsMeasure(c, ctx.schema, ctx.fields));
}

/** The placeholder of a back-patched field, null when its condition fails. */
export function emitConditionalPlaceholder(field: any, cond: string, indent: string): string[] {
  const suffix = PLACEHOLDER_SUFFIX[field.type];
  if (!suffix) throw new ZigNotImplemented(`back-patched field of type '${field.type}'`);
  return [`${indent}const ${placeholderVar(field.name)} = if (${cond}) try ${ENC}.placeholder${suffix}() else null;`];
}

/**
 * Emit the inline encode for a computed field (the write or placeholder at the
 * field's own position). The struct-level back-patch (emitComputedBackpatch)
 * later resolves the placeholders of positions and measured lengths.
 */
export function emitComputedEncode(field: any, ctx: EmitCtx, indent: string): string[] {
  const computed = field.computed;
  const e = zigEndianness(field.endianness, ctx.endianness);
  const intType = field.type;
  // varlength (DER/LEB128/…) computed fields are supported only on the
  // synchronous length_of/count_of paths below, where the value is known
  // directly from the input (`self.<target>.len`) or from what is written, and
  // written with the varlength method — no fixed-width placeholder is possible.
  // All other computed kinds (position_of/crc32_of/measure/sum) require a
  // back-patchable fixed slot and stay integer-only.
  const isVarlen = intType === "varlength";
  if (!(intType in PLACEHOLDER_SUFFIX) && !isVarlen) {
    throw new ZigNotImplemented(`computed field of non-integer type '${intType}'`);
  }
  const t = computed.type;
  const target: string | undefined = computed.target;
  // An optional constant `offset` is added to the computed length/count (e.g. an
  // ASN.1 BIT STRING whose DER length covers a leading unused-bits byte in
  // addition to the value bytes: `length_of value` + 1).
  const offset: number = computed.offset ?? 0;
  // Emit a synchronous write of a known computed value, dispatching on the
  // field's storage shape (fixed int vs. varlength).
  const writeValue = (expr: string): string[] => {
    const v = offset ? `(try ${RT}.offsetLength(${expr}, ${offset}))` : expr;
    return isVarlen
      ? [`${indent}try ${ENC}.${varlengthWriteMethod(field)}(@intCast(${v}));`]
      : emitIntWrite(intType, v, e, indent);
  };
  if (isVarlen && t !== "length_of" && t !== "count_of") {
    // Only length/count prefixes are naturally varlength (DER, LEB128, …); the
    // offset/checksum/sum kinds need a fixed-width back-patch slot.
    throw new ZigNotImplemented(`varlength computed field of kind '${t}'`);
  }

  if (t === "length_of" || t === "count_of") {
    if (computed.from_after_field) {
      // Filled in once what it covers, the rest of the struct, is written. With a
      // varlength there is no place to keep free: see measuredLengths in index.ts.
      return [`${indent}const ${placeholderVar(field.name)} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`];
    }
    if (!target) throw new ZigNotImplemented(`${t} without target`);
    const sel = parseSelectorTarget(target);
    if (sel) {
      if (isVarlen) {
        // Its width depends on the number, so there is no slot to fill in later
        if (sel.subPath || !isArrayWrittenBefore(sel.arrayName, ctx)) {
          throw new ZigNotImplemented("varlength length_of selector, unless it picks an item of an array that comes before");
        }
        return writeValue(`(try ${CTX}.itemSize("${sel.arrayName}", .${sel.selector}, "${sel.filterType}"))`);
      }
      // `length_of arr[first<T>|…].subfield`: the selected element's logical
      // sub-field length isn't known here (the element encodes later), so reserve
      // a slot now and defer a selector_length patch. The resolver reads the
      // chosen element's frame (`subfield.length`) once the tree is encoded.
      // Without a sub-field, a length is the element's own encoded size.
      if (!sel.subPath && t !== "length_of") {
        throw new ZigNotImplemented(`${t} selector without a sub-field`);
      }
      const text = { ...sel, subPath: sel.subPath && textName(sel.subPath, computed.encoding) };
      return emitSelectorFramePatch(field, intType, text, e, "selector_length", indent, offset, t === "count_of" || computed.encoding !== undefined);
    }
    const intoSibling = isPathIntoSibling(computed);
    if (intoSibling) {
      const { field: measured } = pathSteps(target, ctx.fields ?? [], ctx.schema).at(-1) ?? {};
      if (computed.encoding || ["string", "bytes", "array"].includes(measured?.type)) {
        return writeValue(atPath(target, ctx, "0", (inside, access, place) => lengthOf(inside, access, place, computed.encoding))!);
      }
      const indexOf = (name: string) => ctx.fields?.findIndex((f) => f.name === name) ?? -1;
      if (isVarlen && indexOf(target.split(".")[0]) > indexOf(field.name)) {
        throw new ZigNotImplemented(`varlength length_of '${target}', which comes later and has to be encoded to measure it`);
      }
    }
    // A path like `head.name` starts in the frame of this struct itself
    const [, up, path] = target.match(/^((?:\.\.\/)*)(\w+(?:\.\w+)*)$/) ?? [];
    if (t === "length_of" && (intoSibling || (up && (path.includes(".") || (!computed.encoding && measuredParentPaths(ctx.schema).has(path)))))) {
      const name = textName(path, computed.encoding);
      // The encoded size of a field may only be known later: that needs a slot
      const length = uniqueVar("_length");
      const frame = uniqueVar("_frame");
      const lines = [
        `${indent}switch (try ${CTX}.lengthOfParent(${up.length / 3}, "${name}")) {`,
        `${indent}    .known => |${length}| {`,
        ...writeValue(length).map((line) => `        ${line}`),
        `${indent}    },`,
      ];
      if (isVarlen) {
        // Its width depends on the size
        lines.push(`${indent}    .later => return ${ERR}.InvalidValue,`);
      } else {
        lines.push(
          `${indent}    .later => |${frame}| try ${CTX}.addDeferredPatch(.{ .parent_length = .{ ` +
            `.slot = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}(), .endianness = ${e}, ` +
            `.frame = ${frame}, .path = "${name}", .offset = ${offset} } }),`,
        );
      }
      return [...lines, `${indent}}`];
    }
    const parent = parsePlainParentRef(target);
    if (parent) {
      // Cross-struct `../field`: the parent eagerly registers the field's
      // length_of value into its frame before encoding children (array/string
      // element-or-byte count, or a scalar's value), so it is available
      // synchronously here. See `emitFrameLengthRegistration`.
      const read = `(${CTX}.parentLength(${parent.levels}, "${textName(parent.name, computed.encoding)}") orelse return ${ERR}.SchemaMismatch)`;
      return writeValue(read);
    }
    if (isParentRef(target)) {
      throw new ZigNotImplemented(`${t} target '${target}' (dotted/_root parent ref, later phase)`);
    }
    // length_of a struct / discriminated_union / choice has no synchronous `.len`:
    // reserve a fixed-width slot now and back-patch it with the target's encoded
    // byte span once it has been written (emitComputedBackpatch).
    if (t === "length_of" && lengthOfNeedsMeasure(computed, ctx.schema, ctx.fields)) {
      // Measuring a struct/DU/choice byte span needs a back-patchable fixed slot;
      // a varlength prefix has no fixed width, so this shape isn't expressible.
      if (isVarlen) {
        const indexOf = (name: string) => ctx.fields?.findIndex((f) => f.name === name) ?? -1;
        if (indexOf(target) < indexOf(field.name)) return writeValue(`(${fieldEndVar(target)} - ${fieldOffVar(target)})`);
        throw new ZigNotImplemented("varlength length_of a struct/union (measure-then-patch needs a fixed width)");
      }
      return [`${indent}const ${placeholderVar(field.name)} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`];
    }
    // Same-struct: string/bytes -> byte length; array -> element count. Both map
    // to the Zig slice `.len`, and the value is known from the input directly.
    const targetField = ctx.fields?.find((f) => f.name === target);
    return writeValue(lengthOf(targetField, `${ctx.selfPath}.${zigFieldName(target)}`, ctx, computed.encoding));
  }

  if (t === "position_of") {
    const intoSibling = isPathIntoSibling(computed);
    if (intoSibling || (isParentRef(target) && !isSelector(target))) {
      // A path like `head.body` starts in the frame of this struct itself
      const { levelsUp, path } = intoSibling ? { levelsUp: 0, path: target as string } : parentPath(target as string);
      const parent = { levels: levelsUp, name: path };
      // Cross-struct `position_of ../field`: the field's offset isn't known yet
      // (it is encoded later by the parent), so reserve a slot now and register
      // a deferred patch capturing the parent's frame. The resolver fills it in
      // once the whole tree is encoded and the parent has recorded the range.
      return emitParentDeferredPatch(field, intType, parent, e, "parent_position", indent, computed.alignment || 1);
    }
    const sel = parseSelectorTarget(target);
    if (sel) {
      // `position_of arr[first<T>|last<T>|corresponding<T>]`: reserve a slot now
      // and defer a selector_position patch. The parent records each element's
      // offset+type during the array encode (emitArrayLoop); the
      // resolver picks the matching element once the whole tree is encoded.
      if (sel.subPath) {
        throw new ZigNotImplemented(`position_of selector with sub-path '.${sel.subPath}' (only the element offset is a position)`);
      }
      return emitSelectorPositionPatch(field, intType, sel, e, indent, computed.alignment || 1);
    }
    // Same-struct: reserve a slot now; the back-patch fills in the target's
    // start offset once it has been encoded.
    return [`${indent}const ${placeholderVar(field.name)} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`];
  }

  if (t === "crc32_of") {
    if (isParentRef(target) && !isSelector(target)) {
      const { levelsUp, path } = parentPath(target as string);
      return emitParentDeferredPatch(field, intType, { levels: levelsUp, name: path }, e, "parent_crc32", indent, 1);
    }
    const sel = parseSelectorTarget(target);
    if (sel) {
      // `crc32_of arr[first<T>|…].subfield`: defer a selector_crc32 patch that
      // CRCs the bytes of the chosen element's sub-field (read from its frame)
      // once the whole tree is encoded.
      return emitSelectorFramePatch(field, intType, sel, e, "selector_crc32", indent);
    }
    const covered = checksummedPath(target ?? "", ctx);
    if (!covered) throw new ZigNotImplemented(`crc32_of '${target}', which is not a byte array`);
    return writeValue(`${RT}.computeCrc32(${covered})`);
  }

  if (t === "sum_of_type_sizes") {
    // Sum the encoded byte sizes of every element of `element_type` in the
    // (`../`) target array. The array isn't necessarily encoded yet (the
    // referencing struct can precede it), so reserve a slot now and defer a
    // selector_sum patch; the resolver sums each matching element's recorded
    // (end - offset) once the whole tree is encoded.
    if (!target) throw new ZigNotImplemented("sum_of_type_sizes without target");
    const elementType = computed.element_type;
    if (!elementType) throw new ZigNotImplemented("sum_of_type_sizes without element_type");
    const ph = placeholderVar(field.name);
    return [
      `${indent}const ${ph} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`,
      `${indent}try ${CTX}.addDeferredPatch(.{ .selector_sum = .{ ` +
        `.slot = ${ph}, .endianness = ${e}, ` +
        `.array = try ${CTX}.trackedArray("${bareArrayName(target)}"), .element_type = "${elementType}" } });`,
    ];
  }

  if (t === "sum_of_sizes") {
    // A target may be written later: reserve a slot, and fill it in once the whole
    // tree is encoded.
    const targets = (computed.targets as string[]).map(parentPath).map(({ levelsUp, path }) => `.{ .levels = ${levelsUp}, .path = "${path}" }`);
    return [
      `${indent}try ${CTX}.sumLater(try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}(), ${e}, &.{ ${targets.join(", ")} });`,
    ];
  }

  throw new ZigNotImplemented(`computed type '${t}'`);
}

/**
 * Emit a placeholder + a deferred `parent_position` / `parent_crc32` patch that
 * captures the ancestor frame `levels` up. The runtime resolves it after the
 * whole tree is encoded, when that frame knows of the target field.
 */
function emitParentDeferredPatch(
  field: any,
  intType: string,
  parent: { levels: number; name: string },
  e: string,
  op: "parent_position" | "parent_crc32",
  indent: string,
  alignment: number,
): string[] {
  const ph = placeholderVar(field.name);
  const frame = `(${CTX}.frameAtLevel(${parent.levels}) orelse return ${ERR}.SchemaMismatch)`;
  const lines = [
    `${indent}const ${ph} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`,
  ];
  if (op === "parent_position") {
    lines.push(
      `${indent}try ${CTX}.addDeferredPatch(.{ .parent_position = .{ ` +
        `.slot = ${ph}, .endianness = ${e}, ` +
        `.frame = ${frame}, .path = "${parent.name}", .alignment = ${alignment} } });`,
    );
  } else {
    lines.push(
      `${indent}try ${CTX}.addDeferredPatch(.{ .parent_crc32 = .{ ` +
        `.slot = ${ph}, .endianness = ${e}, ` +
        `.frame = ${frame}, .path = "${parent.name}" } });`,
    );
  }
  return lines;
}

/** The item a selector picks, as an expression. The context knows the item that is being encoded, for `corresponding<T>`. */
function selectedItem(sel: SelectorTarget): string {
  return `try ${CTX}.selectItem("${sel.arrayName}", .${sel.selector}, "${sel.filterType}")`;
}

/**
 * Emit a placeholder + a deferred `selector_position` patch for
 * `position_of arr[first<T>|last<T>|corresponding<T>]`: where the item starts, or
 * all ones when first/last find none (e.g. empty array).
 */
function emitSelectorPositionPatch(field: any, intType: string, sel: SelectorTarget, e: string, indent: string, alignment: number): string[] {
  const ph = placeholderVar(field.name);
  return [
    `${indent}const ${ph} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`,
    `${indent}try ${CTX}.addDeferredPatch(.{ .selector_position = .{ ` +
      `.slot = ${ph}, .endianness = ${e}, ` +
      `.item = ${selectedItem(sel)}, .alignment = ${alignment} } });`,
  ];
}

/**
 * Emit a placeholder + a deferred `selector_length` / `selector_crc32` patch for
 * `length_of`/`crc32_of arr[first<T>|last<T>|corresponding<T>].subfield`, which
 * reads the sub-field from the item's frame: its length (selector_length) or the
 * bytes it holds (selector_crc32). With `content` the length is the number of items, or
 * of bytes of text, whatever the type. A length without a sub-field is the item's own
 * encoded size.
 */
function emitSelectorFramePatch(
  field: any,
  intType: string,
  sel: SelectorTarget,
  e: string,
  op: "selector_length" | "selector_crc32",
  indent: string,
  offset = 0,
  content = false,
): string[] {
  const ph = placeholderVar(field.name);
  const counted = content ? ", .content = true" : "";
  const off = offset ? `, .offset = ${offset}` : "";
  const subField = sel.subPath ? `, .sub_field = "${sel.subPath}"` : "";
  return [
    `${indent}const ${ph} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`,
    `${indent}try ${CTX}.addDeferredPatch(.{ .${op} = .{ ` +
      `.slot = ${ph}, .endianness = ${e}, ` +
      `.item = ${selectedItem(sel)}${subField}${counted}${off} } });`,
  ];
}

/** Field names that are same-struct position_of / measured-length targets. */
export interface ComputedTargets {
  posTargets: Set<string>;
  /** length_of targets that need a measured byte span (struct / union targets). */
  lenTargets: Set<string>;
}

export function computedTargets(fields: any[], schema?: any): ComputedTargets {
  const posTargets = new Set<string>();
  const lenTargets = new Set<string>();
  for (const f of fields) {
    const c = f.computed;
    if (!c || !c.target || isParentRef(c.target) || isSelector(c.target) || isPathIntoSibling(c)) continue;
    if (c.type === "position_of") posTargets.add(c.target);
    if (c.type === "length_of" && lengthOfNeedsMeasure(c, schema, fields)) lenTargets.add(c.target);
  }
  return { posTargets, lenTargets };
}

/**
 * Emit the struct-level back-patch for same-struct position_of computed fields and
 * measured lengths, run after every field of the struct has been encoded. Reads the
 * `_field_off_<target>` (and `_field_end_<target>` for a length) offsets recorded
 * around the target field's encode.
 */
export function emitComputedBackpatch(fields: any[], ctx: EmitCtx, indent: string): string[] {
  const lines: string[] = [];
  for (const f of fields) {
    if (!isBackpatched(f, ctx)) continue;
    const c = f.computed;
    const e = zigEndianness(f.endianness, ctx.endianness);
    // A conditional field has a placeholder only when its condition held.
    const inner = f.conditional ? indent + "    " : indent;
    const placeholder = f.conditional ? "present" : placeholderVar(f.name);
    if (f.conditional) lines.push(`${indent}if (${placeholderVar(f.name)}) |present| {`);

    if (c.from_after_field) {
      const size = `try ${ENC}.wholeBytesSince(${placeholder}.offset + ${placeholder}.width, ${placeholder}.bit)`;
      const len = c.offset ? `try ${RT}.offsetLength(${size}, ${c.offset})` : size;
      lines.push(`${inner}try ${ENC}.patch(${placeholder}, ${len}, ${e});`);
    } else if (c.type === "position_of") {
      const align = c.alignment || 1;
      if (align > 1) {
        const v = zigFieldLocal("_pos_", f.name);
        lines.push(`${inner}var ${v}: usize = ${fieldOffVar(c.target)};`);
        lines.push(`${inner}if (${v} % ${align} != 0) ${v} += ${align} - (${v} % ${align});`);
        lines.push(`${inner}try ${ENC}.patch(${placeholder}, ${v}, ${e});`);
      } else {
        lines.push(`${inner}try ${ENC}.patch(${placeholder}, ${fieldOffVar(c.target)}, ${e});`);
      }
    } else {
      // Measured byte span: end - start of the target field's encoded bytes,
      // plus any constant `offset` (e.g. a BIT STRING's leading unused-bits byte).
      const span = `${fieldEndVar(c.target)} - ${fieldOffVar(c.target)}`;
      const len = c.offset ? `try ${RT}.offsetLength(${span}, ${c.offset})` : span;
      lines.push(`${inner}try ${ENC}.patch(${placeholder}, ${len}, ${e});`);
    }
    if (f.conditional) lines.push(`${indent}}`);
  }
  return lines;
}
