// ABOUTME: Encodes the example values of the documentation, without generating code first
// ABOUTME: Covers plain layouts; anything it does not know is an error, never a guess

import type { BinarySchema, Endianness } from "./binary-schema.js";
import { isEnumType } from "./binary-schema.js";
import { resolveAlias } from "./type-alias.js";
import { BitStreamEncoder, encodeText, type LengthType, type TextEncoding } from "../runtime/bit-stream.js";

/** `T` of `Optional<T>`: a presence byte, then the value. */
export const OPTIONAL_TEMPLATE = /^Optional<(.+)>$/;

export function schemaEndianness(schema: BinarySchema): Endianness {
  return schema.config?.endianness ?? "big_endian";
}

export function fieldEndianness(field: any, schema: BinarySchema): Endianness {
  return field.endianness ?? schemaEndianness(schema);
}

export function writeVarlength(out: BitStreamEncoder, value: number | bigint, encoding = "der"): void {
  switch (encoding) {
    case "der": return out.writeVarlengthDER(value);
    case "leb128":
    case "leb128_canonical": return out.writeVarlengthLEB128(value);
    case "ebml": return out.writeVarlengthEBML(value);
    case "vlq": return out.writeVarlengthVLQ(value);
    case "zigzag": return out.writeVarlengthZigZag(value);
    case "leb128_signed": return out.writeVarlengthSLEB128(value);
    default: throw new Error(`Unknown varlength encoding "${encoding}"`);
  }
}

/** The output for a part of a message, which knows where that part starts. */
class PartEncoder extends BitStreamEncoder {
  constructor(private readonly schema: BinarySchema, private readonly start = 0) {
    super(schema.config?.bit_order ?? "msb_first");
  }

  get position(): number {
    return this.start + this.byteOffset;
  }

  /** The output for a part that comes behind `bytes` more bytes. */
  partBehind(bytes: number): PartEncoder {
    return new PartEncoder(this.schema, this.position + bytes);
  }
}

/**
 * Encode a value according to its type in the schema.
 *
 * Meant for the examples in generated documentation. A computed field is written
 * with the value that the example gives it. Unions, compressed regions and the
 * like are errors: use a generated encoder for those.
 *
 * @param value - The value to encode (decoded representation)
 */
export function encodeValue(schema: BinarySchema, typeName: string, value: any): number[] {
  if (!schema.types[typeName]) {
    throw new Error(`Type "${typeName}" not found in schema`);
  }
  const out = new PartEncoder(schema);
  encodeField({ type: typeName }, typeName, value, schema, out);
  return Array.from(out.finish());
}

/** The fields of a struct. Fails when its bytes do not follow from the example's values. */
export function plainFields(definition: any, path: string): any[] {
  if (definition.instances?.length) {
    throw new Error(`Cannot lay out "${path}": values at a position elsewhere are not supported in examples`);
  }
  const delta = definition.sequence.find((field: any) => field.computed?.type === "field_id_delta");
  if (delta) throw new Error(`Cannot lay out "${path}.${delta.name}": field_id_delta is not supported in examples`);
  return definition.sequence;
}

/**
 * Whether the condition of `field` does not hold for `value`, which the example
 * shows by having no value for it. Fails for a field that may be on the wire
 * without a value.
 */
export function isLeftOut(field: any, path: string, value: any, schema: BinarySchema): boolean {
  if (field.conditional === undefined || value?.[field.name] !== undefined) return false;
  const { type } = resolveAlias(field, schema);
  if (type === "padding" || type === "optional" || OPTIONAL_TEMPLATE.test(type)) {
    throw new Error(`Cannot lay out "${path}.${field.name}": a condition that the value does not show is not supported in examples`);
  }
  return true;
}

function encodeStruct(fields: any[], path: string, value: any, schema: BinarySchema, out: PartEncoder): void {
  for (const field of fields) {
    if (isLeftOut(field, path, value, schema)) continue;
    const fieldValue = field.const ?? value?.[field.name];
    encodeField(field, `${path}.${field.name}`, fieldValue, schema, out);
  }
}

