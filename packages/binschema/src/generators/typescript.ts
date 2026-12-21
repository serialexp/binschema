import { BinarySchema, TypeDef, Field, Endianness, isEnumType } from "../schema/binary-schema.js";
import { monomorphizeTemplates } from "../schema/monomorphize.js";
import type { GeneratedCode, DocInput, DocBlock } from "./typescript/shared.js";
import { ARRAY_ITER_SUFFIX } from "./typescript/shared.js";
import { isTypeAlias, getTypeFields, isBackReferenceTypeDef, isBackReferenceType, sanitizeTypeName, sanitizeVarName, sanitizeEnumMemberName, encoderClassName, decoderClassName, arrayTypeOf } from "./typescript/type-utils.js";
import { getFieldDocumentation, generateJSDoc } from "./typescript/documentation.js";
import { assertNever, isBuiltinFieldType } from "../schema/field-types.js";
import {
  generateEncodeBitfield,
  generateDecodeBitfield
} from "./typescript/bitfield-support.js";
import {
  generateEncodeComputedField,
  resolveComputedFieldPath,
  detectCorrespondingTracking,
  detectFirstLastTracking
} from "./typescript/computed-fields.js";
import {
  generateCalculateSizeMethod
} from "./typescript/size-calculation.js";
import {
  generateEncodeBackReference,
  generateDecodeBackReference,
  generateInlinedBackReferenceDecoder,
  resolveBackReferenceType,
  capitalize
} from "./typescript/back-references.js";
import {
  generateEncodeString,
  generateDecodeString
} from "./typescript/string-support.js";
import {
  generateEncodeArray,
  generateDecodeArray,
  getItemSize
} from "./typescript/array-support.js";
import {
  generateEncodeCompressed,
  generateDecodeCompressed,
  schemaUsesCompression
} from "./typescript/compressed-support.js";
import { generateContextInterface, schemaRequiresContext } from "./typescript/context-analysis.js";
import { generateNestedTypeContextExtension } from "./typescript/context-extension.js";
import { generateInterfaces, getFieldTypeScriptType as getFieldTypeScriptTypeFromInterface } from "./typescript/interface-generation.js";
import { generateStreamingWrappers } from "./typescript/streaming-codegen.js";

/**
 * TypeScript Code Generator
 *
 * Generates TypeScript encoder/decoder classes from a binary schema.
 */

export type { GeneratedCode };

/**
 * Generate TypeScript code for all types in the schema (class-based style)
 */
export interface GenerateTypeScriptOptions {
  /** Include decoder [TRACE] logging in generated code */
  addTraceLogs?: boolean;
  /** Include encoder field-level logging (logFieldStart/logFieldEnd) in generated code */
  addEncoderLogs?: boolean;
  /** Shorthand: enable all debug logging (both encoder and decoder) */
  debug?: boolean;
  /**
   * Emit async-generator streaming decoders (`decode{TypeName}Stream`) for
   * top-level types that consist of a single length-prefixed array. The
   * synchronous decoder classes are still emitted alongside; the streaming
   * wrapper is purely additive. Off by default.
   */
  generate_streaming?: boolean;
}

export function generateTypeScript(schemaInput: BinarySchema, options?: GenerateTypeScriptOptions): string {
  const schema = monomorphizeTemplates(schemaInput);
  const globalEndianness = schema.config?.endianness || "big_endian";
  const globalBitOrder = schema.config?.bit_order || "msb_first";
  const addTraceLogs = options?.debug || options?.addTraceLogs || false;
  const addEncoderLogs = options?.debug || options?.addEncoderLogs || false;

  // Import runtime library (from same directory)
  const hasInstances = Object.values(schema.types).some(
    (td: any) => td && Array.isArray(td.instances) && td.instances.length > 0
  );
  const bitStreamImports = hasInstances
    ? "BitStreamEncoder, BitStreamDecoder, Endianness"
    : "BitStreamEncoder, Endianness";
  let code = `import { ${bitStreamImports} } from "./bit-stream.js";\n`;
  code += `import { SeekableBitStreamDecoder } from "./seekable-bit-stream.js";\n`;
  code += `import { createReader } from "./binary-reader.js";\n`;
  code += `import { crc32 } from "./crc32.js";\n`;
  code += `import { evaluateExpression } from "./expression-evaluator.js";\n`;
  code += `import { BinSchemaError, ErrorCode } from "./errors.js";\n`;
  if (schemaUsesCompression(schema)) {
    code += `import { resolveCodec, decompressRegion } from "./codecs.js";\n`;
  }

  // Pre-compute streaming wrappers so we can emit their import alongside the
  // other runtime imports (saves us a post-hoc injection step).
  let streamingCode = "";
  if (options?.generate_streaming) {
    const { code: streamingBody, usedPrimitives } = generateStreamingWrappers(schema, globalEndianness);
    if (streamingBody.length > 0) {
      const importNames = Array.from(usedPrimitives).sort().join(", ");
      code += `import { ${importNames} } from "./stream-decoder.js";\n`;
      streamingCode = streamingBody;
    }
  }
  // Build the body first (context interface + types + streaming) so we can
  // detect which safe-evaluation helpers the generated code actually
  // references. The helpers (__bs_get/__bs_numeric/__bs_literal/
  // __bs_checkCondition) live in the runtime and are imported, not injected —
  // and only when a conditional/expression field actually uses them, so a
  // plain struct's output carries no dead import.
  let body = "";

  // Generate context interface if schema requires it
  const contextInterface = generateContextInterface(schema);
  if (contextInterface) {
    body += contextInterface;
  }

  // Generate code for each type (skip generic templates like Optional<T>)
  for (const [typeName, typeDef] of Object.entries(schema.types)) {
    if (typeName.includes('<')) {
      continue;
    }

    const sanitizedName = sanitizeTypeName(typeName);
    body += generateTypeCode(sanitizedName, typeDef as TypeDef, schema, globalEndianness, globalBitOrder, addTraceLogs, addEncoderLogs);
    body += "\n\n";
  }

  // Emit streaming wrapper functions (already imported above).
  if (streamingCode.length > 0) {
    body += streamingCode + "\n";
  }

  // Import only the expression helpers the body references, keeping the
  // import list minimal so strict-tsc (noUnusedLocals) stays satisfied.
  const exprHelpers = ["__bs_get", "__bs_literal", "__bs_numeric", "__bs_checkCondition"]
    .filter((h) => body.includes(`${h}(`));
  if (exprHelpers.length > 0) {
    code += `import { ${exprHelpers.join(", ")} } from "./expr-helpers.js";\n`;
  }
  code += "\n";

  return code + body;
}

/**
 * Generate code for a single type
 */
function generateTypeCode(
  typeName: string,
  typeDef: TypeDef,
  schema: BinarySchema,
  globalEndianness: Endianness,
  globalBitOrder: string,
  addTraceLogs: boolean = false,
  addEncoderLogs: boolean = false
): string {
  const typeDefAny = typeDef as any;
  const fields = getTypeFields(typeDef);

  // Handle standalone string types - generate type alias + encoder/decoder
  if (typeDefAny.type === 'string') {
    const docLines = getFieldDocumentation({ ...typeDefAny, name: typeName } as Field, schema);
    let code = generateJSDoc(docLines);
    code += `export type ${typeName} = string;\n`;
    code += `export type ${typeName}Input = ${typeName};\n`;
    code += `export type ${typeName}Output = ${typeName};\n\n`;
    code += generateTypeAliasEncoder(typeName, typeDefAny, schema, globalEndianness, globalBitOrder);
    code += '\n\n';
    code += generateTypeAliasDecoder(typeName, typeDefAny, schema, globalEndianness, globalBitOrder);
    return code;
  }

  // Handle standalone array types - generate type alias + encoder/decoder
  if (typeDefAny.type === 'array') {
    const itemType = getElementTypeScriptType(typeDefAny.items, schema);
    const docLines = getFieldDocumentation({ ...typeDefAny, name: typeName } as Field, schema);
    let code = generateJSDoc(docLines);
    code += `export type ${typeName} = ${itemType}[];\n`;
    code += `export type ${typeName}Input = ${typeName};\n`;
    code += `export type ${typeName}Output = ${typeName};\n\n`;
    code += generateTypeAliasEncoder(typeName, typeDefAny, schema, globalEndianness, globalBitOrder);
    code += '\n\n';
    code += generateTypeAliasDecoder(typeName, typeDefAny, schema, globalEndianness, globalBitOrder);
    return code;
  }

  // Handle enum types - generate TypeScript enum + encoder/decoder
  if (isEnumType(typeDef)) {
    return generateEnumTypeCode(typeName, typeDefAny, schema, globalEndianness, globalBitOrder);
  }

  // Check if this is a type alias or composite type
  if (isTypeAlias(typeDef)) {
    // Type alias - generate type alias, encoder, and decoder
    return generateTypeAliasCode(typeName, typeDef, schema, globalEndianness, globalBitOrder);
  }

  // Composite type - generate interfaces (Input/Output), encoder, and decoder
  const interfaceCode = generateInterfaces(typeName, typeDef, schema);
  const encoderCode = generateEncoder(typeName, typeDef, schema, globalEndianness, globalBitOrder, addEncoderLogs);
  const decoderCode = generateDecoder(typeName, typeDef, schema, globalEndianness, globalBitOrder, addTraceLogs);

  const sections = [interfaceCode];
  const enumCode = generateDiscriminatedUnionEnumsForFields(typeName, fields);
  if (enumCode) {
    sections.push(enumCode);
  }

  // Generate instance class if type has position fields
  const typeDefWithInstances = typeDef as any;
  if (typeDefWithInstances.instances && Array.isArray(typeDefWithInstances.instances) && typeDefWithInstances.instances.length > 0) {
    const instanceClassCode = generateInstanceClass(typeName, typeDef, schema, globalEndianness, globalBitOrder);
    sections.push(instanceClassCode);
  }

  sections.push(encoderCode, decoderCode);

  return sections.filter(Boolean).join("\n\n");
}

/**
 * Generate code for an enum type definition
 */
function generateEnumTypeCode(
  typeName: string,
  typeDef: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  globalBitOrder: string
): string {
  const variants = typeDef.variants as Record<string, number>;
  const repr = typeDef.repr as string;

  // Generate TypeScript enum
  let code = `export enum ${typeName} {\n`;
  for (const [name, value] of Object.entries(variants)) {
    code += `  ${sanitizeEnumMemberName(name)} = ${value},\n`;
  }
  code += `}\n\n`;

  // Generate reverse lookup map for decoding
  const reverseMapName = `${typeName}_fromValue`;
  code += `const ${reverseMapName} = new Map<number, ${typeName}>([\n`;
  for (const [name, value] of Object.entries(variants)) {
    code += `  [${value}, ${typeName}.${sanitizeEnumMemberName(name)}],\n`;
  }
  code += `]);\n\n`;

  // Generate encoder class
  code += `export class ${encoderClassName(typeName)} extends BitStreamEncoder {\n`;
  code += `  constructor() { super("${globalBitOrder}"); }\n\n`;
  code += `  encode(value: ${typeName}): Uint8Array {\n`;
  code += generateEnumEncodeBody(repr, "value", "    ", globalEndianness);
  code += `    return this.finish();\n`;
  code += `  }\n`;
  code += `}\n\n`;

  // Generate decoder class
  code += `export class ${decoderClassName(typeName)} extends SeekableBitStreamDecoder {\n`;
  code += `  constructor(input: Uint8Array | number[] | string, private context?: any) {\n`;
  code += `    const reader = createReader(input);\n`;
  code += `    super(reader, "${globalBitOrder}");\n`;
  code += `  }\n\n`;
  code += `  decode(): ${typeName} {\n`;
  code += generateEnumDecodeBody(typeName, reverseMapName, repr, "    ", globalEndianness);
  code += `  }\n`;
  code += `}\n`;

  return code;
}

/**
 * Generate the encode body for an enum repr value
 */
function generateEnumEncodeBody(repr: string, valuePath: string, indent: string, endianness: Endianness): string {
  switch (repr) {
    case "uint8":
      return `${indent}this.writeUint8(${valuePath});\n`;
    case "uint16":
      return `${indent}this.writeUint16(${valuePath}, "${endianness}");\n`;
    case "uint32":
      return `${indent}this.writeUint32(${valuePath}, "${endianness}");\n`;
    default:
      throw new Error(`Unsupported enum repr: ${repr}`);
  }
}

/**
 * Generate the decode body for an enum repr value with validation
 */
function generateEnumDecodeBody(typeName: string, reverseMapName: string, repr: string, indent: string, endianness: Endianness): string {
  let readExpr: string;
  switch (repr) {
    case "uint8":
      readExpr = `this.readUint8()`;
      break;
    case "uint16":
      readExpr = `this.readUint16("${endianness}")`;
      break;
    case "uint32":
      readExpr = `this.readUint32("${endianness}")`;
      break;
    default:
      throw new Error(`Unsupported enum repr: ${repr}`);
  }

  let code = `${indent}const rawValue = ${readExpr};\n`;
  code += `${indent}const enumValue = ${reverseMapName}.get(rawValue);\n`;
  code += `${indent}if (enumValue === undefined) {\n`;
  code += `${indent}  throw new Error(\`Invalid ${typeName} value: \${rawValue}\`);\n`;
  code += `${indent}}\n`;
  code += `${indent}return enumValue;\n`;
  return code;
}

