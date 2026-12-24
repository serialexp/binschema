# TODO

Active notes — known bugs we haven't fixed, roadmap items we still want to do.
Completed historical work lives in `docs/finished/COMPLETED_TODO_ITEMS.md`.

## Known bugs / paper cuts

- **Positions behind something whose size is only known once encoded** are a
  generation error in TypeScript, so `data_page_offset` in the Parquet example is
  a value the writer supplies.

- **An encoder writes a supplied `byte_budget` length as it is**, also when the variant
  takes more or fewer bytes, and then no decoder reads the result. With
  `computed: { type: "length_of" }` on that field it is always right. The same goes for
  the `length_field` of a `field_referenced` array, string or bytes, in every language
  (`{ n: 3, items: [7] }` gives `03 07`). Decision for Bart: fail the encode, or let the
  generators compute such a field, which takes it out of the input types.

- **`sum_of_sizes` of an inline array or optional whose items depend on their place**
  (a back reference, or a varlength computed from `../`) is a generation error in
  every language but Zig. A field of a named type can be summed wherever it is.

- **Zig varlength `length_of` a selected item** works only for a whole item of an
  array that comes earlier. Varlength `sum_of_sizes` and `position_of`, and a
  selector with a path behind it, are refused.

- **A `length_of` in front of a field with back references, with other names written
  in between**, is an encode error in Go, Python, Rust and TypeScript if those names
  change the size. So it is if the length in between puts an `offset_from:
  current_position` pointer just out of reach. The same goes for the size of an
  array item (`sum_of_type_sizes`, `length_of ../items[first<T>]`). Zig writes the
  right length. In Rust the error also comes when a nested struct first writes such
  a name and then the length.

- **Encoders write strings and byte arrays that start in the middle of a byte, but
  no decoder reads them**: a read of a run of bytes fails there with
  `ALIGNMENT_REQUIRED` in every language. Null-terminated strings do work.

- **Rust `input.into()` leaves computed fields zero in nested values that need the
  message around them** (`length_of ../body`), counts a `position_of` in one from the
  start of its own struct instead of the message, and measures back references as if
  nothing were written before them, and padding as if they came first. A sibling varlength size that
  depends on them can be off by a byte. A value that its condition leaves out stays
  in a nested type that is the same type in the output (no computed or const fields). `encode()` computes all of them. The
  harness compares such cases by re-encoding and lists them. Belongs with the API
  decision in T5.

- **A length of a field inside another struct** (`head.name`, `../head.name`,
  `../items[first<T>].name`) whose size depends on its place (a varlength computed
  from `../` in it, or a back reference) is a generation error in Go, Python, Rust
  and TypeScript.

- **A varlength `length_of ../field` of a named type or union** works in every
  language if the field comes first. In front of it, Zig refuses at run time, and
  for a path into a field of the same struct (`head.body`) when generating.
  Rust measures such fields one by one, and arrays whose items have to be measured
  after them. It refuses a varlength in one of them that measures a later one.

- **`from_after_field` content does not know its absolute offset** in Go, Python
  and TypeScript when the length before it is a `varlength`. A position inside
  it is a generation error or refused at run time. Zig moves the positions after
  inserting the length, but refuses back references there.

- **`position_of ../head.body` when `head` may start in the middle of a byte** is a
  generation error in Go and TypeScript. So is the position of an item in an optional
  array with `presence_type: "bit"`, whose items start one bit further; the other
  languages give the byte that the item starts in.

- **Some measuring still takes 2^depth steps** for types that contain themselves: a
  varlength length in a schema with back references or varlength positions, sizes that a
  selector or a sum asks of the items of an array (varlength in them, or in the run that
  finds back references), `../head.body` paths, and fields that may start in the middle
  of a byte. The rest encodes each value once and keeps it (`HeldContent`,
  `nested-lengths.test.ts`).

- **A varlength `length_of ../body` in a header, nested 60 deep, has no suite**, since
  Zig refuses it (see above). The other four languages passed one while it was there.
  When Zig can: `nested({ ...varlength, place: "head" })`, also with `extra: region`.

- **A varlength length in front of content with padding** is a generation error, since
  how much padding there is depends on the width of that length. So are
  `sum_of_sizes` of inline content with padding, and the length of a padded field
  inside another struct (`../head.body`).

## Cross-language test integrity and robustness audit (2026-11-01)

Found by comparing what each harness (`go/test`, `rust/tests`, `python/test`,
`zig/test`, `packages/binschema/src/test-runner`) asserts against the same
exported corpus (`packages/binschema/.generated/tests-json`, 386 files, 911
cases). Work through in order; each item is one commit.

- [x] **T1 Go harness exits 0 with failing cases.** Per-case failures only
  become `t.Errorf` when `VERBOSE` is set (`go/test/runner_batch_test.go`), so
  `just test-go` is green with failures. Make any failing case fail the test
  unconditionally.
- [x] **T2 Go generator crashes on `compressed` and `back_reference`.**
  `generateFieldSizeForType` (`packages/binschema/src/generators/go.ts:2745`)
  throws for both, reached from `generateCalculateSizeMethod`. 22 DNS-compression
  and `compressed` cases fail because of it (see `just test-go '' failing-tests`).
- [x] **T3 Rust harness silently drops 17 non-validation suites (41 cases).**
  `load_test_suite` failed on them (typed model in `rust/src/test_schema.rs`) and
  the error was recorded but never reported; the summary said "Failed: 0".
  Now: load and generation errors fail the run, `tests` is normalised to
  `test_cases` at the corpus writer (`packages/binschema/src/run-tests.ts`), the
  model accepts inline `value_type` objects, and `just test-rust` propagates
  cargo's exit status (`pipefail`). Remaining case failures are T17 and T18.
- [ ] **T4 Rust never checks decoded values.** Every Rust case now compares
  `decoded` with the expected Output value (`decoded_value`, else `value`;
  computed, const and instance fields stated). The harness lists any case it
  cannot state; the Rust run reports 0 such cases. The `should_error_on_encode`
  cases are tracked under T5. Kept open until Bart closes it.
- [x] **T19 Rust generator skipped inline discriminated-union instances.** An
  instance whose `type` is an inline union is now generated like an inline union
  field: an enum named `<Parent><Instance>` (`collectInlineUnionTypes`), an Output
  field of that enum, and a decode that seeks to the instance position and picks
  the variant from the sibling discriminator. The harness states the expected
  enum value. `instance_field_union` (2) and `pcf_full` (10) now pass with value
  comparison. Also fixed on the way: the `_has_nested_instances` marker is stated
  like any other instance (it is a real `uint8` value in the corpus), and a
  primitive newtype (`Uint8 = uint8`) is formatted as `{ value: n }`.
