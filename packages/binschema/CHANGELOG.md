# Changelog

## 0.9.0 (2026-12-24)

### BREAKING CHANGES

- feat(zig)!: give decoded values an arena
- fix(size)!: make calculateSize exact and conditional computed fields work
- feat(const)!: reject bytes that contradict a const, and validate consts
- fix(expressions)!: one parser and one meaning for conditional, when and count_expr
- feat(schema)!: reject unknown properties, generate the JSON Schema, count_of in TypeScript
- refactor(rust)!: encode every value with one field encoder
- feat(generators)!: give only the types that need it an encode context (C16)
- fix(go)!: CalculateSize returns an error instead of 0
- feat(errors)!: every language reports the same error code
- feat(generators)!: encoders compute the lengths that other fields name
- feat(generators)!: encoders refuse a length that contradicts the data
- feat(rust)!: input types hold only input types, at any depth
- feat!: publish on Gothab, as @serialexp/binschema

### Features

- varlength length prefixes for length_prefixed fields
- leb128_canonical varlength encoding
- generate inline discriminated-union instances
- support recursive types in every generator
- allow field_id_delta on bit fields
- encode and decode a named string as a message of its own
- model the whole Parquet file
- a position may be a _root. path in any type
- position_of can name a field inside another struct
- length_of can name a field inside another field of the struct
- check that a selector's path leads to its array

### Bug Fixes

- cap decode reservations by the items the bytes left can hold
- measure compressed and back_reference types by encoding
- fail the harness on load and generation errors
- encode inline optional primitives and instance context
- evaluate computed_count in i64
- add a measuring flag so missing corresponding targets fail encoding
- encode built-in optional fields inside union variant arms
- fix 64-bit varlength codecs and decoder bounds safety across runtimes
- eliminate silent TODO codegen stubs and add regression guard test
- fix all example schemas across all 5 generators and add matrix test
- validate schemas on generate, fix packaging exports and bun test
- fix 38 strict-tsc suites, enable runtime check, and wire CI
- fix compound conditionals and dotted/division count_expr across generators
- fix const fixed-array decode check and From<Input> literal
- harden Zig decoder casts/allocs/errdefer and Go VLQ bounds
- make every harness gate fail on hidden failures
- bound byte-length-prefixed arrays to their declared frame
- refuse lengths that do not fit their field
- bound item counts read from the input
- bound what compressed regions may expand to
- keep field names apart from generated variables
- fail to encode a length or checksum of a missing item
- check alias targets and find every endless type
- make the codec registries safe to change while in use
- type 64-bit values truthfully and check ranges
- close varlength and bit stream edge cases
- pick the right variant in every kind of union
- stage runtimes in prepack and test the installed tarball
- resolve ../ from union variants and array items
- let nested values start and end in the middle of a byte
- end fixed strings at the first zero, restore bit positions
- close the gate blind spots and what they were hiding
- only accept whole numbers for offsets, positions and sizes
- encode and annotate examples with the real bit stream
- encode what a from_after_field length covers like any other field
- refuse a conditional field that has no value
- support a named optional as the type of a field
- check and write the item lengths of length_prefixed_items
- lengths, positions and checksums that start inside a byte
- _root. lengths from anywhere in the message
- one meaning for length_of a field of a named type
- a length of a field with back references is the size it was written with
- a back reference points only to what its offset can reach
- back references find their target by its bytes
- a pointer that must be a pointer fails if it finds no target
- a length_of with an encoding counts the text in that encoding
- any named type can be a variant, and a choice can be a type
- the size of an array item is that of the place where it is
- sum_of_sizes counts the content of its targets
- selectors see the items of an array inside an optional
- a position that never gets known fails the encode
- crc32_of covers byte arrays only, wherever they are
- a target that is not written counts as nothing
- selectors lead to fields inside a struct of the item
- a number that does not fit its field is an error
- the same schema always gives the same output
- an encoder can be used again
- text that does not fit its string is an error
- an enum value that does not exist is an encode error
- a fixed length is checked when encoding
- descriptions are whole lines that cannot end their comment
- a deflate region is one whole stream and nothing else
- templates work wherever a type can be named
- a byte_budget limits the decoder in place
- a schema type may have any name
- a union needs a variant that can end
- a negative number is no length
- padding counts from the start of the message