/**
 * Generate field access path from dot notation string
 * Converts "header.offset" to "this.header.offset"
 * Converts "_root.header.offset" to "this._root.header.offset"
 */
function generateFieldAccessPath(path: string): string {
  const parts = path.split('.');

  if (parts[0] === '_root') {
    // Root reference: "_root.header.offset" -> "this._root.header.offset"
    return 'this._root.' + parts.slice(1).join('.');
  } else {
    // Local reference: "header.offset" -> "this.header.offset"
    return 'this.' + parts.join('.');
  }
}

/**
 * Generate instance class with lazy getters for position fields
 */
function generateInstanceClass(
  typeName: string,
  typeDef: TypeDef,
  schema: BinarySchema,
  globalEndianness: Endianness,
  globalBitOrder: string
): string {
  const typeDefAny = typeDef as any;
  const instances = typeDefAny.instances || [];
  const fields = getTypeFields(typeDef);

  let code = `class ${typeName}Instance implements ${typeName} {\n`;
  code += `  private _decoder!: BitStreamDecoder;\n`;
  code += `  private _lazyCache!: Map<string, any>;\n`;
  code += `  private _evaluating!: Set<string>;\n`;
  code += `  private _root!: any;\n\n`;

  // Add sequence field properties
  for (const field of fields) {
    const fieldType = getFieldTypeScriptType(field, schema);
    code += `  ${field.name}: ${fieldType};\n`;
  }
  code += `\n`;

  // Constructor
  code += `  constructor(decoder: BitStreamDecoder, sequenceData: any, root?: any) {\n`;
  code += `    // Make internal properties non-enumerable to avoid cyclic JSON issues\n`;
  code += `    Object.defineProperty(this, '_decoder', { value: decoder, enumerable: false });\n`;
  code += `    Object.defineProperty(this, '_lazyCache', { value: new Map(), enumerable: false });\n`;
  code += `    Object.defineProperty(this, '_evaluating', { value: new Set(), enumerable: false });\n`;
  code += `    Object.defineProperty(this, '_root', { value: root || this, enumerable: false });\n\n`;

  // Copy sequence data to properties
  for (const field of fields) {
    code += `    this.${field.name} = sequenceData.${field.name};\n`;
  }
  code += `  }\n\n`;

  // In constructor, define getters as enumerable properties
  code = code.replace(`  }\n\n`, '');

  // Add getter definitions to constructor
  for (const instance of instances) {
    const instanceType = resolveInstanceType(instance.type, schema);

    code += `\n    // Define enumerable getter for lazy field '${instance.name}'\n`;
    code += `    Object.defineProperty(this, '${instance.name}', {\n`;
    code += `      enumerable: true,\n`;
    code += `      get: () => {\n`;
    code += `        // Check for circular reference\n`;
    code += `        if (this._evaluating.has('${instance.name}')) {\n`;
    code += `          throw new Error(\`Circular reference detected: field '${instance.name}' references itself during evaluation\`);\n`;
    code += `        }\n\n`;
    code += `        if (!this._lazyCache.has('${instance.name}')) {\n`;
    code += `          this._evaluating.add('${instance.name}');\n`;
    code += `          try {\n`;

    // Resolve position
    const position = instance.position;
    if (typeof position === 'number') {
      // Numeric position
      if (position < 0) {
        // Negative position - from EOF
        code += `          const position = this._decoder['bytes'].length + (${position});\n`;
      } else {
        // Positive position - absolute
        code += `          const position = ${position};\n`;
      }
    } else {
      // Field reference - generate direct property access
      const accessPath = generateFieldAccessPath(position);
      code += `          const position = ${accessPath};\n`;
      code += `          if (typeof position !== 'number' && typeof position !== 'bigint') {\n`;
      code += `            throw new Error(\`Field reference '${position}' does not resolve to a numeric value (got \${typeof position})\`);\n`;
      code += `          }\n`;
    }

    // Validate alignment if specified
    if (instance.alignment) {
      code += `\n          // Validate alignment\n`;
      code += `          if (position % ${instance.alignment} !== 0) {\n`;
      code += `            throw new Error(\`Position \${position} is not aligned to ${instance.alignment} bytes (\${position} % ${instance.alignment} = \${position % ${instance.alignment}})\`);\n`;
      code += `          }\n`;
    }

    // Seek to position
    code += `\n          this._decoder.seek(position);\n\n`;

    // Decode the type at that position
    // Pass root decoder so nested position fields can seek in the full file
    if (isInlineDiscriminatedUnion(instance.type)) {
      // Inline discriminated union - generate switch logic
      const union = instance.type;

      // Get discriminator value
      if (union.discriminator.field) {
        // Field-based discriminator
        const fieldAccessPath = generateFieldAccessPath(union.discriminator.field);
        code += `            const discriminatorValue = ${fieldAccessPath};\n`;
      } else if (union.discriminator.peek) {
        // Peek-based discriminator - read value at position without consuming
        const peekType = union.discriminator.peek;
        const endianness = union.discriminator.endianness || 'little_endian';
        const isBigEndian = endianness === 'big_endian';

        if (peekType === 'uint8') {
          code += `            const discriminatorValue = this._decoder['bytes'][Number(position)];\n`;
        } else if (peekType === 'uint16') {
          code += `            const discriminatorValue = ${isBigEndian
            ? `(this._decoder['bytes'][Number(position)] << 8) | this._decoder['bytes'][Number(position) + 1]`
            : `this._decoder['bytes'][Number(position)] | (this._decoder['bytes'][Number(position) + 1] << 8)`};\n`;
        } else if (peekType === 'uint32') {
          code += `            const discriminatorValue = ${isBigEndian
            ? `(this._decoder['bytes'][Number(position)] << 24) | (this._decoder['bytes'][Number(position) + 1] << 16) | (this._decoder['bytes'][Number(position) + 2] << 8) | this._decoder['bytes'][Number(position) + 3]`
            : `this._decoder['bytes'][Number(position)] | (this._decoder['bytes'][Number(position) + 1] << 8) | (this._decoder['bytes'][Number(position) + 2] << 16) | (this._decoder['bytes'][Number(position) + 3] << 24)`} >>> 0;\n`;
        }
      }

      code += `            let value: any;\n`;

      // Generate switch cases for variants
      for (let i = 0; i < union.variants.length; i++) {
        const variant = union.variants[i];
        const isLast = i === union.variants.length - 1;
        const isFallback = !variant.when;

        if (isFallback) {
          code += `            // Default/fallback variant\n`;
          code += `            {\n`;
        } else {
          // Convert "value == 1" to "discriminatorValue == 1"
          const condition = variant.when.replace(/\bvalue\b/g, 'discriminatorValue');
          code += `            ${i === 0 ? 'if' : 'else if'} (${condition}) {\n`;
        }

        code += `              const decoder = new ${decoderClassName(variant.type)}(this._decoder['bytes'].slice(Number(position)), { _root: this._root, _rootDecoder: this._decoder });\n`;
        code += `              decoder.adoptUsage(this._decoder);\n`;
        code += `              value = { type: '${variant.type}', value: decoder.decode() };\n`;
        code += `              this._decoder.adoptUsage(decoder);\n`;
        code += `            }`;

        if (!isFallback && isLast) {
          code += ` else {\n`;
          code += `              throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown discriminator value for instance '${instance.name}': \${discriminatorValue}\`);\n`;
          code += `            }`;
        }
        code += `\n`;
      }

      code += `            this._lazyCache.set('${instance.name}', value);\n`;
    } else {
      // Simple type reference
      code += `            const decoder = new ${decoderClassName(instance.type)}(this._decoder['bytes'].slice(Number(position)), { _root: this._root, _rootDecoder: this._decoder });\n`;
      code += `            decoder.adoptUsage(this._decoder);\n`;
      code += `            const value = decoder.decode();\n`;
      code += `            this._decoder.adoptUsage(decoder);\n`;
      code += `            this._lazyCache.set('${instance.name}', value);\n`;
    }

    code += `          } finally {\n`;
    code += `            this._evaluating.delete('${instance.name}');\n`;
    code += `          }\n`;
    code += `        }\n`;
    code += `        return this._lazyCache.get('${instance.name}')!;\n`;
    code += `      }\n`;
    code += `    });\n`;
  }

  code += `  }\n`;
  code += `}`;

  return code;
}

/**
 * Generate code for a type alias (non-composite type)
 */
function generateTypeAliasCode(
  typeName: string,
  typeDef: TypeDef,
  schema: BinarySchema,
  globalEndianness: Endianness,
  globalBitOrder: string
): string {
  // Type alias is stored as an element type (no 'name' field)
  const aliasedType = typeDef as any; // Cast to any since it's an element type
  const tsType = getElementTypeScriptType(aliasedType, schema);

  const sections: string[] = [];
  const aliasDocString = generateJSDoc(getFieldDocumentation({ ...aliasedType, name: typeName } as Field, schema));
  if (aliasDocString) {
    sections.push(aliasDocString.trimEnd());
  }

  sections.push(
    `export type ${typeName} = ${tsType};\n` +
    `export type ${typeName}Input = ${typeName};\n` +
    `export type ${typeName}Output = ${typeName};`
  );

  if (aliasedType.type === "discriminated_union") {
    const enumName = `${typeName}Variant`;
    const enumCode = generateDiscriminatedUnionEnum(aliasedType, enumName, "", typeName);
    if (enumCode) {
      sections.push(enumCode.trimEnd());
    }
  }

  sections.push(generateTypeAliasEncoder(typeName, aliasedType, schema, globalEndianness, globalBitOrder));
  sections.push(generateTypeAliasDecoder(typeName, aliasedType, schema, globalEndianness, globalBitOrder));

  return sections.filter(Boolean).join("\n\n");
}

/**
 * Get TypeScript type for an element (like getFieldTypeScriptType but without 'name')
 */
function getElementTypeScriptType(element: any, schema: BinarySchema): string {
  if (!element || typeof element !== 'object') {
    return "any";
  }

  if ('type' in element) {
    switch (element.type) {
      case "bit":
      case "uint8":
      case "uint16":
      case "uint32":
      case "int8":
      case "int16":
      case "int32":
      case "varlength":
      case "float32":
      case "float64":
        return "number";
      case "bool":
        return "boolean";
      case "uint64":
      case "int64":
        return "bigint";
      case "array":
        const itemType = getElementTypeScriptType(element.items, schema);
        return arrayTypeOf(itemType);
      case "bytes":
        return "number[]";
      case "string":
        return "string";
      case "discriminated_union":
        // Generate union type from variants
        return generateDiscriminatedUnionType(element, schema);
      case "choice":
        // Generate flat union type from choices
        return generateChoiceType(element, schema);
      case "back_reference":
        // Pointer is transparent - just the target type
        return resolveTypeReference(element.target_type, schema);
      default:
        // Type reference
        return resolveTypeReference(element.type, schema);
    }
  }
  return "any";
}

/**
 * Generate TypeScript union type for choice (flat discriminated union)
 */
function generateChoiceType(choiceDef: any, schema: BinarySchema): string {
  const choices: string[] = [];
  for (const choice of choiceDef.choices) {
    const choiceType = resolveTypeReference(choice.type, schema);
    // Flat union: each choice type includes { type: string } as part of its structure
    // The discriminator field is part of the type itself, not a wrapper
    choices.push(`(${choiceType} & { type: '${choice.type}' })`);
  }
  return "\n  | " + choices.join("\n  | ");
}

/**
 * Generate TypeScript union type for discriminated union variants
 */
function generateDiscriminatedUnionType(unionDef: any, schema: BinarySchema): string {
  const variants: string[] = [];
  const seen = new Set<string>();
  for (const variant of unionDef.variants) {
    if (seen.has(variant.type)) continue;
    seen.add(variant.type);
    const variantType = resolveTypeReference(variant.type, schema);
    variants.push(`{ type: '${variant.type}'; value: ${variantType} }`);
  }
  return "\n  | " + variants.join("\n  | ");
}

function generateDiscriminatedUnionEnum(
  unionDef: any,
  enumName: string,
  indent: string = "",
  targetLabel?: string
): string {
  const variants = Array.isArray(unionDef?.variants) ? unionDef.variants : [];
  if (variants.length === 0) {
    return "";
  }

  const docLabel = targetLabel ?? enumName;
  const doc = generateJSDoc(`Variant tags for ${docLabel}`, indent);
  const seen = new Set<string>();
  const entries = variants
    .filter((variant: any) => {
      if (seen.has(variant.type)) return false;
      seen.add(variant.type);
      return true;
    })
    .map((variant: any) => {
      const memberName = sanitizeEnumMemberName(variant.type);
      return `${indent}  ${memberName} = '${variant.type}',`;
    })
    .join("\n");
  let code = doc;
  code += `${indent}export const enum ${enumName} {\n`;
  code += `${entries}\n`;
  code += `${indent}}\n`;
  return code;
}

