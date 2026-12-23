//! BitStream — low-level bit-level reading/writing for the Zig runtime.
//!
//! Direct port of the TypeScript reference (`src/runtime/bit-stream.ts`) and
//! its Python sibling (`python/runtime/bitstream.py`). Byte ordering and bit
//! ordering semantics are identical across all runtimes so the shared JSON
//! test corpus produces the same bytes everywhere.
//!
//! Two-pass encoding is load-bearing here: the encoder accumulates into an
//! owned `ArrayList(u8)`, never straight to an output sink, so a length/
//! position/CRC prefix can be written as a fixed-width *placeholder* and
//! back-patched once the content that determines it has been encoded. See
//! `placeholderU32` / `patchU32`.
//!
//! Allocator convention: the encoder owns its buffer and stores the allocator
//! it was created with. `finish()` returns a caller-owned slice. The decoder
//! borrows the input bytes and never allocates.

const std = @import("std");
const err = @import("errors.zig");
const expr = @import("expr.zig");
const strenc = @import("strenc.zig");
const Error = err.Error;

pub const Endianness = enum { big_endian, little_endian };
pub const BitOrder = enum { msb_first, lsb_first };

/// Compute CRC32 (IEEE polynomial) returning an unsigned 32-bit value. Matches
/// zlib.crc32 / Go hash/crc32 / Rust crc32fast over the same bytes.
pub fn computeCrc32(data: []const u8) u32 {
    return std.hash.Crc32.hash(data);
}

/// Handle returned by a placeholder reservation. Records the absolute byte
/// offset of a fixed-width slot in the encoder buffer, and the bit of that byte
/// that it starts at, so it can be patched later. Carrying the width lets `patch()` validate the caller patches with a
/// matching method.
pub const Placeholder = struct {
    offset: usize,
    width: u8, // bytes
    bit: u4 = 0,
};