- [ ] **T5 Rust `should_error_on_encode` always passed** (12 cases). Fixed to run
  what Rust can express (`value_supplies_computed` in `rust/tests/compile_batch.rs`):
  the 5 `context_error_*` cases now run and encoding must fail (5/5 pass). Three of
  them failed because a `corresponding<T>` lookup that found nothing was encoded as
  a `0xFFFFFFFF` placeholder. Now `EncodeContext` carries a `measuring` flag, every
  generated type has `encode_measuring()` (size-only call sites use it), and
  `corresponding_position` / the `length_of`/`crc32_of` corresponding arms error
  unless measuring. Unit tests in `rust/src/context.rs`. The other 7 cases supply a
  computed field and are listed as "not generated": 6 are compile-time errors (the
  Input type has no such field), 1 DIVERGES: `error_user_provides_nested_computed`
  sets it through a nested `HeaderOutput`, which carries the field; the encoder
  recomputes it and ignores the value, where TypeScript throws. That one needs an
  API decision (a unified struct holding Output types accepts computed values).
  The `first<T>`/`last<T>` fallbacks of the same class are fixed under T19. Not
  fixed: `From<Input> for Output` sizes use
  `unwrap_or(0)` because `From` cannot fail.
- [x] **T6 Python decode-error cases always pass** (12 cases). The loader sets a
  missing `value` to `None`, so `encode(None)` raises and the `should_error`
  branch passes without the decoder running (`python/test/run_tests.py`).
  Verified with valid bytes marked `should_error`: still `pass: True`.
- [x] **T7 Error-case coverage gaps across non-TS harnesses.**
  Every harness runs decode-error and encode-error cases. The only cases not run
  are the seven that supply a computed field, which Go, Rust and Zig values
  cannot express (each harness names or counts them). The new Zig cases caught
  `corresponding<T>` without a partner encoding a sentinel/zero instead of
  failing; unresolved deferred patches are now an encode error.
- [x] **T19 `length_of`/`crc32_of` over `first<T>`/`last<T>` with no match
  diverges.** Every language now fails the encode (`selector-no-match.test.ts`).
  The suites also found, and this fixed: TS and Go could not match
  `corresponding<T>` in an array of one item type; TS and Zig (and Go for
  `corresponding`) had no whole-item length; two selectors in one struct did not
  compile in TS; Go missed the `reflect` import; Rust wrote a position for a
  length or checksum selector inside a choice variant, and 0 for a parent
  reference it did not support there; Python could not checksum an item of an
  array that comes later. Follow-ups:
  - [x] `crc32_of` a whole selected item (no sub-field) worked in Python only. It is
    a validation error now, like that of any other struct: `crc32_of` covers byte
    arrays only.
  - [x] TS and Python tell item types apart by the item's `type` key, so an array
    of one struct that has a field called `type` never matches a selector. (C16)
  - [x] The nine new suites are baselined in `typecheck-baseline.json`, for the
    same strict-tsc errors as the existing selector suites. (C16)
- [x] **T8 Error kind is not checked outside TS.** Every case that has to fail states
  its `error_code`, one of the ten codes that all runtimes share, and each harness
  checks it. `error_message` stays a TypeScript detail. That turned up errors without
  a code in every generator, negative counts reported as INCOMPLETE_DATA (Rust), and
  a length field left out by its own condition that decoded as 0 (Go) or did not
  compile (Rust).
- [x] **T9 Gates omit languages.** `just test` now runs every language harness
  and every runtime's unit tests; Zig is in CI (via `R8`).
- [x] **T10 Root `bun test` is red and scans `dist/`.** `just test-ts` now runs
  from `packages/binschema` (where `bunfig.toml` applies) and also runs the
  corpus runner, which plain `bun test` never did. The corpus runner itself no
  longer hides failures: function tests, unloadable test files, a missing
  streaming decoder and a crash all exit non-zero, it works from any cwd, and
  stale exported suites are cleared.
- [x] **T11 Length prefixes silently wrap or trap on encode (all 5 targets).**
  Every length prefix and every computed length, count, size and position is now
  computed wide and written through one checked writer per runtime (`writeLength`
  / `write_length`, and a fallible `patch` in Zig), which fails with
  `INVALID_VALUE`. Covered by the `length_overflow_*` and `length_offset_*`
  suites. Also fixed on the way: `offset` was ignored on selector and encoded
  `length_of` targets in some generators; the "no match" marker of
  `position_of first/last` is all ones in the field's own width; a variable-size
  field before a selected array did not compile in Go and Rust; Rust `From<Input>`
  left framing out of `position_of`.
  Follow-ups:
  - [x] `field_id_delta` in a `bit` field masks a delta that does not fit.
    The schema rejected such fields; now they work, and ids that go backwards
    or outgrow the type are errors.
  - [x] TS emitted nothing for a `count_of` computed field; the other four
    implement it. Done with C13.
  - [x] Python leaves a deferred patch that never resolves as a zero. Now an encode
    error; no suite had such a zero.
  - [ ] `position_of first/last` in a `vlq` field cannot hold the "no match"
    marker, so it is an encode error there.
  - [x] The schema accepts a non-integer computed `offset`.
  - [x] Go `generateFieldSizeCalculation` ignores bit fields and padding, and
    sizes computed/const varlengths from a struct field that does not exist
    (fixed with C9).
  - [x] `length_of ../field` on a negative signed scalar wrapped to a uint64 in Go
    and Rust. It is an encode error everywhere now, and `length_of` a number of the
    same struct works in Go, Rust and Zig too. Suites `length_of_number_*`.
  - [x] A `length_of` over a latin1 or utf16 string used the UTF-8 length in Zig,
    Python and Go, and the number of characters in TypeScript. (C16)
  - [x] Six of the new suites are baselined in `typecheck-baseline.json`, for the
    same strict-tsc errors as the existing selector and parent-reference suites. (C16)
- [x] **T12 Go allocates slices directly from untrusted counts.** Every count read
  from the input now goes through a checked `CheckItemCount` before the slice is
  allocated, against a lower bound on the item's wire size shared by all five
  generators (`generators/min-encoded-bits.ts`). Items that may take no input
  share a budget of 65536 per decoder, in all five runtimes; before, a forged
  count of them looped for billions of iterations. Covered by the
  `untrusted_count_*` and `zero_width_*` suites and runtime unit tests.
  Follow-ups:
  - [x] Sub-decoders had a zero-width budget of their own; they now share the
    parent's (T13). TS arms no longer copy the rest of the input
    per item either, nor do TS instances (C3).
  - [x] Rust decoded a nested array of a kind other than `length_prefixed` or
    `fixed` as if it were fixed with length 0, and Go refused `byte_length_prefixed`
    and `null_terminated` ones (fixed, suite `inline_item_framing`).
  - [x] A negative `computed_count` traps in Zig instead of failing (fixed with
    C12).