/**
 * Generate encoder for a type alias
 */
function generateTypeAliasEncoder(
  typeName: string,
  aliasedType: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  globalBitOrder: string
): string {
  let code = `export class ${encoderClassName(typeName)} extends BitStreamEncoder {\n`;
  code += `  private compressionDict: Map<string, number> = new Map();\n\n`;
  code += `  constructor() {\n`;
  code += `    super("${globalBitOrder}");\n`;
  code += `  }\n\n`;
  // Add context parameter if schema uses context threading
  const hasContext = schemaRequiresContext(schema);
  const contextParam = hasContext ? ', context: EncodingContext = EMPTY_CONTEXT' : '';
  code += `  encode(value: ${typeName}Input${contextParam}): Uint8Array {\n`;
  code += `    // Reset compression dictionary for each encode\n`;
  code += `    this.compressionDict.clear();\n\n`;

  // Generate encoding logic for the aliased type
  // Create a pseudo-field with no name to use existing encoding logic
  const pseudoField = { ...aliasedType, name: 'value', __typeAlias: true };
  code += generateEncodeFieldCoreImpl(pseudoField, schema, globalEndianness, 'value', '    ');

  code += `    return this.finish();\n`;
  code += `  }\n`;

  // Generate calculateSize method for type alias
  // Create a pseudo-fields array with just this one field
  code += generateCalculateSizeMethod(typeName, [pseudoField as Field], schema, globalEndianness, hasContext);

  code += `}`;

  return code;
}

/**
 * Generate decoder for a type alias
 */
function generateTypeAliasDecoder(
  typeName: string,
  aliasedType: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  globalBitOrder: string
): string {
  let code = `export class ${decoderClassName(typeName)} extends SeekableBitStreamDecoder {\n`;
  code += `  constructor(input: Uint8Array | number[] | string) {\n`;
  code += `    const reader = createReader(input);\n`;
  code += `    super(reader, "${globalBitOrder}");\n`;
  code += `  }\n\n`;
  code += `  decode(): ${typeName}Output {\n`;

  // For simple types, decode directly and return
  // For complex types (arrays, etc), use existing decoding logic
  if ('type' in aliasedType) {
    switch (aliasedType.type) {
      case "array":
        // Use existing array decoding logic
        code += `    let value: any = {};\n`;
        code += generateDecodeFieldCoreImpl(
          { ...aliasedType, name: 'result' },
          schema,
          globalEndianness,
          'result',
          '    '
        );
        code += `    return value.result;\n`;
        break;
      default:
        // For primitives and type references, decode and return directly
        code += `    let value: any = {};\n`;
        code += generateDecodeFieldCoreImpl(
          { ...aliasedType, name: 'result' },
          schema,
          globalEndianness,
          'result',
          '    '
        );
        code += `    return value.result;\n`;
    }
  }

  code += `  }\n`;
  code += `}`;

  return code;
}

/**
 * Generate TypeScript interface for a composite type
 */
function generateInterface(typeName: string, typeDef: TypeDef, schema: BinarySchema): string {
  const fields = getTypeFields(typeDef);
  const typeDefAny = typeDef as any;

  // Add JSDoc for the interface itself
  let code = generateJSDoc(typeDefAny.description);
  code += `export interface ${typeName} {\n`;

  // Add sequence fields (skip computed fields and padding - they are output-only)
  for (const field of fields) {
    const fieldAny = field as any;

    // Skip computed fields in interface - users cannot provide them as input
    if (fieldAny.computed) {
      continue;
    }

    // Skip padding fields - they have no value representation
    if (fieldAny.type === "padding") {
      continue;
    }

    const fieldType = getFieldTypeScriptType(field, schema);
    const optional = isFieldConditional(field) ? "?" : "";

    // Add JSDoc for each field
    const fieldDocString = generateJSDoc(getFieldDocumentation(field, schema), "  ");
    if (fieldDocString) {
      code += fieldDocString;
    }
    code += `  ${field.name}${optional}: ${fieldType};\n`;
  }

  // Add instance fields (position-based lazy fields)
  if (typeDefAny.instances && Array.isArray(typeDefAny.instances)) {
    for (const instance of typeDefAny.instances) {
      const instanceType = resolveInstanceType(instance.type, schema);

      // Add JSDoc for instance field
      const instanceDoc: any = {
        summary: instance.description || `Position-based field at ${typeof instance.position === 'number' ? instance.position : instance.position}`
      };
      const instanceDocString = generateJSDoc(instanceDoc, "  ");
      if (instanceDocString) {
        code += instanceDocString;
      }
      code += `  readonly ${instance.name}: ${instanceType};\n`;
    }
  }

  code += `}`;
  return code;
}

function generateDiscriminatedUnionEnumsForFields(
  typeName: string,
  fields: Field[]
): string {
  const enums: string[] = [];

  for (const field of fields) {
    const fieldAny = field as any;
    if (fieldAny && fieldAny.type === "discriminated_union") {
      const enumName = `${typeName}${capitalize(fieldAny.name)}Variant`;
      const enumCode = generateDiscriminatedUnionEnum(fieldAny, enumName, "", `${typeName}.${fieldAny.name}`);
      if (enumCode) {
        enums.push(enumCode.trimEnd());
      }
    }
  }

  return enums.join("\n\n");
}

/**
 * Get TypeScript type for a field
 */
function getFieldTypeScriptType(field: Field, schema: BinarySchema): string {
  // Safety check
  if (!field || typeof field !== 'object') {
    return "any";
  }

  if ('type' in field) {
    // User-defined type references are peeled off before the switch, so the
    // switch itself can be exhaustive over the keywords. See
    // `schema/field-types.ts` for why the two cannot share a `default:`.
    // Bound to a local so the `isBuiltinFieldType` narrowing survives into the
    // switch: `field` is loosely typed, and TS will not carry a predicate
    // through a property access on it.
    const fieldType = field.type;
    if (!isBuiltinFieldType(fieldType)) {
      // Type reference (e.g., "Point", "Optional<uint64>", or a bare template
      // parameter "T" during generic expansion).
      return resolveTypeReference(fieldType, schema);
    }
    switch (fieldType) {
      case "bit":
      case "int":
      case "uint8":
      case "uint16":
      case "uint32":
      case "int8":
      case "int16":
      case "int32":
      case "varlength":
      case "float32":
      case "float64":
        return "number";
      case "bool":
        return "boolean";
      case "uint64":
      case "int64":
        return "bigint";
      case "array":
        const itemType = getFieldTypeScriptType(field.items as Field, schema);
        return arrayTypeOf(itemType);
      case "bytes":
        return "number[]";
      case "string":
        return "string";
      case "bitfield":
        // Bitfield is an object with named fields
        return `{ ${field.fields!.map((f: any) => `${f.name}: number`).join(", ")} }`;
      case "discriminated_union":
        // Generate union type from variants
        return generateDiscriminatedUnionType(field, schema);
      case "back_reference":
        // Pointer is transparent - just the target type
        return resolveTypeReference((field as any).target_type, schema);
      case "optional": {
        // Optional field - generate T | undefined
        const vt = (field as any).value_type;
        const valueType = typeof vt === "object"
          ? getFieldTypeScriptType(vt as Field, schema)
          : resolveTypeReference(vt, schema);
        return `${valueType} | undefined`;
      }
      case "compressed": {
        // Compressed region decodes to its inner type (the framing is consumed).
        return resolveTypeReference((field as any).value_type, schema);
      }
      case "choice": {
        // Flat discriminated union: one of the listed types, no `.value` wrapper.
        const choices = (field as any).choices || [];
        return choices.map((c: any) => `(${resolveTypeReference(c.type, schema)} & { type: '${c.type}' })`).join(" | ");
      }
      case "padding":
        // Alignment padding has no decoded value; callers are expected to skip
        // it. `never` fails the generated file's own compile rather than
        // emitting a type name that does not exist.
        return "never";
      default:
        // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here.
        return assertNever(fieldType, "TypeScript type mapping");
    }
  }
  return "any";
}

/**
 * Resolve instance type reference
 * Handles both string type references and inline discriminated unions
 */
function resolveInstanceType(instanceType: string | { discriminator: any; variants: any[] }, schema: BinarySchema): string {
  if (typeof instanceType === 'string') {
    return resolveTypeReference(instanceType, schema);
  }
  // Inline discriminated union
  return generateDiscriminatedUnionType(instanceType, schema);
}

/**
 * Check if instance type is an inline discriminated union
 */
function isInlineDiscriminatedUnion(instanceType: any): instanceType is { discriminator: any; variants: any[] } {
  return typeof instanceType === 'object' && instanceType !== null && 'discriminator' in instanceType && 'variants' in instanceType;
}

/**
 * Resolve type reference (handles generics like Optional<T>)
 */
function resolveTypeReference(typeRef: string | undefined, schema: BinarySchema): string {
  // Handle undefined/null type references
  if (!typeRef) {
    throw new Error("resolveTypeReference called with undefined typeRef");
  }
  // Check for generic syntax: Optional<T>
  const genericMatch = typeRef.match(/^(\w+)<(.+)>$/);
  if (genericMatch) {
    const [, genericType, typeArg] = genericMatch;
    const templateDef = schema.types[`${genericType}<T>`] as TypeDef | undefined;

    if (templateDef) {
      // For generic types, expand inline
      const templateFields = getTypeFields(templateDef);
      // Generate inline interface structure
      const fields: string[] = [];
      for (const field of templateFields) {
        // Get the TypeScript type for the field, replacing T with typeArg
        let fieldType: string;
        if ('type' in field && field.type === 'T') {
          // Direct T reference - replace with type argument
          fieldType = getFieldTypeScriptType({ ...field, type: typeArg } as any, schema);
        } else {
          fieldType = getFieldTypeScriptType(field, schema);
        }

        const optional = isFieldConditional(field) ? "?" : "";
        fields.push(`${field.name}${optional}: ${fieldType}`);
      }
      return `{ ${fields.join(", ")} }`;
    }
  }

  // Simple type reference - sanitize to avoid TypeScript keyword conflicts
  return sanitizeTypeName(typeRef);
}

/**
 * Check if field is conditional
 */
function isFieldConditional(field: Field): boolean {
  return 'conditional' in field && field.conditional !== undefined;
}

/**
 * Convert conditional expression to TypeScript code
 * E.g., "flags & 0x01" -> "value.flags & 0x01"
 * E.g., "header.flags & 0x01" -> "value.header.flags & 0x01"
 * E.g., "settings.config.enabled == 1" -> "value.settings.config.enabled == 1"
 * For nested paths, basePath might be "value.maybe_id", so "present == 1" -> "value.maybe_id.present == 1"
 */
