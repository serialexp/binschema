// ABOUTME: Bit-level stream operations for encoding and decoding binary data
// ABOUTME: Supports MSB-first and LSB-first bit ordering with byte-aligned operations

use crate::{BinSchemaError, Result};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Endianness {
    BigEndian,
    LittleEndian,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BitOrder {
    MsbFirst,
    LsbFirst,
}

/// Encoder for writing bit-level data to a byte stream
pub struct BitStreamEncoder {
    buffer: Vec<u8>,
    current_byte: u8,
    bit_position: u8,
    /// Bits of the first byte that come before the output of this encoder.
    start_bit: u8,
    bit_order: BitOrder,
    /// Where the buffer goes in the output, for content that is encoded apart
    /// from what precedes it.
    base_offset: usize,
}

impl BitStreamEncoder {
    #[inline]
    pub fn new(bit_order: BitOrder) -> Self {
        Self {
            buffer: Vec::with_capacity(64),
            current_byte: 0,
            bit_position: 0,
            start_bit: 0,
            bit_order,
            base_offset: 0,
        }
    }

    #[inline]
    pub fn with_capacity(capacity: usize, bit_order: BitOrder) -> Self {
        Self {
            buffer: Vec::with_capacity(capacity),
            current_byte: 0,
            bit_position: 0,
            start_bit: 0,
            bit_order,
            base_offset: 0,
        }
    }

    /// An empty encoder for content that starts at the bit this one is at.
    pub(crate) fn new_content(&self) -> Self {
        let mut content = Self::new(self.bit_order);
        self.begin_content(&mut content, self.byte_offset());
        content
    }

    /// Empty `content`, keeping its allocation, for content that goes behind its own
    /// length. It starts at the bit this encoder is at, which is also where the content
    /// will start: the length in between is a whole number of bytes. `base_offset` is
    /// where it goes in the output, which `byte_offset` counts from. `append_content`
    /// adds what it wrote.
    #[inline]
    pub fn begin_content(&self, content: &mut BitStreamEncoder, base_offset: usize) {
        content.clear();
        content.bit_position = self.bit_position;
        content.start_bit = self.bit_position;
        content.base_offset = base_offset;
    }

    /// Add what `content` wrote, behind the length that was written since `begin_content`.
    #[inline]
    pub fn append_content(&mut self, content: &BitStreamEncoder) {
        // The byte that the length ends in is the one that the content starts in
        if !content.buffer.is_empty() {
            let first = self.buffer.len();
            self.buffer.extend_from_slice(&content.buffer);
            self.buffer[first] |= self.current_byte;
            self.current_byte = 0;
        }
        self.current_byte |= content.current_byte;
        self.bit_position = content.bit_position;
    }

    /// An empty encoder that goes on where this one is, also in the middle of a byte. For
    /// finding out where values will go, by writing them there first.
    pub fn continued(&self) -> Self {
        Self {
            buffer: Vec::new(),
            current_byte: self.current_byte,
            bit_position: self.bit_position,
            start_bit: self.bit_position,
            bit_order: self.bit_order,
            base_offset: self.byte_offset(),
        }
    }

    /// Go on `bytes` further, without writing them.
    #[inline]
    pub fn skip(&mut self, bytes: usize) {
        self.base_offset += bytes;
    }

    /// Drop the bytes written so far, when only the offset matters.
    #[inline]
    pub fn forget_written(&mut self) {
        self.base_offset += self.buffer.len();
        self.buffer.clear();
    }

    /// Reset the encoder for reuse without deallocating the internal buffer.
    #[inline]
    pub fn clear(&mut self) {
        self.buffer.clear();
        self.current_byte = 0;
        self.bit_position = 0;
        self.start_bit = 0;
        self.base_offset = 0;
    }

    /// Returns a reference to the encoded bytes so far.
    #[inline]
    pub fn buffer(&self) -> &[u8] {
        &self.buffer
    }

    /// Writes `value` in `num_bits` bits. Fails if it needs more, or if `num_bits` is not 1 to 64.
    #[inline]
    pub fn write_bits(&mut self, value: u64, num_bits: u8) -> Result<()> {
        if num_bits == 0 || num_bits > 64 {
            return Err(BinSchemaError::InvalidValue(format!("Invalid bit size: {} (must be 1-64)", num_bits)));
        }

        if num_bits < 64 && value >> num_bits != 0 {
            return Err(BinSchemaError::InvalidValue(format!("{} does not fit in {} bits", value, num_bits)));
        }

        // Fast path: MSB-first writes of <=8 bits that fit in current byte
        if self.bit_order == BitOrder::MsbFirst && num_bits <= 8 {
            let bits_available = 8 - self.bit_position;
            if num_bits <= bits_available {
                self.current_byte |= (value as u8) << (bits_available - num_bits);
                self.bit_position += num_bits;
                if self.bit_position == 8 {
                    self.flush_byte();
                }
                return Ok(());
            }
        }

        for i in 0..num_bits {
            let bit_index = match self.bit_order {
                BitOrder::MsbFirst => num_bits - 1 - i,
                BitOrder::LsbFirst => i,
            };
            let bit = ((value >> bit_index) & 1) as u8;

            self.write_single_bit(bit);
        }
        Ok(())
    }

    /// Writes `value` as a two's complement number of `num_bits` bits. Fails if such a
    /// number cannot hold it, or if `num_bits` is not 1 to 64.
    #[inline]
    pub fn write_signed_bits(&mut self, value: i64, num_bits: u8) -> Result<()> {
        if num_bits == 0 || num_bits > 64 {
            return Err(BinSchemaError::InvalidValue(format!("Invalid bit size: {} (must be 1-64)", num_bits)));
        }
        let unused = 64 - num_bits;
        if (value << unused) >> unused != value {
            return Err(BinSchemaError::InvalidValue(format!("{} does not fit in {} signed bits", value, num_bits)));
        }
        self.write_bits(((value as u64) << unused) >> unused, num_bits)
    }

    #[inline]
    fn write_single_bit(&mut self, bit: u8) {
        let bit_index = match self.bit_order {
            BitOrder::MsbFirst => 7 - self.bit_position,
            BitOrder::LsbFirst => self.bit_position,
        };

        if bit != 0 {
            self.current_byte |= 1 << bit_index;
        }

        self.bit_position += 1;

        if self.bit_position == 8 {
            self.flush_byte();
        }
    }

    #[inline]
    fn flush_byte(&mut self) {
        self.buffer.push(self.current_byte);
        self.current_byte = 0;
        self.bit_position = 0;
    }

    /// Writes bytes that were encoded before.
    #[inline]
    pub fn write_slice(&mut self, bytes: &[u8]) {
        if self.bit_position == 0 {
            self.buffer.extend_from_slice(bytes);
        } else {
            for byte in bytes {
                self.write_uint8(*byte);
            }
        }
    }

    /// Fills up a partly written last byte with zero bits.
    #[inline]
    pub fn pad_to_byte(&mut self) {
        if self.bit_position > 0 {
            self.flush_byte();
        }
    }

    #[inline]
    pub fn write_uint8(&mut self, value: u8) {
        if self.bit_position == 0 {
            // Byte-aligned: write directly (same as TypeScript fast path)
            self.buffer.push(value);
        } else {
            // Not byte-aligned: write LSB-first to match TypeScript behavior.
            // When a byte value crosses a bit boundary, the bits are written
            // starting from the LSB of the value.
            for i in 0..8u8 {
                let bit = (value >> i) & 1;
                self.write_single_bit(bit);
            }
        }
    }

    #[inline]
    pub fn write_uint16(&mut self, value: u16, endianness: Endianness) {
        if self.bit_position == 0 {
            let bytes = match endianness {
                Endianness::BigEndian => value.to_be_bytes(),
                Endianness::LittleEndian => value.to_le_bytes(),
            };
            self.buffer.extend_from_slice(&bytes);
            return;
        }
        match endianness {
            Endianness::BigEndian => {
                self.write_uint8((value >> 8) as u8);
                self.write_uint8(value as u8);
            }
            Endianness::LittleEndian => {
                self.write_uint8(value as u8);
                self.write_uint8((value >> 8) as u8);
            }
        }
    }

    #[inline]
    pub fn write_uint32(&mut self, value: u32, endianness: Endianness) {
        if self.bit_position == 0 {
            let bytes = match endianness {
                Endianness::BigEndian => value.to_be_bytes(),
                Endianness::LittleEndian => value.to_le_bytes(),
            };
            self.buffer.extend_from_slice(&bytes);
            return;
        }
        match endianness {
            Endianness::BigEndian => {
                self.write_uint8((value >> 24) as u8);
                self.write_uint8((value >> 16) as u8);
                self.write_uint8((value >> 8) as u8);
                self.write_uint8(value as u8);
            }
            Endianness::LittleEndian => {
                self.write_uint8(value as u8);
                self.write_uint8((value >> 8) as u8);
                self.write_uint8((value >> 16) as u8);
                self.write_uint8((value >> 24) as u8);
            }
        }
    }

    #[inline]
    pub fn write_uint64(&mut self, value: u64, endianness: Endianness) {
        if self.bit_position == 0 {
            let bytes = match endianness {
                Endianness::BigEndian => value.to_be_bytes(),
                Endianness::LittleEndian => value.to_le_bytes(),
            };
            self.buffer.extend_from_slice(&bytes);
            return;
        }
        match endianness {
            Endianness::BigEndian => {
                self.write_uint32((value >> 32) as u32, endianness);
                self.write_uint32(value as u32, endianness);
            }
            Endianness::LittleEndian => {
                self.write_uint32(value as u32, endianness);
                self.write_uint32((value >> 32) as u32, endianness);
            }
        }
    }

    #[inline]
    pub fn write_int8(&mut self, value: i8) {
        self.write_uint8(value as u8);
    }

    #[inline]
    pub fn write_int16(&mut self, value: i16, endianness: Endianness) {
        self.write_uint16(value as u16, endianness);
    }

    #[inline]
    pub fn write_int32(&mut self, value: i32, endianness: Endianness) {
        self.write_uint32(value as u32, endianness);
    }

    #[inline]
    pub fn write_int64(&mut self, value: i64, endianness: Endianness) {
        self.write_uint64(value as u64, endianness);
    }

    #[inline]
    pub fn write_float32(&mut self, value: f32, endianness: Endianness) {
        self.write_uint32(value.to_bits(), endianness);
    }

    #[inline]
    pub fn write_float64(&mut self, value: f64, endianness: Endianness) {
        self.write_uint64(value.to_bits(), endianness);
    }

    // --- Byte-aligned fast-path methods ---
    // These skip the bit_position check and endianness branch.
    // The generator emits these when it can prove at code-gen time
    // that the stream is byte-aligned.

    #[inline]
    pub fn write_byte(&mut self, value: u8) {
        debug_assert_eq!(self.bit_position, 0, "write_byte called when not byte-aligned");
        self.buffer.push(value);
    }

    #[inline]
    pub fn write_u16_le(&mut self, value: u16) {
        debug_assert_eq!(self.bit_position, 0, "write_u16_le called when not byte-aligned");
        self.buffer.extend_from_slice(&value.to_le_bytes());
    }

    #[inline]
    pub fn write_u16_be(&mut self, value: u16) {
        debug_assert_eq!(self.bit_position, 0, "write_u16_be called when not byte-aligned");
        self.buffer.extend_from_slice(&value.to_be_bytes());
    }

    #[inline]
    pub fn write_u32_le(&mut self, value: u32) {
        debug_assert_eq!(self.bit_position, 0, "write_u32_le called when not byte-aligned");
        self.buffer.extend_from_slice(&value.to_le_bytes());
    }

    #[inline]
    pub fn write_u32_be(&mut self, value: u32) {
        debug_assert_eq!(self.bit_position, 0, "write_u32_be called when not byte-aligned");
        self.buffer.extend_from_slice(&value.to_be_bytes());
    }

    #[inline]
    pub fn write_u64_le(&mut self, value: u64) {
        debug_assert_eq!(self.bit_position, 0, "write_u64_le called when not byte-aligned");
        self.buffer.extend_from_slice(&value.to_le_bytes());
    }

    #[inline]
    pub fn write_u64_be(&mut self, value: u64) {
        debug_assert_eq!(self.bit_position, 0, "write_u64_be called when not byte-aligned");
        self.buffer.extend_from_slice(&value.to_be_bytes());
    }

    /// Write a length, count, size or position as an unsigned integer of
    /// `width` bytes (1, 2, 4 or 8). Fails if the value does not fit: a
    /// wrapped length would decode, without any error, to different data.
    #[inline]
    pub fn write_length(&mut self, value: u64, width: u8, endianness: Endianness) -> Result<()> {
        if width < 8 && value >> (8 * width as u32) != 0 {
            return Err(BinSchemaError::InvalidValue(format!(
                "length {} does not fit in uint{}",
                value,
                8 * width as u32
            )));
        }
        match width {
            1 => self.write_uint8(value as u8),
            2 => self.write_uint16(value as u16, endianness),
            4 => self.write_uint32(value as u32, endianness),
            8 => self.write_uint64(value, endianness),
            _ => return Err(BinSchemaError::InvalidValue(format!("invalid length width: {} bytes", width))),
        }
        Ok(())
    }

    /// Write variable-length integer with specified encoding
    /// Supported encodings: "der", "leb128", "leb128_canonical", "ebml", "vlq"
    #[inline]
    pub fn write_varlength(&mut self, value: u64, encoding: &str) -> Result<()> {
        match encoding {
            "der" => self.write_varlength_der(value),
            // The encoder always writes minimal LEB128, which is the canonical form.
            "leb128" | "leb128_canonical" => self.write_varlength_leb128(value),
            "ebml" => self.write_varlength_ebml(value),
            "vlq" => self.write_varlength_vlq(value),
            _ => Err(BinSchemaError::InvalidValue(format!("Unknown varlength encoding: {}", encoding))),
        }
    }

    /// Signed varlength dispatch. Supported encodings: "zigzag", "leb128_signed".
    #[inline]
    pub fn write_varlength_signed(&mut self, value: i64, encoding: &str) -> Result<()> {
        match encoding {
            "zigzag" => self.write_varlength_zigzag(value),
            "leb128_signed" => self.write_varlength_sleb128(value),
            _ => Err(BinSchemaError::InvalidValue(format!("Unknown signed varlength encoding: {}", encoding))),
        }
    }

    /// ZigZag encoding: zigzag transform then unsigned LEB128.
    /// zigzag(n) = (n << 1) ^ (n >> 63). Used by protobuf sint and Thrift compact.
    #[inline]
    fn write_varlength_zigzag(&mut self, value: i64) -> Result<()> {
        let zz = ((value << 1) ^ (value >> 63)) as u64;
        self.write_varlength_leb128(zz)
    }

    /// Signed LEB128 (SLEB128): sign-extension based. Used by DWARF / WebAssembly.
    #[inline]
    fn write_varlength_sleb128(&mut self, value: i64) -> Result<()> {
        let mut val = value;
        loop {
            let mut byte = (val & 0x7F) as u8;
            val >>= 7; // arithmetic shift for i64
            let sign_bit_set = (byte & 0x40) != 0;
            if (val == 0 && !sign_bit_set) || (val == -1 && sign_bit_set) {
                self.write_uint8(byte);
                break;
            }
            byte |= 0x80;
            self.write_uint8(byte);
        }
        Ok(())
    }

    /// DER encoding: Short form (0-127) or long form (0x80+N followed by N bytes)
    #[inline]
    fn write_varlength_der(&mut self, value: u64) -> Result<()> {
        if value < 128 {
            self.write_uint8(value as u8);
        } else {
            // Determine number of bytes needed
            let mut num_bytes = 0u8;
            let mut temp = value;
            while temp > 0 {
                num_bytes += 1;
                temp >>= 8;
            }

            // Write length-of-length byte
            self.write_uint8(0x80 | num_bytes);

            // Write value bytes in big-endian order
            for i in (0..num_bytes).rev() {
                self.write_uint8((value >> (i * 8)) as u8);
            }
        }
        Ok(())
    }

    /// LEB128 encoding: 7 bits per byte, continuation bit in MSB, little-endian
    #[inline]
    fn write_varlength_leb128(&mut self, value: u64) -> Result<()> {
        let mut val = value;
        loop {
            let mut byte = (val & 0x7F) as u8;
            val >>= 7;
            if val != 0 {
                byte |= 0x80; // Set continuation bit
            }
            self.write_uint8(byte);
            if val == 0 {
                break;
            }
        }
        Ok(())
    }

    /// EBML encoding: Leading zeros indicate width, self-synchronizing
    #[inline]
    fn write_varlength_ebml(&mut self, value: u64) -> Result<()> {
        // Determine width needed (1-8 bytes)
        // Width 1: values 0-126 (7 data bits, marker at bit 7)
        // Width 2: values 127-16382 (14 data bits, marker at bit 14)
        // etc.
        let mut width = 1u8;
        let mut max_val = (1u64 << 7) - 2; // -2 for marker bit overhead

        while value > max_val && width < 8 {
            width += 1;
            max_val = (1u64 << (width * 7)) - 2;
        }

        if value > max_val {
            return Err(BinSchemaError::InvalidValue(format!("EBML value {} too large for 8-byte encoding", value)));
        }

        // Set marker bit at position (width * 7)
        let marker_bit = 1u64 << (width * 7);
        let encoded = marker_bit | value;

        // Write bytes in big-endian order
        for i in (0..width).rev() {
            self.write_uint8((encoded >> (i * 8)) as u8);
        }
        Ok(())
    }

    /// VLQ encoding (MIDI style): 7 bits per byte, continuation bit in MSB, big-endian
    #[inline]
    fn write_varlength_vlq(&mut self, value: u64) -> Result<()> {
        if value > 0x0FFFFFFF {
            return Err(BinSchemaError::InvalidValue(format!("VLQ value {} exceeds maximum (0x0FFFFFFF)", value)));
        }

        // Collect bytes in reverse order (LSB first)
        let mut bytes = Vec::new();
        let mut remaining = value;

        // First byte (LSB) has continuation bit = 0
        bytes.push((remaining & 0x7F) as u8);
        remaining >>= 7;

        // Subsequent bytes have continuation bit = 1
        while remaining > 0 {
            bytes.push(((remaining & 0x7F) | 0x80) as u8);
            remaining >>= 7;
        }

        // Write bytes in reverse order (MSB first)
        for byte in bytes.into_iter().rev() {
            self.write_uint8(byte);
        }
        Ok(())
    }

    /// Get the current byte offset (number of complete bytes written)
    #[inline]
    pub fn byte_offset(&self) -> usize {
        self.base_offset + self.buffer.len()
    }

    /// Where the next bit goes, counted in bits from where this encoder started.
    pub fn bit_offset(&self) -> usize {
        self.buffer.len() * 8 + usize::from(self.bit_position)
    }

    /// The number of bytes that the output takes, counting one that is only partly written.
    pub fn content_size(&self) -> usize {
        (self.bit_offset() - usize::from(self.start_bit)).div_ceil(8)
    }

    /// The encoded length in bytes. Fails if the last byte is only partly
    /// written: such content has no byte length to put in a length prefix.
    #[inline]
    pub fn whole_byte_length(&self) -> Result<usize> {
        if self.bit_position != self.start_bit {
            return Err(BinSchemaError::AlignmentRequired(format!(
                "length-prefixed content ends {} bits into a byte",
                (self.bit_position + 8 - self.start_bit) % 8
            )));
        }
        Ok(self.buffer.len())
    }

    #[inline]
    pub fn finish(mut self) -> Vec<u8> {
        if self.bit_position > 0 {
            self.flush_byte();
        }
        self.buffer
    }
}

/// Where a decoder stands and which bytes it may read, as taken by
/// [`BitStreamDecoder::save`] and put back by [`BitStreamDecoder::restore`].
#[derive(Debug, Clone, Copy)]
pub struct DecodeView<'a> {
    bytes: &'a [u8],
    in_frame: bool,
    byte_offset: usize,
    bit_offset: u8,
}

