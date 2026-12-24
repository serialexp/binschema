// ABOUTME: Test schema types for loading JSON5 test suites
// ABOUTME: Mirrors TypeScript test schema structure for cross-language compatibility

use serde::de::{Deserializer, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct TestSuite {
    pub name: String,
    pub description: String,
    pub schema: Schema,
    /// The schema to build values from, where it differs
    #[serde(default)]
    pub value_schema: Option<Schema>,
    pub test_type: String,
    pub test_cases: Vec<TestCase>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct Schema {
    #[serde(default)]
    pub config: Option<SchemaConfig>,
    pub types: HashMap<String, TypeDef>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct SchemaConfig {
    #[serde(default)]
    pub endianness: Option<String>,
    #[serde(default)]
    pub bit_order: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(untagged)]
pub enum TypeDef {
    Sequence {
        sequence: Vec<Field>,
        #[serde(default)]
        instances: Option<Vec<Instance>>,
        #[serde(default)]
        description: Option<String>,
    },
    Enum {
        #[serde(rename = "type")]
        type_name: String,  // Should be "enum"
        repr: String,  // "uint8", "uint16", "uint32"
        variants: HashMap<String, u64>,
        #[serde(default)]
        description: Option<String>,
    },
    DiscriminatedUnion {
        #[serde(rename = "type")]
        type_name: String,  // Should be "discriminated_union"
        discriminator: serde_json::Value,
        variants: Vec<UnionVariant>,
        #[serde(default)]
        description: Option<String>,
    },
    Choice {
        #[serde(rename = "type")]
        type_name: String,  // Should be "choice"
        choices: Vec<ChoiceVariant>,
        #[serde(default)]
        description: Option<String>,
    },
    BackReference {
        #[serde(rename = "type")]
        type_name: String,  // Should be "back_reference"
        storage: String,
        #[serde(default)]
        offset_mask: Option<String>,
        #[serde(default)]
        offset_from: Option<String>,
        target_type: String,
        #[serde(default)]
        endianness: Option<String>,
        #[serde(default)]
        description: Option<String>,
    },
    Array {
        #[serde(rename = "type")]
        type_name: String,  // Should be "array"
        kind: String,
        items: Box<Field>,
        #[serde(default)]
        terminal_variants: Option<Vec<String>>,
        #[serde(default)]
        description: Option<String>,
    },
    Direct {
        #[serde(rename = "type")]
        type_name: String,
        #[serde(default)]
        kind: Option<String>,
        #[serde(default)]
        encoding: Option<String>,
        #[serde(default)]
        length: Option<u32>,
        #[serde(default)]
        length_type: Option<String>,
        #[serde(default)]
        description: Option<String>,
    },
}

impl Field {
    /// The `value_type` when it names a type; `None` for an inline type object.
    pub fn value_type_name(&self) -> Option<&str> {
        self.value_type.as_ref().and_then(|v| v.as_str())
    }

    /// The value of an optional whose type is defined in place, as a field with its name.
    pub fn inline_value(&self) -> Option<Field> {
        let definition = self.value_type.as_ref().filter(|v| v.is_object())?;
        let value: Field = serde_json::from_value(definition.clone()).expect("a valid value_type");
        Some(Field { name: self.name.clone(), ..value })
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct Field {
    #[serde(default)]
    pub name: Option<String>,  // Optional because array items don't have names
    #[serde(rename = "type")]
    pub field_type: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub length: Option<serde_json::Value>,
    #[serde(default)]
    pub length_type: Option<String>,
    #[serde(default)]
    pub item_length_type: Option<String>,  // For length_prefixed_items arrays
    #[serde(default)]
    pub length_field: Option<String>,  // For field_referenced arrays
    #[serde(default)]
    pub items: Option<Box<Field>>,
    #[serde(default)]
    pub encoding: Option<String>,
    #[serde(default)]
    pub conditional: Option<String>,
    #[serde(default)]
    pub endianness: Option<String>,
    #[serde(default)]
    pub value_type: Option<serde_json::Value>,  // Type name, or an inline type object (optional/compressed)
    #[serde(default)]
    pub target_type: Option<String>,  // For back_reference fields: the type of the value it points to
    #[serde(default)]
    pub presence_type: Option<String>,  // For optional fields: "uint8" or "bit"
    #[serde(default)]
    pub align_to: Option<u32>,  // For padding fields
    #[serde(default)]
    pub r#const: Option<serde_json::Value>,  // For const fields
    #[serde(default)]
    pub size: Option<u32>,  // For bit/bitfield fields
    #[serde(default)]
    pub fields: Option<Vec<BitfieldSubfield>>,  // For bitfield sub-fields
    #[serde(default)]
    pub choices: Option<Vec<ChoiceVariant>>,  // For choice types
    #[serde(default, deserialize_with = "union_variants")]
    pub variants: Option<Vec<UnionVariant>>,  // For discriminated_union types
    #[serde(default)]
    pub discriminator: Option<serde_json::Value>,  // For discriminated unions
    #[serde(default)]
    pub computed: Option<serde_json::Value>,  // For computed fields
    #[serde(default)]
    pub length_encoding: Option<String>,  // For byte_length_prefixed arrays
    #[serde(default)]
    pub terminator_value: Option<serde_json::Value>,  // For signature_terminated arrays
    #[serde(default)]
    pub terminator_type: Option<String>,  // For signature_terminated arrays
    #[serde(default)]
    pub terminator_endianness: Option<String>,  // For signature_terminated arrays
    #[serde(default)]
    pub terminal_variants: Option<Vec<String>>,  // For variant_terminated arrays
    #[serde(default)]
    pub count_expr: Option<String>,  // For computed_count arrays
    #[serde(default)]
    pub bit_order: Option<String>,  // For bit fields
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct Instance {
    pub name: String,
    #[serde(rename = "type")]
    pub instance_type: serde_json::Value,  // Can be a string or inline union definition
    #[serde(default)]
    pub position: Option<serde_json::Value>,  // Number, or a field reference string
    #[serde(default)]
    pub size: Option<serde_json::Value>,  // Number, or a field reference string
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct BitfieldSubfield {
    pub name: String,
    pub offset: u32,
    pub size: u32,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct ChoiceVariant {
    #[serde(rename = "type")]
    pub type_name: String,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct UnionVariant {
    #[serde(rename = "type")]
    pub type_name: String,
    #[serde(default)]
    pub when: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct TestCase {
    pub description: String,
    // Absent on decode-error cases (should_error), which carry only bytes.
    #[serde(default, deserialize_with = "float_or_value")]
    pub value: serde_json::Value,
    #[serde(default)]
    pub should_error: Option<bool>,
    #[serde(default, deserialize_with = "optional_float_or_value")]
    pub decoded_value: Option<serde_json::Value>,  // For decode comparison (includes computed fields)
    #[serde(default)]
    pub bytes: Option<Vec<u8>>,  // Optional - some tests only validate bits
    #[serde(default)]
    pub bits: Option<Vec<u8>>,
    #[serde(default)]
    pub should_error_on_encode: Option<bool>,
    /// The code of the error that a `should_error` or `should_error_on_encode` case expects.
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub decode_only: bool,  // Only decode the bytes
    #[serde(default)]
    pub round_trip_only: Option<bool>,  // Skip byte assertion; only assert encode->decode == value
}

/// The variants of a union. Any other field may have a list of type names there,
/// which is documentation and reads as `None`.
fn union_variants<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Vec<UnionVariant>>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Variants {
        Union(Vec<UnionVariant>),
        Documentation(#[allow(dead_code)] Vec<String>),
    }
    Ok(match Variants::deserialize(deserializer)? {
        Variants::Union(variants) => Some(variants),
        Variants::Documentation(_) => None,
    })
}

/// Deserializes a test value. `serde_json::Value` has no number for NaN and the
/// infinities and would turn all three into null, so they become the strings
/// "NaN", "Infinity" and "-Infinity".
pub fn float_or_value<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Value, D::Error> {
    deserializer.deserialize_any(ValueVisitor)
}

fn optional_float_or_value<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    float_or_value(deserializer).map(|value| if value.is_null() { None } else { Some(value) })
}

struct FloatOrValue(Value);

impl<'de> Deserialize<'de> for FloatOrValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        float_or_value(deserializer).map(FloatOrValue)
    }
}

struct ValueVisitor;

impl<'de> Visitor<'de> for ValueVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON5 value")
    }

    fn visit_f64<E>(self, f: f64) -> Result<Value, E> {
        Ok(if f.is_nan() {
            "NaN".into()
        } else if f.is_infinite() {
            if f > 0.0 { "Infinity" } else { "-Infinity" }.into()
        } else {
            f.into()
        })
    }

    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(FloatOrValue(item)) = seq.next_element()? {
            items.push(item);
        }
        Ok(items.into())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Value, A::Error> {
        let mut map = serde_json::Map::new();
        while let Some((key, FloatOrValue(value))) = entries.next_entry::<String, _>()? {
            map.insert(key, value);
        }
        Ok(map.into())
    }
}
