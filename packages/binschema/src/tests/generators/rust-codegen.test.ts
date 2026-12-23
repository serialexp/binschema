// ABOUTME: Tests for the Rust code generator
// ABOUTME: Verifies that generated Rust code has correct syntax and structure

import { generateRust } from "../../generators/rust.js";
import type { BinarySchema } from "../../schema/binary-schema.js";

interface TestCheck {
  description: string;
  passed: boolean;
  message?: string;
}

export function runRustGeneratorTests(): { passed: number; failed: number; checks: TestCheck[] } {
  let passed = 0;
  let failed = 0;
  const checks: TestCheck[] = [];

  // Test 1: Simple struct with primitives
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        SimpleStruct: {
          sequence: [
            { name: "id", type: "uint8" },
            { name: "value", type: "uint32" },
          ]
        }
      }
    };

    const result = generateRust(schema, "SimpleStruct");

    const hasStruct = result.code.includes("pub struct SimpleStruct");
    const hasEncodeMethod = result.code.includes("pub fn encode(&self)");
    const hasDecodeMethod = result.code.includes("pub fn decode(bytes: &[u8])");
    const hasFields = result.code.includes("pub id: u8") && result.code.includes("pub value: u32");

    if (hasStruct && hasEncodeMethod && hasDecodeMethod && hasFields) {
      passed++;
      checks.push({ description: "Simple struct with primitives", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Simple struct with primitives",
        passed: false,
        message: `Missing expected content: struct=${hasStruct}, encode=${hasEncodeMethod}, decode=${hasDecodeMethod}, fields=${hasFields}`
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Simple struct with primitives",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Test 2: Nested struct
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        Header: {
          sequence: [
            { name: "magic", type: "uint32" },
          ]
        },
        File: {
          sequence: [
            { name: "header", type: "Header" },
            { name: "size", type: "uint32" },
          ]
        }
      }
    };

    const result = generateRust(schema, "File");

    const hasHeaderStruct = result.code.includes("pub struct Header");
    const hasFileStruct = result.code.includes("pub struct File");
    const hasNestedField = result.code.includes("pub header: Header");
    const callsNestedEncode = result.code.includes("self.header.encode_into(encoder)");
    const callsNestedDecode = result.code.includes("Header::decode_with_decoder(decoder)");

    if (hasHeaderStruct && hasFileStruct && hasNestedField && callsNestedEncode && callsNestedDecode) {
      passed++;
      checks.push({ description: "Nested struct generation", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Nested struct generation",
        passed: false,
        message: `Missing content: Header=${hasHeaderStruct}, File=${hasFileStruct}, field=${hasNestedField}, encode=${callsNestedEncode}, decode=${callsNestedDecode}`
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Nested struct generation",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Test 3: Bit fields
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian", bit_order: "msb_first" },
      types: {
        Flags: {
          sequence: [
            { name: "reserved", type: "bit", size: 4 },
            { name: "enabled", type: "bit", size: 1 },
            { name: "mode", type: "bit", size: 3 },
          ]
        }
      }
    };

    const result = generateRust(schema, "Flags");

    const hasBitWrite = result.code.includes("encoder.write_bits(");
    const hasBitRead = result.code.includes("decoder.read_bits(");
    const hasCorrectSizes = result.code.includes("write_bits(self.reserved as u64, 4)") &&
                            result.code.includes("write_bits(self.enabled as u64, 1)") &&
                            result.code.includes("write_bits(self.mode as u64, 3)");

    if (hasBitWrite && hasBitRead && hasCorrectSizes) {
      passed++;
      checks.push({ description: "Bit field generation", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Bit field generation",
        passed: false,
        message: `Missing bit operations: write=${hasBitWrite}, read=${hasBitRead}, sizes=${hasCorrectSizes}`
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Bit field generation",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Test 4: Fixed array
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        MagicHeader: {
          sequence: [
            { name: "magic", type: "array", kind: "fixed", length: 4, items: { type: "uint8" } },
          ]
        }
      }
    };

    const result = generateRust(schema, "MagicHeader");

    const hasVecType = result.code.includes("pub magic: Vec<u8>");
    const hasBulkEncode = result.code.includes("encoder.write_slice(&self.magic);");
    const hasBulkDecode = result.code.includes("let magic_ = decoder.read_bytes_vec(4)?;");

    if (hasVecType && hasBulkEncode && hasBulkDecode) {
      passed++;
      checks.push({ description: "Fixed array generation", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Fixed array generation",
        passed: false,
        message: `Missing array handling: vec=${hasVecType}, bulkEncode=${hasBulkEncode}, bulkDecode=${hasBulkDecode}`
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Fixed array generation",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Test 5: Length-prefixed string
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        Message: {
          sequence: [
            { name: "text", type: "string", kind: "length_prefixed", length_type: "uint8" },
          ]
        }
      }
    };

    const result = generateRust(schema, "Message");

    const hasStringType = result.code.includes("pub text: std::string::String");
    const writesLength = result.code.includes("encoder.write_length(self.text.len() as u64, 1,");
    const readsLength = result.code.includes("let length = decoder.read_byte()? as usize");
    const handlesUtf8 = result.code.includes("decoder.read_text(length, binschema_runtime::TextEncoding::Utf8)?");

    if (hasStringType && writesLength && readsLength && handlesUtf8) {
      passed++;
      checks.push({ description: "Length-prefixed string generation", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Length-prefixed string generation",
        passed: false,
        message: `Missing string handling: type=${hasStringType}, writeLen=${writesLength}, readLen=${readsLength}, utf8=${handlesUtf8}`
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Length-prefixed string generation",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Test 6: Little endian
  try {
    const schema: BinarySchema = {
      config: { endianness: "little_endian" },
      types: {
        LittleEndianStruct: {
          sequence: [
            { name: "value", type: "uint32" },
          ]
        }
      }
    };

    const result = generateRust(schema, "LittleEndianStruct");

    // Rust generator uses _le/_be method suffixes instead of Endianness:: enum
    const usesLittleEndian = result.code.includes("_le(");

    if (usesLittleEndian) {
      passed++;
      checks.push({ description: "Little endian support", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Little endian support",
        passed: false,
        message: "Expected Endianness::LittleEndian in generated code"
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Little endian support",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Test 7: Field-level endianness override
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        MixedEndian: {
          sequence: [
            { name: "big_value", type: "uint16" },
            { name: "little_value", type: "uint16", endianness: "little_endian" },
          ]
        }
      }
    };

    const result = generateRust(schema, "MixedEndian");

    // Rust generator uses _be/_le method suffixes instead of Endianness:: enum
    const hasBigEndian = result.code.includes("_be(");
    const hasLittleEndian = result.code.includes("_le(");

    if (hasBigEndian && hasLittleEndian) {
      passed++;
      checks.push({ description: "Field-level endianness override", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Field-level endianness override",
        passed: false,
        message: `Missing endianness: big=${hasBigEndian}, little=${hasLittleEndian}`
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Field-level endianness override",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Test 8: All primitive types
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        AllPrimitives: {
          sequence: [
            { name: "u8_val", type: "uint8" },
            { name: "u16_val", type: "uint16" },
            { name: "u32_val", type: "uint32" },
            { name: "u64_val", type: "uint64" },
            { name: "i8_val", type: "int8" },
            { name: "i16_val", type: "int16" },
            { name: "i32_val", type: "int32" },
            { name: "i64_val", type: "int64" },
            { name: "f32_val", type: "float32" },
            { name: "f64_val", type: "float64" },
          ]
        }
      }
    };

    const result = generateRust(schema, "AllPrimitives");

    const hasAllTypes =
      result.code.includes("pub u8_val: u8") &&
      result.code.includes("pub u16_val: u16") &&
      result.code.includes("pub u32_val: u32") &&
      result.code.includes("pub u64_val: u64") &&
      result.code.includes("pub i8_val: i8") &&
      result.code.includes("pub i16_val: i16") &&
      result.code.includes("pub i32_val: i32") &&
      result.code.includes("pub i64_val: i64") &&
      result.code.includes("pub f32_val: f32") &&
      result.code.includes("pub f64_val: f64");

    if (hasAllTypes) {
      passed++;
      checks.push({ description: "All primitive types", passed: true });
    } else {
      failed++;
      checks.push({
        description: "All primitive types",
        passed: false,
        message: "Not all primitive type mappings are correct"
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "All primitive types",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Test 9: eof_terminated array
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        Envelope: {
          sequence: [
            { name: "header", type: "uint8" },
            { name: "data", type: "array", kind: "eof_terminated", items: { type: "uint8" } } as any,
          ]
        }
      }
    };

    const result = generateRust(schema, "Envelope");

    const hasWhileLoop = result.code.includes("while decoder.position() < decoder.bytes_len()");
    const hasVecDecl = result.code.includes("let mut data_: Vec<u8> = Vec::new()");
    const hasNoLengthPrefix = !result.code.includes("encoder.write_length(");

    if (hasWhileLoop && hasVecDecl && hasNoLengthPrefix) {
      passed++;
      checks.push({ description: "eof_terminated array generation", passed: true });
    } else {
      failed++;
      checks.push({
        description: "eof_terminated array generation",
        passed: false,
        message: `Missing content: whileLoop=${hasWhileLoop}, vecDecl=${hasVecDecl}, noLengthPrefix=${hasNoLengthPrefix}`
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "eof_terminated array generation",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Test 10: Discriminated union (peek-based) generates enum with encode/decode
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        TypeA: {
          sequence: [
            { name: "tag", type: "uint8", const: 0x01 } as any,
            { name: "value", type: "uint16" },
          ]
        },
        TypeB: {
          sequence: [
            { name: "tag", type: "uint8", const: 0x02 } as any,
            { name: "value", type: "uint32" },
          ]
        },
        MyUnion: {
          type: "discriminated_union",
          discriminator: { peek: "uint8" },
          variants: [
            { type: "TypeA", when: "value == 0x01" },
            { type: "TypeB", when: "value == 0x02" },
          ]
        } as any
      }
    };

    const result = generateRust(schema, "MyUnion");

    const hasEnum = result.code.includes("pub enum MyUnion");
    const hasEncode = result.code.includes("pub fn encode(&self)");
    const hasDecode = result.code.includes("pub fn decode(bytes: &[u8])");
    const hasDecodeBody = result.code.includes("peek_uint8") || result.code.includes("read_uint8");
    const hasVariantA = result.code.includes("MyUnion::TypeA");
    const hasVariantB = result.code.includes("MyUnion::TypeB");

    if (hasEnum && hasEncode && hasDecode && hasDecodeBody && hasVariantA && hasVariantB) {
      passed++;
      checks.push({ description: "Discriminated union (peek-based) generation", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Discriminated union (peek-based) generation",
        passed: false,
        message: `Missing: enum=${hasEnum}, encode=${hasEncode}, decode=${hasDecode}, body=${hasDecodeBody}, varA=${hasVariantA}, varB=${hasVariantB}`
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Discriminated union (peek-based) generation",
      passed: false,
      message: `Exception: ${error.message}`
    });
  }

  // Regression: a union variant with a context-consuming nested struct must
  // generate a context-bearing encoder before an arm refers to `ctx`.
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        Payload: { sequence: [{ name: "bytes", type: "bytes", kind: "fixed", length: 32 }] } as any,
        Header: { sequence: [{ name: "payload", type: "Payload" }] },
        ObjectV1: {
          sequence: [
            { name: "tag", type: "uint8", const: 1 } as any,
            { name: "header", type: "Header" },
            {
              name: "payload_length",
              type: "uint32",
              computed: { type: "length_of", target: "../header" },
            } as any,
          ],
        },
        Object: {
          type: "discriminated_union",
          discriminator: { peek: "uint8" },
          variants: [{ type: "ObjectV1", when: "value == 1" }],
        } as any,
      },
    };
    const result = generateRust(schema, "Object");
    const hasContextSignature = result.code.includes(
      "pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext)",
    );
    const wrapperDelegates = result.code.includes(
      "self.encode_into_with_context(encoder, &EncodeContext::new())",
    );
    const hasDanglingContext =
      result.code.includes("pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {\n        match self") &&
      result.code.includes("ctx.extend_with_parent");

    if (hasContextSignature && wrapperDelegates && !hasDanglingContext) {
      passed++;
      checks.push({ description: "Union nested-struct encode context", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Union nested-struct encode context",
        passed: false,
        message: `contextSignature=${hasContextSignature}, wrapper=${wrapperDelegates}, dangling=${hasDanglingContext}`,
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Union nested-struct encode context",
      passed: false,
      message: `Exception: ${error.message}`,
    });
  }

  // Regression: context-free structural nesting must not allocate parent
  // contexts. Only nested encoders that actually consume parent context should
  // force the outer union onto its context-bearing path.
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        Digest: { sequence: [{ name: "bytes", type: "bytes", kind: "fixed", length: 32 }] } as any,
        ObjectId: { sequence: [{ name: "digest", type: "Digest" }] },
        ObjectV1: {
          sequence: [
            { name: "tag", type: "uint8", const: 1 } as any,
            { name: "id", type: "ObjectId" },
          ],
        },
        Object: {
          type: "discriminated_union",
          discriminator: { peek: "uint8" },
          variants: [{ type: "ObjectV1", when: "value == 1" }],
        } as any,
      },
    };
    const result = generateRust(schema, "Object");
    const hasContextSignature = result.code.includes(
      "pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext)",
    );
    const allocatesParentContext = result.code.includes("extend_with_parent");

    if (!hasContextSignature && !allocatesParentContext) {
      passed++;
      checks.push({ description: "Context-free nested structs avoid parent contexts", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Context-free nested structs avoid parent contexts",
        passed: false,
        message: `contextSignature=${hasContextSignature}, parentContext=${allocatesParentContext}`,
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Context-free nested structs avoid parent contexts",
      passed: false,
      message: `Exception: ${error.message}`,
    });
  }

  // Regression: byte-aligned fixed byte arrays should use the decoder's bulk
  // copy instead of one checked read and push per byte.
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        Digest: {
          sequence: [
            {
              name: "bytes",
              type: "array",
              kind: "fixed",
              length: 32,
              items: { type: "uint8" },
            } as any,
          ],
        },
      },
    };
    const result = generateRust(schema, "Digest");
    const bulkRead = result.code.includes("let bytes_ = decoder.read_bytes_vec(32)?;");
    const perByteLoop = result.code.includes("for _ in 0..32");

    if (bulkRead && !perByteLoop) {
      passed++;
      checks.push({ description: "Fixed byte arrays decode in bulk", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Fixed byte arrays decode in bulk",
        passed: false,
        message: `bulkRead=${bulkRead}, perByteLoop=${perByteLoop}`,
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Fixed byte arrays decode in bulk",
      passed: false,
      message: `Exception: ${error.message}`,
    });
  }

  // Test: String-kind alias newtype emits ergonomic trait impls
  // (From<&str>, From<std::string::String>, Deref, AsRef<str>, Display,
  // PartialEq<&str>/<str>/<std::string::String>). Without these, callers
  // have to write `Foo("x".to_string())` everywhere and reach through
  // `.0` to compare — see BINSCHEMA_RUST_GEN_ISSUES_3.md.
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        WireStr: {
          type: "string",
          kind: "length_prefixed",
          length_type: "uint32",
          encoding: "utf8",
        },
      },
    };

    const result = generateRust(schema, "WireStr");
    const requiredSnippets = [
      "impl From<&str> for WireStr",
      "impl From<std::string::String> for WireStr",
      "impl From<WireStr> for std::string::String",
      "impl std::ops::Deref for WireStr",
      "impl AsRef<str> for WireStr",
      "impl std::fmt::Display for WireStr",
      "impl PartialEq<str> for WireStr",
      "impl PartialEq<&str> for WireStr",
      "impl PartialEq<std::string::String> for WireStr",
    ];
    const missing = requiredSnippets.filter((s) => !result.code.includes(s));
    if (missing.length === 0) {
      passed++;
      checks.push({ description: "String alias newtype emits ergonomic impls", passed: true });
    } else {
      failed++;
      checks.push({
        description: "String alias newtype emits ergonomic impls",
        passed: false,
        message: `Missing impls: ${missing.join(", ")}`,
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "String alias newtype emits ergonomic impls",
      passed: false,
      message: `Exception: ${error.message}`,
    });
  }

  // Test: same shadowing-safe ergonomics on an alias literally named `String`
  // (the rustyql case). The generator must reference std::string::String
  // everywhere — otherwise the `From<std::string::String>` impl would
  // collide with itself.
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        String: {
          type: "string",
          kind: "length_prefixed",
          length_type: "uint32",
          encoding: "utf8",
        },
      },
    };

    const result = generateRust(schema, "String");
    const hasStdStringFrom = result.code.includes("impl From<std::string::String> for String");
    const hasIntoStdString = result.code.includes("impl From<String> for std::string::String");
    const hasFromStr = result.code.includes("impl From<&str> for String");
    const noBareStringFrom =
      !result.code.includes("impl From<String> for String"); // would collide with Self

    if (hasStdStringFrom && hasIntoStdString && hasFromStr && noBareStringFrom) {
      passed++;
      checks.push({ description: "String alias named 'String' is shadowing-safe", passed: true });
    } else {
      failed++;
      checks.push({
        description: "String alias named 'String' is shadowing-safe",
        passed: false,
        message: `from(std)=${hasStdStringFrom} into(std)=${hasIntoStdString} from(&str)=${hasFromStr} noSelfFrom=${noBareStringFrom}`,
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "String alias named 'String' is shadowing-safe",
      passed: false,
      message: `Exception: ${error.message}`,
    });
  }

  // Test: bytes-kind alias emits the analogous bytes ergonomic impls.
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        Blob: {
          type: "bytes",
          kind: "length_prefixed",
          length_type: "uint32",
        },
      },
    };

    const result = generateRust(schema, "Blob");
    const required = [
      "impl From<&[u8]> for Blob",
      "impl From<Vec<u8>> for Blob",
      "impl From<Blob> for Vec<u8>",
      "impl std::ops::Deref for Blob",
      "impl AsRef<[u8]> for Blob",
      "impl PartialEq<[u8]> for Blob",
      "impl PartialEq<&[u8]> for Blob",
      "impl PartialEq<Vec<u8>> for Blob",
    ];
    const missing = required.filter((s) => !result.code.includes(s));
    if (missing.length === 0) {
      passed++;
      checks.push({ description: "Bytes alias newtype emits ergonomic impls", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Bytes alias newtype emits ergonomic impls",
        passed: false,
        message: `Missing impls: ${missing.join(", ")}`,
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Bytes alias newtype emits ergonomic impls",
      passed: false,
      message: `Exception: ${error.message}`,
    });
  }

  // Test: generated code suppresses common rustc/clippy warnings at the
  // crate root so consumers can run -D warnings against their own crate
  // without the generated tree breaking their build.
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        Foo: {
          sequence: [{ name: "x", type: "uint8" }],
        },
      },
    };

    const result = generateRust(schema, "Foo");
    // Regression guard: we do NOT want the blanket
    // #![allow(unused_mut)] / #![allow(unused_variables)] /
    // #![allow(clippy::all)] hammer at the crate root. The generator
    // should emit clean code; if it doesn't, fix the generator, don't
    // silence the warnings.
    const forbidden = [
      "#![allow(unused_mut)]",
      "#![allow(unused_variables)]",
      "#![allow(clippy::all)]",
    ];
    const present = forbidden.filter((s) => result.code.includes(s));
    if (present.length === 0) {
      passed++;
      checks.push({ description: "Generated code does NOT blanket-allow noisy warnings", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Generated code does NOT blanket-allow noisy warnings",
        passed: false,
        message: `Forbidden blanket allows present: ${present.join(", ")} — fix the generator instead of silencing`,
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Generated code does NOT blanket-allow noisy warnings",
      passed: false,
      message: `Exception: ${error.message}`,
    });
  }

  // Counts read from the input must not size a reservation directly: a forged
  // 0xFFFFFFFF would otherwise reserve gigabytes before one item is read.
  try {
    const schema: BinarySchema = {
      config: { endianness: "big_endian" },
      types: {
        Item: {
          sequence: [
            { name: "v", type: "uint32" },
            { name: "tag", type: "optional", value_type: "uint64" },
          ],
        },
        // Nested: an Item, a fixed 32-byte digest, and a string's length prefix.
        Node: {
          sequence: [
            { name: "item", type: "Item" },
            { name: "digest", type: "bytes", kind: "fixed", length: 32 },
            { name: "label", type: "string", kind: "length_prefixed", length_type: "uint16", encoding: "utf8" },
          ],
        },
        Lists: {
          sequence: [
            { name: "count", type: "uint16" },
            { name: "prefixed", type: "array", kind: "length_prefixed", length_type: "uint32", items: { type: "Item" } },
            { name: "referenced", type: "array", kind: "field_referenced", length_field: "count", items: { type: "uint16" } },
            { name: "signed", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "int8" } },
            { name: "tree", type: "array", kind: "length_prefixed", length_type: "uint8", items: { type: "Node" } },
            { name: "blob", type: "array", kind: "length_prefixed", length_type: "uint32", items: { type: "uint8" } },
            { name: "deltas", type: "array", kind: "fixed", length: 3, items: { type: "uint8" }, transform: "delta" },
          ],
        },
      },
    } as any;

    const result = generateRust(schema, "Lists");
    // Item is at least 4 + 1 bytes (an absent optional is its presence byte).
    const cappedPrefixed = result.code.includes("Vec::with_capacity(decoder.capacity_hint_sized(length, 5))");
    const cappedReferenced = result.code.includes("Vec::with_capacity(decoder.capacity_hint_sized(count_ as usize, 2))");
    // One-byte items are capped by the bytes left alone.
    const cappedSigned = result.code.includes("let mut signed_ = Vec::with_capacity(decoder.capacity_hint(length));");
    const cappedTree = result.code.includes("let mut tree_ = Vec::with_capacity(decoder.capacity_hint_sized(length, 39));");
    const bulkBlob = result.code.includes("let blob_ = decoder.read_bytes_vec(length)?;");
    // Delta-transformed bytes keep the per-item running sum.
    const deltaNotBulk = !result.code.includes("let deltas_ = decoder.read_bytes_vec")
      && result.code.includes("item_delta_run");
    const uncapped = /Vec::with_capacity\((length|count_ as usize)\)/.test(result.code);

    if (cappedPrefixed && cappedReferenced && cappedSigned && cappedTree && bulkBlob && deltaNotBulk && !uncapped) {
      passed++;
      checks.push({ description: "Input-sized reservations are capped", passed: true });
    } else {
      failed++;
      checks.push({
        description: "Input-sized reservations are capped",
        passed: false,
        message: `prefixed=${cappedPrefixed}, referenced=${cappedReferenced}, signed=${cappedSigned}, tree=${cappedTree}, bulkBlob=${bulkBlob}, deltaNotBulk=${deltaNotBulk}, uncapped=${uncapped}`,
      });
    }
  } catch (error: any) {
    failed++;
    checks.push({
      description: "Input-sized reservations are capped",
      passed: false,
      message: `Exception: ${error.message}`,
    });
  }

  return { passed, failed, checks };
}
