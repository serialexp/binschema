//! EncodeContext — the context-threading machinery for two-pass encoding.
//!
//! This is deliberately built *before* any generator feature needs it. Every
//! prior BinSchema generator (Go, Rust, Python) was first written single-pass
//! and had to be rewritten the moment a real protocol needed a forward
//! reference (`length_of` + `from_after_field`, `position_of` to a later
//! field, `../` parent refs). The fix is to thread one `*EncodeContext`
//! through every generated encode call from day one.
//!
//! ## Parent frames (`../field` resolution)
//!
//! Each struct's `encodeInto` pushes a *frame* before encoding its fields and
//! pops it after. A frame records, per field, its logical length (array element
//! count / string-bytes count, known from the input value) and its encoded byte
//! range `[start, end)` in the shared encoder buffer. Children resolve
//! `../field` against an ancestor frame:
//!   - `length_of ../field`  — read synchronously from the ancestor frame's
//!     pre-registered length (the parent registers lengths before encoding
//!     children, so the value is available when the child encodes). The length of
//!     a field with a type of its own is its encoded size: a deferred patch, if
//!     the field is not encoded yet.
//!   - `position_of ../field` / `crc32_of ../field` — the field's offset/bytes
//!     are not known when the child encodes (the field comes later in the
//!     parent), so the child writes a fixed-width placeholder and registers a
//!     *deferred patch* capturing the ancestor frame pointer. Once the whole
//!     tree is encoded, `resolveDeferredPatches` fills every patch in.
//!
//! Because every nested struct encodes into the *same* encoder, placeholder
//! offsets are absolute in one buffer — no per-struct sub-encoder rebasing is
//! needed (unlike the Python runtime).
//!
//! ## Lengths of variable width
//!
//! A length whose encoding takes more bytes for a higher value (DER, LEB128, …) has
//! no slot that could be reserved. Its content is encoded first, in place, and then
//! `insertLength` puts the length in front of it. All that the context noted about
//! places in that content moves along.
//!
//! ## Memory
//!
//! The context owns an arena. Frames are arena-allocated and referenced by
//! pointer, so a frame pointer captured in a deferred patch stays valid even
//! after the frame is popped (pop only removes it from the active stack; the
//! arena keeps the storage until `deinit`). `deinit()` frees the whole graph.

const std = @import("std");
const bitstream = @import("bitstream.zig");
const err = @import("errors.zig");
const Error = err.Error;
const Endianness = bitstream.Endianness;
const BitStreamEncoder = bitstream.BitStreamEncoder;
const Placeholder = bitstream.Placeholder;

pub const ByteRange = struct { start: usize, end: usize };

/// Per-field info captured in a parent frame. `length` is the logical length
/// (array element count / string byte count); `range` is the encoded byte span.
pub const FieldInfo = struct {
    length: ?u64 = null,
    range: ?ByteRange = null,
    /// Whether a `length_of` this field is its encoded size: it has a type of its own,
    /// or is a union.
    measured: bool = false,
    /// The bytes of what the field holds, for a `sum_of_sizes`, if those are not all of its
    /// range: a prefix, a terminator or a mark of presence is not part of it.
    content: ?u64 = null,
    /// The bytes that a `crc32_of` this field covers: what it holds, without a prefix or
    /// terminator.
    bytes: ?[]const u8 = null,
    /// The frame of the struct in this field, once that is encoded and if a path like
    /// `../head.name` leads through it.
    frame: ?*Frame = null,

    /// What a `length_of` this field gives, or null if that is not known yet. With
    /// `content` it is the items or the text of the field in any case.
    fn lengthOf(self: FieldInfo, content: bool) ?u64 {
        if (!self.measured or content) return self.length;
        return self.encodedSize();
    }

    fn encodedSize(self: FieldInfo) ?u64 {
        const range = self.range orelse return null;
        return range.end - range.start;
    }

    /// What a `sum_of_sizes` counts of this field, or null if that is not known yet.
    fn summedSize(self: FieldInfo) ?u64 {
        return self.content orelse self.encodedSize();
    }

    /// What a `crc32_of` this field gives, or null if that is not known yet. A field that
    /// does not consist of bytes is covered as it is in the message.
    fn checksum(self: FieldInfo, message: []const u8) ?u64 {
        if (self.bytes) |bytes| return bitstream.computeCrc32(bytes);
        const range = self.range orelse return null;
        return bitstream.computeCrc32(message[range.start..range.end]);
    }
};

/// The value of a `length_of ../field`, or the frame in which it will be known.
pub const ParentLength = union(enum) { known: u64, later: *Frame };

/// One struct-encode scope. Field name -> info. Arena-allocated; referenced by
/// pointer so captures survive the frame being popped.
pub const Frame = struct {
    fields: std.StringHashMapUnmanaged(FieldInfo) = .empty,

    /// What a `length_of` the field at `path`, like `head.name`, gives.
    fn lengthOf(self: *const Frame, path: []const u8) ?u64 {
        const info = self.find(path) orelse return null;
        return info.lengthOf(false);
    }

    /// What is known of the field at `path`, or null if it is not reached yet.
    fn find(self: *const Frame, path: []const u8) ?FieldInfo {
        var frame = self;
        var rest = path;
        while (std.mem.indexOfScalar(u8, rest, '.')) |dot| {
            const outer = frame.fields.get(rest[0..dot]) orelse return null;
            frame = outer.frame orelse {
                // Nothing is written for a struct whose condition fails
                const range = outer.range orelse return null;
                return if (range.start == range.end) .{ .length = 0, .range = range, .bytes = "" } else null;
            };
            rest = rest[dot + 1 ..];
        }
        return frame.fields.get(rest);
    }
};

/// Where content starts that gets its length in front of it by `insertLength`, and
/// what the context had noted by then.
pub const ContentStart = struct {
    byte: usize,
    bit: u4,
    frames: usize,
    items: usize,
    patches: usize,
};

/// Where the bytes start that are only encoded to know a value by, and what the byte
/// being written held by then.
pub const KeyStart = struct { content: ContentStart, current_byte: u8 };

/// An item in `TrackedArray.items`, which may move as more are added.
const ItemRef = struct { array: *TrackedArray, item_type: []const u8, index: usize };

