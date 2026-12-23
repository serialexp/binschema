//! Codec registry for `compressed` regions.
//!
//! A `compressed` field serializes its inner type to a buffer, runs it through
//! a named codec, and frames the result. Built-in codec names mirror the other
//! runtimes:
//!
//!   - `store`   - identity passthrough (no compression).
//!   - `deflate` - raw DEFLATE (RFC 1951).
//!   - `gzip`    - gzip container (RFC 1952).
//!
//! Additional codecs (e.g. `zstd`, `lz4`, `snappy`) or overrides for built-in
//! names can be registered at runtime via `registerCodec(name, codec)`.

const std = @import("std");
const flate = std.compress.flate;
const err = @import("errors.zig");
const Error = err.Error;
const BitStreamDecoder = @import("bitstream.zig").BitStreamDecoder;

pub const CompressFn = *const fn (ctx: ?*anyopaque, allocator: std.mem.Allocator, data: []const u8) Error![]u8;
pub const DecompressFn = *const fn (ctx: ?*anyopaque, allocator: std.mem.Allocator, data: []const u8, expected_size: usize) Error![]u8;

/// A pluggable compression codec (function pointers + optional opaque state).
pub const Codec = struct {
    ctx: ?*anyopaque = null,
    compress_fn: CompressFn,
    decompress_fn: DecompressFn,

    /// Transform inner-encoded bytes into the wire representation. Caller owns
    /// the returned slice (allocated with `allocator`).
    pub fn compress(self: Codec, allocator: std.mem.Allocator, data: []const u8) Error![]u8 {
        return self.compress_fn(self.ctx, allocator, data);
    }

    /// Reverse `compress`. `expected_size` is the size the input declares for
    /// the output. It is within the limit of `setMaxDecompressedSize`, but the
    /// data may still expand to something else entirely: an implementation should
    /// stop once it has produced more than `expected_size` bytes. Whatever it
    /// returns is checked against the declared size.
    pub fn decompress(
        self: Codec,
        allocator: std.mem.Allocator,
        data: []const u8,
        expected_size: usize,
    ) Error![]u8 {
        return self.decompress_fn(self.ctx, allocator, data, expected_size);
    }
};

/// Compress `data` through `std.compress.flate` with the given container
/// (`.raw` for deflate, `.gzip` for gzip). Caller owns the returned slice.
fn flateCompress(allocator: std.mem.Allocator, data: []const u8, container: flate.Container) Error![]u8 {
    // The output writer must own a non-trivial buffer (Compress asserts >8) and
    // grows as needed. The window buffer is heap-allocated to keep the stack
    // frame small (max_window_len is 64 KiB).
    var aw: std.Io.Writer.Allocating = std.Io.Writer.Allocating.initCapacity(allocator, 64) catch
        return error.OutOfMemory;
    defer aw.deinit();
    const window = allocator.alloc(u8, flate.max_window_len) catch return error.OutOfMemory;
    defer allocator.free(window);
    var c = flate.Compress.init(&aw.writer, window, container, .default) catch return error.InvalidEncoding;
    c.writer.writeAll(data) catch return error.InvalidEncoding;
    c.finish() catch return error.InvalidEncoding;
    return aw.toOwnedSlice() catch return error.OutOfMemory;
}

/// DEFLATE's best ratio: 258 bytes from a one-bit length and a one-bit distance
/// code.
const max_deflate_ratio = 1032;

/// Reverse `flateCompress`, for data that expands to exactly `expected_size`
/// bytes. Caller owns the returned slice. DEFLATE cannot expand its input beyond
/// a fixed ratio, which keeps the output buffer proportional to it.
fn flateDecompress(allocator: std.mem.Allocator, data: []const u8, expected_size: usize, container: flate.Container) Error![]u8 {
    if (expected_size > data.len *| max_deflate_ratio) return error.InvalidEncoding;
    const out = allocator.alloc(u8, expected_size) catch return error.OutOfMemory;
    errdefer allocator.free(out);
    const window = allocator.alloc(u8, flate.max_window_len) catch return error.OutOfMemory;
    defer allocator.free(window);

    var in: std.Io.Reader = .fixed(data);
    var d: flate.Decompress = .init(&in, container, window);
    const n = d.reader.readSliceShort(out) catch return error.InvalidEncoding;
    if (n != expected_size) return error.InvalidEncoding;
    // The stream has to end here, which is also what reads the gzip trailer.
    var extra: [1]u8 = undefined;
    const more = d.reader.readSliceShort(&extra) catch return error.InvalidEncoding;
    if (more != 0) return error.InvalidEncoding;

    if (container == .gzip) {
        // std reads the trailer but leaves checking it to the caller.
        const trailer = d.container_metadata.gzip;
        if (trailer.crc != std.hash.Crc32.hash(out)) return error.InvalidEncoding;
        if (trailer.count != @as(u32, @truncate(expected_size))) return error.InvalidEncoding;
    }
    // The region is one stream or gzip member and nothing else, in every runtime.
    if (in.bufferedLen() != 0) return error.InvalidEncoding;
    return out;
}

