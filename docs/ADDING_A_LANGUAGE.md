# Adding a New Code-Gen Language Target — Implementation Order

> **Read this first if you've been asked to add a new language** (C, Swift,
> Kotlin, Zig, …). It encodes the order that finally worked, and *why* each step
> precedes the next. Following it avoids the two failure modes that cost us a
> full rewrite on **every** prior generator. The Zig target was the first one
> built this way start-to-finish; its live status is the appendix at the bottom.

## The two non-negotiable meta-rules (both are in CLAUDE.md)

These are not style preferences. Every generator that skipped them
(TypeScript early on, Go, Rust, Python) had to be partially or fully rewritten
weeks later. Do them on **commit 1**, before a single feature needs them.

1. **Two-pass encoding + full context threading from day one.**
   Encode emits into a buffer, never straight to the stream. A
   placeholder/patch table is part of the *runtime*, not the generator
   (`placeholderU32()` → handle; `patchU32(handle, value)` back-patches by
   offset). `parentFields`/`_root`/a context object is threaded through **every**
   recursive encode/decode call — type refs, choice/DU arms, array item
   encoders, optional encoders, nested structs — even while nothing uses it yet.
   The classes of feature that *cannot* be expressed single-pass are the common
   shapes in real protocols, not edge cases: `length_of` + `from_after_field`
   (DER/TLS/Kerberos), `position_of` to a later field (ZIP), `first/last/
   corresponding` selectors, `crc32_of` over a later range, `../` parent refs.

2. **Split the generator into multiple files from the start.**
   `go.ts` (6.6k lines) and `rust.ts` (8.6k) are single files and are miserable
   to work in. Mirror the Python/Zig module split (see "Module layout" below).

**The architecture litmus test (CLAUDE.md, mandatory):** the *first* feature
suite you make pass beyond primitives MUST include **≥1 `from_after_field`,
≥1 `position_of` to a later field, and ≥1 `../` parent reference.** If those
three don't pass early, the architecture is wrong — stop and fix the
machinery, don't pile on coverage.

### The commit-1 machinery manifest (what "two-pass + context threading" *concretely* is)

"Thread context" and "go two-pass" are easy to nod along to and easy to
under-build. Below is the **exact, enumerable** set of state and encoder/decoder
API that must exist before feature work — verified present (under different
names) in all five existing runtimes (TS/Go/Rust/Python/Zig). Every item is here
because a *later* feature can't be retrofitted onto a generator that skipped it.
Stand all of it up empty in Phase 1; most slots stay unused until the phase that
needs them.

**Encoder — two-pass core:**
- **Emit-to-buffer.** Every struct encode produces its own `bytes`; the parent
  writes that buffer in. Never write straight to a shared forward stream — you
  must be able to "encode the tail, then prepend its length."
- **Placeholder / patch-by-offset.** Reserve N zero bytes → get a handle; later
  `patch(handle, value, endianness)` overwrites by offset. Explicit API in
  Zig/Python (`placeholderU32`/`patchUint32`); inlined byte-array mutation in
  TS/Go/Rust — but the *capability* is non-negotiable.
- **Temp-encoder measure-then-splice.** Encode a not-yet-written region into a
  scratch encoder, measure its byte length, write the (often `varlength`) length,
  splice the bytes. This is a *distinct* capability from placeholder/patch and
  both are needed.

**Encoder — context state (the irreducible fields, common to all five langs):**
- `parents` — ancestor struct field **values**, for `../field`. (Resolve by
  captured **frame pointer**, never a relative level index — indices are invalid
  after the frame pops. See `POSITION_TRACKING_ARCHITECTURE.md`.)
- `arrays` — the tracked arrays of the enclosing structs, closest first: per array
  its items by type, with their offsets, for `first/last/corresponding`.