/** Encode `value` as `field`, which is a field, an array item or the definition of a type. */
function encodeField(field: any, path: string, value: any, schema: BinarySchema, out: PartEncoder): void {
  const type: string = field.type;
  const endianness = fieldEndianness(field, schema);

  if (type === "padding") {
    while (out.position % field.align_to !== 0) out.writeUint8(0);
    return;
  }
  if (type === "optional") {
    const present = value !== undefined && value !== null;
    if (field.presence_type === "bit") out.writeBits(present ? 1 : 0, 1);
    else out.writeUint8(present ? 1 : 0);
    if (present) encodeField(asField(field.value_type), path, value, schema, out);
    return;
  }
  const template = type.match(OPTIONAL_TEMPLATE);
  if (template) {
    encodeField({ type: "optional", value_type: template[1] }, path, value, schema, out);
    return;
  }

  if (value === undefined || value === null) {
    throw new Error(`No value for "${path}"`);
  }

  switch (type) {
    case "bit": return out.writeBits(numeric(value), field.size);
    case "int": return out.writeSignedBits(numeric(value), field.size);
    case "bool": return out.writeUint8(value ? 1 : 0);
    case "uint8": return out.writeUint8(Number(value));
    case "uint16": return out.writeUint16(Number(value), endianness);
    case "uint32": return out.writeUint32(Number(value), endianness);
    case "uint64": return out.writeUint64(BigInt(value), endianness);
    case "int8": return out.writeInt8(Number(value));
    case "int16": return out.writeInt16(Number(value), endianness);
    case "int32": return out.writeInt32(Number(value), endianness);
    case "int64": return out.writeInt64(BigInt(value), endianness);
    case "float32": return out.writeFloat32(value, endianness);
    case "float64": return out.writeFloat64(value, endianness);
    case "varlength": return writeVarlength(out, value, field.encoding);
    case "bitfield":
      for (const part of field.fields) {
        if (value[part.name] === undefined) throw new Error(`No value for "${path}.${part.name}"`);
        out.writeBits(numeric(value[part.name]), part.size);
      }
      return;
    case "string": return encodeString(field, path, value, schema, out);
    case "bytes": return encodeArray({ ...field, items: { type: "uint8" } }, path, value, schema, out);
    case "array": return encodeArray(field, path, value, schema, out);
  }

  const definition: any = schema.types[type];
  if (!definition) throw new Error(`Cannot encode "${path}": type "${type}" is not supported in examples`);
  if (isEnumType(definition)) return encodeField({ type: (definition as any).repr }, path, value, schema, out);
  if (Array.isArray(definition.sequence)) return encodeStruct(plainFields(definition, path), path, value, schema, out);
  encodeField(definition, path, value, schema, out);
}

/** `value_type` and the like name a type or describe a field. */
export function asField(type: any): any {
  return typeof type === "string" ? { type } : type;
}

function numeric(value: any): number | bigint {
  return typeof value === "boolean" ? Number(value) : value;
}

function writeLength(field: any, length: number, schema: BinarySchema, out: BitStreamEncoder): void {
  if (field.length_type === "varlength") {
    writeVarlength(out, length, field.length_encoding);
  } else {
    out.writeLength(length, (field.length_type ?? "uint8") as LengthType, schemaEndianness(schema));
  }
}

function encodeArray(field: any, path: string, value: any, schema: BinarySchema, out: PartEncoder): void {
  // Examples may show bytes that are text as text
  const items: ArrayLike<any> = typeof value === "string" && field.items?.type === "uint8"
    ? new TextEncoder().encode(value)
    : value;
  if (typeof items?.length !== "number") throw new Error(`The value of "${path}" is not an array`);

  const writeItems = (to: PartEncoder) => {
    for (let i = 0; i < items.length; i++) encodeField(field.items, `${path}[${i}]`, items[i], schema, to);
  };
  if (field.transform) throw new Error(`Cannot encode "${path}": array transforms are not supported in examples`);

  switch (field.kind) {
    case "length_prefixed":
      writeLength(field, items.length, schema, out);
      return writeItems(out);
    case "byte_length_prefixed": {
      const lengthWidth = (length: number) => {
        const prefix = out.partBehind(0);
        writeLength(field, length, schema, prefix);
        return prefix.byteOffset;
      };
      // How much padding is in the items depends on where they start, so on the width of the length
      let content: PartEncoder;
      let length = 0;
      let width: number;
      do {
        width = lengthWidth(length);
        content = out.partBehind(width);
        writeItems(content);
        length = content.wholeByteLength();
      } while (lengthWidth(length) > width);
      if (lengthWidth(length) < width) throw new Error(`Cannot encode "${path}": no width of its length goes with the padding in it`);
      writeLength(field, length, schema, out);
      return out.writeBytes(content.finish());
    }
    case "null_terminated":
      if (field.terminal_variants) break;
      writeItems(out);
      return out.writeUint8(0);
    case "fixed":
      if (items.length !== field.length) {
        throw new Error(`"${path}" has ${items.length} items instead of ${field.length}`);
      }
      return writeItems(out);
    case "field_referenced":
    case "computed_count":
    case "eof_terminated":
      return writeItems(out);
  }
  throw new Error(`Cannot encode "${path}": arrays of kind "${field.kind}" are not supported in examples`);
}

function encodeString(field: any, path: string, value: string, schema: BinarySchema, out: BitStreamEncoder): void {
  const encoding: TextEncoding = field.encoding ?? "utf8";
  const endianness = fieldEndianness(field, schema);

  switch (field.kind) {
    case "length_prefixed": {
      const bytes = encodeText(value, encoding, endianness);
      writeLength(field, bytes.length, schema, out);
      return out.writeBytes(bytes);
    }
    case "null_terminated":
      return out.writeTerminatedText(value, encoding, endianness);
    case "field_referenced":
      return out.writeText(value, encoding, endianness);
    case "fixed":
      return out.writePaddedText(value, field.length, encoding, endianness);
  }
  throw new Error(`Cannot encode "${path}": strings of kind "${field.kind}" are not supported in examples`);
}