- [x] **T13 Decompression has no output cap (all 5 runtimes).** All `compressed`
  regions of one decode share a limit on their declared output (256 MiB, set with
  `setMaxDecompressedSize`), charged before allocating. The built-in codecs stop
  at the declared size and require exactly that, the end of the stream, and for
  gzip one member with a valid checksum. Covered by `decode-limits.test.ts` and
  runtime unit tests. Also fixed on the way: T12 broke the Go batch compile, which
  a cached `go test` result hid; `byte_budget` unions past the end of the input;
  Python `byte_budget`; Rust inline unions tried each variant instead of using the
  discriminator; TS types of choice arrays.
  Follow-ups:
  - [x] A filter that matches no suite passed in the TypeScript, Go, Python and Zig
    harness, so a typo, or a suite that failed to export, looked like success.
  - [x] Bytes after the end of a raw `deflate` stream were ignored in every runtime,
    and in TypeScript also between a gzip member's data and its trailer. Now an error.
  - [x] The vendored `fflate` did not verify a stored block's length complement
    (NLEN); the other runtimes do. Patched, see the header of `fflate.js`.
  - [x] Rust inline union *instances* with a field discriminator tried each
    variant in turn. They go by the discriminator now, like a field.
  - [x] Go `length_prefixed_items` emitted only a comment for an unsupported
    primitive item type. Every item type generates now.
  - [x] Python raised a plain `ValueError`, not `BinSchemaError`, for an unknown
    enum value, and accepted one in an enum inside a struct. TypeScript and Go also
    raise their own error type now.
  - [x] No encoder but Rust's refused an enum value that the enum does not have: it
    wrote a number that every decoder rejects. An enum with all 256 values of a `uint8`
    did not compile in Zig. Suites `unknown_enum_*`, `full_enum`.
- [x] **T14 Float edge cases untested.** The corpus covers NaN, negative zero,
  subnormals and the largest finite values, also in arrays, optionals, conditionals
  and at unaligned positions. Every harness now compares decoded floats exactly:
  NaN equals NaN and the two zeros differ. The TS runner had accepted *any* number,
  integers included, within 1.5%. The exporter dropped the sign of negative zero,
  and Rust read NaN and both infinities as null.
  Follow-up:
  - [x] A finite value too large for a `float32` field encoded as infinity in TS and
    raised a plain `OverflowError` in Python. Both report `INVALID_VALUE`.
- [x] **T15 No cross-language interop test.** A case with pinned bytes is one
  already: every encoder has to write the bytes that every decoder reads. Left were
  the `round_trip_only` cases (compressed regions), where each language read only
  its own output. `just test-interop`, part of `just test`, has every language decode
  what each of the five encoders wrote. CI has a job per language and does not run it.
- [x] **T16 No recursion-depth guard in generated decoders.** Recursive types now
  generate in every language and decoders accept 128 nested values of them, a
  process-wide limit that can be changed (README, `recursive-types.test.ts`). The
  suites also found, and this fixed: TS encoders shared one compression dictionary
  between encodes, and a schema type named `Text` hid `TextEncoder`; Go's
  `CalculateSize` ignored conditions; Rust could not generate a conditional
  `compressed` field.
  Follow-ups:
  - [ ] Encoding a very deep native value is not limited and can exhaust the stack.
  - [x] A back-reference whose target is a union never compressed against a plain
    variant of that union: the dictionary keys differed. They are the bytes now.
  - [x] Rust encoding cloned subtrees when it converted Output to Input at every
    level. Output types now encode themselves.
  - [x] Rust code uses bare `Vec` and `Option`, which schema types of those names
    hide. Such a type gets a `_` behind its name now, as TypeScript did for some;
    `BitStream` was a problem in TypeScript and Python as well. Suites `type_names_*`.
- [x] **T17 Rust generator ignores inline `optional` value type config.**
  `packages/binschema/src/generators/rust.ts` (~8395–8410 encode, ~8623–8650
  decode) maps only the type of an inline `value_type` object, dropping
  endianness, length_type and kind. Fails `optional_builtin_inline_uint16`
  (endianness: got `[1,1,1,44]`, want `[1,1,44,1]`) and
  `optional_builtin_inline_string` (length prefix missing).
- [x] **T18 Rust decode loses instance/`_root` context for `zip_minimal` and
  `zip_like_format`.** Decode fails with `SCHEMA_MISMATCH` "Context missing
  required field: end_of_central_d…" / "end_record.num_f…".

## Codebase review audit (2026-12-21)

New findings beyond `T1`–`T19` above, ordered by impact.

- [x] **R1 TS & Python `readVarlengthSLEB128` corrupt 10-byte negative `i64` values.**
  Fixed exact 64-bit 10-byte sign-extension and overflow checks in TS, Python, Go, Rust, and Zig runtimes.
- [x] **R2 TS `DER` and `EBML` varlength codecs suffer 32-bit JS bitwise truncation.**
  Switched TS `DER`, `EBML`, and `ZigZag` codecs to `BigInt` (8-byte DER cap matching other runtimes) and aligned Python DER cap to 8 bytes.
- [x] **R3 Rust varlength decoder bugs (`sleb128`, `der`, `ebml`).**
  Fixed 10-byte `sleb128` shift-before-check overflow, rejected DER `0x80` indefinite length, and fixed EBML `0x00` zero-byte rejection.
- [x] **R4 Zig decoder safety (`@intCast`, untrusted `allocator.alloc`, `errdefer`) & Go `WriteVarlengthVLQ` range check.**
  Added `remainingBytes`, `checkedUsize`, `checkedIntCast` in `zig/runtime/bitstream.zig`, replaced unchecked `@intCast` across `zig/decode.ts`, `zig/union.ts`, and `zig/instances.ts`, bounded wire-length array allocations against `dec.remainingBytes()` (with capped lazy `ArrayList` fallback for 0-byte items), added `errdefer` cleanup on all `ArrayList` loops + UTF-16 null-terminated decode, and added `> 0x0FFFFFFF` range check on Go `WriteVarlengthVLQ` (plus all `go.ts` call sites).
- [x] **R5 Eliminate silent `TODO: unsupported` codegen and add a regression test.**
  Replaced silent `TODO:` emissions across Python, Rust, TypeScript, and Go generators with explicit errors or exact size-calculation logic (`generateVarlengthSizeExpr` for all encodings), and added `packages/binschema/src/tests/generators/no-todo-codegen.test.ts` (auto-run by `run-tests.ts`).
- [x] **R6 Fix all shipped `examples/*.schema.json` across every generator and add an examples × generators matrix test.**
  Fixed `examples/png.schema.json` PascalCase type names; preserved `const` on `ArrayFieldSchema`; added `monomorphizeTemplates` in TS/Go/Python/Zig generators; added `const` fixed-array support across all 5 generators (with cross-language `const-array.test.ts`); added `varlength` alias support in Python/Zig; deduplicated repeated DU variant types in TS/Go/Rust/Zig; fixed Zig compound conditionals (`||`/`&&`/`!`) and TS parent-relative computed varlength sizing; added `packages/binschema/src/tests/generators/examples-matrix.test.ts` (73 checks with syntax validation across TS/Python/Go/Zig).
- [x] **R7 CLI & packaging bugs.**
  Added `BinarySchemaSchema.safeParse` + `validateSchema` to `binschema generate` (and fixed `ConditionalFieldSchema` stripping extra properties like `computed` on `field_id_delta`); excluded `*_test.go` from `runGoGenerator` and `prepublishOnly`; exported `Codec`/`registerCodec`/`resolveCodec` from `packages/binschema/src/index.ts`; added monorepo fallback to `binschema llm`; fixed `go.test.ts` and scoped `bun test` via `packages/binschema/bunfig.toml`. (Note: `docs serve`, `generate --watch`, and CLI `--streaming` remain future enhancements.)