const TrackedItem = struct {
    /// Where the item starts and ends in the output.
    offset: usize,
    end: usize,
    /// The item's own frame (lengths and ranges of its fields), if it is a struct
    /// encoded under one. Resolves `arr[first<T>].subfield`.
    frame: ?*Frame = null,
};

/// An array whose items a selector (`first<T>`, `last<T>`, `corresponding<T>`) or
/// a sum of sizes looks up. The struct that holds the array creates it before its
/// first field, so that what comes before the array can refer to it already.
pub const TrackedArray = struct {
    name: []const u8,
    /// The items encoded so far, by type, in order.
    items: std.StringHashMapUnmanaged(std.ArrayListUnmanaged(TrackedItem)) = .empty,
    outer: ?*TrackedArray,

    fn ofType(self: *const TrackedArray, item_type: []const u8) []const TrackedItem {
        return if (self.items.get(item_type)) |list| list.items else &.{};
    }
};

/// The array that is being encoded and the item it is at.
const ArrayIteration = struct {
    /// Null if no selector looks into this array.
    tracked: ?*TrackedArray,
    /// Items before this one, of any type and of its own type.
    index: usize = 0,
    occurrence: usize = 0,
    started: bool = false,
};

/// An item picked by a selector, possibly before it is encoded.
pub const SelectedItem = struct {
    array: *const TrackedArray,
    item_type: []const u8,
    which: union(enum) { first, last, nth: usize },

    fn find(self: SelectedItem) ?TrackedItem {
        const items = self.array.ofType(self.item_type);
        const index = switch (self.which) {
            .first => 0,
            .last => items.len -% 1,
            .nth => |n| n,
        };
        return if (index < items.len) items[index] else null;
    }
};

pub const SelectorKind = enum { first, last, corresponding };

/// A patch whose target value isn't known when the slot is written, resolved
/// against ctx state once the whole tree is encoded.
pub const Patch = union(enum) {
    /// `position_of(../field)` — byte offset where an ancestor field starts.
    parent_position: struct {
        slot: Placeholder,
        endianness: Endianness,
        frame: *Frame,
        path: []const u8,
        alignment: usize = 1,
    },
    /// `crc32_of(../field)` — CRC32 over the bytes that an ancestor field holds.
    parent_crc32: struct {
        slot: Placeholder,
        endianness: Endianness,
        frame: *Frame,
        path: []const u8,
    },
    /// `length_of(../field)` of a field whose size is known once it is encoded.
    parent_length: struct {
        slot: Placeholder,
        endianness: Endianness,
        frame: *Frame,
        path: []const u8,
        /// The schema's constant `offset`, added to the length.
        offset: i64 = 0,
    },
    /// `position_of(array[first<T>|last<T>|corresponding<T>])`.
    selector_position: struct {
        slot: Placeholder,
        endianness: Endianness,
        item: SelectedItem,
        alignment: usize = 1,
    },
    /// `length_of(array[first<T>|last<T>|corresponding<T>].subfield)` — length of
    /// a sub-field on the selected element (read from its frame).
    selector_length: struct {
        slot: Placeholder,
        endianness: Endianness,
        item: SelectedItem,
        /// Null for the element as a whole.
        sub_field: ?[]const u8 = null,
        /// Whether the items or the text of the sub-field count, also if its type has a
        /// name.
        content: bool = false,
        /// The schema's constant `offset`, added to the length.
        offset: i64 = 0,
    },
    /// `crc32_of(array[first<T>|last<T>|corresponding<T>].subfield)` — CRC32 over
    /// the bytes that a sub-field of the selected element holds.
    selector_crc32: struct {
        slot: Placeholder,
        endianness: Endianness,
        item: SelectedItem,
        sub_field: []const u8,
    },
    /// `sum_of_type_sizes(array, element_type)` — sum of encoded byte sizes of
    /// every array element of type `element_type`.
    selector_sum: struct {
        slot: Placeholder,
        endianness: Endianness,
        array: *const TrackedArray,
        element_type: []const u8,
    },
    /// `sum_of_sizes(targets)` — sum of the sizes of ancestor fields (`../a`, `../../b.c`, …).
    parent_sum: struct {
        slot: Placeholder,
        endianness: Endianness,
        targets: []const SummedField,
    },
};

/// A field that a `sum_of_sizes` counts, from the struct on that its path starts in.
const SummedField = struct { frame: *Frame, path: []const u8 };

/// Where such a path starts: `levels` structs up.
pub const SumTarget = struct { levels: usize, path: []const u8 };

/// What a `length_of` a number gives: the number itself. Fails for one that is negative.
pub fn numberLength(value: anytype) Error!u64 {
    return std.math.cast(u64, value) orelse error.InvalidValue;
}