function convertConditionalToTypeScript(condition: string, basePath: string = "value"): string {
  // First wrap numeric literals so they can be coerced to BigInt when appropriate.
  const numberLiteralRegex = /(?<![\w$])(-?(?:0x[0-9a-fA-F]+|0b[01]+|0o[0-7]+|\d+(?:\.\d+)?))(?![\w$])/g;
  let expression = condition.replace(numberLiteralRegex, (match) => `__bs_literal(${match})`);

  const reservedIdentifiers = new Set([
    "true",
    "false",
    "null",
    "undefined",
    "BigInt",
    "Number",
    "Math",
    "__bs_literal",
    "__bs_numeric",
    "__bs_get",
    "__bs_checkCondition"
  ]);

  // Replace field paths (identifier sequences separated by dots) with safe accessors.
  const identifierRegex = /\b([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\b/g;
  expression = expression.replace(identifierRegex, (match) => {
    if (reservedIdentifiers.has(match)) {
      return match;
    }
    if (/^\d/.test(match)) {
      return match;
    }
    if (match === basePath || match.startsWith(`${basePath}.`)) {
      return `__bs_numeric(__bs_get(() => ${match}))`;
    }
    return `__bs_numeric(__bs_get(() => ${basePath}.${match}))`;
  });

  return `__bs_checkCondition(() => (${expression}))`;
}

/**
 * Generate encoder class
 */
function generateEncoder(
  typeName: string,
  typeDef: TypeDef,
  schema: BinarySchema,
  globalEndianness: Endianness,
  globalBitOrder: string,
  addTraceLogs: boolean = false
): string {
  const fields = getTypeFields(typeDef);
  let code = `export class ${encoderClassName(typeName)} extends BitStreamEncoder {\n`;
  code += `  private compressionDict: Map<string, number> = new Map();\n`;

  // Detect if any fields need position tracking (corresponding, first/last) and declare tracking variables
  for (const field of fields) {
    if ('type' in field && field.type === 'array') {
      const fieldName = field.name;
      const sameIndexTypes = detectCorrespondingTracking(field as any, schema) || new Set();
      const firstLastTypes = detectFirstLastTracking(fieldName, schema);

      // Merge all types that need position tracking
      const trackingTypes = new Set([...sameIndexTypes, ...firstLastTypes]);

      if (trackingTypes.size > 0) {
        for (const typeName of trackingTypes) {
          code += `  private _positions_${fieldName}_${typeName}: number[] = [];\n`;
        }
        // Declare index counters for corresponding in choice arrays
        if (sameIndexTypes.size > 0) {
          const choices = (field as any).items?.choices || [];
          for (const choice of choices) {
            code += `  private _index_${fieldName}_${choice.type}: number = 0;\n`;
          }
        }
      }
    }
  }

  code += `\n  constructor() {\n`;
  code += `    super("${globalBitOrder}");\n`;
  code += `  }\n\n`;

  // Generate encode method
  // Add context parameter if schema uses context threading
  const hasContext = schemaRequiresContext(schema);
  const contextParam = hasContext ? ', context: EncodingContext = EMPTY_CONTEXT' : '';
  code += `  encode(value: ${typeName}Input${contextParam}): Uint8Array {\n`;
  code += `    // Reset compression dictionary for each encode\n`;
  code += `    this.compressionDict.clear();\n\n`;

  // Validate: error if user provides computed fields
  const computedFields = fields.filter(f => (f as any).computed);
  if (computedFields.length > 0) {
    code += `    // Validate: error if user bypassed TypeScript and provided computed fields\n`;
    for (const field of computedFields) {
      code += `    if ((value as any).${field.name} !== undefined) {\n`;
      code += `      throw new Error("Field '${field.name}' is computed and cannot be set manually");\n`;
      code += `    }\n`;
    }
    code += `\n`;
  }

  // Pre-pass: track positions for all arrays with first/last selectors BEFORE encoding any fields
  // This ensures forward references work (e.g., field1 referencing positions in field2)
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if ('type' in field && field.type === 'array') {
      const fieldName = field.name;
      const firstLastTypes = detectFirstLastTracking(fieldName, schema);

      if (firstLastTypes.size > 0) {
        code += `    // Pre-pass: track positions for ${fieldName} array (first/last selectors)\n`;
        code += `    this._positions_${fieldName}_${[...firstLastTypes][0]} = [];\n`;

        // Compute offset by encoding all preceding NON-COMPUTED fields to temp encoder
        code += `    let value_${fieldName}_offset = this.byteOffset;\n`;
        for (let j = 0; j < i; j++) {
          const precedingField = fields[j];

          // Skip computed fields - they reference other fields, not actual data
          if ((precedingField as any).computed) {
            continue;
          }

          const precedingFieldType = (precedingField as any).type;
          if (precedingFieldType && schema.types[precedingFieldType]) {
            // Nested struct - encode to measure size
            // Must extend context so nested struct can access parent fields
            if (schemaRequiresContext(schema)) {
              const prepassContextVarName = `prepassContext_${precedingField.name}`;
              code += `    // Extend context for pre-pass encoding of nested type\n`;
              code += `    const ${prepassContextVarName}: EncodingContext = {\n`;
              code += `      ...context,\n`;
              code += `      parents: [\n`;
              code += `        ...context.parents,\n`;
              code += `        value\n`;
              code += `      ],\n`;
              code += `      arrayIterations: context.arrayIterations,\n`;
              code += `      positions: context.positions\n`;
              code += `    };\n`;
              code += `    const temp_${precedingField.name}_enc = new ${encoderClassName(precedingFieldType)}();\n`;
              code += `    value_${fieldName}_offset += temp_${precedingField.name}_enc.encode(value.${precedingField.name}, ${prepassContextVarName}).length;\n`;
            } else {
              code += `    const temp_${precedingField.name}_enc = new ${encoderClassName(precedingFieldType)}();\n`;
              code += `    value_${fieldName}_offset += temp_${precedingField.name}_enc.encode(value.${precedingField.name}).length;\n`;
            }
          }
        }

        // Generate position tracking code for non-choice arrays
        if ((field as any).items?.type !== 'choice') {
          const itemType = (field as any).items?.type;
          if (itemType && firstLastTypes.has(itemType)) {
            code += `    for (let ${fieldName}_prepass_i = 0; ${fieldName}_prepass_i < value.${fieldName}.length; ${fieldName}_prepass_i++) {\n`;
            code += `      const item = value.${fieldName}[${fieldName}_prepass_i];\n`;

            // Generate context extension for this array iteration (if schema requires it)
            if (schemaRequiresContext(schema)) {
              code += `      // Extend context for array iteration\n`;
              code += `      const itemContext: EncodingContext = {\n`;
              code += `        ...context,\n`;
              code += `        parents: [\n`;
              code += `          ...context.parents,\n`;
              code += `          { ${fieldName}: value.${fieldName} }\n`;
              code += `        ],\n`;
              code += `        arrayIterations: {\n`;
              code += `          ...context.arrayIterations,\n`;
              code += `          ${fieldName}: {\n`;
              code += `            items: value.${fieldName},\n`;
              code += `            index: ${fieldName}_prepass_i,\n`;
              code += `            fieldName: '${fieldName}'\n`;
              code += `          }\n`;
              code += `        }\n`;
              code += `      };\n`;
            }

            code += `      this._positions_${fieldName}_${itemType}.push(value_${fieldName}_offset);\n`;
            code += `      // Encode to temp to measure size\n`;
            code += `      const temp_enc = new ${encoderClassName(itemType)}();\n`;
            const contextParam = schemaRequiresContext(schema) ? ', itemContext' : '';
            code += `      value_${fieldName}_offset += temp_enc.encode(item${contextParam}).length;\n`;
            code += `    }\n\n`;
          }
        }
      }
    }
  }

  // If schema uses context and has arrays,
  // create accumulated context to preserve array iteration info for sibling arrays and nested types
  // This allows:
  // 1. Sibling arrays to reference each other via corresponding correlation
  // 2. Nested types to reference arrays from outer scopes
  const needsAccumulatedContext = hasContext && fields.filter(f =>
    'type' in f && f.type === 'array'
  ).length >= 1;

  if (needsAccumulatedContext) {
    code += `    // Accumulated context for sibling array corresponding correlation\n`;
    code += `    let currentContext: EncodingContext = context;\n`;

    // Transfer pre-computed positions into context.positions
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      if ('type' in field && field.type === 'array') {
        const fieldName = field.name;
        const firstLastTypes = detectFirstLastTracking(fieldName, schema);

        if (firstLastTypes.size > 0) {
          for (const itemType of firstLastTypes) {
            code += `    currentContext.positions.set('${fieldName}_${itemType}', this._positions_${fieldName}_${itemType});\n`;
          }
        }
      }
    }
    code += `\n`;
  }

  // Pre-scan for from_after_field to determine which fields are already encoded
  const fromAfterFieldRanges: Array<{ lengthFieldIndex: number; fromAfterFieldIndex: number }> = [];
  for (let i = 0; i < fields.length; i++) {
    const fieldAny = fields[i] as any;
    if (fieldAny.computed?.type === "length_of" && fieldAny.computed.from_after_field) {
      const fromAfterIndex = fields.findIndex(f => (f as any).name === fieldAny.computed.from_after_field);
      if (fromAfterIndex !== -1) {
        fromAfterFieldRanges.push({
          lengthFieldIndex: i,
          fromAfterFieldIndex: fromAfterIndex
        });
      }
    }
  }

  // Stateful accumulator for field_id_delta computed fields (Thrift-style field-id
  // deltas). One per struct, advances only for fields actually emitted.
  if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
    code += `    let __field_id_acc = 0;\n`;
  }

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const isArray = 'type' in field && field.type === 'array';
    const isChoiceArray = isArray && (field as any).items?.type === 'choice';
    const baseContextVarForField = needsAccumulatedContext ? 'currentContext' : 'context';

    // Check if this field is after a from_after_field and should be skipped
    // (it's already encoded as part of the from_after_field's content)
    const isEncodedByFromAfterField = fromAfterFieldRanges.some(range =>
      i > range.lengthFieldIndex && i > range.fromAfterFieldIndex
    );

    if (isEncodedByFromAfterField) {
      // Skip this field - it's already been encoded by from_after_field content-first encoding
      continue;
    }

    code += generateEncodeField(field, schema, globalEndianness, "    ", typeName, fields, baseContextVarForField, addTraceLogs);

    // After encoding any array, preserve its iteration info in accumulated context
    // This allows subsequent sibling arrays to access it via corresponding correlation
    if (needsAccumulatedContext && isArray) {
      const fieldName = field.name;
      const typeIndicesRef = isChoiceArray ? `value_${fieldName}_typeIndices` : `new Map<string, number>()`;
      code += `    // Preserve ${fieldName} array context for sibling arrays\n`;
      code += `    currentContext = {\n`;
      code += `      ...currentContext,\n`;
      code += `      arrayIterations: {\n`;
      code += `        ...currentContext.arrayIterations,\n`;
      code += `        ${fieldName}: {\n`;
      code += `          items: value.${fieldName},\n`;
      code += `          index: value.${fieldName}.length - 1,\n`;
      code += `          fieldName: '${fieldName}',\n`;
      code += `          typeIndices: ${typeIndicesRef}\n`;
      code += `        }\n`;
      code += `      }\n`;
      code += `    };\n\n`;
    }
  }

  code += `    return this.finish();\n`;
  code += `  }\n`;

  // Generate calculateSize method
  code += generateCalculateSizeMethod(typeName, fields, schema, globalEndianness, hasContext);

  code += `}`;

  return code;
}

/**
 * Resolve parent references in computed field targets
 *
 * When nested structs are inlined (current implementation), all encoding happens
 * in the context of the root struct. Therefore, all parent references (../, ../../, etc.)
 * resolve to fields in the root `value` object.
 *
 * Examples:
 *   "field" → "value.field" (sibling field)
 *   "../field" → "value.field" (parent's field, but inlined so same as root)
 *   "../../field" → "value.field" (grandparent's field, but inlined so same as root)
 */
/**
 * Generate encoding code for a single field
 */
function generateEncodeField(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string,
  typeName?: string,
  allFields?: Field[],
  baseContextVar?: string,
  addTraceLogs: boolean = false
): string {
  if (!('type' in field)) return "";

  const fieldAny = field as any;
  const fieldName = field.name;

  // Handle computed fields - generate computation code instead of reading from value
  if (fieldAny.computed) {
    // A computed field may also be conditional (e.g. a field_id_delta header that
    // is only emitted when its optional field is present). Wrap accordingly so the
    // accumulator only advances for emitted fields.
    if (isFieldConditional(field)) {
      const tsCondition = convertConditionalToTypeScript(field.conditional!, "value");
      let code = `${indent}if (${tsCondition}) {\n`;
      code += generateEncodeComputedField(field, schema, globalEndianness, indent + "  ", undefined, typeName, allFields);
      code += `${indent}}\n`;
      return code;
    }
    return generateEncodeComputedField(field, schema, globalEndianness, indent, undefined, typeName, allFields);
  }

  // Handle const fields - write the constant value directly
  if (fieldAny.const !== undefined) {
    const constValue = fieldAny.const;
    if (fieldAny.type === "string") {
      return generateEncodeString(field, globalEndianness, JSON.stringify(constValue), indent);
    }
    if (fieldAny.type === "array" && Array.isArray(constValue)) {
      const constVar = `_const_${sanitizeVarName(fieldName)}`;
      return `${indent}{\n${indent}  const ${constVar} = ${JSON.stringify(constValue)};\n${generateEncodeFieldCoreImpl(field, schema, globalEndianness, constVar, indent + "  ", undefined, baseContextVar)}${indent}}\n`;
    }
    return generateEncodeFieldCoreImpl(field, schema, globalEndianness, constValue.toString(), indent, undefined, baseContextVar);
  }

  const valuePath = `value.${fieldName}`;

  // generateEncodeFieldCore handles both conditional and non-conditional fields
  return generateEncodeFieldCore(field, schema, globalEndianness, valuePath, indent, undefined, undefined, baseContextVar, addTraceLogs);
}

/**
 * Generate core encoding logic for a field
 */
