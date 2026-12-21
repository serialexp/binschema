# TODO

Active notes — known bugs we haven't fixed, roadmap items we still want to do.
Completed historical work lives in `docs/finished/COMPLETED_TODO_ITEMS.md`.

## Known bugs / paper cuts

- **`bun test` fails "Go Code Generator > generates package and imports
  correctly".** The generated Go for a one-field struct does not contain what
  the test expects (it has `package main` and imports `fmt` and the runtime).
  Seen 2026-11-12 while landing the Rust `optional`-in-union-arm fix, which
  does not touch the Go generator; not investigated. The Go harness
  (`just test-go`) could not be run on that machine (no `go` on PATH).

- **Rust: a `choice` field inside a union variant arm is NotImplemented.**
  The arm inliners (`generateUnionEnum`, both choice and discriminated_union)
  have no case for a nested `choice`, so encoding that arm returns
  `NotImplemented`. citybuilder's `FramePayload` has three such arms
  (`ClaimSpotResult.result`, `CommandResult.result`, a `command` choice); it
  encodes messages through the payload structs, so they are never hit. Needs a
  `variant_inlined_choice_*` suite first. Found 2026-11-12.

- **TS generator: choice Input types have no `type` discriminator.** Every
  `variant_inlined_*_choice` suite fails strict tsc with "Property 'type' does
  not exist on type 'AInput | BInput'" and is baselined in
  `typecheck-baseline.json` (2026-11-12 added the two
  `variant_inlined_builtin_optional_*choice` suites for the same reason).

- **Rust and Zig harnesses skip decode-error cases.** A `should_error` test
  case has no `value`; the Rust harness (`rust/tests/compile_batch.rs`) has no
  decode-must-fail path, so it drops such suites, and the Zig harness skips
  the cases. Only TS, Go and Python run them. `leb128_canonical_rejects`,
  `leb128_canonical_prefix_rejects` and `leb128_plain_overflow` are covered
  in Rust and Zig by runtime unit tests instead (`just test-runtimes`).
  Found 2026-10-26.

- **Other varint readers accept non-minimal forms.** Only `leb128_canonical`
  rejects over-long encodings. The `der` reader accepts a long form for values
  below 128 and leading zero length bytes, although DER requires the minimal
  form; `zigzag`, `leb128_signed` and `vlq` accept padding too, and the
  `zigzag`/`leb128_signed` readers still have their own 64-bit overflow
  checks rather than the shared LEB128 one. Found 2026-10-26.

- **TS encoder for a top-level `discriminated_union` type references an
  undefined `<Name>Input` type.** Strict tsc rejects the generated output for
  a named peek-discriminated union (any `length_type`, reproduced with
  `uint8` prefixes too). Baselined in `typecheck-baseline.json` as
  `varlength_prefix_peek_union`. Found 2026-10-26.

- **Doc-only paths don't read `varlength` length prefixes.**
  `schema/encoder.ts` (HTML doc example encoder) and
  `schema/annotate-wire-format.ts` still assume fixed-width
  `length_type`s for `length_prefixed` fields, and `binschema.schema.json`
  is stale (it has no `length_encoding` at all). Generators are correct.
  Found 2026-10-26.

- **Rust encoders truncate over-long length prefixes.** A `length_prefixed`
  array, string, or bytes field writes its count as `self.x.len() as u32`
  (or `as u8`/`as u16` for the narrower `length_type`s), so a longer value
  encodes a wrong count and bytes that decode as something else, with no
  error. `encode` already returns `Result`; it should refuse the value
  instead. Found 2026-10-17 from Wheat, whose wrappers now check the lengths
  themselves; the other generators were not checked.

- **Rust `compressed` decode trusts the input's sizes.** `DeflateCodec` and
  `GzipCodec` in `rust/src/codecs.rs` call `Vec::with_capacity(expected_size)`
  with a size read from the input, and `read_to_end` has no output limit, so a
  forged size or a small compression bomb can ask for gigabytes. Cap the
  reservation (as `BitStreamDecoder::capacity_hint` does for arrays) and stop
  reading past `expected_size`. Found 2026-09-26 while capping array
  reservations; the Go/Python/Zig/TS decoders were not checked.

