// ABOUTME: Batched compilation for Rust test suites
// ABOUTME: Compiles all test suites at once for fast execution

#![allow(dead_code)]
#![allow(unused_variables)]
#![allow(unused_imports)]

use binschema_runtime::test_schema::{TestCase, TestSuite, Schema, TypeDef, Field, Instance};
use serde::Serialize;
use serde_json;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Walk up the process tree to check if `just` is an ancestor.
/// Returns true if any ancestor process is named `just`, false otherwise.
fn check_parent_is_just() -> bool {
    // Read our own parent PID
    let mut pid: u32 = std::os::unix::process::parent_id();
    // Walk up the tree (max 10 levels to avoid infinite loops)
    for _ in 0..10 {
        if pid <= 1 {
            return false;
        }
        // Read /proc/<pid>/comm for the process name
        let comm_path = format!("/proc/{}/comm", pid);
        let comm = match fs::read_to_string(&comm_path) {
            Ok(c) => c.trim().to_string(),
            Err(_) => return false,
        };
        if comm == "just" {
            return true;
        }
        // Read /proc/<pid>/stat to get the parent PID (field 4)
        let stat_path = format!("/proc/{}/stat", pid);
        let stat = match fs::read_to_string(&stat_path) {
            Ok(s) => s,
            Err(_) => return false,
        };
        // Format: "pid (comm) state ppid ..."
        // The comm can contain spaces/parens, so find the last ')' first
        let after_comm = match stat.rfind(')') {
            Some(idx) => &stat[idx + 2..], // skip ") "
            None => return false,
        };
        let fields: Vec<&str> = after_comm.split_whitespace().collect();
        // fields[0] = state, fields[1] = ppid
        if fields.len() < 2 {
            return false;
        }
        pid = match fields[1].parse::<u32>() {
            Ok(p) => p,
            Err(_) => return false,
        };
    }
    false
}

#[derive(Debug, Serialize, serde::Deserialize)]
struct TestResult {
    description: String,
    pass: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(default)]
    error: Option<String>,
}

/// Load a test suite from its JSON5 file
fn load_test_suite(path: &Path) -> Result<TestSuite, Box<dyn std::error::Error>> {
    let mut suite: TestSuite = json5::from_str(&fs::read_to_string(path)?)?;
    if let Some(schema) = suite.value_schema.take() {
        suite.schema = schema;
    }
    Ok(suite)
}

/// True for suites whose `schema_validation_error` flag is set.
fn is_schema_validation_suite(path: &Path) -> bool {
    fs::read_to_string(path)
        .ok()
        .and_then(|content| json5::from_str::<serde_json::Value>(&content).ok())
        .and_then(|value| value.get("schema_validation_error").and_then(|b| b.as_bool()))
        .unwrap_or(false)
}

/// Find all .test.json files recursively
fn find_test_files(dir: &str) -> Vec<PathBuf> {
    let mut files = Vec::new();

    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                files.extend(find_test_files(path.to_str().unwrap()));
            } else if path.extension().and_then(|s| s.to_str()) == Some("json") {
                if path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|s| s.contains(".test."))
                    .unwrap_or(false)
                {
                    files.push(path);
                }
            }
        }
    }

    files
}

#[derive(serde::Deserialize)]
struct GeneratedSuite {
    name: String,
    code: Option<String>,
    code_error: Option<String>,
}

/// The generated Rust code, or the generation error, of every suite by name
fn generate_rust_code(tests_dir: &str) -> HashMap<String, Result<String, String>> {
    let output = Command::new("bun")
        .args(["run", "tests/generate_suites.ts", tests_dir])
        .output()
        .expect("Run bun");
    assert!(output.status.success(), "Code generation failed: {}", String::from_utf8_lossy(&output.stderr));
    let suites: Vec<GeneratedSuite> = serde_json::from_slice(&output.stdout).expect("Parse generated suites");
    suites
        .into_iter()
        .filter_map(|suite| {
            let result = suite.code.map(Ok).or(suite.code_error.map(Err))?;
            Some((suite.name, result))
        })
        .collect()
}

/// Prefix all type names in generated code to avoid conflicts
fn prefix_type_names(code: &str, prefix: &str) -> String {
    // First, protect Rust standard library paths from replacement
    // by replacing them with placeholders
    let mut result = code.to_string();
    result = result.replace("std::string::String", "__PLACEHOLDER_STD_STRING__");
    result = result.replace("std::vec::Vec", "__PLACEHOLDER_STD_VEC__");
    result = result.replace("std::option::Option", "__PLACEHOLDER_STD_OPTION__");
    result = result.replace("std::result::Result", "__PLACEHOLDER_STD_RESULT__");
    result = result.replace("std::boxed::Box", "__PLACEHOLDER_STD_BOX__");

    // Find all struct, enum, and type alias definitions
    let re_struct = regex::Regex::new(r"pub struct ([A-Z][a-zA-Z0-9_]*)").unwrap();
    let re_enum = regex::Regex::new(r"pub enum ([A-Z][a-zA-Z0-9_]*)").unwrap();
    let re_type = regex::Regex::new(r"pub type ([A-Z][a-zA-Z0-9_]*)").unwrap();

    let mut type_names: Vec<String> = re_struct
        .captures_iter(&code)
        .map(|cap| cap[1].to_string())
        .collect();

    type_names.extend(
        re_enum
            .captures_iter(&code)
            .map(|cap| cap[1].to_string())
    );

    type_names.extend(
        re_type
            .captures_iter(&code)
            .map(|cap| cap[1].to_string())
    );

    // Collect enum variant names (first capture group) - these should NOT be prefixed in ::Variant( patterns
    // Pattern: EnumVariant(TypeName) or EnumVariant(TypeName,
    let re_variant_types = regex::Regex::new(r"\s+([A-Z][a-zA-Z0-9_]*)\(([A-Z][a-zA-Z0-9_]*)[\),]").unwrap();
    let mut variant_names: std::collections::HashSet<String> = std::collections::HashSet::new();
    for cap in re_variant_types.captures_iter(&code) {
        // Collect variant name (first group) - don't replace in ::VariantName( patterns
        if let Some(variant_match) = cap.get(1) {
            variant_names.insert(variant_match.as_str().to_string());
        }
        // Collect type name (second group) - add to types to be prefixed
        if let Some(type_match) = cap.get(2) {
            type_names.push(type_match.as_str().to_string());
        }
    }

    // Remove duplicates
    type_names.sort();
    type_names.dedup();

    // Sort by length (longest first) to avoid substring replacement issues
    // E.g., replace "ChoiceTypeATypeB" before "TypeB" to avoid partial matches
    type_names.sort_by_key(|name| std::cmp::Reverse(name.len()));

    for type_name in &type_names {
        let prefixed = format!("{}_{}", prefix, type_name);

        // Replace struct/enum/type alias definition
        result = result.replace(
            &format!("pub struct {}", type_name),
            &format!("pub struct {}", prefixed),
        );
        result = result.replace(
            &format!("pub enum {}", type_name),
            &format!("pub enum {}", prefixed),
        );
        result = result.replace(
            &format!("pub type {}", type_name),
            &format!("pub type {}", prefixed),
        );

        // Replace impl block; a type called `Part` is no `PartialEq`
        let re_impl = regex::Regex::new(&format!(r"\bimpl {}\b", regex::escape(type_name))).unwrap();
        result = re_impl.replace_all(&result, format!("impl {}", prefixed)).to_string();

        // Replace type references in various contexts:
        // 1. Enum variant with tuple: `Variant(TypeName)` or `Variant(TypeName,`
        let re_tuple_variant = regex::Regex::new(&format!(r"\b([A-Z][a-zA-Z0-9_]*)\({}([,\)])", regex::escape(type_name))).unwrap();
        result = re_tuple_variant.replace_all(&result, format!("$1({}$2", prefixed)).to_string();

        // 2. Field types ending with comma: `: Foo,`
        result = result.replace(
            &format!(": {},", type_name),
            &format!(": {},", prefixed),
        );

        // 3. Field types ending with space: `: Foo `
        result = result.replace(
            &format!(": {} ", type_name),
            &format!(": {} ", prefixed),
        );

        // 4. Generic parameters: `Vec<Foo>`
        result = result.replace(
            &format!("<{}>", type_name),
            &format!("<{}>", prefixed),
        );

        // 4b. Newtype/tuple struct inner types: `(pub TypeName)` or `(pub TypeName,`
        result = result.replace(
            &format!("(pub {})", type_name),
            &format!("(pub {})", prefixed),
        );
        result = result.replace(
            &format!("(pub {},", type_name),
            &format!("(pub {},", prefixed),
        );

        // 5. Method calls: `Foo::decode` or `EnumName::Variant`
        // Use word boundary to avoid matching TypeB:: inside ChoiceTypeATypeB::
        let re_method_call = regex::Regex::new(&format!(r"\b{}::", regex::escape(type_name))).unwrap();
        result = re_method_call.replace_all(&result, format!("{}::", prefixed)).to_string();

        // 6. Type alias right-hand side: `= TypeName;`
        result = result.replace(
            &format!("= {};", type_name),
            &format!("= {};", prefixed),
        );

        // 7. Qualified enum variants in match/construction: `SomeEnum::TypeName(`
        // This handles patterns like `ChoiceAB::TypeA(` in match arms
        // IMPORTANT: Only replace if TypeName is NOT an enum variant name (variants should not be prefixed)
        if !variant_names.contains(type_name) {
            let re_qualified = regex::Regex::new(&format!(r"::{}([\(\,\)])", regex::escape(type_name))).unwrap();
            result = re_qualified.replace_all(&result, format!("::{}{}", prefixed, "$1")).to_string();
        }

        // 7. Return type: `-> Foo`
        result = result.replace(
            &format!("-> {}", type_name),
            &format!("-> {}", prefixed),
        );

        // 8. Let binding types: `let x: Foo =`
        result = result.replace(
            &format!(": {} =", type_name),
            &format!(": {} =", prefixed),
        );

        // 9. From trait target type: `for TypeName {`
        result = result.replace(
            &format!("for {} {{", type_name),
            &format!("for {} {{", prefixed),
        );

        // 10. Function parameter type: `o: TypeName)`
        result = result.replace(
            &format!(": {})", type_name),
            &format!(": {})", prefixed),
        );

        // 11. Result/Option wrapped types: `Result<Foo>` or `Option<Foo>`
        result = result.replace(
            &format!("Result<{}>", type_name),
            &format!("Result<{}>", prefixed),
        );
        result = result.replace(
            &format!("Option<{}>", type_name),
            &format!("Option<{}>", prefixed),
        );

    }

    // Restore the protected Rust standard library paths
    result = result.replace("__PLACEHOLDER_STD_STRING__", "std::string::String");
    result = result.replace("__PLACEHOLDER_STD_VEC__", "std::vec::Vec");
    result = result.replace("__PLACEHOLDER_STD_OPTION__", "std::option::Option");
    result = result.replace("__PLACEHOLDER_STD_RESULT__", "std::result::Result");
    result = result.replace("__PLACEHOLDER_STD_BOX__", "std::boxed::Box");

    result
}

/// Check if a sequence type needs separate Input/Output structs.
/// Returns true only when the type has any field with computed or const values.
/// Types without these get a single unified struct (no Input/Output suffix).
fn type_needs_input_output_split(type_name: &str, schema: &Schema) -> bool {
    match schema.types.get(type_name) {
        Some(TypeDef::Sequence { sequence, .. }) => {
            sequence.iter().any(|f| {
                if f.name.is_none() { return false; }
                f.computed.is_some() || f.r#const.is_some()
            })
        }
        _ => false,
    }
}


/// Pack a bit array (one entry per bit, MSB-first within the array) into bytes,
/// zero-padding the final byte. Mirrors the TS/Go/Zig harnesses' `bitsToBytes`
/// so suites that pin only `bits` (no `bytes`) can still assert encoded output.
fn bits_to_bytes(bits: &[u8], bit_order: &str) -> Vec<u8> {
    let num_bytes = (bits.len() + 7) / 8;
    let mut bytes = vec![0u8; num_bytes];
    for (i, &bit) in bits.iter().enumerate() {
        if bit != 0 {
            let byte_idx = i / 8;
            let bit_idx = if bit_order == "lsb_first" { i % 8 } else { 7 - (i % 8) };
            bytes[byte_idx] |= 1 << bit_idx;
        }
    }
    bytes
}