function generateEncodeFieldCore(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  valuePath: string,
  indent: string,
  typeName?: string,
  containingFields?: Field[],
  baseContextVar?: string,
  addTraceLogs: boolean = false
): string {
  if (!('type' in field)) return "";

  const fieldAny = field as any;
  const fieldName = field.name;

  let code = "";

  // Log field start/end (only for non-computed, non-const fields to keep logs clean)
  const isSpecialField = fieldAny.computed || fieldAny.const !== undefined;
  const shouldLog = addTraceLogs && !isSpecialField;
  // Use timestamp to make variable names unique across nested/repeated fields
  const startPosVar = shouldLog
    ? `${fieldName}_startPos_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
    : "";

  if (shouldLog) {
    code += `${indent}const ${startPosVar} = this.byteOffset;\n`;
    code += `${indent}this.logFieldStart("${fieldName}", "${indent}");\n`;
  }

  // Handle computed fields - generate computation code instead of reading from value
  if (fieldAny.computed) {
    // Extract the base object path (remove the field name)
    const lastDotIndex = valuePath.lastIndexOf('.');
    const baseObjectPath = lastDotIndex > 0 ? valuePath.substring(0, lastDotIndex) : "value";
    code += generateEncodeComputedField(field, schema, globalEndianness, indent, baseObjectPath, typeName, containingFields);
  }
  // Handle const fields - write the constant value directly
  else if (fieldAny.const !== undefined) {
    const constValue = fieldAny.const;
    if (fieldAny.type === "string") {
      code += generateEncodeString(field, globalEndianness, JSON.stringify(constValue), indent);
    } else if (fieldAny.type === "array" && Array.isArray(constValue)) {
      const constVar = `_const_${sanitizeVarName(fieldName)}`;
      code += `${indent}{\n${indent}  const ${constVar} = ${JSON.stringify(constValue)};\n`;
      code += generateEncodeFieldCoreImpl(field, schema, globalEndianness, constVar, indent + "  ", undefined, baseContextVar);
      code += `${indent}}\n`;
    } else {
      code += generateEncodeFieldCoreImpl(field, schema, globalEndianness, constValue.toString(), indent, undefined, baseContextVar);
    }
  }
  // Handle conditional fields
  else if (isFieldConditional(field)) {
    const condition = field.conditional!;
    // Extract parent path from valuePath (e.g., "value.maybe_id.present" -> "value.maybe_id")
    const lastDotIndex = valuePath.lastIndexOf('.');
    const basePath = lastDotIndex > 0 ? valuePath.substring(0, lastDotIndex) : "value";
    const tsCondition = convertConditionalToTypeScript(condition, basePath);
    // Encode field if condition is true AND value is defined
    code += `${indent}if (${tsCondition} && ${valuePath} !== undefined) {\n`;
    code += generateEncodeFieldCoreImpl(field, schema, globalEndianness, valuePath, indent + "  ", undefined, baseContextVar);
    code += `${indent}}\n`;
  }
  else {
    code += generateEncodeFieldCoreImpl(field, schema, globalEndianness, valuePath, indent, undefined, baseContextVar);
  }

  if (shouldLog) {
    code += `${indent}this.logFieldEnd("${fieldName}", ${startPosVar}, "${indent}");\n`;
  }

  return code;
}

/**
 * Generate core encoding logic implementation (without conditional wrapper)
 */
function generateEncodeFieldCoreImpl(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  valuePath: string,
  indent: string,
  contextVarName?: string,
  baseContextVar?: string
): string {
  if (!('type' in field)) return "";

  const endianness = 'endianness' in field && field.endianness
    ? field.endianness
    : globalEndianness;

  // Type references are handled outside the switch so the switch can be
  // exhaustive over the built-in keywords (see schema/field-types.ts).
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    return generateEncodeTypeReference(fieldType, schema, globalEndianness, valuePath, indent, contextVarName, baseContextVar);
  }

  switch (fieldType) {
    case "bit":
      return `${indent}this.writeBits(${valuePath}, ${field.size});\n`;

    case "int":
      // Arbitrary-width signed integer. `asUintN` is the two's-complement
      // reinterpretation the bit writer needs, matching what the Go, Rust and
      // Zig generators emit for this type.
      return `${indent}this.writeBits(BigInt.asUintN(${(field as any).size}, BigInt(${valuePath})), ${(field as any).size});\n`;

    case "uint8":
      return `${indent}this.writeUint8(${valuePath});\n`;

    case "bool":
      return `${indent}this.writeUint8(${valuePath} ? 1 : 0);\n`;

    case "uint16":
      return `${indent}this.writeUint16(${valuePath}, "${endianness}");\n`;

    case "uint32":
      return `${indent}this.writeUint32(${valuePath}, "${endianness}");\n`;

    case "uint64":
      return `${indent}this.writeUint64(${valuePath}, "${endianness}");\n`;

    case "int8":
      return `${indent}this.writeInt8(${valuePath});\n`;

    case "int16":
      return `${indent}this.writeInt16(${valuePath}, "${endianness}");\n`;

    case "int32":
      return `${indent}this.writeInt32(${valuePath}, "${endianness}");\n`;

    case "int64":
      return `${indent}this.writeInt64(${valuePath}, "${endianness}");\n`;

    case "varlength": {
      const encoding = 'encoding' in field ? field.encoding : 'der';
      const methodMap: Record<string, string> = {
        'der': 'writeVarlengthDER',
        'leb128': 'writeVarlengthLEB128',
        'leb128_canonical': 'writeVarlengthLEB128',
        'ebml': 'writeVarlengthEBML',
        'vlq': 'writeVarlengthVLQ',
        'zigzag': 'writeVarlengthZigZag',
        'leb128_signed': 'writeVarlengthSLEB128'
      };
      const method = methodMap[encoding as string];
      return `${indent}this.${method}(${valuePath});\n`;
    }

    case "float32":
      return `${indent}this.writeFloat32(${valuePath}, "${endianness}");\n`;

    case "float64":
      return `${indent}this.writeFloat64(${valuePath}, "${endianness}");\n`;

    case "array":
      return generateEncodeArray(field, schema, globalEndianness, valuePath, indent, generateEncodeFieldCoreImpl, baseContextVar || 'context');

    case "bytes":
      // Delegate to array encoding with implicit uint8 items
      return generateEncodeArray({ ...field, type: "array", items: { type: "uint8" } }, schema, globalEndianness, valuePath, indent, generateEncodeFieldCoreImpl, baseContextVar || 'context');

    case "string":
      return generateEncodeString(field, globalEndianness, valuePath, indent);

    case "bitfield":
      return generateEncodeBitfield(field, valuePath, indent);

    case "discriminated_union":
      return generateEncodeDiscriminatedUnion(field, schema, globalEndianness, valuePath, indent, contextVarName);

    case "choice":
      return generateEncodeChoice(field, schema, globalEndianness, valuePath, indent, contextVarName);

    case "back_reference":
      return generateEncodeBackReference(field, schema, globalEndianness, valuePath, indent, generateEncodeTypeReference);

    case "optional":
      return generateEncodeOptional(field, schema, globalEndianness, valuePath, indent);

    case "compressed":
      return generateEncodeCompressed(field, schema, globalEndianness, valuePath, indent);

    case "padding": {
      // Alignment padding: write zero bytes to align to the specified boundary
      const alignTo = (field as any).align_to;
      let code = "";
      code += `${indent}// Alignment padding to ${alignTo}-byte boundary\n`;
      code += `${indent}{\n`;
      code += `${indent}  const currentPos = this.getBytePosition();\n`;
      code += `${indent}  const paddingBytes = (${alignTo} - (currentPos % ${alignTo})) % ${alignTo};\n`;
      code += `${indent}  for (let i = 0; i < paddingBytes; i++) {\n`;
      code += `${indent}    this.writeUint8(0);\n`;
      code += `${indent}  }\n`;
      code += `${indent}}\n`;
      return code;
    }

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here
      // rather than silently taking the type-reference path.
      return assertNever(fieldType, "TypeScript field encoding");
  }
}

/**
 * Generate encoding for discriminated union
 */
function generateEncodeChoice(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  valuePath: string,
  indent: string,
  contextVarName: string = 'extendedContext'
): string {
  let code = "";
  const choices = field.choices || [];

  // When context is required, use encoder classes to properly pass context
  // When context is not required, inline for better performance
  const useEncoderClasses = schemaRequiresContext(schema);

  // Generate if-else chain for each choice
  // Unlike discriminated_union, choice uses flat structure (no .value wrapper)
  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i];
    const ifKeyword = i === 0 ? "if" : "else if";

    code += `${indent}${ifKeyword} (${valuePath}.type === '${choice.type}') {\n`;

    if (useEncoderClasses) {
      // Use encoder class to pass context properly
      code += `${indent}  const encoder = new ${encoderClassName(choice.type)}();\n`;
      code += `${indent}  const encoded = encoder.encode(${valuePath} as ${choice.type}, ${contextVarName});\n`;
      code += `${indent}  for (const byte of encoded) {\n`;
      code += `${indent}    this.writeUint8(byte);\n`;
      code += `${indent}  }\n`;
    } else {
      // Inline encoding when no context needed
      code += generateEncodeTypeReference(choice.type, schema, globalEndianness, valuePath, indent + "  ");
    }

    code += `${indent}}`;
    if (i < choices.length - 1) {
      code += "\n";
    }
  }

  // Add fallthrough error
  code += ` else {\n`;
  code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown variant type: \${(${valuePath} as any).type}\`);\n`;
  code += `${indent}}\n`;

  return code;
}

/**
 * Generate decoding for choice (flat discriminated union)
 */
function generateDecodeChoice(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  fieldName: string,
  indent: string,
  addTraceLogs: boolean = false
): string {
  const target = getTargetPath(fieldName);
  let code = "";

  if (addTraceLogs) {
    code += `${indent}console.log('[TRACE] Decoding choice field ${fieldName}');\n`;
  }

  const choices = field.choices || [];

  // Auto-detect discriminator field from first choice type
  let discriminatorType: string | null = null;
  let discriminatorEndianness: Endianness | null = null;

  if (choices.length > 0) {
    const firstChoiceType = schema.types[choices[0].type];
    if (firstChoiceType && 'sequence' in firstChoiceType && firstChoiceType.sequence.length > 0) {
      const firstField = firstChoiceType.sequence[0];
      discriminatorType = firstField.type;
      discriminatorEndianness = firstField.endianness || globalEndianness;
    }
  }

  // Wrap in block scope to avoid duplicate 'const discriminator' when
  // multiple choice fields appear in the same struct
  code += `${indent}{\n`;
  const inner = indent + "  ";

  // Peek discriminator value using the detected type
  if (discriminatorType === 'uint32') {
    const endian = discriminatorEndianness === 'big_endian' ? "'big'" : "'little'";
    code += `${inner}const discriminator = this.peekUint32(${endian});\n`;
  } else if (discriminatorType === 'uint16') {
    const endian = discriminatorEndianness === 'big_endian' ? "'big'" : "'little'";
    code += `${inner}const discriminator = this.peekUint16(${endian});\n`;
  } else {
    // Default to uint8
    code += `${inner}const discriminator = this.peekUint8();\n`;
  }

  // Generate if-else chain for each choice
  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i];
    const ifKeyword = i === 0 ? "if" : "else if";

    // Extract actual discriminator value from type definition
    const choiceTypeDef = schema.types[choice.type];
    let discriminatorValue: number | bigint = i + 1; // fallback

    if (choiceTypeDef && 'sequence' in choiceTypeDef && choiceTypeDef.sequence.length > 0) {
      const firstField = choiceTypeDef.sequence[0];
      if ('const' in firstField && firstField.const !== undefined) {
        discriminatorValue = firstField.const;
      }
    }

    code += `${inner}${ifKeyword} (discriminator === 0x${discriminatorValue.toString(16)}) {\n`;

    // Determine the base object for context
    const baseObject = getOwnerObjectPath(target);

    // Choice uses flat structure - decode directly into target without wrapper
    code += `${inner}  const decoder = new ${decoderClassName(choice.type)}(this.bytes.slice(this.byteOffset), ${baseObject});\n`;
    code += `${inner}  decoder.adoptUsage(this);\n`;
    code += `${inner}  const decodedValue = decoder.decode();\n`;
    code += `${inner}  this.adoptUsage(decoder);\n`;
    code += `${inner}  this.byteOffset += decoder.byteOffset;\n`;

    // Add type property for TypeScript discrimination (flat structure, not wrapped)
    code += `${inner}  ${target} = { ...decodedValue, type: '${choice.type}' };\n`;
    code += `${inner}}`;
    if (i < choices.length - 1) {
      code += "\n";
    }
  }

  code += ` else {\n`;
  code += `${inner}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown choice discriminator: 0x\${discriminator.toString(16)}\`);\n`;
  code += `${inner}}\n`;
  code += `${indent}}\n`;

  return code;
}