pub const BitStreamEncoder = struct {
    allocator: std.mem.Allocator,
    bytes: std.ArrayList(u8) = .empty,
    current_byte: u8 = 0,
    bit_offset: u4 = 0, // bits used in current_byte (0-7)
    total_bits_written: usize = 0,
    bit_order: BitOrder,

    pub fn init(allocator: std.mem.Allocator, bit_order: BitOrder) BitStreamEncoder {
        return .{ .allocator = allocator, .bit_order = bit_order };
    }

    pub fn deinit(self: *BitStreamEncoder) void {
        self.bytes.deinit(self.allocator);
    }

    fn writeBit(self: *BitStreamEncoder, bit: u1) Error!void {
        const shift: u3 = @intCast(if (self.bit_order == .msb_first) 7 - self.bit_offset else self.bit_offset);
        const byte = self.current_byte | (@as(u8, bit) << shift);

        if (self.bit_offset == 7) {
            // Before any state changes: if this fails the bit was not written.
            try self.bytes.append(self.allocator, byte);
            self.current_byte = 0;
            self.bit_offset = 0;
        } else {
            self.current_byte = byte;
            self.bit_offset += 1;
        }
        self.total_bits_written += 1;
    }

    /// Write `value` in `size` bits. Fails with `error.InvalidValue` if it needs
    /// more, or if `size` is not 1 to 64.
    pub fn writeBits(self: *BitStreamEncoder, value: u64, size: u7) Error!void {
        if (size < 1 or size > 64) return error.InvalidValue;
        if (size < 64 and value >> @intCast(size) != 0) return error.InvalidValue;

        if (self.bit_order == .lsb_first) {
            var i: u7 = 0;
            while (i < size) : (i += 1) {
                try self.writeBit(@intCast((value >> @intCast(i)) & 1));
            }
        } else {
            var i: u7 = size;
            while (i > 0) {
                i -= 1;
                try self.writeBit(@intCast((value >> @intCast(i)) & 1));
            }
        }
    }

    pub fn writeUint8(self: *BitStreamEncoder, value: u8) Error!void {
        if (self.bit_offset == 0) {
            try self.bytes.append(self.allocator, value);
        } else {
            // Misaligned: write LSB-first into the partial byte stream, matching
            // the Python/TS reference (which loops bit 0..7 here).
            var i: u4 = 0;
            while (i < 8) : (i += 1) {
                try self.writeBit(@intCast((value >> @intCast(i)) & 1));
            }
        }
    }

    pub fn writeUint16(self: *BitStreamEncoder, value: u16, endianness: Endianness) Error!void {
        if (endianness == .big_endian) {
            try self.writeUint8(@intCast((value >> 8) & 0xFF));
            try self.writeUint8(@intCast(value & 0xFF));
        } else {
            try self.writeUint8(@intCast(value & 0xFF));
            try self.writeUint8(@intCast((value >> 8) & 0xFF));
        }
    }

    pub fn writeUint32(self: *BitStreamEncoder, value: u32, endianness: Endianness) Error!void {
        if (endianness == .big_endian) {
            try self.writeUint8(@intCast((value >> 24) & 0xFF));
            try self.writeUint8(@intCast((value >> 16) & 0xFF));
            try self.writeUint8(@intCast((value >> 8) & 0xFF));
            try self.writeUint8(@intCast(value & 0xFF));
        } else {
            try self.writeUint8(@intCast(value & 0xFF));
            try self.writeUint8(@intCast((value >> 8) & 0xFF));
            try self.writeUint8(@intCast((value >> 16) & 0xFF));
            try self.writeUint8(@intCast((value >> 24) & 0xFF));
        }
    }

    pub fn writeUint64(self: *BitStreamEncoder, value: u64, endianness: Endianness) Error!void {
        if (endianness == .big_endian) {
            var i: u4 = 8;
            while (i > 0) {
                i -= 1;
                try self.writeUint8(@intCast((value >> (@as(u6, i) * 8)) & 0xFF));
            }
        } else {
            var i: u4 = 0;
            while (i < 8) : (i += 1) {
                try self.writeUint8(@intCast((value >> (@as(u6, i) * 8)) & 0xFF));
            }
        }
    }

    pub fn writeInt8(self: *BitStreamEncoder, value: i8) Error!void {
        try self.writeUint8(@bitCast(value));
    }

    pub fn writeInt16(self: *BitStreamEncoder, value: i16, endianness: Endianness) Error!void {
        try self.writeUint16(@bitCast(value), endianness);
    }

    pub fn writeInt32(self: *BitStreamEncoder, value: i32, endianness: Endianness) Error!void {
        try self.writeUint32(@bitCast(value), endianness);
    }

    pub fn writeInt64(self: *BitStreamEncoder, value: i64, endianness: Endianness) Error!void {
        try self.writeUint64(@bitCast(value), endianness);
    }

    pub fn writeFloat32(self: *BitStreamEncoder, value: f32, endianness: Endianness) Error!void {
        const bits: u32 = @bitCast(value);
        try self.writeUint32(bits, endianness);
    }

    pub fn writeFloat64(self: *BitStreamEncoder, value: f64, endianness: Endianness) Error!void {
        const bits: u64 = @bitCast(value);
        try self.writeUint64(bits, endianness);
    }

    pub fn writeBytes(self: *BitStreamEncoder, data: []const u8) Error!void {
        if (self.bit_offset == 0) {
            try self.bytes.appendSlice(self.allocator, data);
        } else {
            for (data) |b| try self.writeUint8(b);
        }
    }

    // ---- Text ----

    pub const writeText = strenc.writeText;
    pub const writeTerminatedText = strenc.writeTerminatedText;
    pub const writePaddedText = strenc.writePaddedText;

    // ---- Variable-length integer encodings ----

    pub fn writeVarlengthDer(self: *BitStreamEncoder, value: u64) Error!void {
        if (value < 128) {
            try self.writeUint8(@intCast(value));
        } else {
            var num_bytes: u6 = 0;
            var temp = value;
            while (temp > 0) : (temp /= 256) num_bytes += 1;
            try self.writeUint8(0x80 | @as(u8, num_bytes));
            var i: u6 = num_bytes;
            while (i > 0) {
                i -= 1;
                try self.writeUint8(@intCast((value >> @as(u6, @intCast(@as(usize, i) * 8))) & 0xFF));
            }
        }
    }

    pub fn writeVarlengthLeb128(self: *BitStreamEncoder, value: u64) Error!void {
        var v = value;
        while (true) {
            var byte: u8 = @intCast(v & 0x7F);
            v >>= 7;
            if (v != 0) byte |= 0x80;
            try self.writeUint8(byte);
            if (v == 0) break;
        }
    }

    pub fn writeVarlengthEbml(self: *BitStreamEncoder, value: u64) Error!void {
        var width: u6 = 1;
        var max_val: u64 = (@as(u64, 1) << 7) - 2;
        while (value > max_val and width < 8) {
            width += 1;
            max_val = (@as(u64, 1) << @intCast(width * 7)) - 2;
        }
        if (value > max_val) return error.InvalidValue;
        const marker_bit: u64 = @as(u64, 1) << @intCast(width * 7);
        const encoded = marker_bit | value;
        var i: u6 = width;
        while (i > 0) {
            i -= 1;
            try self.writeUint8(@intCast((encoded >> @as(u6, @intCast(@as(usize, i) * 8))) & 0xFF));
        }
    }

    pub fn writeVarlengthVlq(self: *BitStreamEncoder, value: u64) Error!void {
        if (value > 0x0FFFFFFF) return error.InvalidValue;
        var buf: [5]u8 = undefined;
        var n: usize = 0;
        var remaining = value;
        buf[n] = @intCast(remaining & 0x7F);
        n += 1;
        remaining >>= 7;
        while (remaining > 0) {
            buf[n] = @intCast((remaining & 0x7F) | 0x80);
            n += 1;
            remaining >>= 7;
        }
        var i: usize = n;
        while (i > 0) {
            i -= 1;
            try self.writeUint8(buf[i]);
        }
    }

    pub fn writeVarlengthZigzag(self: *BitStreamEncoder, value: i64) Error!void {
        const encoded: u64 = @bitCast((value << 1) ^ (value >> 63));
        var v = encoded;
        while (true) {
            var byte: u8 = @intCast(v & 0x7F);
            v >>= 7;
            if (v != 0) byte |= 0x80;
            try self.writeUint8(byte);
            if (v == 0) break;
        }
    }

    pub fn writeVarlengthSleb128(self: *BitStreamEncoder, value: i64) Error!void {
        var v = value;
        var more = true;
        while (more) {
            var byte: u8 = @intCast(v & 0x7F);
            v >>= 7; // arithmetic shift
            const sign_bit = byte & 0x40;
            if ((v == 0 and sign_bit == 0) or (v == -1 and sign_bit != 0)) {
                more = false;
            } else {
                byte |= 0x80;
            }
            try self.writeUint8(byte);
        }
    }

    // ---- Position / two-pass support ----

    /// Current byte position (number of fully-flushed bytes). Mirrors Python's
    /// `byte_offset` property. Assumes byte alignment (bit_offset == 0) for the
    /// two-pass length/position machinery that calls it.
    pub fn byteOffset(self: *const BitStreamEncoder) usize {
        return self.bytes.items.len;
    }

    /// Where the next bit goes, counted in bits.
    pub fn bitPosition(self: *const BitStreamEncoder) u64 {
        return @as(u64, self.bytes.items.len) * 8 + self.bit_offset;
    }

    /// Length in bytes of what was written since (`start_byte`, `start_bit`).
    /// Fails if that is not a whole number of bytes: such content has no byte
    /// length to put in a length prefix.
    pub fn wholeBytesSince(self: *const BitStreamEncoder, start_byte: usize, start_bit: u4) Error!usize {
        if (self.bit_offset != start_bit) return error.AlignmentRequired;
        return self.bytes.items.len - start_byte;
    }

    /// An encoder for what goes in front of everything written since (`start_byte`,
    /// `start_bit`): it goes on from the bit before that. `buffer` holds its output.
    pub fn prefixEncoder(self: *const BitStreamEncoder, start_byte: usize, start_bit: u4, buffer: []u8) BitStreamEncoder {
        const byte = if (start_byte < self.bytes.items.len) self.bytes.items[start_byte] else self.current_byte;
        return .{
            .allocator = self.allocator,
            .bytes = .initBuffer(buffer),
            .bit_order = self.bit_order,
            .current_byte = byte & self.writtenMask(start_bit),
            .bit_offset = start_bit,
        };
    }

    /// Insert what `prefix`, from `prefixEncoder` for the same place, holds. That has
    /// to be a whole number of bytes, so what follows keeps its place within a byte.
    pub fn insertPrefix(self: *BitStreamEncoder, start_byte: usize, start_bit: u4, prefix: *const BitStreamEncoder) Error!void {
        if (prefix.bit_offset != start_bit) return error.AlignmentRequired;
        try self.bytes.insertSlice(self.allocator, start_byte, prefix.bytes.items);
        // The byte that the content began in now starts with the end of the prefix
        self.replaceStart(start_byte + prefix.bytes.items.len, start_bit, prefix.current_byte);
    }

    /// The bits of a byte that the first `count` bits written to it take.
    fn writtenMask(self: *const BitStreamEncoder, count: u4) u8 {
        const low = (@as(u16, 1) << count) - 1;
        return @intCast(if (self.bit_order == .lsb_first) low else (low << (8 - count)) & 0xFF);
    }

    /// Reserve a fixed-width little/big-endian slot to be patched later. Writes
    /// zero bytes now and returns a handle recording the offset + width. The
    /// canonical two-pass primitive: write placeholder, encode content, patch.
    pub fn placeholderU8(self: *BitStreamEncoder) Error!Placeholder {
        const off = self.byteOffset();
        const bit = self.bit_offset;
        try self.writeUint8(0);
        return .{ .offset = off, .width = 1, .bit = bit };
    }

    pub fn placeholderU16(self: *BitStreamEncoder) Error!Placeholder {
        const off = self.byteOffset();
        const bit = self.bit_offset;
        try self.writeUint16(0, .big_endian);
        return .{ .offset = off, .width = 2, .bit = bit };
    }

    pub fn placeholderU32(self: *BitStreamEncoder) Error!Placeholder {
        const off = self.byteOffset();
        const bit = self.bit_offset;
        try self.writeUint32(0, .big_endian);
        return .{ .offset = off, .width = 4, .bit = bit };
    }

    pub fn placeholderU64(self: *BitStreamEncoder) Error!Placeholder {
        const off = self.byteOffset();
        const bit = self.bit_offset;
        try self.writeUint64(0, .big_endian);
        return .{ .offset = off, .width = 8, .bit = bit };
    }

    pub fn patchUint8(self: *BitStreamEncoder, offset: usize, value: u8) void {
        self.bytes.items[offset] = value;
    }

    pub fn patchUint16(self: *BitStreamEncoder, offset: usize, value: u16, endianness: Endianness) void {
        if (endianness == .big_endian) {
            self.bytes.items[offset] = @intCast((value >> 8) & 0xFF);
            self.bytes.items[offset + 1] = @intCast(value & 0xFF);
        } else {
            self.bytes.items[offset] = @intCast(value & 0xFF);
            self.bytes.items[offset + 1] = @intCast((value >> 8) & 0xFF);
        }
    }

    pub fn patchUint32(self: *BitStreamEncoder, offset: usize, value: u32, endianness: Endianness) void {
        if (endianness == .big_endian) {
            self.bytes.items[offset] = @intCast((value >> 24) & 0xFF);
            self.bytes.items[offset + 1] = @intCast((value >> 16) & 0xFF);
            self.bytes.items[offset + 2] = @intCast((value >> 8) & 0xFF);
            self.bytes.items[offset + 3] = @intCast(value & 0xFF);
        } else {
            self.bytes.items[offset] = @intCast(value & 0xFF);
            self.bytes.items[offset + 1] = @intCast((value >> 8) & 0xFF);
            self.bytes.items[offset + 2] = @intCast((value >> 16) & 0xFF);
            self.bytes.items[offset + 3] = @intCast((value >> 24) & 0xFF);
        }
    }

    pub fn patchUint64(self: *BitStreamEncoder, offset: usize, value: u64, endianness: Endianness) void {
        if (endianness == .big_endian) {
            var i: u4 = 0;
            while (i < 8) : (i += 1) {
                self.bytes.items[offset + i] = @intCast((value >> (56 - @as(u6, i) * 8)) & 0xFF);
            }
        } else {
            var i: u4 = 0;
            while (i < 8) : (i += 1) {
                self.bytes.items[offset + i] = @intCast((value >> (@as(u6, i) * 8)) & 0xFF);
            }
        }
    }

    /// Write a computed length, count or offset as an unsigned `T`. Fails with
    /// `error.InvalidValue` if it doesn't fit, since a truncated length makes
    /// every reader misparse what follows.
    pub fn writeLength(self: *BitStreamEncoder, comptime T: type, value: anytype, endianness: Endianness) Error!void {
        const v = try checkedIntCast(T, value);
        switch (T) {
            u8 => try self.writeUint8(v),
            u16 => try self.writeUint16(v, endianness),
            u32 => try self.writeUint32(v, endianness),
            u64 => try self.writeUint64(v, endianness),
            else => @compileError("writeLength takes u8, u16, u32 or u64"),
        }
    }

    /// Patch a placeholder. Fails with `error.InvalidValue` if the value doesn't
    /// fit the width that was reserved.
    pub fn patch(self: *BitStreamEncoder, p: Placeholder, value: u64, endianness: Endianness) Error!void {
        if (p.bit != 0) return self.patchInsideByte(p, value, endianness);
        switch (p.width) {
            1 => self.patchUint8(p.offset, try checkedIntCast(u8, value)),
            2 => self.patchUint16(p.offset, try checkedIntCast(u16, value), endianness),
            4 => self.patchUint32(p.offset, try checkedIntCast(u32, value), endianness),
            8 => self.patchUint64(p.offset, value, endianness),
            else => unreachable,
        }
    }

    /// Patch a placeholder that starts inside a byte, and so ends inside another one.
    fn patchInsideByte(self: *BitStreamEncoder, p: Placeholder, value: u64, endianness: Endianness) Error!void {
        var buffer: [8]u8 = undefined;
        var slot = self.prefixEncoder(p.offset, p.bit, &buffer);
        switch (p.width) {
            1 => try slot.writeLength(u8, value, endianness),
            2 => try slot.writeLength(u16, value, endianness),
            4 => try slot.writeLength(u32, value, endianness),
            8 => try slot.writeLength(u64, value, endianness),
            else => unreachable,
        }
        @memcpy(self.bytes.items[p.offset..][0..p.width], slot.bytes.items);
        self.replaceStart(p.offset + p.width, p.bit, slot.current_byte);
    }

    /// Replace the first `bits` bits of a byte, which may be the one not full yet.
    fn replaceStart(self: *BitStreamEncoder, offset: usize, bits: u4, start: u8) void {
        const byte = if (offset < self.bytes.items.len) &self.bytes.items[offset] else &self.current_byte;
        byte.* = (byte.* & ~self.writtenMask(bits)) | start;
    }

    /// Flush any partial byte and return a caller-owned slice of the encoded
    /// bytes. The encoder is left empty and may be reused.
    pub fn finish(self: *BitStreamEncoder) Error![]u8 {
        if (self.bit_offset > 0) {
            try self.bytes.append(self.allocator, self.current_byte);
            self.current_byte = 0;
            self.bit_offset = 0;
        }
        return self.bytes.toOwnedSlice(self.allocator);
    }

    /// Borrow the current buffer without transferring ownership (flushes the
    /// partial byte first). Used when splicing a sub-encoder's bytes into a
    /// parent during two-pass content-first encoding.
    pub fn view(self: *BitStreamEncoder) Error![]const u8 {
        if (self.bit_offset > 0) {
            try self.bytes.append(self.allocator, self.current_byte);
            self.current_byte = 0;
            self.bit_offset = 0;
        }
        return self.bytes.items;
    }
};