/// Generate the test harness main function
fn generate_test_harness(suites: &[(String, TestSuite)]) -> String {
    let mut not_run_cases = 0usize;
    // Cases that reach the binary but assert less than a full value round-trip.
    let mut decode_only_cases = 0usize;
    let mut decode_only_names: Vec<String> = Vec::new();
    let mut not_run_names: Vec<String> = Vec::new();
    let mut unchecked_names: Vec<String> = Vec::new();
    let mut reencoded_names: Vec<String> = Vec::new();
    let mut harness = String::from(
        r#"// Generated test harness
use binschema_runtime::{BitStreamEncoder, BitStreamDecoder, Endianness, BitOrder, Result, BinSchemaError};
use serde::Serialize;
use binschema_test::*;

#[derive(Serialize)]
struct TestResult {
    description: String,
    pass: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Compares what `Debug` prints rather than using `==`, for which NaN differs from
/// itself and the two zeros are equal.
fn same_value<T: std::fmt::Debug>(a: &T, b: &T) -> bool {
    format!("{:?}", a) == format!("{:?}", b)
}

fn main() {
    let mut all_results: Vec<Vec<TestResult>> = Vec::new();

"#,
    );

    for (prefix, suite) in suites {
        // Convert test_type to PascalCase to match Rust generator naming
        let type_pascal = to_pascal_case(&suite.test_type);
        let prefixed_type = format!("{}_{}", prefix, type_pascal);
        // Check if the test type needs Input/Output separation (has computed or const fields)
        let uses_input_output = type_needs_input_output_split(&suite.test_type, &suite.schema);
        let input_type = if uses_input_output {
            format!("{}Input", prefixed_type)
        } else {
            prefixed_type.clone()
        };
        let output_type = if uses_input_output {
            format!("{}Output", prefixed_type)
        } else {
            prefixed_type.clone()
        };

        let nested_values_need_message = uses_input_output && nested_values_need_message(&suite.test_type, &suite.schema);

        // Check if the test type has instance fields (position-based decode-only fields)
        // Types with instances skip encoding and only test decoding from expected bytes
        let has_instances = suite.schema.types.get(&suite.test_type)
            .map(|t| match t {
                TypeDef::Sequence { instances, .. } => instances.as_ref().map_or(false, |i| !i.is_empty()),
                _ => false,
            })
            .unwrap_or(false);

        // Bit ordering for packing bits-only test cases into expected bytes.
        let bit_order = suite.schema.config.as_ref()
            .and_then(|c| c.bit_order.as_deref())
            .unwrap_or("msb_first");

        harness.push_str(&format!("    // Test suite: {}\n", suite.name));
        harness.push_str("    {\n");
        harness.push_str("        let mut results: Vec<TestResult> = Vec::new();\n\n");

        for tc in &suite.test_cases {
            // An encode-error case whose value supplies a computed field cannot be expressed
            // in Rust: the Input type has no such field. Counted, never reported as passing.
            // Every other encode-error case is run, and encoding must fail.
            if tc.should_error_on_encode.unwrap_or(false)
                && value_supplies_computed(&tc.value, &suite.test_type, &suite.schema)
            {
                not_run_cases += 1;
                let reason = if top_level_supplies_computed(&tc.value, &suite.test_type, &suite.schema) {
                    "compile-time: the Input type has no such field"
                } else {
                    "DIVERGES: a nested Output type accepts the field and the encoder ignores it"
                };
                not_run_names.push(format!("{}: {} [{}]", suite.name, tc.description, reason));
                continue;
            }

            let should_error_on_encode = tc.should_error_on_encode.unwrap_or(false);
            let round_trip_only = tc.round_trip_only.unwrap_or(false);

            // Effective expected bytes: use `bytes` when present, otherwise pack
            // a bits-only pin into bytes (final byte zero-padded). This lets
            // bit-level suites (single_bit, three_bits, bit_order_*) assert
            // output like the other language harnesses do.
            let effective_bytes: Option<Vec<u8>> = match (&tc.bytes, &tc.bits) {
                (Some(b), _) => Some(b.clone()),
                (None, Some(bits)) => Some(bits_to_bytes(bits, bit_order)),
                (None, None) => None,
            };

            // Generate test case
            harness.push_str(&format!(
                "        // Test: {:?}\n",
                tc.description
            ));
            harness.push_str("        {\n");
            harness.push_str(&format!(
                "            let mut result = TestResult {{ description: {:?}.to_string(), pass: false, error: None }};\n",
                tc.description
            ));

            if tc.should_error.unwrap_or(false) {
                // Decode-error case: the bytes must not decode (no value to encode).
                match &effective_bytes {
                    Some(bytes) => {
                        harness.push_str(&format!(
                            "            let expected: Vec<u8> = vec![{}];\n",
                            bytes.iter().map(|b| b.to_string()).collect::<Vec<_>>().join(", ")
                        ));
                        harness.push_str(&format!(
                            "            match {}::decode(&expected) {{\n",
                            output_type
                        ));
                        harness.push_str("                Ok(_decoded) => {\n");
                        harness.push_str("                    result.error = Some(\"expected decode error but got a value\".to_string());\n");
                        harness.push_str("                    results.push(result);\n");
                        harness.push_str("                }\n");
                        harness.push_str("                Err(_e) => {\n");
                        harness.push_str("                    result.pass = true;\n");
                        harness.push_str("                    results.push(result);\n");
                        harness.push_str("                }\n");
                        harness.push_str("            }\n");
                    }
                    None => {
                        harness.push_str("            result.error = Some(\"decode-error case has no bytes\".to_string());\n");
                        harness.push_str("            results.push(result);\n");
                    }
                }
            } else if has_instances {
                // The expected decoded value, instance fields included; None when it cannot be stated.
                let expected_code = generate_expected_output(
                    &output_type,
                    tc.decoded_value.as_ref().unwrap_or(&tc.value),
                    "expected_decoded",
                    &suite.schema,
                    prefix,
                    &suite.test_type,
                );
                if expected_code.is_none() {
                    decode_only_cases += 1;
                    decode_only_names.push(format!("{}: {}", suite.name, tc.description));
                }
                // Types with instance fields: skip encoding, test decode-only from expected bytes
                // This matches TypeScript's behavior (encoding is skipped for types with instances)
                if let Some(bytes) = &effective_bytes {
                    harness.push_str(&format!(
                        "            let expected: Vec<u8> = vec![{}];\n",
                        bytes
                            .iter()
                            .map(|b| b.to_string())
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                    harness.push_str(&format!(
                        "            match {}::decode(&expected) {{\n",
                        output_type
                    ));
                    harness.push_str("                Ok(decoded) => {\n");
                    if let Some(code) = &expected_code {
                        harness.push_str(code);
                        harness.push_str("                    if !same_value(&decoded, &expected_decoded) {\n");
                        harness.push_str("                        result.error = Some(format!(\"decoded value != expected: expected {:?}, got {:?}\", expected_decoded, decoded));\n");
                        harness.push_str("                        results.push(result);\n");
                        harness.push_str("                    } else {\n");
                        harness.push_str("                        result.pass = true;\n");
                        harness.push_str("                        results.push(result);\n");
                        harness.push_str("                    }\n");
                    } else {
                        harness.push_str("                    let _ = decoded;\n");
                        harness.push_str("                    result.pass = true;\n");
                        harness.push_str("                    results.push(result);\n");
                    }
                    harness.push_str("                }\n");
                    harness.push_str("                Err(e) => {\n");
                    harness.push_str("                    result.error = Some(format!(\"decode error: {}\", e));\n");
                    harness.push_str("                    results.push(result);\n");
                    harness.push_str("                }\n");
                    harness.push_str("            }\n");
                } else {
                    // No bytes available — can't test
                    harness.push_str("            result.error = Some(\"no bytes for decode-only test\".to_string());\n");
                    harness.push_str("            results.push(result);\n");
                }
            } else {
                // Normal test: construct value, encode, compare bytes, decode
                // The expected decoded value; None when it cannot be stated (counted here).
                let expected_code = generate_expected_output(
                    &output_type,
                    tc.decoded_value.as_ref().unwrap_or(&tc.value),
                    "expected_decoded",
                    &suite.schema,
                    prefix,
                    &suite.test_type,
                );
                if expected_code.is_none() && !should_error_on_encode {
                    unchecked_names.push(format!("{}: {}", suite.name, tc.description));
                }

                // Generate value construction using Input type for composite types
                let construction = generate_value_construction(&input_type, &tc.value, "test_value", &suite.schema, prefix, &suite.test_type);

                // Encode (handle Result)
                if should_error_on_encode {
                    // An enum value that does not exist is refused before there is anything to
                    // encode: `from_value` is where the program finds out.
                    harness.push_str("            let encode = || -> Result<Vec<u8>> {\n");
                    harness.push_str(&construction.replace(ENUM_VALUE_END, ")?"));
                    harness.push_str("            test_value.encode()\n            };\n");
                    harness.push_str("            match encode() {\n");
                } else {
                    harness.push_str(&construction);
                    harness.push_str("            match test_value.encode() {\n");
                }

                if should_error_on_encode {
                    // The value is expressible in the Input type (see value_supplies_computed),
                    // so an Ok here means the expected encode error was not raised.
                    harness.push_str("                Ok(_encoded) => {\n");
                    harness.push_str("                    result.error = Some(\"expected encode error, got Ok\".to_string());\n");
                    harness.push_str("                    results.push(result);\n");
                    harness.push_str("                }\n");
                    harness.push_str("                Err(_e) => {\n");
                    harness.push_str("                    result.pass = true;\n");
                    harness.push_str("                    results.push(result);\n");
                    harness.push_str("                }\n");
                } else {
                    harness.push_str("                Ok(encoded) => {\n");

                    // Compare bytes
                    if let Some(bytes) = &effective_bytes {
                        harness.push_str(&format!(
                            "                    let expected: Vec<u8> = vec![{}];\n",
                            bytes
                                .iter()
                                .map(|b| b.to_string())
                                .collect::<Vec<_>>()
                                .join(", ")
                        ));
                        harness.push_str("                    if encoded != expected {\n");
                        harness.push_str("                        result.error = Some(format!(\"encode mismatch: got {:?}, want {:?}\", encoded, expected));\n");
                        harness.push_str("                        results.push(result);\n");
                        harness.push_str("                    } else {\n");

                        // Decode using Output type
                        harness.push_str(&format!(
                            "                        match {}::decode(&encoded) {{\n",
                            output_type
                        ));
                        harness.push_str("                            Ok(decoded) => {\n");
                        if let Some(code) = &expected_code {
                            harness.push_str(code);
                            harness.push_str("                                if !same_value(&decoded, &expected_decoded) {\n");
                            harness.push_str("                                    result.error = Some(format!(\"decoded value != expected: expected {:?}, got {:?}\", expected_decoded, decoded));\n");
                            harness.push_str("                                    results.push(result);\n");
                            harness.push_str("                                } else {\n");
                        }
                        if uses_input_output {
                            // Verify From<Input> for Output populates computed/const fields
                            // identically to what decode produces. The assertion runs
                            // for every type whose computed fields can be known without a
                            // message — any other placeholder value in a computed field will
                            // fail here, and that's the point: the failure tells us which
                            // cases the From impl doesn't yet handle. For the types that do
                            // need a message, the converted value has to encode the same.
                            harness.push_str(&format!(
                                "                                let via_into: {} = test_value.clone().into();\n",
                                output_type
                            ));
                            if nested_values_need_message {
                                reencoded_names.push(format!("{}: {}", suite.name, tc.description));
                                harness.push_str("                                let _ = decoded;\n");
                                harness.push_str(&format!("                                let reencoded = {}::from(via_into).encode();\n", input_type));
                                harness.push_str("                                if !matches!(&reencoded, Ok(bytes) if *bytes == expected) {\n");
                                harness.push_str("                                    result.error = Some(format!(\"input.into() encodes differently: got {:?}, want {:?}\", reencoded, expected));\n");
                            } else {
                                harness.push_str("                                if !same_value(&via_into, &decoded) {\n");
                                harness.push_str("                                    result.error = Some(format!(\"input.into() != decoded: via .into() = {:?}, decoded = {:?}\", via_into, decoded));\n");
                            }
                            harness.push_str("                                    results.push(result);\n");
                            harness.push_str("                                } else {\n");
                            harness.push_str("                                    result.pass = true;\n");
                            harness.push_str("                                    results.push(result);\n");
                            harness.push_str("                                }\n");
                        } else {
                            harness.push_str("                                let _ = decoded;\n");
                            harness.push_str("                                result.pass = true;\n");
                            harness.push_str("                                results.push(result);\n");
                        }
                        if expected_code.is_some() {
                            harness.push_str("                                }\n");
                        }
                        harness.push_str("                            }\n");
                        harness.push_str("                            Err(e) => {\n");
                        harness.push_str("                                result.error = Some(format!(\"decode error: {}\", e));\n");
                        harness.push_str("                                results.push(result);\n");
                        harness.push_str("                            }\n");
                        harness.push_str("                        }\n");
                        harness.push_str("                    }\n");
                    } else if round_trip_only {
                        // No byte pin (e.g. real deflate is non-deterministic across
                        // implementations): assert encode -> decode == value instead.
                        harness.push_str(&format!(
                            "                    match {}::decode(&encoded) {{\n",
                            output_type
                        ));
                        harness.push_str("                        Ok(decoded) => {\n");
                        if let Some(code) = &expected_code {
                            harness.push_str(code);
                            harness.push_str("                            if !same_value(&decoded, &expected_decoded) {\n");
                            harness.push_str("                                result.error = Some(format!(\"decoded value != expected: expected {:?}, got {:?}\", expected_decoded, decoded));\n");
                            harness.push_str("                                results.push(result);\n");
                            harness.push_str("                            } else {\n");
                        }
                        harness.push_str(&format!(
                            "                            let via_into: {} = test_value.clone().into();\n",
                            output_type
                        ));
                        harness.push_str("                            if !same_value(&via_into, &decoded) {\n");
                        harness.push_str("                                result.error = Some(format!(\"round-trip mismatch: value = {:?}, decoded = {:?}\", via_into, decoded));\n");
                        harness.push_str("                                results.push(result);\n");
                        harness.push_str("                            } else {\n");
                        harness.push_str("                                result.pass = true;\n");
                        harness.push_str("                                results.push(result);\n");
                        harness.push_str("                            }\n");
                        if expected_code.is_some() {
                            harness.push_str("                            }\n");
                        }
                        harness.push_str("                        }\n");
                        harness.push_str("                        Err(e) => {\n");
                        harness.push_str("                            result.error = Some(format!(\"decode error: {}\", e));\n");
                        harness.push_str("                            results.push(result);\n");
                        harness.push_str("                        }\n");
                        harness.push_str("                    }\n");
                    } else {
                        // No bytes and not round-trip-only: nothing to assert, but we must
                        // still record a result so the case isn't silently dropped.
                        harness.push_str("                    result.error = Some(\"no bytes and not round_trip_only\".to_string());\n");
                        harness.push_str("                    results.push(result);\n");
                    }

                    // Close Ok(encoded) arm
                    harness.push_str("                }\n");
                    // Add Err arm for encode errors
                    harness.push_str("                Err(e) => {\n");
                    harness.push_str("                    result.error = Some(format!(\"encode error: {}\", e));\n");
                    harness.push_str("                    results.push(result);\n");
                    harness.push_str("                }\n");
                }
                // Close match test_value.encode()
                harness.push_str("            }\n");
            }

            harness.push_str("        }\n\n");
        }

        harness.push_str("        all_results.push(results);\n");
        harness.push_str("    }\n\n");
    }

    harness.push_str(
        r#"
    // Output results as JSON
    let json = serde_json::to_string(&all_results).unwrap();
    println!("{}", json);
}
"#,
    );

    println!("Cases not generated (not expressible in Rust Input types): {}", not_run_cases);
    println!("Cases decode-only, no value comparison (instance types): {}", decode_only_cases);
    println!("Cases decoded but value not compared: {}", unchecked_names.len());
    println!("Cases whose input.into() is compared by its encoding only: {}", reencoded_names.len());
    for name in &reencoded_names {
        println!("  into() encoded: {}", name);
    }
    for name in &decode_only_names {
        println!("  decode-only: {}", name);
    }
    for name in &unchecked_names {
        println!("  not compared: {}", name);
    }
    for name in &not_run_names {
        println!("  not generated: {}", name);
    }
    harness
}

/// Generate Rust code to construct a value from JSON
/// Uses Go-style approach: iterate over schema sequence, not JSON keys
fn generate_value_construction(
    type_name: &str,
    value: &serde_json::Value,
    var_name: &str,
    schema: &Schema,
    prefix: &str,
    current_type_name: &str,
) -> String {
    // Check if the type is an enum — construct via from_value
    if let Some(TypeDef::Enum { repr, .. }) = schema.types.get(current_type_name) {
        let rust_repr = match repr.as_str() {
            "uint8" => "u8",
            "uint16" => "u16",
            "uint32" => "u32",
            _ => "u8",
        };
        if let serde_json::Value::Number(n) = value {
            let val = n.as_u64().unwrap_or(0);
            return format!("            let {} = {}::from_value({} as {}{};\n", var_name, type_name, val, rust_repr, ENUM_VALUE_END);
        }
    }

    if is_discriminated_union(schema, current_type_name) {
        return format!("            let {} = {};\n", var_name, format_discriminated_union_value(value, current_type_name, schema, prefix));
    }

    // Handle non-object values (e.g., string for newtype wrappers)
    let value_map = match value {
        serde_json::Value::Object(map) => map,
        serde_json::Value::String(s) => {
            // Newtype string wrapper - construct with the string value
            return format!("            let {} = {}({:?}.to_string());\n", var_name, type_name, s);
        }
        serde_json::Value::Number(n) => {
            // Newtype number wrapper
            if let Some(i) = n.as_i64() {
                return format!("            let {} = {}({});\n", var_name, type_name, i);
            } else if let Some(u) = n.as_u64() {
                return format!("            let {} = {}({});\n", var_name, type_name, u);
            } else if let Some(f) = n.as_f64() {
                return format!("            let {} = {}({:?});\n", var_name, type_name, f);
            }
            return format!("            let {} = {}({});\n", var_name, type_name, n);
        }
        serde_json::Value::Bool(b) => {
            return format!("            let {} = {}({});\n", var_name, type_name, b);
        }
        serde_json::Value::Array(arr) => {
            // Array type - look up item type from schema
            // Array types generate structs with a `value` field, so use struct syntax
            if let Some(TypeDef::Array { items: item_def, .. }) = schema.types.get(current_type_name) {
                let item_type = &item_def.field_type;
                // Check if items are a named type in the schema
                if let Some(item_type_def) = schema.types.get(item_type) {
                    match item_type_def {
                        TypeDef::DiscriminatedUnion { .. } | TypeDef::Choice { .. } => {
                            let formatted: Vec<String> = arr.iter()
                                .map(|v| format_discriminated_union_value(v, item_type, schema, prefix))
                                .collect();
                            return format!("            let {} = {} {{ value: vec![{}] }};\n", var_name, type_name, formatted.join(", "));
                        }
                        TypeDef::Sequence { .. } => {
                            let formatted: Vec<String> = arr.iter()
                                .map(|v| format_nested_struct(v, item_type, schema, prefix))
                                .collect();
                            return format!("            let {} = {} {{ value: vec![{}] }};\n", var_name, type_name, formatted.join(", "));
                        }
                        TypeDef::Direct { .. } => {
                            // Item is a Direct type (newtype) - format as newtype
                            let formatted: Vec<String> = arr.iter()
                                .map(|v| format_value_as_newtype(v, item_type, prefix, schema))
                                .collect();
                            return format!("            let {} = {} {{ value: vec![{}] }};\n", var_name, type_name, formatted.join(", "));
                        }
                        _ => {}
                    }
                }
                // Fallback for primitive items
                let items: Vec<String> = arr.iter().map(format_value_simple).collect();
                return format!("            let {} = {} {{ value: vec![{}] }};\n", var_name, type_name, items.join(", "));
            }
            // Non-Array type alias, fallback to simple vec
            let items: Vec<String> = arr.iter().map(format_value_simple).collect();
            return format!("            let {} = {}(vec![{}]);\n", var_name, type_name, items.join(", "));
        }
        serde_json::Value::Null => {
            return format!("            let {} = {}::default();\n", var_name, type_name);
        }
    };

    // Get the type definition from the schema
    let type_def = match schema.types.get(current_type_name) {
        Some(def) => def,
        None => {
            // Fallback: iterate JSON keys if type not found
            return generate_value_construction_from_json(type_name, value_map, var_name, schema, prefix);
        }
    };

    // Get the sequence of fields from the type definition
    let sequence = match type_def {
        TypeDef::Sequence { sequence, .. } => sequence,
        _ => {
            // For non-sequence types, fallback to JSON iteration
            return generate_value_construction_from_json(type_name, value_map, var_name, schema, prefix);
        }
    };

    let mut result = format!("            let {} = {} {{\n", var_name, type_name);

    // Iterate over schema sequence fields (not JSON keys)
    for field in sequence {
        let field_name_lower = match &field.name {
            Some(name) => name.as_str(),
            None => continue,
        };

        // Skip padding, computed and const fields - they're not in the Input struct
        if field.field_type == "padding" || field.computed.is_some() || field.r#const.is_some() {
            continue;
        }

        let rust_field_name = escape_rust_keyword(&to_snake_case(field_name_lower));

        // Check if there's a value for this field in the JSON
        let field_value = match value_map.get(field_name_lower) {
            Some(val) => val,
            None => {
                // Field not present in test value
                if field.field_type == "optional" || field.conditional.is_some() {
                    // Optional and conditional fields get None (both are Option<T> in Rust)
                    result.push_str(&format!("                {}: None,\n", rust_field_name));
                }
                continue;
            }
        };

        // Determine suffix for nested types: if the parent type is unified (no split),
        // child types that DO need a split are typed as ChildOutput in the unified struct.
        // If the parent needs a split, we're constructing an Input struct, so children use "Input".
        let child_suffix = if type_needs_input_output_split(current_type_name, schema) {
            "Input"
        } else {
            "Output"
        };
        let formatted_value = format_value_with_field_and_suffix(field_value, field, schema, prefix, current_type_name, child_suffix);
        result.push_str(&format!("                {}: {},\n", rust_field_name, formatted_value));
    }

    result.push_str("            };\n");
    result
}

thread_local! {
    /// Set while formatting an expected Output literal when a value it must state is
    /// absent or cannot be stated. The literal is then dropped and the case is
    /// reported as not value-checked.
    static EXPECTED_GAP: std::cell::Cell<bool> = std::cell::Cell::new(false);
}

/// True when the expected value, at any depth, supplies a computed field of its type.
/// Rust's Input types have no such field, so such a value cannot be encoded in Rust.
fn value_supplies_computed(value: &serde_json::Value, type_name: &str, schema: &Schema) -> bool {
    let Some(TypeDef::Sequence { sequence, .. }) = schema.types.get(type_name) else {
        return false;
    };
    let Some(obj) = value.as_object() else {
        return false;
    };
    sequence.iter().any(|field| {
        let Some(name) = field.name.as_deref() else {
            return false;
        };
        match obj.get(name) {
            Some(field_value) => {
                field.computed.is_some() || field_supplies_computed(field_value, field, schema)
            }
            None => false,
        }
    })
}

/// True when the value sets a computed field of the test type itself. Rust's Input type has
/// no such field, so this is rejected at compile time. A computed field set only in a nested
/// value goes through that type's Output struct, which does have the field.
fn top_level_supplies_computed(value: &serde_json::Value, type_name: &str, schema: &Schema) -> bool {
    let (Some(TypeDef::Sequence { sequence, .. }), Some(obj)) = (schema.types.get(type_name), value.as_object()) else {
        return false;
    };
    sequence.iter().any(|field| {
        field.computed.is_some() && field.name.as_deref().map_or(false, |name| obj.contains_key(name))
    })
}

/// `value_supplies_computed` for one field's value. Recurses through arrays, inline
/// choices and unions (the variant is the value's `type`), and named types.
fn field_supplies_computed(value: &serde_json::Value, field: &Field, schema: &Schema) -> bool {
    match field.field_type.as_str() {
        "array" => match (&field.items, value.as_array()) {
            (Some(items), Some(elements)) => {
                elements.iter().any(|element| field_supplies_computed(element, items, schema))
            }
            _ => false,
        },
        "choice" | "discriminated_union" => match value.get("type").and_then(|t| t.as_str()) {
            // The payload is either under `value` or the variant's fields are flat.
            Some(variant) => value_supplies_computed(value.get("value").unwrap_or(value), variant, schema),
            None => false,
        },
        named => value_supplies_computed(value, named, schema),
    }
}

/// Rust field name of an instance, as the generator names it: snake_case with one
/// leading underscore dropped (`_has_nested_instances` becomes `has_nested_instances`).
fn instance_rust_field_name(name: &str) -> String {
    let snake = to_snake_case(name);
    escape_rust_keyword(snake.strip_prefix('_').unwrap_or(&snake))
}

/// Variant type names of an inline discriminated union instance type, or None when
/// the instance type is not one.
fn inline_union_variant_types(instance_type: &serde_json::Value) -> Option<Vec<String>> {
    let variants = instance_type.get("variants")?.as_array()?;
    Some(
        variants
            .iter()
            .filter_map(|v| v.get("type")?.as_str().map(String::from))
            .collect(),
    )
}

/// Instance fields of an expected Output literal, as `(rust field, expression)`.
/// `into` boxes the value if the generator does, which is when the type would hold
/// itself by value.
/// A composite instance is stated as its nested Output literal. Anything else
/// cannot be stated, so it marks the expectation as a gap.
fn format_expected_instances(
    value_map: &serde_json::Map<String, serde_json::Value>,
    instances: &[Instance],
    schema: &Schema,
    prefix: &str,
    parent_type_name: &str,
) -> Vec<(String, String)> {
    let mut fields = Vec::new();
    for instance in instances {
        let field_name = instance_rust_field_name(&instance.name);
        let instance_type = match instance.instance_type.as_str() {
            Some(name) => name,
            None => {
                // Inline discriminated union: an enum named after the parent and the instance
                match (value_map.get(&instance.name), inline_union_variant_types(&instance.instance_type)) {
                    (Some(value), Some(variant_types)) => {
                        let formatted = format_inline_discriminated_union_value(
                            value, &variant_types, schema, prefix, parent_type_name, &instance.name,
                        );
                        if formatted.starts_with("/*") {
                            EXPECTED_GAP.with(|g| g.set(true));
                        } else {
                            fields.push((field_name, formatted));
                        }
                    }
                    _ => EXPECTED_GAP.with(|g| g.set(true)),
                }
                continue;
            }
        };
        match (value_map.get(&instance.name), schema.types.get(instance_type)) {
            (Some(value), Some(TypeDef::Direct { .. })) => {
                fields.push((field_name, format_value_as_newtype(value, instance_type, prefix, schema)));
            }
            (Some(value), Some(TypeDef::Sequence { .. })) => {
                let formatted = format_nested_struct_with_suffix(value, instance_type, schema, prefix, "Output");
                fields.push((field_name, formatted));
            }
            (Some(value), Some(TypeDef::DiscriminatedUnion { .. } | TypeDef::Choice { .. })) => {
                let formatted = format_discriminated_union_value(value, instance_type, schema, prefix);
                // The formatter's fallback is not valid Rust; treat it as a gap.
                if formatted.starts_with("/*") {
                    EXPECTED_GAP.with(|g| g.set(true));
                } else {
                    fields.push((field_name, formatted));
                }
            }
            _ => EXPECTED_GAP.with(|g| g.set(true)),
        }
    }
    fields.into_iter().map(|(name, formatted)| (name, format!("({}).into()", formatted))).collect()
}

/// Expected decoded value for a case, as an Output-typed literal bound to
/// `var_name`. Built from `decoded_value` when present, else `value`. Unlike
/// `generate_value_construction` (an Input value), it states computed and const
/// fields, because the decoded value carries them. Returns None when the expected
/// value cannot be stated; the caller then reports the case as not value-checked.
fn generate_expected_output(
    output_type: &str,
    expected: &serde_json::Value,
    var_name: &str,
    schema: &Schema,
    prefix: &str,
    current_type_name: &str,
) -> Option<String> {
    EXPECTED_GAP.with(|g| g.set(false));
    let (sequence, instances) = match schema.types.get(current_type_name)? {
        TypeDef::Sequence { sequence, instances, .. } => (sequence, instances.as_deref().unwrap_or(&[])),
        // Non-struct types have no computed or const fields, so their Input and
        // Output forms are the same type.
        _ => {
            return Some(generate_value_construction(
                output_type, expected, var_name, schema, prefix, current_type_name,
            ))
        }
    };
    let value_map = expected.as_object()?;

    let mut result = format!("            let {} = {} {{\n", var_name, output_type);
    for field in sequence {
        let field_name = match &field.name {
            Some(name) => name.as_str(),
            None => continue,
        };
        if field.field_type == "padding" {
            continue;
        }
        let rust_field_name = escape_rust_keyword(&to_snake_case(field_name));

        // Const fields are fixed by the schema; the decoded value carries them, unless
        // the condition of a conditional one failed and the case leaves it out.
        if let Some(const_value) = &field.r#const {
            if field.conditional.is_some() && !value_map.contains_key(field_name) {
                result.push_str(&format!("                {}: None,\n", rust_field_name));
                continue;
            }
            let formatted = format_value_with_field_and_suffix(
                const_value, field, schema, prefix, current_type_name, "Output",
            );
            result.push_str(&format!("                {}: {},\n", rust_field_name, formatted));
            continue;
        }

        match value_map.get(field_name) {
            Some(field_value) => {
                let formatted = format_value_with_field_and_suffix(
                    field_value, field, schema, prefix, current_type_name, "Output",
                );
                result.push_str(&format!("                {}: {},\n", rust_field_name, formatted));
            }
            None if field.field_type == "optional" || field.conditional.is_some() => {
                result.push_str(&format!("                {}: None,\n", rust_field_name));
            }
            // A required field the expected value does not state.
            None => return None,
        }
    }

    // Instance fields (position-based) are part of the decoded value.
    for (name, formatted) in format_expected_instances(value_map, instances, schema, prefix, current_type_name) {
        result.push_str(&format!("                {}: {},\n", name, formatted));
    }
    result.push_str("            };\n");
    if EXPECTED_GAP.with(|g| g.get()) {
        return None;
    }
    Some(result)
}

/// Fallback: generate value construction by iterating JSON keys
fn generate_value_construction_from_json(
    type_name: &str,
    value_map: &serde_json::Map<String, serde_json::Value>,
    var_name: &str,
    schema: &Schema,
    prefix: &str,
) -> String {
    let mut result = format!("            let {} = {} {{\n", var_name, type_name);
    for (key, val) in value_map {
        let field_name = escape_rust_keyword(&to_snake_case(key));
        let field_value = format_value_simple(val);
        result.push_str(&format!("                {}: {},\n", field_name, field_value));
    }
    result.push_str("            };\n");
    result
}

/// Format a value using the field definition from the schema
/// This is the main formatting function - it uses the field's type info
fn format_value_with_field(
    value: &serde_json::Value,
    field: &Field,
    schema: &Schema,
    prefix: &str,
) -> String {
    // Call with default empty containing type name
    format_value_with_field_and_context(value, field, schema, prefix, "")
}

/// Format a value with full context including containing type name
fn format_value_with_field_and_context(
    value: &serde_json::Value,
    field: &Field,
    schema: &Schema,
    prefix: &str,
    containing_type_name: &str,
) -> String {
    // Default to Input suffix for regular struct fields
    format_value_with_field_and_suffix(value, field, schema, prefix, containing_type_name, "Input")
}

/// Names of the types a type holds, directly or in its fields' items and variants.
fn held_types<'a>(type_def: &'a TypeDef, held: &mut Vec<&'a str>) {
    /// The names in a type that is defined in place
    fn of_inline<'a>(definition: &'a serde_json::Value, held: &mut Vec<&'a str>) {
        match definition {
            serde_json::Value::Object(properties) => {
                for (key, value) in properties {
                    match value.as_str() {
                        Some(name) if key == "type" || key == "target_type" || key == "value_type" => held.push(name),
                        _ => of_inline(value, held),
                    }
                }
            }
            serde_json::Value::Array(definitions) => definitions.iter().for_each(|inside| of_inline(inside, held)),
            _ => {}
        }
    }
    fn of_field<'a>(field: &'a Field, held: &mut Vec<&'a str>) {
        held.push(&field.field_type);
        held.extend(field.value_type_name());
        field.value_type.iter().for_each(|definition| of_inline(definition, held));
        held.extend(field.target_type.as_deref());
        if let Some(items) = &field.items {
            of_field(items, held);
        }
        held.extend(field.choices.iter().flatten().map(|c| c.type_name.as_str()));
        held.extend(field.variants.iter().flatten().map(|v| v.type_name.as_str()));
    }
    match type_def {
        TypeDef::Sequence { sequence, .. } => sequence.iter().for_each(|field| of_field(field, held)),
        TypeDef::Enum { .. } => {}
        TypeDef::DiscriminatedUnion { variants, .. } => held.extend(variants.iter().map(|v| v.type_name.as_str())),
        TypeDef::Choice { choices, .. } => held.extend(choices.iter().map(|c| c.type_name.as_str())),
        TypeDef::BackReference { target_type, .. } => held.push(target_type),
        TypeDef::Array { items, .. } => of_field(items, held),
        TypeDef::Direct { type_name, .. } => held.push(type_name),
    }
}