fn storeCompress(_: ?*anyopaque, allocator: std.mem.Allocator, data: []const u8) Error![]u8 {
    return allocator.dupe(u8, data);
}

fn storeDecompress(_: ?*anyopaque, allocator: std.mem.Allocator, data: []const u8, _: usize) Error![]u8 {
    return allocator.dupe(u8, data);
}

fn deflateCompress(_: ?*anyopaque, allocator: std.mem.Allocator, data: []const u8) Error![]u8 {
    return flateCompress(allocator, data, .raw);
}

fn deflateDecompress(_: ?*anyopaque, allocator: std.mem.Allocator, data: []const u8, expected_size: usize) Error![]u8 {
    return flateDecompress(allocator, data, expected_size, .raw);
}

fn gzipCompress(_: ?*anyopaque, allocator: std.mem.Allocator, data: []const u8) Error![]u8 {
    return flateCompress(allocator, data, .gzip);
}

fn gzipDecompress(_: ?*anyopaque, allocator: std.mem.Allocator, data: []const u8, expected_size: usize) Error![]u8 {
    return flateDecompress(allocator, data, expected_size, .gzip);
}

pub const store_codec: Codec = .{
    .compress_fn = storeCompress,
    .decompress_fn = storeDecompress,
};

pub const deflate_codec: Codec = .{
    .compress_fn = deflateCompress,
    .decompress_fn = deflateDecompress,
};

pub const gzip_codec: Codec = .{
    .compress_fn = gzipCompress,
    .decompress_fn = gzipDecompress,
};

const MAX_CUSTOM_CODECS = 64;
const MAX_CODEC_NAME_LEN = 64;

/// A registration. A codec that was replaced or unregistered keeps its slot until
/// the calls that are using it have returned.
const CustomEntry = struct {
    state: enum { free, registered, retired } = .free,
    /// Calls into the codec that have not returned.
    users: usize = 0,
    name_len: usize = 0,
    name_buf: [MAX_CODEC_NAME_LEN]u8 = undefined,
    codec: Codec = store_codec,

    fn name(self: *const CustomEntry) []const u8 {
        return self.name_buf[0..self.name_len];
    }
};

var registry_lock: std.atomic.Value(bool) = .init(false);
/// Twice as many slots as names, so that codecs can be replaced when all names
/// are taken.
var custom_entries: [2 * MAX_CUSTOM_CODECS]CustomEntry = @splat(.{});

fn acquireLock() void {
    while (registry_lock.swap(true, .acquire)) {
        std.atomic.spinLoopHint();
    }
}

fn releaseLock() void {
    registry_lock.store(false, .release);
}

/// Let other threads use the registry before looking at it again. The lock is
/// held before and after.
fn yieldLock() void {
    releaseLock();
    std.Thread.yield() catch std.atomic.spinLoopHint();
    acquireLock();
}

fn findRegistered(name: []const u8) ?*CustomEntry {
    for (&custom_entries) |*entry| {
        if (entry.state == .registered and std.mem.eql(u8, entry.name(), name)) return entry;
    }
    return null;
}

/// Wait until no call uses a retired codec, then free its slot.
fn drain(entry: *CustomEntry) void {
    while (entry.users > 0) yieldLock();
    entry.state = .free;
}

