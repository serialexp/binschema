//! Text in the encodings of a schema. In memory it is UTF-8, as in a Zig string
//! literal; on the wire it is UTF-8, ASCII, Latin-1 or UTF-16. Text that an
//! encoding does not have, and bytes that are no text in it, are errors.
//!
//! The functions on an encoder or decoder are methods of `BitStreamEncoder` and
//! `BitStreamDecoder`. Lengths are in bytes, never in characters, and the
//! endianness matters for UTF-16 only.

const std = @import("std");
const bitstream = @import("bitstream.zig");
const BitStreamEncoder = bitstream.BitStreamEncoder;
const BitStreamDecoder = bitstream.BitStreamDecoder;
const Endianness = bitstream.Endianness;
const Error = @import("errors.zig").Error;

pub const TextEncoding = enum { utf8, ascii, latin1, utf16 };

/// How many bytes UTF-8 text takes in Latin-1, without encoding it.
pub fn latin1Length(text: []const u8) Error!usize {
    return std.unicode.utf8CountCodepoints(text) catch error.InvalidUtf8;
}

/// How many bytes UTF-8 text takes in UTF-16, without encoding it.
pub fn utf16Length(text: []const u8) Error!usize {
    const units = std.unicode.calcUtf16LeLen(text) catch return error.InvalidUtf8;
    return units * 2;
}

fn textLength(text: []const u8, encoding: TextEncoding) Error!usize {
    return switch (encoding) {
        .utf8, .ascii => text.len,
        .latin1 => latin1Length(text),
        .utf16 => utf16Length(text),
    };
}

fn isAscii(bytes: []const u8) bool {
    for (bytes) |byte| {
        if (byte > 0x7F) return false;
    }
    return true;
}

/// Write text without anything that tells where it ends.
pub fn writeText(encoder: *BitStreamEncoder, text: []const u8, encoding: TextEncoding, endianness: Endianness) Error!void {
    switch (encoding) {
        .ascii => {
            if (!isAscii(text)) return error.InvalidValue;
            try encoder.writeBytes(text);
        },
        .utf8 => {
            if (!std.unicode.utf8ValidateSlice(text)) return error.InvalidUtf8;
            try encoder.writeBytes(text);
        },
        .latin1, .utf16 => {
            const view = std.unicode.Utf8View.init(text) catch return error.InvalidUtf8;
            var characters = view.iterator();
            while (characters.nextCodepoint()) |character| {
                if (encoding == .latin1) {
                    if (character > 0xFF) return error.InvalidValue;
                    try encoder.writeUint8(@intCast(character));
                } else if (character <= 0xFFFF) {
                    try encoder.writeUint16(@intCast(character), endianness);
                } else { // a surrogate pair
                    const rest = character - 0x10000;
                    try encoder.writeUint16(@intCast(0xD800 + (rest >> 10)), endianness);
                    try encoder.writeUint16(@intCast(0xDC00 + (rest & 0x3FF)), endianness);
                }
            }
        },
    }
}

/// Fail if text that is read up to the first zero contains one.
fn checkNoZero(text: []const u8) Error!void {
    if (std.mem.indexOfScalar(u8, text, 0) != null) return error.InvalidValue;
}

/// Write text and the zero that ends it.
pub fn writeTerminatedText(encoder: *BitStreamEncoder, text: []const u8, encoding: TextEncoding, endianness: Endianness) Error!void {
    try checkNoZero(text);
    try writeText(encoder, text, encoding, endianness);
    if (encoding == .utf16) try encoder.writeUint8(0);
    try encoder.writeUint8(0);
}

/// Write text that gets `byte_length` bytes, the rest of them zero.
pub fn writePaddedText(encoder: *BitStreamEncoder, text: []const u8, byte_length: usize, encoding: TextEncoding, endianness: Endianness) Error!void {
    try checkNoZero(text);
    var written = try textLength(text, encoding);
    if (written > byte_length) return error.InvalidValue;
    try writeText(encoder, text, encoding, endianness);
    while (written < byte_length) : (written += 1) try encoder.writeUint8(0);
}

/// The text that all of `bytes` stands for: `bytes` itself where that is UTF-8.
fn decodeText(allocator: std.mem.Allocator, bytes: []const u8, encoding: TextEncoding, endianness: Endianness) Error![]const u8 {
    switch (encoding) {
        .utf8 => {
            if (!std.unicode.utf8ValidateSlice(bytes)) return error.InvalidUtf8;
            return bytes;
        },
        .ascii => {
            if (!isAscii(bytes)) return error.InvalidEncoding;
            return bytes;
        },
        .latin1, .utf16 => {},
    }
    if (encoding == .utf16 and bytes.len % 2 != 0) return error.InvalidEncoding;
    var text: std.ArrayList(u8) = .empty;
    errdefer text.deinit(allocator);
    var i: usize = 0;
    while (i < bytes.len) {
        var character: u21 = bytes[i];
        if (encoding == .latin1) {
            i += 1;
        } else {
            character = std.mem.readInt(u16, bytes[i..][0..2], byteOrder(endianness));
            i += 2;
            if (std.unicode.isSurrogateCodepoint(character)) {
                if (character > 0xDBFF or i == bytes.len) return error.InvalidEncoding;
                const low = std.mem.readInt(u16, bytes[i..][0..2], byteOrder(endianness));
                if (low < 0xDC00 or low > 0xDFFF) return error.InvalidEncoding;
                character = 0x10000 + ((character - 0xD800) << 10) + (low - 0xDC00);
                i += 2;
            }
        }
        var utf8: [4]u8 = undefined;
        const len = std.unicode.utf8Encode(character, &utf8) catch return error.InvalidEncoding;
        try text.appendSlice(allocator, utf8[0..len]);
    }
    return text.toOwnedSlice(allocator);
}