/// Whether a value inside one of this type has a computed field that only the message around
/// it can tell, like a `length_of ../body`. `From<Input> for Output` has no message, so it
/// leaves those fields zero, and `encode` computes them. The same goes for a back reference:
/// whether it is a pointer, and with that its size, depends on what is written before it.
fn nested_values_need_message(type_name: &str, schema: &Schema) -> bool {
    fn needs_message(computed: &serde_json::Value) -> bool {
        // A position counts from the start of the message, wherever the value with it is
        let is_outside = computed["type"].as_str().map_or(false, |kind| kind.starts_with("sum_of") || kind == "position_of");
        is_outside || computed["target"].as_str().map_or(false, |target| target.contains(['/', '[']) || target.starts_with("_root."))
    }
    let mut seen = std::collections::HashSet::new();
    let mut pending = Vec::new();
    if let Some(type_def) = schema.types.get(type_name) {
        held_types(type_def, &mut pending);
    }
    while let Some(name) = pending.pop() {
        if !seen.insert(name) {
            continue;
        }
        if name == "back_reference" {
            return true;
        }
        let Some(type_def) = schema.types.get(name) else { continue };
        if let TypeDef::BackReference { .. } = type_def {
            return true;
        }
        if let TypeDef::Sequence { sequence, .. } = type_def {
            if sequence.iter().filter_map(|field| field.computed.as_ref()).any(needs_message) {
                return true;
            }
        }
        held_types(type_def, &mut pending);
    }
    false
}