function generateEncodeDiscriminatedUnion(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  valuePath: string,
  indent: string,
  contextVarName: string = 'context'
): string {
  let code = "";
  const variants = field.variants || [];

  // Generate if-else chain for each variant
  for (let i = 0; i < variants.length; i++) {
    const variant = variants[i];
    const ifKeyword = i === 0 ? "if" : "else if";

    code += `${indent}${ifKeyword} (${valuePath}.type === '${variant.type}') {\n`;

    // Track non-back_reference variants in compression dictionary
    const variantTypeDef = schema.types[variant.type];
    const isBackReference = variantTypeDef && (variantTypeDef as any).type === "back_reference";

    if (!isBackReference) {
      // Check if variant is a string type that can be referenced by back references
      const variantTypeDef = schema.types[variant.type];
      const isStringType = variantTypeDef && (variantTypeDef as any).type === "string";

      if (isStringType) {
        // Non-reference string variant: record absolute offset before encoding so back references can reuse it
        code += `${indent}  const valueKey = JSON.stringify(${valuePath}.value);\n`;
        code += `${indent}  // Use shared compression dict from context (if available) for cross-encoder compression\n`;
        code += `${indent}  const compressionDict = ${contextVarName}?.compressionDict || this.compressionDict;\n`;
        code += `${indent}  const currentOffset = (${contextVarName}?.byteOffset || 0) + this.byteOffset;\n`;
        code += `${indent}  compressionDict.set(valueKey, currentOffset);\n`;
      }
    }

    // Encode the variant value (back references handle their own compression via generateEncodeBackReference)
    code += generateEncodeTypeReference(variant.type, schema, globalEndianness, `${valuePath}.value`, indent + "  ");

    code += `${indent}}`;
    if (i < variants.length - 1) {
      code += "\n";
    }
  }

  // Add fallthrough error
  code += ` else {\n`;
  code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown variant type: \${(${valuePath} as any).type}\`);\n`;
  code += `${indent}}\n`;

  return code;
}

/**
 * Generate encoding for optional field
 */
function generateEncodeOptional(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  valuePath: string,
  indent: string
): string {
  const valueType = field.value_type;
  const presenceType = field.presence_type || "uint8";

  let code = "";

  // Check if value is undefined or null
  code += `${indent}if (${valuePath} === undefined || ${valuePath} === null) {\n`;

  // Write presence = 0
  if (presenceType === "uint8") {
    code += `${indent}  this.writeUint8(0);\n`;
  } else if (presenceType === "bit") {
    code += `${indent}  this.writeBits(0, 1);\n`;
  }

  code += `${indent}} else {\n`;

  // Write presence = 1
  if (presenceType === "uint8") {
    code += `${indent}  this.writeUint8(1);\n`;
  } else if (presenceType === "bit") {
    code += `${indent}  this.writeBits(1, 1);\n`;
  }

  // Write value - create a synthetic field with value_type
  // If value_type is an inline object, spread it; otherwise use it as a type reference
  const syntheticField: any = typeof valueType === "object"
    ? { name: field.name, ...valueType }
    : { type: valueType, name: field.name };

  // Preserve endianness if it's a multi-byte type
  if (field.endianness) {
    syntheticField.endianness = field.endianness;
  }

  code += generateEncodeFieldCoreImpl(syntheticField, schema, globalEndianness, valuePath, indent + "  ");
  code += `${indent}}\n`;

  return code;
}

/**
 * Generate encoding for array field
 */

/**
 * Generate encoding for bitfield
 */

/**
 * Generate encoding for type reference
 */
function generateEncodeTypeReference(
  typeRef: string | undefined,
  schema: BinarySchema,
  globalEndianness: Endianness,
  valuePath: string,
  indent: string,
  contextVarName?: string,
  baseContextVar?: string
): string {
  // Handle undefined/null type references
  if (!typeRef) {
    throw new Error(`generateEncodeTypeReference called with undefined typeRef for ${valuePath}`);
  }
  // Check if this is a generic type instantiation (e.g., Optional<uint64>)
  const genericMatch = typeRef.match(/^(\w+)<(.+)>$/);
  if (genericMatch) {
    const [, genericType, typeArg] = genericMatch;
    const templateDef = schema.types[`${genericType}<T>`] as TypeDef | undefined;

    if (templateDef) {
      // For generic types, inline expand by replacing T with the type argument
      const templateFields = getTypeFields(templateDef);
      let code = "";
      for (const field of templateFields) {
        // Replace T with the actual type
        const expandedField = JSON.parse(
          JSON.stringify(field).replace(/"T"/g, `"${typeArg}"`)
        );
        const newValuePath = `${valuePath}.${field.name}`;
        code += generateEncodeFieldCore(expandedField, schema, globalEndianness, newValuePath, indent);
      }
      return code;
    }
  }

  // Regular type reference (not generic)
  const typeDef = schema.types[typeRef] as TypeDef | undefined;
  if (!typeDef) {
    throw new Error(`Unknown type '${typeRef}' - not found in schema.types and not a built-in primitive`);
  }

  const typeDefAny = typeDef as any;

  // Handle enum types - write the underlying repr value
  if (isEnumType(typeDef)) {
    return generateEnumEncodeBody(typeDefAny.repr, valuePath, indent, globalEndianness);
  }

  // Handle standalone string types - encode using the aliased string type
  if (typeDefAny.type === 'string') {
    const pseudoField = { ...typeDefAny, name: valuePath.split('.').pop() };
    return generateEncodeFieldCoreImpl(pseudoField, schema, globalEndianness, valuePath, indent);
  }

  // Handle standalone array types - encode using the aliased array type
  if (typeDefAny.type === 'array') {
    const pseudoField = { ...typeDefAny, name: valuePath.split('.').pop() };
    return generateEncodeFieldCoreImpl(pseudoField, schema, globalEndianness, valuePath, indent);
  }

  // Check if this is a type alias
  if (isTypeAlias(typeDef)) {
    // Type alias - encode directly using the aliased type
    const aliasedType = typeDef as any;
    const pseudoField = { ...aliasedType, name: valuePath.split('.').pop() };
    return generateEncodeFieldCoreImpl(pseudoField, schema, globalEndianness, valuePath, indent);
  }

  // Composite type - always use encoder class for correctness
  // This ensures each type's encode() method handles its own skip logic,
  // especially important for types with from_after_field computed fields
  let code = "";

  // Extract field name and parent path from valuePath (e.g., "value.inner" -> field="inner", parent="value")
  const lastDot = valuePath.lastIndexOf('.');
  const fieldName = lastDot >= 0 ? valuePath.substring(lastDot + 1) : valuePath;
  const parentPath = lastDot >= 0 ? valuePath.substring(0, lastDot) : valuePath;
  const encoderVarName = `encoder_${fieldName}`;
  const encodedVarName = `encoded_${fieldName}`;

  // If context is required, extend context and pass it
  if (schemaRequiresContext(schema)) {
    // Use provided base context variable, or fallback to contextVarName, or default to 'context'
    // baseContextVar is the accumulated context (e.g., 'currentContext'), which preserves sibling array info
    const baseContextVarName = baseContextVar || contextVarName || 'context';

    // Check if we're already in an array iteration context
    // Array context already has parent in parents array, so don't extend again
    const isInArrayContext = contextVarName && contextVarName.startsWith('extendedContext_');

    let contextToPass: string;
    if (isInArrayContext) {
      // Directly use array context - it already has parent struct in parents
      contextToPass = baseContextVarName;
      code += `${indent}// Use existing array context (already has parent)\n`;
    } else {
      // Not in array - extend context with parent field
      const nestedContextVarName = `extendedContext_${fieldName}`;
      contextToPass = nestedContextVarName;
      code += `${indent}// Extend context for nested type\n`;
      code += generateNestedTypeContextExtension(fieldName, parentPath, indent, schema, baseContextVarName);
    }

    code += `${indent}const ${encoderVarName} = new ${encoderClassName(typeRef)}();\n`;
    code += `${indent}const ${encodedVarName} = ${encoderVarName}.encode(${valuePath}, ${contextToPass});\n`;
    code += `${indent}for (const byte of ${encodedVarName}) {\n`;
    code += `${indent}  this.writeUint8(byte);\n`;
    code += `${indent}}\n`;
  } else {
    // No context needed - call encode() without context parameter
    code += `${indent}const ${encoderVarName} = new ${encoderClassName(typeRef)}();\n`;
    code += `${indent}const ${encodedVarName} = ${encoderVarName}.encode(${valuePath});\n`;
    code += `${indent}for (const byte of ${encodedVarName}) {\n`;
    code += `${indent}  this.writeUint8(byte);\n`;
    code += `${indent}}\n`;
  }

  return code;
}

/**
 * Generate decoder class
 */
function generateDecoder(
  typeName: string,
  typeDef: TypeDef,
  schema: BinarySchema,
  globalEndianness: Endianness,
  globalBitOrder: string,
  addTraceLogs: boolean = false
): string {
  const fields = getTypeFields(typeDef);
  const typeDefAny = typeDef as any;
  const hasInstances = typeDefAny.instances && Array.isArray(typeDefAny.instances) && typeDefAny.instances.length > 0;

  let code = `export class ${decoderClassName(typeName)} extends SeekableBitStreamDecoder {\n`;
  code += `  constructor(input: Uint8Array | number[] | string, private context?: any) {\n`;
  code += `    const reader = createReader(input);\n`;
  code += `    super(reader, "${globalBitOrder}");\n`;
  code += `  }\n\n`;
  code += `  decode(): ${typeName}Output {\n`;
  if (addTraceLogs) {
    code += `    console.log('[TRACE] Decoding ${typeName}');\n`;
  }

  if (!hasInstances) {
    // No instance fields - return plain object
    code += `    const value: any = {};\n\n`;

    // Stateful accumulator for field_id_delta computed fields (mirrors encode).
    if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
      code += `    let __field_id_acc = 0;\n`;
    }

    for (const field of fields) {
      code += generateDecodeField(field, schema, globalEndianness, "    ", addTraceLogs);
    }

    code += `    return value;\n`;
  } else {
    // Has instance fields - return class instance with lazy getters
    code += generateDecoderWithLazyFields(typeName, fields, typeDefAny.instances, schema, globalEndianness, "    ", addTraceLogs);
  }

  code += `  }\n`;
  code += `}`;

  return code;
}

/**
 * Generate decoder body with lazy getters for position fields
 */
function generateDecoderWithLazyFields(
  typeName: string,
  fields: Field[],
  instances: any[],
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string,
  addTraceLogs: boolean = false
): string {
  let code = "";

  // Decode sequence fields first
  code += `${indent}const sequenceData: any = {};\n\n`;

  // Stateful accumulator for field_id_delta computed fields (mirrors encode).
  if (fields.some(f => (f as any).computed?.type === "field_id_delta")) {
    code += `${indent}let __field_id_acc = 0;\n`;
  }

  for (const field of fields) {
    code += generateDecodeField(field, schema, globalEndianness, indent, addTraceLogs).replace(/value\./g, "sequenceData.");
  }

  // Create class instance with lazy getters
  code += `\n${indent}// Create instance with lazy getters for position fields\n`;
  code += `${indent}// Pass root decoder (if available from context) so nested position fields can seek in full byte array\n`;
  code += `${indent}const decoder = this.context?._rootDecoder || this;\n`;
  code += `${indent}const root = this.context?._root;\n`;
  code += `${indent}const instance = new ${typeName}Instance(decoder, sequenceData, root);\n`;
  code += `${indent}return instance as ${typeName};\n`;

  return code;
}

/**
 * Generate decoding code for a single field
 */
function generateDecodeField(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string,
  addTraceLogs: boolean = false
): string {
  if (!('type' in field)) return "";

  const fieldName = field.name;

  // Add trace logging before field decode
  let code = "";
  if (addTraceLogs) {
    code += `${indent}console.log('[TRACE] Decoding field: ${fieldName}');\n`;
  }

  // generateDecodeFieldCore handles both conditional and non-conditional fields
  code += generateDecodeFieldCore(field, schema, globalEndianness, fieldName, indent, addTraceLogs);

  // Add trace logging after field decode
  if (addTraceLogs) {
    code += `${indent}console.log('[TRACE] Decoded ${fieldName}:', value.${fieldName});\n`;
  }

  return code;
}

/**
 * Generate core decoding logic for a field
 */
function generateDecodeFieldCore(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  fieldName: string,
  indent: string,
  addTraceLogs: boolean = false
): string {
  if (!('type' in field)) return "";

  // Handle conditional fields
  if (isFieldConditional(field)) {
    const condition = field.conditional!;
    const targetPath = getTargetPath(fieldName);
    const lastDotIndex = targetPath.lastIndexOf('.');
    const basePath = lastDotIndex > 0 ? targetPath.substring(0, lastDotIndex) : "value";
    const tsCondition = convertConditionalToTypeScript(condition, basePath);
    let code = `${indent}if (${tsCondition}) {\n`;
    code += generateDecodeFieldCoreImpl(field, schema, globalEndianness, fieldName, indent + "  ", addTraceLogs);
    code += `${indent}}\n`;
    return code;
  }

  return generateDecodeFieldCoreImpl(field, schema, globalEndianness, fieldName, indent, addTraceLogs);
}

/**
 * Generate core decoding logic implementation (without conditional wrapper)
 */