- `current_array` — the innermost array being encoded: the index of its current
  item and that item's occurrence among those of its type, for `corresponding<T>`
  (see pitfall #2).
- `deferred_patches` + `resolveDeferredPatches(encoder)` — the queue of
  position/length/crc32/sum patches resolved *after* the encode pass.
- `compression_dict` (+ an absolute base offset) — `back_reference` / DNS-label
  offsets, shared across nested encoders.
- A frame **stack** plus (Zig's insight) an append-only `all_frames` history, so
  an array loop can capture each element's frame for selector sub-field patches.

**Decoder — the root within reach of every nested decode, from commit 1:**
- `_root.a.b` means the struct the decode started with, however deep the reader
  is. A dynamic language passes `_root` into every nested decode call, seeded at
  the entry (`if root is None: root = result`). In a typed language the entry can
  be any type, so keep the values **on the decoder**, which every nested decode
  has already: the outermost struct publishes each one a path refers to
  (`generators/root-values.ts` says which), and regions inherit them.
- `seek` + `push/pop` position on the decoder, for `instances` (random access)
  and `back_reference` following.

If a slot above is missing when you reach the feature that needs it, you are in
the rewrite that this whole document exists to prevent.

## The tests-first contract (CLAUDE.md, mandatory)

- **TypeScript is the spec.** `packages/binschema/src/generators/typescript/`
  is the reference. If TS and your generator disagree on bytes, your bytes are
  wrong — verify the shape on TS *before* writing the new generator's version.
- **Never hand-compute expected bytes from your own implementation** — that
  cements bugs as ground truth. Hand-derive them from the wire format, or take
  them from the TS reference.
- **Before adding/fixing a codegen feature, ensure a `TestSuite` exercises that
  exact shape across every language.** The expensive bug class in this repo is
  "TS handles it, language X silently throws `NotImplemented` / emits `0`, nobody
  notices for two months." If no suite hits the path, the next regression lands
  silent. When you find a gap with no homogeneous/standalone coverage, *add the
  suite* (verify on TS first), then implement.
- Defer unimplemented shapes by **throwing a typed `NotImplemented`** so the
  harness records an honest per-suite skip — never emit code that miscomputes.

## Module layout (mirror `generators/zig/` and `generators/python.ts`)

```
generators/<lang>/
  index.ts        entry generate<Lang>() + per-type emit dispatch
  naming.ts       case conversion, unique vars, keyword escaping
  types.ts        field-type -> lang-type mapping, endianness, alias resolution
  context.ts      the ctx/_root threading helpers — so no emitter can forget it
  encode.ts       generateFieldEncode + string/bytes/array/typeref encode
  decode.ts       generateFieldDecode + counterparts
  computed.ts     computed fields, from_after_field, selectors, placeholder/patch
  compression.ts  back-reference / DNS-label compression
```

Runtime (`<lang>/runtime/`): `bitstream` (two-pass encoder w/ placeholder/patch,
decoder w/ zero-copy slice reads + seek/push/pop), `context` (typed
EncodeContext: parents/positions/iterations/deferred_patches/compression_dict +
`resolveDeferredPatches`), `errors` (canonical cross-lang `ErrorCode` set),
`codecs`, root re-export module.

Harness (`<lang>/test/`): Go-style **batched** — one generated file per suite
compiled into a single binary, honoring `<LANG>_TEST_FILTER` /
`<LANG>_TEST_REPORT` / `DEBUG_GENERATED`. Reuse the shared JSON corpus in
`packages/binschema/.generated/tests-json/`; the export pipeline needs no
changes. **Note:** the export step writes JSON but does not prune orphans — if
you delete a test suite, delete its stale `.generated/tests-json/**/<name>.json`
by hand or the harness keeps "failing" the ghost.

## Feature → machinery dependency matrix (the "why" behind the order)

The standard feature order is not a taste call — it falls out of which
commit-1 machinery each feature consumes. Build the machinery first (Phase 1),
then features in the order their dependencies become available. Tiers are
cumulative: a tier may also use everything below it. The right-hand column maps
to the phase that lands it.

| Tier | Machinery it needs (beyond the previous tier) | Features unlocked | Phase |
|---|---|---|---|
| **0** | *None* — a bare forward emitter would do, **but still emit-to-buffer + thread the (unused) decode root**, so the next tiers aren't a rewrite | primitives/scalars, bit fields, `bitfield` groups, `enum` aliases, `const`, `padding`/`align_to`, `field_id_delta` | 2 (enum/bitfield: 4) |
| **1** | emit-to-buffer used in earnest (nested buffers) | strings (all framings), bytes, nested struct refs, byte-aligned arrays (fixed/eof/null_terminated), `optional` | 2 |
| **2** | `parents` threading (encode) + `_root`/context param (decode) | field-referenced arrays/strings, **conditional** fields, `count_of`/`length_of` (simple sibling), `../field` parent refs, `_root.a.b` refs, bare ancestor-scope field refs | 2–3a/3b |
| **3** | placeholder/patch **and** temp-encoder measure-then-splice | `length_prefixed`/`length_prefixed_items` (per-item framing), **`from_after_field`**, `varlength` ints + varlength computed `length_of`/`count_of`, `length_of` over a struct/union target, `sum_of_sizes`/`sum_of_type_sizes`, `byte_length_prefixed` arrays, `compressed` regions, `computed_count` arrays | 3c–3d, 5 |
| **4** | tracked `arrays` + `current_array` + `deferred_patches` selector ops | `position_of`/`length_of`/`crc32_of` with `first<T>`/`last<T>`/`corresponding<T>` selectors | 3e (homogeneous), 4 (DU-flavored) |
| **5** | `discriminated_union`/`choice` runtime (tagged union) | `discriminated_union`, `choice`, `byte_budget`, DU/choice-flavored selectors, non-struct DU variants | 4 |
| **6** | `compression_dict` + absolute base offset + decode `seek` | `back_reference` / DNS-label compression, `variant_terminated`/`terminal_variants` framing | 5 |
| **7** | decode `seek`/`push`/`pop` + threaded root | `instances` (random access), streaming, array transforms (`delta`) | 5 |

**Non-obvious dependencies worth calling out (each cost real debugging once):**
- **`first<T>`/`last<T>` are NOT cheap.** Something that comes before the array can
  ask where an item starts, so the offsets are either computed *before* any byte is
  written (TS, Go, Rust) or patched in afterwards (Python, Zig). This is tier 4
  machinery, not a tier-0 "just read an index."
- **`corresponding<T>` needs occurrence captured at ENCODE time**, stamped onto
  the deferred patch — reading the aggregate count back at resolution collapses
  every referencer onto the same target (pitfall #1).
- **Decode-side root threading is real**, even though "decoders are forward-only."
  `../`, `_root.`, ancestor field refs, and `instances` all resolve through it,
  so the constructor param exists from the first struct (manifest above).
- **A homogeneous `[]T` selector is not a degenerate `choice`** — the encode-path
  value shape differs, so tier-4 features must be tested on *both* shapes
  (pitfall #4). This is why **3e (homogeneous selectors) lands before Phase 4**:
  the selector runtime is testable on plain arrays without any union.

## The phase order (and why each precedes the next)

The ordering is driven by **dependency**, not difficulty. A feature is placed
right after everything it needs to be *testable end-to-end* against the corpus.
The matrix above is the dependency justification; the phases below are the
operational sequencing (what to make pass, and the verification cadence).

### Phase 1 — Skeleton + machinery (NO features)
Runtime (bitstream w/ placeholder/patch, context, errors), the 8-file module
split as stubs **with ctx/_root already threaded**, CLI + justfile + package
wiring, and a batched harness that compiles an empty suite. Nothing is
feature-complete; the two-pass machinery simply *exists*. This is the commit
that prevents the rewrite.

### Phase 2 — Primitives, structs, strings, byte-aligned arrays
The non-forward-reference core: scalars, bit fields, nested struct refs,
strings (fixed/length-prefixed/null-terminated/field-referenced, ascii+utf8),
bytes, byte-aligned arrays (fixed/length-prefixed/field-referenced/eof). Settle
the **allocator/ownership convention** here (decode arena, zero-copy slices,
`deinit`) — it's the one axis with no analogue in GC'd targets, and retrofitting
it is painful.

### Phase 3 — Computed fields + forward references (the machinery's first users)
This is where the Phase-1 investment pays off. Order *within* the phase:
- **3a** same-struct computed fields: `length_of`/`count_of`/`position_of`/
  `crc32_of` to a sibling, plus `const` fields. Local placeholders, struct-level
  back-patch.
- **3b** cross-struct `../field` parent references. Build **pointer-stable,
  arena-allocated parent frames**; deferred patches capture the *frame pointer*
  directly so they survive the frame being popped (this is the correctness
  insight — relative level indices break after a pop; see
  `POSITION_TRACKING_ARCHITECTURE.md`). If nested structs share ONE encoder,
  offsets are absolute and need no rebasing.
- **3c** `from_after_field` (content-first: encode the tail into a temp encoder,
  measure, write a `varlength` length, splice) + `varlength` integer fields
  (DER/LEB128/EBML/VLQ). The reference only supports `from_after_field` on
  `varlength`, so fixed-width is a clean skip — do **not** invent a fixed-width
  suite; TS will reject it.
- **3d** `computed_count` arrays (no wire prefix; decode recomputes count from
  an arithmetic `count_expr` over already-decoded siblings).

**Run the architecture litmus test at the end of 3b/3c** — that's the first
point all three mandated shapes (`from_after_field`, `position_of`-to-later,
`../`) exist together.

### Phase 3e — Selectors over **homogeneous** arrays (lands before Phase 4)
**Key sequencing insight (don't repeat the mistake of deferring all of this to
Phase 4):** `first<T>`/`last<T>`/`corresponding<T>` selectors do **not** require
a discriminated_union. The TS reference matches `item.type === undefined ||
item.type === '<Filter>'`, so over a plain `[]T` every element matches and the
selector is well-defined (`first<T>` = element 0, `last<T>` = last). The
selector *runtime* (position recording + `selector_position` patches) is already
built in Phase 1, so the **homogeneous** half of selectors is verifiable now,
against existing corpus suites (`last_element_position`, `empty_array_correlation`
are plain `[]struct`). Only the `length_of`/`crc32_of` first/last selectors
lacked homogeneous coverage — add that suite (verify on TS first). The
**DU/choice-flavored** selector suites genuinely need Phase 4 and ride on top
of it.

### Phase 4 — Polymorphism: discriminated_union / choice / optional / bitfield / enum aliases
The large structural phase. Unlocks the DU/choice-flavored selector suites and
`sum_of_type_sizes` (DU-array-shaped).

### Phase 5 — The long tail
Remaining `varlength` (signed/zigzag/sleb128), compression / back-reference
(DNS labels), utf16/latin1 strings, array transforms (delta), `instances`
(random access), streaming, and the full cross-language parity sweep.

## Verification cadence per phase

- `npm test` in `packages/binschema` — confirms the TS spec is **unchanged**
  (no expected bytes were edited to match an implementation).
- `just test-<lang> <filter>` — the slice of the corpus this phase targets.
- Cross-language guard for any *new* schema shape: add the `TestSuite`, verify
  on TS, then run `just test-go/-rust/-python/-<lang>` so a single-language gap
  can't hide.
- `<LANG>_TEST_REPORT=skips|coverage` — confirm deferred suites skip for the
  *expected* reason and no suite emits fewer cases than it holds.

---

## Appendix: Zig target — live status

> Keep this section current as work lands. Date stamps optional; commit hashes
> preferred.

**Toolchain:** `zig 0.17.0-dev` (a dev build — std APIs drift; pin the version).

**Phase 1 — DONE.** Runtime (`bitstream`/`context`/`errors`/`codecs`/`binschema`),
8-file `generators/zig/` split with ctx/root threaded, CLI (`--language zig`),
justfile + package wiring, batched harness (`zig/test/run_tests.ts`, file-import
based so no per-suite type prefixing needed). Runtime unit tests green.

**Phase 2 — DONE.** Primitives, bit fields, nested struct refs, strings
(fixed/length-prefixed/null-terminated/field-referenced, ascii+utf8), bytes,
byte-aligned arrays (fixed/length-prefixed/field-referenced/eof), top-level
string/bytes/array alias entry points. Decode uses a harness arena; strings/bytes
zero-copy. Ownership convention settled (`[]const T` fields).

**Phase 3 a–d — DONE** (commits `2ab6ff7`, `fe19083`, `26b040c`, +computed_count,
docs `dc6dc59`). Same-struct computed + const (3a); cross-struct `../field` via
pointer-stable arena frames whose pointers are captured by deferred patches and
survive pop (3b); `from_after_field` content-first + `varlength` int fields (3c);
`computed_count` arrays (3d). **Architecture litmus test passes**:
`from_after_field`, `position_of`-to-a-later-field, and `../` parent ref all green.
Single shared encoder ⇒ absolute placeholder offsets ⇒ no rebasing.

**Phase 3e — DONE.** Selectors over homogeneous arrays, end-to-end in Zig.
`position_of first/last/corresponding<T>` over a plain `[]struct`
(`last_element_position`, `empty_array_correlation`) plus `length_of`/`crc32_of`
of a *selected element's sub-field* (`../chunks[first<DataChunk>].payload`),
covered by `cross-struct/homogeneous-selectors.test.ts` (2 suites). The runtime
extension that made the sub-field variants work: an append-only `all_frames`
history (`frameMark()`/`frameAt(mark)`) lets the array-encode loop capture each
element's top frame nesting-safely; `recordPosition` carries that frame, and
`selector_length`/`selector_crc32` deferred patches read the chosen element's
`subfield.length` / `subfield.range` from it. DU/choice selectors + element-size
selectors (no sub-field, `sum_of_type_sizes`) remain Phase 4 (#24).

> **Cross-language finding from the new homogeneous suites — now fixed** (a
> textbook payoff of the tests-first mandate): `homogeneous-selectors.test.ts`
> initially passed on TS/Python/Zig but **failed on Go and Rust**, exposing a
> latent bug that had hidden for months because every prior selector suite was
> DU-shaped. Two distinct root causes, both in the encode path:
> - **Go**: the sub-field walk asserted each element was `*T` (a pointer), which
>   only holds for `choice`/DU variants stored as `interface{}` pointers. A
>   homogeneous `[]T` holds values, so the assertion never matched and the
>   selector errored. Fixed by matching both `*T` and `T` (normalizing to a
>   pointer) in the reflect loop — `go.ts`.
> - **Rust**: the homogeneous-array context collector stored only each element's
>   `_encoded_size`, never its sub-fields, so `item_fields.get("payload")`
>   resolved to 0. The `choice` path populated full sub-fields and worked. Fixed
>   by snapshotting each element's sub-fields, in one place for both the choice
>   and homogeneous paths (`arrayItems` in `rust-encode.ts`).
> Both languages now pass the two homogeneous suites with no regression to the
> DU-flavored peers.

**Phase 4 — DONE** (commits `a37640a` enum, `be0b893` bitfield, `ede6faf`
optional, `c3d4614` DU+choice+byte_budget+measured length_of). enum aliases
(repr integer at the API; decode validates the variant set), bitfields
(anonymous `struct { sub: uN }`, ordered `writeBits`), optionals (`?T` + uint8
presence byte; bit-presence later added in Phase 5), choice
(peek each variant's first const field) / discriminated_union (`union(enum)` with
explicit `{field}`/`{peek}` discriminator, `when`-less arm as `else`),
`byte_budget` (decode active variant in a frame, go on behind the full budget
whatever it used — RIFF), and **measured `length_of`** of a struct/union target
(reserve u32, back-patch with the encoded byte span since unions have no `.len`).

**Phase 4 follow-on (#24) — DONE** (commits `67e6a79` named unions + first/last,
`44a7aa1` sum_of_type_sizes + sum_of_sizes, `381f7b3` corresponding<T>). See the
new pitfalls below for the three traps this phase surfaced (distinct anonymous
unions, occurrence-at-encode-time, occurrence-in-own-array).

**Phase 5 — IN PROGRESS.** Landed so far: **length_prefixed_items** (`a614b18`,
outer count + per-item byte-length framing via placeholder/patch),
**conditional fields** (`3a82850`, `?T` + `if`-guarded encode/decode, schema-aware
condition translator that unwraps optional intermediates), **signed varlength**
zigzag/SLEB128 (`deaed0c`, stored i64), **array transform `delta`** (`e07f023`,
loop-local accumulator; orthogonal to the item's wire encoding), **terminated &
framed array kinds** (`6271e45`: null_terminated, signature_terminated,
byte_length_prefixed via placeholder/patch, packed_count Thrift header),
**latin1 & utf16 string encodings** (`9532624`, new `zig/runtime/strenc.zig`
transcoding module: latin1 1:1 byte mapping, utf16 code units + endianness +
surrogate pairs), **alignment padding** (`b95fa83`, `type: "padding"` +
`align_to`: a memberless wire spacer that writes/consumes zeros to align the
byte offset; count computed from the live offset so it composes with
variable-length predecessors), **const on fixed-length strings** (`3c1cb4e`,
tag/magic shapes routed through the normal string-encode path so framing +
transcoding apply; const/computed `[]const u8` members default to `""`),
**varlength computed length_of/count_of** (`8210ec2`, the synchronous DER/LEB128
length-prefix path — value from `self.<target>.len`, written with the varlength
method; covered by a new standalone `computed/varlength-length-of` suite verified
across all five languages), **compressed wire-transform regions** (`73183ec`,
store/deflate/gzip codecs in `zig/runtime/codecs.zig` wired to
`std.compress.flate`; inner value encoded to a self-contained buffer, framed as
`[uncompressed_size][compressed_length][bytes]` — a fresh top-level pass that
composes with the outer two-pass without sharing context),
**validation-suite accounting** (`b7fd8c6`, the 12 `schema_validation_error`
suites are TS-validator negative tests the Zig generator correctly refuses; they
are now classified out of the codegen denominator rather than counted as
phantom skips), **`variant_terminated` arrays** (`92c6fa6`, read union items
until a decoded item's active variant is in `terminal_variants`; the marker is
the array's last element so encode just writes every item, decode
appends-then-breaks via a switch over the active tag), **`field_id_delta`
computed+conditional** (`204e8f6`, Thrift-style stateful field-id deltas: a
struct-scoped `u64` accumulator holds the last emitted absolute id, advanced
only inside the field's conditional guard so a dropped optional makes the next
delta jump across it), **`instances` (random access)** (`instances.ts`: after
the sequence decodes, save the cursor, seek to each instance's resolved absolute
offset, decode the typed payload, restore the cursor — eager like Go/Python, not
TS's lazy getters; the encoder never writes instance bytes so the harness
verifies these suites decode-only via `expectEqualDeep`. Positions resolve from a
literal `>=0` (absolute), literal `<0` (from EOF), a sibling field, or a dotted
path into an earlier-decoded instance; `alignment` is validated. 18/21 instance
suites land here — the other 3 are unblocked by the `_root.` work below), then
**`_root.` cross-struct decode references**: the struct the decode started with
publishes the values on the decoder (`setRootValue`, in nodes on its own stack
frame), and a nested decoder looks them up (`rootCount`). This
unblocked the 3 elf/zip instance suites). DNS label compression now lands too:
`back_reference` pointers (encode emits a pointer to a label's recorded offset
via the runtime `compression_dict`, or registers + writes a literal on first
sight; decode masks the offset, `seek`s, decodes the target, restores position),
non-struct DU variants (a union arm may be a `string`/`bytes` or a
`back_reference`, carried as `[]const u8`, not just a struct), and the
`null_terminated` + `terminal_variants` array framing (a terminal arm ends the
chain with no trailing 0 byte). All 13 DNS-compression suites generate. The
Kerberos ASN.1/DER bucket now lands too (all 7 suites): every varlength
length whose value is the byte size of a region not yet encoded — a
`from_after_field` suffix or a `length_of` over a struct/union target — is
inserted before the region once that is written (`startContent`/`insertLength` in
`zig/runtime/context.zig`, which also moves the offsets and patches recorded in
it; nested TLVs compose). Supporting pieces: varlength (DER) `byte_length_prefixed`
arrays (the same insertion), nominal Zig aliases for
bare type-reference aliases (`pub const Realm = KerberosString;` so a struct
alias resolves as a type and a method receiver), and the `offset` modifier on
`length_of`/`count_of` (e.g. an ASN.1 BIT STRING whose DER length covers a
leading unused-bits byte). Bare ancestor-scope field refs now resolve too: a
non-local `length_field`/`count_field` that names a field of the entry (root)
type — e.g. a DNS payload struct (`DnsQuery`) whose `questions` array is
`length_field: "qdcount"`, where `qdcount` lives in the outer `DnsFrame` header —
is resolved on decode through a threaded `root` pointer
(`schemaHasAncestorFieldRefs` turns it on; `siblingRef` casts the pointer to the
entry type, so only that type seeds it). This closed `dns_protocol_query`/`_response`. The
`pcf_full` PCF-font suite now lands too: a bare alias to a *primitive*
(`Uint8 -> uint8`, not to another named type) is resolved at every site
(`zigDeclaredType`, encode/decode type-ref dispatch, and the harness value
builder) by checking `zigPrimitiveType` on the resolved def. The final suite,
`optional_builtin_bit` (`presence_type: "bit"`), lands too: the presence marker
is emitted as a single bit (`writeBits(1,1)` / `readBits(1)`) instead of a byte,
and the misaligned `writeUint8`/`readUint8` runtime paths already pack the value
LSB-first exactly like the TS/Python reference — no runtime change needed. **Phase
5 is complete: every codegen suite passes.**

**Latest harness numbers:** 354/354 codegen suites generate (+12 validation-only,
not codegen targets), 833/833 cases pass, 0 codegen-skipped, 0 errored, 0 failed;
runtime unit tests 28/28; TS reference 1194/1194 (no existing bytes edited).

---

## Appendix: Pitfalls & lessons learned

> A running log of traps that cost real debugging time, so the next generator
> author (or a future revisit of this one) pays for each once. Split into
> **generator-general** (will bite any new target) and **language-specific**.
> Add to this as you hit new ones — terse, example-anchored, root-cause first.

### Generator-general (applies to the *next* language too)

1. **`corresponding<T>` occurrence must be captured at ENCODE time, not read
   back from final aggregate state.** The intuitive implementation — at patch
   resolution, ask the context "how many `T` are there" — collapses *every*
   referencer onto the same target (the last/total count), so all of them point
   at `target[0]` or `target[N]`. The Nth referencing element must correlate to
   the Nth matching target, and "which N am I" is only knowable *while encoding
   that element*. Fix: let the context keep the index and the occurrence of the
   current item, and pick the target at that moment. A deferred patch holds the picked
   item (`SelectedItem` in Zig and Python), not the path to it.

2. **Occurrence is counted in the referencer's OWN (innermost) array, not the
   target array.** This unifies same-array correlation (ZIP: local file headers
   ↔ central-directory entries live in the *same* element stream) with
   cross-array correlation (sibling arrays via `../`). If you count in the
   target array you get ZIP right and every sibling-array schema wrong (the three
   `sibling_array_cross_reference` / `inner_references_outer_array` /
   `deep_nesting_cross_reference` suites). Fix: a `current_array` that the array loop
   sets and restores. If it is the array that the selector looks into, the partner is
   the one with the same occurrence; otherwise the one with the same index. An array
   that no selector looks into still has to set it when its items hold a
   `corresponding<T>`.

3. **Deferred patches must capture a frame *pointer/handle*, not a relative
   level index.** Relative indices (`../`, `../../`) are only valid *before* the
   ancestor frame is popped; by resolution time the stack has unwound. Capture the
   pointer to a pointer-stable, arena-allocated frame at emit time so it survives
   the pop. (Already in the Phase-3b notes and `POSITION_TRACKING_ARCHITECTURE.md`
   — repeated here because it's the single highest-value correctness insight and
   the next author will be tempted to store an index.)

4. **A homogeneous `[]T` is NOT a degenerate `choice` — the encode-path value
   shape differs.** Selectors and sub-field walks that were only ever tested on
   DU/choice arrays assume the element is a tagged/boxed value (Go: `*T`
   interface pointer; Rust: a context entry carrying full sub-fields). A plain
   `[]T` holds bare values, so those assumptions silently resolve to "no match" /
   size `0`. This stayed latent for *months* because every selector suite was
   DU-shaped (see the Phase-3e cross-language finding above). Lesson: add the
   *homogeneous* variant of every polymorphic-array feature to the corpus — the
   shapes diverge in the encoder even when they look identical in the schema.

5. **What a `from_after_field` length covers is encoded like any other field.** Give
   its content one encoder and send the fields through the normal field encoder. A
   second set of rules for "a field that is being measured" (TypeScript had 400 lines
   of it) encodes each field on its own, so bit fields next to each other come out
   wrong, and it lacks whatever was added to the first set later. The length can have
   any number type and an `offset`; a condition on it concerns the length, never the
   content. Offsets that nested values record inside the content move by the size of
   the length, so either move them after or start counting there. Suites:
   `from_after_field_*`.

6. **Defer with a typed `NotImplemented` throw, never a silent miscompute.** The
   expensive bug class is a feature that emits `0`/`null` instead of throwing —
   the harness counts the suite as passing-ish and the gap hides. A throw makes
   the per-suite skip honest and greppable (`<LANG>_TEST_REPORT=skips`).

7. **A size-only encode is not a real encode — flag it, don't paper over it.**
   Generators encode a value just to learn its size (a `length_of` target, the
   offsets preceding a tracked array) and discard the bytes. At that point the
   context is not filled yet, so a `corresponding<T>` lookup legitimately finds
   nothing. If the lookup falls back to a placeholder (Rust: `0xFFFFFFFF`) in
   *every* encode, a genuinely missing target is encoded as a bogus offset instead
   of the error the reference throws (`context_error_array_index_out_of_bounds`,
   `_missing_array_context`, `_type_mismatch_corresponding`). The first fix
   attempt, making the lookup strict everywhere, failed 18 valid ZIP-style suites
   for exactly that reason. Fix: the context carries a `measuring` flag, every
   type has `encode_measuring()`, size-only call sites use it, and
   `corresponding_position` returns the placeholder only while measuring. A
   second trap in the same place: `.encode().unwrap_or_default()` on those
   size-only calls turned any failure into a size of `0` and mis-sized the ZIP end
   record without an error. Never swallow the error there.

8. **A byte-length prefix is a boundary, not a loop condition.** All five
   generators first looped `while position < start + length` on the enclosing
   decoder. An item could then read past the declared end, an `eof_terminated`
   item swallowed the rest of the message, and an item that takes no input looped
   forever on a few crafted bytes. The decoder has to enforce the boundary: enter
   a frame, fail on an item that does not move the cursor (compare byte *and* bit
   offset), and check on leaving that the frame was filled exactly. Three details
   are easy to miss. Absolute reads (instances, back-references) need the whole
   input back for their duration. A union that tries variants in turn has to
   restore the frame as well as the position. Running out of bytes *inside* a
   frame is malformed data, not `INCOMPLETE_DATA`, or a streaming caller waits
   for input that cannot help. On the encode side, measure what is actually
   written (deltas, not absolutes) and reject content that ends mid-byte. See the
   `byte_length_prefixed_*` suites.

9. **A length that doesn't fit its field has to fail, everywhere a length is
   written.** All five generators cast at the write (`as u8`, `uint8(len(x))`,
   `& 0xFF`, `@intCast`), so 300 items behind a `uint8` prefix encoded as 44 and
   every reader misparsed the rest. Compute lengths wide and route *every* one
   (prefixes, computed lengths, counts, sums, positions, back-patches) through one
   checked runtime writer, so there is a single place to get right. Apply the
   schema's `offset` before the check, in signed arithmetic: a negative result is
   an error too. A sentinel such as "no match" must be chosen for the field's own
   width, or the check rejects it. See the `length_overflow_*` suites.

10. **An item count from the input is a claim, not a size.** Go passed it straight
    to `make([]T, count)`, so six bytes could reserve gigabytes. Check it with the
    runtime (`checkItemCount`) before allocating: `generators/min-encoded-bits.ts`
    gives the least input one item can take, and more items than the remaining
    input can hold is an error. Items that may take *no* input (an empty struct, a
    conditional-only struct) have no such bound and looped for billions of
    iterations in every target, also behind a terminator that is never reached.
    For those, call `nextItem` per item: the decoder counts items that consumed
    nothing, over the whole decode rather than per array, and gives up at 65536.
    A signed count needs care too: `0..-1` is an empty loop, not an error. See the
    `untrusted_count_*` and `zero_width_*` suites.

11. **A limit on the whole decode has to survive every sub-decoder.** Compressed
    regions are decoded by a decoder of their own. A fresh one starts its counts at zero, so nesting multiplies the
    limit. Create them through the runtime (`enterRegion`) and hand the counts
    back (`leaveRegion`), and mark them as framed, so that running out of bytes is
    malformed data. Take the region's bytes with the ordinary checked slice read;
    clamping or advancing the cursor by hand skipped the bounds check in some
    targets.

12. **A declared decompressed size bounds nothing until it is checked twice.**
    Charge it to the decode's limit *before* allocating, then inflate into at most
    that much and probe for one byte more: the probe also makes the library read
    the end of the stream and its trailer. Libraries differ in what they verify.
    Zig's std hands you the gzip checksum without comparing it, Python's
    `decompressobj` returns truncated output unless you look at `eof`, and several
    accept concatenated gzip members. See `compressed_*_untrusted`.

13. **A field name is anybody's word.** If a decoder keeps each field in a local
    of the same name, a field called `result`, `len`, `decoder` or `string` hides
    the decoder's own variable, a builtin or an import. A list of reserved words
    never catches up with the generator. Give field locals a shape no other
    generated name has (Go and Rust end them in `_`), and work out imports and
    unused parameters from the emitted code, not from a guess about the schema.
    See `local_names_*`.

14. **A type may contain itself, and writing types out where they are used never
    ends then.** Every generator inlined something (type references, choice arms,
    array items) and overflowed its own stack, or, where it did not, produced
    decoders that let the input exhaust the reader's. `generators/recursion.ts`
    has `nestingTypes(schema)`: call the type's own decoder for those, and guard
    that decoder with the runtime's nesting limit, carried into regions like the
    other limits. Struct layout is a separate question: only a value held *in
    place* needs a pointer (not one in an array), and the pointer goes inside the
    optional. Do not forget the cycles without a struct (an array of itself, a
    pointer to a union that holds the pointer): where the language has no recursive
    type alias, they need a named wrapper. The harness must build the same shapes,
    and its JSON parser has to survive a value 128 levels deep. See `recursive_*`.
15. **An expression is a tree, not text to substitute names in.** Every generator
    rewrote `conditional`, `when` and `count_expr` with its own regexes, and every
    one had other rules: mixed widths that did not compile, `%` and `/` with the
    host's rounding, panics on zero, truthiness only at the top level.
    `schema/expression.ts` parses and type-checks them once. A new target lowers
    that tree: natively when `fitsFieldType` says the field type is exact, and
    otherwise through a small runtime module (`expr`) in which a value that cannot
    be evaluated (an absent field, a division by zero, a result beyond 64 bits)
    makes every comparison false. A count that cannot be evaluated is an error.
    Fields sit behind wrappers (optionals, alias structs, pointers) that differ by
    target; `expression_condition_wrapped_fields` goes through them. See
    `expression_*`.

16. **Encode a union variant with the encoder of its type, not with a second set of
    field emitters.** Rust wrote the fields of a variant inline where the union was
    encoded. That second set lagged behind the real one for months: conditional
    fields, bitfields, nested unions and several array kinds did not compile or lost
    their framing, and each was found by a user. The usual reason to inline is the
    context (`../` from a variant refers to the struct *around* the union). A union
    is not a frame: pass it the context it got, and the variant's own encoder does
    the rest. The same goes for array items and optionals: describe the value as a
    field and hand it to the one field encoder. Suites `variant_fields_*`,
    `union_parent_reference`, `inline_item_framing`.

17. **Whether a field starts at a byte boundary is a fact about the schema, not the
    struct.** Rust picked its unchecked byte-aligned reads and writes by adding up the
    bits within one struct, so whatever followed a nested struct of 3 bits, or was
    inside a struct that started mid-byte, came out wrong in release builds without
    an error. `rust-alignment.ts` works it out for all types together. A generator
    without such fast paths does not need it. Suites `unaligned_*`.

18. **A nested encoder continues in the byte its parent is in.** An encoder of its own
    for each nested value is fine, but one that starts at bit 0 and pads its last
    byte writes a layout no decoder reads as soon as the value is not a whole number
    of bytes. TypeScript, Python and Go all did this, and copying the finished bytes
    bit by bit does not repair it. Hand the partial byte over in both directions
    (`beginNested`/`endNested` in the runtimes), and only finish at the top and at
    the end of content with a byte length. The same goes for sizes: a struct that may
    end mid-byte has no size in bytes to add up (`mayEndMidByte`). Suites `unaligned_*`.
19. **An array item can be any type a field can.** Generators that listed the item
    types they knew took the rest for a struct, or for a union that the bytes tell
    apart: arrays of `optional`, `bytes`, `varlength` and named numbers did not
    compile, and Rust decoded a union selected by a field as whatever variant
    fitted first. Send items through the code that fields use, and make what is
    left over an error at generation time. Suites: `array_item_types`,
    `field_union_items_inline`, `field_union_items_named`, `numeric_alias_items`.

20. **A position field holds its value as much as an ordinary one.** A type that
    reaches itself through `instances` is recursive, for the struct layout and for
    the nesting limit. Suites: `linked_list_positions`, `circular_position_references`.

21. **"The current item" is not the one next to the field.** The first selectors were
    tested with a reference directly in the item, in a plain array of the root struct.
    One struct deeper, behind a size prefix, in a named array type or next to an array
    of the same name further in, each language picked something else, and four of them
    wrote 0 or 255 without an error. Resolve by the innermost array around the field and
    the closest array of that name, and put the lookup in the runtime, once, instead of
    in the generated code. Suites: `corresponding_in_*`, `selector_*`, `position_*` in
    `cross-struct/corresponding-depth.test.ts`.
22. **Decide per type what needs a context, not per schema.** One `../` anywhere used to
    switch tracking on for every type: maps and copies per array item, in types that
    nothing refers to. `generators/encode-context.ts` answers it for every language.
23. **An option of an array has to hold for every array kind.** `transform: "delta"`
    was tested with `length_prefixed`, `fixed` and `byte_length_prefixed`. In the other
    kinds, an early return or a shortcut for bytes skipped it somewhere in every
    generator: one side wrote differences that the other took for values, or the terminator
    was missing. Give each option one suite per kind (see `delta-array.test.ts`), and
    handle it before branching on the kind.
24. **A length on the wire is a claim to check, not only a size to skip.** Decode what
    it covers in a frame of that length, and fail unless the content fills it exactly.
    On encode, content that ends in the middle of a byte has no byte length: an error,
    never padding.
25. **A placeholder can start inside a byte**, and so can content that is encoded apart
    to measure it. A byte offset is not enough for either. Keep the bit position with a
    placeholder and patch only its own bits. Let the encoder for the content start at
    the bit the outer one is at, because the bits of a byte that is not on a boundary
    land elsewhere (`computed_inside_byte`, `from_after_field_inside_byte`). A size
    calculation joins the fields of such a run before it rounds to bytes.

26. **A reference that some path resolves is not a reference that works.** `_root.`
    lengths had suites, all of them with the reader in an instance, and TypeScript,
    Go and Rust handed the root to instances only. Test a reference from an ordinary
    field, an array item, a union variant, a recursive type and a region, with the
    same name in a struct in between. (`root-length.test.ts`)

27. **The size of a value can depend on the message around it.** A varlength
    `length_of ../body` takes one byte or two. Measuring such a value on its own gave
    a zero in Go, whose `CalculateSize()` dropped the error, and an exception in Python.
    Measure it by encoding it with a context marked as measuring, and let the error
    through. (`length-in-context.test.ts`)

28. **A back reference is only as good as its reach.** The encoder may write a pointer
    if the offset fits `offset_mask` (`offset & mask == offset`), else the value in
    full; no generator checked, so far names decoded as something else. An offset
    counts from the start of the message or, with `offset_from: current_position`,
    back from the end of the pointer. In the second case remember the latest place of
    a value and not the first, also for a plain text in a union. A value that starts
    inside a byte has no offset at all. `generators/back-reference.ts` has the
    layout; suites `back_reference_*`.

29. **Find back-reference targets by their bytes, encoded without any pointer in them.**
    The JSON or text of a value is no key: another type may write it differently. Its
    bytes as they would be written now are none either: they change with what came
    before, and each nested pointer would be encoded for its own key and for that of
    everything around it, 2^depth in all. So encode the key with the dictionary
    switched off, which also stops nested values from making keys. Record every value
    that a pointer may target (`isPointedTo`): in a union, a plain field, an array item
    or an optional, structs too.

30. **A pointer can only fall back to its target in full where the decoder can tell.**
    That is a union that peeks and has the target as a variant. In a plain field, an
    array item, or a union chosen by an earlier field, the decoder reads a pointer
    whatever is there, so with nothing to point to the encoder has to fail
    (`isRequiredPointer`). Not while it only measures: the target may be written later
    than the length, and a pointer has the same size anyway. Suites
    `back_reference_always_pointer`, `_chosen_pointer`, `_to_plain_field`,
    `_measured_pointer`.

31. **`sum_of_sizes` counts content, `length_of` a named type counts all.** An inline
    string, array or bytes counts without its prefix, terminator or per-item prefixes;
    a number its width, also a constant; an optional only its value; an absent field
    nothing; a named type or union every byte. `summedContent()` in
    `generators/length-target.ts` says what to encode for that, so do not take the
    range of the field in the output, or guess from the value. Suites `sum_of_sizes_*`.

32. **An optional can hold a type that is defined in place**, such as an array whose
    `length_field` is in the struct around it, or a choice. Code its value like any
    other field, under the name of the optional and with the containing type passed
    along: that names the enum and finds the length. Mapping only `value_type.type`
    gave types that do not exist in Go and Rust. Suites `optional_inline_*`.

33. **Take a checksum from the value, not from the output.** `crc32_of` covers what its
    target holds. The bytes the field takes in the message also have its length prefix
    or terminator, so Python and Zig wrote other checksums than the rest for a
    `length_prefixed` or `null_terminated` array; with only `fixed` and `field_referenced`
    arrays in the corpus nobody saw it. From the value it needs no patch either, also for
    `../packet.data`. A position does need the output: a path like `../head.body` leads
    through structs that are not encoded yet, and one that is absent gives where it would
    be. Suites `crc32_of_prefixed_array`, `position_of_nested_field`, `position_of_deep_field`.

34. **A writer of bits checks its value, and a signed one is a function of its own.** The
    type that holds a `bit` or `int` in memory is usually wider than the field, so
    `write_bits` has to fail on what does not fit: masking writes another number. It then
    cannot take a negative number either, so `int` needs `write_signed_bits`, and its
    counterpart that extends the sign when reading. Go, Rust and Python lacked the latter
    unnoticed, because no suite had an `int` field. Suites `signed_*`, `*_out_of_range`.

35. **Put text behind one set of runtime functions, and let those refuse.** The standard
    conversions of the languages differ in what they do with text an encoding does not
    have: replace it, take the low byte, write UTF-8 anyway, or raise an error of their
    own. The runtime therefore checks both ways: characters outside `ascii` or `latin1`,
    invalid UTF-8, unpaired surrogates, an odd number of UTF-16 bytes, text longer than a
    `fixed` string, and a zero in text that is read up to the first zero. For UTF-16 that
    zero is a whole code unit, not a byte. Suites `string_limits_*`.

36. **A limited run of the input is a frame, not a slice.** Every generator cut the bytes
    of a `byte_budget` out and gave them to a decoder of their own. An absolute position
    in the variant (an instance, a back reference like the ones in DNS RDATA) then counted
    from the start of the slice. Limit the one decoder in place (`enterFrame`), peek inside
    the frame, and go on at its end (`skipFrame`) whatever the variant left. Only a
    decompressed region has positions of its own. An instance has the same options as a
    field: the budget of its union was ignored everywhere. Suites `byte_budget_*`,
    `instance_byte_budget*`.

37. **A type name is anybody's word too** (see 13). A schema type called `Option`, `Error`
    or `BitStream` hides the type, the global or the runtime class that generated code
    uses under that name. Append a `_` to the names that are taken, in the one function
    that names types, and use that function wherever a type is declared or referred to.
    Let the harness compile the code as it was generated, in a module per suite: one
    that renames types with regular expressions cannot see this. Suites `type_names_*`.

38. **Encoding a value to measure it, and then again to write it, is 2^depth.** Every level
    doubles the work of the one below, and 60 levels never finish. Keep what the measuring
    wrote and append it (`HeldContent`). That is only right if the bytes do not depend on
    where they go. If they do (positions, back references), keep them only within a run
    that is itself a trial, and never hand them from a trial to the message: the positions
    in them are placeholders. In a trial that only needs sizes, write a length of a fixed
    width as 0 without measuring anything. Suites `nested_lengths_*`,
    `nested_positions_behind`.

39. **Padding counts from the start of the message, so a struct with padding has no size of
    its own.** Three encoders aligned to the start of the nested encoder, which is what an
    encoder's own offset gives, while every decoder counted from the message. The bytes are
    the easy half. Whatever measures such a value (a length, an item size, a position behind
    it, `calculateSize`) has to know where it will start, so measure it behind the fields
    that come before it, with lengths among those written as zeros of their width. A length
    of variable width in front has no such answer: refuse it. Suites `nested_padding*`,
    `runPaddingBehindVarlengthTests`.

40. **"It fails" is not enough: check which error it is.** The harnesses only looked for
    an error, so a Python `KeyError`, a JavaScript stack overflow and a plain
    `fmt.Errorf` all passed for a rejected message. A case that has to fail states its
    `error_code`; the harness compares it with what the language reports. The meanings:
    `INCOMPLETE_DATA` more input could help; `INVALID_VALUE` the data or the value is
    wrong, also a length that is negative or not there, a selector without a match and
    the nesting limit (a circular pointer runs into that); `SCHEMA_MISMATCH` an encoder
    lacks the struct around it that a `../` names. A signed count cast to an unsigned
    type looks like a huge one: check the sign first. Suites `untrusted_count_*`,
    `conditional_length_missing`, `root_length_own`.

41. **Start from the shared schema passes, `impliedLengths` among them.** It marks the
    field that a `length_field` or `byte_budget` names as `computed`, so that no caller
    can state a length that contradicts the data. A generator that skips it asks for the
    length, and the corpus cases do not give one. More structs have an input type of
    their own through it, also ones with `instances`: a value made to be encoded has no
    instance to give. If a language has such types, whatever holds one needs an input type
    too, unions included: Rust had one struct for both directions around a nested output
    type, which took a computed value and ignored it (`computed_inside_*`). Suites
    `implied_lengths`, `implied_byte_budget`, `implied_header_lengths`. A length that
    does stay the caller's has to be checked: `statedLength` (`src/generators/stated-length.ts`)
    gives it as a count expression over the struct that is being encoded. Check a size in
    bytes after the write, and not in a run that only measures. Suites `stated_length_*`.

### Zig-specific

- **`ArrayList.shrinkRetainingCapacity` makes the bytes behind the new end undefined**
  (`0xAA` in safe builds). A slice taken before still has its length, so all keys of
  one length looked equal. Copy first (`EncodeContext.endKey`).


7. **Anonymous `union(enum){ … }` literals at two different source sites are
   DISTINCT types** — even when structurally identical. Assigning one where the
   other is expected fails to compile. Any feature that materializes a union in
   more than one place (a DU field *and* the array-element recording that filters
   it by variant, e.g. `first<T>` over a choice array) must emit ONE shared
   **named** union type and refer to it everywhere. Fix: `collectUnionTypes` +
   `unionTypeName`; the array recorder reads each element's actual variant via a
   runtime tag switch (`unionTypeSwitchExpr`). This was the whole reason
   `67e6a79` (named unions) had to precede `first/last` over choice arrays.

8. **`BitStreamEncoder.init(allocator, bitOrder)` takes a `BitOrder`
   (`.msb_first`/`.lsb_first`), NOT an `Endianness` (`.little_endian`/
   `.big_endian`).** They're both two-valued enums describing "byte/bit order"
   and are trivially swappable by autocomplete; passing `.little_endian` is a
   compile error pointing at the *enum definition*, not the call site, which makes
   it read like a deeper problem than a one-token typo. Endianness is a *separate*
   concept threaded to `patchUintN`/`writeUintN`. Cost a confusing runtime-test
   compile error during the `sum_of_type_sizes` work.

9. **Toolchain is a dev build (`zig 0.17.0-dev`) — std APIs drift.** Pin the
   version in `build.zig.zon`/docs; treat "this std signature changed" as expected
   when revisiting after an upgrade, not a code bug.

### Operational

10. **Run the harness from the project root** (`/home/bart/Projects/binschema`),
    not from `packages/binschema`. The file-import-based harness resolves the root
    module's `binschema` dependency relative to cwd; from the wrong directory you
    get a misleading `Module not found 'zig/test/run_tests.ts'` that looks like a
    missing file rather than a cwd problem.

11. **The test-export step writes JSON but does not prune orphans.** Delete a
    suite and its stale `.generated/tests-json/**/<name>.json` lingers and keeps
    "failing" as a ghost — remove it by hand. (Also noted in the harness section.)

12. **"Generated" is not "tested" — watch `constructSkips`.** A suite can
    generate code cleanly *and* contribute zero executed cases if the harness
    can't build the test *value* for the field shape. The batched harness counts
    these as `constructSkips` (visible under `<LANG>_TEST_REPORT=coverage` as
    "N case(s) not constructible"), and the suite still shows up green-ish in the
    suite count. Concrete bite: Zig varlength fields generated encode/decode from
    Phase 3c but the harness had no varlength *value* constructor, so every
    varlength suite emitted 0 cases — the codepath compiled (Zig only
    instantiates referenced functions, so even a latent `@intCast` bug stayed
    hidden) but was never actually exercised until `deaed0c` added value
    construction. Lesson: when you add a field *type* to the generator, add its
    *value constructor* to the harness in the same change, and check the coverage
    report shows the cases emitting — a rising suite count with a flat case count
    is the tell.

13. **A harness that only compares `bytes` silently drops `bits`-only suites.**
    Some bit-level suites (`single_bit`, `three_bits`, `bit_order_*`) pin the wire
    format with a `bits` array and no `bytes`. The TS/Go/Zig harnesses pack those
    bits into expected bytes (zero-padding the final byte, honoring `bit_order`)
    via a `bitsToBytes` helper; the Rust batched harness originally had no such
    path and recorded every such case as `"no bytes and not round_trip_only"` —
    5 suites / 10 cases failing that *looked* like a generator/runtime bug but was
    purely a harness omission (the Rust generator + runtime encode/decode bits
    correctly). Fixed in `rust/tests/compile_batch.rs` by computing an
    `effective_bytes` (`bytes` if present, else `bits_to_bytes(bits, bit_order)`)
    and asserting against that. Lesson: when standing up a new language harness,
    port the `bitsToBytes` fallback alongside the `round_trip_only` fallback — a
    bit-only pin is a normal, common shape, not an edge case.

14. **A test cache does not see what a subprocess read.** `go test` caches a
    result against the files the test process opened, but the generator runs in a
    child process, so after a generator change it replayed the previous pass and
    hid a batch that no longer compiled. The `just` recipes pass `-count=1`; do the
    same for any harness that shells out to a generator.

15. **Compare decoded values exactly, and check that the corpus arrives intact.**
    A tolerance meant for `float32` applied to every number in the TS runner, so a
    decoder returning 1010 for 1000 passed. Round the *expected* value to a
    `float32` instead, treat NaN as equal to NaN, and tell the zeros apart. Then
    look at what the harness's JSON5 parser does to the special values: Rust's
    `serde_json::Value` turns NaN and both infinities into null, and several
    parsers read `-0` as the integer 0, which is why the corpus writes `-0.0`.
16. **Generate the whole corpus in one process.** The Python and Rust harnesses
    started the CLI once per suite, and Python parsed the corpus with a
    pure-Python JSON5 library, before the filter applied. Rust also built code that
    runs once with `--release`, dependencies included, in a fresh directory. A
    harness that is not written in TypeScript calls `generateCorpus`
    (`test-runner/generate-corpus.ts`) through one small script and builds
    unoptimised into a target directory it keeps: 203 s became 39 s for Rust.
17. **Join `just test-interop`.** Pinned bytes prove that languages understand each
    other; a `round_trip_only` case (a real deflate) proves only that a language
    understands itself. A harness reads another corpus from `BINSCHEMA_TESTS_DIR`,
    leaves what it encoded for those cases in `$BINSCHEMA_ENCODINGS_DIR/<language>.json`
    (`{suite: {description: bytes}}`), and only decodes a case marked `decode_only`.
    Then add it to `HARNESSES` in `test-runner/interop.ts`.