/// Whether the field's value can hold another value of the type the field is in.
fn is_recursive_field(field: &Field, containing_type_name: &str, schema: &Schema) -> bool {
    let mut seen = std::collections::HashSet::new();
    let mut pending: Vec<&str> = match field.field_type.as_str() {
        "optional" | "compressed" => field.value_type_name().into_iter().collect(),
        "back_reference" => field.target_type.as_deref().into_iter().collect(),
        name => vec![name],
    };
    while let Some(name) = pending.pop() {
        if !seen.insert(name) {
            continue;
        }
        if let Some(type_def) = schema.types.get(name) {
            if name == containing_type_name {
                return true;
            }
            held_types(type_def, &mut pending);
        }
    }
    false
}

/// Format a field value with explicit suffix propagation
fn format_value_with_field_and_suffix(
    value: &serde_json::Value,
    field: &Field,
    schema: &Schema,
    prefix: &str,
    containing_type_name: &str,
    suffix: &str,
) -> String {
    let formatted = format_unboxed_value(value, field, schema, prefix, containing_type_name, suffix);
    if !is_recursive_field(field, containing_type_name, schema) {
        return formatted;
    }
    // The generator boxes such a field if the type would hold itself by value.
    // `into` gives a box or the value as it is, whichever the field takes.
    match formatted.strip_prefix("Some(").and_then(|rest| rest.strip_suffix(')')) {
        Some(inner) => format!("Some({}.into())", inner),
        None => format!("{}.into()", formatted),
    }
}

/// Format a field value as if the field were not recursive
fn format_unboxed_value(
    value: &serde_json::Value,
    field: &Field,
    schema: &Schema,
    prefix: &str,
    containing_type_name: &str,
    suffix: &str,
) -> String {
    let field_type = &field.field_type;

    // Handle optional fields - look at value_type and wrap in Some(...)
    if field_type == "optional" {
        if let Some(value_type) = field.value_type_name() {
            // Check if the inner type is a named type in the schema
            if let Some(type_def) = schema.types.get(value_type) {
                let inner = match type_def {
                    TypeDef::Sequence { .. } => format_nested_struct_with_suffix(value, value_type, schema, prefix, suffix),
                    _ => format_variant_payload(value, value_type, schema, prefix),
                };
                return format!("Some({})", inner);
            }
        }
        // An optional of a primitive, or of a type defined in place
        let inner = match field.value_type_name() {
            Some(value_type) => format_value_typed(value, value_type),
            None => format_inline_optional(value, field, schema, prefix, containing_type_name, suffix),
        };
        return format!("Some({})", inner);
    }

    let present = format_present_value(value, field, schema, prefix, containing_type_name, suffix);
    if field.conditional.is_some() {
        format!("Some({})", present)
    } else {
        present
    }
}

/// Format the value of an optional whose type is defined in place. This is not part of
/// `format_unboxed_value`, whose stack frame would hold the field at every level of a value.
fn format_inline_optional(
    value: &serde_json::Value,
    optional: &Field,
    schema: &Schema,
    prefix: &str,
    containing_type_name: &str,
    suffix: &str,
) -> String {
    match optional.inline_value() {
        Some(field) => format_present_value(value, &field, schema, prefix, containing_type_name, suffix),
        None => format_value_simple(value),
    }
}

/// The field as if it held the target of its back reference itself
fn target_field(field: &Field, target_type: &str) -> Field {
    Field { field_type: target_type.to_string(), target_type: None, ..field.clone() }
}