/// The limit that applies until `setMaxNestingDepth` is called.
pub const default_max_nesting_depth: usize = 128;

var max_nesting_depth: std.atomic.Value(usize) = .init(default_max_nesting_depth);

/// Set how many values of recursive types may be nested in each other in one
/// decode. Applies to every decode from now on. Input that nests deeper fails with
/// `error.InvalidValue`. Every level takes stack space, so a much higher limit
/// needs threads with a larger stack.
pub fn setMaxNestingDepth(levels: usize) void {
    max_nesting_depth.store(levels, .monotonic);
}

/// A decoded value of the message, in the stack frame that decodes it.
pub const RootValue = struct {
    path: []const u8,
    value: ?i128,
    next: ?*const RootValue,
};

/// Where a decoder stands and which bytes it may read.
pub const DecodeView = struct {
    bytes: []const u8,
    in_frame: bool,
    byte_offset: usize,
    bit_offset: u4,
};

/// A run of bytes that has to be filled exactly by whole items. Made by
/// `BitStreamDecoder.enterFrame`.
pub const DecodeFrame = struct {
    outer_bytes: []const u8,
    outer_in_frame: bool,
    end_byte: usize,
    end_bit: u4,
    /// Cursor before the current item; null before the first one.
    last_byte: ?usize = null,
    last_bit: u4 = 0,
};

