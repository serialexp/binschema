// ABOUTME: Names, types and literals of generated Rust code
// ABOUTME: Shared by the parts of the Rust generator

/**
 * Maps a primitive type name to Rust type
 */
export function mapPrimitiveToRustType(typeName: string): string {
  switch (typeName) {
    case "uint8": return "u8";
    case "uint16": return "u16";
    case "uint32": return "u32";
    case "uint64": return "u64";
    case "int8": return "i8";
    case "int16": return "i16";
    case "int32": return "i32";
    case "int64": return "i64";
    case "float32": return "f32";
    case "float64": return "f64";
    case "bool": return "bool";
    case "bytes": return "Vec<u8>";
    case "string": return "std::string::String";
    default: return toRustTypeName(typeName);
  }
}

/** A Rust string literal. JSON's \b, \f and \uXXXX escapes do not exist in Rust. */
export function rustStringLiteral(value: string): string {
  return `"${value.replace(/["\\\u0000-\u001f\u007f]/g, (c) =>
    c === '"' || c === "\\" ? `\\${c}` : `\\u{${c.charCodeAt(0).toString(16)}}`)}"`;
}

/** The items of a const array as a list of typed Rust literals. */
export function rustConstItems(field: any): string {
  const itemType = mapPrimitiveToRustType(field.items.type);
  return field.const.map((item: number) => `${item}${itemType}`).join(", ");
}

// Rust reserved keywords that need r# prefix
const RUST_KEYWORDS = new Set([
  'as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern',
  'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
  'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct',
  'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while',
  'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final',
  'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try'
]);

// Path keywords, which Rust does not accept as raw identifiers
const RUST_PATH_KEYWORDS = new Set(['self', 'super', 'crate']);

/** Make a snake_case name usable as a Rust identifier. */
function escapeRustIdent(name: string): string {
  if (RUST_PATH_KEYWORDS.has(name)) return `${name}_`;
  return RUST_KEYWORDS.has(name) ? `r#${name}` : name;
}

/**
 * Converts a field name to Rust field name (snake_case)
 */
export function toRustFieldName(name: string | undefined): string {
  if (!name) {
    return "_unnamed";
  }

  // Handle _root references (e.g., "_root.end_of_central_dir.total_entries")
  if (name.startsWith('_root.')) {
    // For now, Rust generator doesn't support context/root references
    // This is a complex feature that requires passing context through decoders
    throw new Error(`Rust generator does not yet support _root references: ${name}. ` +
      `This requires context threading which is not implemented.`);
  }

  // Handle dotted references (e.g., "header.body_length" or "flags.count")
  // For parent struct field references, convert to Rust field access
  // Note: Bitfield sub-field references (e.g., "flags.count" where flags is a bitfield)
  // will produce invalid Rust code and fail at compile time - this is a known limitation
  if (name.includes('.')) {
    const parts = name.split('.');
    const rustParts = parts.map(part => {
      let result = part
        .replace(/([A-Z])/g, '_$1')
        .toLowerCase()
        .replace(/^_/, '');
      return escapeRustIdent(result);
    });
    return rustParts.join('.');
  }

  // Already snake_case in schema, just ensure valid Rust identifier
  // Handle camelCase to snake_case conversion if needed
  let result = name
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/^_/, '');

  return escapeRustIdent(result);
}

/**
 * Name of the local variable that holds a field while its struct is decoded. For a
 * dotted path, only the leading field is a local; the rest are struct fields.
 *
 * Generated code never ends a variable of its own in an underscore, so a field called
 * `decoder`, `length` or `ctx` cannot shadow one, nor be shadowed by one.
 */
export function toRustLocalName(name: string | undefined): string {
  const [head, ...rest] = toRustFieldName(name).split(".");
  return [`${head.replace(/^r#/, "")}_`, ...rest].join(".");
}

/**
 * Converts a type name to Rust type name (PascalCase)
 */
export function toRustTypeName(name: string): string {
  const pascal = toPascalCase(name);
  return TAKEN_TYPE_NAMES.has(pascal) ? `${pascal}_` : pascal;
}

function toPascalCase(name: string): string {
  return (name ?? "")
    .split('_')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/**
 * Names that generated code uses without a path: the standard prelude, whose traits
 * have to be in scope for their methods, and what the file imports. A schema type
 * with one of these names would hide it, so that type gets a `_` behind its name.
 * `String` is not among them: generated code writes `std::string::String`.
 */
export const TAKEN_TYPE_NAMES = new Set([
  "Self",
  "Send", "Sync", "Sized", "Copy", "Unpin", "Drop", "Fn", "FnMut", "FnOnce",
  "Box", "ToOwned", "Clone", "PartialEq", "PartialOrd", "Eq", "Ord",
  "AsRef", "AsMut", "Into", "From", "TryFrom", "TryInto", "Default",
  "Iterator", "Extend", "IntoIterator", "DoubleEndedIterator", "ExactSizeIterator", "FromIterator",
  "Option", "Some", "None", "Result", "Ok", "Err", "ToString", "Vec",
  "BitStreamEncoder", "BitStreamDecoder", "Endianness", "BitOrder", "BinSchemaError",
  "EncodeContext", "FieldValue", "HashMap",
]);

/**
 * Maps endianness string to Rust enum variant
 */
export function mapEndianness(endianness: string): string {
  if (endianness === "little_endian") {
    return "LittleEndian";
  }
  return "BigEndian";
}

/**
 * Maps bit order string to Rust enum variant
 */
export function mapBitOrder(bitOrder: string): string {
  if (bitOrder === "lsb_first") {
    return "LsbFirst";
  }
  return "MsbFirst";
}

/**
 * Compute the inline enum name from parent type + field name.
 * E.g., parentType="FloorEntry", fieldName="data" → "FloorEntryData"
 */
export function inlineEnumName(parentTypeName: string, fieldName: string): string {
  return toRustTypeName(`${toPascalCase(parentTypeName)}${toPascalCase(fieldName)}`);
}