/// Format the value of a field that is there, without the `Some` of a conditional
fn format_present_value(
    value: &serde_json::Value,
    field: &Field,
    schema: &Schema,
    prefix: &str,
    containing_type_name: &str,
    suffix: &str,
) -> String {
    let field_type = &field.field_type;

    // Handle bitfield with sub-fields
    if field_type == "bitfield" && field.fields.is_some() {
        if let Some(ref field_name) = field.name {
            // Bitfield struct name: {ContainingTypeName}{FieldName}
            let struct_name = if containing_type_name.is_empty() {
                // Fallback: just use field name capitalized
                to_pascal_case(field_name)
            } else {
                format!("{}{}", to_pascal_case(containing_type_name), to_pascal_case(field_name))
            };
            return format_bitfield_struct_with_name(value, &struct_name, prefix);
        }
    }

    // The value of a pointer without a type of its own is what it points to
    if let ("back_reference", Some(target_type)) = (field_type.as_str(), &field.target_type) {
        return format_present_value(value, &target_field(field, target_type), schema, prefix, containing_type_name, suffix);
    }

    // Handle array fields - propagate suffix for choice types inside arrays
    if field_type == "array" {
        if let serde_json::Value::Array(arr) = value {
            return format_array_with_field_and_suffix(arr, field, schema, prefix, suffix, containing_type_name);
        }
        return "vec![]".to_string();
    }

    // Handle inline discriminated union fields (not named types in schema)
    if field_type == "discriminated_union" {
        // Get variant types from the field's variants array
        if let Some(ref variants) = field.variants {
            let variant_types: Vec<String> = variants.iter()
                .map(|v| v.type_name.clone())
                .collect();
            let field_name = field.name.as_deref().unwrap_or("");
            return format_inline_discriminated_union_value(value, &variant_types, schema, prefix, containing_type_name, field_name);
        }
    }

    // Handle inline choice fields (not named types in schema)
    if field_type == "choice" {
        if let Some(ref choices) = field.choices {
            let variant_types: Vec<String> = choices.iter()
                .map(|c| c.type_name.clone())
                .collect();
            let field_name = field.name.as_deref().unwrap_or("");
            return format_choice_value(value, &variant_types, schema, prefix, containing_type_name, field_name);
        }
    }

    // Handle compressed fields - the constructed value is the inner type
    // (the uncompressed_size/length framing is consumed, not part of the value).
    if field_type == "compressed" {
        if let Some(value_type) = field.value_type_name() {
            if let Some(type_def) = schema.types.get(value_type) {
                match type_def {
                    TypeDef::Sequence { .. } => {
                        return format_nested_struct_with_suffix(value, value_type, schema, prefix, suffix);
                    }
                    TypeDef::Direct { .. } => {
                        return format_value_as_newtype(value, value_type, prefix, schema);
                    }
                    _ => {}
                }
            }
            return format_value_typed(value, value_type);
        }
    }

    // Check if it's a named type (struct, discriminated union, or direct type reference)
    if let Some(type_def) = schema.types.get(field_type) {
        match type_def {
            TypeDef::Sequence { .. } => {
                return format_nested_struct_with_suffix(value, field_type, schema, prefix, suffix);
            }
            TypeDef::DiscriminatedUnion { .. } | TypeDef::Choice { .. } => {
                return format_discriminated_union_value(value, field_type, schema, prefix);
            }
            TypeDef::BackReference { .. } => {
                // Back reference - format as the target type newtype wrapper
                return format_value_as_newtype(value, field_type, prefix, schema);
            }
            TypeDef::Array { items: item_def, .. } => {
                return format_array_alias(value, field_type, item_def, schema, prefix, suffix);
            }
            TypeDef::Direct { .. } => {
                // Direct type reference (newtype wrapper like String, InlineString)
                return format_value_as_newtype(value, field_type, prefix, schema);
            }
            TypeDef::Enum { repr, .. } => {
                return format_enum_value(value, field_type, repr, prefix);
            }
        }
    }

    // Primitive or string
    format_value_typed(value, field_type)
}

/// Format the value of an alias of an array: a struct with a `value` field
fn format_array_alias(
    value: &serde_json::Value,
    type_name: &str,
    items: &Field,
    schema: &Schema,
    prefix: &str,
    suffix: &str,
) -> String {
    let rust_type = format!("{}_{}", prefix, to_pascal_case(type_name));
    // The enum of an inline union is named after the field that holds the array
    let items = Field { name: Some("value".to_string()), ..items.clone() };
    match value {
        serde_json::Value::Array(elements) => {
            let elements: Vec<String> = elements.iter()
                .map(|v| format_unboxed_value(v, &items, schema, prefix, type_name, suffix))
                .collect();
            format!("{} {{ value: vec![{}] }}", rust_type, elements.join(", "))
        }
        _ => format!("{} {{ value: Default::default() }}", rust_type),
    }
}

/// Format a value as a newtype wrapper
/// For string type aliases: TypeName("value") - tuple constructor
/// For composite type aliases: TypeNameOutput { value: ... } - struct literal
fn format_value_as_newtype(
    value: &serde_json::Value,
    type_name: &str,
    prefix: &str,
    schema: &Schema,
) -> String {
    let rust_type = format!("{}_{}", prefix, to_pascal_case(type_name));

    // Look up the type definition to see what it wraps
    if let Some(type_def) = schema.types.get(type_name) {
        match type_def {
            TypeDef::Direct { type_name: wrapped_type, .. } => {
                // Check if the wrapped type is "string" - use tuple constructor
                if wrapped_type == "string" {
                    let inner_value = format_value_simple(value);
                    return format!("{}({})", rust_type, inner_value);
                }

                // Check if the wrapped type is a composite (Sequence) type
                if let Some(wrapped_def) = schema.types.get(wrapped_type) {
                    if let TypeDef::Sequence { .. } = wrapped_def {
                        // Composite wrapper - has an Output of its own if the struct does
                        let inner = format_nested_struct_with_suffix(value, wrapped_type, schema, prefix, "Output");
                        let suffix = if type_needs_input_output_split(wrapped_type, schema) { "Output" } else { "" };
                        return format!("{}{} {{ value: {} }}", rust_type, suffix, inner);
                    }
                }

                // Wrapper of a builtin type (e.g. `Uint8 = uint8`): the generated struct holds
                // the number or the bytes in `value`
                if !schema.types.contains_key(wrapped_type) {
                    return format!("{} {{ value: {} }}", rust_type, format_value_typed(value, wrapped_type));
                }

                // Non-composite wrapper - recursively format the inner value
                let inner = format_value_as_newtype(value, wrapped_type, prefix, schema);
                return format!("{} {{ value: {} }}", rust_type, inner);
            }
            TypeDef::BackReference { .. } => {
                return format_nested_struct_with_suffix(value, type_name, schema, prefix, "Output");
            }
            TypeDef::Array { items, .. } => {
                return format_array_alias(value, type_name, items, schema, prefix, "Output");
            }
            TypeDef::Enum { repr, .. } => return format_enum_value(value, type_name, repr, prefix),
            _ => {}
        }
    }

    // Fallback: use simple formatting
    let inner_value = format_value_simple(value);
    format!("{}({})", rust_type, inner_value)
}

/// Format a nested struct value (recursive)
fn format_nested_struct(
    value: &serde_json::Value,
    type_name: &str,
    schema: &Schema,
    prefix: &str,
) -> String {
    format_nested_struct_with_suffix(value, type_name, schema, prefix, "Input")
}

/// How the expression for an enum value ends, for a value that the enum should have
const ENUM_VALUE_END: &str = ").unwrap()";

/// Format a value of an enum type
fn format_enum_value(value: &serde_json::Value, type_name: &str, repr: &str, prefix: &str) -> String {
    let rust_repr = repr.replace("uint", "u");
    format!("{}_{}::from_value({} as {}{}", prefix, to_pascal_case(type_name), value.as_u64().unwrap_or(0), rust_repr, ENUM_VALUE_END)
}

/// Format the payload of a union's variant, which holds the decoded form of its type
fn format_variant_payload(
    value: &serde_json::Value,
    type_name: &str,
    schema: &Schema,
    prefix: &str,
) -> String {
    match schema.types.get(type_name) {
        Some(TypeDef::Enum { repr, .. }) => format_enum_value(value, type_name, repr, prefix),
        Some(TypeDef::DiscriminatedUnion { .. } | TypeDef::Choice { .. }) => format_discriminated_union_value(value, type_name, schema, prefix),
        Some(TypeDef::Direct { .. } | TypeDef::Array { .. }) => format_value_as_newtype(value, type_name, prefix, schema),
        _ => format_nested_struct_with_suffix(value, type_name, schema, prefix, "Output"),
    }
}

/// Format a nested struct value with configurable suffix
fn format_nested_struct_with_suffix(
    value: &serde_json::Value,
    type_name: &str,
    schema: &Schema,
    prefix: &str,
    suffix: &str,
) -> String {
    // First, check the type definition to handle Direct and BackReference types properly
    let type_def = schema.types.get(type_name);

    // Handle Direct types (type aliases) - they might have non-Object values
    if let Some(TypeDef::Direct { type_name: wrapped_type, .. }) = type_def {
        let rust_type_name = format!("{}_{}", prefix, to_pascal_case(type_name));
        // Check what the wrapped type is
        if wrapped_type == "string" {
            // String wrapper - format as tuple struct
            if let serde_json::Value::String(s) = value {
                return format!("{}({:?}.to_string())", rust_type_name, s);
            }
        }
        // For other Direct types, check the wrapped type
        if let Some(wrapped_def) = schema.types.get(wrapped_type) {
            match wrapped_def {
                TypeDef::Sequence { .. } => {
                    // Wrapped composite type - recurse
                    let inner = format_nested_struct_with_suffix(value, wrapped_type, schema, prefix, suffix);
                    return format!("{}({})", rust_type_name, inner);
                }
                TypeDef::DiscriminatedUnion { .. } | TypeDef::Choice { .. } => {
                    // Wrapped discriminated union - format as union value
                    return format_discriminated_union_value(value, wrapped_type, schema, prefix);
                }
                _ => {}
            }
        }
        // Fallback for unknown wrapped types
        return format!("{}({})", rust_type_name, format_value_simple(value));
    }

    // Handle BackReference types - they wrap a target type (e.g., LabelPointer wraps Label)
    if let Some(TypeDef::BackReference { target_type, .. }) = type_def {
        let rust_type_name = format!("{}_{}", prefix, to_pascal_case(type_name));
        // Format the value as the target type first, then wrap in BackReference
        let inner = if is_discriminated_union(schema, target_type) {
            // Boxed if the union can hold the pointer
            format!("({}).into()", format_discriminated_union_value(value, target_type, schema, prefix))
        } else {
            // The wrapper holds the decoded form, whichever form the value around it has
            format_nested_struct_with_suffix(value, target_type, schema, prefix, "Output")
        };
        return format!("{}({})", rust_type_name, inner);
    }

    let value_map = match value {
        serde_json::Value::Object(map) => map,
        serde_json::Value::String(s) => {
            // Non-object value for a type that's not Direct - might be a string wrapper
            let rust_type_name = format!("{}_{}", prefix, to_pascal_case(type_name));
            return format!("{}({:?}.to_string())", rust_type_name, s);
        }
        _ => return format!("{}_{} {{ }}", prefix, to_pascal_case(type_name)),
    };

    // Get the type definition (for Sequence types)
    let type_def = match schema.types.get(type_name) {
        Some(def) => def,
        None => {
            // Fallback: format without schema info
            return format_nested_object_simple(value_map, type_name, prefix);
        }
    };

    let sequence = match type_def {
        TypeDef::Sequence { sequence, .. } => sequence,
        _ => {
            return format_nested_object_simple(value_map, type_name, prefix);
        }
    };

    // Composite types use the specified suffix only if they need Input/Output split
    let rust_type_name = format!("{}_{}", prefix, to_pascal_case(type_name));
    let needs_split = type_needs_input_output_split(type_name, schema);
    let rust_type_name = if needs_split {
        format!("{}{}", rust_type_name, suffix)
    } else {
        rust_type_name
    };
    let mut result = format!("{} {{ ", rust_type_name);

    for field in sequence {
        let field_name_lower = match &field.name {
            Some(name) => name.as_str(),
            None => continue,
        };

        // Padding has no member in either struct
        if field.field_type == "padding" {
            continue;
        }

        let rust_field_name = escape_rust_keyword(&to_snake_case(field_name_lower));

        // Handle const fields - for Output types, include them with their constant values
        if let Some(ref const_val) = field.r#const {
            if suffix == "Output" {
                // Include const field with its constant value; a conditional one is an
                // Option, and None when the case leaves it out.
                let formatted_value = match (&field.conditional, value_map.get(field_name_lower)) {
                    (None, _) => format_value_simple(const_val),
                    (Some(_), Some(_)) => format!("Some({})", format_value_simple(const_val)),
                    (Some(_), None) => "None".to_string(),
                };
                result.push_str(&format!("{}: {}, ", rust_field_name, formatted_value));
            }
            // For Input types (suffix != "Output"), skip const fields
            continue;
        }

        // Computed fields: the Output (decoded) form carries them. The expected value
        // states them from the case's JSON; a conditional one that is absent is None.
        // A required computed field that is absent falls back to a placeholder, which
        // makes the comparison fail rather than pass by accident.
        if field.computed.is_some() {
            if suffix == "Output" {
                match value_map.get(field_name_lower) {
                    Some(val) => {
                        let formatted_value = format_value_with_field_and_suffix(val, field, schema, prefix, type_name, "Output");
                        result.push_str(&format!("{}: {}, ", rust_field_name, formatted_value));
                    }
                    None if field.conditional.is_some() => {
                        result.push_str(&format!("{}: None, ", rust_field_name));
                    }
                    None => {
                        EXPECTED_GAP.with(|g| g.set(true));
                        let default_val = match field.field_type.as_str() {
                            "float32" => "0.0f32",
                            "float64" => "0.0f64",
                            _ => "0",
                        };
                        result.push_str(&format!("{}: {}, ", rust_field_name, default_val));
                    }
                }
            }
            // For Input types (suffix != "Output"), skip computed fields
            continue;
        }

        let field_value = match value_map.get(field_name_lower) {
            Some(val) => val,
            None => {
                // Field not in test value - handle optional fields and conditionals
                if field.field_type == "optional" {
                    // Optional field - use None
                    result.push_str(&format!("{}: None, ", rust_field_name));
                } else if field.conditional.is_some() {
                    // Conditional field is `Option<T>` in generated Rust; if the
                    // test omits the field, the conditional did not fire and the
                    // correct construction is None — never the type's default
                    // literal (which wouldn't even type-check against Option<T>).
                    result.push_str(&format!("{}: None, ", rust_field_name));
                } else if suffix == "Output" {
                    // A required field of the decoded value that the case does not state.
                    EXPECTED_GAP.with(|g| g.set(true));
                }
                // Other fields are just skipped (they might be optional in the test)
                continue;
            }
        };

        // Determine suffix for child types: if the current type is unified (no split),
        // its fields reference split children as ChildOutput, so children need "Output".
        // If the current type is split, propagate the existing suffix.
        let child_suffix = if needs_split { suffix } else { "Output" };
        let formatted_value = format_value_with_field_and_suffix(field_value, field, schema, prefix, type_name, child_suffix);
        result.push_str(&format!("{}: {}, ", rust_field_name, formatted_value));
    }

    // Instance fields are part of the decoded (Output) value only.
    if suffix == "Output" {
        let instances: &[Instance] = match type_def {
            TypeDef::Sequence { instances: Some(instances), .. } => instances,
            _ => &[],
        };
        for (name, formatted) in format_expected_instances(value_map, instances, schema, prefix, type_name) {
            result.push_str(&format!("{}: {}, ", name, formatted));
        }
    }

    result.push_str("}");
    result
}