- **TypeScript test runner `.generated/` path mismatch.** `setupRuntimeLibrary`
  in `packages/binschema/src/run-tests.ts` copies runtime files into
  `<package>/.generated/`, but `runTestSuite` in
  `packages/binschema/src/test-runner/runner.ts:128` writes generated test
  code into `process.cwd()/.generated/`. When the runner is launched from the
  repo root (the normal `npm test` / `bun run` invocation) the two
  `.generated/` directories are different and the generated test code ends up
  next to a stale copy of `bit-stream.ts` that lacks methods like
  `readBytesSlice`. Workaround: `cp packages/binschema/src/runtime/bit-stream.ts .generated/bit-stream.ts`.
  Proper fix: align both code paths to use `__dirname/../.generated` (or
  otherwise resolve from the package directory), not `process.cwd()`.

- **Go test harness can't drive bare string-type-alias roots.** `dns_label_*`
  tests fail because `Label` is `type X = string` and has no Encode/Decode
  methods. Either generate wrapper structs for string types used as
  `test_type`, or special-case string aliases in the harness.

- **Go: standalone `discriminated_union` with field-based discriminator.**
  The parent's decoder calls the DU's plain `Decode...` directly, but the
  generated DU is an interface and the caller writes `*p` which fails
  (`cannot indirect p (variable of interface type)`). Rust inlines the
  dispatch at the parent's call site (see `generateDecodeField` default
  branch in `packages/binschema/src/generators/rust.ts`); Go should do the
  same. Repro: `packages/binschema/src/tests/composite/standalone-du-field-discriminator.test.ts`.

- **TypeScript generator stack-overflows on self-recursive types.** AST
  `Expr` with a discriminated_union variant containing `lhs: Expr, rhs:
  Expr`, or a linked-list `Node` with conditional `next: Node`, both blow
  the stack during code generation. Root cause:
  `generateDecodeTypeReference` (typescript.ts:2537) inlines the
  referenced type's decoder body instead of calling its standalone
  `*Decoder` class, so the inliner re-enters the same type forever. Fix:
  when a type reference would produce a cycle (or unconditionally, for any
  non-trivial named composite reference), emit a call to the standalone
  `${typeRef}Decoder.decode*` method instead of inlining. Until this is
  fixed there's no cross-language `TestSuite` covering recursive types —
  the Rust Box-insertion fix from `BINSCHEMA_RUST_GEN_ISSUES_2.md` Issue 1
  is validated only against the rustyql wire schema (`~/Projects/db`). The
  schema validator already permits these cycles (`findCircularDependency`
  skips weak edges through DU/choice/optional/array/conditional).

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
  Not fixed, same class: `first<T>`/`last<T>` `length_of`/`crc32_of` fallbacks
  (`None => 0`), TypeScript throws there too; `From<Input> for Output` sizes use
  `unwrap_or(0)` because `From` cannot fail; and `item.encode()?` snapshots in
  `emitItemFieldInserts` still run strict.
- [x] **T6 Python decode-error cases always pass** (12 cases). The loader sets a
  missing `value` to `None`, so `encode(None)` raises and the `should_error`
  branch passes without the decoder running (`python/test/run_tests.py`).
  Verified with valid bytes marked `should_error`: still `pass: True`.
- [ ] **T7 Zig silently skips 25 cases and never compares decoded values.**
  12 encode-error and 12 decode-error cases plus `optional_builtin_bit` are
  construct-skipped (`zig/test/run_tests.ts`). Non-instance cases compare only
  re-encoded bytes. Contradicts "0 skipped" in CURRENT_TASK.md. Visible now: the
  summary prints "Not run" (24 error-expecting, 1 not constructible) and
  "Decoded value not compared" (853 cases, re-encoded bytes only). The 12
  decode-error cases are now counted as error-expecting, not construct-skipped.
  Decoded values are now compared for every emitted case (886/886, zero
  re-encode-only); the expected literal includes const and computed fields.
  Still open: the 24 error-expecting cases are not run (see T5/T8) and
  `optional_builtin_bit` is construct-skipped (`optional presence 'bit'`).
