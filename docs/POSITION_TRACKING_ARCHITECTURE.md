# References to values elsewhere in the message

A computed field can take its value from something outside its own struct: a field of
a struct around it (`../header_len`), or an item of an array that a selector picks
(`../blocks[first<Block>]`). This document says what those paths mean and how the
generated encoders look them up. Decoders have nothing to do with it: they read the
number that is on the wire.

## What a path means

These rules are the same in every target language.

- **`position_of` can have a path**: `../head.body`, or `head.body` for a field of the
  same struct. The struct that has the first name in it (`positionedPaths()`) tells
  where that leads. In a struct that is absent, that is where the struct would be.
- **`position_of` counts from the start of the message**, also in a nested struct, for
  a sibling field, for `../field` and for a selected item.
- **An item starts after its own framing.** In an array with a size prefix per item
  (`length_prefixed_items`), the position of an item is that of its first byte, not of
  the prefix. The items of a union have no tag of their own: the type of an item is
  what its variant says, and nothing is written for it.
- **A selector looks in the closest enclosing struct that has an array of that name.**
  Without `../` it starts at its own struct.
- **`first<T>` and `last<T>`** pick from the items of type `T`. In an array of a single
  type that is the declared item type; a field that is called `type` plays no part.
  `position_of` without any such item is all ones (`0xFF`, `0xFFFF`, `0xFFFFFFFF`).
- **`corresponding<T>`** picks the partner of the item that is being encoded:
  - in the same array, the nth item of a type goes with the nth item of type `T`, as
    the local headers and the directory entries of a ZIP file;
  - in another array, items with the same index go together.

  "The item that is being encoded" is the one of the innermost array around the field,
  also if the field sits in a struct deeper inside that item. The partner may come
  later in the message. Without a partner, or outside of an array, it is an error.

## Which types take part

`generators/encode-context.ts` works out, once per schema, what each type needs from
the encoders around it:

| Need | Means that the type, or a type inside it |
|---|---|
| `references` | has a path with `../` or a selector, or an array that a selector looks into |
| `correlates` | has a `corresponding<T>` |
| `offsets` | has a `position_of` or `back_reference`, or something one can point to |

A type that needs nothing gets no context, records nothing and pays nothing, whatever
the rest of the schema does. Of a type that does, only the fields that some path names
are recorded. All five generators use this analysis; a new one should too.

## How the encoders look things up

The context has the same parts everywhere:

- the **structs around the value**, outermost first;
- the **tracked arrays** of those structs: for each array that a selector looks into,
  its items by type. The struct with the array adds it before it writes its first
  field, so a header that comes before the array can refer to it;
- the **current array**: the index of the item that is being encoded and, if the array
  is tracked, how many items of the same type came before it;
- the **offset** at which the value starts in the message, where that matters.

Looking up an item is one map access and one index. Never search the array: with a
reference per item that is quadratic.

Where the languages differ is how they know a position that comes later.

| Language | Position of something that is not written yet |
|---|---|
| Zig | A placeholder, and a deferred patch that is resolved after the whole message |
| Python | A placeholder, and a patch that is resolved by the innermost encoder that has the target |
| TypeScript, Go | Computed from the sizes of what comes before it (`calculateSize`) |
| Rust | Computed by encoding what comes before it into an encoder that only measures |

A patch has to hold on to the frame or the picked item itself. By the time that it is
resolved, "two levels up" and "the current item" mean something else.

Sizes can be known in advance only if they do not depend on the positions themselves.
Where they do, such as a tracked array behind a prefix whose own width depends on
what follows it, the generators refuse the schema instead of writing a wrong number.

## Files

| | Lookups at run time | Generated code |
|---|---|---|
| TypeScript | `src/runtime/encode-context.ts` | `src/generators/typescript/encode-context.ts`, `computed-fields.ts` |
| Go | `go/runtime/context.go` | `src/generators/go.ts` |
| Rust | `rust/src/context.rs` | `src/generators/rust-encode-context.ts`, `rust-encode.ts` |
| Python | `EncodeContext` in `python/runtime/bitstream.py` | `src/generators/python.ts` |
| Zig | `zig/runtime/context.zig` | `src/generators/zig/computed.ts` |

## Tests

Work out expected positions by hand, by adding up the sizes of what comes before.

- `tests/cross-struct/corresponding-depth.test.ts`: selectors through frames, named
  arrays, arrays of the same name inside each other, positions in nested structs.
- `tests/cross-struct/`: the other selector suites.
- `generators/encode-context.test.ts`: types without references are encoded without
  a context, and lookups do not loop.