/// Format a nested object without full schema info (fallback)
fn format_nested_object_simple(
    value_map: &serde_json::Map<String, serde_json::Value>,
    type_name: &str,
    prefix: &str,
) -> String {
    let rust_type_name = format!("{}_{}", prefix, to_pascal_case(type_name));
    let mut result = format!("{} {{ ", rust_type_name);

    for (key, val) in value_map {
        let field_name = escape_rust_keyword(&to_snake_case(key));
        let field_value = format_value_simple(val);
        result.push_str(&format!("{}: {}, ", field_name, field_value));
    }

    result.push_str("}");
    result
}

/// Format an array of optional values, each as a field of that type is
fn format_optional_items(
    arr: &[serde_json::Value],
    items: &Field,
    schema: &Schema,
    prefix: &str,
    containing_type_name: &str,
    suffix: &str,
) -> String {
    let formatted: Vec<String> = arr.iter()
        .map(|v| match v {
            serde_json::Value::Null => "None".to_string(),
            present => format_unboxed_value(present, items, schema, prefix, containing_type_name, suffix),
        })
        .collect();
    format!("vec![{}]", formatted.join(", "))
}

/// Format an array using field definition
fn format_array_with_field(
    arr: &[serde_json::Value],
    field: &Field,
    schema: &Schema,
    prefix: &str,
    containing_type_name: &str,
) -> String {
    if arr.is_empty() {
        return "vec![]".to_string();
    }

    // Get item type from field definition
    let items = match &field.items {
        Some(items) => items,
        None => {
            // No items definition - format as simple array
            let items: Vec<String> = arr.iter().map(format_value_simple).collect();
            return format!("vec![{}]", items.join(", "));
        }
    };

    let item_type = &items.field_type;

    // Check if it's a choice type
    if item_type == "choice" {
        if let Some(ref choices) = items.choices {
            let variant_types: Vec<String> = choices.iter()
                .map(|c| c.type_name.clone())
                .collect();
            let field_name = field.name.as_deref().unwrap_or("");
            let formatted: Vec<String> = arr.iter()
                .map(|v| format_choice_value(v, &variant_types, schema, prefix, containing_type_name, field_name))
                .collect();
            return format!("vec![{}]", formatted.join(", "));
        }
    }

    // Inline discriminated union: the enum is named after the array field
    if let ("discriminated_union", Some(variants)) = (item_type.as_str(), &items.variants) {
        let variant_types: Vec<String> = variants.iter().map(|v| v.type_name.clone()).collect();
        let field_name = field.name.as_deref().unwrap_or("");
        let formatted: Vec<String> = arr.iter()
            .map(|v| format_inline_discriminated_union_value(v, &variant_types, schema, prefix, containing_type_name, field_name))
            .collect();
        return format!("vec![{}]", formatted.join(", "));
    }

    // Check if items are a named type in the schema
    if let Some(type_def) = schema.types.get(item_type) {
        match type_def {
            TypeDef::Sequence { .. } => {
                let formatted: Vec<String> = arr.iter()
                    .map(|v| format_nested_struct(v, item_type, schema, prefix))
                    .collect();
                return format!("vec![{}]", formatted.join(", "));
            }
            TypeDef::DiscriminatedUnion { .. } | TypeDef::Choice { .. } => {
                let formatted: Vec<String> = arr.iter()
                    .map(|v| format_discriminated_union_value(v, item_type, schema, prefix))
                    .collect();
                return format!("vec![{}]", formatted.join(", "));
            }
            TypeDef::Direct { .. } | TypeDef::BackReference { .. } => {
                let formatted: Vec<String> = arr.iter()
                    .map(|v| format_value_as_newtype(v, item_type, prefix, schema))
                    .collect();
                return format!("vec![{}]", formatted.join(", "));
            }
            TypeDef::Enum { repr, .. } => {
                let formatted: Vec<String> = arr.iter()
                    .map(|v| format_enum_value(v, item_type, repr, prefix))
                    .collect();
                return format!("vec![{}]", formatted.join(", "));
            }
            _ => {}
        }
    }

    // Nested array - the rows are formatted by their own item definition
    if item_type == "array" {
        let rows: Vec<String> = arr.iter()
            .map(|row| format_array_with_field(row.as_array().expect("nested array value"), items, schema, prefix, containing_type_name))
            .collect();
        return format!("vec![{}]", rows.join(", "));
    }

    if item_type == "optional" {
        return format_optional_items(arr, items, schema, prefix, containing_type_name, "");
    }

    // Primitive array — pass the item type so JSON integers (which serde_json
    // parses as Int even when the source spelled them `1.0`) get an explicit
    // `_f32`/`_f64` suffix; otherwise `vec![1]` won't typecheck against `Vec<f32>`.
    let items: Vec<String> = arr.iter()
        .map(|v| format_value_typed(v, item_type))
        .collect();
    format!("vec![{}]", items.join(", "))
}

/// Format an array using field definition with suffix propagation
fn format_array_with_field_and_suffix(
    arr: &[serde_json::Value],
    field: &Field,
    schema: &Schema,
    prefix: &str,
    suffix: &str,
    containing_type_name: &str,
) -> String {
    if arr.is_empty() {
        return "vec![]".to_string();
    }

    // Get item type from field definition
    let items = match &field.items {
        Some(items) => items,
        None => {
            // No items definition - format as simple array
            let items: Vec<String> = arr.iter().map(format_value_simple).collect();
            return format!("vec![{}]", items.join(", "));
        }
    };

    if let ("back_reference", Some(target_type)) = (items.field_type.as_str(), &items.target_type) {
        let field = Field { items: Some(Box::new(target_field(items, target_type))), ..field.clone() };
        return format_array_with_field_and_suffix(arr, &field, schema, prefix, suffix, containing_type_name);
    }

    let item_type = &items.field_type;

    // Check if it's a choice type - choice items always use Output suffix
    if item_type == "choice" {
        if let Some(ref choices) = items.choices {
            let variant_types: Vec<String> = choices.iter()
                .map(|c| c.type_name.clone())
                .collect();
            let field_name = field.name.as_deref().unwrap_or("");
            let formatted: Vec<String> = arr.iter()
                .map(|v| format_choice_value(v, &variant_types, schema, prefix, containing_type_name, field_name))
                .collect();
            return format!("vec![{}]", formatted.join(", "));
        }
    }

    // Inline discriminated union: the enum is named after the array field
    if let ("discriminated_union", Some(variants)) = (item_type.as_str(), &items.variants) {
        let variant_types: Vec<String> = variants.iter().map(|v| v.type_name.clone()).collect();
        let field_name = field.name.as_deref().unwrap_or("");
        let formatted: Vec<String> = arr.iter()
            .map(|v| format_inline_discriminated_union_value(v, &variant_types, schema, prefix, containing_type_name, field_name))
            .collect();
        return format!("vec![{}]", formatted.join(", "));
    }

    // Check if items are a named type in the schema - propagate suffix
    if let Some(type_def) = schema.types.get(item_type) {
        match type_def {
            TypeDef::Sequence { .. } => {
                let formatted: Vec<String> = arr.iter()
                    .map(|v| format_nested_struct_with_suffix(v, item_type, schema, prefix, suffix))
                    .collect();
                return format!("vec![{}]", formatted.join(", "));
            }
            TypeDef::DiscriminatedUnion { .. } | TypeDef::Choice { .. } => {
                let formatted: Vec<String> = arr.iter()
                    .map(|v| format_discriminated_union_value(v, item_type, schema, prefix))
                    .collect();
                return format!("vec![{}]", formatted.join(", "));
            }
            TypeDef::Direct { .. } | TypeDef::BackReference { .. } => {
                let formatted: Vec<String> = arr.iter()
                    .map(|v| format_value_as_newtype(v, item_type, prefix, schema))
                    .collect();
                return format!("vec![{}]", formatted.join(", "));
            }
            TypeDef::Enum { repr, .. } => {
                let formatted: Vec<String> = arr.iter()
                    .map(|v| format_enum_value(v, item_type, repr, prefix))
                    .collect();
                return format!("vec![{}]", formatted.join(", "));
            }
            _ => {}
        }
    }

    // Nested array - the rows are formatted by their own item definition
    if item_type == "array" {
        let rows: Vec<String> = arr.iter()
            .map(|row| format_array_with_field_and_suffix(row.as_array().expect("nested array value"), items, schema, prefix, suffix, containing_type_name))
            .collect();
        return format!("vec![{}]", rows.join(", "));
    }

    if item_type == "optional" {
        return format_optional_items(arr, items, schema, prefix, containing_type_name, suffix);
    }

    // Primitive array — pass the item type so JSON integers (which serde_json
    // parses as Int even when the source spelled them `1.0`) get an explicit
    // `_f32`/`_f64` suffix; otherwise `vec![1]` won't typecheck against `Vec<f32>`.
    let items: Vec<String> = arr.iter()
        .map(|v| format_value_typed(v, item_type))
        .collect();
    format!("vec![{}]", items.join(", "))
}

/// Format a bitfield struct value with the full struct name
fn format_bitfield_struct_with_name(
    value: &serde_json::Value,
    struct_name: &str,
    prefix: &str,
) -> String {
    let value_map = match value {
        serde_json::Value::Object(map) => map,
        _ => return format!("{}_{} {{ }}", prefix, struct_name),
    };

    let rust_type_name = format!("{}_{}", prefix, struct_name);
    let mut result = format!("{} {{ ", rust_type_name);

    for (key, val) in value_map {
        let field_name = escape_rust_keyword(&to_snake_case(key));
        let field_value = format_value_simple(val);
        result.push_str(&format!("{}: {}, ", field_name, field_value));
    }

    result.push_str("}");
    result
}

// Old format_nested_object and format_nested_object_with_name removed
// Use format_nested_struct instead

