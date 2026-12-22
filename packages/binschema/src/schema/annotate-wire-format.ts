// ABOUTME: Describes what each run of bytes in an example is, for the generated documentation
// ABOUTME: Reads the bytes with the runtime's decoder; the decoded example supplies the values to show

import type { BinarySchema } from "./binary-schema.js";
import { isEnumType } from "./binary-schema.js";
import { BitStreamDecoder, type TextEncoding } from "../runtime/bit-stream.js";
import { OPTIONAL_TEMPLATE, asField, fieldEndianness, plainFields, schemaEndianness, textBytes } from "./encoder.js";

export interface Annotation {
  offset: number;
  length: number;
  description: string;
  bitfields?: Array<{
    name: string;
    value: any;
    bitStart: number;
    bitEnd: number;
  }>;
}

/** Whole numbers of bytes that take one read each. */
const PRIMITIVE_SIZE: Record<string, number> = {
  bool: 1, uint8: 1, int8: 1, uint16: 2, int16: 2, uint32: 4, int32: 4, uint64: 8, int64: 8, float32: 4, float64: 8,
};

/**
 * Annotate a byte array according to a schema type.
 *
 * Fails on bytes that end too early, and on what `encodeValue` does not know either.
 *
 * @param decoded - The decoded values (for context in descriptions)
 * @returns Annotations describing each byte range, in order
 */
export function annotateWireFormat(
  bytes: number[],
  typeName: string,
  schema: BinarySchema,
  decoded: any
): Annotation[] {
  if (!schema.types[typeName]) {
    throw new Error(`Type "${typeName}" not found in schema`);
  }
  const annotator = new Annotator(bytes, schema);
  const definition: any = schema.types[typeName];
  if (Array.isArray(definition.sequence)) {
    annotator.struct(plainFields(definition, typeName), "", decoded);
  } else {
    annotator.field({ type: typeName }, typeName, decoded);
  }
  return annotator.annotations;
}

class Annotator {
  readonly annotations: Annotation[] = [];
  private readonly input: BitStreamDecoder;

  constructor(private readonly bytes: number[], private readonly schema: BinarySchema) {
    this.input = new BitStreamDecoder(bytes, schema.config?.bit_order ?? "msb_first");
  }

  struct(fields: any[], prefix: string, value: any): void {
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      const fieldValue = value?.[field.name] ?? field.const;
      // The example shows whether the condition holds
      if (field.conditional !== undefined && value?.[field.name] === undefined) continue;

