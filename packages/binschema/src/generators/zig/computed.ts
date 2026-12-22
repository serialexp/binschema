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
//   - crc32_of <sibling>              — placeholder now; back-patched with the
//     CRC32 over the target field's encoded byte range.
//
// Cross-struct (`../parent`), selector (`first<T>`/`last<T>`/`corresponding<T>`),
// and `from_after_field` targets throw ZigNotImplemented here and are handled in
// later Phase-3 layers (they need the threaded EncodeContext, not local vars).

import { translateConditional } from "./expression.js";
import { RT, ENC, CTX, ERR } from "./context.js";
import { zigFieldLocal, zigFieldName, uniqueVar } from "./naming.js";
import { zigEndianness, zigPrimitiveType, resolveAlias, classifyTypeDef, varlengthWriteMethod } from "./types.js";
import { isRecursiveArray } from "./recursion.js";
import { ZigNotImplemented, type EmitCtx } from "./encode.js";

const INT_FIELD_TYPES = new Set([
  "uint8", "uint16", "uint32", "uint64",
  "int8", "int16", "int32", "int64",
]);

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

/** Does any computed target in the schema use a first/last/corresponding selector? */
export function schemaHasSelectors(schema: any): boolean {
  for (const typeDef of Object.values(schema.types || {})) {
    const seq = (typeDef as any).sequence;
    if (!Array.isArray(seq)) continue;
    for (const f of seq) {
      if (isSelector(f?.computed?.target)) return true;
    }
  }
  return false;
}

/** Does any computed target use a `corresponding<T>` selector specifically? */
export function schemaHasCorrespondingSelectors(schema: any): boolean {
  for (const typeDef of Object.values(schema.types || {})) {
    const seq = (typeDef as any).sequence;
    if (!Array.isArray(seq)) continue;
    for (const f of seq) {
      const t: string | undefined = f?.computed?.target;
      if (t && t.includes("[corresponding<")) return true;
    }
  }
  return false;
}

/**
 * Does the array field named `arrayName` need per-element position tracking,
 * because some computed field selects into it with first/last/corresponding?
 * (Reference equivalent: detectFirstLastTracking / detectCorrespondingTracking.)
 */
export function arrayNeedsSelectorTracking(arrayName: string | undefined, schema: any): boolean {
  if (!arrayName) return false;
  for (const typeDef of Object.values(schema.types || {})) {
    const seq = (typeDef as any).sequence;
    if (!Array.isArray(seq)) continue;
    for (const f of seq) {
      const sel = parseSelectorTarget(f?.computed?.target);
      if (sel && sel.arrayName === arrayName) return true;
      // `sum_of_type_sizes` sums per-element byte sizes of a `../array`, so the
      // array must record each element's offset+end+type just like a selector.
      const c = f?.computed;
      if (c?.type === "sum_of_type_sizes" && c.target && bareArrayName(c.target) === arrayName) return true;
    }
  }
  return false;
}

/**
 * The struct type name to record for each element of a homogeneous selector
 * array (so `first<T>` can filter by it). Returns null when the items aren't a
 * named struct type (e.g. a `choice` array — handled by Phase 4 — or a primitive
 * array, which no selector targets).
 */
export function selectorItemTypeName(field: any, schema: any): string | null {
  const items = field.items;
  const itemTypeName = typeof items === "string" ? items : items?.type;
  if (!itemTypeName || typeof itemTypeName !== "string") return null;
  if (zigPrimitiveType({ type: itemTypeName }) !== null) return null;
  const resolved = resolveAlias(schema, itemTypeName);
  if (classifyTypeDef(resolved) !== "struct") return null;
  return itemTypeName;
}

/**
 * Emit the per-element position recording for a selector-target array. Wraps the
 * caller's item-encode lines: capture each element's absolute start offset and
 * record it (with the element's struct type name) before the element is encoded,
 * then mark the array done so first/last selectors can resolve. `itemEncodeLines`
 * are the already-generated encode statements for one element.
 */