/// Register (or replace) a named codec in the global registry.
/// Custom entries take precedence over built-in codecs (`store`/`deflate`/`gzip`).
/// Returns `error.InvalidValue` if `name` is empty or longer than 64 bytes,
/// or `error.OutOfMemory` if 64 other custom codecs are registered.
///
/// Encoders and decoders on other threads may call the codec at the same time.
/// Its `ctx` has to stay valid until the codec is replaced or unregistered. Both
/// wait for the calls that are still using the old codec, so its `ctx` can be
/// freed when they return, and neither may be called from within that codec.
pub fn registerCodec(name: []const u8, codec: Codec) Error!void {
    if (name.len == 0 or name.len > MAX_CODEC_NAME_LEN) return error.InvalidValue;
    acquireLock();
    defer releaseLock();

    const entry = while (true) {
        // Looked up again after every wait: another thread may have been here.
        var names: usize = 0;
        var free: ?*CustomEntry = null;
        for (&custom_entries) |*candidate| switch (candidate.state) {
            .registered => names += 1,
            .retired => {},
            .free => free = free orelse candidate,
        };
        if (names >= MAX_CUSTOM_CODECS and findRegistered(name) == null) return error.OutOfMemory;
        if (free) |found| break found;
        yieldLock();
    };
    const replaced = findRegistered(name);
    if (replaced) |old| old.state = .retired;
    entry.state = .registered;
    entry.name_len = name.len;
    @memcpy(entry.name_buf[0..name.len], name);
    entry.codec = codec;
    if (replaced) |old| drain(old);
}

/// Remove a previously registered custom codec by name. Built-in codecs are
/// unaffected (unregistering an override restores the built-in). Waits for the
/// calls that are still using the codec, see `registerCodec`.
pub fn unregisterCodec(name: []const u8) void {
    acquireLock();
    defer releaseLock();
    const entry = findRegistered(name) orelse return;
    entry.state = .retired;
    drain(entry);
}

/// A codec in use. Until `release` it cannot be unregistered.
const UsedCodec = struct {
    codec: Codec,
    entry: ?*CustomEntry = null,

    fn release(self: UsedCodec) void {
        const entry = self.entry orelse return;
        acquireLock();
        defer releaseLock();
        entry.users -= 1;
    }
};

/// Find a codec by name: custom codecs first, then the built-ins (`store`,
/// `deflate`, `gzip`). Returns `error.InvalidEncoding` if the name is unknown.
fn useCodec(name: []const u8) Error!UsedCodec {
    {
        acquireLock();
        defer releaseLock();
        if (findRegistered(name)) |entry| {
            entry.users += 1;
            return .{ .codec = entry.codec, .entry = entry };
        }
    }
    if (std.mem.eql(u8, name, "store")) return .{ .codec = store_codec };
    if (std.mem.eql(u8, name, "deflate")) return .{ .codec = deflate_codec };
    if (std.mem.eql(u8, name, "gzip")) return .{ .codec = gzip_codec };
    return error.InvalidEncoding;
}

/// Compress `data` with the named codec. Caller owns the returned slice.
/// Returns `error.InvalidEncoding` if the name is unknown.
pub fn compressWith(allocator: std.mem.Allocator, codec_name: []const u8, data: []const u8) Error![]u8 {
    const used = try useCodec(codec_name);
    defer used.release();
    return used.codec.compress(allocator, data);
}

/// The limit that applies until `setMaxDecompressedSize` is called: 256 MiB.
pub const default_max_decompressed_size: u64 = 256 << 20;

var max_decompressed_size: std.atomic.Value(u64) = .init(default_max_decompressed_size);

/// Set how many bytes the `compressed` regions of one decode may expand to in
/// all, nested regions included. Applies to every decode from now on. A region
/// that would exceed the limit fails with `error.InvalidValue` before anything is
/// decompressed.
pub fn setMaxDecompressedSize(bytes: u64) void {
    max_decompressed_size.store(bytes, .monotonic);
}

/// Read the `compressed_length` bytes of a region and expand them to exactly
/// `uncompressed_size` bytes. Both sizes come from the input. Caller owns the
/// returned slice.
pub fn readCompressed(
    dec: *BitStreamDecoder,
    allocator: std.mem.Allocator,
    codec_name: []const u8,
    uncompressed_size: u64,
    compressed_length: u64,
) Error![]u8 {
    return readCompressedWithin(dec, allocator, codec_name, uncompressed_size, compressed_length, max_decompressed_size.load(.monotonic));
}

fn readCompressedWithin(
    dec: *BitStreamDecoder,
    allocator: std.mem.Allocator,
    codec_name: []const u8,
    uncompressed_size: u64,
    compressed_length: u64,
    limit: u64,
) Error![]u8 {
    try dec.chargeDecompressed(uncompressed_size, limit);
    const expected_size = std.math.cast(usize, uncompressed_size) orelse return error.InvalidValue;
    const compressed = try dec.readBytesSlice(std.math.cast(usize, compressed_length) orelse std.math.maxInt(usize));
    const out = out: {
        const used = try useCodec(codec_name);
        defer used.release();
        break :out try used.codec.decompress(allocator, compressed, expected_size);
    };
    if (out.len != expected_size) {
        allocator.free(out);
        return error.InvalidEncoding;
    }
    return out;
}