      const parts = bitParts(field, prefix + field.name, fieldValue);
      if (!parts) {
        this.field(field, prefix + field.name, fieldValue);
        continue;
      }
      // Bit fields next to each other share an annotation
      while (i + 1 < fields.length && fields[i + 1].conditional === undefined) {
        const { name } = fields[i + 1];
        const next = bitParts(fields[i + 1], prefix + name, value?.[name]);
        if (!next) break;
        parts.push(...next);
        i++;
      }
      this.bits(parts);
    }
  }

  /** Annotate `value`, encoded as `field`: a field, an array item or, for `label`, the definition of that type. */
  field(field: any, name: string, value: any, label?: string): void {
    const type: string = field.type;

    const parts = bitParts(field, name, value);
    if (parts) return this.bits(parts);

    if (PRIMITIVE_SIZE[type]) {
      return this.annotate(() => this.skip(PRIMITIVE_SIZE[type]), () => `${name} (${label ?? type}): ${show(value)}`);
    }

    const template = type.match(OPTIONAL_TEMPLATE);
    if (template) return this.optional({ value_type: template[1] }, name, value);

    switch (type) {
      case "padding":
        if (this.input.position % field.align_to !== 0) {
          this.annotate(() => {
            while (this.input.position % field.align_to !== 0) this.skip(1);
          }, () => `${name} (padding)`);
        }
        return;
      case "varlength":
        return this.annotate(
          () => { this.readVarlength(field.encoding); },
          () => `${name} (${label ?? `varlength ${field.encoding ?? "der"}`}): ${show(value)}`
        );
      case "optional":
        return this.optional(field, name, value);
      case "string":
        return this.string(field, name, value, label);
      case "bytes":
        return this.array({ ...field, items: { type: "uint8" } }, name, value, label);
      case "array":
        return this.array(field, name, value, label);
    }

    const definition: any = this.schema.types[type];
    if (!definition) throw new Error(`Cannot annotate "${name}": type "${type}" is not supported in examples`);
    if (Array.isArray(definition.sequence)) return this.struct(plainFields(definition, name), `${name}.`, value);
    this.field(isEnumType(definition) ? { type: (definition as any).repr } : definition, name, value, type);
  }

  /** Add an annotation for the bytes that `read` takes. The description may depend on what it found. */
  private annotate(read: () => void, describe: () => string): void {
    const offset = this.input.position;
    read();
    this.annotations.push({ offset, length: this.end() - offset, description: describe() });
  }

  /** The offset behind the last byte of which something was read. */
  private end(): number {
    return this.input.position + (this.input.currentBitOffset > 0 ? 1 : 0);
  }

  private skip(byteCount: number): void {
    for (let i = 0; i < byteCount; i++) this.input.readUint8();
  }

  private bits(parts: BitPart[]): void {
    const offset = this.input.position;
    let bit = this.input.currentBitOffset;
    const bitfields = parts.map(part => {
      this.input.readBits(part.size);
      const bitStart = bit;
      bit += part.size;
      return { name: part.name, value: part.value, bitStart, bitEnd: bit - 1 };
    });
    const length = this.end() - offset;
    const texts = bitfields.map(part =>
      length === 1 ? `${part.name}=${part.value}` : `${part.name}=${part.value} (bits ${part.bitStart}-${part.bitEnd})`
    );
    const where = length === 1 ? `Byte ${offset}` : `Bytes ${offset}-${offset + length - 1}`;
    this.annotations.push({ offset, length, description: `${where} (bits): ${texts.join(", ")}`, bitfields });
  }

  private optional(field: any, name: string, value: any): void {
    let present = false;
    const asBit = field.presence_type === "bit";
    this.annotate(
      () => { present = asBit ? this.input.readBit() === 1 : this.input.readUint8() !== 0; },
      () => `${name} present (${asBit ? "bit" : "uint8"}): ${present ? "yes" : "no"}`
    );
    if (present) this.field(asField(field.value_type), name, value);
  }

  private readVarlength(encoding = "der"): number | bigint {
    switch (encoding) {
      case "der": return this.input.readVarlengthDER();
      case "leb128": return this.input.readVarlengthLEB128();
      case "leb128_canonical": return this.input.readVarlengthLEB128Canonical();
      case "ebml": return this.input.readVarlengthEBML();
      case "vlq": return this.input.readVarlengthVLQ();
      case "zigzag": return this.input.readVarlengthZigZag();
      case "leb128_signed": return this.input.readVarlengthSLEB128();
      default: throw new Error(`Unknown varlength encoding "${encoding}"`);
    }
  }

  /** Read and annotate the length in front of an array or string. */
  private lengthPrefix(field: any, name: string): number {
    const type = field.length_type ?? "uint8";
    const endianness = schemaEndianness(this.schema);
    let length: number | bigint = 0;
    this.annotate(() => {
      switch (type) {
        case "uint8": length = this.input.readUint8(); break;
        case "uint16": length = this.input.readUint16(endianness); break;
        case "uint32": length = this.input.readUint32(endianness); break;
        case "uint64": length = this.input.readUint64(endianness); break;
        case "varlength": length = this.readVarlength(field.length_encoding); break;
        default: throw new Error(`Unknown length type "${type}"`);
      }
    }, () => `${name} length (${type === "varlength" ? `varlength ${field.length_encoding ?? "der"}` : type}): ${length}`);
    return Number(length);
  }

  private string(field: any, name: string, value: any, label = "string"): void {
    const encoding: TextEncoding = field.encoding ?? "utf8";
    const text = (byteLength: number, shownType = label) =>
      this.annotate(() => this.skip(byteLength), () => `${name} (${shownType}): ${show(value)}`);

    switch (field.kind) {
      case "length_prefixed":
        return text(this.lengthPrefix(field, name));
      case "null_terminated": {
        const unit = encoding === "utf16" ? 2 : 1;
        text(this.bytesUntilZero(unit));
        return this.annotate(() => this.skip(unit), () => `${name} terminator (uint${8 * unit}): 0`);
      }
      case "field_referenced":
        return text(textBytes(value, encoding, fieldEndianness(field, this.schema)).length);
      case "fixed":
        return text(field.length, `${label}[${field.length}]`);
    }
    throw new Error(`Cannot annotate "${name}": strings of kind "${field.kind}" are not supported in examples`);
  }

  private array(field: any, name: string, value: any, label?: string): void {
    const items = new Items(field, name, value, label);

    switch (field.kind) {
      case "length_prefixed":
        return this.countedItems(items, this.lengthPrefix(field, name));
      case "byte_length_prefixed": {
        const frame = this.input.enterFrame(this.lengthPrefix(field, name));
        this.itemsWhile(items, () => this.input.position < frame.endByte);
        return this.input.leaveFrame(frame);
      }
      case "null_terminated":
        if (field.terminal_variants) break;
        this.itemsWhile(items, () => this.bytes[this.input.position] !== 0);
        return this.annotate(() => this.skip(1), () => `${name} terminator (uint8): 0`);
      case "fixed":
        return this.countedItems(items, field.length, label ?? `${field.items.type}[${field.length}]`);
      case "field_referenced":
      case "computed_count":
        // The length is somewhere else, and the example has all items
        return this.countedItems(items, items.count());
      case "eof_terminated":
        return this.itemsWhile(items, () => this.input.position < this.input.bytes.length);
    }
    throw new Error(`Cannot annotate "${name}": arrays of kind "${field.kind}" are not supported in examples`);
  }

  private countedItems(items: Items, count: number, shownType?: string): void {
    let left = count;
    this.itemsWhile(items, () => left-- > 0, shownType, true);
  }

  /** Annotate items until `another` says that there are no more. Plain numbers get one annotation together. */
  private itemsWhile(
    items: Items,
    another: () => boolean,
    shownType = items.label ?? `${items.field.type}[]`,
    counted = false
  ): void {
    const size = PRIMITIVE_SIZE[items.field.type];
    if (size) {
      return this.annotate(() => {
        while (another()) this.skip(size);
      }, () => `${items.name} (${shownType}): ${items.show()}`);
    }
    for (let i = 0; another(); i++) {
      const start = this.input.position * 8 + this.input.currentBitOffset;
      this.field(items.field, `${items.name}[${i}]`, items.value?.[i]);
      if (!counted && this.input.position * 8 + this.input.currentBitOffset === start) {
        throw new Error(`Items of "${items.name}" take no input, so they never end`);
      }
    }
  }

  private bytesUntilZero(unit: number): number {
    const start = this.input.position;
    for (let at = start; at + unit <= this.bytes.length; at += unit) {
      if (this.bytes[at] === 0 && this.bytes[at + unit - 1] === 0) return at - start;
    }
    throw new Error(`No terminator after byte ${start}`);
  }
}

