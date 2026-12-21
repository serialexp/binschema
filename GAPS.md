# BinSchema Feature Gap Analysis

Originally analyzed 2026-03-03. **Updated 2026-12-21** after shipping signed/zigzag
varlengths, `packed_count`, `field_id_delta`, full varlength size calculation, and
a cross-generator audit across TypeScript, Go, Rust, Python, and Zig.

> Source now lives under `packages/binschema/src/` (monorepo layout). Paths in
> this document reflect that.

## What's Already Excellent

The type system is remarkably complete for binary format definition:

- **Primitives**: uint8-64, int8-64, float32/64, **bool**, varlength (`der`, `leb128`, `leb128_canonical`, `vlq`, `ebml`, `zigzag`, `leb128_signed`)
- **Strings**: fixed, length-prefixed (including varlength prefixes), field-referenced, null-terminated; **utf8/utf16(LE+BE)/ascii/latin1** encodings
- **Raw bytes**: first-class `bytes` type with the same kind options as arrays (fixed, length-prefixed, field-referenced, byte-length-prefixed, signature-terminated, computed-count, eof-terminated) → `Uint8Array`/`bytes`/`[]byte`/`Vec<u8>`/`[]const u8`
- **Arrays**: 11 kinds (`fixed`, `length_prefixed`, `length_prefixed_items`, `byte_length_prefixed`, `field_referenced`, `null_terminated`, `signature_terminated`, `variant_terminated`, `computed_count`, `eof_terminated`, `packed_count`)
- **Bit-level**: bitfields, single bits, multi-byte bits, MSB/LSB ordering
- **Unions**: discriminated_union (peek/field-based, with optional `byte_budget`), choice (auto-detected from const values)
- **Computed fields**: `length_of` (including `from_after_field` and full varlength sizing across all 7 encodings), `count_of`, `position_of`, `crc32_of`, `sum_of_sizes`, `sum_of_type_sizes`, `field_id_delta` (stateful running field-ID delta for Thrift compact protocol)
- **Array transforms**: `delta` (store elements as differences from the previous one — a pure wire transform for sorted/correlated integer columns)
- **Compressed regions**: `compressed` wrapper type with a pluggable codec registry (built-in `store`/`deflate`/`gzip`; inject `zstd`/`lz4`/… via `registerCodec`). Frames `[uncompressed_size][compressed_length][bytes…]`; the inner type encodes/decodes through the codec as a self-contained sub-stream.
- **Expression language**: arithmetic (`+ - * /`) with precedence and parentheses, comparisons, boolean/bitwise operators, field references
- **Structural**: conditional fields, optional fields, back-references, padding/alignment, enums
- **Random-access**: position fields with seekable parsing
- **Streaming**: async-generator decode wrappers (`decode{Type}Stream`) for chunked inputs
- **Generators**: TypeScript (reference), Go, Rust, Python, Zig
- **Real-world formats modeled**: DNS, ZIP, PNG, MIDI, PCF fonts, Kerberos

## Genuinely Missing Features

Ordered roughly by how often you'd hit them in practice. (The earlier Parquet/Thrift
blockers — `zigzag`/`leb128_signed` varlengths, `packed_count` arrays, and stateful
`field_id_delta` computed fields — have all shipped across all 5 generators.)

### 1. No checksum validation on decode

CRC32 is computed during encode via `computed: { type: "crc32_of", target: "field" }`,
but during decode the computed value is just stored — there's no validation that
it matches the data. For a format tool, being able to say "validate this CRC on
decode and raise an error on mismatch" would catch data corruption.

Could extend to other checksums too: Adler32 (zlib), MD5, SHA-256.

**Formats affected**: PNG, ZIP, Ethernet frames, TCP/UDP, any format with integrity checks

### 2. No bit-shift operators in expressions

`<<` and `>>` are missing from the expression language (which now does `+ - * /`).
Used in formats where:
- `size = value << 4` (block size encoding)
- `offset = value >> 2` (word-aligned offset encoding)
- `flags = value & (1 << bit_index)` (individual bit testing)

**Formats affected**: hardware registers, embedded protocols, multimedia codecs

### 3. No bitmask/flags type

Distinct from bitfields: a `flags` type where a uint8/uint16/uint32 is decoded
into a set of named boolean flags. Bitfields work when bits are contiguous and
explicitly defined, but the common "flags register" pattern (scattered named
bits with reserved/unused gaps) would benefit from:
```json5
{
  "type": "flags",
  "repr": "uint16",
  "flags": {
    "compressed": 0,
    "encrypted": 1,
    "has_data_descriptor": 3,
    "utf8_names": 11
  }
}
```

