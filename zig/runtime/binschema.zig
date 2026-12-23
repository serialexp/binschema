//! BinSchema Zig runtime — root module.
//!
//! Generated code imports this module (as `binschema`) and uses the encoder,
//! decoder, context, error types, and codec registry from one namespace. The
//! public surface mirrors the Python `runtime/__init__.py` re-exports so the
//! cross-language generators stay structurally aligned.

const std = @import("std");

const bitstream = @import("bitstream.zig");
const context = @import("context.zig");
const errors = @import("errors.zig");
const codecs = @import("codecs.zig");
const strenc = @import("strenc.zig");
const decoded = @import("decoded.zig");

// ---- expressions ----
pub const expr = @import("expr.zig");

// ---- bitstream ----
pub const BitStreamEncoder = bitstream.BitStreamEncoder;
pub const BitStreamDecoder = bitstream.BitStreamDecoder;
pub const RootValue = bitstream.RootValue;
pub const Endianness = bitstream.Endianness;
pub const BitOrder = bitstream.BitOrder;
pub const Placeholder = bitstream.Placeholder;
pub const computeCrc32 = bitstream.computeCrc32;
pub const checkedUsize = bitstream.checkedUsize;
pub const checkedIntCast = bitstream.checkedIntCast;
pub const offsetLength = bitstream.offsetLength;
pub const setMaxNestingDepth = bitstream.setMaxNestingDepth;
pub const default_max_nesting_depth = bitstream.default_max_nesting_depth;

// ---- decode results ----
pub const Decoded = decoded.Decoded;
pub const decodeOwned = decoded.decodeOwned;

// ---- context ----
pub const EncodeContext = context.EncodeContext;
pub const numberLength = context.numberLength;
pub const Frame = context.Frame;
pub const FieldInfo = context.FieldInfo;
pub const ByteRange = context.ByteRange;
pub const Patch = context.Patch;
pub const SelectorKind = context.SelectorKind;

// ---- errors ----
pub const Error = errors.Error;
pub const ErrorCode = errors.ErrorCode;
pub const codeFor = errors.codeFor;
pub const errorFor = errors.errorFor;

// ---- codecs ----
pub const Codec = codecs.Codec;
pub const CompressFn = codecs.CompressFn;
pub const DecompressFn = codecs.DecompressFn;
pub const registerCodec = codecs.registerCodec;
pub const unregisterCodec = codecs.unregisterCodec;
pub const compressWith = codecs.compressWith;
pub const readCompressed = codecs.readCompressed;
pub const setMaxDecompressedSize = codecs.setMaxDecompressedSize;
pub const default_max_decompressed_size = codecs.default_max_decompressed_size;

// ---- text ----
pub const TextEncoding = strenc.TextEncoding;
pub const latin1Length = strenc.latin1Length;
pub const utf16Length = strenc.utf16Length;

test "runtime root re-exports are reachable" {
    var enc = BitStreamEncoder.init(std.testing.allocator, .msb_first);
    defer enc.deinit();
    try enc.writeUint8(0x42);
    const out = try enc.finish();
    defer std.testing.allocator.free(out);
    try std.testing.expectEqual(@as(u8, 0x42), out[0]);

    var ctx = EncodeContext.init(std.testing.allocator);
    defer ctx.deinit();

    try std.testing.expectEqual(@as(u32, 0xCBF43926), computeCrc32("123456789"));
}

test {
    // Pull in the submodule tests so `zig test binschema.zig` runs everything.
    std.testing.refAllDecls(@This());
    _ = bitstream;
    _ = context;
    _ = errors;
    _ = codecs;
    _ = strenc;
    _ = decoded;
}