### Performance Improvements

- omit encode context allocations on non-context Go and Python structs
- decode fragmented streams in linear time
- encode a measured field once

### Tests

- cover special values and compare decoded floats exactly
- generate the corpus once per run for Python and Rust
- replace the exported corpus in one step
- a filter that matches no suite fails the run
- every language decodes what the others encoded

### Refactoring

- remove stale duplicate JSON exporter
- size varlengths with a runtime function

### Chores

- update binschema.schema.json, GAPS.md, llms.txt and remove dead files

## 0.8.0 (2026-09-26)

### Features

- add Zig generator — phases 1 & 2 (runtime, structs, strings, arrays)
- phase 3a — same-struct computed fields + const
- phase 3b — cross-struct ../ parent references
- phase 3c — from_after_field + varlength integers
- computed_count arrays
- selectors over homogeneous arrays (length_of/crc32_of of selected sub-field)
- enum types (Phase 4a)
- bitfield fields (Phase 4b)
- optional fields (Phase 4c)
- discriminated_union + choice, byte_budget, and measured length_of
- named union types + verified first/last selectors over choice arrays
- sum_of_type_sizes and sum_of_sizes computed fields
- corresponding<T> selector with per-element occurrence capture
- length_prefixed_items array kind (Phase 5)
- conditional fields (Phase 5)
- signed varlength (zigzag / SLEB128) + harness varlength values
- array transform delta (Phase 5)
- terminated & framed array kinds (Phase 5)
- latin1 & utf16 string encodings (Phase 5)
- alignment padding field type (Phase 5)
- const on fixed-length strings (Phase 5)
- varlength computed length_of/count_of (Phase 5)
- compressed regions (store/deflate/gzip) (Phase 5)
- support variant_terminated arrays
- support field_id_delta computed+conditional fields
- instances (random-access position fields)
- _root cross-struct decode references
- DNS label compression — back_reference + non-struct DU variants
- Kerberos ASN.1/DER — recursive content-first encoding
- resolve bare ancestor-scope field refs via root pointer
- resolve bare aliases to primitives (closes pcf_full)
- bit-presence optionals (closes optional_builtin_bit)
- stamp a "generated, do not edit" banner on every vendored runtime file

### Bug Fixes

- make generated decoders pass strict browser tsc
- correct calculateSize for bytes/padding + add strict-tsc gate
- free the element slice when an array decode is truncated
- reference sanitized type names at use sites, not just declarations
- make field-type dispatch exhaustive in all five generators
- thread context through nested union variants
- preserve efficient and correct nested codecs
- cap decode reservations by the bytes left in the input

### Tests

- pin sequential length-prefixed arrays (Go length-var collision)

### Documentation

- advertise Zig as a supported generator in docs + website

### Refactoring

- fold constant runs in calculateSize output
- move __bs_* expression helpers into the runtime

### Other

- fix(go,rust): resolve sub-field selectors over homogeneous arrays
- fix(typescript,go): correct nested named-field union decode + sequential array length vars

## 0.7.0 (2026-06-01)

### Features

- error codes + streaming decoder
- add signed zigzag and SLEB128 variable-length encodings
- add packed_count array kind (Thrift collection header)
- add stateful field_id_delta computed kind
- add general delta transform slot on arrays
- add compressed-region wrapper type with pluggable codecs

### Bug Fixes

- rust optional<bytes> + From<Input> for Output; bundle pending runtime/codegen WIP
- resolve ../ parent refs against incoming context (off-by-one)
- ship the TS (and Python) runtime in the published package

### Documentation

- add Python to landing page, playground, and docs
- surface compressed regions across the docs site

## 0.6.0 (2026-05-15)

### Features