pub const BitStreamDecoder = struct {
    pub const max_position_stack_depth: usize = 128;

    /// How many array items that take no input one decoder accepts. Their count
    /// is not limited by the input's size, so without a limit a few bytes could
    /// ask for billions of them.
    pub const max_zero_width_items: usize = 1 << 16;

    /// The bytes reads may touch: the whole input, or, inside a frame, the input
    /// up to the frame's end. Offsets are the same either way.
    bytes: []const u8,
    input: []const u8,
    in_frame: bool = false,
    byte_offset: usize = 0,
    bit_offset: u4 = 0,
    bit_order: BitOrder,
    saved_positions: [max_position_stack_depth]DecodeView = undefined,
    saved_len: usize = 0,
    /// Array items decoded so far that took no input.
    zero_width_items: usize = 0,
    /// What the `compressed` regions read so far expand to, in bytes.
    decompressed_bytes: u64 = 0,
    /// Values of recursive types being decoded right now.
    nesting_depth: usize = 0,
    /// Whether the struct that the decode started with has claimed to be the root.
    in_root: bool = false,
    /// What that struct has published for `_root.<path>` so far, latest first.
    root_values: ?*const RootValue = null,

    pub fn init(data: []const u8, bit_order: BitOrder) BitStreamDecoder {
        return .{ .bytes = data, .input = data, .bit_order = bit_order };
    }

    /// A decoder for `bytes` that belong to this decode but are read on their own,
    /// such as a decompressed region. It continues this decoder's count of what
    /// the limits allow; hand that back with `leaveRegion`. The bytes are all
    /// there, so running out of them means the data is malformed.
    pub fn enterRegion(self: *const BitStreamDecoder, bytes: []const u8) BitStreamDecoder {
        var region = init(bytes, self.bit_order);
        region.in_frame = true;
        region.zero_width_items = self.zero_width_items;
        region.decompressed_bytes = self.decompressed_bytes;
        region.nesting_depth = self.nesting_depth;
        region.in_root = self.in_root;
        region.root_values = self.root_values;
        return region;
    }

    /// Take over what the region's decoder has used of the limits.
    pub fn leaveRegion(self: *BitStreamDecoder, region: *const BitStreamDecoder) void {
        self.zero_width_items = region.zero_width_items;
        self.decompressed_bytes = region.decompressed_bytes;
    }

    /// Count a region that expands to `size` bytes towards the `limit` for the
    /// whole decode. Called before decompressing it.
    pub fn chargeDecompressed(self: *BitStreamDecoder, size: u64, limit: u64) Error!void {
        const total = self.decompressed_bytes +| size;
        if (total > limit or total == std.math.maxInt(u64)) return error.InvalidValue;
        self.decompressed_bytes = total;
    }

    /// Start decoding a value of a recursive type. The input decides how deep those
    /// go, so without a limit it could exhaust the stack.
    pub fn enterNested(self: *BitStreamDecoder) Error!void {
        return self.enterNestedWithin(max_nesting_depth.load(.monotonic));
    }

    fn enterNestedWithin(self: *BitStreamDecoder, limit: usize) Error!void {
        if (self.nesting_depth >= limit) return error.InvalidValue;
        self.nesting_depth += 1;
    }

    /// End the value that the last `enterNested` that succeeded started.
    pub fn leaveNested(self: *BitStreamDecoder) void {
        self.nesting_depth -= 1;
    }

    /// Whether the struct about to be decoded is the message itself: the outermost
    /// one of this decode. That one publishes the values which nested types refer
    /// to, and has to call `leaveRoot` when it is done.
    pub fn enterRoot(self: *BitStreamDecoder) bool {
        if (self.in_root) return false;
        self.in_root = true;
        return true;
    }

    pub fn leaveRoot(self: *BitStreamDecoder) void {
        self.in_root = false;
        self.root_values = null;
    }

    /// Publish the value of the message's field at `path`, which starts with
    /// `_root.`. The caller keeps `node` in place until `leaveRoot`.
    pub fn setRootValue(self: *BitStreamDecoder, node: *RootValue, path: []const u8, value: ?i128) void {
        node.* = .{ .path = path, .value = value, .next = self.root_values };
        self.root_values = node;
    }

    /// The length that the message's field at `path` holds. Fails if the message
    /// has no such value, or has not decoded it yet.
    pub fn rootCount(self: *const BitStreamDecoder, path: []const u8) Error!usize {
        var node = self.root_values;
        while (node) |published| : (node = published.next) {
            if (std.mem.eql(u8, published.path, path)) return expr.count(published.value);
        }
        return error.InvalidValue;
    }

    /// The error for a read past the readable bytes. A frame's bytes were all
    /// there when it was entered, so running out inside one means the data is
    /// malformed; reported as IncompleteData, a streaming caller would keep
    /// waiting for input that cannot help.
    pub fn endOfInput(self: *const BitStreamDecoder) Error {
        return if (self.in_frame) error.InvalidValue else error.IncompleteData;
    }

    /// Start decoding a run of `byte_length` bytes. Until `leaveFrame`, reads
    /// stop at the end of the run as they would at the end of the input.
    pub fn enterFrame(self: *BitStreamDecoder, byte_length: usize) Error!DecodeFrame {
        const partial: usize = if (self.bit_offset > 0) 1 else 0;
        if (byte_length > self.remainingBytes() -| partial) return self.endOfInput();
        const end = self.byte_offset + byte_length;
        const frame: DecodeFrame = .{
            .outer_bytes = self.bytes,
            .outer_in_frame = self.in_frame,
            .end_byte = end,
            .end_bit = self.bit_offset,
        };
        self.bytes = self.bytes[0 .. end + partial];
        self.in_frame = true;
        return frame;
    }

    /// Whether another item follows in the frame. Fails if the previous item
    /// took no input: such items would repeat forever.
    pub fn nextInFrame(self: *const BitStreamDecoder, frame: *DecodeFrame) Error!bool {
        if (self.byte_offset > frame.end_byte or
            (self.byte_offset == frame.end_byte and self.bit_offset >= frame.end_bit)) return false;
        if (frame.last_byte) |last| {
            if (last == self.byte_offset and frame.last_bit == self.bit_offset) return error.InvalidValue;
        }
        frame.last_byte = self.byte_offset;
        frame.last_bit = self.bit_offset;
        return true;
    }

    /// End the frame. Fails unless its items filled it exactly.
    pub fn leaveFrame(self: *BitStreamDecoder, frame: DecodeFrame) Error!void {
        if (self.byte_offset != frame.end_byte or self.bit_offset != frame.end_bit) return error.InvalidValue;
        self.bytes = frame.outer_bytes;
        self.in_frame = frame.outer_in_frame;
    }

    /// End the frame whatever is left of it: decoding goes on behind it.
    pub fn skipFrame(self: *BitStreamDecoder, frame: DecodeFrame) void {
        self.byte_offset = frame.end_byte;
        self.bit_offset = frame.end_bit;
        self.bytes = frame.outer_bytes;
        self.in_frame = frame.outer_in_frame;
    }

    /// Validate an item count read from the input before allocating for it.
    /// `min_item_bits`, at least 1, is the least input one item can take: more
    /// items than the rest of the input can hold is an error.
    pub fn checkItemCount(self: *const BitStreamDecoder, count: usize, min_item_bits: usize) Error!void {
        if (count > self.remainingBytes() *| 8 / min_item_bits) return self.endOfInput();
    }

    /// Called before each item of an array whose items may take no input; `last`
    /// starts as null. Fails once the decoder has seen more than
    /// `max_zero_width_items` items that took none.
    pub fn nextItem(self: *BitStreamDecoder, last: *?usize) Error!void {
        const cursor = self.byte_offset *| 8 +| self.bit_offset;
        if (last.* == cursor) {
            self.zero_width_items += 1;
            if (self.zero_width_items > max_zero_width_items) return error.InvalidValue;
        }
        last.* = cursor;
    }

    pub fn readBit(self: *BitStreamDecoder) Error!u1 {
        if (self.byte_offset >= self.bytes.len) return self.endOfInput();
        const current_byte = self.bytes[self.byte_offset];
        const bit: u1 = if (self.bit_order == .msb_first)
            @intCast((current_byte >> @as(u3, @intCast(7 - self.bit_offset))) & 1)
        else
            @intCast((current_byte >> @as(u3, @intCast(self.bit_offset))) & 1);

        self.bit_offset += 1;
        if (self.bit_offset == 8) {
            self.byte_offset += 1;
            self.bit_offset = 0;
        }
        return bit;
    }

    pub fn readBits(self: *BitStreamDecoder, size: u7) Error!u64 {
        if (size < 1 or size > 64) return error.InvalidValue;
        var result: u64 = 0;
        if (self.bit_order == .lsb_first) {
            var i: u7 = 0;
            while (i < size) : (i += 1) {
                const bit = try self.readBit();
                result |= (@as(u64, bit) << @intCast(i));
            }
        } else {
            var i: u7 = size;
            while (i > 0) {
                i -= 1;
                const bit = try self.readBit();
                result |= (@as(u64, bit) << @intCast(i));
            }
        }
        return result;
    }

    pub fn readUint8(self: *BitStreamDecoder) Error!u8 {
        if (self.bit_offset == 0) {
            if (self.byte_offset >= self.bytes.len) return self.endOfInput();
            const val = self.bytes[self.byte_offset];
            self.byte_offset += 1;
            return val;
        } else {
            var result: u8 = 0;
            var i: u4 = 0;
            while (i < 8) : (i += 1) {
                const bit = try self.readBit();
                result |= (@as(u8, bit) << @intCast(i));
            }
            return result;
        }
    }

    pub fn readBytesSlice(self: *BitStreamDecoder, n: usize) Error![]const u8 {
        if (self.bit_offset != 0) return error.AlignmentRequired;
        if (n > self.bytes.len - self.byte_offset) return self.endOfInput();
        const result = self.bytes[self.byte_offset .. self.byte_offset + n];
        self.byte_offset += n;
        return result;
    }

    pub const readText = strenc.readText;
    pub const readPaddedText = strenc.readPaddedText;
    pub const readTerminatedText = strenc.readTerminatedText;

    /// Read the byte run up to (and consuming) the next `terminator` byte. The
    /// returned slice excludes the terminator. It aliases the input buffer, unless
    /// the run starts in the middle of a byte: then it is a copy from `allocator`.
    /// Errors with IncompleteData if no terminator is found before end of input.
    pub fn readUntilByte(self: *BitStreamDecoder, allocator: std.mem.Allocator, terminator: u8) Error![]const u8 {
        if (self.bit_offset != 0) {
            var copy: std.ArrayList(u8) = .empty;
            errdefer copy.deinit(allocator);
            while (true) {
                const byte = try self.readUint8();
                if (byte == terminator) return copy.toOwnedSlice(allocator);
                try copy.append(allocator, byte);
            }
        }
        const start = self.byte_offset;
        var i = start;
        while (i < self.bytes.len) : (i += 1) {
            if (self.bytes[i] == terminator) {
                self.byte_offset = i + 1; // consume terminator
                return self.bytes[start..i];
            }
        }
        return self.endOfInput();
    }

    pub fn readUint16(self: *BitStreamDecoder, endianness: Endianness) Error!u16 {
        if (self.bit_offset == 0 and self.byte_offset + 2 <= self.bytes.len) {
            const b0 = self.bytes[self.byte_offset];
            const b1 = self.bytes[self.byte_offset + 1];
            self.byte_offset += 2;
            return if (endianness == .big_endian)
                (@as(u16, b0) << 8) | b1
            else
                @as(u16, b0) | (@as(u16, b1) << 8);
        }
        if (endianness == .big_endian) {
            const high = try self.readUint8();
            const low = try self.readUint8();
            return (@as(u16, high) << 8) | low;
        } else {
            const low = try self.readUint8();
            const high = try self.readUint8();
            return (@as(u16, high) << 8) | low;
        }
    }

    pub fn readUint32(self: *BitStreamDecoder, endianness: Endianness) Error!u32 {
        if (self.bit_offset == 0 and self.byte_offset + 4 <= self.bytes.len) {
            const b = self.bytes[self.byte_offset .. self.byte_offset + 4];
            self.byte_offset += 4;
            return if (endianness == .big_endian)
                (@as(u32, b[0]) << 24) | (@as(u32, b[1]) << 16) | (@as(u32, b[2]) << 8) | b[3]
            else
                @as(u32, b[0]) | (@as(u32, b[1]) << 8) | (@as(u32, b[2]) << 16) | (@as(u32, b[3]) << 24);
        }
        var bytes4: [4]u8 = undefined;
        for (&bytes4) |*slot| slot.* = try self.readUint8();
        return if (endianness == .big_endian)
            (@as(u32, bytes4[0]) << 24) | (@as(u32, bytes4[1]) << 16) | (@as(u32, bytes4[2]) << 8) | bytes4[3]
        else
            @as(u32, bytes4[0]) | (@as(u32, bytes4[1]) << 8) | (@as(u32, bytes4[2]) << 16) | (@as(u32, bytes4[3]) << 24);
    }

    pub fn readUint64(self: *BitStreamDecoder, endianness: Endianness) Error!u64 {
        var result: u64 = 0;
        if (endianness == .big_endian) {
            var i: u4 = 0;
            while (i < 8) : (i += 1) {
                result = (result << 8) | try self.readUint8();
            }
        } else {
            var i: u4 = 0;
            while (i < 8) : (i += 1) {
                result |= (@as(u64, try self.readUint8()) << (@as(u6, i) * 8));
            }
        }
        return result;
    }

    pub fn readInt8(self: *BitStreamDecoder) Error!i8 {
        return @bitCast(try self.readUint8());
    }

    pub fn readInt16(self: *BitStreamDecoder, endianness: Endianness) Error!i16 {
        return @bitCast(try self.readUint16(endianness));
    }

    pub fn readInt32(self: *BitStreamDecoder, endianness: Endianness) Error!i32 {
        return @bitCast(try self.readUint32(endianness));
    }

    pub fn readInt64(self: *BitStreamDecoder, endianness: Endianness) Error!i64 {
        return @bitCast(try self.readUint64(endianness));
    }

    pub fn readFloat32(self: *BitStreamDecoder, endianness: Endianness) Error!f32 {
        return @bitCast(try self.readUint32(endianness));
    }

    pub fn readFloat64(self: *BitStreamDecoder, endianness: Endianness) Error!f64 {
        return @bitCast(try self.readUint64(endianness));
    }

    // ---- Variable-length integer decodings ----

    pub fn readVarlengthDer(self: *BitStreamDecoder) Error!u64 {
        const first_byte = try self.readUint8();
        if (first_byte < 0x80) return first_byte;
        const num_bytes = first_byte & 0x7F;
        if (num_bytes == 0) return error.InvalidEncoding;
        if (num_bytes > 8) return error.InvalidEncoding;
        var value: u64 = 0;
        var i: u8 = 0;
        while (i < num_bytes) : (i += 1) value = (value << 8) | try self.readUint8();
        // DER allows only the shortest encoding.
        if (value < 128 or value >> @intCast(8 * (num_bytes - 1)) == 0) return error.InvalidEncoding;
        return value;
    }

    pub fn readVarlengthLeb128(self: *BitStreamDecoder) Error!u64 {
        return self.readLeb128(false);
    }

    /// Canonical LEB128: the bytes of minimal LEB128 and nothing else. Rejects
    /// over-long forms (a multi-byte encoding whose last byte is 0x00) and
    /// values above 64 bits, so each value has exactly one encoding.
    pub fn readVarlengthLeb128Canonical(self: *BitStreamDecoder) Error!u64 {
        return self.readLeb128(true);
    }

    /// Unsigned LEB128 limited to 64 bits. The tenth byte may only carry bit 63;
    /// later bytes may only pad (plain form) and are an error in canonical form.
    fn readLeb128(self: *BitStreamDecoder, canonical: bool) Error!u64 {
        var result: u64 = 0;
        var index: usize = 0;
        while (true) : (index += 1) {
            const byte = try self.readUint8();
            const payload = byte & 0x7F;
            const allowed: u8 = if (index < 9) 0x7F else if (index == 9) 0x01 else 0x00;
            if ((payload & ~allowed) != 0 or (canonical and index == 9 and (byte & 0x80) != 0)) {
                return error.InvalidEncoding;
            }
            if (index < 10) result |= @as(u64, payload) << @intCast(7 * index);
            if ((byte & 0x80) == 0) {
                if (canonical and byte == 0 and index > 0) return error.InvalidEncoding;
                return result;
            }
        }
    }

    pub fn readVarlengthEbml(self: *BitStreamDecoder) Error!u64 {
        const first_byte = try self.readUint8();
        var width: u6 = 1;
        var mask: u8 = 0x80;
        while (width <= 8 and (first_byte & mask) == 0) {
            width += 1;
            mask >>= 1;
        }
        if (width > 8) return error.InvalidEncoding;
        var value: u64 = first_byte & (mask - 1);
        var i: u6 = 1;
        while (i < width) : (i += 1) value = (value << 8) | try self.readUint8();
        return value;
    }

    pub fn readVarlengthVlq(self: *BitStreamDecoder) Error!u64 {
        var result: u64 = 0;
        var bytes_read: u8 = 0;
        while (true) {
            if (bytes_read >= 4) return error.InvalidEncoding;
            const byte = try self.readUint8();
            bytes_read += 1;
            result = (result << 7) | (byte & 0x7F);
            if ((byte & 0x80) == 0) break;
        }
        return result;
    }

    pub fn readVarlengthZigzag(self: *BitStreamDecoder) Error!i64 {
        const encoded = try self.readVarlengthLeb128();
        const low: i64 = @bitCast(encoded >> 1);
        const neg: i64 = -@as(i64, @intCast(encoded & 1));
        return low ^ neg;
    }

    pub fn readVarlengthSleb128(self: *BitStreamDecoder) Error!i64 {
        var result: u64 = 0;
        var index: usize = 0;
        while (true) : (index += 1) {
            const byte = try self.readUint8();
            const payload = byte & 0x7F;
            if (index == 9) {
                // Tenth byte carries only bit 63 (sign bit) + 6 sign-extension bits.
                if ((byte & 0x80) != 0 or (payload != 0x00 and payload != 0x7F)) {
                    return error.InvalidEncoding;
                }
                if (payload == 0x7F) {
                    result |= @as(u64, 1) << 63;
                }
                return @bitCast(result);
            }
            result |= @as(u64, payload) << @intCast(7 * index);
            if ((byte & 0x80) == 0) {
                if ((byte & 0x40) != 0) {
                    result |= (~@as(u64, 0)) << @intCast(7 * (index + 1));
                }
                return @bitCast(result);
            }
        }
    }

    // ---- Position / random access ----

    pub fn position(self: *const BitStreamDecoder) usize {
        return self.byte_offset;
    }

    pub fn seek(self: *BitStreamDecoder, offset: usize) Error!void {
        if (offset > self.bytes.len) return error.OutOfBounds;
        self.byte_offset = offset;
        self.bit_offset = 0;
    }

    /// The position `distance` bytes before the current byte.
    pub fn positionBefore(self: *const BitStreamDecoder, distance: usize) Error!usize {
        return std.math.sub(usize, self.byte_offset, distance) catch error.OutOfBounds;
    }

    /// Make the whole input readable for a read at an absolute position, which
    /// may lie outside the current frame. `popPosition` undoes it.
    pub fn viewInput(self: *BitStreamDecoder) void {
        self.bytes = self.input;
        self.in_frame = false;
    }

    pub fn pushPosition(self: *BitStreamDecoder) Error!void {
        if (self.saved_len >= max_position_stack_depth) return error.StackOverflow;
        self.saved_positions[self.saved_len] = .{
            .bytes = self.bytes,
            .in_frame = self.in_frame,
            .byte_offset = self.byte_offset,
            .bit_offset = self.bit_offset,
        };
        self.saved_len += 1;
    }

    pub fn popPosition(self: *BitStreamDecoder) Error!void {
        if (self.saved_len == 0) return error.InvalidValue;
        self.saved_len -= 1;
        const saved = self.saved_positions[self.saved_len];
        self.bytes = saved.bytes;
        self.in_frame = saved.in_frame;
        self.byte_offset = saved.byte_offset;
        self.bit_offset = saved.bit_offset;
    }

    pub fn peekUint8(self: *const BitStreamDecoder) Error!u8 {
        if (self.bit_offset != 0) return error.AlignmentRequired;
        if (self.byte_offset >= self.bytes.len) return self.endOfInput();
        return self.bytes[self.byte_offset];
    }

    pub fn peekUint16(self: *const BitStreamDecoder, endianness: Endianness) Error!u16 {
        if (self.bit_offset != 0) return error.AlignmentRequired;
        if (2 > self.bytes.len - self.byte_offset) return self.endOfInput();
        const b0 = self.bytes[self.byte_offset];
        const b1 = self.bytes[self.byte_offset + 1];
        return if (endianness == .big_endian)
            (@as(u16, b0) << 8) | b1
        else
            @as(u16, b0) | (@as(u16, b1) << 8);
    }

    pub fn peekUint32(self: *const BitStreamDecoder, endianness: Endianness) Error!u32 {
        if (self.bit_offset != 0) return error.AlignmentRequired;
        if (4 > self.bytes.len - self.byte_offset) return self.endOfInput();
        const b = self.bytes[self.byte_offset .. self.byte_offset + 4];
        return if (endianness == .big_endian)
            (@as(u32, b[0]) << 24) | (@as(u32, b[1]) << 16) | (@as(u32, b[2]) << 8) | b[3]
        else
            @as(u32, b[0]) | (@as(u32, b[1]) << 8) | (@as(u32, b[2]) << 16) | (@as(u32, b[3]) << 24);
    }

    pub fn peekUint8At(self: *const BitStreamDecoder, offset: usize) Error!u8 {
        if (self.bit_offset != 0) return error.AlignmentRequired;
        if (offset >= self.bytes.len - self.byte_offset) return self.endOfInput();
        return self.bytes[self.byte_offset + offset];
    }

    pub fn remainingBytes(self: *const BitStreamDecoder) usize {
        return self.bytes.len - self.byte_offset;
    }

    pub fn hasMore(self: *const BitStreamDecoder) bool {
        return self.byte_offset < self.bytes.len or self.bit_offset > 0;
    }
};

