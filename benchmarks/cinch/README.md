# Handwritten Cinch DNS header

This is an experiment, not a generator. `decode` and `encode-into` operate on
exactly 12 bytes, not an entire DNS packet. The layout follows
[the benchmark schema](../schemas/dns_header.json), including all three Z bits.
The encoder checks field widths before writing to the caller's reusable buffer.

From the BinSchema root with a bootstrapped sibling Cinch checkout (tested at
`f62aebdfa` on Linux x86-64), use a fresh directory for every build:

```bash
export CINCH_ROOT="$HOME/Projects/cinch"
stage="$CINCH_ROOT/build/bootstrap/stage3"
work=$(mktemp -d "$PWD/tmp/cinch.XXXXXXXX")
cp benchmarks/cinch/dns-header.cinch "$work/"
(cd "$work" && "$stage/cinch" --interfaces "$stage/base.cpk" \
  --objects "$stage/base-objects.json" build \
  "$CINCH_ROOT"/build/bootstrap/library-runtime/*/release/libcinchruntime.a \
  dns dns-header.cinch && ./dns.exe)
```

If multiple runtime archives exist, select the one from the same bootstrap.
Exit 0 means all checks passed. Codes 1–3 identify query, response and mixed
wire vectors; 4 checks wrong buffer sizes; 5–7 check oversized opcode, Z and
rcode. Code 8 indicates a failure in 100,000 round trips cycling through every
16-bit flag combination. The loop reuses two buffers and needs no packet history.

Compiler caveats on this revision:

- Change the response fixture from `133,128` to `133,129`. A fresh Stage 3 build
  exits 2 as expected; reusing the previous output prefix returned 0 instead.
  Changing just the prefix restored the expected failure.
- The Rust Stage 4 direct native engine emitted a binary for this same source
  but it crashed with SIGSEGV. Use the full pipeline above.