/// Simple value formatting without schema (for primitives)
fn format_value_simple(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else if let Some(f) = n.as_f64() {
                if f == f.trunc() {
                    format!("{}", f as i64)
                } else {
                    format!("{:?}_f64", f)
                }
            } else {
                n.to_string()
            }
        }
        serde_json::Value::String(s) => {
            // Check if it's a BigInt string (ends with 'n')
            if s.ends_with('n') {
                let num_str = s.trim_end_matches('n');
                if let Ok(i) = num_str.parse::<i64>() {
                    return i.to_string();
                }
                if let Ok(u) = num_str.parse::<u64>() {
                    return u.to_string();
                }
            }
            format!("{:?}.to_string()", s)
        }
        serde_json::Value::Bool(b) => b.to_string(),
        serde_json::Value::Array(arr) => {
            let items: Vec<String> = arr.iter().map(format_value_simple).collect();
            format!("vec![{}]", items.join(", "))
        }
        serde_json::Value::Object(_) => "/* nested object */".to_string(),
        serde_json::Value::Null => "None".to_string(),
    }
}

/// The literal for a value of a `float32` or `float64` field; None for a field
/// of any other type. NaN and the infinities arrive as strings, see
/// `test_schema::float_or_value`.
fn float_literal(value: &serde_json::Value, type_name: &str) -> Option<String> {
    let rust_type = match type_name {
        "float32" => "f32",
        "float64" => "f64",
        _ => return None,
    };
    match value {
        serde_json::Value::String(s) => match s.as_str() {
            "NaN" => Some(format!("{}::NAN", rust_type)),
            "Infinity" => Some(format!("{}::INFINITY", rust_type)),
            "-Infinity" => Some(format!("{}::NEG_INFINITY", rust_type)),
            _ => None,
        },
        serde_json::Value::Number(n) => n.as_f64().map(|f| format!("{:?}_{}", f, rust_type)),
        _ => None,
    }
}

/// Like `format_value_simple`, but knows the target Rust type so it can
/// emit the right literal suffix. Used for primitive array items where the
/// schema gives us the item type unambiguously — without this, a JSON-int
/// in a float array would be emitted as a bare `1` and fail typechecking.
fn format_value_typed(value: &serde_json::Value, type_name: &str) -> String {
    float_literal(value, type_name).unwrap_or_else(|| format_value_simple(value))
}

/// Get the type of a field from the schema
/// For optional fields, returns the value_type instead of "optional"
fn get_field_type(schema: &Schema, type_name: &str, field_name: &str) -> Option<String> {
    if let Some(type_def) = schema.types.get(type_name) {
        match type_def {
            TypeDef::Sequence { sequence, .. } => {
                for field in sequence {
                    if field.name.as_deref() == Some(field_name) {
                        // For optional fields, return the value_type
                        if field.field_type == "optional" {
                            if let Some(value_type) = field.value_type_name() {
                                return Some(value_type.to_string());
                            }
                        }
                        return Some(field.field_type.clone());
                    }
                }
            }
            _ => {}
        }
    }
    None
}

/// Check if a field exists in the schema sequence (not in instances)
fn field_exists_in_schema(schema: &Schema, type_name: &str, field_name: &str) -> bool {
    if let Some(type_def) = schema.types.get(type_name) {
        match type_def {
            TypeDef::Sequence { sequence, .. } => {
                for field in sequence {
                    if field.name.as_deref() == Some(field_name) {
                        return true;
                    }
                }
            }
            _ => {}
        }
    }
    false
}