- [x] **R8 High-leverage TS strict-`tsc` quick wins + `typecheck-output.ts` runtime check + CI.**
  Mapped primitive keywords in `resolveTypeReference`, removed 15 emitted `process.env.DEBUG_TEST` logs, imported `BitStreamDecoder` when instances exist, emitted `<Name>Input`/`<Name>Output` aliases for standalone string/array/type aliases, enabled `_runtime/` diagnostics in `typecheck-output.ts` (baseline dropped 159 → 121 failing, +38 suites passing!), and wired `bun test`, `typecheck-output.ts`, runtime unit tests, and `test-zig` into `.github/workflows/ci.yml`.
- [x] **R9 Go & Python conditional / `computed_count` expression bugs.**
  Upgraded `convertConditionalToGo` (and Zig `translateConditional`) to handle compound `&&`/`||`, negation `!`, parentheses, and field-to-field comparisons; fixed Python `count_expr` integer division (`//`) and dotted paths (plus dotted paths in Go/Rust/Zig `count_expr`); fixed Python single-segment `.get(..., 0)` fallback; added cross-language tests in `compound-conditionals.test.ts` and `computed-count.test.ts` (all 7 suites / 14 cases pass in TS, Go, Python, and Zig).
- [x] **R10 Zig lacks pluggable codecs (`registerCodec`).**
  Replaced `CodecKind` enum in `zig/runtime/codecs.zig` with a vtable `Codec` (`ctx`, `compress_fn`, `decompress_fn`) plus thread-safe `registerCodec`/`unregisterCodec`/`resolveCodec` re-exported from `zig/runtime/binschema.zig`, with unit tests for stateless/stateful custom codecs and built-in overrides.
- [x] **R11 Hot-path allocation waste in generated Go and Python encoders.**
  Added `schemaNeedsEncodeContext` in `go.ts` and `python.ts` (plus per-method `usesChildCtx`/`usesCtx` elision in Go): flat and non-context schemas emit zero `parentFields` maps, `ExtendWithParent`, `NewEncodingContext`, `WithByteOffset` in Go and zero `_ctx` / `field_offset_stacks` / `_resolve_deferred_patches` allocations in Python, locked in by a regression test in `packages/binschema/src/generators/go.test.ts`.
- [x] **R12 Stale `binschema.schema.json`, outdated `GAPS.md`/`llms.txt`, and dead files.**
  Updated `binschema.schema.json` (and `json-schema-validation.test.ts`) with modern field types/properties (`bool`, `bytes`, `choice`, `padding`, `compressed`, `packed_count`, `transform`, `field_id_delta`, `length_encoding`, `value_type`, etc.); refreshed `GAPS.md` and `llms.txt` to reflect Zig, signed/zigzag varlengths, `packed_count`, `field_id_delta`, `compressed`, and current generator status; removed fixed bug docs (`BUG-nested-union-named-field-ts.md`, `bugs/2026-05-26-rust-codegen-three-bugs.md`), `.bak`/`.disabled` files, unused `src/runtime/readers/`, `go/debug_*.go`, and empty `benchmarks/benchmarks/`.

## Codex independent review audit (2026-12-21)

Findings from an independent read-only Codex review across all five runtimes,
all five code generators, schema/CLI/packaging, test harnesses, CI, and docs
(ordered by severity; items broadening `T7`–`T13` are also reflected above).

### High severity

- [x] **C0 Defunct Portainer deployment webhook embedded in CI.**
  Removed the dead webhook step from `.github/workflows/ci.yml` (`0a90966`).
- [x] **C1 Zig CI can pass after code generation crashes.**
  `zig/test/run_tests.ts` exits non-zero on a codegen crash, on a codegen skip,
  and when an unfiltered run emits no cases.
- [x] **C2 Byte-length-prefixed arrays can overrun their frame or infinite-loop (all 5 generators).**
  Every runtime decoder now has a bounded frame (`enterFrame` / `nextInFrame` /
  `leaveFrame`): reads stop at the declared end, a zero-width item is an error,
  and the items have to fill the frame exactly. Ten `byte_length_prefixed_*`
  suites cover it. They also turned up encoder bugs, fixed in the same commit:
  inline item types (strings, nested arrays, varlengths, bits) and `delta`
  arrays were mis-measured or did not compile in some targets.
  Follow-ups:
  - [x] Nested `byte_length_prefixed` arrays were encoded twice per level (once to
    measure) in TS, and for struct items in Go. Both encode the items once now.
  - [x] TS sub-decoders (`choice`/union arms) dropped the child's bit offset when
    control returned to the parent.
  - [x] Zig and Python fixed-width placeholders assumed a byte-aligned encoder: after
    a bit field, `patch` overwrote whole bytes at the wrong bit position.
    (`computed_inside_byte`, `parent_reference_inside_byte`)
  - [x] Rust struct items of a `byte_length_prefixed` array were measured without
    the compression context, so back-references inside them could mis-size it.
  - [x] TS instance classes did not declare their lazy fields (TS2420/TS2352), so
    every schema with `instances` failed strict `tsc`; and a string
    `description` on an instance was emitted one character per JSDoc line. A
    description with `*/` in it ended the comment.
- [x] **C3 Quadratic copying & re-decoding in TypeScript's streaming decoder.**
  The buffer grows geometrically, a retry waits for the bytes the failed read
  asked for (`BinSchemaError.needed`), and an item that keeps failing collects
  the chunks that have already arrived before it is tried again. An empty chunk
  no longer counts as the end of the stream, and `readExactly` no longer
  allocates a claimed length up front. A source that trickles one small chunk at
  a time still costs one attempt per chunk; only resumable decoders would avoid
  that.
- [x] **C4 Semantic validator accepts unresolved aliases and unconditional self-cycles.**
  Aliases and inline optional values are validated like any other element, and
  cycle detection follows everything a value always contains: aliases, fixed
  arrays, compressed values, back references and generic arguments, including
  references of a type to itself. It visits each type once; before, types that
  share parts took exponential time. Covered by
  `tests/schema/type-reference-validation.test.ts`.
  Follow-ups:
  - [x] A union or choice of which every variant leads back to it has no finite
    value either, but was still accepted.
  - [x] `Optional<T>`-style templates could not use `T` (or a generic) as the
    `value_type` of an `optional`: the validator rejected it. (`2eabda2`)
- [x] **C5 Codec registry concurrency & lifetime bugs (Zig, Go, Rust).**
  - Zig: replacing or unregistering a codec waits for the calls that use it, so
    its `ctx` can be freed afterwards. `resolveCodec`, which handed out the raw
    pointer, is replaced by `compressWith`.
  - Go: the registry is guarded by a `sync.RWMutex`; `just test-go-runtime` runs
    with `-race`.
  - Rust: a replaced codec is dropped after the registry lock is released.

### Medium severity

- [x] **C6 TypeScript varlength return typing & writer/reader domain mismatches.**
  Varlength readers and generated types say `number | bigint` (VLQ: `number`),
  `bit`/`int` fields wider than 53 bits say `bigint`, and lengths and counts are
  converted where they are used, which also fixes strings whose length is in a
  `uint64` field. Writers check the range before writing anything. `transform:
  "delta"` wraps around at the item's width in every target; before, TS threw on
  64-bit items, Zig trapped, and TS and Python decoded a wrapped value wrongly.
  Follow-up:
  - [x] The fixed-width writers of TypeScript and Python masked a value that does
    not fit (`writeUint8(300)` wrote 44), and `bit`, `int` and bitfield writers did so
    in every target. All of them fail now. `int` fields had no suite: Go, Rust and
    Python did not extend the sign when decoding.
  - [x] Text that a string field cannot hold is an error in every language, both ways:
    characters that its encoding does not have, unpaired surrogates, invalid UTF-8, an
    odd number of UTF-16 bytes, text longer than its `fixed` string, and a zero in
    `fixed` or `null_terminated` text. Suites `string_limits_*`.