function generateDecodeFieldCoreImpl(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  fieldName: string,
  indent: string,
  addTraceLogs: boolean = false
): string {
  if (!('type' in field)) return "";

  const endianness = 'endianness' in field && field.endianness
    ? field.endianness
    : globalEndianness;

  // Determine target: array item variables (ending with ARRAY_ITER_SUFFIX or containing ARRAY_ITER_SUFFIX.)
  // are used directly, otherwise they're accessed as properties of 'value'
  // E.g., "shapes__iter" or "shapes__iter.vertices" should not be prefixed with "value."
  const isArrayItem = fieldName.endsWith(ARRAY_ITER_SUFFIX) || fieldName.includes(ARRAY_ITER_SUFFIX + ".");
  const target = isArrayItem ? fieldName : `value.${fieldName}`;

  // field_id_delta: read the delta off the wire, reconstruct the absolute id via
  // the struct-scoped accumulator, and expose the id as the decoded value.
  const fieldAnyDecode = field as any;
  if (fieldAnyDecode.computed?.type === "field_id_delta") {
    let readExpr: string;
    switch (field.type) {
      case "bit": readExpr = `Number(this.readBits(${fieldAnyDecode.size ?? 8}))`; break;
      case "uint8": readExpr = `this.readUint8()`; break;
      case "uint16": readExpr = `this.readUint16("${endianness}")`; break;
      case "uint32": readExpr = `this.readUint32("${endianness}")`; break;
      case "uint64": readExpr = `Number(this.readUint64("${endianness}"))`; break;
      case "varlength": {
        const encoding = ('encoding' in field ? field.encoding : 'leb128') as string;
        const methodMap: Record<string, string> = {
          'der': 'readVarlengthDER', 'leb128': 'readVarlengthLEB128', 'leb128_canonical': 'readVarlengthLEB128Canonical', 'ebml': 'readVarlengthEBML',
          'vlq': 'readVarlengthVLQ', 'zigzag': 'readVarlengthZigZag', 'leb128_signed': 'readVarlengthSLEB128',
        };
        readExpr = `this.${methodMap[encoding]}()`;
        break;
      }
      default:
        throw new Error(`Computed field '${fieldName}' (field_id_delta) has unsupported type '${field.type}'. Supported types: bit, uint8, uint16, uint32, uint64, varlength`);
    }
    let code = `${indent}const __delta_${fieldName} = ${readExpr};\n`;
    code += `${indent}${target} = __field_id_acc + __delta_${fieldName};\n`;
    code += `${indent}__field_id_acc = ${target};\n`;
    return code;
  }

  // Type references are handled outside the switch so the switch can be
  // exhaustive over the built-in keywords (see schema/field-types.ts).
  const fieldType = field.type;
  if (!isBuiltinFieldType(fieldType)) {
    return generateDecodeTypeReference(fieldType, schema, globalEndianness, fieldName, indent);
  }

  switch (fieldType) {
    case "bit":
      // Keep as bigint for > 53 bits to preserve precision (MAX_SAFE_INTEGER = 2^53 - 1)
      if (field.size > 53) {
        return `${indent}${target} = this.readBits(${field.size});\n`;
      }
      return `${indent}${target} = Number(this.readBits(${field.size}));\n`;

    case "int": {
      // Signed counterpart of `bit`: `asIntN` sign-extends the two's-complement
      // bit pattern the encoder wrote.
      const intSize = (field as any).size;
      if (intSize > 53) {
        return `${indent}${target} = BigInt.asIntN(${intSize}, this.readBits(${intSize}));\n`;
      }
      return `${indent}${target} = Number(BigInt.asIntN(${intSize}, this.readBits(${intSize})));\n`;
    }

    case "uint8":
      return `${indent}${target} = this.readUint8();\n`;

    case "bool":
      return `${indent}${target} = this.readUint8() !== 0;\n`;

    case "uint16":
      return `${indent}${target} = this.readUint16("${endianness}");\n`;

    case "uint32":
      return `${indent}${target} = this.readUint32("${endianness}");\n`;

    case "uint64":
      return `${indent}${target} = this.readUint64("${endianness}");\n`;

    case "int8":
      return `${indent}${target} = this.readInt8();\n`;

    case "int16":
      return `${indent}${target} = this.readInt16("${endianness}");\n`;

    case "int32":
      return `${indent}${target} = this.readInt32("${endianness}");\n`;

    case "int64":
      return `${indent}${target} = this.readInt64("${endianness}");\n`;

    case "varlength": {
      const encoding = 'encoding' in field ? field.encoding : 'der';
      const methodMap: Record<string, string> = {
        'der': 'readVarlengthDER',
        'leb128': 'readVarlengthLEB128',
        'leb128_canonical': 'readVarlengthLEB128Canonical',
        'ebml': 'readVarlengthEBML',
        'vlq': 'readVarlengthVLQ',
        'zigzag': 'readVarlengthZigZag',
        'leb128_signed': 'readVarlengthSLEB128'
      };
      const method = methodMap[encoding as string];
      return `${indent}${target} = this.${method}();\n`;
    }

    case "float32":
      return `${indent}${target} = this.readFloat32("${endianness}");\n`;

    case "float64":
      return `${indent}${target} = this.readFloat64("${endianness}");\n`;

    case "array":
      return generateDecodeArray(field, schema, globalEndianness, fieldName, indent, addTraceLogs, getTargetPath, generateDecodeFieldCore);

    case "bytes":
      // Delegate to array decoding with implicit uint8 items
      return generateDecodeArray({ ...field, type: "array", items: { type: "uint8" } }, schema, globalEndianness, fieldName, indent, addTraceLogs, getTargetPath, generateDecodeFieldCore);

    case "string":
      return generateDecodeString(field, globalEndianness, fieldName, indent, addTraceLogs, getTargetPath);

    case "bitfield":
      return generateDecodeBitfield(field, fieldName, indent, getTargetPath);

    case "discriminated_union":
      return generateDecodeDiscriminatedUnion(field, schema, globalEndianness, fieldName, indent, addTraceLogs);

    case "choice":
      return generateDecodeChoice(field, schema, globalEndianness, fieldName, indent, addTraceLogs);

    case "back_reference":
      return generateDecodeBackReference(field, schema, globalEndianness, fieldName, indent, getTargetPath, generateDecodeTypeReference);

    case "optional":
      return generateDecodeOptional(field, schema, globalEndianness, fieldName, indent);

    case "compressed":
      return generateDecodeCompressed(field, schema, globalEndianness, getTargetPath(fieldName), indent);

    case "padding": {
      // Alignment padding: skip bytes to align to the specified boundary
      const alignTo = (field as any).align_to;
      let code = "";
      code += `${indent}// Skip alignment padding to ${alignTo}-byte boundary\n`;
      code += `${indent}{\n`;
      code += `${indent}  const currentPos = this.byteOffset;\n`;
      code += `${indent}  const paddingBytes = (${alignTo} - (currentPos % ${alignTo})) % ${alignTo};\n`;
      code += `${indent}  this.byteOffset += paddingBytes;\n`;
      code += `${indent}}\n`;
      return code;
    }

    default:
      // Exhaustive: a new BUILTIN_FIELD_TYPES entry breaks the build here
      // rather than silently taking the type-reference path.
      return assertNever(fieldType, "TypeScript field decoding");
  }
}

/**
 * Generate decoding for discriminated union
 */
function generateDecodeDiscriminatedUnion(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  fieldName: string,
  indent: string,
  addTraceLogs: boolean = false
): string {
  const target = getTargetPath(fieldName);
  let code = "";

  if (addTraceLogs) {
    code += `${indent}console.log('[TRACE] Decoding discriminated union field ${fieldName}');\n`;
  }

  const discriminator = field.discriminator || {};
  const variants = field.variants || [];
  const byteBudget = field.byte_budget;

  // Helper to generate variant decode code for a single variant
  function generateVariantDecode(
    variant: any,
    resultVar: string,
    vi: string // inner indent
  ): string {
    let c = "";
    const variantTypeDef = schema.types[variant.type];
    const isBackReference = variantTypeDef && (variantTypeDef as any).type === "back_reference";
    const baseObject = getOwnerObjectPath(target);

    if (byteBudget) {
      // byte_budget mode: decode from the slice, which is already consumed
      c += `${vi}const decoder = new ${decoderClassName(variant.type)}(_budgetSlice, ${baseObject});\n`;
      c += `${vi}decoder.adoptUsage(this);\n`;
      c += `${vi}const ${resultVar} = decoder.decode();\n`;
    } else if (isBackReference) {
      // Back-reference variant: pass full bytes (may seek to earlier offsets)
      c += `${vi}const decoder = new ${decoderClassName(variant.type)}(this.inputBytes, ${baseObject});\n`;
      c += `${vi}decoder.byteOffset = this.byteOffset;\n`;
      c += `${vi}decoder.adoptUsage(this);\n`;
      c += `${vi}const ${resultVar} = decoder.decode();\n`;
      c += `${vi}this.byteOffset = decoder.byteOffset;\n`;
    } else {
      // Non-reference variant: pass sliced bytes (standard pattern)
      c += `${vi}const decoder = new ${decoderClassName(variant.type)}(this.bytes.slice(this.byteOffset), ${baseObject});\n`;
      c += `${vi}decoder.adoptUsage(this);\n`;
      c += `${vi}const ${resultVar} = decoder.decode();\n`;
      c += `${vi}this.byteOffset += decoder.byteOffset;\n`;
    }
    c += `${vi}this.adoptUsage(decoder);\n`;
    c += `${vi}${target} = { type: '${variant.type}', value: ${resultVar} };\n`;
    return c;
  }

  // With a byte_budget the variant is decoded from exactly that many bytes,
  // consumed whether or not it uses them all.
  const readBudget = byteBudget
    ? `${indent}const _budgetSlice = this.readBytesSlice(Number(${getOwnerObjectPath(target)}.${byteBudget.field}));\n`
    : "";

  // Determine how to read discriminator
  if (discriminator.peek) {
    // Peek-based discriminator (DNS compression pattern)
    const peekType = discriminator.peek;
    const endianness = discriminator.endianness || globalEndianness;
    const endiannessArg = peekType !== "uint8" ? `'${endianness}'` : "";

    // Peek discriminator value
    code += `${indent}const discriminator = this.peek${capitalize(peekType)}(${endiannessArg});\n`;
    code += readBudget;

    // Generate if-else chain for each variant
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i];

      if (variant.when) {
        const condition = variant.when.replace(/\bvalue\b/g, 'discriminator');
        const ifKeyword = i === 0 ? "if" : "else if";

        code += `${indent}${ifKeyword} (${condition}) {\n`;
        code += generateVariantDecode(variant, "decodedValue", indent + "  ");
        code += `${indent}}`;
        if (i < variants.length - 1) {
          code += "\n";
        }
      } else {
        // Fallback variant (no 'when' condition)
        code += ` else {\n`;
        code += generateVariantDecode(variant, "decodedValue", indent + "  ");
        code += `${indent}}\n`;
        return code;
      }
    }

    // No fallback - throw error for unknown discriminator
    code += ` else {\n`;
    code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown discriminator: 0x\${discriminator.toString(16)}\`);\n`;
    code += `${indent}}\n`;

  } else if (discriminator.field) {
    // Field-based discriminator (SuperChat pattern)
    const discriminatorField = discriminator.field;

    const baseObject = getOwnerObjectPath(target);
    const discriminatorRef = `${baseObject}.${discriminatorField}`;
    code += readBudget;

    // Generate if-else chain for each variant using previously read field
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i];

      if (variant.when) {
        const condition = variant.when.replace(/\bvalue\b/g, discriminatorRef);
        const ifKeyword = i === 0 ? "if" : "else if";

        code += `${indent}${ifKeyword} (${condition}) {\n`;
        code += generateVariantDecode(variant, "payload", indent + "  ");
        code += `${indent}}`;
        if (i < variants.length - 1) {
          code += "\n";
        }
      } else {
        // Fallback variant
        code += ` else {\n`;
        code += generateVariantDecode(variant, "payload", indent + "  ");
        code += `${indent}}\n`;
        return code;
      }
    }

    // No fallback - throw error for unknown discriminator
    code += ` else {\n`;
    code += `${indent}  throw new BinSchemaError(ErrorCode.INVALID_VARIANT, \`Unknown discriminator value: \${${discriminatorRef}}\`);\n`;
    code += `${indent}}\n`;
  }

  return code;
}

/**
 * Generate inline decoding for discriminated union within array loop
 */