pub const EncodeContext = struct {
    arena: std.heap.ArenaAllocator,
    frames: std.ArrayListUnmanaged(*Frame) = .empty,
    /// Append-only history of every frame ever pushed, in push order. Never
    /// popped, so a selector array loop can capture an element's top frame by
    /// the mark it took before the element encoded (nesting-safe — nested frames
    /// land at later indices). `frames` is the active stack; this is the log.
    all_frames: std.ArrayListUnmanaged(*Frame) = .empty,
    /// The tracked arrays of the structs being encoded, innermost first.
    tracked: ?*TrackedArray = null,
    /// Append-only history of the items of all tracked arrays, in the order they ended.
    all_items: std.ArrayListUnmanaged(ItemRef) = .empty,
    /// The arrays being encoded (innermost on top) that are tracked or whose items
    /// hold a `corresponding<T>` selector.
    iterations: std.ArrayListUnmanaged(ArrayIteration) = .empty,
    deferred_patches: std.ArrayListUnmanaged(Patch) = .empty,
    /// Where values were written, by their bytes, for the back references that follow.
    compression_dict: std.StringHashMapUnmanaged(usize) = .empty,
    /// Whether back references are written, and values not all in full.
    compressing: bool = true,
    /// What the last `endKey` gave.
    key: std.ArrayListUnmanaged(u8) = .empty,
    absolute_byte_offset: usize = 0,

    pub fn init(backing: std.mem.Allocator) EncodeContext {
        return .{ .arena = std.heap.ArenaAllocator.init(backing) };
    }

    pub fn deinit(self: *EncodeContext) void {
        self.arena.deinit();
    }

    fn alloc(self: *EncodeContext) std.mem.Allocator {
        return self.arena.allocator();
    }

    // ---- Parent frames (`../field` resolution) ----

    /// Push a fresh frame and return a stable pointer to it.
    pub fn pushParent(self: *EncodeContext) Error!*Frame {
        const a = self.alloc();
        const f = try a.create(Frame);
        f.* = .{};
        try self.frames.append(a, f);
        try self.all_frames.append(a, f);
        return f;
    }

    pub fn popParent(self: *EncodeContext) void {
        if (self.frames.items.len > 0) _ = self.frames.pop();
    }

    /// Mark the current frame-history length. Take this before encoding a struct;
    /// `frameAt(mark)` afterwards returns that struct's top (first-pushed) frame.
    pub fn frameMark(self: *EncodeContext) usize {
        return self.all_frames.items.len;
    }

    /// The frame recorded at history position `mark` (the first frame pushed
    /// after the mark was taken), or null if nothing was pushed since.
    pub fn frameAt(self: *EncodeContext, mark: usize) ?*Frame {
        if (mark >= self.all_frames.items.len) return null;
        return self.all_frames.items[mark];
    }

    /// Frame `levels_up` above the top of the stack (0 = current/top frame,
    /// 1 = direct parent, matching one `../`). Null if out of range.
    pub fn frameAtLevel(self: *EncodeContext, levels_up: usize) ?*Frame {
        const n = self.frames.items.len;
        if (levels_up >= n) return null;
        return self.frames.items[n - 1 - levels_up];
    }

    pub fn setLength(self: *EncodeContext, frame: *Frame, name: []const u8, length: u64) Error!void {
        const gop = try frame.fields.getOrPut(self.alloc(), name);
        if (!gop.found_existing) gop.value_ptr.* = .{};
        gop.value_ptr.length = length;
    }

    /// Record an integer field's value as the length `length_of ../field` reads.
    /// A negative value is no length: the field is recorded without one, so that
    /// only a child that asks for it fails.
    pub fn setScalarLength(self: *EncodeContext, frame: *Frame, name: []const u8, value: anytype) Error!void {
        const gop = try frame.fields.getOrPut(self.alloc(), name);
        if (!gop.found_existing) gop.value_ptr.* = .{};
        gop.value_ptr.length = std.math.cast(u64, value);
    }

    pub fn setRange(self: *EncodeContext, frame: *Frame, name: []const u8, start: usize, end: usize) Error!void {
        const gop = try frame.fields.getOrPut(self.alloc(), name);
        if (!gop.found_existing) gop.value_ptr.* = .{};
        gop.value_ptr.range = .{ .start = start, .end = end };
    }

    /// A `length_of` this field is its encoded size.
    pub fn setMeasured(self: *EncodeContext, frame: *Frame, name: []const u8) Error!void {
        const gop = try frame.fields.getOrPut(self.alloc(), name);
        if (!gop.found_existing) gop.value_ptr.* = .{};
        gop.value_ptr.measured = true;
    }

    /// After the struct in this field is encoded, given the frameMark from before it.
    pub fn setFrame(self: *EncodeContext, frame: *Frame, name: []const u8, mark: usize) Error!void {
        const gop = try frame.fields.getOrPut(self.alloc(), name);
        if (!gop.found_existing) gop.value_ptr.* = .{};
        gop.value_ptr.frame = self.frameAt(mark);
    }

    /// The bytes of what a field holds, where that is not all it takes in the message.
    pub fn setContentSize(self: *EncodeContext, frame: *Frame, name: []const u8, size: u64) Error!void {
        const gop = try frame.fields.getOrPut(self.alloc(), name);
        if (!gop.found_existing) gop.value_ptr.* = .{};
        gop.value_ptr.content = size;
    }

    /// The bytes that a `crc32_of` this field covers. They have to stay until the patches
    /// are resolved.
    pub fn setBytes(self: *EncodeContext, frame: *Frame, name: []const u8, bytes: []const u8) Error!void {
        const gop = try frame.fields.getOrPut(self.alloc(), name);
        if (!gop.found_existing) gop.value_ptr.* = .{};
        gop.value_ptr.bytes = bytes;
    }

    /// Fill `slot` with the sizes of these fields together, once all are written. Fails if
    /// there are not as many structs around the current one.
    pub fn sumLater(self: *EncodeContext, slot: Placeholder, endianness: Endianness, targets: []const SumTarget) Error!void {
        const fields = try self.alloc().alloc(SummedField, targets.len);
        for (fields, targets) |*field, target| {
            field.* = .{ .frame = self.frameAtLevel(target.levels) orelse return error.SchemaMismatch, .path = target.path };
        }
        try self.addDeferredPatch(.{ .parent_sum = .{ .slot = slot, .endianness = endianness, .targets = fields } });
    }

    /// What `length_of ../path` gives, `levels_up` frames up. Fails without such a frame.
    pub fn lengthOfParent(self: *EncodeContext, levels_up: usize, path: []const u8) Error!ParentLength {
        const frame = self.frameAtLevel(levels_up) orelse return error.SchemaMismatch;
        return if (frame.lengthOf(path)) |length| .{ .known = length } else .{ .later = frame };
    }

    /// Number of items, or of bytes in a string, of `../field` `levels_up` frames up.
    /// Fails without such a field, and for a negative number, which is no length.
    pub fn parentLength(self: *EncodeContext, levels_up: usize, name: []const u8) Error!u64 {
        const f = self.frameAtLevel(levels_up) orelse return error.SchemaMismatch;
        const info = f.fields.get(name) orelse return error.SchemaMismatch;
        return info.length orelse error.InvalidValue;
    }

    // ---- Arrays and their items (selectors) ----

    /// Track an array of the struct that is about to be encoded.
    pub fn trackArray(self: *EncodeContext, name: []const u8) Error!*TrackedArray {
        const array = try self.alloc().create(TrackedArray);
        array.* = .{ .name = name, .outer = self.tracked };
        self.tracked = array;
        return array;
    }

    /// The struct with the array is done. Patches can still refer to the array.
    pub fn untrackArray(self: *EncodeContext) void {
        self.tracked = self.tracked.?.outer;
    }

    /// The tracked array `name` of the closest struct that has one.
    pub fn trackedArray(self: *const EncodeContext, name: []const u8) Error!*TrackedArray {
        var candidate = self.tracked;
        while (candidate) |array| : (candidate = array.outer) {
            if (std.mem.eql(u8, array.name, name)) return array;
        }
        return error.InvalidValue;
    }

    /// Start on the items of an array; `tracked` is null if no selector looks into it.
    pub fn enterArray(self: *EncodeContext, tracked: ?*TrackedArray) Error!void {
        try self.iterations.append(self.alloc(), .{ .tracked = tracked });
    }

    pub fn leaveArray(self: *EncodeContext) void {
        _ = self.iterations.pop();
    }

    /// Call before encoding each item of the array.
    pub fn nextItem(self: *EncodeContext, item_type: []const u8) void {
        const current = &self.iterations.items[self.iterations.items.len - 1];
        if (current.started) current.index += 1;
        current.started = true;
        if (current.tracked) |array| current.occurrence = array.ofType(item_type).len;
    }

    /// Call after encoding each item of a tracked array.
    pub fn trackItem(self: *EncodeContext, array: *TrackedArray, item_type: []const u8, offset: usize, end: usize, frame: ?*Frame) Error!void {
        const a = self.alloc();
        const gop = try array.items.getOrPut(a, item_type);
        if (!gop.found_existing) gop.value_ptr.* = .empty;
        try self.all_items.append(a, .{ .array = array, .item_type = item_type, .index = gop.value_ptr.items.len });
        try gop.value_ptr.append(a, .{ .offset = offset, .end = end, .frame = frame });
    }

    /// The item of type `item_type` that a selector on the array `array_name` picks
    /// for what is being encoded. For `corresponding<T>`: within one array the nth
    /// item of a type goes with the nth of another; between arrays, items with the
    /// same index go together.
    pub fn selectItem(self: *const EncodeContext, array_name: []const u8, selector: SelectorKind, item_type: []const u8) Error!SelectedItem {
        const array = try self.trackedArray(array_name);
        return .{ .array = array, .item_type = item_type, .which = switch (selector) {
            .first => .first,
            .last => .last,
            .corresponding => blk: {
                if (self.iterations.items.len == 0) return error.InvalidValue;
                const current = self.iterations.items[self.iterations.items.len - 1];
                break :blk .{ .nth = if (current.tracked == array) current.occurrence else current.index };
            },
        } };
    }

    /// The encoded size of an item of an array that comes before what is being encoded.
    pub fn itemSize(self: *const EncodeContext, array_name: []const u8, selector: SelectorKind, item_type: []const u8) Error!usize {
        const item = (try self.selectItem(array_name, selector, item_type)).find() orelse return error.InvalidValue;
        return item.end - item.offset;
    }

    // ---- Lengths of variable width ----

    /// Call before encoding content that gets its length in front of it.
    pub fn startContent(self: *const EncodeContext, enc: *const BitStreamEncoder) ContentStart {
        return .{
            .byte = enc.byteOffset(),
            .bit = enc.bit_offset,
            .frames = self.all_frames.items.len,
            .items = self.all_items.items.len,
            .patches = self.deferred_patches.items.len,
        };
    }

    /// Write `length` in front of what was encoded since `start`. Returns by how many
    /// bytes that moved: whoever holds places in it has to add as much.
    pub fn insertLength(
        self: *EncodeContext,
        enc: *BitStreamEncoder,
        start: ContentStart,
        comptime write: anytype, // of a u64, or of an i64 in the signed encodings
        length: u64,
    ) Error!usize {
        var buffer: [16]u8 = undefined; // more than any encoding of a u64 takes
        var prefix = enc.prefixEncoder(start.byte, start.bit, &buffer);
        try write(&prefix, @intCast(length));
        try enc.insertPrefix(start.byte, start.bit, &prefix);

        const width = prefix.bytes.items.len;
        for (self.all_frames.items[start.frames..]) |frame| {
            var fields = frame.fields.valueIterator();
            while (fields.next()) |info| moveRange(info, width);
        }
        for (self.all_items.items[start.items..]) |ref| {
            const item = &ref.array.items.getPtr(ref.item_type).?.items[ref.index];
            item.offset += width;
            item.end += width;
        }
        for (self.deferred_patches.items[start.patches..]) |*patch| {
            switch (patch.*) {
                inline else => |*p| p.slot.offset += width,
            }
        }
        return width;
    }

    /// After `insertLength`: move fields of the struct with that length, whose frame
    /// was there before the content.
    pub fn moveFields(_: *const EncodeContext, frame: *Frame, names: []const []const u8, width: usize) void {
        for (names) |name| {
            if (frame.fields.getPtr(name)) |info| moveRange(info, width);
        }
    }

    fn moveRange(info: *FieldInfo, width: usize) void {
        if (info.range) |*range| {
            range.start += width;
            range.end += width;
        }
    }

    // ---- Back-reference compression dictionary ----

    /// Before encoding a value only for the bytes that back references know it by. Until
    /// `endKey` it is written in full, from the start of a byte.
    pub fn startKey(self: *EncodeContext, encoder: *BitStreamEncoder) KeyStart {
        const start: KeyStart = .{ .content = self.startContent(encoder), .current_byte = encoder.current_byte };
        encoder.current_byte = 0;
        encoder.bit_offset = 0;
        self.compressing = false;
        return start;
    }

    /// Take back what was encoded since `start`, and give its bytes. They are there until
    /// the next `endKey`.
    pub fn endKey(self: *EncodeContext, encoder: *BitStreamEncoder, start: KeyStart) Error![]const u8 {
        // Shrinking the output makes the bytes behind its end undefined
        self.key.clearRetainingCapacity();
        try self.key.appendSlice(self.alloc(), (try encoder.view())[start.content.byte..]);
        encoder.bytes.shrinkRetainingCapacity(start.content.byte);
        encoder.current_byte = start.current_byte;
        encoder.bit_offset = @intCast(start.content.bit);
        self.all_frames.shrinkRetainingCapacity(start.content.frames);
        self.all_items.shrinkRetainingCapacity(start.content.items);
        self.deferred_patches.shrinkRetainingCapacity(start.content.patches);
        self.compressing = true;
        return self.key.items;
    }

    /// Where a value was written before, if `mask` has room for that offset.
    pub fn compressionOffset(self: *const EncodeContext, key: ?[]const u8, mask: usize) ?usize {
        const offset = self.compression_dict.get(key orelse return null) orelse return null;
        return if (offset & mask == offset) offset else null;
    }

    /// How far before the end of a pointer of `size` bytes, written next with `encoder`,
    /// a value was written before, if `mask` has room for that. A value that is only
    /// measured may seem to come before its target, which then counts as no distance.
    pub fn compressionDistance(
        self: *const EncodeContext,
        key: ?[]const u8,
        encoder: *const BitStreamEncoder,
        size: usize,
        mask: usize,
    ) ?usize {
        const offset = self.compression_dict.get(key orelse return null) orelse return null;
        const distance = (self.absolute_byte_offset + encoder.byteOffset() + size) -| offset;
        return if (distance & mask == distance) distance else null;
    }

    /// Remember that a value is written next with `encoder`, unless it was before.
    pub fn compressionInsert(self: *EncodeContext, key: ?[]const u8, encoder: *const BitStreamEncoder) Error!void {
        if (!self.compression_dict.contains(key orelse return)) try self.compressionInsertLatest(key, encoder);
    }

    /// Remember that a value is written next with `encoder`, for pointers to the latest
    /// place. One that starts in the middle of a byte has no offset to point to.
    pub fn compressionInsertLatest(self: *EncodeContext, value_key: ?[]const u8, encoder: *const BitStreamEncoder) Error!void {
        const key = value_key orelse return;
        if (encoder.bit_offset % 8 != 0) return;
        const a = self.alloc();
        const entry = try self.compression_dict.getOrPut(a, key);
        if (!entry.found_existing) {
            errdefer self.compression_dict.removeByPtr(entry.key_ptr);
            entry.key_ptr.* = try a.dupe(u8, key);
        }
        entry.value_ptr.* = self.absolute_byte_offset + encoder.byteOffset();
    }

    // ---- Deferred patches ----

    pub fn addDeferredPatch(self: *EncodeContext, patch: Patch) Error!void {
        try self.deferred_patches.append(self.alloc(), patch);
    }

    fn applyAlignment(value: usize, alignment: usize) usize {
        if (alignment <= 1) return value;
        const rem = value % alignment;
        return if (rem == 0) value else value + (alignment - rem);
    }

    /// What `position_of arr[first<T>|last<T>]` holds when no element matches:
    /// all ones in the field's own width, up to 32 bits.
    fn notFoundPosition(slot: Placeholder) u64 {
        return switch (slot.width) {
            1 => 0xFF,
            2 => 0xFFFF,
            else => 0xFFFFFFFF,
        };
    }

    /// Resolve every deferred patch against current ctx state, writing the values
    /// into `enc`. Runs once, after the whole tree is encoded, so a patch that
    /// can't resolve now never will: its target is missing (no parent array, no
    /// N-th element for `corresponding<T>`), and leaving the zero placeholder in
    /// the output would encode a wrong value silently.
    pub fn resolveDeferredPatches(self: *EncodeContext, enc: *BitStreamEncoder) Error!void {
        for (self.deferred_patches.items) |p| {
            const resolved: ?u64 = switch (p) {
                .parent_position => |pp| blk: {
                    const info = pp.frame.find(pp.path) orelse break :blk null;
                    const r = info.range orelse break :blk null;
                    break :blk @as(u64, applyAlignment(r.start, pp.alignment));
                },
                .parent_crc32 => |pc| blk: {
                    const info = pc.frame.find(pc.path) orelse break :blk null;
                    break :blk info.checksum(enc.bytes.items);
                },
                .parent_length => |pl| blk: {
                    const length = pl.frame.lengthOf(pl.path) orelse break :blk null;
                    break :blk try bitstream.offsetLength(length, pl.offset);
                },
                .selector_position => |sp| blk: {
                    const item = sp.item.find() orelse {
                        // For first/last, "no such item" has a value of its own; a
                        // correlation without a partner is an error.
                        if (sp.item.which == .nth) break :blk null;
                        break :blk notFoundPosition(sp.slot);
                    };
                    break :blk applyAlignment(item.offset, sp.alignment);
                },
                .selector_length => |sp| blk: {
                    const item = sp.item.find() orelse break :blk null;
                    const sub_field = sp.sub_field orelse break :blk try bitstream.offsetLength(item.end - item.offset, sp.offset);
                    const fr = item.frame orelse break :blk null;
                    const info = fr.find(sub_field) orelse break :blk null;
                    break :blk try bitstream.offsetLength(info.lengthOf(sp.content) orelse break :blk null, sp.offset);
                },
                .selector_crc32 => |sp| blk: {
                    const item = sp.item.find() orelse break :blk null;
                    const fr = item.frame orelse break :blk null;
                    const info = fr.find(sp.sub_field) orelse break :blk null;
                    break :blk info.checksum(enc.bytes.items);
                },
                .selector_sum => |sp| blk: {
                    var total: u64 = 0;
                    for (sp.array.ofType(sp.element_type)) |item| total += @as(u64, item.end - item.offset);
                    break :blk total;
                },
                .parent_sum => |ps| blk: {
                    var total: u64 = 0;
                    for (ps.targets) |target| {
                        const info = target.frame.find(target.path) orelse break :blk null;
                        total += info.summedSize() orelse break :blk null;
                    }
                    break :blk total;
                },
            };

            const value = resolved orelse return error.InvalidValue;
            switch (p) {
                inline else => |waiting| try enc.patch(waiting.slot, value, waiting.endianness),
            }
        }
        self.deferred_patches = .empty;
    }
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const testing = std.testing;

test "parent frames resolve ../field length at depth" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();

    const outer = try ctx.pushParent();
    try ctx.setLength(outer, "payload", 100);
    const inner = try ctx.pushParent();
    try ctx.setLength(inner, "blob", 7);

    try testing.expectEqual(@as(u64, 7), try ctx.parentLength(0, "blob"));
    try testing.expectEqual(@as(u64, 100), try ctx.parentLength(1, "payload"));
    try testing.expectError(error.SchemaMismatch, ctx.parentLength(0, "missing"));

    ctx.popParent();
    // Popped frame storage survives in the arena, but it leaves the active stack.
    try testing.expectError(error.SchemaMismatch, ctx.parentLength(0, "blob"));
    try testing.expectEqual(@as(u64, 100), try ctx.parentLength(0, "payload"));
}