export function emitSelectorArrayRecording(
  arrayName: string,
  typeName: string | null,
  value: string,
  itemVar: string,
  itemEncodeLines: string[],
  indent: string,
  /** Optional Zig EXPRESSION yielding the element's runtime type name (a switch
   *  over a polymorphic union item). Overrides the static `typeName`. */
  typeExpr?: string | null,
): string[] {
  const offVar = `${itemVar}_seloff`;
  const endVar = `${itemVar}_selend`;
  const markVar = `${itemVar}_selmark`;
  const typeVar = `${itemVar}_seltype`;
  const lines: string[] = [];
  // Mark this as the current array so a `corresponding<T>` field inside an element
  // counts its occurrence within this array (selfOccurrence reads the top).
  lines.push(`${indent}try ${CTX}.pushCurrentArray("${arrayName}");`);
  lines.push(`${indent}for (${value}) |${itemVar}| {`);
  lines.push(`${indent}    const ${offVar} = ${ENC}.byteOffset();`);
  // Mark the frame history before the element encodes so we can capture the
  // element's own top frame afterwards (it records its sub-field ranges/lengths,
  // which length_of/crc32_of selectors over `[sel].subfield` read back).
  lines.push(`${indent}    const ${markVar} = ${CTX}.frameMark();`);
  // Determine the element's type BEFORE encoding it: polymorphic (choice/DU)
  // arrays switch over the active variant; homogeneous arrays use the static
  // struct name. This type is needed up-front to bump the per-type occurrence
  // counter so a `corresponding<T>` field inside the element can read its own
  // 1-based occurrence index during its encode.
  let typeArg: string | null;
  if (typeExpr) {
    lines.push(`${indent}    const ${typeVar} = ${typeExpr};`);
    typeArg = typeVar;
  } else {
    typeArg = typeName === null ? null : `"${typeName}"`;
  }
  if (typeArg !== null) {
    lines.push(`${indent}    _ = try ${CTX}.bumpTypeIndex("${arrayName}", ${typeArg});`);
  }
  lines.push(...itemEncodeLines);
  // The element's end offset; `end - offset` is its encoded byte size, summed by
  // `sum_of_type_sizes` over all elements of a given type.
  lines.push(`${indent}    const ${endVar} = ${ENC}.byteOffset();`);
  lines.push(`${indent}    try ${CTX}.recordPosition("${arrayName}", ${typeArg ?? "null"}, ${offVar}, ${endVar}, ${CTX}.frameAt(${markVar}));`);
  lines.push(`${indent}}`);
  lines.push(`${indent}${CTX}.popCurrentArray();`);
  lines.push(`${indent}try ${CTX}.markArrayDone("${arrayName}");`);
  return lines;
}

/**
 * Emit a plain struct/choice array loop that maintains *only* the cross-array
 * `corresponding<T>` correlation state — `current_array` plus the per-element
 * type-occurrence counter — with no position recording. Used for arrays that no
 * selector targets but whose elements hold a `corresponding<T>` field pointing at
 * a sibling array (the referencing element's occurrence is counted here).
 */