- [x] **C7 Cross-runtime varlength & bitstream edge-case parity bugs.** All of
  these are fixed. Rust's `write_bits` also ignored widths outside 1..64; it
  returns a `Result` now, and Go's `WriteBits` and `WriteVarlengthEBML` an error.
  - Zig DER reader caps at 4 length octets (`zig/runtime/bitstream.zig:557`)
    while writer (`:180`) and all other runtimes handle 8. Also enforce minimal
    DER length encoding (reject non-minimal forms like `81 7F`) across Go
    (`go/runtime/bitstream.go:963`), Python (`python/runtime/bitstream.py:646`),
    Rust (`rust/src/bitstream.rs:880`), and Zig.
  - Go EBML writer accepts values $> 2^{56}-2$, corrupting the width marker
    (`go/runtime/bitstream.go:903`); Python LEB128 writer accepts $\ge 2^{64}$
    (`python/runtime/bitstream.py:351`). Validate ranges before writing.
  - Zig `view()` swallows append OOM errors and clears the pending byte
    (`zig/runtime/bitstream.zig:56`); `writeBit()` leaves `bit_offset == 8` if
    append fails so a subsequent write can trap (`:375`). Propagate errors and
    commit bit state only after append succeeds.
  - Go bit reads/writes accept widths outside `1..64` (`go/runtime/bitstream.go:239`,
    `:353`), silently discarding bits on read or appending unbounded padding on
    write. Validate `1..64` and return a typed range error.
  - Python `read_bytes_slice` and lookahead accept negative counts/offsets
    (`python/runtime/bitstream.py:559`, `:798`), rewinding the cursor or indexing
    from buffer end.
  - TypeScript `seek()` accepts `NaN` and fractional coordinates
    (`packages/binschema/src/runtime/bit-stream.ts:1076`, `:1096`). Validate
    integrality before mutating cursor state.
- [x] **C8 Zig partial-decode cleanup leaks nested child allocations.** `decode`
  returns a `Decoded(T)` that owns an arena, so a failed decode frees everything
  and a successful one can be freed at all; `decodeLeaky` uses the caller's arena.
  The Zig harness decodes with a leak-checking allocator.
- [x] **C9 `calculateSize` inaccuracies (TS & Go) and TS `calculateSize` input type.**
  The size methods are rewritten on shared width rules (`measurable-size.ts`), take
  `<Name>Input` in TS, and encode the value where its size does not follow from the
  fields alone. The TS and Go harnesses compare them with every encoded length.
  Conditional `const` and computed fields now work in all five languages, and a
  `length_of`/`crc32_of` counts a conditional target only when it is written.
  Follow-ups, found by reading the generators; none has a suite yet:
  - [x] `position_of <sibling>` and `../field` in Go were wrong with a variable-size
    field in between, or a header that does not come first. (C16)
  - [x] TS `from_after_field` content was a partial copy of the field encoder.
    All languages now send it through the normal one, with one meaning for `offset`
    and for a condition on the length.
  - [x] Go encoded `from_after_field` content without the containing type name.
  - [x] Go's position pre-pass did not count the prefix of `byte_length_prefixed`
    and `packed_count` arrays, nor the item prefixes of `length_prefixed_items`. (C16)
  - [x] Zig had no codegen for a struct with a measured varlength length and a
    parent reference, `position_of` or `crc32_of`, and misplaced those of nested
    structs without an error.
  - [x] When a condition holds but the value is missing, TS and Rust encoded nothing
    for it, which cannot be decoded, and Zig panicked. It is an encode error now,
    except in Go: a conditional field is a plain value there, so a missing one is
    its zero value and gives valid bytes. Suites `conditional_missing_*`.
  - [x] `length_of ../field` with a conditional parent field measured the value and
    ignored the condition. So did `count_of`, `crc32_of` and fields of a selected
    item, in Go, Python and TypeScript, and leaving the field out was an error in the
    last two. A struct now offers the types inside it only what it writes. Suites
    `unwritten_field_*`.
  - [x] A second `encode()` on one generated TS encoder appended to the first output.
  - [x] Generated TS names contained a timestamp and a random suffix
    (`makeUniqueComputedVar`), so the output differed on every run.
  - [x] TS varlength sizes were inline BigInt functions. They call `varlengthSize`
    of the runtime now, which needs no BigInt for a number.
- [x] **C10 Go inline instance union predicates & repeated inline-union type-switch cases.**
  - `go.ts:3254`, `:6473`: inline instance decoder parses `when` by slicing
    after `==`, turning non-`==` predicates into comments and breaking compound
    predicates. Reuse ordinary union dispatch with instance discriminator and
    context.
  - `go.ts:6785`: inline union encoder still emits duplicate type-switch cases
    when multiple discriminators map to the same payload type. Deduplicate
    encode cases while preserving every decode predicate.
  - Done: each generator has one variant dispatcher, used by every kind of
    union. That also fixed: TS instance unions always taking the fallback, Go
    named peek unions ignoring it, Go not compiling arrays of inline unions,
    Rust peeking instance unions taking the first variant that decodes, and
    Python instance unions not translating `&&`/`||`. The validator checks
    the variants and the peek of an instance union like those of a field.
    Suites: `tests/composite/union-predicates.test.ts`.
  - Follow-up: a union variant that reads `_root` or parent fields is not
    given them when the union is an array item (Go inline unions pass the
    fields of the containing type only when it is a field; bitfields never).
- [x] **C11 `const` fixed-array validation & Zig decode verification.**
  The validator checks every `const`: it must fit the field's type and have a
  fixed size. Every decoder rejects bytes that contradict one; only Rust did, and
  not for conditional fields. That also fixed: two fixed-length utf8/ascii/latin1
  strings in one struct (generated TS did not load), utf16 const strings in Python
  (written with a byte order mark) and Rust, 64-bit const arrays in TS, const text
  that needs escaping, conditional const arrays in Zig, and const arrays, strings
  and conditional consts behind a TS `from_after_field` length.
  Suites: `tests/composite/const-verification.test.ts`,
  `tests/schema/const-validation.test.ts`.
  - [x] A fixed-length string ends at its first zero in every target, as in C and as
    TypeScript did. Python and Zig dropped only the trailing zeros, and Go and Rust
    dropped every zero (`41 00 42` was "AB"). Suites `fixed_string_zero_*`.