test "the length of a measured field is its encoded size, once that is known" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();

    const outer = try ctx.pushParent();
    try ctx.setLength(outer, "items", 2);
    try ctx.setMeasured(outer, "items");
    _ = try ctx.pushParent();
    const slots = [_]Placeholder{ try enc.placeholderU8(), try enc.placeholderU8(), try enc.placeholderU8() };
    for (slots, [_][]const u8{ "items", "head.name", "absent.name" }) |slot, path| {
        const waiting = try ctx.lengthOfParent(1, path);
        try ctx.addDeferredPatch(.{ .parent_length = .{ .slot = slot, .endianness = .big_endian, .frame = waiting.later, .path = path, .offset = 1 } });
    }
    ctx.popParent();
    try testing.expectError(error.SchemaMismatch, ctx.lengthOfParent(1, "items"));

    try ctx.setRange(outer, "items", 3, 8);
    const mark = ctx.frameMark();
    const head = try ctx.pushParent();
    try ctx.setLength(head, "name", 7);
    ctx.popParent();
    try ctx.setFrame(outer, "head", mark);
    try ctx.setRange(outer, "absent", 8, 8);

    try testing.expectEqual(@as(u64, 5), (try ctx.lengthOfParent(0, "items")).known);
    try testing.expectEqual(@as(u64, 7), (try ctx.lengthOfParent(0, "head.name")).known);
    try testing.expectEqual(@as(u64, 2), try ctx.parentLength(0, "items"));
    try ctx.resolveDeferredPatches(&enc);
    try testing.expectEqualSlices(u8, &.{ 6, 8, 1 }, try enc.view());
}