export function emitCorrelationArrayLoop(
  arrayName: string,
  value: string,
  itemVar: string,
  itemEncodeLines: string[],
  typeName: string | null,
  typeExpr: string | null | undefined,
  indent: string,
): string[] {
  const typeVar = `${itemVar}_corrtype`;
  const lines: string[] = [];
  lines.push(`${indent}try ${CTX}.pushCurrentArray("${arrayName}");`);
  lines.push(`${indent}for (${value}) |${itemVar}| {`);
  let typeArg: string | null;
  if (typeExpr) {
    lines.push(`${indent}    const ${typeVar} = ${typeExpr};`);
    typeArg = typeVar;
  } else {
    typeArg = typeName === null ? null : `"${typeName}"`;
  }
  if (typeArg !== null) {
    lines.push(`${indent}    _ = try ${CTX}.bumpTypeIndex("${arrayName}", ${typeArg});`);
  }
  lines.push(...itemEncodeLines);
  lines.push(`${indent}}`);
  lines.push(`${indent}${CTX}.popCurrentArray();`);
  return lines;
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
 * Does any type in the schema use a cross-struct parent reference (`../field`
 * or `_root.…`) in a computed target? When true, every struct's encode pushes a
 * parent frame and records its fields' lengths/ranges so children can resolve
 * those references. Schemas without any such ref keep the lean Phase-2 path.
 */
export function schemaHasParentRefs(schema: any): boolean {
  for (const typeDef of Object.values(schema.types || {})) {
    const seq = (typeDef as any).sequence;
    if (!Array.isArray(seq)) continue;
    for (const f of seq) {
      const target: string | undefined = f?.computed?.target;
      if (target && (target.startsWith("../") || target.startsWith("_root"))) return true;
      // `sum_of_sizes` carries a `targets` array of `../field` parent refs whose
      // byte ranges (recorded in the parent frame) it sums — so it needs frames.
      const targets: string[] | undefined = f?.computed?.targets;
      if (Array.isArray(targets) && targets.some((t) => t.startsWith("../") || t.startsWith("_root"))) return true;
    }
  }
  return false;
}

/**
 * Does any type use a `_root.…`-prefixed reference that must be resolved on the
 * DECODE side? Scans `length_field` / `count_field` on every field (and nested
 * array `items`) across all sequences and instance payloads. When true, every
 * generated `decodeWith` seeds a `root` pointer (self when it is the entry,
 * otherwise the inherited root) so descendant decoders can read `_root.a.b`.
 */
export function schemaUsesRootDecode(schema: any): boolean {
  const fieldUsesRoot = (f: any): boolean => {
    if (!f || typeof f !== "object") return false;
    const lf = f.length_field;
    const cf = f.count_field;
    if (typeof lf === "string" && lf.startsWith("_root")) return true;
    if (typeof cf === "string" && cf.startsWith("_root")) return true;
    // Array items can themselves be field-referenced.
    if (f.items && fieldUsesRoot(f.items)) return true;
    return false;
  };
  for (const typeDef of Object.values(schema.types || {})) {
    const seq = (typeDef as any)?.sequence;
    if (Array.isArray(seq) && seq.some(fieldUsesRoot)) return true;
    // A top-level string/bytes/array type carries its referencing fields inline.
    if (fieldUsesRoot(typeDef)) return true;
    const insts = (typeDef as any)?.instances;
    if (Array.isArray(insts)) {
      for (const inst of insts) {
        const t = inst?.type;
        // Inline DU instance: scan its variant fields.
        if (t && typeof t === "object" && Array.isArray(t.variants)) {
          for (const v of t.variants) {
            const vseq = v?.sequence;
            if (Array.isArray(vseq) && vseq.some(fieldUsesRoot)) return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * Does any struct field reference a sibling-length/count field by a *bare* name
 * that is NOT a field of its own struct? Such a reference resolves against an
 * ancestor scope — e.g. a DNS payload struct (`DnsQuery`) whose `questions`
 * array is `length_field: "qdcount"`, where `qdcount` lives in the outer header
 * (`DnsFrame`). When the ancestor is the schema's entry type, the already-present
 * `root` decode pointer resolves it (see `siblingRef`), so we turn on the same
 * root threading that `_root.` uses. `_root.`/`../`-prefixed refs are handled
 * elsewhere and ignored here.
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
 * (element/byte count), integer scalar -> the value itself (matching the
 * reference generator's "int target → use the value" rule). Returns null for
 * fields that can't be a plain synchronous length target (structs, bool/float,
 * sub-byte) — a child referencing one will fault at runtime rather than silently
 * miscompute.
 */
function frameLengthCall(field: any, ctx: EmitCtx, frameVar: string): string | null {
  if (!field.name || field.computed || field.const !== undefined) return null;
  const { schema } = ctx;
  const access = `${ctx.selfPath}.${zigFieldName(field.name)}`;
  const setLen = `setLength(${frameVar}, "${field.name}", ${lengthOf(field, access, ctx)})`;
  if (INT_FIELD_TYPES.has(field.type)) {
    return `setScalarLength(${frameVar}, "${field.name}", ${field.conditional ? `(${access} orelse 0)` : access})`;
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

/** The `.len` of a string, bytes or array field; 0 for a conditional one that is not written. */
function lengthOf(field: any, access: string, ctx: EmitCtx): string {
  if (!field?.conditional) return `${sliceOf(field, access, ctx.schema)}.len`;
  const condition = translateConditional(field.conditional, ctx.selfPath, ctx.fields, ctx.schema);
  const length = `if (${access}) |present| ${sliceOf(field, "present", ctx.schema)}.len else 0`;
  return `(if (${condition}) (${length}) else 0)`;
}

/**
 * Emit the eager parent-frame length registrations, run at the top of a struct's
 * encode (before any child is encoded) so `length_of ../field` children can read
 * the value synchronously.
 */
export function emitFrameLengthRegistration(
  fields: any[],
  ctx: EmitCtx,
  frameVar: string,
  indent: string,
): string[] {
  const lines: string[] = [];
  for (const f of fields) {
    const call = frameLengthCall(f, ctx, frameVar);
    if (call !== null) lines.push(`${indent}try ${CTX}.${call};`);
  }
  return lines;
}

/** Local var holding the end byte offset of a crc32 target field. */
export function fieldEndVar(name: string): string {
  return zigFieldLocal("_field_end_", name);
}

/**
 * Does a same-struct `length_of <target>` need a measure-then-patch (a u32
 * placeholder back-patched with the target's encoded byte span) rather than the
 * synchronous `.len` write? True when the target is a struct or a
 * discriminated_union / choice — none of which expose a Zig `.len`, and whose
 * encoded byte length isn't known until they're written. Slice-shaped targets
 * (string / bytes / array, inline or via alias) keep the `.len` fast path; plain
 * scalars keep their existing behaviour.
 */
export function lengthOfNeedsMeasure(target: string, schema: any, fields: any[] | undefined): boolean {
  if (!fields) return false;
  const tf = fields.find((f) => f.name === target);
  if (!tf) return false;
  if (tf.type === "discriminated_union" || tf.type === "choice") return true;
  if (tf.type === "string" || tf.type === "bytes" || tf.type === "array") return false;
  if (zigPrimitiveType(tf) !== null) return false;
  const resolved = resolveAlias(schema, tf.type);
  const cls = classifyTypeDef(resolved);
  return cls === "struct" || cls === "discriminated_union" || cls === "choice";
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
 * last emitted id) as the field's int type, then advance the accumulator to `id`.
 * The caller wraps this in the field's conditional guard when present, so the
 * accumulator only advances for emitted fields.
 */
export function emitFieldIdDeltaEncode(field: any, ctx: EmitCtx, indent: string): string[] {
  const id = field.computed.id ?? 0;
  const intType = field.type;
  if (!(intType in PLACEHOLDER_SUFFIX)) {
    throw new ZigNotImplemented(`field_id_delta of non-integer type '${intType}'`);
  }
  const e = zigEndianness(field.endianness, ctx.endianness);
  const delta = uniqueVar("_fid_delta");
  return [
    // Ids that go backwards have no unsigned delta.
    `${indent}const ${delta} = std.math.sub(u64, ${id}, ${FIELD_ID_ACC}) catch return ${ERR}.InvalidValue;`,
    `${indent}${FIELD_ID_ACC} = ${id};`,
    ...emitIntWrite(intType, delta, e, indent),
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
  if (!c?.target || isParentRef(c.target) || isSelector(c.target)) return false;
  return c.type === "position_of" || c.type === "crc32_of"
    || (c.type === "length_of" && lengthOfNeedsMeasure(c.target, ctx.schema, ctx.fields));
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
 * later resolves position_of / crc32_of placeholders.
 */
export function emitComputedEncode(field: any, ctx: EmitCtx, indent: string): string[] {
  const computed = field.computed;
  const e = zigEndianness(field.endianness, ctx.endianness);
  const intType = field.type;
  // varlength (DER/LEB128/…) computed fields are supported only on the
  // synchronous length_of/count_of slice path below, where the value is known
  // directly from the input (`self.<target>.len`) and written with the
  // varlength method — no fixed-width placeholder is possible. All other
  // computed kinds (position_of/crc32_of/measure/selector/sum) require a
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
      throw new ZigNotImplemented("length_of from_after_field (Phase 3c)");
    }
    if (!target) throw new ZigNotImplemented(`${t} without target`);
    const sel = parseSelectorTarget(target);
    if (sel) {
      if (isVarlen) throw new ZigNotImplemented("varlength length_of selector (needs a fixed back-patch slot)");
      // `length_of arr[first<T>|…].subfield`: the selected element's logical
      // sub-field length isn't known here (the element encodes later), so reserve
      // a slot now and defer a selector_length patch. The resolver reads the
      // chosen element's frame (`subfield.length`) once the tree is encoded.
      // Without a sub-field, a length is the element's own encoded size.
      if (!sel.subPath && t !== "length_of") {
        throw new ZigNotImplemented(`${t} selector without a sub-field`);
      }
      if (sel.subPath?.includes(".")) {
        throw new ZigNotImplemented(`${t} selector nested sub-path '.${sel.subPath}'`);
      }
      return emitSelectorFramePatch(field, intType, sel, e, "selector_length", indent, ctx.selfTypeName, offset);
    }
    const parent = parsePlainParentRef(target);
    if (parent) {
      // Cross-struct `../field`: the parent eagerly registers the field's
      // length_of value into its frame before encoding children (array/string
      // element-or-byte count, or a scalar's value), so it is available
      // synchronously here. See `emitFrameLengthRegistration`.
      const read = `(${CTX}.parentLength(${parent.levels}, "${parent.name}") orelse return ${ERR}.SchemaMismatch)`;
      return writeValue(read);
    }
    if (isParentRef(target)) {
      throw new ZigNotImplemented(`${t} target '${target}' (dotted/_root parent ref, later phase)`);
    }
    // length_of a struct / discriminated_union / choice has no synchronous `.len`:
    // reserve a fixed-width slot now and back-patch it with the target's encoded
    // byte span once it has been written (emitComputedBackpatch).
    if (t === "length_of" && lengthOfNeedsMeasure(target, ctx.schema, ctx.fields)) {
      // Measuring a struct/DU/choice byte span needs a back-patchable fixed slot;
      // a varlength prefix has no fixed width, so this shape isn't expressible.
      if (isVarlen) {
        throw new ZigNotImplemented("varlength length_of a struct/union (measure-then-patch needs a fixed width)");
      }
      return [`${indent}const ${placeholderVar(field.name)} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`];
    }
    // Same-struct: string/bytes -> byte length; array -> element count. Both map
    // to the Zig slice `.len`, and the value is known from the input directly.
    const targetField = ctx.fields?.find((f) => f.name === target);
    return writeValue(lengthOf(targetField, `${ctx.selfPath}.${zigFieldName(target)}`, ctx));
  }

  if (t === "position_of") {
    const parent = parsePlainParentRef(target);
    if (parent) {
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
      // offset+type during the array encode (emitSelectorArrayRecording); the
      // resolver picks the matching element once the whole tree is encoded.
      if (sel.subPath) {
        throw new ZigNotImplemented(`position_of selector with sub-path '.${sel.subPath}' (only the element offset is a position)`);
      }
      return emitSelectorPositionPatch(field, intType, sel, e, indent, computed.alignment || 1, ctx.selfTypeName);
    }
    if (isParentRef(target)) {
      throw new ZigNotImplemented(`position_of target '${target}' (dotted/_root parent ref, later phase)`);
    }
    // Same-struct: reserve a slot now; the back-patch fills in the target's
    // start offset once it has been encoded.
    return [`${indent}const ${placeholderVar(field.name)} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`];
  }

  if (t === "crc32_of") {
    const parent = parsePlainParentRef(target);
    if (parent) {
      return emitParentDeferredPatch(field, intType, parent, e, "parent_crc32", indent, 1);
    }
    const sel = parseSelectorTarget(target);
    if (sel) {
      // `crc32_of arr[first<T>|…].subfield`: defer a selector_crc32 patch that
      // CRCs the chosen element's sub-field encoded byte range (read from its
      // frame) once the whole tree is encoded.
      if (!sel.subPath) {
        throw new ZigNotImplemented(`crc32_of selector without a sub-field (element byte range — Phase 4)`);
      }
      if (sel.subPath.includes(".")) {
        throw new ZigNotImplemented(`crc32_of selector nested sub-path '.${sel.subPath}'`);
      }
      return emitSelectorFramePatch(field, intType, sel, e, "selector_crc32", indent, ctx.selfTypeName);
    }
    if (isParentRef(target)) {
      throw new ZigNotImplemented(`crc32_of target '${target}' (dotted/_root parent ref, later phase)`);
    }
    return [`${indent}const ${placeholderVar(field.name)} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`];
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
    const width = PATCH_WIDTH[intType];
    const arrayName = bareArrayName(target);
    return [
      `${indent}const ${ph} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`,
      `${indent}try ${CTX}.addDeferredPatch(.{ .selector_sum = .{ ` +
        `.local_offset = ${ph}.offset, .width = .${width}, .endianness = ${e}, ` +
        `.array_name = "${arrayName}", .element_type = "${elementType}" } });`,
    ];
  }

  if (t === "sum_of_sizes") {
    // Sum the encoded byte spans of an explicit set of `../field` ancestor
    // fields. Each target's range is recorded in the parent frame as it encodes;
    // reserve a slot now and defer a parent_sum patch that reads those ranges
    // once the whole tree is encoded.
    const targets: string[] | undefined = computed.targets;
    if (!Array.isArray(targets) || targets.length === 0) {
      throw new ZigNotImplemented("sum_of_sizes without targets");
    }
    const parsed = targets.map((tg) => parsePlainParentRef(tg));
    if (parsed.some((p) => p === null)) {
      throw new ZigNotImplemented("sum_of_sizes with non-plain-parent targets");
    }
    const levels = parsed[0]!.levels;
    if (parsed.some((p) => p!.levels !== levels)) {
      throw new ZigNotImplemented("sum_of_sizes targets at differing parent depths");
    }
    const ph = placeholderVar(field.name);
    const width = PATCH_WIDTH[intType];
    const frame = `(${CTX}.frameAtLevel(${levels}) orelse return ${ERR}.SchemaMismatch)`;
    const names = parsed.map((p) => `"${p!.name}"`).join(", ");
    return [
      `${indent}const ${ph} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`,
      `${indent}try ${CTX}.addDeferredPatch(.{ .parent_sum = .{ ` +
        `.local_offset = ${ph}.offset, .width = .${width}, .endianness = ${e}, ` +
        `.frame = ${frame}, .field_names = &[_][]const u8{ ${names} } } });`,
    ];
  }

  throw new ZigNotImplemented(`computed type '${t}'`);
}

/**
 * Emit a placeholder + a deferred `parent_position` / `parent_crc32` patch that
 * captures the ancestor frame `levels` up. The runtime resolves it after the
 * whole tree is encoded (the parent records the target field's byte range when
 * it encodes it).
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
  const width = PATCH_WIDTH[intType];
  const frame = `(${CTX}.frameAtLevel(${parent.levels}) orelse return ${ERR}.SchemaMismatch)`;
  const lines = [
    `${indent}const ${ph} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`,
  ];
  if (op === "parent_position") {
    lines.push(
      `${indent}try ${CTX}.addDeferredPatch(.{ .parent_position = .{ ` +
        `.local_offset = ${ph}.offset, .width = .${width}, .endianness = ${e}, ` +
        `.frame = ${frame}, .field_name = "${parent.name}", .alignment = ${alignment} } });`,
    );
  } else {
    lines.push(
      `${indent}try ${CTX}.addDeferredPatch(.{ .parent_crc32 = .{ ` +
        `.local_offset = ${ph}.offset, .width = .${width}, .endianness = ${e}, ` +
        `.frame = ${frame}, .field_name = "${parent.name}" } });`,
    );
  }
  return lines;
}

/**
 * `corresponding<T>` correlates the N-th element of the *referencing* type to the
 * N-th matching *target* element. N is the referencing element's 1-based
 * occurrence index, captured at encode time via `ctx.typeIndex(array, selfType)`
 * (the array loop bumps the per-type counter before encoding each element). The
 * captured occurrence travels on the deferred patch so the resolver picks the
 * N-th matching target rather than the final aggregate count. `selfTypeName` is
 * the struct's own schema type name (its variant name in the array).
 */
function emitOccurrenceCapture(
  field: any,
  sel: SelectorTarget,
  selfTypeName: string | undefined,
  indent: string,
): { lines: string[]; occ: string } {
  if (sel.selector !== "corresponding") return { lines: [], occ: "" };
  if (!selfTypeName) {
    throw new ZigNotImplemented("corresponding<T> selector outside a named struct");
  }
  const occVar = zigFieldLocal("_corr_n_", field.name);
  return {
    lines: [`${indent}const ${occVar} = ${CTX}.selfOccurrence("${selfTypeName}", "${sel.arrayName}");`],
    occ: `, .occurrence = ${occVar}`,
  };
}

/**
 * Emit a placeholder + a deferred `selector_position` patch for
 * `position_of arr[first<T>|last<T>|corresponding<T>]`. The resolver matches the
 * recorded element positions (see emitSelectorArrayRecording) by `filter_type`
 * and `selector`, returning all ones when nothing matches (e.g. empty array).
 */
function emitSelectorPositionPatch(
  field: any,
  intType: string,
  sel: SelectorTarget,
  e: string,
  indent: string,
  alignment: number,
  selfTypeName: string | undefined,
): string[] {
  const ph = placeholderVar(field.name);
  const width = PATCH_WIDTH[intType];
  const { lines: occLines, occ } = emitOccurrenceCapture(field, sel, selfTypeName, indent);
  return [
    `${indent}const ${ph} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`,
    ...occLines,
    `${indent}try ${CTX}.addDeferredPatch(.{ .selector_position = .{ ` +
      `.local_offset = ${ph}.offset, .width = .${width}, .endianness = ${e}, ` +
      `.array_name = "${sel.arrayName}", .selector = .${sel.selector}, ` +
      `.filter_type = "${sel.filterType}", .alignment = ${alignment}${occ} } });`,
  ];
}

/**
 * Emit a placeholder + a deferred `selector_length` / `selector_crc32` patch for
 * `length_of`/`crc32_of arr[first<T>|last<T>|corresponding<T>].subfield`. The
 * resolver finds the matching element (see emitSelectorArrayRecording — each
 * element records its top frame), then reads the named sub-field from that
 * frame: its logical length (selector_length) or its encoded byte range, CRC'd
 * (selector_crc32). A length without a sub-field is the element's own encoded
 * size. Both stay deferred until the whole tree is encoded.
 */
function emitSelectorFramePatch(
  field: any,
  intType: string,
  sel: SelectorTarget,
  e: string,
  op: "selector_length" | "selector_crc32",
  indent: string,
  selfTypeName: string | undefined,
  offset = 0,
): string[] {
  const ph = placeholderVar(field.name);
  const width = PATCH_WIDTH[intType];
  const { lines: occLines, occ } = emitOccurrenceCapture(field, sel, selfTypeName, indent);
  const off = offset ? `, .offset = ${offset}` : "";
  const subField = sel.subPath ? `, .sub_field = "${sel.subPath}"` : "";
  return [
    `${indent}const ${ph} = try ${ENC}.placeholder${PLACEHOLDER_SUFFIX[intType]}();`,
    ...occLines,
    `${indent}try ${CTX}.addDeferredPatch(.{ .${op} = .{ ` +
      `.local_offset = ${ph}.offset, .width = .${width}, .endianness = ${e}, ` +
      `.array_name = "${sel.arrayName}", .selector = .${sel.selector}, ` +
      `.filter_type = "${sel.filterType}"${subField}${occ}${off} } });`,
  ];
}

/** Field names that are same-struct position_of / crc32_of / measured-length targets. */
export interface ComputedTargets {
  posTargets: Set<string>;
  crcTargets: Set<string>;
  /** length_of targets that need a measured byte span (struct / union targets). */
  lenTargets: Set<string>;
}

export function computedTargets(fields: any[], schema?: any): ComputedTargets {
  const posTargets = new Set<string>();
  const crcTargets = new Set<string>();
  const lenTargets = new Set<string>();
  for (const f of fields) {
    const c = f.computed;
    if (!c || !c.target || isParentRef(c.target) || isSelector(c.target)) continue;
    if (c.type === "position_of") posTargets.add(c.target);
    if (c.type === "crc32_of") crcTargets.add(c.target);
    if (c.type === "length_of" && lengthOfNeedsMeasure(c.target, schema, fields)) lenTargets.add(c.target);
  }
  return { posTargets, crcTargets, lenTargets };
}

/**
 * Emit the struct-level back-patch for same-struct position_of / crc32_of
 * computed fields, run after every field of the struct has been encoded. Reads
 * the `_field_off_<target>` (and `_field_end_<target>` for CRC) offsets recorded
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

    if (c.type === "position_of") {
      const align = c.alignment || 1;
      if (align > 1) {
        const v = zigFieldLocal("_pos_", f.name);
        lines.push(`${inner}var ${v}: usize = ${fieldOffVar(c.target)};`);
        lines.push(`${inner}if (${v} % ${align} != 0) ${v} += ${align} - (${v} % ${align});`);
        lines.push(`${inner}try ${ENC}.patch(${placeholder}, ${v}, ${e});`);
      } else {
        lines.push(`${inner}try ${ENC}.patch(${placeholder}, ${fieldOffVar(c.target)}, ${e});`);
      }
    } else if (c.type === "crc32_of") {
      lines.push(
        `${inner}try ${ENC}.patch(${placeholder}, ` +
          `${RT}.computeCrc32((try ${ENC}.view())[${fieldOffVar(c.target)}..${fieldEndVar(c.target)}]), ${e});`,
      );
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