This is more natural than a bitfield when bits aren't contiguous.

**Formats affected**: ZIP local file headers, TCP flags, USB endpoint descriptors, ELF section flags

### 4. No `assert` / validation constraints

Beyond `const` (exact match required), there's no way to express:
- Range constraints: `value >= 1 && value <= 10`
- Reserved byte validation: "must be zero"
- Alignment assertions: "must be divisible by 4"
- Enum-like constraints without full enum: "must be one of [1, 2, 4, 8]"

Useful for both format validation and self-documenting schemas.

**Formats affected**: most formats with reserved fields or value constraints

## Smaller Gaps

### Field-based discriminators incomplete in Go/Rust encode
The schema allows `discriminator: { field: "earlier_field" }`. It now works in
**TypeScript and Python** (encode + decode) and in **Go/Rust decode**, but the
**Go and Rust encode paths still throw** `field-based discriminator not implemented`
(`go.ts` ~L1847, `rust.ts` ~L1994). Inline (in-array) field-based discriminators
are also still unsupported in TypeScript. The schema validates fine, so this
remains a partial usability trap on the unfinished paths.

### Default values for optional/conditional fields
When a conditional/optional field is absent, decoded value is `undefined`/`nil`/`None`.
Some formats define default values for absent fields (e.g., "if flag not set,
assume version = 1"). No `default_value` support in the schema.

### No ternary expressions
Can't write `condition ? value_a : value_b` in conditional or computed expressions.

### Zig pluggable compression codecs
`zig/runtime/codecs.zig` supports built-in `store`, `deflate`, and `gzip`, but does
not yet expose a `registerCodec` hook for custom codecs (tracked as `R10` in `TODO.md`).

## Implementation Status Across Generators

| Feature | TypeScript | Go | Rust | Python | Zig |
|---------|-----------|-----|------|--------|-----|
| Field-based discriminators (decode) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Field-based discriminators (encode) | ✅ | ❌ Throws | ❌ Throws | ✅ | ✅ |
| Inline (in-array) field-based discriminators | ❌ Throws | ❌ | ❌ | ❌ | ❌ |
| Corresponding selectors in CRC32 | ✅ | ✅ | ✅ | ✅ | ✅ |
| Inline choice in sequences | ✅ | ❌ | ✅ | ✅ | ✅ |
| Parent field references (../) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Context threading | ✅ Full | ⚠️ Partial | ✅ Full | ✅ Full | ✅ Full |
| String type aliases | ✅ | ✅ | ✅ | ✅ | ✅ |
| Pluggable compression codecs | ✅ | ✅ | ✅ | ✅ | ⚠️ Built-in only |
| Shared corpus test pass rate | 100% | 100% | 100% | 100% | 100% |

All five generators (TypeScript, Go, Rust, Python, and Zig) pass 100% of their
shared test suites and generate syntax-valid code across every example schema
in `examples/` (guarded by `examples-matrix.test.ts` and `no-todo-codegen.test.ts`).
Remaining hardening items (Zig `decode.ts` bounds/OOM safety, Zig pluggable codecs,
and TypeScript strict-`tsc` baseline tightening) are tracked in `TODO.md`.

## Known Bugs

### ~~Rust: off-by-one in parent-frame depth for `../` references from a nested child struct~~ — FIXED 2026-05-28

When a nested struct referenced a field in its containing struct via `../` *and*
that same struct also contained a nested struct of its own, the Rust generator
resolved the struct's own `../` computed fields against `child_ctx` (which has
the struct's own frame pushed on top for its children), instead of the incoming
`ctx`. The extra frame put the target one level too deep, producing
`InvalidValue("Parent field 'foo' not found at level 1")` at encode time.

Fixed in `rust.ts`: parent-reference computed fields now resolve against the
incoming `ctx` (`parentRefCtxVar`), while tracking-based selectors
(first/last/corresponding/position) continue to use `child_ctx`. Regression test:
`tests/composite/parent-reference-with-nested-struct.test.ts` (passes on all four
generators).

## Not Missing (Reasonable Design Decisions)

These were considered but are intentionally out of scope:

- **No type inheritance/generics**: Keeps the type system simple and predictable
- **No recursive self-referential types**: Extremely rare in wire formats
- **No TLV as first-class type**: Can be modeled with discriminated_union + computed length fields
