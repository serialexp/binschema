//! Integers in schema expressions (`conditional`, `when`, `count_expr`), for the ones that the
//! types of the fields cannot compute.
//!
//! A value is exact between -(2^64-1) and 2^64-1, whatever the widths of the fields. `null` is
//! one that cannot be evaluated, like the result of a division by zero or one beyond that
//! range. Every operator passes it on, and every comparison with it is false.
//! packages/binschema/src/schema/expression.ts says what an expression means.

const std = @import("std");
const Error = @import("errors.zig").Error;

const limit: i128 = std.math.maxInt(u64);

fn withinLimit(value: i128) ?i128 {
    return if (value >= -limit and value <= limit) value else null;
}

pub fn add(a: ?i128, b: ?i128) ?i128 {
    return withinLimit((a orelse return null) + (b orelse return null));
}

pub fn sub(a: ?i128, b: ?i128) ?i128 {
    return withinLimit((a orelse return null) - (b orelse return null));
}

pub fn mul(a: ?i128, b: ?i128) ?i128 {
    const product = std.math.mul(i128, a orelse return null, b orelse return null) catch return null;
    return withinLimit(product);
}

/// The quotient, truncated toward zero.
pub fn div(a: ?i128, b: ?i128) ?i128 {
    return std.math.divTrunc(i128, a orelse return null, b orelse return null) catch null;
}

/// The remainder, which has the sign of `a`.
pub fn rem(a: ?i128, b: ?i128) ?i128 {
    const divisor = b orelse return null;
    return if (divisor == 0) null else @rem(a orelse return null, divisor);
}

/// The value, when it has bits to combine: a negative one does not.
fn bits(value: ?i128) ?i128 {
    const known = value orelse return null;
    return if (known < 0) null else known;
}

pub fn bitAnd(a: ?i128, b: ?i128) ?i128 {
    return (bits(a) orelse return null) & (bits(b) orelse return null);
}

pub fn bitOr(a: ?i128, b: ?i128) ?i128 {
    return (bits(a) orelse return null) | (bits(b) orelse return null);
}

pub fn bitXor(a: ?i128, b: ?i128) ?i128 {
    return (bits(a) orelse return null) ^ (bits(b) orelse return null);
}

pub fn eq(a: ?i128, b: ?i128) bool {
    return (a orelse return false) == (b orelse return false);
}

pub fn ne(a: ?i128, b: ?i128) bool {
    return (a orelse return false) != (b orelse return false);
}

pub fn lt(a: ?i128, b: ?i128) bool {
    return (a orelse return false) < (b orelse return false);
}

pub fn le(a: ?i128, b: ?i128) bool {
    return (a orelse return false) <= (b orelse return false);
}

pub fn gt(a: ?i128, b: ?i128) bool {
    return lt(b, a);
}

pub fn ge(a: ?i128, b: ?i128) bool {
    return le(b, a);
}

/// The value of a `count_expr`, which has to be a count.
pub fn count(value: ?i128) Error!usize {
    return std.math.cast(usize, value orelse return error.InvalidValue) orelse error.InvalidValue;
}

const testing = std.testing;

test "exact up to the limit" {
    try testing.expectEqual(limit, add(limit, 0));
    try testing.expectEqual(null, add(limit, 1));
    try testing.expectEqual(-limit, sub(0, limit));
    try testing.expectEqual(null, sub(-limit, 1));
    try testing.expectEqual(1 << 63, mul(1 << 32, 1 << 31));
    try testing.expectEqual(null, mul(1 << 32, 1 << 32));
    try testing.expectEqual(null, mul(limit, limit));
    try testing.expectEqual(null, mul(-limit, limit));
}

test "truncates toward zero" {
    try testing.expectEqual(-3, div(-7, 2));
    try testing.expectEqual(-1, rem(-7, 2));
    try testing.expectEqual(1, rem(7, -2));
    try testing.expectEqual(null, div(1, 0));
    try testing.expectEqual(null, rem(1, 0));
}

test "combines the bits of values that are not negative" {
    try testing.expectEqual(2, bitAnd(6, 3));
    try testing.expectEqual(7, bitOr(6, 3));
    try testing.expectEqual(limit - 1, bitXor(limit, 1));
    try testing.expectEqual(null, bitAnd(-1, 1));
    try testing.expectEqual(null, bitOr(1, -1));
}

test "a comparison with a missing value is false" {
    inline for (.{ eq, ne, lt, le, gt, ge }) |compare| {
        try testing.expect(!compare(null, 1));
        try testing.expect(!compare(1, null));
        try testing.expect(!compare(null, null));
    }
    try testing.expect(lt(-1, limit) and ge(limit, limit) and gt(limit, -limit) and le(1, 1) and ne(1, 2));
}

test "a count is not negative" {
    try testing.expectEqual(3, try count(3));
    try testing.expectError(error.InvalidValue, count(null));
    try testing.expectError(error.InvalidValue, count(-1));
}