/// Safely cast any integer value to `usize`, returning `error.InvalidValue` if
/// negative or out of range (instead of panicking via unchecked `@intCast`).
pub fn checkedUsize(value: anytype) Error!usize {
    return std.math.cast(usize, value) orelse return error.InvalidValue;
}

/// Safely cast any integer value to `Dst`, returning `error.InvalidValue` if
/// out of range.
pub fn checkedIntCast(comptime Dst: type, value: anytype) Error!Dst {
    return std.math.cast(Dst, value) orelse return error.InvalidValue;
}

/// A computed length plus the schema's constant `offset`. Fails with
/// `error.InvalidValue` if the sum is negative or exceeds a u64.
pub fn offsetLength(len: anytype, offset: i64) Error!u64 {
    return checkedIntCast(u64, @as(i128, len) + offset);
}

// ---------------------------------------------------------------------------
// Tests — round-trip the encoder against the decoder for every primitive so
// the two-pass machinery and bit ordering are exercised from day one.
// ---------------------------------------------------------------------------

const testing = std.testing;

fn newEncoder() BitStreamEncoder {
    return BitStreamEncoder.init(testing.allocator, .msb_first);
}

test "uint round-trips big/little endian" {
    var enc = newEncoder();
    defer enc.deinit();
    try enc.writeUint8(0xAB);
    try enc.writeUint16(0x1234, .big_endian);
    try enc.writeUint16(0x1234, .little_endian);
    try enc.writeUint32(0xDEADBEEF, .big_endian);
    try enc.writeUint64(0x0102030405060708, .big_endian);
    const out = try enc.finish();
    defer testing.allocator.free(out);

    var dec = BitStreamDecoder.init(out, .msb_first);
    try testing.expectEqual(@as(u8, 0xAB), try dec.readUint8());
    try testing.expectEqual(@as(u16, 0x1234), try dec.readUint16(.big_endian));
    try testing.expectEqual(@as(u16, 0x1234), try dec.readUint16(.little_endian));
    try testing.expectEqual(@as(u32, 0xDEADBEEF), try dec.readUint32(.big_endian));
    try testing.expectEqual(@as(u64, 0x0102030405060708), try dec.readUint64(.big_endian));
}

