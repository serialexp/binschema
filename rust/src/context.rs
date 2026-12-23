// ABOUTME: Encoding context for computed fields that refer to enclosing structs
// ABOUTME: Holds their fields (`../field`), item positions, the current array item and the
// ABOUTME: compression dictionary for back references (DNS-style)

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use crate::{BinSchemaError, BitStreamEncoder, Result};

/// What an enclosing struct tells the types nested in it about one of its fields.
#[derive(Debug, Clone)]
pub enum FieldValue {
    U8(u8),
    U16(u16),
    U32(u32),
    U64(u64),
    I8(i8),
    I16(i16),
    I32(i32),
    I64(i64),
    F32(f32),
    F64(f64),
    /// The encoded content, of a field that something checksums.
    Bytes(Vec<u8>),
    /// The length, of a field that is only measured.
    Count(usize),
    /// The length, of a field whose size depends on what comes before it in the message.
    Size(Rc<FieldSize>),
    /// The items of an array that something selects from, or adds up the sizes of.
    Items(ByType<Item>),
}

/// What a `length_of` a number gives: the number itself. Fails for one that is negative.
pub fn number_length<T: TryInto<usize> + Copy + std::fmt::Display>(value: T) -> Result<usize> {
    value.try_into().map_err(|_| BinSchemaError::InvalidValue(format!("{} is no length", value)))
}

impl FieldValue {
    /// What a `length_of` or `count_of` this field gives. For a number that is the
    /// number itself, see `number_length`.
    pub fn length(&self) -> Result<usize> {
        Ok(match self {
            FieldValue::U8(v) => usize::from(*v),
            FieldValue::U16(v) => usize::from(*v),
            FieldValue::U32(v) => number_length(*v)?,
            FieldValue::U64(v) => number_length(*v)?,
            FieldValue::I8(v) => number_length(*v)?,
            FieldValue::I16(v) => number_length(*v)?,
            FieldValue::I32(v) => number_length(*v)?,
            FieldValue::I64(v) => number_length(*v)?,
            FieldValue::F32(v) => return Err(BinSchemaError::InvalidValue(format!("the fraction {} is no length", v))),
            FieldValue::F64(v) => return Err(BinSchemaError::InvalidValue(format!("the fraction {} is no length", v))),
            FieldValue::Bytes(bytes) => bytes.len(),
            FieldValue::Count(count) => *count,
            FieldValue::Size(size) => size.size.get(),
            FieldValue::Items(items) => items.len(),
        })
    }