function generateDecodeDiscriminatedUnionInline(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  indent: string,
  arrayName: string
): string {
  let code = "";

  const discriminator = field.discriminator || {};
  const variants = field.variants || [];

  // Determine how to read discriminator
  if (discriminator.peek) {
    // Peek-based discriminator
    const peekType = discriminator.peek;
    const endianness = discriminator.endianness || globalEndianness;
    const endiannessArg = peekType !== "uint8" ? `'${endianness}'` : "";

    code += `${indent}const discriminator = this.peek${capitalize(peekType)}(${endiannessArg});\n`;

    // Generate if-else chain for each variant
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i];

      if (variant.when) {
        const condition = variant.when.replace(/\bvalue\b/g, 'discriminator');
        const ifKeyword = i === 0 ? "if" : "else if";

        code += `${indent}${ifKeyword} (${condition}) {\n`;
        const variantTypeDef = schema.types[variant.type];
        const isBackReference = variantTypeDef && (variantTypeDef as any).type === "back_reference";

        if (isBackReference) {
          code += `${indent}  const decoder = new ${decoderClassName(variant.type)}(this.inputBytes, value);\n`;
          code += `${indent}  decoder.byteOffset = this.byteOffset;\n`;
          code += `${indent}  decoder.adoptUsage(this);\n`;
          code += `${indent}  const decodedValue = decoder.decode();\n`;
          code += `${indent}  this.adoptUsage(decoder);\n`;
          code += `${indent}  this.byteOffset = decoder.byteOffset;\n`;
        } else {
          code += `${indent}  const decoder = new ${decoderClassName(variant.type)}(this.bytes.slice(this.byteOffset), value);\n`;
          code += `${indent}  decoder.adoptUsage(this);\n`;
          code += `${indent}  const decodedValue = decoder.decode();\n`;
          code += `${indent}  this.adoptUsage(decoder);\n`;
          code += `${indent}  this.byteOffset += decoder.byteOffset;\n`;
        }
        code += `${indent}  ${arrayName}.push({ type: '${variant.type}', value: decodedValue });\n`;
        code += `${indent}}`;
        if (i < variants.length - 1) {
          code += "\n";
        }
      } else {
        // Fallback variant
        code += ` else {\n`;
        const variantTypeDef = schema.types[variant.type];
        const isBackReference = variantTypeDef && (variantTypeDef as any).type === "back_reference";

        if (isBackReference) {
          code += `${indent}  const decoder = new ${decoderClassName(variant.type)}(this.inputBytes, value);\n`;
          code += `${indent}  decoder.byteOffset = this.byteOffset;\n`;
          code += `${indent}  decoder.adoptUsage(this);\n`;
          code += `${indent}  const decodedValue = decoder.decode();\n`;
          code += `${indent}  this.adoptUsage(decoder);\n`;
          code += `${indent}  this.byteOffset = decoder.byteOffset;\n`;
        } else {
          code += `${indent}  const decoder = new ${decoderClassName(variant.type)}(this.bytes.slice(this.byteOffset), value);\n`;
          code += `${indent}  decoder.adoptUsage(this);\n`;
          code += `${indent}  const decodedValue = decoder.decode();\n`;
          code += `${indent}  this.adoptUsage(decoder);\n`;
          code += `${indent}  this.byteOffset += decoder.byteOffset;\n`;
        }
        code += `${indent}  ${arrayName}.push({ type: '${variant.type}', value: decodedValue });\n`;
        code += `${indent}}\n`;
      }
    }
  } else {
    // Field-based discriminator
    code += `${indent}throw new Error('Field-based discriminator not yet supported in inline discriminated unions');\n`;
  }

  return code;
}

/**
 * Generate decoding for optional field
 */
function generateDecodeOptional(
  field: any,
  schema: BinarySchema,
  globalEndianness: Endianness,
  fieldName: string,
  indent: string
): string {
  const valueType = field.value_type;
  const presenceType = field.presence_type || "uint8";

  let code = "";

  // Read presence flag
  const presentVar = `${fieldName.replace(/\./g, "_")}_present`;
  code += `${indent}const ${presentVar} = `;

  if (presenceType === "uint8") {
    code += `this.readUint8();\n`;
  } else if (presenceType === "bit") {
    code += `Number(this.readBits(1));\n`;
  }

  // Only set field if present (omit if not present)
  code += `${indent}if (${presentVar} !== 0) {\n`;

  // Create synthetic field for value type
  // If value_type is an inline object, spread it; otherwise use it as a type reference
  const syntheticField: any = typeof valueType === "object"
    ? { name: fieldName, ...valueType }
    : { type: valueType, name: fieldName };

  // Preserve endianness if specified
  if (field.endianness) {
    syntheticField.endianness = field.endianness;
  }

  code += generateDecodeFieldCoreImpl(syntheticField, schema, globalEndianness, fieldName, indent + "  ");
  code += `${indent}}\n`;

  return code;
}


/**
 * Generate decoding for array field
 */

/**
 * Get the target path for a field (handles array item variables)
 */
function getTargetPath(fieldName: string): string {
  // Array item variables (ending with ARRAY_ITER_SUFFIX or containing ARRAY_ITER_SUFFIX.) should not be prefixed with 'value.'
  const isArrayItem = fieldName.endsWith(ARRAY_ITER_SUFFIX) || fieldName.includes(ARRAY_ITER_SUFFIX + ".");
  return isArrayItem ? fieldName : `value.${fieldName}`;
}

/**
 * The object that OWNS the field at `target`: the target path with its final
 * segment removed (e.g. `value.key.body` -> `value.key`, `value.body` -> `value`,
 * `arr__iter.key.body` -> `arr__iter.key`).
 *
 * For an inlined discriminated_union / choice, the sibling-field discriminator
 * (`tag`), a `byte_budget` length field, and the `../` parent context all live on
 * this same owning object — they are siblings of the union field itself. Taking
 * only the FIRST path segment (the old behaviour) collapsed `value.key.body` to
 * `value`, so a union inlined as a named struct field branched on `value.tag`
 * (undefined) while reading the tag into `value.key.tag`. It happened to work for
 * top-level fields and direct array elements only because there the owner path
 * equals the first segment by coincidence. See BUG-nested-union-named-field-ts.md.
 */
function getOwnerObjectPath(target: string): string {
  const lastDot = target.lastIndexOf(".");
  return lastDot === -1 ? "value" : target.slice(0, lastDot);
}

/**
 * Generate decoding for a value directly to a target path (for Optional<T> value fields)
 * This bypasses getTargetPath to avoid double-prefixing with "value."
 */
function generateDecodeValueField(
  field: Field,
  schema: BinarySchema,
  globalEndianness: Endianness,
  targetPath: string,
  indent: string
): string {
  const fieldType = field.type;

  switch (fieldType) {
    case "uint8":
      return `${indent}${targetPath} = this.readUint8();\n`;
    case "bool":
      return `${indent}${targetPath} = this.readUint8() !== 0;\n`;
    case "uint16":
      return `${indent}${targetPath} = this.readUint16("${globalEndianness}");\n`;
    case "uint32":
      return `${indent}${targetPath} = this.readUint32("${globalEndianness}");\n`;
    case "uint64":
      return `${indent}${targetPath} = this.readUint64("${globalEndianness}");\n`;
    case "int8":
      return `${indent}${targetPath} = this.readInt8();\n`;
    case "int16":
      return `${indent}${targetPath} = this.readInt16("${globalEndianness}");\n`;
    case "int32":
      return `${indent}${targetPath} = this.readInt32("${globalEndianness}");\n`;
    case "int64":
      return `${indent}${targetPath} = this.readInt64("${globalEndianness}");\n`;
    case "float32":
      return `${indent}${targetPath} = this.readFloat32("${globalEndianness}");\n`;
    case "float64":
      return `${indent}${targetPath} = this.readFloat64("${globalEndianness}");\n`;
    default:
      // For complex types, we need to decode into the target
      // Extract just the field name from the target path (e.g., "value.maybe_id" -> "maybe_id")
      const fieldName = targetPath.replace(/^value\./, '');
      return generateDecodeFieldCoreImpl(field, schema, globalEndianness, fieldName, indent);
  }
}

/**
 * Calculate the size in bytes of an item type
 * Used for length_prefixed_items arrays
 */


/**
 * Generate decoding for bitfield
 */

/**
 * Generate decoding for type reference
 */
function generateDecodeTypeReference(
  typeRef: string | undefined,
  schema: BinarySchema,
  globalEndianness: Endianness,
  fieldName: string,
  indent: string
): string {
  const target = getTargetPath(fieldName);

  // Handle undefined/null type references
  if (!typeRef) {
    throw new Error(`generateDecodeTypeReference called with undefined typeRef for ${fieldName}`);
  }

  // Check if this is a generic type instantiation (e.g., Optional<uint64>)
  const genericMatch = typeRef.match(/^(\w+)<(.+)>$/);
  if (genericMatch) {
    const [, genericType, typeArg] = genericMatch;
    const templateDef = schema.types[`${genericType}<T>`] as TypeDef | undefined;

    if (templateDef) {
      // For generic types, inline expand by replacing T with the type argument
      const templateFields = getTypeFields(templateDef);
      let code = `${indent}${target} = {};\n`;
      for (const field of templateFields) {
        // Replace T with the actual type
        const expandedField = JSON.parse(
          JSON.stringify(field).replace(/"T"/g, `"${typeArg}"`)
        );
        const subFieldCode = generateDecodeFieldCore(
          expandedField,
          schema,
          globalEndianness,
          `${fieldName}.${expandedField.name}`,
          indent
        );
        code += subFieldCode;
      }
      return code;
    }
  }

  // Regular type reference (not generic)
  const typeDef = schema.types[typeRef] as TypeDef | undefined;
  if (!typeDef) {
    throw new Error(`Unknown type '${typeRef}' - not found in schema.types and not a built-in primitive`);
  }

  const typeDefAny = typeDef as any;

  // Handle enum types - read repr value and validate
  if (isEnumType(typeDef)) {
    const reverseMapName = `${typeRef}_fromValue`;
    let code = '';
    let readExpr: string;
    switch (typeDefAny.repr) {
      case "uint8":
        readExpr = `this.readUint8()`;
        break;
      case "uint16":
        readExpr = `this.readUint16("${globalEndianness}")`;
        break;
      case "uint32":
        readExpr = `this.readUint32("${globalEndianness}")`;
        break;
      default:
        throw new Error(`Unsupported enum repr: ${typeDefAny.repr}`);
    }
    code += `${indent}{\n`;
    code += `${indent}  const rawValue = ${readExpr};\n`;
    code += `${indent}  const enumValue = ${reverseMapName}.get(rawValue);\n`;
    code += `${indent}  if (enumValue === undefined) {\n`;
    code += `${indent}    throw new Error(\`Invalid ${typeRef} value: \${rawValue}\`);\n`;
    code += `${indent}  }\n`;
    code += `${indent}  ${target} = enumValue;\n`;
    code += `${indent}}\n`;
    return code;
  }

  // Handle standalone string types - decode using the aliased string type
  if (typeDefAny.type === 'string') {
    const pseudoField = { ...typeDefAny, name: fieldName.split('.').pop() };
    return generateDecodeFieldCoreImpl(pseudoField, schema, globalEndianness, fieldName, indent);
  }

  // Handle standalone array types - decode using the aliased array type
  if (typeDefAny.type === 'array') {
    const pseudoField = { ...typeDefAny, name: fieldName.split('.').pop() };
    return generateDecodeFieldCoreImpl(pseudoField, schema, globalEndianness, fieldName, indent);
  }

  // Check if this is a type alias
  if (isTypeAlias(typeDef)) {
    // Type alias - decode directly using the aliased type
    const aliasedType = typeDef as any;
    const pseudoField = { ...aliasedType, name: fieldName.split('.').pop() };
    return generateDecodeFieldCoreImpl(pseudoField, schema, globalEndianness, fieldName, indent);
  }

  // Check if type has instance fields (position-based lazy loading)
  const hasInstanceFields = typeDefAny.instances && Array.isArray(typeDefAny.instances) && typeDefAny.instances.length > 0;

  if (hasInstanceFields) {
    // Type has instance fields - must use standalone decoder to create instance with lazy getters
    // Cannot inline decode because we need the wrapper class
    const decoderClass = `${decoderClassName(typeRef)}`;
    let code = "";

    // Read all sequence fields to pass to decoder
    const sequenceFields = getTypeFields(typeDef);
    const isArrayItem = fieldName.endsWith(ARRAY_ITER_SUFFIX) || fieldName.includes(ARRAY_ITER_SUFFIX + ".");

    // Create a temporary variable for the decoded data
    const tempVar = fieldName.replace(/\./g, "_") + "_data";
    code += `${indent}const ${tempVar}: any = {};\n`;

    // Decode all sequence fields into temp variable
    for (const field of sequenceFields) {
      const subFieldCode = generateDecodeFieldCore(
        field,
        schema,
        globalEndianness,
        field.name,
        indent
      );
      // Replace target path to use tempVar instead of value
      const modifiedCode = subFieldCode.replace(
        new RegExp(`value\\.${field.name}`, 'g'),
        `${tempVar}.${field.name}`
      );
      code += modifiedCode;
    }

    // Create instance using decoded data
    // Pass the root decoder (with full bytes) so position fields can seek correctly
    const rootDecoderExpr = "this.context?._rootDecoder || this";
    code += `${indent}${target} = new ${typeRef}Instance(${rootDecoderExpr}, ${tempVar}, this.context?._root || this as any);\n`;

    return code;
  }

  // Composite type without instance fields - safe to inline decode
  const fields = getTypeFields(typeDef);
  let code = `${indent}${target} = {};\n`;
  for (const field of fields) {
    const subFieldCode = generateDecodeFieldCore(
      field,
      schema,
      globalEndianness,
      `${fieldName}.${field.name}`,
      indent
    );
    code += subFieldCode;
  }

  return code;
}
