//! The result of a decode, together with the memory it lives in.

const std = @import("std");
const Error = @import("errors.zig").Error;

/// A decoded value and the arena that holds its arrays and strings. `value` also
/// points into the bytes it was decoded from, so keep those as long as you use it.
/// Free everything at once with `deinit`.
pub fn Decoded(comptime T: type) type {
    return struct {
        arena: std.heap.ArenaAllocator,
        value: T,

        pub fn deinit(self: @This()) void {
            self.arena.deinit();
        }
    };
}

/// Run a decode function in an arena of its own. If it fails, whatever it had
/// already allocated is freed.
pub fn decodeOwned(
    comptime T: type,
    allocator: std.mem.Allocator,
    bytes: []const u8,
    comptime decodeLeaky: fn (std.mem.Allocator, []const u8) Error!T,
) Error!Decoded(T) {
    var arena = std.heap.ArenaAllocator.init(allocator);
    errdefer arena.deinit();
    const value = try decodeLeaky(arena.allocator(), bytes);
    return .{ .arena = arena, .value = value };
}

fn nested(allocator: std.mem.Allocator, bytes: []const u8) Error![]const []const u8 {
    const rows = try allocator.alloc([]const u8, bytes.len);
    for (rows, bytes) |*row, length| {
        if (length == 0) return error.InvalidValue;
        const cells = try allocator.alloc(u8, length);
        @memset(cells, length);
        row.* = cells;
    }
    return rows;
}

test "a decode frees everything, whether it succeeds, fails or runs out of memory" {
    const check = struct {
        fn run(allocator: std.mem.Allocator) !void {
            const decoded = try decodeOwned([]const []const u8, allocator, &.{ 1, 200, 3 }, nested);
            defer decoded.deinit();
            try std.testing.expectEqualSlices(u8, &.{ 3, 3, 3 }, decoded.value[2]);
        }
    };
    try std.testing.checkAllAllocationFailures(std.testing.allocator, check.run, .{});
    try std.testing.expectError(error.InvalidValue, decodeOwned([]const []const u8, std.testing.allocator, &.{ 5, 0 }, nested));
}