/** The items of an array, with the array's value in the example. */
class Items {
  readonly field: any;

  constructor(array: any, readonly name: string, readonly value: any, readonly label?: string) {
    this.field = array.items;
  }

  /** Examples may show bytes that are text as text. */
  private get isText(): boolean {
    return this.field.type === "uint8" && typeof this.value === "string";
  }

  count(): number {
    const count = this.isText ? new TextEncoder().encode(this.value).length : this.value?.length;
    if (count === undefined) throw new Error(`No value for "${this.name}"`);
    return count;
  }

  show(): string {
    const isAscii = this.field.type === "uint8" && Array.isArray(this.value) && this.value.length > 0
      && this.value.every((byte: number) => byte >= 32 && byte <= 126);
    return show(isAscii ? String.fromCharCode(...this.value) : this.value);
  }
}

interface BitPart {
  name: string;
  size: number;
  value: any;
}

/** The parts of a field that is measured in bits, or undefined for any other. */
function bitParts(field: any, name: string, value: any): BitPart[] | undefined {
  if (field.type === "bit" || field.type === "int") return [{ name, size: field.size, value }];
  if (field.type !== "bitfield") return undefined;
  return field.fields.map((part: any) => ({ name: `${name}.${part.name}`, size: part.size, value: value?.[part.name] }));
}

/** How a value looks in a description. */
function show(value: any): string {
  if (typeof value === "string") return `'${value}'`;
  if (typeof value === "bigint") return value.toString();
  return JSON.stringify(value, (_key, part) => (typeof part === "bigint" ? part.toString() : part));
}