/// A run of bytes that has to be filled exactly by whole items. Made by
/// [`BitStreamDecoder::enter_frame`].
#[derive(Debug)]
pub struct DecodeFrame<'a> {
    outer_bytes: &'a [u8],
    outer_in_frame: bool,
    end: (usize, u8),
    /// Cursor before the current item.
    last: Option<(usize, u8)>,
}

/// Decoder for reading bit-level data from a byte stream
pub struct BitStreamDecoder<'a> {
    /// The bytes reads may touch: the whole input, or, inside a frame, the input
    /// up to the frame's end. Offsets are the same either way.
    bytes: &'a [u8],
    input: &'a [u8],
    in_frame: bool,
    byte_offset: usize,
    bit_offset: u8,
    bit_order: BitOrder,
    /// Array items decoded so far that took no input.
    zero_width_items: usize,
    /// What compressed regions so far declared they expand to.
    decompressed_bytes: u64,
    /// Values of recursive types being decoded right now.
    nesting_depth: usize,
    /// What the message being decoded has published for `_root.<path>`, once its
    /// decode has started. Regions share it.
    root_values: Option<Arc<Vec<(&'static str, Option<i128>)>>>,
}

/// The limit that applies until [`set_max_nesting_depth`] is called.
pub const DEFAULT_MAX_NESTING_DEPTH: usize = 128;