// The limit is process-wide and tests may run in parallel, so these pass their
// own limit rather than change it.

test "declared size must match" {
    const a = std.testing.allocator;
    const words: [1000][10]u8 = @splat("binschema ".*);
    const data: []const u8 = std.mem.sliceAsBytes(&words);
    for ([_][]const u8{ "store", "deflate", "gzip" }) |name| {
        const wire = try compressWith(a, name, data);
        defer a.free(wire);
        {
            var dec = BitStreamDecoder.init(wire, .msb_first);
            const out = try readCompressed(&dec, a, name, data.len, wire.len);
            defer a.free(out);
            try std.testing.expectEqualSlices(u8, data, out);
        }
        for ([_]u64{ 0, data.len - 1, data.len + 1, 200 << 20 }) |size| {
            var dec = BitStreamDecoder.init(wire, .msb_first);
            try std.testing.expectError(error.InvalidEncoding, readCompressed(&dec, a, name, size, wire.len));
        }
        var dec = BitStreamDecoder.init(wire, .msb_first);
        try std.testing.expectError(error.InvalidValue, readCompressed(&dec, a, name, std.math.maxInt(u64), wire.len));
    }
}

test "decompression limit covers the whole decode" {
    const a = std.testing.allocator;
    const bytes: [64]u8 = @splat(0);
    var dec = BitStreamDecoder.init(&bytes, .msb_first);
    a.free(try readCompressedWithin(&dec, a, "store", 6, 6, 10));
    // A region of its own continues the count, and hands it back.
    var region = dec.enterRegion(&bytes);
    a.free(try readCompressedWithin(&region, a, "store", 4, 4, 10));
    dec.leaveRegion(&region);
    a.free(try readCompressedWithin(&dec, a, "store", 0, 0, 10));
    try std.testing.expectError(error.InvalidValue, readCompressedWithin(&dec, a, "store", 1, 1, 10));
}

test "gzip region is one complete member with a correct trailer" {
    const a = std.testing.allocator;
    const wire = try gzip_codec.compress(a, "payload");
    defer a.free(wire);
    const twice = try std.mem.concat(a, u8, &.{ wire, wire });
    defer a.free(twice);
    try std.testing.expectError(error.InvalidEncoding, gzip_codec.decompress(a, twice, 7));
    try std.testing.expectError(error.InvalidEncoding, gzip_codec.decompress(a, twice[0 .. wire.len + 1], 7));
    try std.testing.expectError(error.InvalidEncoding, gzip_codec.decompress(a, wire[0 .. wire.len - 4], 7));
    for (1..9) |back| { // each byte of the checksum and the size
        const bad = try a.dupe(u8, wire);
        defer a.free(bad);
        bad[bad.len - back] ^= 1;
        try std.testing.expectError(error.InvalidEncoding, gzip_codec.decompress(a, bad, 7));
    }
}

test "store codec round-trips" {
    const a = std.testing.allocator;
    const codec = store_codec;
    const data = [_]u8{ 1, 2, 3, 4 };
    const c = try codec.compress(a, &data);
    defer a.free(c);
    try std.testing.expectEqualSlices(u8, &data, c);
    const d = try codec.decompress(a, c, data.len);
    defer a.free(d);
    try std.testing.expectEqualSlices(u8, &data, d);
}

test "unknown codec is loud" {
    try std.testing.expectError(error.InvalidEncoding, compressWith(std.testing.allocator, "zstd", ""));
}

test "deflate codec round-trips" {
    const a = std.testing.allocator;
    const codec = deflate_codec;
    const data = "Hello, deflate! Hello, deflate! Hello, deflate!";
    const c = try codec.compress(a, data);
    defer a.free(c);
    const d = try codec.decompress(a, c, data.len);
    defer a.free(d);
    try std.testing.expectEqualSlices(u8, data, d);
}

test "gzip codec round-trips" {
    const a = std.testing.allocator;
    const codec = gzip_codec;
    const data = "gzip container round-trip payload payload payload";
    const c = try codec.compress(a, data);
    defer a.free(c);
    const d = try codec.decompress(a, c, data.len);
    defer a.free(d);
    try std.testing.expectEqualSlices(u8, data, d);
}