/// Check if a field is a bitfield with sub-fields
fn is_bitfield_with_subfields(schema: &Schema, type_name: &str, field_name: &str) -> bool {
    if let Some(type_def) = schema.types.get(type_name) {
        match type_def {
            TypeDef::Sequence { sequence, .. } => {
                for field in sequence {
                    if field.name.as_deref() == Some(field_name) {
                        if field.field_type == "bitfield" && field.fields.is_some() {
                            return true;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    false
}

/// Get the generated struct name for a bitfield field
fn get_bitfield_struct_name(type_name: &str, field_name: &str) -> String {
    // Convert to PascalCase and concatenate: TypeName + FieldName
    let type_pascal = to_pascal_case(type_name);
    let field_pascal = to_pascal_case(field_name);
    format!("{}{}", type_pascal, field_pascal)
}

/// Convert to PascalCase
fn to_pascal_case(s: &str) -> String {
    let mut result = String::new();
    let mut capitalize_next = true;
    for c in s.chars() {
        if c == '_' || c == '-' {
            capitalize_next = true;
        } else if capitalize_next {
            result.push(c.to_uppercase().next().unwrap());
            capitalize_next = false;
        } else {
            result.push(c);
        }
    }
    result
}

/// Get the item type for an array field (returns None if it's a primitive array)
fn get_array_item_type(schema: &Schema, type_name: &str, field_name: &str) -> Option<ArrayItemType> {
    if let Some(type_def) = schema.types.get(type_name) {
        match type_def {
            TypeDef::Sequence { sequence, .. } => {
                for field in sequence {
                    if field.name.as_deref() == Some(field_name) {
                        if field.field_type == "array" {
                            if let Some(ref items) = field.items {
                                // Check if items type is "choice" with choices
                                if items.field_type == "choice" {
                                    if let Some(ref choices) = items.choices {
                                        let choice_types: Vec<String> = choices.iter()
                                            .map(|c| c.type_name.clone())
                                            .collect();
                                        return Some(ArrayItemType::Choice(choice_types));
                                    }
                                }
                                // Check if items type is a named type in schema (struct or discriminated union)
                                if schema.types.contains_key(&items.field_type) {
                                    if is_discriminated_union(schema, &items.field_type) {
                                        return Some(ArrayItemType::DiscriminatedUnion(items.field_type.clone()));
                                    } else {
                                        return Some(ArrayItemType::Struct(items.field_type.clone()));
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    None
}

/// Enum to represent different array item types
enum ArrayItemType {
    Struct(String),
    DiscriminatedUnion(String),
    Choice(Vec<String>),  // list of variant type names
}

/// Check if a type is a discriminated union
fn is_discriminated_union(schema: &Schema, type_name: &str) -> bool {
    if let Some(type_def) = schema.types.get(type_name) {
        match type_def {
            TypeDef::DiscriminatedUnion { .. } | TypeDef::Choice { .. } => true,
            _ => false,
        }
    } else {
        false
    }
}

/// Format a discriminated union value
fn format_discriminated_union_value(
    value: &serde_json::Value,
    enum_type_name: &str,
    schema: &Schema,
    prefix: &str,
) -> String {
    if let serde_json::Value::Object(map) = value {
        // Get the variant type from the "type" field
        let variant_type = map.get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        // The payload is under "value", or next to the "type" in a choice
        let payload = match schema.types.get(enum_type_name) {
            Some(TypeDef::Choice { .. }) => Some(value),
            _ => map.get("value"),
        };

        if !variant_type.is_empty() {
            let prefixed_enum = format!("{}_{}", prefix, to_pascal_case(enum_type_name));
            let variant_pascal = to_pascal_case(variant_type);

            if let Some(payload_val) = payload {
                // Enum variants use Output types (with const fields)
                let payload_str = format_variant_payload(payload_val, variant_type, schema, prefix);
                return format!("{}::{}({})", prefixed_enum, variant_pascal, payload_str);
            } else {
                // No payload - unit variant (shouldn't happen for discriminated unions but handle it)
                return format!("{}::{}", prefixed_enum, variant_pascal);
            }
        }
    }
    // Fallback
    "/* unknown discriminated union */".to_string()
}

/// Format an inline discriminated union value (for fields with type: "discriminated_union")
fn format_inline_discriminated_union_value(
    value: &serde_json::Value,
    variant_types: &[String],
    schema: &Schema,
    prefix: &str,
    containing_type_name: &str,
    field_name: &str,
) -> String {
    if let serde_json::Value::Object(map) = value {
        // Get the variant type from the "type" field
        let variant_type = map.get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        // Get the variant payload from the "value" field
        let payload = map.get("value");

        if !variant_type.is_empty() {
            // Build the enum name from parent type + field name
            let enum_name = format!("{}_{}{}", prefix, to_pascal_case(containing_type_name), to_pascal_case(field_name));
            let variant_pascal = to_pascal_case(variant_type);

            if let Some(payload_val) = payload {
                // Format the variant payload - use Output suffix for enum variants
                let payload_str = format_variant_payload(payload_val, variant_type, schema, prefix);
                return format!("{}::{}({})", enum_name, variant_pascal, payload_str);
            } else {
                // No payload - unit variant
                return format!("{}::{}", enum_name, variant_pascal);
            }
        }
    }
    // Fallback
    "/* unknown inline discriminated union */".to_string()
}

/// Get a default value for a given field type (for conditional fields)
fn get_default_value_for_type(field_type: &str, schema: &Schema, prefix: &str) -> String {
    match field_type {
        // Primitive types
        "uint8" | "uint16" | "uint32" | "uint64" |
        "int8" | "int16" | "int32" | "int64" => "0".to_string(),
        "float32" => "0.0f32".to_string(),
        "float64" => "0.0f64".to_string(),
        "bool" => "false".to_string(),
        "string" => "String::new()".to_string(),
        // Array types
        "array" => "vec![]".to_string(),
        // Check if it's a named type in the schema
        _ => {
            if let Some(type_def) = schema.types.get(field_type) {
                match type_def {
                    TypeDef::Sequence { sequence, .. } => {
                        // Create a struct with default values for all fields
                        let rust_type_name = format!("{}_{}", prefix, to_pascal_case(field_type));
                        let mut fields = Vec::new();
                        for field in sequence {
                            if let Some(ref name) = field.name {
                                // Skip computed and const fields
                                if field.computed.is_some() || field.r#const.is_some() {
                                    continue;
                                }
                                // Skip padding fields
                                if field.field_type == "padding" {
                                    continue;
                                }
                                let field_name = escape_rust_keyword(&to_snake_case(name));
                                let default_val = get_default_value_for_type(&field.field_type, schema, prefix);
                                fields.push(format!("{}: {}", field_name, default_val));
                            }
                        }
                        let type_suffix = if type_needs_input_output_split(field_type, schema) { "Input" } else { "" };
                        format!("{}{} {{ {} }}", rust_type_name, type_suffix, fields.join(", "))
                    }
                    TypeDef::Direct { type_name: wrapped_type, .. } => {
                        // Type alias - generate proper default based on wrapped type
                        let rust_type_name = format!("{}_{}", prefix, to_pascal_case(field_type));
                        // Check what the wrapped type is
                        if wrapped_type == "string" {
                            // String wrapper - use tuple struct constructor
                            format!("{}(String::new())", rust_type_name)
                        } else if let Some(wrapped_def) = schema.types.get(wrapped_type) {
                            match wrapped_def {
                                TypeDef::Sequence { .. } => {
                                    // Wrapped composite - create struct with value field
                                    let inner_default = get_default_value_for_type(wrapped_type, schema, prefix);
                                    format!("{} {{ value: {} }}", rust_type_name, inner_default)
                                }
                                _ => format!("{} {{ value: Default::default() }}", rust_type_name)
                            }
                        } else {
                            format!("{} {{ value: Default::default() }}", rust_type_name)
                        }
                    }
                    _ => "Default::default()".to_string()
                }
            } else {
                "Default::default()".to_string()
            }
        }
    }
}

/// Format a choice type value (inline enum)
/// Choice format in JSON: { type: "VariantName", ...variantFields }
/// The variant fields are at the top level, not nested in a "value" field
fn format_choice_value(
    value: &serde_json::Value,
    variant_types: &[String],
    schema: &Schema,
    prefix: &str,
    containing_type_name: &str,
    field_name: &str,
) -> String {
    let value_map = match value {
        serde_json::Value::Object(map) => map,
        _ => return "/* invalid choice value */".to_string(),
    };

    // Get the variant type from the "type" field
    let variant_type = match value_map.get("type").and_then(|v| v.as_str()) {
        Some(t) => t,
        None => return "/* missing type field in choice */".to_string(),
    };

    // Build the choice enum name from parent type + field name
    let prefixed_enum = format!("{}_{}{}", prefix, to_pascal_case(containing_type_name), to_pascal_case(field_name));

    // The variant name in Rust is PascalCase
    let variant_pascal = to_pascal_case(variant_type);

    // For choice types, the payload is the entire object except the "type" field
    // We need to construct the variant struct from the remaining fields
    let payload_map: serde_json::Map<String, serde_json::Value> = value_map.iter()
        .filter(|(k, _)| *k != "type")
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let payload_value = serde_json::Value::Object(payload_map);

    // Format the payload struct - enum variants use Output types (with const fields)
    let payload_str = format_variant_payload(&payload_value, variant_type, schema, prefix);

    format!("{}::{}({})", prefixed_enum, variant_pascal, payload_str)
}

/// Escape Rust reserved keywords
fn escape_rust_keyword(name: &str) -> String {
    match name {
        // Path keywords cannot be raw identifiers
        "self" | "super" | "crate" => format!("{}_", name),
        "type" | "struct" | "enum" | "fn" | "let" | "mut" | "ref" | "const" | "static" |
        "pub" | "mod" | "use" | "as" | "break" | "continue" | "true" | "false" |
        "else" | "for" | "if" | "in" | "loop" | "match" | "move" | "return" | "trait" |
        "where" | "while" | "async" | "await" | "dyn" | "impl" | "extern" | "unsafe" |
        "abstract" | "become" | "box" | "do" | "final" | "macro" | "override" | "priv" |
        "typeof" | "unsized" | "virtual" | "yield" | "try" => {
            format!("r#{}", name)
        }
        _ => name.to_string()
    }
}

/// Convert camelCase to snake_case
fn to_snake_case(s: &str) -> String {
    let mut result = String::new();
    for (i, c) in s.chars().enumerate() {
        if c.is_uppercase() {
            if i > 0 {
                result.push('_');
            }
            result.push(c.to_lowercase().next().unwrap());
        } else {
            result.push(c);
        }
    }
    result
}

/// Result of attempting to run a test suite
#[derive(Debug)]
enum SuiteResult {
    /// Code generation failed
    CodeGenError(String),
    /// Tests ran (may have passed or failed)
    Ran { passed: usize, failed: usize, errors: Vec<String> },
}

#[test]
fn test_compile_and_run_all() {
    // Guard: ensure tests are run via `just test-rust`, not raw cargo commands.
    // The just recipes handle cleanup, env vars, and output capture correctly.
    // See CLAUDE.md: "Always use `just test-rust` commands instead of raw `cargo test`"
    if std::env::var("RUST_TESTS").is_ok() {
        let parent_ok = check_parent_is_just();
        if !parent_ok {
            eprintln!();
            eprintln!("╔══════════════════════════════════════════════════════════════╗");
            eprintln!("║  ERROR: Rust tests MUST be run via just, not raw cargo!     ║");
            eprintln!("║                                                              ║");
            eprintln!("║  Read CLAUDE.md:                                             ║");
            eprintln!("║  \"Always use `just test-rust` commands instead of raw        ║");
            eprintln!("║   `cargo test` commands. The just recipes handle the         ║");
            eprintln!("║   working directory and environment variables correctly.\"    ║");
            eprintln!("║                                                              ║");
            eprintln!("║  Usage:                                                      ║");
            eprintln!("║    just test-rust              # Run all tests               ║");
            eprintln!("║    just test-rust primitives   # With filter                 ║");
            eprintln!("║    just test-rust-debug        # Debug mode                  ║");
            eprintln!("╚══════════════════════════════════════════════════════════════╝");
            eprintln!();
            panic!("Run tests via `just test-rust`, not raw cargo commands.");
        }
    }

    // Only run if RUST_TESTS env var is set (compilation is slow)
    if std::env::var("RUST_TESTS").is_err() {
        println!("Skipping Rust compilation tests (set RUST_TESTS=1 to run)");
        return;
    }

    // Find ALL test files from all categories
    let tests_dir = "../packages/binschema/.generated/tests-json";
    let test_files = find_test_files(tests_dir);

    println!("Found {} test files total", test_files.len());

    // Alternatives separated by `|`, each a part of a suite name in any case
    let filter = std::env::var("RUST_TEST_FILTER").unwrap_or_default().to_lowercase();

    let mut generated = generate_rust_code(tests_dir);

    // Track results per suite
    let mut suite_results: Vec<(String, SuiteResult)> = Vec::new();
    let mut codegen_success: Vec<(String, TestSuite, String)> = Vec::new();
    let mut codegen_failures: Vec<(String, String)> = Vec::new();

    // Schema-validation suites test that the TS validator rejects an invalid
    // schema; they have no generated code, so they are skipped explicitly.
    let mut validation_skipped = 0usize;

    // Try to generate code for each suite
    for path in &test_files {
        if is_schema_validation_suite(path) {
            validation_skipped += 1;
            continue;
        }
        let suite = match load_test_suite(path) {
            Ok(s) => s,
            Err(e) => {
                let name = path.file_name().unwrap().to_str().unwrap().to_string();
                println!("Load error in {}: {}", name, e);
                codegen_failures.push((name.clone(), format!("load error: {}", e)));
                suite_results.push((name.clone(), SuiteResult::CodeGenError(format!("Load error: {}", e))));
                continue;
            }
        };
        if !filter.split('|').any(|part| suite.name.to_lowercase().contains(part)) {
            continue;
        }

        // Suite names prefix the type names, so they must be unique: a second suite
        // of the same name finds its code already taken.
        let result = generated
            .remove(&suite.name)
            .unwrap_or_else(|| panic!("No generated code for '{}' ({}): is the name used twice?", suite.name, path.display()));
        match result {
            Ok(code) => {
                let prefix = suite.name.replace("-", "_").replace(".", "_");
                let prefixed_code = prefix_type_names(&code, &prefix);
                codegen_success.push((prefix, suite, prefixed_code));
            }
            Err(e) => {
                codegen_failures.push((suite.name.clone(), e.clone()));
                suite_results.push((suite.name.clone(), SuiteResult::CodeGenError(e)));
            }
        }
    }

    println!("\n=== Code Generation Results ===");
    println!("Generated: {}/{}", codegen_success.len(), test_files.len());
    println!("Failed:    {}", codegen_failures.len());

    if !codegen_failures.is_empty() {
        println!("\nCode generation failures:");
        for (name, err) in &codegen_failures {
            // Truncate long errors
            let short_err = if err.len() > 100 { &err[..100] } else { err };
            println!("  ✗ {}: {}", name, short_err.replace('\n', " "));
        }
    }

    if codegen_success.is_empty() {
        panic!("No suites generated - cannot run tests");
    }

    println!("\nTesting {} files", codegen_success.len());

    // Use the successfully generated suites
    let all_suites = codegen_success;

    // Create temp directory for batched compilation
    let temp_dir = tempfile::tempdir().expect("Create temp dir");
    let src_dir = temp_dir.path().join("src");
    fs::create_dir_all(&src_dir).expect("Create src dir");

    // Write all generated code files
    let mut mod_content = String::new();
    for (i, (prefix, _suite, code)) in all_suites.iter().enumerate() {
        let filename = format!("gen_{}.rs", i);
        fs::write(src_dir.join(&filename), code).expect("Write generated code");
        mod_content.push_str(&format!("mod gen_{};\npub use gen_{}::*;\n", i, i));
    }

    // Write lib.rs
    fs::write(src_dir.join("lib.rs"), &mod_content).expect("Write lib.rs");

    // Generate and write test harness
    let suite_refs: Vec<(String, TestSuite)> = all_suites
        .iter()
        .map(|(prefix, suite, _)| (prefix.clone(), suite.clone()))
        .collect();
    let harness = generate_test_harness(&suite_refs);
    fs::write(src_dir.join("main.rs"), &harness).expect("Write main.rs");

    // Write Cargo.toml
    let runtime_path = fs::canonicalize("..").expect("Get runtime path");
    let cargo_toml = format!(
        r#"[package]
name = "binschema-test"
version = "0.1.0"
edition = "2021"

[dependencies]
binschema-runtime = {{ path = "{}/rust" }}
serde = {{ version = "1.0", features = ["derive"] }}
serde_json = "1.0"
regex = "1.10"

[profile.dev]
debug = "line-tables-only"
"#,
        runtime_path.display()
    );
    fs::write(temp_dir.path().join("Cargo.toml"), &cargo_toml).expect("Write Cargo.toml");

    // Keep temp dir if DEBUG_GENERATED is set
    let keep_temp = std::env::var("DEBUG_GENERATED").ok();
    if let Some(ref dir) = keep_temp {
        let debug_dir = PathBuf::from(dir);
        if debug_dir.exists() {
            fs::remove_dir_all(&debug_dir).ok();
        }
        fs::create_dir_all(&debug_dir).expect("Create debug dir");
        // Copy files to debug dir
        for entry in fs::read_dir(temp_dir.path()).expect("Read temp dir") {
            let entry = entry.expect("Read entry");
            let dest = debug_dir.join(entry.file_name());
            if entry.path().is_dir() {
                copy_dir_all(&entry.path(), &dest).ok();
            } else {
                fs::copy(&entry.path(), &dest).ok();
            }
        }
        println!("Debug output saved to: {:?}", debug_dir);
    }

    println!("Temp dir: {:?}", temp_dir.path());
    println!("\n=== Compilation ===");

    // Compile without optimising code that runs once, which also turns on the
    // overflow checks. The dependencies stay built between runs.
    let target_dir = fs::canonicalize(".").expect("Get crate path").join("target").join("generated-tests");
    let output = Command::new("cargo")
        .args(["build"])
        .env("CARGO_TARGET_DIR", &target_dir)
        .current_dir(temp_dir.path())
        .output()
        .expect("Run cargo build");

    if !output.status.success() {
        println!("Cargo build FAILED:");
        let stderr = String::from_utf8_lossy(&output.stderr);
        // Show all errors (up to 200000 chars)
        let truncated = if stderr.len() > 200000 { &stderr[..200000] } else { &stderr };
        println!("{}", truncated);

        println!("\n=== SUMMARY ===");
        println!("Test files found:    {}", test_files.len());
        println!("Code gen succeeded:  {}", all_suites.len());
        println!("Code gen failed:     {}", codegen_failures.len());
        println!("Compilation:         FAILED");
        println!("Tests run:           0");
        println!("Tests passed:        0");

        panic!("Rust harness: compilation of generated code failed");
    }

    println!("Compilation: OK");

    // Run
    println!("\n=== Running Tests ===");
    let output = Command::new(target_dir.join("debug").join("binschema-test"))
        .current_dir(temp_dir.path())
        .output()
        .expect("Run the generated tests");

    if !output.status.success() {
        println!("Test execution FAILED:");
        println!("{}", String::from_utf8_lossy(&output.stderr));

        println!("\n=== SUMMARY ===");
        println!("Test files found:    {}", test_files.len());
        println!("Code gen succeeded:  {}", all_suites.len());
        println!("Code gen failed:     {}", codegen_failures.len());
        println!("Compilation:         OK");
        println!("Execution:           FAILED");

        panic!("Rust harness: generated test binary failed");
    }

    // Parse results
    let stdout = String::from_utf8_lossy(&output.stdout);

    let results: Vec<Vec<TestResult>> = match serde_json::from_str(&stdout) {
        Ok(r) => r,
        Err(e) => {
            println!("Failed to parse results: {}", e);
            println!("Output was: {}", stdout);
            panic!("Rust harness: could not parse test results");
        }
    };

    let mut total_passed = 0;
    let mut total_failed = 0;
    let mut suites_passing = 0;
    let mut suites_failing = 0;

    println!("\n=== Test Results ===");
    for (i, suite_results) in results.iter().enumerate() {
        let suite_name = &all_suites[i].1.name;
        let passed = suite_results.iter().filter(|r| r.pass).count();
        let failed = suite_results.iter().filter(|r| !r.pass).count();
        total_passed += passed;
        total_failed += failed;

        if failed > 0 {
            suites_failing += 1;
            println!("✗ {}: {}/{} passed", suite_name, passed, passed + failed);
            // Only show first 3 failures per suite to avoid spam
            for r in suite_results.iter().filter(|r| !r.pass).take(3) {
                let err_msg = r.error.as_ref().map(|e| {
                    if e.len() > 1500 { format!("{}...", &e[..1500]) } else { e.clone() }
                }).unwrap_or_default();
                println!("    - {}: {}", r.description, err_msg);
            }
            let remaining = suite_results.iter().filter(|r| !r.pass).count().saturating_sub(3);
            if remaining > 0 {
                println!("    ... and {} more failures", remaining);
            }
        } else if passed > 0 {
            suites_passing += 1;
            println!("✓ {}: {}/{} passed", suite_name, passed, passed + failed);
        }
    }

    println!("\n=== SUMMARY ===");
    println!("Test files found:    {}", test_files.len());
    println!("Code gen succeeded:  {}", all_suites.len());
    println!("Code gen failed:     {}", codegen_failures.len());
    println!("Compilation:         OK");
    println!("Suites passing:      {}", suites_passing);
    println!("Suites failing:      {}", suites_failing);
    println!("Tests passed:        {}", total_passed);
    println!("Tests failed:        {}", total_failed);
    println!("Pass rate:           {:.1}%",
        if total_passed + total_failed > 0 {
            100.0 * total_passed as f64 / (total_passed + total_failed) as f64
        } else { 0.0 });
    println!("Schema-validation suites skipped: {}", validation_skipped);

    if !codegen_failures.is_empty() || total_failed > 0 {
        panic!(
            "Rust harness failed: {} suite(s) failed to load or generate, {} case(s) failed",
            codegen_failures.len(),
            total_failed
        );
    }
}

/// Helper to recursively copy a directory
fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &dst.join(entry.file_name()))?;
        } else {
            fs::copy(entry.path(), dst.join(entry.file_name()))?;
        }
    }
    Ok(())
}