- [x] **C12 Cross-target expression & conditional semantics divergence.**
  `schema/expression.ts` parses and type-checks `conditional`, `when` and
  `count_expr` once; the five generators lower its tree. Integers are exact up to
  ±(2^64-1), `/` truncates toward zero, and what cannot be evaluated makes a
  comparison false and a count an error. Covered by `expression_*`. Also fixed on
  the way: Python could not use an alias of a built-in type (`Level: uint16`).
  Follow-ups:
  - [x] A field that is both `conditional` and `optional` had no absence marker in
    TypeScript and Zig and did not generate in Go. Rust had `Option<Option<T>>` for
    it, which is one `Option` now. `conditional` padding was never written by
    TypeScript, always written by Go and Rust, and did not generate in Zig.
    Suites `conditional_optional*`, `conditional_padding`.
  - [x] A named optional (`Maybe: { type: "optional", … }`) as the type of a field
    did not generate in Zig, and Python needed the key to be there.
    `schema/inline-optionals.ts` puts the optional itself in its place, for every
    generator. Suites `named_optional_*`.
- [x] **C13 Zod `ConditionalFieldSchema` bypass & `binschema.schema.json` parity.**
  Every object in the Zod schema is strict: a property that a type does not have
  is an error, and `conditional` is a property of every field schema instead of a
  union arm that accepts anything. The CLI names what is wrong instead of printing
  "Invalid input" (`schema/schema-issues.ts`). `binschema.schema.json` is generated
  (`just json-schema`); a test compares it, and shared fixtures go through both.
  `notes` is allowed on every type, field and element, and shows up in the docs.
  `count_of` works in TypeScript and is validated; suites `count_of_*`. Fixed on
  the way: `count_of` of an array alias (Go, Rust), of a conditional array that is
  not written (Python), and of a parent's array of numbers or strings (Rust).
  Follow-ups:
  - [x] Rust encoded the fields of a union or choice variant with a second,
    weaker set of emitters. A variant is now encoded by the encoder of its type
    (`generators/rust-encode.ts`); suites `variant_fields_*`. They also found, and
    this fixed: `../` from a variant or an array item looked at the wrong struct in
    TypeScript, Go and Python, and `corresponding<T>` between two arrays had no
    positions in TypeScript and Go. Rust fields after or inside something that ends
    in the middle of a byte were written as if they were aligned.
    Follow-ups, none of which has a suite yet:
    - [x] A named type that is a `choice` worked only in TypeScript, and then not
      every named type worked as a variant of a union. Suites in
      `composite/value-type-variants.test.ts`.
    - [x] Go encoded arrays whose items use a selector separately. (C16)
    - [x] The offset of a back reference in a `length_prefixed_items` array left
      out the item's length prefix in TypeScript, and the positions of the items
      left it out in every language. (C16)
    - [x] Selectors look for the closest array of that name and ignore the number of
      `../`s before it: `../../items` worked where only `../items` exists. The
      validator now rejects a path that is wrong wherever the type is used.
    - [x] `sum_of_sizes` counts the content of its targets in every language: strings,
      bytes and arrays without prefix or terminator, numbers their width, a named
      type all its bytes, and what is absent nothing.
    - [x] The length of a struct field (`length_of`) was measured by encoding it, at
      every level: 2^depth for nested ones, in TypeScript, Go, Python and Rust. Such a
      field is encoded once and kept. What is left is listed at the top.
    - [x] Back references: an offset that does not fit `offset_mask` was cut off
      silently, and the encoders ignored `offset_from: current_position`. Suites
      `back_reference_*`.
    - [x] `position_of` in a nested struct counted from the start of the message in
      Rust, and from the start of the struct in TypeScript. (C16)
    - [x] A Rust alias of an array of an inline `choice` got no enum for it. (C16)
    - [x] Only TypeScript checked the length of a `fixed` array or `bytes` on encode;
      Python and Zig padded or cut off `bytes`. All targets refuse it now. A field of
      a named `bytes` type was skipped by the TypeScript decoder. Suites
      `fixed_length_mismatch`, `bytes_named_field`.
  - [x] A `../` target that is conditional: a nested `count_of`/`length_of`
    did not know whether the parent writes it. (C9, `unwritten_field_*`)
  - [x] The generated TypeScript of `count_of` with `../` does not pass strict
    `tsc`, like the other parent references in `typecheck-baseline.json`. (C16)
  - [x] `makeUniqueComputedVar` put the time and a random string into the
    generated TypeScript, so its output differed on every run. The example data in
    the HTML documentation left out conditional fields at random; it has them all now.
- [x] **C14 Clean `npm pack` tarball omits bundled runtimes.**
  `scripts/package-files.ts` stages the runtimes in `prepack` and removes them
  in `postpack`; `src/cli/runtime-sources.ts` is the one list of what belongs to
  each runtime. In the repository the CLI always uses the sources, never a
  staged copy. `just test-package` (also in CI) installs both tarballs outside
  the repository and compares what they generate with the repository's output.
  It found that `dist/runtime/fflate.js` was never built, so importing the
  published `binschema` failed. `zod-metadata-extractor` now publishes only
  `dist`.

### Low severity, performance & coverage

- [x] **C15 Test/CI gate blind spots.** The `tsc` gate fails on what it cannot load or
  place and compares the diagnostics per suite and code. The stub check looks for
  any emitted comment that admits a gap, and Python raises instead of emitting
  `pass`. Every example schema has a suite, so all five harnesses compile and run
  it. Two blind spots that were not on the list: a suite exported under a name that
  does not end in `TestSuite` never ran (17 of them; it is an error now), and
  `error_message` of a suite that expects a schema error was not compared.
  Found that way, and fixed:
  - The DNS and MIDI examples wrote a length twice, and the sensornet example
    listed wrong bytes. `length_field` with a kind that ignores it is now a
    validation error.
  - Fields of a named number type (`Count: { type: "uint8" }`) did not work as
    lengths in Go and Rust. There they now have the type of the number itself.
  - Go and Rust did not compile arrays of `bytes` and `optional`, nor Go those of
    `varlength`.
  - Rust decoded an array of inline unions selected by a field as whatever variant
    fitted first; Rust and Go could not decode one of a named union.
  - Rust did not compile a type that contains itself through a position field.
- [x] **C16 Per-type context elision & Python $O(n^2)$ `corresponding<T>` lookup.**
  One analysis (`generators/encode-context.ts`) tells which types need a context
  and which arrays and fields something refers to; all other types are encoded
  without one, and only those arrays and fields are recorded. Items are indexed by
  type and occurrence. Every `position_of` counts from the start of the message, and
  a selector looks in the closest enclosing struct with an array of that name. Suites:
  `corresponding_*` in `cross-struct/corresponding-depth.test.ts`.
  Also fixed: big-endian `choice` tags of 16 and 32 bits were read as little-endian
  in TypeScript, `sum_of_type_sizes` skipped items with a field called `type` there,
  and the generated TypeScript of every suite now passes strict `tsc`.