- [ ] **T8 Error kind is not checked outside TS.** Corpus `error_message` is
  read only by the TS runner; Go loads it unused; Python, Rust and Zig ignore it.
  Needs a cross-language error identity in the corpus (decision pending).
- [ ] **T9 Gates omit languages.** `just test` runs `test-ts`, `test-ts-tsc`,
  `test-go` only. Zig is not in `.github/workflows/ci.yml` at all.
- [ ] **T10 Root `bun test` is red and scans `dist/`.** `go.test.ts:156` expects
  an `"io"` import the generator no longer emits; `dist/tests/**` is collected
  (stale `dns-protocol` test). `just test-ts` is the first step of `just test`.
- [ ] **T11 Length prefixes silently wrap on encode.** A 300-element `uint8`-
  prefixed array encodes with prefix 44 and decodes 44 items, no error, in TS
  (`writeUint8` masks `& 0xFF`), Python (same) and Go (`uint8(len(...))`). Rust
  is in "Known bugs" above; Zig panics in safe builds and is undefined in
  ReleaseFast (`@intCast`). Encoders should refuse out-of-range values.
- [ ] **T12 Go preallocates from wire lengths.** `make([]T, length)` runs before
  any element is read (`go.ts` ~5166, ~5190). A 5-byte input with `uint32`
  length `0xFFFFFFFF` requests 32 GiB; under a 4 GiB address-space cap it is a
  fatal, unrecoverable `out of memory`. Rust already caps via
  `capacity_hint_sized`; apply the same bound to Go (and Zig `alloc` sites).
- [ ] **T13 Decompression has no output cap.** Go, Python, TS, Zig and Rust
  inflate fully before the declared `uncompressed_size` is checked. Go also
  preallocates `expectedSize` from the wire; Zig's codecs ignore `expected_size`.
  Bound output to the declared size in every codec.
- [ ] **T14 Float edge cases untested.** NaN is skipped in
  `primitives/floats.test.ts`. The Rust harness maps JSON `null` to ±infinity and
  takes the sign from whether the description contains "negative"; Python's
  `values_equal` uses a relative tolerance and treats any truthy value as `true`.
- [ ] **T15 No cross-language interop test** (decision pending): every harness
  checks its own encoder/decoder against pinned bytes; nothing encodes in one
  language and decodes in another.
- [ ] **T16 No recursion-depth guard in generated decoders** beyond the 128-entry
  position stack (TS/Python/Rust/Zig). Unverified: no recursive types in the
  corpus (see the TS self-recursion item under Known bugs).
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

## Rust generator: `From<Input> for Output` Shape 2 refactor

**Status: complete for the cases the test corpus currently exercises.**
Rust suite: 320/320 passing, 756/756 tests. The `via_into == decoded`
assertion in `rust/tests/compile_batch.rs` runs unconditionally for
every Input/Output-split type.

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
- `varlength` field sizes inside `position_of` sums — value-dependent.
- Array kinds beyond fixed-with-primitive-items inside `position_of`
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

## Pre-existing: calculateSize array-item encoder name bug (noticed during size-calc fold work)
For a `field_referenced` array of a primitive (`items: "uint8"`), the TS
calculateSize emits `new undefinedEncoder()` for the item — the item type isn't
resolved to a primitive size in the array branch of `generateFieldSizeCalculation`
(typescript/size-calculation.ts). Likely only latent because such schemas don't
hit a `from_after_field` calculateSize path in the test corpus. Unrelated to the
fold change; left as-is. Worth a real fix + a TestSuite that calls calculateSize
on a primitive-item array.