test "signed and float round-trip" {
    var enc = newEncoder();
    defer enc.deinit();
    try enc.writeInt8(-5);
    try enc.writeInt32(-123456, .little_endian);
    try enc.writeFloat32(1.5, .big_endian);
    try enc.writeFloat64(-2.25, .little_endian);
    const out = try enc.finish();
    defer testing.allocator.free(out);

    var dec = BitStreamDecoder.init(out, .msb_first);
    try testing.expectEqual(@as(i8, -5), try dec.readInt8());
    try testing.expectEqual(@as(i32, -123456), try dec.readInt32(.little_endian));
    try testing.expectEqual(@as(f32, 1.5), try dec.readFloat32(.big_endian));
    try testing.expectEqual(@as(f64, -2.25), try dec.readFloat64(.little_endian));
}

test "bits that do not fit are rejected" {
    var enc = newEncoder();
    defer enc.deinit();
    try testing.expectError(error.InvalidValue, enc.writeBits(8, 3));
    try testing.expectError(error.InvalidValue, enc.writeBits(1 << 63, 63));
    try testing.expectEqual(@as(usize, 0), enc.total_bits_written);
    try enc.writeBits(7, 3);
    try enc.writeBits(std.math.maxInt(u64), 64);
}

test "bit-level packing msb_first" {
    var enc = newEncoder();
    defer enc.deinit();
    try enc.writeBits(0b101, 3);
    try enc.writeBits(0b01, 2);
    try enc.writeBits(0b111, 3);
    const out = try enc.finish();
    defer testing.allocator.free(out);
    try testing.expectEqual(@as(usize, 1), out.len);
    try testing.expectEqual(@as(u8, 0b10101111), out[0]);

    var dec = BitStreamDecoder.init(out, .msb_first);
    try testing.expectEqual(@as(u64, 0b101), try dec.readBits(3));
    try testing.expectEqual(@as(u64, 0b01), try dec.readBits(2));
    try testing.expectEqual(@as(u64, 0b111), try dec.readBits(3));
}