test "deferred parent_position patch resolves against captured frame after pop" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();

    const parent = try ctx.pushParent();
    // Child writes a placeholder for position_of(../data) before data exists.
    const ph = try enc.placeholderU32();
    // ... child returns; parent later encodes `data` at offset 8 and records it.
    try enc.writeBytes(&[_]u8{ 0, 0, 0, 0 }); // pad to offset 8
    const start = enc.byteOffset();
    try enc.writeBytes(&[_]u8{ 0xAA, 0xBB, 0xCC });
    try ctx.setRange(parent, "data", start, enc.byteOffset());

    try ctx.addDeferredPatch(.{ .parent_position = .{
        .slot = ph,
        .endianness = .big_endian,
        .frame = parent,
        .path = "data",
    } });
    ctx.popParent(); // frame survives in arena
    try ctx.resolveDeferredPatches(&enc);

    const out = try enc.finish();
    defer testing.allocator.free(out);
    try testing.expectEqual(@as(u8, 0x00), out[0]);
    try testing.expectEqual(@as(u8, 0x00), out[1]);
    try testing.expectEqual(@as(u8, 0x00), out[2]);
    try testing.expectEqual(@as(u8, 0x08), out[3]); // position of data == 8
}

test "deferred parent_crc32 patch resolves over field range" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();

    const parent = try ctx.pushParent();
    const ph = try enc.placeholderU32();
    const start = enc.byteOffset();
    try enc.writeBytes("123456789");
    try ctx.setRange(parent, "data", start, enc.byteOffset());
    try ctx.addDeferredPatch(.{ .parent_crc32 = .{
        .slot = ph,
        .endianness = .big_endian,
        .frame = parent,
        .path = "data",
    } });
    try ctx.resolveDeferredPatches(&enc);

    const out = try enc.finish();
    defer testing.allocator.free(out);
    // CRC32("123456789") == 0xCBF43926, big-endian.
    try testing.expectEqual(@as(u8, 0xCB), out[0]);
    try testing.expectEqual(@as(u8, 0xF4), out[1]);
    try testing.expectEqual(@as(u8, 0x39), out[2]);
    try testing.expectEqual(@as(u8, 0x26), out[3]);
}

