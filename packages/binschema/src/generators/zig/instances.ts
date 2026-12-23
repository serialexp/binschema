// ABOUTME: `instances` (random-access / position-based) field emission for Zig.
// ABOUTME: Phase 5. Instance fields are decode-only views into the byte stream.
//
// An `instance` is a field that lives at an ABSOLUTE byte offset rather than at
// the cursor: after the plain `sequence` is decoded, the decoder saves its
// position, seeks to each instance's resolved offset, decodes the typed payload,
// and restores the saved position. The ENCODER never writes instance bytes — the
// payload is assumed already present in the stream (the sequence only carries the
// offset/size header). This mirrors Go/Python (eager decode) rather than the
// TypeScript reference (lazy getters); the decoded value is identical either way.
//
// `position` may be: a literal number (>=0 absolute, <0 from EOF), a sibling
// field name, a dotted path into a sibling or an already-decoded instance (e.g. a
// ZIP central-directory offset read from the end-of-central-directory record), or a
// `_root.` path into the message. Each instance can carry an `alignment` the resolved offset must satisfy.

import { DEC, ERR, RT } from "./context.js";
import { zigFieldName, uniqueVar } from "./naming.js";
import { zigDeclaredType, resolveAlias, classifyTypeDef } from "./types.js";
import { unionTypeName, unionTypeBody } from "./union.js";
import { ZigNotImplemented, type EmitCtx } from "./encode.js";
import { withBoxes } from "./recursion.js";
import { emitDecodeValue } from "./decode.js";
import { translateCount } from "./expression.js";
import { rootFields, rootPath } from "../root-values.js";
import type { BinarySchema, Field } from "../../schema/binary-schema.js";

/**
 * Synthesize a regular "field" object from an instance entry so the existing
 * type/decode machinery can handle it. A string `type` is a named type or
 * primitive; an inline `{ discriminator, variants }` object is a
 * discriminated_union.
 */
export function instanceFieldShape(inst: any): any {
  const t = inst.type;
  if (typeof t === "string") {
    return { type: t, name: inst.name, endianness: inst.endianness };
  }
  if (t && typeof t === "object" && t.discriminator && Array.isArray(t.variants)) {
    return {
      type: "discriminated_union",
      name: inst.name,
      discriminator: t.discriminator,
      variants: t.variants,
      byte_budget: t.byte_budget,
      endianness: inst.endianness,
    };
  }
  throw new ZigNotImplemented(`instance '${inst.name}' type ${JSON.stringify(t)}`);
}

/** The Zig declared type for an instance's struct member. */
export function instanceMemberType(inst: any, schema: any, structName: string): string {
  return zigDeclaredType(boxedInstanceShape(inst, structName, schema), schema);
}

/** The field shape of an instance, held by a pointer if the struct would contain itself. */
function boxedInstanceShape(inst: any, structName: string | undefined, schema: any): any {
  return withBoxes([instanceFieldShape(inst)], structName, schema)[0];
}

/**
 * Named union types introduced by DU/choice instance fields (so they are emitted
 * once at container scope alongside the sequence-derived ones). Returns
 * `{ name, body }` pairs, de-duplicated by name.
 */
export function collectInstanceUnionTypes(schema: any): Array<{ name: string; body: string }> {
  const seen = new Map<string, string>();
  for (const typeDef of Object.values(schema.types || {})) {
    const insts = (typeDef as any)?.instances;
    if (!Array.isArray(insts)) continue;
    for (const inst of insts) {
      const t = inst.type;
      let shape: any = null;
      if (t && typeof t === "object" && t.discriminator && Array.isArray(t.variants)) {
        shape = instanceFieldShape(inst);
      } else if (typeof t === "string") {
        const resolved = resolveAlias(schema, t);
        const cls = resolved && classifyTypeDef(resolved);
        if (cls === "choice" || cls === "discriminated_union") shape = resolved;
      }
      if (shape) {
        const name = unionTypeName(shape);
        if (!seen.has(name)) seen.set(name, unionTypeBody(shape, schema));
      }
    }
  }
  return Array.from(seen, ([name, body]) => ({ name, body }));
}

/**
 * Resolve an instance `position` spec to a Zig `usize` expression.
 *   number >= 0       -> absolute offset
 *   number <  0       -> from EOF (decoder byte length minus |n|)
 *   "field.subfield"  -> an integer in a sibling field or an already-decoded instance
 *   "_root.field"     -> an integer that the message published
 */
function resolveInstancePosition(position: any, fields: Field[], schema: BinarySchema): string {
  if (typeof position === "number") {
    if (Number.isInteger(position)) {
      return position >= 0
        ? `@as(usize, ${position})`
        : `(std.math.sub(usize, ${DEC}.bytes.len, ${Math.abs(position)}) catch return error.OutOfBounds)`;
    }
    throw new ZigNotImplemented(`instance position ${position}`);
  }
  if (typeof position === "string") {
    if (rootPath(position) !== undefined) return `try ${DEC}.rootCount("${position}")`;
    return translateCount(position, "result", fields, schema);
  }
  throw new ZigNotImplemented(`instance position ${JSON.stringify(position)}`);
}

/**
 * Emit the instance-decode block, appended after the sequence decode in
 * `decodeWith`. Saves the cursor, decodes each instance at its resolved offset
 * (in declaration order, so a later instance may reference an earlier one's
 * fields), then restores the cursor.
 */
export function emitInstancesDecode(typeDef: any, ctx: EmitCtx, publish: (fieldName: string) => string[], indent = "        "): string[] {
  const insts = (typeDef.instances || []) as any[];
  if (insts.length === 0) return [];
  const lines: string[] = [];
  lines.push(`${indent}// instance (random-access) fields: seek, decode, restore`);
  lines.push(`${indent}try ${DEC}.pushPosition();`);
  lines.push(`${indent}${DEC}.viewInput();`);
  for (const inst of insts) {
    const posVar = uniqueVar("_ipos");
    lines.push(`${indent}{`);
    lines.push(`${indent}    const ${posVar}: usize = ${resolveInstancePosition(inst.position, rootFields(typeDef.sequence || [], insts), ctx.schema)};`);
    if (inst.alignment && inst.alignment > 1) {
      lines.push(`${indent}    if (${posVar} % ${inst.alignment} != 0) return ${ERR}.AlignmentRequired;`);
    }
    lines.push(`${indent}    try ${DEC}.seek(${posVar});`);
    const lhs = `result.${zigFieldName(inst.name)}`;
    lines.push(...emitDecodeValue(boxedInstanceShape(inst, ctx.selfTypeName, ctx.schema), ctx, lhs, "result", indent + "    "));
    lines.push(`${indent}}`, ...publish(inst.name));
  }
  lines.push(`${indent}try ${DEC}.popPosition();`);
  return lines;
}