- [x] **C17 Small runtime bugs & hot-loop allocations.** All fixed. Also found on the
  way: TypeScript dropped a byte order mark at the start of UTF-8 text, `openFile`
  returned a reader that could not read, and `seekableDecoderFromFile` never closed
  its file.
  - Node file helpers can leak an FD if `fstatSync` throws before reader
    ownership (`packages/binschema/src/runtime/node-file.ts:20-21`, `:55-56`).
  - TypeScript allocates an `ArrayBuffer` + `DataView` on every float write and
    unaligned float read (`packages/binschema/src/runtime/bit-stream.ts:224`,
    `:237`, `:828`, `:849`); reuse a single 8-byte scratch view per
    encoder/decoder.
  - Python `finish_bits()` misses byte-aligned `write_uint8()` writes because
    that path never increments the bit counter (`python/runtime/bitstream.py:269`,
    `:481`).
  - Zig (`zig/runtime/bitstream.zig:673`) and Python
    (`python/runtime/bitstream.py:756`) `push/pop` position save only byte
    offset, losing sub-byte bit offset.
  - Generated TypeScript decodes ASCII/Latin-1/UTF-16 strings with
    `String.fromCharCode(...bytes)` (`generators/typescript/string-support.ts`),
    which overflows the call stack for strings of a few hundred kilobytes.

## Rust generator: `From<Input> for Output` Shape 2 refactor

**Status: complete for the cases the test corpus currently exercises.**
Rust suite: 320/320 passing, 756/756 tests. The `via_into == decoded`
assertion in `rust/tests/compile_batch.rs` runs for every Input/Output-split
type, except when a nested value has a computed field that needs the message.

What `generateComputeComputedValue` (in
`packages/binschema/src/generators/rust.ts`) now populates from Input
data when constructing Output via `.into()`:

- `length_of` with simple `target` — primitive `.len()` for strings,
  array `.len()`, composite `encode().map(|b| b.len()).unwrap_or(0)`.
- `length_of` with `from_after_field` — delegates to a generated
  `_post_<fieldName>_bytes(&self)` helper on the Input impl. The
  helper reuses the full encode pipeline (const/computed/conditional
  field encoders, arrays of every kind, recursive `from_after_field`),
  so the From path stays a one-line read.
- `count_of` — `target.len()`.
- `crc32_of` — `binschema_runtime::crc32(&path)` (uint8 array) or
  composite via `encode().map(...).unwrap_or(0)`.
- `position_of` — sum of byte sizes of preceding fields. Static for
  primitives/const/computed/fixed-array-of-primitives; dynamic for
  strings (`.len()` / `.chars().count()`) and composites
  (`.encode().map(|b| b.len()).unwrap_or(0)`).

Array-of-choice / array-of-discriminated_union fields whose variant
payloads have an Input/Output split now emit a per-variant refresh in
`generateArrayVariantRefresh` — each `Variant(p)` is replaced with
`Variant(<Payload>Output::from(<Payload>Input::from(p)))` so the
payload's computed fields are recomputed instead of inheriting the
test constructor's placeholder zeros.

Cases the helper still returns null for (will surface as failures
when a test schema uses them):

- `sum_of_type_sizes`, `sum_of_sizes` — require parent context.
- Parent refs (`../foo`), selectors (`first<T>`, `last<T>`,
  `corresponding<T>`) — require runtime context.
- `optional<choice>` and direct (non-array) choice/DU fields with
  split variants — same refresh story as the array case above; the
  refresher only handles arrays today.
- `varlength` and conditional field sizes inside `position_of` sums.
- Arrays of composite items, and terminated arrays, inside `position_of`
  sums — would need to encode the field to measure.

The encode pipeline is unchanged; encode still does the compute work
inline. Pure cleanup follow-up: refactor encode to call the shared
compute helper / `_post_<field>_bytes` helper where applicable, so
the compute logic has one source of truth.

## Codegen quality-of-life (TypeScript generator)

- Extract inline anonymous types to named interfaces.
- Add input validation for bitfields.
- Add `const` enums for well-known discriminator values.
- Generate helper type guards.
- Add encode/decode convenience wrappers.
- Add `toJSON()` methods for pretty printing.
- Add test that validates generated TypeScript compiles without errors.
- Add test that validates no `any` types in public API (except stream).
- Add test that validates all public interfaces have JSDoc.
- Add snapshot test for generated code structure.

## Schema migration

- Merge IoT protocol schema files into a single unified schema (follow
  `dns.schema.json` pattern).
- Audit remaining protocol schemas for the same split-file pattern and
  consolidate where it applies.

## Schema documentation system

- Phase 1 (metadata): add `.meta()` to bit-level (bit, bitfield),
  composite (array, string, optional, discriminated_union, pointer), and
  special (conditional, type-reference) types.
- Phase 2 (extractor): handle arrays, optional/nullable, recursive
  schemas.
- Phase 3 (HTML): search/filter (optional, future).
- Phase 5 (docs/examples): document metadata format and conventions,
  document the generic extractor, provide an example schema documentation
  pass, link the type reference from the main README.

## Streaming support (analysis: `docs/STREAMING_ANALYSIS.md`)

Phase 1 (`length_prefixed_items` array kind) is shipped — the wire-format
tests live in `tests/streaming/greedy-buffering.test.ts` and the kind is
exercised across the corpus. Remaining phases:

### Phase 2: error codes for cross-language parity — DONE (all languages)

- `BinSchemaError` class with `.code`, `.position`, `.context` lives in
  `src/runtime/errors.ts` and is re-exported from the package root.
- TS `BitStreamEncoder` / `BitStreamDecoder` / `SeekableBitStreamDecoder`
  throw `BinSchemaError` at every former `throw new Error` site (28 sites).
- Code set: `INCOMPLETE_DATA`, `INVALID_VALUE`, `INVALID_ENCODING`,
  `INVALID_UTF8`, `INVALID_VARIANT`, `ALIGNMENT_REQUIRED`, `OUT_OF_BOUNDS`,
  `STACK_OVERFLOW`, `SCHEMA_MISMATCH`, `CIRCULAR_REFERENCE`.
- Coverage in `src/tests/runtime/error-codes.test.ts` (31 assertions
  across all currently-thrown codes + happy-path sanity).
- Cross-language parity — DONE:
  - **Go**: `go/runtime/errors.go` defines all 10 `Error*` constants and a
    struct-based `BinSchemaError` with `Code`/`Message`/`Position`/`Context`.
    `bitstream.go` raises `NewError(...)` / `NewErrorAt(...)` /
    `NewErrorf(...)` with the appropriate code at every former
    `fmt.Errorf` / `errors.New` site (14 sites migrated). The legacy
    `LastErrorCode *string` sentinel is removed.
  - **Rust**: `rust/src/lib.rs` exposes the 10 codes via `error_code::*`
    constants and a `BinSchemaError::code()` accessor mapping each variant
    to its canonical string. New variants `InvalidEncoding`,
    `AlignmentRequired`, `OutOfBounds`, `StackOverflow`,
    `CircularReference` added; `InvalidVariant` widened from `u64` to
    `String` so codegen can format arbitrary discriminator debug values.
  - **Python**: `python/runtime/errors.py` defines `ErrorCode` constants
    and `BinSchemaError(Exception)` with `code`/`position`/`context` slots.
    `bitstream.py` raises `BinSchemaError(ErrorCode.X, ...)` at every
    former `raise ValueError/RuntimeError` site (28 sites migrated).