test "a checksum covers what a field holds, not its prefix" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();

    const parent = try ctx.pushParent();
    try ctx.setBytes(parent, "data", "123456789");
    try ctx.addDeferredPatch(.{ .parent_crc32 = .{
        .slot = try enc.placeholderU32(),
        .endianness = .big_endian,
        .frame = parent,
        .path = "data",
    } });
    const start = enc.byteOffset();
    try enc.writeUint8(9);
    try enc.writeBytes("123456789");
    try ctx.setRange(parent, "data", start, enc.byteOffset());
    try ctx.resolveDeferredPatches(&enc);

    const out = try enc.finish();
    defer testing.allocator.free(out);
    try testing.expectEqualSlices(u8, &.{ 0xCB, 0xF4, 0x39, 0x26, 9 }, out[0..5]);
}

test "a deferred patch refuses a value wider than its slot" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();

    const parent = try ctx.pushParent();
    const ph = try enc.placeholderU8();
    try ctx.setRange(parent, "data", 256, 300);
    try ctx.addDeferredPatch(.{ .parent_position = .{
        .slot = ph,
        .endianness = .big_endian,
        .frame = parent,
        .path = "data",
    } });
    try testing.expectError(error.InvalidValue, ctx.resolveDeferredPatches(&enc));
}

test "a negative scalar is not recorded as a length" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    const f = try ctx.pushParent();
    try ctx.setScalarLength(f, "ok", @as(i32, 7));
    try ctx.setScalarLength(f, "negative", @as(i32, -1));
    try testing.expectEqual(@as(u64, 7), try ctx.parentLength(0, "ok"));
    try testing.expectError(error.InvalidValue, ctx.parentLength(0, "negative"));
}