test "two-pass placeholder/patch length prefix" {
    var enc = newEncoder();
    defer enc.deinit();
    // Write a u16 length placeholder, then content, then patch the length.
    const ph = try enc.placeholderU16();
    const start = enc.byteOffset();
    try enc.writeBytes(&[_]u8{ 1, 2, 3, 4, 5 });
    const len = enc.byteOffset() - start;
    try enc.patch(ph, len, .big_endian);
    const out = try enc.finish();
    defer testing.allocator.free(out);
    try testing.expectEqual(@as(u8, 0x00), out[0]);
    try testing.expectEqual(@as(u8, 0x05), out[1]);
    try testing.expectEqualSlices(u8, &[_]u8{ 1, 2, 3, 4, 5 }, out[2..]);
}

test "writeLength and patch refuse a value wider than the field" {
    var enc = newEncoder();
    defer enc.deinit();
    try enc.writeLength(u8, @as(usize, 255), .big_endian);
    try testing.expectError(error.InvalidValue, enc.writeLength(u8, @as(usize, 256), .big_endian));
    try enc.writeLength(u16, @as(usize, 65535), .little_endian);
    try testing.expectError(error.InvalidValue, enc.writeLength(u16, @as(usize, 65536), .big_endian));
    try testing.expectError(error.InvalidValue, enc.writeLength(u32, @as(u64, 1) << 32, .big_endian));
    try testing.expectError(error.InvalidValue, enc.writeLength(u64, @as(i64, -1), .big_endian));

    const ph = try enc.placeholderU8();
    try enc.patch(ph, 255, .big_endian);
    try testing.expectError(error.InvalidValue, enc.patch(ph, 256, .big_endian));
    // Nothing that failed left a byte behind.
    try testing.expectEqualSlices(u8, &[_]u8{ 0xFF, 0xFF, 0xFF, 0xFF }, try enc.view());
}

test "a failed allocation keeps the bits written so far" {
    var failing = testing.FailingAllocator.init(testing.allocator, .{ .fail_index = 0 });
    var enc = BitStreamEncoder.init(failing.allocator(), .msb_first);
    defer enc.deinit();
    try enc.writeBits(0b1010101, 7);
    try testing.expectError(error.OutOfMemory, enc.writeBits(1, 1));
    try testing.expectError(error.OutOfMemory, enc.view());
    try testing.expectError(error.OutOfMemory, enc.finish());
    failing.fail_index = std.math.maxInt(usize);
    try enc.writeBits(1, 1);
    try testing.expectEqualSlices(u8, &[_]u8{0b10101011}, try enc.view());
}

test "offsetLength refuses a negative result" {
    try testing.expectEqual(@as(u64, 3), try offsetLength(@as(usize, 2), 1));
    try testing.expectEqual(@as(u64, 0), try offsetLength(@as(usize, 2), -2));
    try testing.expectError(error.InvalidValue, offsetLength(@as(usize, 2), -3));
    try testing.expectError(error.InvalidValue, offsetLength(@as(u64, std.math.maxInt(u64)), 1));
}

test "varlength encodings round-trip" {
    var enc = newEncoder();
    defer enc.deinit();
    try enc.writeVarlengthDer(300);
    try enc.writeVarlengthLeb128(624485);
    try enc.writeVarlengthEbml(1000);
    try enc.writeVarlengthVlq(137);
    try enc.writeVarlengthZigzag(-75);
    try enc.writeVarlengthSleb128(-12345);
    const out = try enc.finish();
    defer testing.allocator.free(out);

    var dec = BitStreamDecoder.init(out, .msb_first);
    try testing.expectEqual(@as(u64, 300), try dec.readVarlengthDer());
    try testing.expectEqual(@as(u64, 624485), try dec.readVarlengthLeb128());
    try testing.expectEqual(@as(u64, 1000), try dec.readVarlengthEbml());
    try testing.expectEqual(@as(u64, 137), try dec.readVarlengthVlq());
    try testing.expectEqual(@as(i64, -75), try dec.readVarlengthZigzag());
    try testing.expectEqual(@as(i64, -12345), try dec.readVarlengthSleb128());
}

test "canonical leb128 round-trips minimal forms" {
    const values = [_]u64{ 0, 127, 128, 16383, 16384, std.math.maxInt(u64) };
    for (values) |value| {
        var enc = newEncoder();
        defer enc.deinit();
        try enc.writeVarlengthLeb128(value);
        const out = try enc.finish();
        defer testing.allocator.free(out);
        var dec = BitStreamDecoder.init(out, .msb_first);
        try testing.expectEqual(value, try dec.readVarlengthLeb128Canonical());
    }
}

test "canonical leb128 rejects over-long forms; plain accepts them" {
    const cases = [_][]const u8{ &.{ 0x80, 0x00 }, &.{ 0x81, 0x00 }, &.{ 0xff, 0x00 }, &.{ 0x80, 0x80, 0x00 } };
    for (cases) |bytes| {
        var canonical = BitStreamDecoder.init(bytes, .msb_first);
        try testing.expectError(error.InvalidEncoding, canonical.readVarlengthLeb128Canonical());
        var plain = BitStreamDecoder.init(bytes, .msb_first);
        _ = try plain.readVarlengthLeb128();
    }
}