- Codegen-emitted errors — DONE:
  - **TS** (`src/generators/typescript.ts`, `string-support.ts`,
    `computed-fields.ts`, `size-calculation.ts`): unknown discriminator
    sites now throw `new BinSchemaError(ErrorCode.INVALID_VARIANT, ...)`;
    UTF-8 decode wraps `TextDecoder({fatal:true})` in a try/catch that
    re-throws as `BinSchemaError(ErrorCode.INVALID_UTF8, ...)`.
  - **Go** (`src/generators/go.ts`): all 7 `fmt.Errorf("unknown
    discriminator..." )` codegen sites now emit
    `runtime.NewErrorf(runtime.ErrorInvalidVariant, ...)`.
  - **Rust** (`src/generators/rust.ts`): unknown-discriminator sites that
    were emitting `BinSchemaError::NotImplemented(...)` or
    `InvalidVariant(u64)` now uniformly emit
    `BinSchemaError::InvalidVariant(format!(...))`.
  - **Python** (`src/generators/python.ts`): unknown-discriminator /
    unknown-variant sites raise `BinSchemaError(ErrorCode.INVALID_VARIANT,
    ...)`; a `_decode_text(...)` runtime helper wraps `bytes.decode(...)`
    and re-raises `UnicodeDecodeError` as
    `BinSchemaError(ErrorCode.INVALID_UTF8, ...)`. All 12 string-decode
    sites in codegen route through it.
- Validation: TS 1135/1135, Go 771/771, Python 794/794, Rust 756/756 all
  passing after the migration. New TS suite
  `src/tests/generators/codegen-error-codes.test.ts` confirms generated
  TS decoders throw `BinSchemaError` with `INVALID_VARIANT` /
  `INVALID_UTF8` codes end-to-end.

### Phase 3: streaming layer — DONE (TS runtime)

- `src/runtime/stream-decoder.ts` exports `readExactly`, `decodeArrayStream`
  (length_prefixed_items mode), `decodeArrayGreedy` (standard length_prefixed
  retry-on-INCOMPLETE_DATA mode), plus shared option types. Internal
  `StreamingBuffer` owns the accumulating byte buffer and exposes
  `pullChunk`/`consume`/`ensure`.
- Mechanism: greedy mode catches `BinSchemaError(INCOMPLETE_DATA)`, refills
  from the reader, and retries from a saved buffer position. Other
  BinSchemaError codes are fatal and propagate (with per-item context).
- 19 scenarios covered in `src/tests/streaming/stream-decoder.test.ts`:
  - Item split across two chunks
  - One-byte chunks (worst case)
  - Large chunks (whole array in one)
  - Partial item at chunk boundary
  - Variable-length items (strings inside structs)
  - Empty array
  - Literal arrayLength (no prefix consumed)
  - length_prefixed_items chunked + 1-byte chunks + empty
  - readExactly across chunks / EOF / n=0
  - Network error propagates with original message
  - Truncated stream throws INCOMPLETE_DATA with item context
  - Fatal decode error (INVALID_ENCODING) does NOT trigger retry
  - Slow-consumer backpressure (reader not over-pulled)
  - Options validation (rejects both/neither arrayLength source)
- `run-tests.ts` now awaits async function-test results.
- The original spec file `chunked-network.test.ts.disabled` was left in
  place as input for Phase 4 (schema-driven streaming codegen). It expects
  `chunkSizes` on TestCase and references symbols that the codegen will
  emit (`decodeArrayStream`/`decodeUint32ArrayStream`/etc.).

### Phase 4: streaming codegen — DONE (TS)

- `generate_streaming: true` option on `GenerateTypeScriptOptions`.
- Stream-eligible types are detected automatically: a top-level struct
  whose `sequence` is exactly one `length_prefixed` or `length_prefixed_items`
  array. For each, the generator emits `decode{TypeName}Stream(reader)`
  alongside the existing synchronous `{TypeName}Decoder` class. The same
  function name is used for both array kinds — the underlying primitive
  (`decodeArrayGreedy` vs `decodeArrayStream`) differs but the caller-facing
  async generator shape is identical.
- Detection + emission live in
  `packages/binschema/src/generators/typescript/streaming-codegen.ts`.
  Item decode strategies: primitives inline a `d.read*()` call; named
  user-defined structs slice the outer buffer at `d.bytes.subarray(d.position)`
  and instantiate the existing per-item Decoder class, then advance the
  outer decoder by `inner.position`.
- The test runner (`packages/binschema/src/test-runner/runner.ts`) now
  auto-enables `generate_streaming` for any suite whose test cases set
  `chunkSizes`, and extracts items from the single-array-field wrapper
  struct before comparing against the streaming yield. Coverage:
  `tests/streaming/streaming-codegen.test.ts` (3 suites, 18 assertions
  spanning primitive greedy, named-struct greedy, and per-item framing).
- Worked example: `packages/binschema/src/examples/streaming-decode.ts` —
  builds a schema in-memory, generates streaming code, exercises four
  patterns (single chunk, 1-byte chunks, length_prefixed_items, network and
  decode errors).

### Phase 5: docs & examples — DONE (TS)

- README streaming section: when-to-use, mechanism, error-code table,
  greedy vs per-item-frame trade-off.
- CLAUDE.md streaming section: codegen knob, runtime entry points, test
  runner integration via `chunkSizes`.
- `packages/binschema/src/examples/streaming-decode.ts` covers the four
  spec'd example shapes (chunked playback, greedy streaming, per-item
  framing, error handling).

### Phase 6 (future): cross-language streaming codegen

- Go: streaming codegen + runtime support for `io.Reader`-style inputs.
- Rust: streaming codegen + runtime support for `AsyncRead` / `Stream`.
- Python: streaming codegen + runtime support for async iterators.

### Streaming integration / cross-language

- Real `ReadableStream` from `fetch()`, WebSocket streams, Node file
  streams.
- Various chunk sizes (1 byte, 64KB, random).
- Edge cases: empty / single-item / very large (> 1MB) arrays,
  uint16/uint32 length limits, network errors at every boundary, decode
  errors at every position.
- Perf: batch vs streaming overhead (< 10% acceptable), memory usage on
  large arrays (no unbounded buffering), backpressure (slow consumer
  doesn't OOM).
- Cross-language: document error codes in a shared spec; TS encode → Go
  decode interop; Go-specific `io.Reader` optimization.

## Type system extensions

- First-class enum support.
- Tagged unions beyond the current discriminated_union shape.
- Alignment / padding.
- More computed field types beyond `length_of`, `crc32_of`, `position_of`,
  `count_of`, `sum_of_sizes`, `sum_of_type_sizes`.

## Performance

- Standing benchmark suite for encoder/decoder (we have ad-hoc numbers on
  the website; need something checked in that runs on demand).
- Pre-allocated buffer sizes where the shape is statically knowable.
- Profile bit operations on the hot paths.

## Documentation

- Visual schema documentation: byte/bit layouts, embedded examples and
  test cases.

## Milestones

- [x] Computed fields (length_of, crc32_of, position_of)
- [x] Array selectors (first, last, corresponding)
- [x] Context threading
- [x] Cross-struct references for ZIP support
- [x] TypeScript reference implementation (1060+ tests passing)
- [x] Go generator (762/762 passing, full feature parity)
- [x] Python generator (785/785 passing, full feature parity)
- [ ] Rust generator out of experimental
- [ ] Standing performance benchmarks
- [ ] Streaming support
- [ ] Complete documentation pass