    /// The CRC-32 of this field. Numbers count as little-endian bytes. Fails for
    /// a field of which only the length or the items are known.
    pub fn crc32(&self) -> Result<u32> {
        Ok(match self {
            FieldValue::U8(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::U16(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::U32(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::U64(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::I8(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::I16(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::I32(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::I64(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::F32(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::F64(v) => crate::crc32(&v.to_le_bytes()),
            FieldValue::Bytes(bytes) => crate::crc32(bytes),
            FieldValue::Count(_) | FieldValue::Size(_) | FieldValue::Items(_) => {
                return Err(BinSchemaError::ContextMissing(
                    "crc32_of a field whose content is not known".to_string(),
                ))
            }
        })
    }

    /// The items of type `type_name`, if this is an array.
    pub fn items_of_type(&self, type_name: &str) -> &[Item] {
        match self {
            FieldValue::Items(items) => items.of_type(type_name),
            _ => &[],
        }
    }

    /// The encoded sizes of the items of type `type_name`, added up, for a value that is
    /// encoded with the context `ctx`. None as long as one of them is not known.
    pub fn size_of_type(&self, type_name: &str, ctx: &EncodeContext) -> Option<usize> {
        self.items_of_type(type_name).iter().map(|item| item.encoded_size(ctx)).sum()
    }
}

/// The encoded size of a field that depends on what comes before the field in the message.
/// Until that is written, the size is measured anew as more of the message is known; what
/// counts is the size it is written with.
#[derive(Debug, Default)]
pub struct FieldSize {
    size: Cell<usize>,
    /// Whether a length in the message has this size.
    used: Cell<bool>,
    written: Cell<bool>,
}

impl FieldSize {
    pub fn new() -> Rc<Self> {
        Rc::default()
    }

    /// Before something that may ask for the size.
    pub fn measure(&self, measure: impl FnOnce() -> Result<usize>) -> Result<()> {
        if !self.used.get() && !self.written.get() {
            self.size.set(measure()?);
        }
        Ok(())
    }

    /// The size, for a length that is encoded with the context `ctx`.
    pub fn length(&self, ctx: &EncodeContext, measure: impl FnOnce() -> Result<usize>) -> Result<usize> {
        self.measure(measure)?;
        self.ask(ctx);
        Ok(self.size.get())
    }

    fn ask(&self, ctx: &EncodeContext) {
        if !ctx.measuring {
            self.used.set(true);
        }
    }

    /// The field is written, with this many bits. Fails when a length before it says otherwise.
    pub fn written(&self, bits: usize) -> Result<()> {
        let size = bits.div_ceil(8);
        if self.used.get() && self.size.get() != size {
            return Err(size_changed("a field", self.size.get(), size));
        }
        self.size.set(size);
        self.written.set(true);
        Ok(())
    }
}

/// A field that is encoded to measure it. What that wrote is kept, to be written after the
/// length: encoding the field again would double the work at every level of nesting.
#[derive(Default)]
pub struct HeldContent {
    content: RefCell<Option<BitStreamEncoder>>,
}

impl HeldContent {
    pub fn new() -> Self {
        Self::default()
    }

    /// How many bytes the field takes, which `encode` writes. It goes behind what `encoder`
    /// has, with only whole bytes in between.
    pub fn size(&self, encoder: &BitStreamEncoder, encode: impl FnOnce(&mut BitStreamEncoder) -> Result<()>) -> Result<usize> {
        if let Some(content) = self.content.borrow().as_ref() {
            return Ok(content.content_size());
        }
        let mut content = encoder.new_content();
        encode(&mut content)?;
        let size = content.content_size();
        *self.content.borrow_mut() = Some(content);
        Ok(size)
    }

    /// What the field takes in the message, or None if nothing asked for its size.
    pub fn take(&self) -> Option<BitStreamEncoder> {
        self.content.borrow_mut().take()
    }
}

#[derive(Debug, Clone, Copy)]
struct KnownSize {
    size: usize,
    /// Whether a length in the message has this size.
    used: bool,
}

/// The encoded sizes of the items of an array, for items whose size depends on where they
/// are. They are measured together, in order, by a trial run over the array; see
/// [`EncodeContext::measure_items`]. What counts is the size that an item is written with.
#[derive(Debug, Default)]
pub struct ItemSizes {
    /// Those of the first items, as many as are known.
    known: RefCell<Vec<KnownSize>>,
    /// How many of the items are in the message.
    written: Cell<usize>,
    measuring: Cell<bool>,
}

impl ItemSizes {
    pub fn new() -> Rc<Self> {
        Rc::default()
    }

    fn get(&self, index: usize, ctx: &EncodeContext) -> Option<usize> {
        let mut known = self.known.borrow_mut();
        let item = known.get_mut(index)?;
        item.used |= !ctx.measuring;
        Some(item.size)
    }

    /// A trial run is past the item. Not every trial run is there to measure the items.
    fn measured(&self, index: usize, size: usize) {
        if !self.measuring.get() || index < self.written.get() {
            return;
        }
        let mut known = self.known.borrow_mut();
        match known.get_mut(index) {
            Some(item) if item.used => {}
            Some(item) => item.size = size,
            None => known.push(KnownSize { size, used: false }),
        }
    }

    /// The item is in the message. Fails when a length before it says otherwise.
    fn written(&self, index: usize, size: usize) -> Result<()> {
        let mut known = self.known.borrow_mut();
        match known.get_mut(index) {
            Some(item) if item.used && item.size != size => return Err(size_changed("an item of an array", item.size, size)),
            Some(item) => item.size = size,
            None => known.push(KnownSize { size, used: false }),
        }
        self.written.set(index + 1);
        Ok(())
    }
}

fn size_changed(what: &str, expected: usize, actual: usize) -> BinSchemaError {
    BinSchemaError::InvalidValue(format!(
        "a length says that {} takes {} bytes, but with what is written in between it takes {}",
        what, expected, actual
    ))
}

/// Values that belong to the items of an array, grouped by the type of the item.
#[derive(Debug, Clone)]
pub struct ByType<T> {
    /// An array holds few types, so a list is searched faster than a map.
    groups: Vec<(&'static str, Vec<T>)>,
    len: usize,
}

impl<T> Default for ByType<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> ByType<T> {
    pub fn new() -> Self {
        Self { groups: Vec::new(), len: 0 }
    }

    pub fn push(&mut self, type_name: &'static str, value: T) {
        self.len += 1;
        match self.groups.iter_mut().find(|(name, _)| *name == type_name) {
            Some((_, group)) => group.push(value),
            None => self.groups.push((type_name, vec![value])),
        }
    }

    /// The values for the items of type `type_name`, in the order of the array.
    pub fn of_type(&self, type_name: &str) -> &[T] {
        self.groups.iter().find(|(name, _)| *name == type_name).map_or(&[], |(_, group)| group)
    }

    /// The number of items of all types.
    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
}

/// An array item, as far as a selector such as `../items[first<T>].payload` reads it.
#[derive(Debug, Clone)]
pub struct Item {
    encoded_size: EncodedSize,
    fields: Vec<(&'static str, FieldValue)>,
}

#[derive(Debug, Clone)]
enum EncodedSize {
    Known(usize),
    /// It depends on where the item is, which is this one of the array.
    Placed(Rc<ItemSizes>, usize),
}

impl Item {
    pub fn new(encoded_size: usize, fields: Vec<(&'static str, FieldValue)>) -> Self {
        Self { encoded_size: EncodedSize::Known(encoded_size), fields }
    }

    /// The item at `index` of an array with these sizes, which are measured later.
    pub fn placed(sizes: &Rc<ItemSizes>, index: usize, fields: Vec<(&'static str, FieldValue)>) -> Self {
        Self { encoded_size: EncodedSize::Placed(Rc::clone(sizes), index), fields }
    }

    /// The encoded size, for a length that is encoded with the context `ctx`. None as long as
    /// it is not known, which may be since this is asked to measure it.
    pub fn encoded_size(&self, ctx: &EncodeContext) -> Option<usize> {
        match &self.encoded_size {
            EncodedSize::Known(size) => Some(*size),
            EncodedSize::Placed(sizes, index) => sizes.get(*index, ctx),
        }
    }

    pub fn field(&self, name: &str) -> Option<&FieldValue> {
        self.fields.iter().find(|(field, _)| *field == name).map(|(_, value)| value)
    }
}

/// The fields of an enclosing struct. The structs around that one follow in `outer`.
#[derive(Debug)]
struct ParentFrame {
    fields: Vec<(&'static str, FieldValue)>,
    outer: Option<Rc<ParentFrame>>,
}

/// Offsets in the output, of a field of an enclosing struct.
#[derive(Debug)]
enum Offsets {
    /// Where the field starts.
    Field(usize),
    /// Where the items of the array start.
    Items(ByType<usize>),
}

#[derive(Debug)]
struct TrackedOffsets {
    name: &'static str,
    /// How many structs are around the value of the field.
    depth: usize,
    offsets: Offsets,
    outer: Option<Rc<TrackedOffsets>>,
}

/// Encoded values and the offsets they were written at.
#[derive(Debug, Default)]
struct CompressionDictionary {
    offsets: RefCell<HashMap<Vec<u8>, usize>>,
    /// The dictionary of the real encode, for one that only measures: what
    /// measuring adds would be wrong there, since its bytes are discarded.
    measured_from: Option<Rc<CompressionDictionary>>,
}

impl CompressionDictionary {
    fn get(&self, encoded: &[u8]) -> Option<usize> {
        let own = self.offsets.borrow().get(encoded).copied();
        own.or_else(|| self.measured_from.as_ref()?.get(encoded))
    }
}

/// The array item being encoded.
#[derive(Debug, Clone, Copy)]
struct CurrentItem {
    array: &'static str,
    /// How many structs are around the array.
    depth: usize,
    index: usize,
    /// How many items of the same type come before it.
    occurrence: usize,
}

/// What encoding a value takes from the values around it. A struct passes its
/// nested types a context extended with its own fields. Cloning is cheap: the
/// parts that can be large are shared.
#[derive(Debug, Clone, Default)]
pub struct EncodeContext {
    parents: Option<Rc<ParentFrame>>,
    depth: usize,
    tracked: Option<Rc<TrackedOffsets>>,
    current_item: Option<CurrentItem>,
    /// The field that holds the value, for one that is an array with a type of its own.
    array_name: &'static str,
    dictionary: Option<Rc<CompressionDictionary>>,
    /// True when the encode only measures the value (its size, or the offsets of what
    /// precedes it) and its bytes are discarded. Selector lookups that cannot resolve yet
    /// then yield a placeholder instead of an error; see `corresponding_position`.
    measuring: bool,
    /// True when no back reference is written, and every value in full.
    in_full: bool,
}

impl EncodeContext {
    /// Create a new empty context
    pub fn new() -> Self {
        Self::default()
    }

    /// Create an empty context for a measuring encode (see the `measuring` field).
    pub fn measuring() -> Self {
        Self { measuring: true, ..Self::default() }
    }

    /// This context with an empty compression dictionary, for a value that may hold
    /// back references.
    pub fn with_compression(self) -> Self {
        Self { dictionary: Some(Rc::default()), ..self }
    }

    /// This context for a measuring encode. It knows all that this one does, so the
    /// measured size matches the real encode, but leaves the compression dictionary
    /// of this one alone.
    pub fn as_measuring(&self) -> Self {
        let dictionary = self.dictionary.as_ref().map(|dictionary| {
            Rc::new(CompressionDictionary {
                measured_from: Some(Rc::clone(dictionary)),
                ..CompressionDictionary::default()
            })
        });
        Self { measuring: true, dictionary, ..self.clone() }
    }

    /// This context for encoding a value without any back reference in it, which gives the
    /// bytes that `compression_offset` finds it by.
    pub fn in_full(&self) -> Self {
        Self { measuring: true, in_full: true, dictionary: None, ..self.clone() }
    }

    /// Whether back references can point to anything, and values are not all written in full.
    pub fn has_compression(&self) -> bool {
        self.dictionary.is_some()
    }

    /// Whether this encode only measures; see the `measuring` field.
    pub fn is_measuring(&self) -> bool {
        self.measuring
    }

    /// Whether this encodes a value without any back reference in it; see `in_full`.
    pub fn is_in_full(&self) -> bool {
        self.in_full
    }

    /// Whether only the number of bytes matters, so that lengths of a fixed width need no
    /// value. What back references are looked up by is measured too, but has to be exact.
    pub fn only_sizes(&self) -> bool {
        self.measuring && !self.in_full
    }

    // === Fields of enclosing structs ===

    /// The context for the types nested in a struct with these fields.
    pub fn extend_with_parent(&self, fields: Vec<(&'static str, FieldValue)>) -> Self {
        Self {
            parents: Some(Rc::new(ParentFrame { fields, outer: self.parents.clone() })),
            depth: self.depth + 1,
            ..self.clone()
        }
    }

    /// A field of the struct `levels_up` levels up, where 1 is the one directly
    /// around the value. None if there is no such struct, or it has no such field.
    pub fn get_parent_field(&self, levels_up: usize, field_name: &str) -> Option<&FieldValue> {
        let mut frame = self.parents.as_ref()?;
        for _ in 1..levels_up {
            frame = frame.outer.as_ref()?;
        }
        let (_, value) = frame.fields.iter().find(|(name, _)| *name == field_name)?;
        if let FieldValue::Size(size) = value {
            size.ask(self);
        }
        Some(value)
    }

    // === Offsets of the fields and array items of enclosing structs ===

    /// This context with the offset that the field `name` of the innermost struct starts at.
    pub fn with_field_position(self, name: &'static str, position: usize) -> Self {
        self.with_offsets(name, Offsets::Field(position))
    }

    /// This context with the offsets that the items of the array `array` of the innermost
    /// struct start at.
    pub fn with_positions(self, array: &'static str, positions: ByType<usize>) -> Self {
        self.with_offsets(array, Offsets::Items(positions))
    }

    fn with_offsets(self, name: &'static str, offsets: Offsets) -> Self {
        let entry = TrackedOffsets { name, depth: self.depth, offsets, outer: self.tracked.clone() };
        Self { tracked: Some(Rc::new(entry)), ..self }
    }

    fn tracked_offsets(&self) -> impl Iterator<Item = &TrackedOffsets> {
        std::iter::successors(self.tracked.as_deref(), |entry| entry.outer.as_deref())
    }

    /// The offset of a field of the struct `levels_up` levels up, where 1 is the one
    /// directly around the value.
    pub fn field_position(&self, levels_up: usize, field_name: &str) -> Option<usize> {
        self.tracked_offsets().find_map(|entry| match entry.offsets {
            Offsets::Field(position) if entry.name == field_name && entry.depth + levels_up == self.depth + 1 => Some(position),
            _ => None,
        })
    }

    /// The offsets of the items of type `type_name` in the closest array `array`, and how
    /// many structs are around that. None if no such array is around this value.
    fn positions_of(&self, array: &str, type_name: &str) -> Option<(&[usize], usize)> {
        self.tracked_offsets().find_map(|entry| match &entry.offsets {
            Offsets::Items(positions) if entry.name == array => Some((positions.of_type(type_name), entry.depth)),
            _ => None,
        })
    }

    /// The offset of the first item of type `type_name`
    pub fn first_position(&self, array: &str, type_name: &str) -> Option<usize> {
        self.positions_of(array, type_name)?.0.first().copied()
    }

    /// The offset of the last item of type `type_name`
    pub fn last_position(&self, array: &str, type_name: &str) -> Option<usize> {
        self.positions_of(array, type_name)?.0.last().copied()
    }

    /// The offset of the item that corresponding<Type> picks for the current item.
    ///
    /// Errors when there is none: the value is encoded outside an array, or there are
    /// fewer items of that type. While measuring, positions may not be tracked yet, so
    /// an unresolved lookup yields 0, which fits every field type.
    pub fn corresponding_position(&self, array: &str, type_name: &str) -> Result<usize> {
        let (positions, depth) = self.positions_of(array, type_name).unwrap_or((&[], 0));
        let index = self.item_index(array, depth)?;
        match positions.get(index) {
            Some(position) => Ok(*position),
            None if self.measuring => Ok(0),
            None => Err(BinSchemaError::InvalidValue(format!(
                "corresponding<{}> selector: index {} out of bounds ('{}' has {} of them)",
                type_name,
                index,
                array,
                positions.len()
            ))),
        }
    }

    // === The current array item, for corresponding<Type> ===

    /// This context for the value of the field `name`, which is an array with a type of its own.
    pub fn with_array_name(&self, name: &'static str) -> Self {
        Self { array_name: name, ..self.clone() }
    }

    /// The field that this value, an array with a type of its own, is in. Empty when it is
    /// not directly in a field.
    pub fn array_name(&self) -> &'static str {
        self.array_name
    }

    /// Start encoding the items of the array `array` of the innermost struct.
    pub fn iterate(&self, array: &'static str) -> ArrayContext {
        ArrayContext { context: self.with_array_name(""), array, index: 0, seen: Vec::new(), sizes: self.item_sizes(array).cloned() }
    }

    /// Where the array `array` of the innermost struct keeps the sizes of its items. None if
    /// nothing asks for them, or they do not depend on where the items are.
    fn item_sizes(&self, array: &str) -> Option<&Rc<ItemSizes>> {
        let (_, value) = self.parents.as_ref()?.fields.iter().find(|(name, _)| *name == array)?;
        let FieldValue::Items(items) = value else { return None };
        match &items.groups.first()?.1.first()?.encoded_size {
            EncodedSize::Placed(sizes, _) => Some(sizes),
            EncodedSize::Known(_) => None,
        }
    }

    /// Before something that may ask for the sizes of the items of the array `array` of the
    /// innermost struct. `encode` makes a trial run over the array.
    pub fn measure_items(&self, array: &str, encode: impl FnOnce() -> Result<()>) -> Result<()> {
        let Some(sizes) = self.item_sizes(array) else { return Ok(()) };
        sizes.measuring.set(true);
        let result = encode();
        sizes.measuring.set(false);
        result
    }

    /// Which item of its type a corresponding<Type> selector picks from the field `array` of
    /// the struct `levels_up` levels up. Within one array the nth item of a type goes with the
    /// nth item of another; between arrays, items with the same index go together.
    pub fn correlation_index(&self, levels_up: usize, array: &str) -> Result<usize> {
        self.item_index(array, (self.depth + 1).saturating_sub(levels_up))
    }

    /// The same for an array with `depth` structs around it.
    fn item_index(&self, array: &str, depth: usize) -> Result<usize> {
        match self.current_item {
            Some(item) if item.array == array && item.depth == depth => Ok(item.occurrence),
            Some(item) => Ok(item.index),
            None if self.measuring => Ok(0),
            None => Err(BinSchemaError::ContextMissing(format!(
                "corresponding selector on '{}' used outside of an array",
                array
            ))),
        }
    }

    // === Compression dictionary for back_reference encoding ===

    /// The offset at which the same bytes were written before.
    pub fn compression_offset(&self, encoded: &[u8]) -> Option<usize> {
        self.dictionary.as_ref()?.get(encoded)
    }

    /// How far before the end of a pointer of `size` bytes, written next with `encoder`,
    /// the same bytes were written before. A value that is only measured may seem to come
    /// before its target, which then counts as no distance.
    pub fn compression_distance(&self, encoded: &[u8], encoder: &BitStreamEncoder, size: usize) -> Option<usize> {
        Some((encoder.byte_offset() + size).saturating_sub(self.compression_offset(encoded)?))
    }

    /// Remember that these bytes are written next with `encoder`, for the back references
    /// that follow. If they were written before, those keep pointing there.
    pub fn record_compression(&self, encoded: &[u8], encoder: &BitStreamEncoder) {
        if self.compression_offset(encoded).is_none() {
            self.record_latest_compression(encoded, encoder);
        }
    }

    /// `record_compression` for back references that point to the latest place. A value
    /// that starts in the middle of a byte has no offset to point to.
    pub fn record_latest_compression(&self, encoded: &[u8], encoder: &BitStreamEncoder) {
        if let Some(dictionary) = self.dictionary.as_ref().filter(|_| encoder.bit_offset() % 8 == 0) {
            dictionary.offsets.borrow_mut().insert(encoded.to_vec(), encoder.byte_offset());
        }
    }
}

/// The context for one array item after another; see [`EncodeContext::iterate`].
#[derive(Debug)]
pub struct ArrayContext {
    context: EncodeContext,
    array: &'static str,
    index: usize,
    /// The number of items of each type so far.
    seen: Vec<(&'static str, usize)>,
    sizes: Option<Rc<ItemSizes>>,
}

impl ArrayContext {
    /// The context for the next item, which is of type `type_name`.
    pub fn next_item(&mut self, type_name: &'static str) -> &EncodeContext {
        let group = match self.seen.iter().position(|(name, _)| *name == type_name) {
            Some(group) => group,
            None => {
                self.seen.push((type_name, 0));
                self.seen.len() - 1
            }
        };
        let occurrence = self.seen[group].1;
        self.context.current_item = Some(CurrentItem {
            array: self.array,
            depth: self.context.depth,
            index: self.index,
            occurrence,
        });
        self.seen[group].1 += 1;
        self.index += 1;
        &self.context
    }

    /// The item that `next_item` started is written, with this many bits. Fails when a length
    /// before it says otherwise.
    pub fn item_written(&self, bits: usize) -> Result<()> {
        let Some(sizes) = &self.sizes else { return Ok(()) };
        let (index, size) = (self.index - 1, bits.div_ceil(8));
        if self.context.measuring {
            sizes.measured(index, size);
            return Ok(());
        }
        sizes.written(index, size)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn positions(entries: &[(&'static str, usize)]) -> ByType<usize> {
        let mut positions = ByType::new();
        for (type_name, position) in entries {
            positions.push(type_name, *position);
        }
        positions
    }

    #[test]
    fn parent_fields_are_found_by_level() {
        let outer = EncodeContext::new().extend_with_parent(vec![("payload", FieldValue::Count(4))]);
        let inner = outer.extend_with_parent(vec![("header", FieldValue::U32(42))]);

        assert_eq!(inner.get_parent_field(1, "header").unwrap().length().unwrap(), 42);
        assert_eq!(inner.get_parent_field(2, "payload").unwrap().length().unwrap(), 4);
        assert!(inner.get_parent_field(1, "payload").is_none());
        assert!(inner.get_parent_field(3, "payload").is_none());
        assert!(outer.get_parent_field(1, "header").is_none());
        assert!(EncodeContext::new().get_parent_field(1, "header").is_none());
    }

    #[test]
    fn checksums_need_the_content() {
        assert_eq!(FieldValue::Bytes(b"123456789".to_vec()).crc32().unwrap(), 0xCBF4_3926);
        assert_eq!(FieldValue::U16(0x3231).crc32().unwrap(), crate::crc32(b"12"));
        assert!(FieldValue::Count(9).crc32().is_err());
    }

    #[test]
    fn items_are_grouped_by_type() {
        let mut items = ByType::new();
        items.push("A", Item::new(3, vec![("payload", FieldValue::Count(1))]));
        items.push("B", Item::new(5, vec![]));
        items.push("A", Item::new(4, vec![("payload", FieldValue::Count(2))]));
        let value = FieldValue::Items(items);

        assert_eq!(value.length().unwrap(), 3);
        let ctx = EncodeContext::new();
        assert_eq!(value.size_of_type("A", &ctx), Some(7));
        assert_eq!(value.size_of_type("C", &ctx), Some(0));
        assert_eq!(value.items_of_type("A").last().unwrap().field("payload").unwrap().length().unwrap(), 2);
        assert!(value.items_of_type("B")[0].field("payload").is_none());
    }

    #[test]
    fn positions_come_from_the_closest_array_of_that_name() {
        let outer = EncodeContext::new().with_positions("blocks", positions(&[("Data", 7), ("Data", 19)]));
        assert_eq!(outer.first_position("blocks", "Data"), Some(7));
        assert_eq!(outer.last_position("blocks", "Data"), Some(19));
        assert_eq!(outer.first_position("blocks", "Index"), None);

        let inner = outer.clone().with_positions("blocks", positions(&[("Index", 2)]));
        assert_eq!(inner.first_position("blocks", "Index"), Some(2));
        assert_eq!(inner.first_position("blocks", "Data"), None);
        assert_eq!(outer.first_position("blocks", "Data"), Some(7));
    }

    #[test]
    fn corresponding_goes_by_occurrence_within_an_array_and_by_index_between_arrays() {
        let ctx = EncodeContext::new()
            .with_positions("blocks", positions(&[("Data", 7), ("Data", 19), ("Data", 30)]));

        let mut blocks = ctx.iterate("blocks");
        blocks.next_item("Data");
        blocks.next_item("Index");
        assert_eq!(blocks.next_item("Index").corresponding_position("blocks", "Data").unwrap(), 19);

        let mut other = ctx.iterate("other");
        other.next_item("Data");
        other.next_item("Index");
        assert_eq!(other.next_item("Index").corresponding_position("blocks", "Data").unwrap(), 30);
        assert!(matches!(
            other.next_item("Index").corresponding_position("blocks", "Data"),
            Err(BinSchemaError::InvalidValue(_))
        ));
    }

    #[test]
    fn an_array_of_the_same_name_further_out_is_another_array() {
        let outer = EncodeContext::new().extend_with_parent(vec![]);
        let mut boxes = outer.iterate("items");
        boxes.next_item("Box");
        boxes.next_item("Lid");
        let inner = boxes.next_item("Lid").extend_with_parent(vec![]).with_positions("items", positions(&[("Data", 7), ("Data", 9), ("Data", 12)]));
        assert_eq!(inner.corresponding_position("items", "Data").unwrap(), 12);
        assert_eq!(inner.correlation_index(1, "items").unwrap(), 2);
        assert_eq!(inner.correlation_index(2, "items").unwrap(), 1);
    }

    #[test]
    fn field_positions_are_found_by_level() {
        let outer = EncodeContext::new().extend_with_parent(vec![]).with_field_position("body", 3);
        let inner = outer.extend_with_parent(vec![]).with_field_position("body", 8);
        assert_eq!(inner.field_position(1, "body"), Some(8));
        assert_eq!(inner.field_position(2, "body"), Some(3));
        assert_eq!(inner.field_position(3, "body"), None);
        assert_eq!(inner.field_position(1, "other"), None);
    }

    #[test]
    fn a_named_array_knows_its_field_but_its_items_do_not() {
        let ctx = EncodeContext::new().with_array_name("sections");
        assert_eq!(ctx.array_name(), "sections");
        assert_eq!(ctx.iterate(ctx.array_name()).next_item("Block").array_name(), "");
    }

    #[test]
    fn corresponding_fails_outside_an_array() {
        assert!(matches!(
            EncodeContext::new().corresponding_position("blocks", "Data"),
            Err(BinSchemaError::ContextMissing(_))
        ));
    }

    #[test]
    fn measuring_yields_placeholders_and_survives_derived_contexts() {
        let ctx = EncodeContext::measuring();
        assert_eq!(ctx.corresponding_position("blocks", "Data").unwrap(), 0);
        assert!(ctx.extend_with_parent(vec![]).is_measuring());
        assert!(ctx.iterate("blocks").next_item("Data").is_measuring());
        assert!(!EncodeContext::new().is_measuring());

        let tracked = EncodeContext::new().with_positions("blocks", positions(&[("Data", 7)]));
        assert_eq!(tracked.as_measuring().corresponding_position("blocks", "Data").unwrap(), 7);
    }

    fn encoder_at(offset: usize) -> BitStreamEncoder {
        let mut encoder = BitStreamEncoder::new(crate::BitOrder::MsbFirst);
        encoder.write_slice(&vec![0; offset]);
        encoder
    }

    #[test]
    fn compression_keeps_the_first_offset() {
        let ctx = EncodeContext::new().with_compression();
        ctx.record_compression(b"name", &encoder_at(12));
        ctx.record_compression(b"name", &encoder_at(40));
        assert_eq!(ctx.compression_offset(b"name"), Some(12));
        assert_eq!(ctx.compression_offset(b"other"), None);

        let without = EncodeContext::new();
        without.record_compression(b"name", &encoder_at(12));
        assert_eq!(without.compression_offset(b"name"), None);
    }

    #[test]
    fn compression_distance_is_to_the_latest_offset() {
        let ctx = EncodeContext::new().with_compression();
        ctx.record_latest_compression(b"name", &encoder_at(12));
        ctx.record_latest_compression(b"name", &encoder_at(40));
        assert_eq!(ctx.compression_distance(b"name", &encoder_at(45), 2), Some(7));
        assert_eq!(ctx.compression_distance(b"name", &encoder_at(0), 2), Some(0));
        assert_eq!(ctx.compression_distance(b"other", &encoder_at(45), 2), None);
    }

    #[test]
    fn nothing_to_point_to_in_a_value_in_full() {
        let ctx = EncodeContext::new().with_compression();
        ctx.record_compression(b"name", &encoder_at(12));
        let in_full = ctx.in_full();
        assert!(ctx.has_compression() && !in_full.has_compression());
        in_full.record_compression(b"other", &encoder_at(3));
        assert_eq!(in_full.compression_offset(b"name"), None);
        assert_eq!(ctx.compression_offset(b"other"), None);
    }

    #[test]
    fn only_a_trial_run_needs_no_more_than_sizes() {
        let ctx = EncodeContext::new().with_compression();
        assert!(!ctx.only_sizes());
        assert!(ctx.as_measuring().only_sizes());
        assert!(!ctx.in_full().only_sizes());
        assert!(!ctx.in_full().as_measuring().extend_with_parent(vec![]).only_sizes());
    }

    #[test]
    fn held_content_is_encoded_once() {
        let mut encoder = BitStreamEncoder::new(crate::BitOrder::MsbFirst);
        encoder.write_bits(1, 3).unwrap();
        let held = HeldContent::new();
        assert!(held.take().is_none());
        let size = held.size(&encoder, |content| content.write_bits(0x1FF, 9));
        assert_eq!(size.unwrap(), 2);
        assert_eq!(held.size(&encoder, |_| unreachable!()).unwrap(), 2);
        encoder.append_content(&held.take().unwrap());
        assert_eq!(encoder.finish(), [0x3F, 0xF0]);
    }

    #[test]
    fn compression_skips_what_starts_mid_byte() {
        let ctx = EncodeContext::new().with_compression();
        let mut encoder = encoder_at(12);
        encoder.write_bits(1, 4).unwrap();
        ctx.record_compression(b"name", &encoder);
        assert_eq!(ctx.compression_offset(b"name"), None);
    }

    #[test]
    fn a_field_size_is_what_the_field_was_written_with() {
        let ctx = EncodeContext::new();
        let size = FieldSize::new();
        assert_eq!(size.length(&ctx, || Ok(4)).unwrap(), 4);
        size.written(32).unwrap();
        assert_eq!(size.length(&ctx, || Ok(2)).unwrap(), 4);

        // Two bytes, where a length before it says four
        let size = FieldSize::new();
        size.length(&ctx, || Ok(4)).unwrap();
        assert!(size.written(16).is_err());

        // What a trial run asks for does not get into the message
        let size = FieldSize::new();
        assert_eq!(size.length(&ctx.as_measuring(), || Ok(4)).unwrap(), 4);
        size.written(17).unwrap();
        assert_eq!(size.length(&ctx, || Ok(4)).unwrap(), 3);
    }

    #[test]
    fn a_nested_type_that_asks_for_a_field_size_uses_it() {
        let size = FieldSize::new();
        size.measure(|| Ok(4)).unwrap();
        let ctx = EncodeContext::new().extend_with_parent(vec![("name", FieldValue::Size(Rc::clone(&size)))]);
        assert_eq!(ctx.as_measuring().get_parent_field(1, "name").unwrap().length().unwrap(), 4);
        size.measure(|| Ok(2)).unwrap();
        assert_eq!(ctx.get_parent_field(1, "name").unwrap().length().unwrap(), 2);
        assert!(size.written(32).is_err());
    }

    /// A context with an array `items` of two items, whose sizes are not known.
    fn with_placed_items() -> EncodeContext {
        let sizes = ItemSizes::new();
        let mut items = ByType::new();
        items.push("A", Item::placed(&sizes, 0, vec![]));
        items.push("B", Item::placed(&sizes, 1, vec![]));
        EncodeContext::new().extend_with_parent(vec![("items", FieldValue::Items(items))])
    }

    fn write_items(ctx: &EncodeContext, bits: [usize; 2]) -> Result<()> {
        let mut items = ctx.iterate("items");
        items.next_item("A");
        items.item_written(bits[0])?;
        items.next_item("B");
        items.item_written(bits[1])
    }

    fn size_of(ctx: &EncodeContext, type_name: &str) -> Option<usize> {
        ctx.get_parent_field(1, "items").unwrap().size_of_type(type_name, ctx)
    }

    #[test]
    fn items_are_measured_by_the_trial_run_for_that() {
        let ctx = with_placed_items();
        let trial = ctx.as_measuring();
        write_items(&trial, [8, 8]).unwrap();
        assert_eq!(size_of(&trial, "A"), None);

        ctx.measure_items("items", || write_items(&trial, [16, 17])).unwrap();
        assert_eq!((size_of(&trial, "A"), size_of(&trial, "B")), (Some(2), Some(3)));
        write_items(&trial, [8, 8]).unwrap();
        assert_eq!(size_of(&trial, "A"), Some(2));

        // Nothing in the message has those sizes yet
        write_items(&ctx, [24, 32]).unwrap();
        assert_eq!((size_of(&ctx, "A"), size_of(&ctx, "B")), (Some(3), Some(4)));
    }

    #[test]
    fn a_wrong_size_in_front_of_an_item_is_an_error() {
        let ctx = with_placed_items();
        ctx.measure_items("items", || write_items(&ctx.as_measuring(), [16, 24])).unwrap();
        assert_eq!(size_of(&ctx, "B"), Some(3));
        // By now the message has the size of B, but not that of A
        ctx.measure_items("items", || write_items(&ctx.as_measuring(), [8, 8])).unwrap();
        assert_eq!((size_of(&ctx.as_measuring(), "A"), size_of(&ctx, "B")), (Some(1), Some(3)));
        assert!(write_items(&ctx, [8, 8]).is_err());
        assert!(write_items(&ctx, [32, 24]).is_ok());
    }

    #[test]
    fn measuring_reads_the_dictionary_but_does_not_add_to_it() {
        let ctx = EncodeContext::new().with_compression();
        ctx.record_compression(b"name", &encoder_at(12));
        let measuring = ctx.as_measuring();
        measuring.record_compression(b"other", &encoder_at(3));
        assert_eq!(measuring.compression_offset(b"name"), Some(12));
        assert_eq!(measuring.compression_offset(b"other"), Some(3));
        assert_eq!(ctx.compression_offset(b"other"), None);
    }
}