test "registerCodec supports custom stateless and stateful codecs and overrides" {
    const a = std.testing.allocator;

    const XorState = struct {
        key: u8,
        fn transform(ctx: ?*anyopaque, alloc: std.mem.Allocator, data: []const u8) Error![]u8 {
            const state: *const @This() = @ptrCast(@alignCast(ctx.?));
            const out = try alloc.alloc(u8, data.len);
            for (data, 0..) |b, i| out[i] = b ^ state.key;
            return out;
        }
        fn decompress(ctx: ?*anyopaque, alloc: std.mem.Allocator, data: []const u8, _: usize) Error![]u8 {
            return transform(ctx, alloc, data);
        }
    };

    var state = XorState{ .key = 0x5A };
    const custom = Codec{
        .ctx = @ptrCast(&state),
        .compress_fn = XorState.transform,
        .decompress_fn = XorState.decompress,
    };

    try registerCodec("xor-test", custom);
    defer unregisterCodec("xor-test");

    const input = "pluggable codec!";
    const encoded = try compressWith(a, "xor-test", input);
    defer a.free(encoded);
    try std.testing.expect(!std.mem.eql(u8, input, encoded));
    var dec = BitStreamDecoder.init(encoded, .msb_first);
    const decoded = try readCompressed(&dec, a, "xor-test", input.len, encoded.len);
    defer a.free(decoded);
    try std.testing.expectEqualSlices(u8, input, decoded);

    // Override built-in and then restore via unregisterCodec.
    try registerCodec("store", custom);
    {
        defer unregisterCodec("store");
        const enc2 = try compressWith(a, "store", input);
        defer a.free(enc2);
        try std.testing.expectEqualSlices(u8, encoded, enc2);
    }
    const enc3 = try compressWith(a, "store", input);
    defer a.free(enc3);
    try std.testing.expectEqualSlices(u8, input, enc3);

    // Reject empty codec names.
    try std.testing.expectError(error.InvalidValue, registerCodec("", custom));
}

test "a codec's state is unused once it is replaced or unregistered" {
    const State = struct {
        /// Cleared where an application would free the state.
        alive: std.atomic.Value(bool) = .init(true),

        fn compress(ctx: ?*anyopaque, alloc: std.mem.Allocator, data: []const u8) Error![]u8 {
            const self: *@This() = @ptrCast(@alignCast(ctx.?));
            for (0..50) |_| {
                if (!self.alive.load(.seq_cst)) return error.InvalidValue;
                std.Thread.yield() catch {};
            }
            return alloc.dupe(u8, data);
        }
        fn codec(self: *@This()) Codec {
            return .{ .ctx = self, .compress_fn = compress, .decompress_fn = storeDecompress };
        }
    };
    const User = struct {
        fn run(stop: *std.atomic.Value(bool), failures: *std.atomic.Value(usize)) void {
            while (!stop.load(.seq_cst)) {
                const out = compressWith(std.heap.page_allocator, "lifetime-test", "x") catch |e| {
                    // Unknown while unregistered; any other error is a dead state.
                    if (e != error.InvalidEncoding) _ = failures.fetchAdd(1, .seq_cst);
                    continue;
                };
                std.heap.page_allocator.free(out);
            }
        }
    };

    var stop: std.atomic.Value(bool) = .init(false);
    var failures: std.atomic.Value(usize) = .init(0);
    var threads: [4]std.Thread = undefined;
    for (&threads) |*thread| thread.* = try std.Thread.spawn(.{}, User.run, .{ &stop, &failures });

    var states: [200]State = @splat(.{});
    for (&states, 0..) |*state, i| {
        try registerCodec("lifetime-test", state.codec());
        if (i > 0) states[i - 1].alive.store(false, .seq_cst);
        std.Thread.yield() catch {};
        if (i % 10 == 9) {
            unregisterCodec("lifetime-test");
            state.alive.store(false, .seq_cst);
        }
    }
    stop.store(true, .seq_cst);
    for (threads) |thread| thread.join();
    try std.testing.expectEqual(0, failures.load(.seq_cst));
}

test "a full registry still replaces codecs" {
    var names: [MAX_CUSTOM_CODECS][8]u8 = undefined;
    var count: usize = 0;
    defer for (names[0..count]) |*name| unregisterCodec(name);
    for (&names, 0..) |*name, i| {
        _ = std.fmt.bufPrint(name, "full-{d:0>3}", .{i}) catch unreachable;
        // Another test may hold a few slots.
        registerCodec(name, store_codec) catch break;
        count += 1;
    }
    try registerCodec(&names[0], gzip_codec);
    const out = try compressWith(std.testing.allocator, &names[0], "x");
    defer std.testing.allocator.free(out);
    try std.testing.expectEqual(0x1f, out[0]);
    if (count == MAX_CUSTOM_CODECS) try std.testing.expectError(error.OutOfMemory, registerCodec("one-more", store_codec));
}