static MAX_NESTING_DEPTH: AtomicUsize = AtomicUsize::new(DEFAULT_MAX_NESTING_DEPTH);

/// Set how many values of recursive types may be nested in each other in one
/// decode. Applies to every decode from now on. Input that nests deeper fails
/// with `InvalidValue`. Every level takes stack space, so a much higher limit
/// needs threads with a larger stack.
pub fn set_max_nesting_depth(levels: usize) {
    MAX_NESTING_DEPTH.store(levels, Ordering::Relaxed);
}

/// How many array items that take no input one decode accepts. Their count is
/// not limited by the input's size, so without a limit a few bytes could ask for
/// billions of them.
pub const MAX_ZERO_WIDTH_ITEMS: usize = 1 << 16;

impl<'a> BitStreamDecoder<'a> {
    #[inline]
    pub fn new(bytes: &'a [u8], bit_order: BitOrder) -> Self {
        Self {
            bytes,
            input: bytes,
            in_frame: false,
            byte_offset: 0,
            bit_offset: 0,
            bit_order,
            zero_width_items: 0,
            decompressed_bytes: 0,
            nesting_depth: 0,
            root_values: None,
        }
    }

    /// A decoder for a decompressed region. As in a frame, running out of bytes
    /// inside it means the data is malformed. It continues from what this decoder
    /// has used of the limits that hold for a whole decode; `leave_region` hands
    /// the result back, so that a region never gets a fresh allowance. Positions
    /// inside a region count from its start: for a run of the input itself, use
    /// [`enter_frame`](Self::enter_frame).
    pub fn enter_region<'b>(&self, bytes: &'b [u8], bit_order: BitOrder) -> BitStreamDecoder<'b> {
        BitStreamDecoder {
            in_frame: true,
            zero_width_items: self.zero_width_items,
            decompressed_bytes: self.decompressed_bytes,
            nesting_depth: self.nesting_depth,
            root_values: self.root_values.clone(),
            ..BitStreamDecoder::new(bytes, bit_order)
        }
    }

    /// Take over what the region's decoder has used of the limits.
    pub fn leave_region(&mut self, region: &BitStreamDecoder<'_>) {
        self.zero_width_items = region.zero_width_items;
        self.decompressed_bytes = region.decompressed_bytes;
    }

    /// Decode a value of a recursive type with `decode`. The input decides how
    /// deep those go, so without a limit it could exhaust the stack.
    #[inline]
    pub fn nested<T>(&mut self, decode: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.nested_within(MAX_NESTING_DEPTH.load(Ordering::Relaxed), decode)
    }

    #[inline]
    fn nested_within<T>(&mut self, limit: usize, decode: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        if self.nesting_depth >= limit {
            return Err(BinSchemaError::InvalidValue(format!(
                "values are nested more than {} levels deep (see set_max_nesting_depth)",
                limit
            )));
        }
        self.nesting_depth += 1;
        let result = decode(self);
        self.nesting_depth -= 1;
        result
    }

    /// Decode a struct with `decode`, which is told whether the struct is the
    /// message itself: the outermost one of this decode. That one publishes the
    /// values which nested types refer to as `_root.<path>`.
    pub fn as_root<T>(&mut self, decode: impl FnOnce(&mut Self, bool) -> Result<T>) -> Result<T> {
        if self.root_values.is_some() {
            return decode(self, false);
        }
        self.root_values = Some(Arc::default());
        let result = decode(self, true);
        self.root_values = None;
        result
    }

    /// Publish the value of the message's field at `path`, which starts with `_root.`.
    pub fn set_root_value(&mut self, path: &'static str, value: Option<i128>) {
        Arc::make_mut(self.root_values.get_or_insert_default()).push((path, value));
    }

    /// The length that the message's field at `path` holds. Fails if the message
    /// has no such value, or has not decoded it yet.
    pub fn root_count(&self, path: &str) -> Result<usize> {
        let value = self.root_values.iter().flat_map(|values| values.iter())
            .find(|(published, _)| *published == path)
            .and_then(|(_, value)| *value);
        crate::expr::count(value, path)
    }

    /// Count a region that expands to `size` bytes towards the `limit` for the
    /// whole decode. Called before decompressing it.
    pub(crate) fn charge_decompressed(&mut self, size: u64, limit: u64) -> Result<()> {
        match self.decompressed_bytes.checked_add(size) {
            Some(total) if total <= limit => {
                self.decompressed_bytes = total;
                Ok(())
            }
            _ => Err(BinSchemaError::InvalidValue(format!(
                "compressed regions expand to more than {} bytes (see set_max_decompressed_size)",
                limit
            ))),
        }
    }

    /// The error for a read past the readable bytes. A frame's bytes were all
    /// there when it was entered, so running out inside one means the data is
    /// malformed; reported as `UnexpectedEof`, a streaming caller would keep
    /// waiting for input that cannot help.
    #[cold]
    fn end_of_input(&self) -> BinSchemaError {
        if self.in_frame {
            BinSchemaError::InvalidValue("item runs past the declared byte length".to_string())
        } else {
            BinSchemaError::UnexpectedEof
        }
    }

    /// Start decoding a run of `byte_length` bytes. Until
    /// [`leave_frame`](Self::leave_frame), reads stop at the end of the run as
    /// they would at the end of the input.
    pub fn enter_frame(&mut self, byte_length: usize) -> Result<DecodeFrame<'a>> {
        let partial = usize::from(self.bit_offset > 0);
        if byte_length > self.remaining_bytes().saturating_sub(partial) {
            return Err(self.end_of_input());
        }
        let end = self.byte_offset + byte_length;
        let frame = DecodeFrame {
            outer_bytes: self.bytes,
            outer_in_frame: self.in_frame,
            end: (end, self.bit_offset),
            last: None,
        };
        let outer: &'a [u8] = self.bytes;
        self.bytes = &outer[..end + partial];
        self.in_frame = true;
        Ok(frame)
    }

    /// Whether another item follows in the frame. Fails if the previous item
    /// took no input: such items would repeat forever.
    #[inline]
    pub fn next_in_frame(&self, frame: &mut DecodeFrame<'a>) -> Result<bool> {
        let cursor = (self.byte_offset, self.bit_offset);
        if cursor >= frame.end {
            return Ok(false);
        }
        if frame.last == Some(cursor) {
            return Err(BinSchemaError::InvalidValue(
                "item in a byte-length-prefixed array takes no input, so it can never fill the declared length".to_string(),
            ));
        }
        frame.last = Some(cursor);
        Ok(true)
    }

    /// End the frame. Fails unless its items filled it exactly.
    pub fn leave_frame(&mut self, frame: DecodeFrame<'a>) -> Result<()> {
        if (self.byte_offset, self.bit_offset) != frame.end {
            return Err(BinSchemaError::InvalidValue(format!(
                "items do not fill the declared byte length: ended at byte {} bit {}, frame ends at byte {} bit {}",
                self.byte_offset, self.bit_offset, frame.end.0, frame.end.1
            )));
        }
        self.bytes = frame.outer_bytes;
        self.in_frame = frame.outer_in_frame;
        Ok(())
    }

    /// End the frame whatever is left of it: decoding goes on behind it.
    pub fn skip_frame(&mut self, frame: DecodeFrame<'a>) {
        (self.byte_offset, self.bit_offset) = frame.end;
        self.bytes = frame.outer_bytes;
        self.in_frame = frame.outer_in_frame;
    }

    /// Called before each item of an array whose items may take no input; `last`
    /// starts as `None`. Fails once the decoder has seen more than
    /// [`MAX_ZERO_WIDTH_ITEMS`] items that took none.
    #[inline]
    pub fn next_item(&mut self, last: &mut Option<(usize, u8)>) -> Result<()> {
        let cursor = (self.byte_offset, self.bit_offset);
        if *last == Some(cursor) {
            self.zero_width_items += 1;
            if self.zero_width_items > MAX_ZERO_WIDTH_ITEMS {
                return Err(BinSchemaError::InvalidValue("too many array items that take no input".to_string()));
            }
        }
        *last = Some(cursor);
        Ok(())
    }

    /// The cursor and the readable bytes, for [`restore`](Self::restore).
    #[inline]
    pub fn save(&self) -> DecodeView<'a> {
        DecodeView {
            bytes: self.bytes,
            in_frame: self.in_frame,
            byte_offset: self.byte_offset,
            bit_offset: self.bit_offset,
        }
    }

    /// [`save`](Self::save), then make the whole input readable for a read at an
    /// absolute position, which may lie outside the current frame.
    #[inline]
    pub fn view_input(&mut self) -> DecodeView<'a> {
        let view = self.save();
        self.bytes = self.input;
        self.in_frame = false;
        view
    }

    /// Go back to a saved cursor and its readable bytes.
    #[inline]
    pub fn restore(&mut self, view: DecodeView<'a>) {
        self.bytes = view.bytes;
        self.in_frame = view.in_frame;
        self.byte_offset = view.byte_offset;
        self.bit_offset = view.bit_offset;
    }

    #[inline]
    pub fn read_bits(&mut self, num_bits: u8) -> Result<u64> {
        if num_bits == 0 || num_bits > 64 {
            return Err(BinSchemaError::InvalidValue("Invalid number of bits".to_string()));
        }

        // Fast path: MSB-first reads of <=8 bits
        if self.bit_order == BitOrder::MsbFirst && num_bits <= 8 {
            if self.byte_offset >= self.bytes.len() {
                return Err(self.end_of_input());
            }
            let bits_available = 8 - self.bit_offset;
            if num_bits <= bits_available {
                // All bits from current byte — single shift+mask
                let shift = bits_available - num_bits;
                // Use u16 to avoid overflow when num_bits == 8
                let mask = ((1u16 << num_bits) - 1) as u8;
                let result = ((self.bytes[self.byte_offset] >> shift) & mask) as u64;
                self.bit_offset += num_bits;
                if self.bit_offset == 8 {
                    self.bit_offset = 0;
                    self.byte_offset += 1;
                }
                return Ok(result);
            }
            // Cross byte boundary — read from two bytes
            if self.byte_offset + 1 >= self.bytes.len() {
                return Err(self.end_of_input());
            }
            let bits_from_first = bits_available;
            let bits_from_second = num_bits - bits_from_first;
            let mask_first = (1u8 << bits_from_first) - 1;
            let high_part = ((self.bytes[self.byte_offset] & mask_first) as u64) << bits_from_second;
            let shift = 8 - bits_from_second;
            let mask_second = (1u8 << bits_from_second) - 1;
            let low_part = ((self.bytes[self.byte_offset + 1] >> shift) & mask_second) as u64;
            self.byte_offset += 1;
            self.bit_offset = bits_from_second;
            if self.bit_offset == 8 {
                self.bit_offset = 0;
                self.byte_offset += 1;
            }
            return Ok(high_part | low_part);
        }

        let mut result = 0u64;

        for i in 0..num_bits {
            let bit = self.read_single_bit()?;
            let bit_index = match self.bit_order {
                BitOrder::MsbFirst => num_bits - 1 - i,
                BitOrder::LsbFirst => i,
            };
            result |= (bit as u64) << bit_index;
        }

        Ok(result)
    }

    /// Reads a two's complement number of `num_bits` bits (1 to 64).
    #[inline]
    pub fn read_signed_bits(&mut self, num_bits: u8) -> Result<i64> {
        let value = self.read_bits(num_bits)?;
        let unused = 64 - num_bits;
        Ok(((value << unused) as i64) >> unused)
    }

    #[inline]
    fn read_single_bit(&mut self) -> Result<u8> {
        if self.byte_offset >= self.bytes.len() {
            return Err(self.end_of_input());
        }

        let bit_index = match self.bit_order {
            BitOrder::MsbFirst => 7 - self.bit_offset,
            BitOrder::LsbFirst => self.bit_offset,
        };

        let bit = (self.bytes[self.byte_offset] >> bit_index) & 1;

        self.bit_offset += 1;

        if self.bit_offset == 8 {
            self.byte_offset += 1;
            self.bit_offset = 0;
        }

        Ok(bit)
    }

    /// Reads `n` bytes as a slice, advancing the byte offset.
    /// Only valid when byte-aligned.
    #[inline]
    pub fn read_bytes_vec(&mut self, n: usize) -> Result<Vec<u8>> {
        self.read_bytes_slice(n).map(<[u8]>::to_vec)
    }

    /// Read `n` bytes without copying them.
    pub fn read_bytes_slice(&mut self, n: usize) -> Result<&'a [u8]> {
        if self.bit_offset != 0 {
            return Err(BinSchemaError::AlignmentRequired("reading a byte run requires byte alignment".to_string()));
        }
        // Compare against what is left rather than adding to the offset: `n`
        // often comes straight from the input and could overflow the sum.
        if n > self.remaining_bytes() {
            return Err(self.end_of_input());
        }
        let slice = &self.bytes[self.byte_offset..self.byte_offset + n];
        self.byte_offset += n;
        Ok(slice)
    }

    #[inline]
    pub fn read_uint8(&mut self) -> Result<u8> {
        if self.bit_offset == 0 {
            // Byte-aligned: read directly (same as TypeScript fast path)
            if self.byte_offset >= self.bytes.len() {
                return Err(self.end_of_input());
            }
            let value = self.bytes[self.byte_offset];
            self.byte_offset += 1;
            Ok(value)
        } else {
            // Not byte-aligned: read LSB-first to match TypeScript behavior.
            // When a byte value crosses a bit boundary, the bits are read
            // starting from the LSB of the value.
            let mut value = 0u8;
            for i in 0..8u8 {
                let bit = self.read_single_bit()?;
                value |= bit << i;
            }
            Ok(value)
        }
    }

    #[inline]
    pub fn read_uint16(&mut self, endianness: Endianness) -> Result<u16> {
        if self.bit_offset == 0 {
            if self.byte_offset + 2 > self.bytes.len() {
                return Err(self.end_of_input());
            }
            let v = match endianness {
                Endianness::BigEndian =>
                    u16::from_be_bytes([self.bytes[self.byte_offset], self.bytes[self.byte_offset + 1]]),
                Endianness::LittleEndian =>
                    u16::from_le_bytes([self.bytes[self.byte_offset], self.bytes[self.byte_offset + 1]]),
            };
            self.byte_offset += 2;
            return Ok(v);
        }
        // Not byte-aligned: fallback
        match endianness {
            Endianness::BigEndian => {
                let high = self.read_uint8()? as u16;
                let low = self.read_uint8()? as u16;
                Ok((high << 8) | low)
            }
            Endianness::LittleEndian => {
                let low = self.read_uint8()? as u16;
                let high = self.read_uint8()? as u16;
                Ok((high << 8) | low)
            }
        }
    }

    #[inline]
    pub fn read_uint32(&mut self, endianness: Endianness) -> Result<u32> {
        if self.bit_offset == 0 {
            if self.byte_offset + 4 > self.bytes.len() {
                return Err(self.end_of_input());
            }
            let bytes: [u8; 4] = [
                self.bytes[self.byte_offset],
                self.bytes[self.byte_offset + 1],
                self.bytes[self.byte_offset + 2],
                self.bytes[self.byte_offset + 3],
            ];
            let v = match endianness {
                Endianness::BigEndian => u32::from_be_bytes(bytes),
                Endianness::LittleEndian => u32::from_le_bytes(bytes),
            };
            self.byte_offset += 4;
            return Ok(v);
        }
        // Not byte-aligned: fallback
        match endianness {
            Endianness::BigEndian => {
                let b0 = self.read_uint8()? as u32;
                let b1 = self.read_uint8()? as u32;
                let b2 = self.read_uint8()? as u32;
                let b3 = self.read_uint8()? as u32;
                Ok((b0 << 24) | (b1 << 16) | (b2 << 8) | b3)
            }
            Endianness::LittleEndian => {
                let b0 = self.read_uint8()? as u32;
                let b1 = self.read_uint8()? as u32;
                let b2 = self.read_uint8()? as u32;
                let b3 = self.read_uint8()? as u32;
                Ok((b3 << 24) | (b2 << 16) | (b1 << 8) | b0)
            }
        }
    }

    #[inline]
    pub fn read_uint64(&mut self, endianness: Endianness) -> Result<u64> {
        if self.bit_offset == 0 {
            if self.byte_offset + 8 > self.bytes.len() {
                return Err(self.end_of_input());
            }
            let mut bytes = [0u8; 8];
            bytes.copy_from_slice(&self.bytes[self.byte_offset..self.byte_offset + 8]);
            let v = match endianness {
                Endianness::BigEndian => u64::from_be_bytes(bytes),
                Endianness::LittleEndian => u64::from_le_bytes(bytes),
            };
            self.byte_offset += 8;
            return Ok(v);
        }
        // Not byte-aligned: fallback
        match endianness {
            Endianness::BigEndian => {
                let high = self.read_uint32(endianness)? as u64;
                let low = self.read_uint32(endianness)? as u64;
                Ok((high << 32) | low)
            }
            Endianness::LittleEndian => {
                let low = self.read_uint32(endianness)? as u64;
                let high = self.read_uint32(endianness)? as u64;
                Ok((high << 32) | low)
            }
        }
    }

    #[inline]
    pub fn read_int8(&mut self) -> Result<i8> {
        Ok(self.read_uint8()? as i8)
    }

    #[inline]
    pub fn read_int16(&mut self, endianness: Endianness) -> Result<i16> {
        Ok(self.read_uint16(endianness)? as i16)
    }

    #[inline]
    pub fn read_int32(&mut self, endianness: Endianness) -> Result<i32> {
        Ok(self.read_uint32(endianness)? as i32)
    }

    #[inline]
    pub fn read_int64(&mut self, endianness: Endianness) -> Result<i64> {
        Ok(self.read_uint64(endianness)? as i64)
    }

    #[inline]
    pub fn read_float32(&mut self, endianness: Endianness) -> Result<f32> {
        Ok(f32::from_bits(self.read_uint32(endianness)?))
    }

    #[inline]
    pub fn read_float64(&mut self, endianness: Endianness) -> Result<f64> {
        Ok(f64::from_bits(self.read_uint64(endianness)?))
    }

    // --- Byte-aligned fast-path methods ---
    // These skip the bit_offset check and endianness branch.
    // The generator emits these when it can prove at code-gen time
    // that the stream is byte-aligned.

    #[inline]
    pub fn read_byte(&mut self) -> Result<u8> {
        debug_assert_eq!(self.bit_offset, 0, "read_byte called when not byte-aligned");
        if self.byte_offset >= self.bytes.len() {
            return Err(self.end_of_input());
        }
        let value = self.bytes[self.byte_offset];
        self.byte_offset += 1;
        Ok(value)
    }

    #[inline]
    pub fn read_u16_le(&mut self) -> Result<u16> {
        debug_assert_eq!(self.bit_offset, 0, "read_u16_le called when not byte-aligned");
        if self.byte_offset + 2 > self.bytes.len() {
            return Err(self.end_of_input());
        }
        let v = u16::from_le_bytes([self.bytes[self.byte_offset], self.bytes[self.byte_offset + 1]]);
        self.byte_offset += 2;
        Ok(v)
    }

    #[inline]
    pub fn read_u16_be(&mut self) -> Result<u16> {
        debug_assert_eq!(self.bit_offset, 0, "read_u16_be called when not byte-aligned");
        if self.byte_offset + 2 > self.bytes.len() {
            return Err(self.end_of_input());
        }
        let v = u16::from_be_bytes([self.bytes[self.byte_offset], self.bytes[self.byte_offset + 1]]);
        self.byte_offset += 2;
        Ok(v)
    }

    #[inline]
    pub fn read_u32_le(&mut self) -> Result<u32> {
        debug_assert_eq!(self.bit_offset, 0, "read_u32_le called when not byte-aligned");
        if self.byte_offset + 4 > self.bytes.len() {
            return Err(self.end_of_input());
        }
        let bytes: [u8; 4] = [
            self.bytes[self.byte_offset],
            self.bytes[self.byte_offset + 1],
            self.bytes[self.byte_offset + 2],
            self.bytes[self.byte_offset + 3],
        ];
        self.byte_offset += 4;
        Ok(u32::from_le_bytes(bytes))
    }

    #[inline]
    pub fn read_u32_be(&mut self) -> Result<u32> {
        debug_assert_eq!(self.bit_offset, 0, "read_u32_be called when not byte-aligned");
        if self.byte_offset + 4 > self.bytes.len() {
            return Err(self.end_of_input());
        }
        let bytes: [u8; 4] = [
            self.bytes[self.byte_offset],
            self.bytes[self.byte_offset + 1],
            self.bytes[self.byte_offset + 2],
            self.bytes[self.byte_offset + 3],
        ];
        self.byte_offset += 4;
        Ok(u32::from_be_bytes(bytes))
    }

    #[inline]
    pub fn read_u64_le(&mut self) -> Result<u64> {
        debug_assert_eq!(self.bit_offset, 0, "read_u64_le called when not byte-aligned");
        if self.byte_offset + 8 > self.bytes.len() {
            return Err(self.end_of_input());
        }
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&self.bytes[self.byte_offset..self.byte_offset + 8]);
        self.byte_offset += 8;
        Ok(u64::from_le_bytes(bytes))
    }

    #[inline]
    pub fn read_u64_be(&mut self) -> Result<u64> {
        debug_assert_eq!(self.bit_offset, 0, "read_u64_be called when not byte-aligned");
        if self.byte_offset + 8 > self.bytes.len() {
            return Err(self.end_of_input());
        }
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&self.bytes[self.byte_offset..self.byte_offset + 8]);
        self.byte_offset += 8;
        Ok(u64::from_be_bytes(bytes))
    }

    /// Reads a variable-length integer with specified encoding
    /// Supported encodings: "der", "leb128", "leb128_canonical", "ebml", "vlq"
    #[inline]
    pub fn read_varlength(&mut self, encoding: &str) -> Result<u64> {
        match encoding {
            "der" => self.read_varlength_der(),
            "leb128" => self.read_leb128(false),
            "leb128_canonical" => self.read_leb128(true),
            "ebml" => self.read_varlength_ebml(),
            "vlq" => self.read_varlength_vlq(),
            _ => Err(BinSchemaError::InvalidValue(format!("Unknown varlength encoding: {}", encoding))),
        }
    }

    /// Signed varlength dispatch. Supported encodings: "zigzag", "leb128_signed".
    #[inline]
    pub fn read_varlength_signed(&mut self, encoding: &str) -> Result<i64> {
        match encoding {
            "zigzag" => self.read_varlength_zigzag(),
            "leb128_signed" => self.read_varlength_sleb128(),
            _ => Err(BinSchemaError::InvalidValue(format!("Unknown signed varlength encoding: {}", encoding))),
        }
    }

    /// ZigZag decoding: unsigned LEB128 then zigzag-decode.
    #[inline]
    fn read_varlength_zigzag(&mut self) -> Result<i64> {
        let u = self.read_varlength_leb128()?;
        // zigzag decode: (u >> 1) ^ -(u & 1)
        Ok(((u >> 1) as i64) ^ -((u & 1) as i64))
    }

    /// Signed LEB128 (SLEB128) decoding limited to 64-bit signed range with sign extension.
    #[inline]
    fn read_varlength_sleb128(&mut self) -> Result<i64> {
        let mut result: u64 = 0;
        let mut index: u32 = 0;
        loop {
            let byte = self.read_uint8()?;
            let payload = byte & 0x7F;
            if index == 9 {
                // Tenth byte carries only bit 63 (sign bit) + 6 sign-extension bits.
                if (byte & 0x80) != 0 || (payload != 0x00 && payload != 0x7F) {
                    return Err(BinSchemaError::InvalidEncoding(
                        "SLEB128 value too large (exceeds 64 bits)".to_string(),
                    ));
                }
                if payload == 0x7F {
                    result |= 1u64 << 63;
                }
                return Ok(result as i64);
            }
            result |= (payload as u64) << (7 * index);
            if (byte & 0x80) == 0 {
                let shift = 7 * (index + 1);
                if (byte & 0x40) != 0 {
                    result |= !0u64 << shift;
                }
                return Ok(result as i64);
            }
            index += 1;
        }
    }

    /// DER encoding: Short form (0-127) or long form (0x80+N followed by N bytes)
    #[inline]
    fn read_varlength_der(&mut self) -> Result<u64> {
        let first = self.read_uint8()?;
        if first < 128 {
            Ok(first as u64)
        } else {
            let num_bytes = (first & 0x7F) as usize;
            if num_bytes == 0 {
                return Err(BinSchemaError::InvalidEncoding(
                    "DER indefinite length (0x80) not supported".to_string(),
                ));
            }
            if num_bytes > 8 {
                return Err(BinSchemaError::InvalidEncoding("DER variable length too large".to_string()));
            }
            let mut value = 0u64;
            for _ in 0..num_bytes {
                value = (value << 8) | self.read_uint8()? as u64;
            }
            if value < 128 || value >> (8 * (num_bytes - 1)) == 0 {
                return Err(BinSchemaError::InvalidEncoding(
                    "DER length encoding is not minimal".to_string(),
                ));
            }
            Ok(value)
        }
    }

    /// LEB128 encoding: 7 bits per byte, continuation bit in MSB, little-endian
    #[inline]
    fn read_varlength_leb128(&mut self) -> Result<u64> {
        self.read_leb128(false)
    }

    /// Unsigned LEB128 limited to 64 bits. The tenth byte may only carry bit 63;
    /// later bytes may only pad (plain form). The canonical form also rejects
    /// over-long encodings (a multi-byte encoding whose last byte is 0x00) and
    /// any byte past the tenth, so each value has exactly one encoding.
    #[inline]
    fn read_leb128(&mut self, canonical: bool) -> Result<u64> {
        let mut result = 0u64;
        let mut index = 0u32;

        loop {
            let byte = self.read_uint8()?;
            let payload = byte & 0x7F;
            let allowed = match index {
                0..=8 => 0x7F,
                9 => 0x01,
                _ => 0x00,
            };
            if payload & !allowed != 0 || (canonical && index == 9 && byte & 0x80 != 0) {
                return Err(BinSchemaError::InvalidEncoding("LEB128 value too large".to_string()));
            }
            if index < 10 {
                result |= (payload as u64) << (7 * index);
            }

            if (byte & 0x80) == 0 {
                if canonical && byte == 0 && index > 0 {
                    return Err(BinSchemaError::InvalidEncoding(
                        "LEB128 encoding is not minimal (over-long form)".to_string(),
                    ));
                }
                return Ok(result);
            }
            index += 1;
        }
    }

    /// EBML encoding: Leading zeros indicate width, self-synchronizing
    #[inline]
    fn read_varlength_ebml(&mut self) -> Result<u64> {
        let first_byte = self.read_uint8()?;

        // Count leading zeros to determine width
        let mut width = 1u8;
        let mut mask = 0x80u8;

        while width <= 8 && (first_byte & mask) == 0 {
            width += 1;
            mask >>= 1;
        }

        if width > 8 {
            return Err(BinSchemaError::InvalidEncoding("EBML VINT: no marker bit found".to_string()));
        }

        // Start with first byte, removing marker bit
        let mut value = (first_byte & (mask - 1)) as u64;

        // Read remaining bytes
        for _ in 1..width {
            value = (value << 8) | self.read_uint8()? as u64;
        }

        Ok(value)
    }

    /// VLQ encoding (MIDI style): 7 bits per byte, continuation bit in MSB, big-endian
    #[inline]
    fn read_varlength_vlq(&mut self) -> Result<u64> {
        let mut result = 0u64;
        let mut bytes_read = 0u8;

        loop {
            if bytes_read >= 4 {
                return Err(BinSchemaError::InvalidEncoding("VLQ value too large (exceeds 4 bytes)".to_string()));
            }

            let byte = self.read_uint8()?;
            bytes_read += 1;

            // Add 7 bits of data (MSB-first, so shift existing bits left)
            result = (result << 7) | (byte & 0x7F) as u64;

            // Check continuation bit
            if (byte & 0x80) == 0 {
                break;
            }
        }

        Ok(result)
    }

    /// Returns the current byte position in the stream
    #[inline]
    pub fn position(&self) -> usize {
        self.byte_offset
    }

    /// Returns the total number of bytes in the stream
    #[inline]
    pub fn bytes_len(&self) -> usize {
        self.bytes.len()
    }

    /// Returns the number of bytes not yet read. A partly read byte counts as
    /// unread.
    #[inline]
    pub fn remaining_bytes(&self) -> usize {
        self.bytes.len().saturating_sub(self.byte_offset)
    }

    /// How many items to reserve room for when the input says `claimed` items
    /// follow. The count comes from the input, so it is not trusted: a forged
    /// `0xFFFFFFFF` must not reserve gigabytes before a single item is read.
    /// Items of a byte or more can never outnumber the bytes left, so the
    /// reservation is capped there. Items smaller than a byte (bit fields)
    /// still decode; the collection just grows past this hint.
    #[inline]
    pub fn capacity_hint(&self, claimed: usize) -> usize {
        claimed.min(self.remaining_bytes())
    }

    /// [`capacity_hint`](Self::capacity_hint) for items that each take at least
    /// `min_item_bytes` encoded bytes: no more of them than the bytes left can
    /// hold. An in-memory item can be far larger than its encoding, so capping by
    /// the item count alone still lets a forged count reserve many times the
    /// input's size.
    #[inline]
    pub fn capacity_hint_sized(&self, claimed: usize, min_item_bytes: usize) -> usize {
        claimed.min(self.remaining_bytes() / min_item_bytes.max(1))
    }

    /// Seeks to a specific byte position in the stream
    /// Note: This resets the bit offset to 0
    #[inline]
    pub fn seek(&mut self, pos: usize) -> Result<()> {
        if pos > self.bytes.len() {
            return Err(BinSchemaError::OutOfBounds(format!("Seek position {} is past end of data", pos)));
        }
        self.byte_offset = pos;
        self.bit_offset = 0;
        Ok(())
    }

    /// Seeks to `distance` bytes before the current byte, and resets the bit offset to 0
    pub fn seek_back(&mut self, distance: usize) -> Result<()> {
        let pos = self.byte_offset.checked_sub(distance).ok_or_else(|| {
            BinSchemaError::OutOfBounds(format!("Cannot go back {} bytes from position {}", distance, self.byte_offset))
        })?;
        self.seek(pos)
    }

    /// Peeks at the next byte without consuming it
    #[inline]
    pub fn peek_uint8(&self) -> Result<u8> {
        if self.byte_offset >= self.bytes.len() {
            return Err(self.end_of_input());
        }
        // If we're in the middle of a byte, we can't peek properly
        if self.bit_offset != 0 {
            return Err(BinSchemaError::AlignmentRequired("Cannot peek when not byte-aligned".to_string()));
        }
        Ok(self.bytes[self.byte_offset])
    }

    /// Peeks at the next 2 bytes as uint16 without consuming them
    #[inline]
    pub fn peek_uint16(&self, endianness: Endianness) -> Result<u16> {
        if self.byte_offset + 2 > self.bytes.len() {
            return Err(self.end_of_input());
        }
        if self.bit_offset != 0 {
            return Err(BinSchemaError::AlignmentRequired("Cannot peek when not byte-aligned".to_string()));
        }
        match endianness {
            Endianness::BigEndian => {
                let high = self.bytes[self.byte_offset] as u16;
                let low = self.bytes[self.byte_offset + 1] as u16;
                Ok((high << 8) | low)
            }
            Endianness::LittleEndian => {
                let low = self.bytes[self.byte_offset] as u16;
                let high = self.bytes[self.byte_offset + 1] as u16;
                Ok((high << 8) | low)
            }
        }
    }

    /// Peeks at the next 4 bytes as uint32 without consuming them
    #[inline]
    pub fn peek_uint32(&self, endianness: Endianness) -> Result<u32> {
        if self.byte_offset + 4 > self.bytes.len() {
            return Err(self.end_of_input());
        }
        if self.bit_offset != 0 {
            return Err(BinSchemaError::AlignmentRequired("Cannot peek when not byte-aligned".to_string()));
        }
        match endianness {
            Endianness::BigEndian => {
                let b0 = self.bytes[self.byte_offset] as u32;
                let b1 = self.bytes[self.byte_offset + 1] as u32;
                let b2 = self.bytes[self.byte_offset + 2] as u32;
                let b3 = self.bytes[self.byte_offset + 3] as u32;
                Ok((b0 << 24) | (b1 << 16) | (b2 << 8) | b3)
            }
            Endianness::LittleEndian => {
                let b0 = self.bytes[self.byte_offset] as u32;
                let b1 = self.bytes[self.byte_offset + 1] as u32;
                let b2 = self.bytes[self.byte_offset + 2] as u32;
                let b3 = self.bytes[self.byte_offset + 3] as u32;
                Ok((b3 << 24) | (b2 << 16) | (b1 << 8) | b0)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nesting_limit_covers_regions() {
        fn descend(decoder: &mut BitStreamDecoder<'_>, levels: usize, limit: usize) -> Result<()> {
            if levels == 0 {
                return Ok(());
            }
            decoder.nested_within(limit, |decoder| {
                let mut region = decoder.enter_region(&[1], BitOrder::MsbFirst);
                descend(&mut region, levels - 1, limit)
            })
        }
        let mut decoder = BitStreamDecoder::new(&[1], BitOrder::MsbFirst);
        descend(&mut decoder, 3, 3).unwrap();
        assert!(matches!(descend(&mut decoder, 4, 3), Err(BinSchemaError::InvalidValue(_))));
        // A failure leaves no level behind.
        descend(&mut decoder, 3, 3).unwrap();
    }

    fn read_leb(bytes: &[u8], encoding: &str) -> Result<u64> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        decoder.read_varlength(encoding)
    }

    const U64_MAX_LEB: [u8; 10] = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01];

    #[test]
    fn canonical_leb128_round_trips_minimal_forms() {
        for value in [0u64, 127, 128, 16383, 16384, u64::MAX] {
            let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
            encoder.write_varlength(value, "leb128_canonical").unwrap();
            let bytes = encoder.finish();
            assert_eq!(read_leb(&bytes, "leb128_canonical").unwrap(), value);
        }
        assert_eq!(read_leb(&U64_MAX_LEB, "leb128_canonical").unwrap(), u64::MAX);
    }

    #[test]
    fn bits_that_do_not_fit_are_rejected() {
        for order in [BitOrder::MsbFirst, BitOrder::LsbFirst] {
            for width in [1u8, 3, 8, 12, 63] {
                let mut encoder = BitStreamEncoder::new(order);
                assert!(matches!(encoder.write_bits(1 << width, width), Err(BinSchemaError::InvalidValue(_))), "{width}");
                encoder.write_bits((1 << width) - 1, width).unwrap();
            }
        }
    }

    #[test]
    fn signed_bits_keep_their_sign_and_range() {
        for order in [BitOrder::MsbFirst, BitOrder::LsbFirst] {
            for width in [1u8, 4, 12, 63, 64] {
                let lowest = -1i64 << (width - 1);
                for value in [lowest, -1, 0, -(lowest + 1)] {
                    let mut encoder = BitStreamEncoder::new(order);
                    encoder.write_signed_bits(value, width).unwrap();
                    let bytes = encoder.finish();
                    assert_eq!(BitStreamDecoder::new(&bytes, order).read_signed_bits(width).unwrap(), value, "{width}");
                }
                if width < 64 {
                    for value in [lowest - 1, -lowest] {
                        let written = BitStreamEncoder::new(order).write_signed_bits(value, width);
                        assert!(matches!(written, Err(BinSchemaError::InvalidValue(_))), "{value} in {width}");
                    }
                }
            }
            for width in [0u8, 65] {
                assert!(BitStreamEncoder::new(order).write_signed_bits(0, width).is_err());
                assert!(BitStreamDecoder::new(&[0; 16], order).read_signed_bits(width).is_err());
            }
        }
    }

    #[test]
    fn canonical_leb128_rejects_over_long_forms() {
        let over_long: [&[u8]; 4] = [&[0x80, 0x00], &[0x81, 0x00], &[0xff, 0x00], &[0x80, 0x80, 0x00]];
        for bytes in over_long {
            assert!(
                matches!(read_leb(bytes, "leb128_canonical"), Err(BinSchemaError::InvalidEncoding(_))),
                "{bytes:02x?}"
            );
            // Plain LEB128 accepts the padded form.
            assert!(read_leb(bytes, "leb128").is_ok(), "{bytes:02x?}");
        }
    }

    #[test]
    fn leb128_rejects_values_above_64_bits() {
        let tenth_too_big = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02];
        let padded_past_ten = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01];
        let cases: [&[u8]; 2] = [&tenth_too_big, &padded_past_ten];
        for bytes in cases {
            for encoding in ["leb128", "leb128_canonical"] {
                assert!(
                    matches!(read_leb(bytes, encoding), Err(BinSchemaError::InvalidEncoding(_))),
                    "{encoding} {bytes:02x?}"
                );
            }
        }
        assert_eq!(read_leb(&U64_MAX_LEB, "leb128").unwrap(), u64::MAX);
        // An eleventh byte is never canonical, even one that carries no bits.
        let eleven_bytes = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x81, 0x00];
        assert!(matches!(
            read_leb(&eleven_bytes, "leb128_canonical"),
            Err(BinSchemaError::InvalidEncoding(_))
        ));
        assert_eq!(read_leb(&eleven_bytes, "leb128").unwrap(), u64::MAX);
        // Padding past the tenth byte that carries no bits is still plain LEB128.
        let padded_zero = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00];
        assert_eq!(read_leb(&padded_zero, "leb128").unwrap(), 0);
    }

    #[test]
    fn capacity_hint_sized_is_capped_by_how_many_items_the_bytes_left_hold() {
        let bytes = [0u8; 10];
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        assert_eq!(decoder.capacity_hint_sized(usize::MAX, 4), 2);
        assert_eq!(decoder.capacity_hint_sized(1, 4), 1);
        assert_eq!(decoder.capacity_hint_sized(usize::MAX, 11), 0);
        // A zero minimum is treated as one byte, like capacity_hint.
        assert_eq!(decoder.capacity_hint_sized(usize::MAX, 0), 10);

        decoder.read_bytes_vec(3).unwrap();
        assert_eq!(decoder.capacity_hint_sized(usize::MAX, 4), 1);
    }

    #[test]
    fn capacity_hint_is_capped_by_the_bytes_left() {
        let bytes = [1u8, 2, 3, 4];
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        assert_eq!(decoder.remaining_bytes(), 4);
        assert_eq!(decoder.capacity_hint(2), 2);
        assert_eq!(decoder.capacity_hint(u32::MAX as usize), 4);
        assert_eq!(decoder.capacity_hint(usize::MAX), 4);

        decoder.read_byte().unwrap();
        assert_eq!(decoder.capacity_hint(usize::MAX), 3);
        // A partly read byte still counts as left.
        decoder.read_bits(3).unwrap();
        assert_eq!(decoder.remaining_bytes(), 3);
    }

    #[test]
    fn read_bytes_vec_rejects_lengths_past_the_end_without_overflowing() {
        let bytes = [1u8, 2, 3];
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        decoder.read_byte().unwrap();
        assert!(matches!(
            decoder.read_bytes_vec(usize::MAX),
            Err(BinSchemaError::UnexpectedEof)
        ));
        assert!(matches!(
            decoder.read_bytes_vec(3),
            Err(BinSchemaError::UnexpectedEof)
        ));
        assert_eq!(decoder.read_bytes_vec(2).unwrap(), vec![2, 3]);
        assert_eq!(decoder.remaining_bytes(), 0);
    }

    #[test]
    fn write_length_takes_every_value_the_width_holds() {
        for (width, max) in [(1u8, 0xFFu64), (2, 0xFFFF), (4, 0xFFFF_FFFF), (8, u64::MAX)] {
            let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
            encoder.write_length(max, width, Endianness::LittleEndian).unwrap();
            assert_eq!(encoder.finish(), vec![0xFF; width as usize]);
        }
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_length(0x0102, 2, Endianness::BigEndian).unwrap();
        encoder.write_length(0x0102, 2, Endianness::LittleEndian).unwrap();
        assert_eq!(encoder.finish(), vec![1, 2, 2, 1]);
    }

    #[test]
    fn write_length_rejects_overflow_without_writing() {
        for (width, value) in [(1u8, 0x100u64), (2, 0x1_0000), (4, 0x1_0000_0000), (3, 1)] {
            let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
            assert!(matches!(
                encoder.write_length(value, width, Endianness::BigEndian),
                Err(BinSchemaError::InvalidValue(_))
            ));
            assert!(encoder.finish().is_empty());
        }
    }

    #[test]
    fn frame_bounds_reads_and_has_to_be_filled() {
        let bytes = [1u8, 2, 3, 4];
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        assert!(matches!(decoder.enter_frame(usize::MAX), Err(BinSchemaError::UnexpectedEof)));

        let mut frame = decoder.enter_frame(3).unwrap();
        assert!(decoder.next_in_frame(&mut frame).unwrap());
        decoder.read_uint16(Endianness::BigEndian).unwrap();
        assert!(decoder.next_in_frame(&mut frame).unwrap());
        // One byte is left in the frame, though the input has two.
        assert!(matches!(
            decoder.read_uint16(Endianness::BigEndian),
            Err(BinSchemaError::InvalidValue(_))
        ));
        assert!(matches!(decoder.enter_frame(2), Err(BinSchemaError::InvalidValue(_))));
        decoder.read_uint8().unwrap();
        assert!(!decoder.next_in_frame(&mut frame).unwrap());
        decoder.leave_frame(frame).unwrap();
        assert_eq!(decoder.read_uint8().unwrap(), 4);
        assert!(matches!(decoder.read_uint8(), Err(BinSchemaError::UnexpectedEof)));
    }

    #[test]
    fn frame_rejects_unfilled_and_zero_width_items() {
        let bytes = [1u8, 2];
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        let mut frame = decoder.enter_frame(2).unwrap();
        assert!(decoder.next_in_frame(&mut frame).unwrap());
        assert!(matches!(decoder.next_in_frame(&mut frame), Err(BinSchemaError::InvalidValue(_))));
        assert!(matches!(decoder.leave_frame(frame), Err(BinSchemaError::InvalidValue(_))));
    }

    #[test]
    fn zero_width_items_share_one_budget_per_decoder() {
        let bytes = [1u8, 2];
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        // The first item of a run, and items that took input, cost nothing.
        for _ in 0..2 {
            let mut last = None;
            decoder.next_item(&mut last).unwrap();
            for _ in 0..MAX_ZERO_WIDTH_ITEMS / 2 {
                decoder.next_item(&mut last).unwrap();
            }
        }
        let mut last = None;
        decoder.next_item(&mut last).unwrap();
        decoder.read_bits(1).unwrap();
        decoder.next_item(&mut last).unwrap();
        assert!(matches!(decoder.next_item(&mut last), Err(BinSchemaError::InvalidValue(_))));
    }

    #[test]
    fn frame_keeps_an_unaligned_start() {
        let bytes = [0xAB, 0xCD, 0xEF];
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        decoder.read_bits(4).unwrap();
        assert!(decoder.enter_frame(3).is_err());
        let mut frame = decoder.enter_frame(1).unwrap();
        assert!(decoder.next_in_frame(&mut frame).unwrap());
        assert_eq!(decoder.read_bits(8).unwrap(), 0xBC);
        assert!(!decoder.next_in_frame(&mut frame).unwrap());
        decoder.leave_frame(frame).unwrap();
        assert_eq!(decoder.read_bits(4).unwrap(), 0xD);
    }

    #[test]
    fn view_input_reads_outside_the_frame_and_restores_it() {
        let bytes = [1u8, 2, 3, 4];
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        let frame = decoder.enter_frame(2).unwrap();
        decoder.read_bits(3).unwrap();
        let view = decoder.view_input();
        decoder.seek(3).unwrap();
        assert_eq!(decoder.read_uint8().unwrap(), 4);
        decoder.restore(view);
        decoder.read_bits(5).unwrap();
        assert_eq!(decoder.read_uint8().unwrap(), 2);
        assert!(matches!(decoder.read_uint8(), Err(BinSchemaError::InvalidValue(_))));
        decoder.leave_frame(frame).unwrap();
    }

    #[test]
    fn whole_byte_length_rejects_a_partial_byte() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_uint8(1);
        assert_eq!(encoder.whole_byte_length().unwrap(), 1);
        encoder.write_bits(1, 4).unwrap();
        assert!(matches!(encoder.whole_byte_length(), Err(BinSchemaError::AlignmentRequired(_))));
    }

    #[test]
    fn test_uint8_roundtrip() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_uint8(42);
        encoder.write_uint8(255);
        encoder.write_uint8(0);

        let bytes = encoder.finish();
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);

        assert_eq!(decoder.read_uint8().unwrap(), 42);
        assert_eq!(decoder.read_uint8().unwrap(), 255);
        assert_eq!(decoder.read_uint8().unwrap(), 0);
    }

    #[test]
    fn test_uint16_big_endian() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_uint16(0x1234, Endianness::BigEndian);

        let bytes = encoder.finish();
        assert_eq!(bytes, vec![0x12, 0x34]);

        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        assert_eq!(decoder.read_uint16(Endianness::BigEndian).unwrap(), 0x1234);
    }

    #[test]
    fn test_float32_special_values() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_float32(f32::INFINITY, Endianness::BigEndian);
        encoder.write_float32(f32::NEG_INFINITY, Endianness::BigEndian);

        let bytes = encoder.finish();
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);

        assert_eq!(decoder.read_float32(Endianness::BigEndian).unwrap(), f32::INFINITY);
        assert_eq!(decoder.read_float32(Endianness::BigEndian).unwrap(), f32::NEG_INFINITY);
    }

    #[test]
    fn test_encoder_with_capacity() {
        let mut encoder = BitStreamEncoder::with_capacity(16, BitOrder::MsbFirst);
        encoder.write_uint32(0x12345678, Endianness::LittleEndian);
        let bytes = encoder.finish();
        assert_eq!(bytes, vec![0x78, 0x56, 0x34, 0x12]);
    }

    #[test]
    fn test_encoder_clear() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_uint8(42);
        encoder.clear();
        encoder.write_uint8(99);
        let bytes = encoder.finish();
        assert_eq!(bytes, vec![99]);
    }

    #[test]
    fn test_byte_aligned_write_byte() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_byte(0x42);
        encoder.write_byte(0xFF);
        let bytes = encoder.finish();
        assert_eq!(bytes, vec![0x42, 0xFF]);

        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        assert_eq!(decoder.read_byte().unwrap(), 0x42);
        assert_eq!(decoder.read_byte().unwrap(), 0xFF);
    }

    #[test]
    fn test_byte_aligned_u16() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_u16_le(0x1234);
        encoder.write_u16_be(0x5678);
        let bytes = encoder.finish();
        assert_eq!(bytes, vec![0x34, 0x12, 0x56, 0x78]);

        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        assert_eq!(decoder.read_u16_le().unwrap(), 0x1234);
        assert_eq!(decoder.read_u16_be().unwrap(), 0x5678);
    }

    #[test]
    fn test_byte_aligned_u32() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_u32_le(0x12345678);
        encoder.write_u32_be(0xDEADBEEF);
        let bytes = encoder.finish();
        assert_eq!(bytes, vec![0x78, 0x56, 0x34, 0x12, 0xDE, 0xAD, 0xBE, 0xEF]);

        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        assert_eq!(decoder.read_u32_le().unwrap(), 0x12345678);
        assert_eq!(decoder.read_u32_be().unwrap(), 0xDEADBEEF);
    }

    #[test]
    fn test_byte_aligned_u64() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_u64_le(0x0102030405060708);
        encoder.write_u64_be(0x0102030405060708);
        let bytes = encoder.finish();

        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        assert_eq!(decoder.read_u64_le().unwrap(), 0x0102030405060708);
        assert_eq!(decoder.read_u64_be().unwrap(), 0x0102030405060708);
    }

    #[test]
    fn test_byte_aligned_matches_generic() {
        // Verify byte-aligned methods produce identical output to generic methods
        let mut enc_aligned = BitStreamEncoder::new(BitOrder::MsbFirst);
        enc_aligned.write_byte(0x42);
        enc_aligned.write_u16_le(0x1234);
        enc_aligned.write_u32_be(0xDEADBEEF);
        enc_aligned.write_u64_le(0x0102030405060708);

        let mut enc_generic = BitStreamEncoder::new(BitOrder::MsbFirst);
        enc_generic.write_uint8(0x42);
        enc_generic.write_uint16(0x1234, Endianness::LittleEndian);
        enc_generic.write_uint32(0xDEADBEEF, Endianness::BigEndian);
        enc_generic.write_uint64(0x0102030405060708, Endianness::LittleEndian);

        assert_eq!(enc_aligned.finish(), enc_generic.finish());
    }

    #[test]
    fn sleb128_i64_extremes_and_overflow_do_not_panic() {
        for value in [i64::MIN, i64::MAX, -1, 0] {
            let mut enc = BitStreamEncoder::new(BitOrder::MsbFirst);
            enc.write_varlength_signed(value, "leb128_signed").unwrap();
            let bytes = enc.finish();
            let mut dec = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
            assert_eq!(dec.read_varlength_signed("leb128_signed").unwrap(), value);
        }
        // 10th-byte overflow and 11-byte continuation must return InvalidEncoding, never panic.
        for bad in [
            vec![0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01],
            vec![0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7e],
            vec![0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00],
        ] {
            let mut dec = BitStreamDecoder::new(&bad, BitOrder::MsbFirst);
            assert!(matches!(
                dec.read_varlength_signed("leb128_signed"),
                Err(BinSchemaError::InvalidEncoding(_))
            ));
        }
    }

    #[test]
    fn der_rejects_indefinite_length_and_ebml_rejects_zero() {
        let mut dec = BitStreamDecoder::new(&[0x80], BitOrder::MsbFirst);
        assert!(matches!(
            dec.read_varlength("der"),
            Err(BinSchemaError::InvalidEncoding(_))
        ));

        let mut dec2 = BitStreamDecoder::new(&[0x00, 0, 0, 0, 0, 0, 0, 0], BitOrder::MsbFirst);
        assert!(matches!(
            dec2.read_varlength("ebml"),
            Err(BinSchemaError::InvalidEncoding(_))
        ));
    }
}