- add Python code generator, runtime, and test harness
- monomorphize templates + inline bool/bytes in variant arms
- full primitive coverage for arrays in variant arms
- inline standalone DU dispatch at field-discriminator call site
- support length_of/crc32_of with first<T>/last<T> selectors
- support _root.X length_field references for instance types
- ergonomic impls for string/bytes alias newtypes, silence noisy warnings
- align_to, signature_terminated, utf16/latin1 encodings
- instance fields (random-access lazy decode)
- root-fallback field lookup + standalone decode_X aliases
- nested from_after_field, length_of struct trial-encode, hyphen names
- thread parentFields through choice inliner; resolve type aliases
- inline DU length_of, sum_of_type_sizes, first/last selectors for length_of
- retrofit ctx threading + deferred patches for forward refs
- inline corresponding<T> resolution + cross/same array distinction
- multi-level parent refs + parent-ref position_of via ctx
- crc32_of with selectors + parent-ref crc32_of via field extents
- sum_of_sizes deferred parent-ref + inlined choice arm push
- track patch owner_encoder; resolves multi-file ZIP CRCs
- raise on corresponding<T> miss + trial_mode opt-out
- DNS back_reference (label compression) — finishes retrofit

### Bug Fixes

- correct bytes-in-variant-arm with non-uint8 length prefix
- qualify std::string::String and box self-recursive type cycles
- inline standalone DU dispatch at field-discriminator call site
- emit clean generated code (no blanket allow attrs)
- conditional expressions use .get() to short-circuit on missing parents
- resolve primitive alias chain for instance fields and type-refs
- first/last selectors with sub-field path in length_of / crc32_of

### Tests

- add variant-arm inliner regression scenarios + tests-first rule

## 0.5.0 (2026-03-06)

### Features

- add messageCodeTypeName option to ProtocolTransformOptions
- add bool, bytes, and utf16 sugar types across all generators
- bundle runtime files during Go/Rust generation

### Bug Fixes

- use MessageCode enum type for discriminator field in Frame
- add frame_type_name and message_code_type_name to Zod schema

### Documentation

- add llms.txt for BinSchema package

### Chores

- clean up uncommitted changes
- update task tracking and fix Rust codegen test assertions

## 0.4.0 (2026-03-02)

### Features

- add string const, byte_budget, and string literal conditions
- make encoder trace logging conditional via --debug flag
- add MessageCode enum generation and wire protocol transform into CLI

## 0.3.0 (2026-02-18)

### Features

- implement eof_terminated arrays and add decoder Len() method
- add validate command and improve generate error handling
- unify struct naming and add eof_terminated array support
- improve docs, examples, and playground link

### Bug Fixes

- include root README.md in npm package
- add parse-time validation for type references and discriminators
- fix broken doc links, domain references, and add 404 page

## 0.2.0 (2026-02-17)

### Features

- add example schemas, docs improvements, and JSON Schema for IDE support
- add inline discriminated union support for position fields
- add alignment padding field type
- add arithmetic expression engine
- add computed_count array kind with expression support
- add complete table type schemas and tests
- add Rust code generator
- add test harness and CLI integration
- run all tests, handle failures gracefully
- add usage examples section to HTML documentation
- add decoded_value to test cases
- strip const/computed fields from test case values
- remove signature const fields from ZIP test values
- split interfaces into Input/Output types
- extend generator with varlength, bitfield, optional, padding support
- implement discriminated unions and expand array/string support
- major improvements to Rust generator - 662 errors down to 6
- implement bitfield struct generation with sub-fields
- implement corresponding<Type> correlation and context infrastructure
- implement DNS-style back_reference compression
- add Go performance comparison infrastructure
- latest state of rust generator
- major Rust generator improvements and fix stale codegen tests

### Bug Fixes

- improve docs generator and add validation
- add varlength support in from_after_field encoding
- handle inline discriminated unions in interface generation
- fix discriminated union enum generation and type name prefixing
- handle nested arrays and string arrays inline
- resolve Input struct generation bugs and add duplicate test validation
- add choice as built-in field type and fix CI build

### Performance Improvements

- bulk reads, zero-copy strings, and fast bit ops across all runtimes

### Refactoring

- restructure to packages/ monorepo layout

### Other

- crc32_of with corresponding field access (incomplete)