fn byteOrder(endianness: Endianness) std.builtin.Endian {
    return if (endianness == .big_endian) .big else .little;
}

/// Read text that takes `byte_length` bytes.
pub fn readText(decoder: *BitStreamDecoder, allocator: std.mem.Allocator, byte_length: usize, encoding: TextEncoding, endianness: Endianness) Error![]const u8 {
    return decodeText(allocator, try decoder.readBytesSlice(byte_length), encoding, endianness);
}

/// Read text that takes `byte_length` bytes and ends at the first zero, if any.
/// What follows that is padding, or left over.
pub fn readPaddedText(decoder: *BitStreamDecoder, allocator: std.mem.Allocator, byte_length: usize, encoding: TextEncoding, endianness: Endianness) Error![]const u8 {
    const bytes = try decoder.readBytesSlice(byte_length);
    var end: usize = bytes.len;
    if (encoding != .utf16) {
        end = std.mem.indexOfScalar(u8, bytes, 0) orelse end;
    } else {
        var i: usize = 0;
        while (i + 1 < bytes.len) : (i += 2) {
            if (bytes[i] == 0 and bytes[i + 1] == 0) {
                end = i;
                break;
            }
        }
    }
    return decodeText(allocator, bytes[0..end], encoding, endianness);
}

/// Read text up to the first zero, and skip that.
pub fn readTerminatedText(decoder: *BitStreamDecoder, allocator: std.mem.Allocator, encoding: TextEncoding, endianness: Endianness) Error![]const u8 {
    if (encoding != .utf16) return decodeText(allocator, try decoder.readUntilByte(allocator, 0), encoding, endianness);
    var bytes: std.ArrayList(u8) = .empty;
    defer bytes.deinit(allocator);
    while (true) {
        const unit = [2]u8{ try decoder.readUint8(), try decoder.readUint8() };
        if (unit[0] == 0 and unit[1] == 0) break;
        try bytes.appendSlice(allocator, &unit);
    }
    return decodeText(allocator, bytes.items, encoding, endianness);
}

const testing = std.testing;

/// Encodes and decodes text, and compares the bytes in between.
fn expectText(text: []const u8, wire: []const u8, encoding: TextEncoding, endianness: Endianness) !void {
    var encoder = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer encoder.deinit();
    try encoder.writeText(text, encoding, endianness);
    const bytes = try encoder.finish();
    defer testing.allocator.free(bytes);
    try testing.expectEqualSlices(u8, wire, bytes);
    try testing.expectEqual(wire.len, try textLength(text, encoding));

    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var decoder = BitStreamDecoder.init(bytes, .msb_first);
    try testing.expectEqualStrings(text, try decoder.readText(arena.allocator(), bytes.len, encoding, endianness));
}

test "text in each encoding" {
    try expectText("aé€😀", "aé€😀", .utf8, .big_endian);
    try expectText("a\x7f", "a\x7f", .ascii, .big_endian);
    try expectText("café", "caf\xE9", .latin1, .big_endian);
    try expectText("A€", &.{ 0x00, 0x41, 0x20, 0xAC }, .utf16, .big_endian);
    try expectText("A€", &.{ 0x41, 0x00, 0xAC, 0x20 }, .utf16, .little_endian);
    try expectText("😀", &.{ 0xD8, 0x3D, 0xDE, 0x00 }, .utf16, .big_endian);
}

test "text that an encoding does not have" {
    var encoder = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer encoder.deinit();
    try testing.expectError(error.InvalidValue, encoder.writeText("é", .ascii, .big_endian));
    try testing.expectError(error.InvalidValue, encoder.writeText("€", .latin1, .big_endian));
    try testing.expectError(error.InvalidUtf8, encoder.writeText("\xff", .utf8, .big_endian));
    try testing.expectError(error.InvalidUtf8, encoder.writeText("\xff", .utf16, .big_endian));
    try testing.expectError(error.InvalidValue, encoder.writeTerminatedText("a\x00", .utf8, .big_endian));
    try testing.expectError(error.InvalidValue, encoder.writePaddedText("abc", 2, .utf8, .big_endian));
}

test "bytes that are no text" {
    const cases = [_]struct { []const u8, TextEncoding, Error }{
        .{ "\xC3", .utf8, error.InvalidUtf8 },
        .{ "\xC3", .ascii, error.InvalidEncoding },
        .{ "\x00A\x00", .utf16, error.InvalidEncoding },
        .{ "\xD8\x3D", .utf16, error.InvalidEncoding },
        .{ "\xDE\x00", .utf16, error.InvalidEncoding },
    };
    for (cases) |case| {
        var decoder = BitStreamDecoder.init(case[0], .msb_first);
        try testing.expectError(case[2], decoder.readText(testing.allocator, case[0].len, case[1], .big_endian));
    }
}

test "lengths in Latin-1 and UTF-16 are those of the encoded text" {
    try testing.expectEqual(@as(usize, 4), try latin1Length("café"));
    try testing.expectEqual(@as(usize, 8), try utf16Length("é€😀"));
    try testing.expectError(error.InvalidUtf8, latin1Length("\xff"));
    try testing.expectError(error.InvalidUtf8, utf16Length("\xff"));
}