test "leb128 rejects values above 64 bits" {
    const tenth_too_big = [_]u8{ 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02 };
    const padded_past_ten = [_]u8{ 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01 };
    const cases = [_][]const u8{ &tenth_too_big, &padded_past_ten };
    for (cases) |bytes| {
        var plain = BitStreamDecoder.init(bytes, .msb_first);
        try testing.expectError(error.InvalidEncoding, plain.readVarlengthLeb128());
        var canonical = BitStreamDecoder.init(bytes, .msb_first);
        try testing.expectError(error.InvalidEncoding, canonical.readVarlengthLeb128Canonical());
    }
    // An eleventh byte is never canonical, even one that carries no bits.
    const eleven_bytes = [_]u8{ 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x81, 0x00 };
    var canonical = BitStreamDecoder.init(&eleven_bytes, .msb_first);
    try testing.expectError(error.InvalidEncoding, canonical.readVarlengthLeb128Canonical());
    var plain = BitStreamDecoder.init(&eleven_bytes, .msb_first);
    try testing.expectEqual(std.math.maxInt(u64), try plain.readVarlengthLeb128());
}

test "sleb128 i64 extremes and overflow" {
    const values = [_]i64{ std.math.minInt(i64), std.math.maxInt(i64), -1, 0 };
    for (values) |value| {
        var enc = newEncoder();
        defer enc.deinit();
        try enc.writeVarlengthSleb128(value);
        const out = try enc.finish();
        defer testing.allocator.free(out);
        var dec = BitStreamDecoder.init(out, .msb_first);
        try testing.expectEqual(value, try dec.readVarlengthSleb128());
    }
    const bad_cases = [_][]const u8{
        &.{ 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01 },
        &.{ 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7e },
        &.{ 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00 },
    };
    for (bad_cases) |bytes| {
        var dec = BitStreamDecoder.init(bytes, .msb_first);
        try testing.expectError(error.InvalidEncoding, dec.readVarlengthSleb128());
    }
}

test "readBytesSlice overflow and peek IncompleteData" {
    var dec = BitStreamDecoder.init(&.{ 1, 2 }, .msb_first);
    _ = try dec.readUint8();
    try testing.expectError(error.IncompleteData, dec.readBytesSlice(std.math.maxInt(usize)));
    try testing.expectError(error.IncompleteData, dec.peekUint16(.big_endian));
    try testing.expectError(error.IncompleteData, dec.peekUint32(.big_endian));
}

test "checkedUsize, checkedIntCast, and remainingBytes" {
    try testing.expectEqual(@as(usize, 42), try checkedUsize(@as(i32, 42)));
    try testing.expectEqual(@as(usize, 0), try checkedUsize(@as(u8, 0)));
    try testing.expectError(error.InvalidValue, checkedUsize(@as(i32, -1)));
    try testing.expectError(error.InvalidValue, checkedUsize(@as(i64, -100)));
    try testing.expectEqual(@as(u8, 255), try checkedIntCast(u8, @as(u64, 255)));
    try testing.expectError(error.InvalidValue, checkedIntCast(u8, @as(u64, 256)));
    try testing.expectError(error.InvalidValue, checkedIntCast(u16, @as(i32, -1)));

    var dec = BitStreamDecoder.init(&.{ 1, 2, 3, 4 }, .msb_first);
    try testing.expectEqual(@as(usize, 4), dec.remainingBytes());
    _ = try dec.readUint16(.big_endian);
    try testing.expectEqual(@as(usize, 2), dec.remainingBytes());
}

test "crc32 matches known vector" {
    // CRC32 of "123456789" is 0xCBF43926.
    try testing.expectEqual(@as(u32, 0xCBF43926), computeCrc32("123456789"));
}

test "frame bounds reads and has to be filled exactly" {
    var dec = BitStreamDecoder.init(&.{ 1, 2, 3, 4 }, .msb_first);
    try testing.expectError(error.IncompleteData, dec.enterFrame(std.math.maxInt(usize)));
    var frame = try dec.enterFrame(3);
    try testing.expect(try dec.nextInFrame(&frame));
    _ = try dec.readUint16(.big_endian);
    try testing.expect(try dec.nextInFrame(&frame));
    try testing.expectError(error.InvalidValue, dec.enterFrame(2));
    try testing.expectError(error.InvalidValue, dec.peekUint16(.big_endian));
    try testing.expectError(error.InvalidValue, dec.leaveFrame(frame));
    _ = try dec.readUint8();
    try testing.expect(!try dec.nextInFrame(&frame));
    try dec.leaveFrame(frame);
    try testing.expectEqual(@as(u8, 4), try dec.readUint8());
    try testing.expectError(error.IncompleteData, dec.readUint8());
}

test "frame rejects a zero-width item" {
    var dec = BitStreamDecoder.init(&.{ 1, 2 }, .msb_first);
    var frame = try dec.enterFrame(2);
    try testing.expect(try dec.nextInFrame(&frame));
    try testing.expectError(error.InvalidValue, dec.nextInFrame(&frame));
}

test "checkItemCount bounds a count by the input left" {
    var dec = BitStreamDecoder.init(&.{ 1, 2, 3 }, .msb_first);
    _ = try dec.readUint8();
    try dec.checkItemCount(2, 8);
    try dec.checkItemCount(5, 3);
    try testing.expectError(error.IncompleteData, dec.checkItemCount(6, 3));
    try testing.expectError(error.IncompleteData, dec.checkItemCount(std.math.maxInt(usize), 64));
}

test "zero-width items share one budget per decoder" {
    var dec = BitStreamDecoder.init(&.{ 1, 2 }, .msb_first);
    // The first item of a run, and items that took input, cost nothing.
    for (0..2) |_| {
        var last: ?usize = null;
        try dec.nextItem(&last);
        for (0..BitStreamDecoder.max_zero_width_items / 2) |_| try dec.nextItem(&last);
    }
    var last: ?usize = null;
    try dec.nextItem(&last);
    _ = try dec.readBit();
    try dec.nextItem(&last);
    try testing.expectError(error.InvalidValue, dec.nextItem(&last));
}

test "viewInput reads outside the frame and popPosition restores it" {
    var dec = BitStreamDecoder.init(&.{ 1, 2, 3, 4 }, .msb_first);
    const frame = try dec.enterFrame(2);
    _ = try dec.readBits(3);
    try dec.pushPosition();
    dec.viewInput();
    try dec.seek(3);
    try testing.expectEqual(@as(u8, 4), try dec.readUint8());
    try dec.popPosition();
    _ = try dec.readBits(5);
    try testing.expectEqual(@as(u8, 2), try dec.readUint8());
    try testing.expectError(error.InvalidValue, dec.readUint8());
    try dec.leaveFrame(frame);
}

test "wholeBytesSince rejects a partial byte" {
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();
    try enc.writeUint8(1);
    try testing.expectEqual(@as(usize, 1), try enc.wholeBytesSince(0, 0));
    try enc.writeBits(1, 4);
    try testing.expectError(error.AlignmentRequired, enc.wholeBytesSince(0, 0));
}

test "nesting is limited, also across regions" {
    var dec = BitStreamDecoder.init(&.{ 1, 2 }, .msb_first);
    try dec.enterNestedWithin(3);
    var region = dec.enterRegion(&.{3});
    try region.enterNestedWithin(3);
    try region.enterNestedWithin(3);
    try std.testing.expectError(error.InvalidValue, region.enterNestedWithin(3));
    region.leaveNested();
    try region.enterNestedWithin(3);
    region.leaveNested();
    region.leaveNested();
    dec.leaveRegion(&region);
    dec.leaveNested();
    try std.testing.expectEqual(@as(usize, 0), dec.nesting_depth);
}