test "a selector picks from the closest array of that name" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    const outer = try ctx.trackArray("items");
    const before = try ctx.selectItem("items", .first, "Label");
    try ctx.trackItem(outer, "Label", 12, 20, null);
    try ctx.trackItem(outer, "Pointer", 20, 24, null);
    try ctx.trackItem(outer, "Label", 24, 30, null);

    const inner = try ctx.trackArray("items");
    try ctx.trackItem(inner, "Label", 13, 14, null);
    try testing.expectEqual(@as(usize, 13), (try ctx.selectItem("items", .last, "Label")).find().?.offset);
    ctx.untrackArray();

    try testing.expectEqual(@as(usize, 12), before.find().?.offset);
    try testing.expectEqual(@as(usize, 24), (try ctx.selectItem("items", .last, "Label")).find().?.offset);
    try testing.expectEqual(@as(usize, 20), (try ctx.selectItem("items", .last, "Pointer")).find().?.offset);
    try testing.expect((try ctx.selectItem("items", .last, "Other")).find() == null);
    try testing.expectError(error.InvalidValue, ctx.selectItem("missing", .first, "Label"));
}

test "frame history captures an element's top frame by mark, nesting-safe" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();

    // Simulate encoding an array element that itself pushes a nested frame.
    const mark = ctx.frameMark();
    const elem = try ctx.pushParent(); // element's top frame
    const nested = try ctx.pushParent(); // a nested struct inside the element
    try ctx.setLength(nested, "x", 1);
    ctx.popParent();
    ctx.popParent();

    // frameAt(mark) must be the element's TOP frame, not the nested one.
    try testing.expect(ctx.frameAt(mark).? == elem);
    try testing.expect(ctx.frameAt(mark).? != nested);
}

test "selector_length / selector_crc32 resolve a sub-field on the selected element" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();

    // Two placeholders the child wrote: a length and a CRC of `last<Chunk>.payload`.
    const ph_len = try enc.placeholderU16();
    const ph_crc = try enc.placeholderU32();

    const chunks = try ctx.trackArray("chunks");
    // Encode two Chunk elements; record each element's offset + frame. Chunk[1]'s
    // payload is "123456789" (CRC32 == 0xCBF43926), 9 bytes long.
    const f0 = try ctx.pushParent();
    const p0_start = enc.byteOffset();
    try enc.writeBytes("AB");
    try ctx.setLength(f0, "payload", 2);
    try ctx.setRange(f0, "payload", p0_start, enc.byteOffset());
    ctx.popParent();
    try ctx.trackItem(chunks, "Chunk", p0_start, enc.byteOffset(), f0);

    const f1 = try ctx.pushParent();
    const p1_start = enc.byteOffset();
    try enc.writeBytes("123456789");
    try ctx.setLength(f1, "payload", 9);
    try ctx.setRange(f1, "payload", p1_start, enc.byteOffset());
    ctx.popParent();
    try ctx.trackItem(chunks, "Chunk", p1_start, enc.byteOffset(), f1);

    try ctx.addDeferredPatch(.{ .selector_length = .{
        .slot = ph_len,
        .endianness = .big_endian,
        .item = try ctx.selectItem("chunks", .last, "Chunk"),
        .sub_field = "payload",
    } });
    try ctx.addDeferredPatch(.{ .selector_crc32 = .{
        .slot = ph_crc,
        .endianness = .big_endian,
        .item = try ctx.selectItem("chunks", .last, "Chunk"),
        .sub_field = "payload",
    } });
    try ctx.resolveDeferredPatches(&enc);

    const out = try enc.finish();
    defer testing.allocator.free(out);
    // last<Chunk>.payload length == 9 (big-endian u16).
    try testing.expectEqual(@as(u8, 0x00), out[0]);
    try testing.expectEqual(@as(u8, 0x09), out[1]);
    // CRC32("123456789") == 0xCBF43926, big-endian.
    try testing.expectEqual(@as(u8, 0xCB), out[2]);
    try testing.expectEqual(@as(u8, 0xF4), out[3]);
    try testing.expectEqual(@as(u8, 0x39), out[4]);
    try testing.expectEqual(@as(u8, 0x26), out[5]);
}

test "selector_sum sums encoded byte sizes of matching array elements" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();

    // A u32 placeholder for sum_of_type_sizes(blocks, "Data").
    const ph = try enc.placeholderU32();
    // Record three elements: Data(5 bytes), Index(3 bytes), Data(5 bytes).
    const blocks = try ctx.trackArray("blocks");
    try ctx.trackItem(blocks, "Data", 0, 5, null);
    try ctx.trackItem(blocks, "Index", 5, 8, null);
    try ctx.trackItem(blocks, "Data", 8, 13, null);
    try ctx.addDeferredPatch(.{ .selector_sum = .{
        .slot = ph,
        .endianness = .little_endian,
        .array = blocks,
        .element_type = "Data",
    } });
    try ctx.resolveDeferredPatches(&enc);

    const out = try enc.finish();
    defer testing.allocator.free(out);
    // 5 + 5 == 10 (little-endian u32).
    try testing.expectEqual(@as(u8, 10), out[0]);
    try testing.expectEqual(@as(u8, 0), out[1]);
    try testing.expectEqual(@as(u8, 0), out[2]);
    try testing.expectEqual(@as(u8, 0), out[3]);
}

test "corresponding goes by occurrence within an array and by index between arrays" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();

    // Data, Data, Entry, Entry: the second Entry goes with the second Data.
    const sections = try ctx.trackArray("sections");
    try ctx.enterArray(sections);
    for ([_][]const u8{ "Data", "Data", "Entry", "Entry" }, 0..) |item_type, i| {
        ctx.nextItem(item_type);
        try ctx.trackItem(sections, item_type, 6 * i, 6 * i + 6, null);
    }
    // Something in an array inside the item, which no selector looks into and which
    // was left again, does not matter.
    try ctx.enterArray(null);
    ctx.nextItem("Other");
    ctx.leaveArray();
    try testing.expectEqual(@as(usize, 6), (try ctx.selectItem("sections", .corresponding, "Data")).find().?.offset);
    ctx.leaveArray();

    // The third item of another array has no partner of that type.
    try ctx.enterArray(null);
    ctx.nextItem("Ref");
    try testing.expectEqual(@as(usize, 0), (try ctx.selectItem("sections", .corresponding, "Data")).find().?.offset);
    ctx.nextItem("Ref");
    try testing.expectEqual(@as(usize, 6), (try ctx.selectItem("sections", .corresponding, "Data")).find().?.offset);
    ctx.nextItem("Ref");
    try testing.expect((try ctx.selectItem("sections", .corresponding, "Data")).find() == null);
    ctx.leaveArray();

    // Outside every array there is no item to go with.
    try testing.expectError(error.InvalidValue, ctx.selectItem("sections", .corresponding, "Data"));
}

test "parent_sum sums what a set of parent fields hold" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();

    // A child writes a u32 placeholder for sum_of_sizes(../a, ../b, ../c, ../absent.d).
    const ph = try enc.placeholderU32();
    const parent = try ctx.pushParent();
    _ = try ctx.pushParent();
    try ctx.sumLater(ph, .little_endian, &.{
        .{ .levels = 1, .path = "a" },
        .{ .levels = 1, .path = "b" },
        .{ .levels = 1, .path = "c" },
        .{ .levels = 1, .path = "absent.d" },
    });
    try testing.expectError(error.SchemaMismatch, ctx.sumLater(ph, .little_endian, &.{.{ .levels = 2, .path = "a" }}));
    ctx.popParent();
    // Parent later records its fields: 3 bytes, 5 with a prefix of one, 2, and none.
    try ctx.setRange(parent, "a", 4, 7);
    try ctx.setRange(parent, "b", 7, 13);
    try ctx.setContentSize(parent, "b", 5);
    try ctx.setRange(parent, "c", 13, 15);
    try ctx.setRange(parent, "absent", 15, 15);
    ctx.popParent();
    try ctx.resolveDeferredPatches(&enc);

    const out = try enc.finish();
    defer testing.allocator.free(out);
    // 3 + 5 + 2 == 10 (little-endian u32).
    try testing.expectEqual(@as(u8, 10), out[0]);
    try testing.expectEqual(@as(u8, 0), out[1]);
    try testing.expectEqual(@as(u8, 0), out[2]);
    try testing.expectEqual(@as(u8, 0), out[3]);
}

test "insertLength moves what was noted about the content behind it" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();

    const outer = try ctx.pushParent();
    try enc.writeUint8(0xEE);
    try ctx.setRange(outer, "before", 0, 1);
    const start = ctx.startContent(&enc);
    const inner = try ctx.pushParent();
    const slot = try enc.placeholderU8();
    try ctx.addDeferredPatch(.{ .parent_position = .{
        .slot = slot,
        .endianness = .big_endian,
        .frame = inner,
        .path = "data",
    } });
    const content: [199]u8 = @splat(0xAA);
    try enc.writeBytes(&content);
    try ctx.setRange(inner, "data", 2, enc.byteOffset());
    const array = try ctx.trackArray("items");
    try ctx.trackItem(array, "Item", 2, 10, null);
    try ctx.setRange(outer, "content", 1, enc.byteOffset());

    // 200 takes two bytes in DER
    const width = try ctx.insertLength(&enc, start, BitStreamEncoder.writeVarlengthDer, 200);
    ctx.moveFields(outer, &.{"content"}, width);
    try testing.expectEqual(@as(usize, 2), width);
    try testing.expectEqual(ByteRange{ .start = 0, .end = 1 }, outer.fields.get("before").?.range.?);
    try testing.expectEqual(ByteRange{ .start = 3, .end = 203 }, outer.fields.get("content").?.range.?);
    try testing.expectEqual(@as(usize, 4), array.ofType("Item")[0].offset);
    try ctx.resolveDeferredPatches(&enc);

    const out = try enc.finish();
    defer testing.allocator.free(out);
    try testing.expectEqualSlices(u8, &.{ 0xEE, 0x81, 200, 4, 0xAA }, out[0..5]);
    try testing.expectEqual(@as(usize, 203), out.len);
}

test "insertLength in the middle of a byte" {
    // What the length and the content look like when written in order
    inline for (.{ .msb_first, .lsb_first }) |bit_order| {
        inline for (.{ 0, 5, 8, 13 }) |content_bits| {
            const content = 0b1_0110_0111_0101 % (1 << content_bits);
            const whole = content_bits % 8 == 0;
            var expected = BitStreamEncoder.init(testing.allocator, bit_order);
            defer expected.deinit();
            try expected.writeBits(0b101, 3);
            try expected.writeVarlengthDer(300);
            if (content_bits > 0) try expected.writeBits(content, content_bits);

            var ctx = EncodeContext.init(testing.allocator);
            defer ctx.deinit();
            var enc = BitStreamEncoder.init(testing.allocator, bit_order);
            defer enc.deinit();
            try enc.writeBits(0b101, 3);
            const start = ctx.startContent(&enc);
            if (content_bits > 0) try enc.writeBits(content, content_bits);
            if (whole) try testing.expectEqual(@as(usize, content_bits / 8), try enc.wholeBytesSince(start.byte, start.bit));
            _ = try ctx.insertLength(&enc, start, BitStreamEncoder.writeVarlengthDer, 300);

            try testing.expectEqualSlices(u8, try expected.view(), try enc.view());
        }
    }
}

test "a key leaves no trace in the output, also in the middle of a byte" {
    var ctx = EncodeContext.init(testing.allocator);
    defer ctx.deinit();
    var enc = BitStreamEncoder.init(testing.allocator, .msb_first);
    defer enc.deinit();
    try enc.writeUint8(9);
    const first = ctx.startKey(&enc);
    try testing.expect(!ctx.compressing);
    try enc.writeBytes("abc");
    try ctx.compressionInsert(try ctx.endKey(&enc, first), &enc);
    try testing.expect(ctx.compressing);
    try testing.expectEqual(@as(?usize, 1), ctx.compressionOffset("abc", 0x3FFF));

    // Of the same length: what is behind the end of the output may not be read
    const other = ctx.startKey(&enc);
    try enc.writeBytes("xyz");
    try testing.expectEqualStrings("xyz", try ctx.endKey(&enc, other));
    try testing.expect(ctx.compressionOffset("xyz", 0x3FFF) == null);

    try enc.writeBits(0b101, 3);
    const within = ctx.startKey(&enc);
    try enc.writeBits(0b1111, 4);
    try enc.writeBits(0b0001, 4);
    try testing.expectEqualSlices(u8, &.{0b1111_0001}, try ctx.endKey(&enc, within));
    try enc.writeBits(0b00110, 5);
    try testing.expectEqualSlices(u8, &.{ 9, 0b1010_0110 }, try enc.view());
}
