"""
BitStream - Low-level bit-level reading/writing

Handles bit-level precision for encoding/decoding.
Maintains a buffer and bit offset for streaming operations.

This is a direct port of the TypeScript runtime (src/runtime/bit-stream.ts).
"""

from __future__ import annotations
import struct
import math
import zlib
from typing import Any, Callable, Iterable, Literal, NamedTuple
from .errors import BinSchemaError, ErrorCode
# Re-exported so generated code (and the test harness, which rewrites the
# runtime import to `runtime.bitstream`) can pull the codec registry from a
# single module name.
from .codecs import resolve_codec, register_codec, decompress_region, Codec

Endianness = Literal["big_endian", "little_endian"]


def compute_crc32(data: bytes | bytearray) -> int:
    """Compute CRC32 checksum, returning unsigned 32-bit value."""
    return zlib.crc32(data) & 0xFFFFFFFF


def _value_at(value: Any, path: str) -> Any:
    """What a path of field names leads to from a struct: None if something on the way is absent."""
    for name in path.split("."):
        value = None if value is None else value.get(name)
    return value


def _referenced(scope: dict[str, Any], path: str) -> Any:
    """The number that a field refers to by the path from a decoded struct, for its length or
    position."""
    value = _value_at(scope, path)
    if value is None:
        raise BinSchemaError(ErrorCode.INVALID_VALUE, f"'{path}' is not there")
    return value


def _logical_length(value: Any, encoding: str) -> int:
    """What a length_of field holds for a value that is not encoded for it: the
    number of items, or of bytes in a string of that encoding, or a number itself,
    which cannot be negative. A field that is not there has length zero."""
    if value is None:
        return 0
    if isinstance(value, str):
        return len(_encode_text(value, encoding))
    if isinstance(value, (list, bytes, bytearray)):
        return len(value)
    if isinstance(value, int):
        if value < 0:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"A length_of a number cannot be negative, got {value}")
        return value
    raise BinSchemaError(ErrorCode.INVALID_VALUE, f"A length_of needs a list, a string, bytes or a number, not a {type(value).__name__}")


def _as_bytes(value: Any) -> bytes:
    """The bytes that a crc32_of field covers for a value. A field that is not there has none."""
    if value is None:
        return b""
    if isinstance(value, str):
        return value.encode("utf-8")
    return bytes(value) if isinstance(value, (list, bytes, bytearray)) else bytes([int(value)])


def _until_zero(data: bytes | bytearray, unit: int) -> bytes | bytearray:
    """What precedes the first code unit of `unit` bytes that is zero. A
    fixed-length string ends there; the rest is padding, or left over."""
    if unit == 1:
        return data.partition(b"\0")[0]
    for offset in range(0, len(data) - 1, 2):
        if data[offset] == 0 and data[offset + 1] == 0:
            return data[:offset]
    return data


def _decode_text(data: bytes | bytearray, encoding: str) -> str:
    """Decode bytes to a string. Bytes that are no text in the encoding raise a
    BinSchemaError, INVALID_UTF8 or INVALID_ENCODING, instead of Python's
    UnicodeDecodeError, so that consumers across languages can match on the same
    codes."""
    try:
        return data.decode(encoding)
    except UnicodeDecodeError as e:
        raise BinSchemaError(
            ErrorCode.INVALID_UTF8 if encoding == "utf-8" else ErrorCode.INVALID_ENCODING,
            f"Invalid {encoding} bytes: {e.reason} at position {e.start}",
        ) from e


def _encode_text(text: str, encoding: str) -> bytes:
    """The bytes of a string. Fails if the encoding does not have all of its characters."""
    try:
        return text.encode(encoding)
    except UnicodeEncodeError as e:
        raise BinSchemaError(
            ErrorCode.INVALID_VALUE,
            f"Character {e.start} of {text!r} does not exist in {encoding}",
        ) from e


def _check_no_zero(text: str) -> None:
    """Fail if text that is read up to the first zero contains one."""
    if "\0" in text:
        raise BinSchemaError(ErrorCode.INVALID_VALUE, f"{text!r} contains a zero, where it would end")


_MAX_LENGTH = {
    "uint8": 0xFF,
    "uint16": 0xFFFF,
    "uint32": 0xFFFFFFFF,
    "uint64": 0xFFFFFFFFFFFFFFFF,
}


def _does_not_fit(value: int | float, field: str) -> BinSchemaError:
    return BinSchemaError(ErrorCode.INVALID_VALUE, f"{value} does not fit in {field}")


def _check_length(value: int, length_type: str) -> None:
    """Fail if `length_type` cannot hold `value`. A wrapped length would decode,
    without any error, to different data."""
    if not 0 <= value <= _MAX_LENGTH[length_type]:
        raise BinSchemaError(
            ErrorCode.INVALID_VALUE,
            f"Length {value} does not fit in {length_type}",
        )


def _not_found_position(length_type: str) -> int:
    """What a position_of first<T>/last<T> field carries when the array has no
    T: 0xFFFFFFFF, or all ones in a field too narrow for that."""
    return min(0xFFFFFFFF, _MAX_LENGTH[length_type])


class TrackedArray:
    """An array whose items selectors pick. `measure` encodes the array in the context that
    it is called with, if something asks for sizes of items that depend on where they are."""

    __slots__ = ("name", "sizes", "_items", "_indices", "_positions")

    def __init__(self, name: str, items: Iterable[tuple[str, Any]], measure: Callable[["EncodeContext"], int] | None = None):
        self.name = name
        self.sizes = None if measure is None else _ItemSizes(measure)
        # By type: the items, which ones of the array they are, and where those written start
        self._items: dict[str, list[Any]] = {}
        self._indices: dict[str, list[int]] = {}
        self._positions: dict[str, list[int]] = {}
        for index, (item_type, item) in enumerate(items):
            self._items.setdefault(item_type, []).append(item)
            self._indices.setdefault(item_type, []).append(index)

    def of_type(self, item_type: str) -> list[Any]:
        return self._items.get(item_type, [])

    def indices(self, item_type: str) -> list[int]:
        return self._indices.get(item_type, [])

    def add_position(self, item_type: str, position: int) -> None:
        self._positions.setdefault(item_type, []).append(position)

    def position(self, item_type: str, nth: int) -> int | None:
        """Where the nth item of a type starts, once it is written."""
        positions = self._positions.get(item_type, [])
        return positions[nth] if nth < len(positions) else None


class ArrayIteration:
    """How far the encoding of an array is, of which `array` lists the items if selectors
    look into it. A `trial` run leaves no positions in that."""

    __slots__ = ("array", "trial", "index", "occurrence", "_counts")

    def __init__(self, array: TrackedArray | None, trial: bool):
        self.array = array
        self.trial = trial
        # The current item, and how many of its type come before it
        self.index = 0
        self.occurrence = 0
        self._counts: dict[str, int] = {}

    def start_item(self, item_type: str, position: int) -> None:
        """The current item is about to be written."""
        self.occurrence = self._counts.get(item_type, 0)
        self._counts[item_type] = self.occurrence + 1
        if self.array is not None and not self.trial:
            self.array.add_position(item_type, position)

    def item_written(self, bits: int) -> None:
        """The current item is written, with this many bits."""
        if self.array is not None and self.array.sizes is not None:
            self.array.sizes.written(self.index, bits, self.trial)


class SelectedItem(NamedTuple):
    """An item that a first<T>, last<T> or corresponding<T> selector picked."""

    array: TrackedArray
    item_type: str
    nth: int
    value: Any


def _measures_itself() -> BinSchemaError:
    return BinSchemaError(ErrorCode.INVALID_VALUE, "A length of variable width measures something that it is a part of")


def _size_changed(what: str, expected: int | None, actual: int) -> BinSchemaError:
    return BinSchemaError(
        ErrorCode.INVALID_VALUE,
        f"A length says that {what} takes {expected} bytes, but with what is written in between it takes {actual}",
    )


class _ItemSizes:
    """The encoded sizes of the items of an array, for items whose size depends on where
    they are. They are measured together, in order, when something asks for the first one.
    What counts is the size that an item is written with."""

    __slots__ = ("measure", "sizes", "used", "written_count", "provisional", "measuring")

    def __init__(self, measure: Callable[["EncodeContext"], int]):
        self.measure = measure
        # Of the first items, as many as are known
        self.sizes: list[int] = []
        # The items of which a length in the message has the size
        self.used: set[int] = set()
        # How many of the items are in the message
        self.written_count = 0
        # Whether the sizes of the others are of a trial run
        self.provisional = False
        self.measuring = False

    def _is_known(self, index: int, trial: bool) -> bool:
        return index < self.written_count or (index < len(self.sizes) and (trial or not self.provisional))

    def get(self, index: int, trial: bool, context: Callable[[], "EncodeContext"], while_measuring: int | None = 0) -> int:
        """The size of an item; the rest is as for _FieldSize.get."""
        if not self._is_known(index, trial):
            if self.measuring:
                if while_measuring is None:
                    raise _measures_itself()
                return while_measuring
            self._measure_all(trial, context)
            if index >= len(self.sizes):
                raise BinSchemaError(ErrorCode.INVALID_VALUE, f"An array ends before item {index}, which a length measures")
        if not trial:
            self.used.add(index)
        return self.sizes[index]

    def _measure_all(self, trial: bool, context: Callable[[], "EncodeContext"]) -> None:
        del self.sizes[self.written_count:]
        self.measuring = True
        self.measure(context())
        self.measuring = False
        self.provisional = trial

    def starts(self, context: Callable[[], "EncodeContext"]) -> None:
        """The items come next, and may hold the size of one behind something that they
        write."""
        if not self._is_known(0, False):
            self._measure_all(False, context)

    def written(self, index: int, bits: int, trial: bool) -> None:
        """An item is written, with this many bits. Fails when a length before it says
        otherwise."""
        size = (bits + 7) // 8
        if trial:
            if self.measuring and index >= self.written_count:
                self.sizes[index:] = [size]
            return
        if index in self.used and self.sizes[index] != size:
            raise _size_changed("an item of an array", self.sizes[index], size)
        if index < len(self.sizes):
            self.sizes[index] = size
        else:
            self.sizes.append(size)
        self.written_count = index + 1


class _FieldSize:
    """How many bytes a field takes, measured once something asks for it. `measure`
    gives the size in the context that it is called with. The size of a field that is
    `placed` depends on what comes before it in the message, so what counts for that is
    the size it is written with."""

    __slots__ = ("measure", "placed", "size", "provisional", "measuring", "used")

    def __init__(self, measure: Callable[["EncodeContext"], int], placed: bool = False):
        self.measure = measure
        self.placed = placed
        self.size: int | None = None
        # Whether the size is of a trial run, which may know less of the message
        self.provisional = False
        self.measuring = False
        # Whether a length in the message has this size
        self.used = False

    def get(self, trial: bool, context: Callable[[], "EncodeContext"], while_measuring: int | None = 0) -> int:
        """The size, for a length that is written in a `trial` run or for real. `context`
        gives the one to measure in. Asked by something inside the field that is being
        measured, this gives `while_measuring`, or fails if that is None."""
        if self.size is None or (self.provisional and not trial):
            if self.measuring:
                if while_measuring is None:
                    raise _measures_itself()
                return while_measuring
            self.measuring = True
            self.size = self.measure(context())
            self.measuring = False
            self.provisional = self.placed and trial
        if not trial:
            self.used = True
        return self.size

    def starts(self, context: Callable[[], "EncodeContext"]) -> None:
        """The field comes next, and may hold its own length behind something that it
        writes."""
        if self.provisional:
            self.size = None
        self.get(True, context)
        self.provisional = False

    def written(self, bits: int) -> None:
        """The field is written, with this many bits. Fails when a length before it says
        otherwise."""
        size = (bits + 7) // 8
        if self.used and self.size != size:
            raise _size_changed("a field", self.size, size)
        self.size = size
        self.provisional = False


class _HeldField:
    """A field that is encoded to measure it. What that wrote is kept, to be written after
    the length: encoding the field again would double the work at every level of nesting."""

    __slots__ = ("encode", "content")

    def __init__(self, encode: Callable[["BitStreamEncoder", "EncodeContext | None"], None]):
        self.encode = encode
        # What the field takes in the message, once something has asked for its size
        self.content: BitStreamEncoder | None = None

    def size(self, encoder: "BitStreamEncoder", context: "EncodeContext | None" = None) -> int:
        """How many bytes the field takes. `encoder` is the one it will be written to."""
        if self.content is None:
            content = encoder.begin_content()
            self.encode(content, context)
            self.content = content
        return self.content.content_size


class _StructFrame:
    """What the context of a struct has next to the struct itself."""

    __slots__ = ("sizes", "array_count", "current_array")

    def __init__(self, sizes: dict[str, _FieldSize], array_count: int, current_array: ArrayIteration | None):
        # The encoded sizes of the fields that a length_of with a `../` path measures
        self.sizes = sizes
        # The context when the encoder of the struct began
        self.array_count = array_count
        self.current_array = current_array


class EncodeContext:
    """What encoders of nested types get from the encoders around them."""

    __slots__ = (
        "parents",
        "field_positions",
        "frames",
        "arrays",
        "current_array",
        "deferred_patches",
        "absolute_byte_offset",
        "compression_dict",
        "trial_mode",
        "inside",
    )

    def __init__(self, trial_mode: bool = False):
        # The structs being encoded, outermost first
        self.parents: list[dict[str, Any]] = []
        # For each of them, where in the message the fields start that a position_of names
        self.field_positions: list[dict[str, int]] = []
        self.frames: list[_StructFrame] = []
        # The arrays in those structs that selectors look into, outermost first
        self.arrays: list[TrackedArray] = []
        # The innermost array whose items can hold a corresponding<T> selector
        self.current_array: ArrayIteration | None = None
        self.deferred_patches: list[dict[str, Any]] = []
        # Where the encoder that is written to starts in the message
        self.absolute_byte_offset = 0
        # Where values start that a back_reference can point to, by their bytes. Without it
        # every value is written in full.
        self.compression_dict: dict[bytes, int] | None = {}
        # Whether the output is only measured, possibly before all of it is known
        self.trial_mode = trial_mode
        # Where the struct that is encoded next notes the places of its fields in the
        # message, if the one around it tells others about those
        self.inside: dict[str, int] | None = None

    @property
    def only_sizes(self) -> bool:
        """Whether only the number of bytes matters, so that lengths of a fixed width need no
        value. What back references are looked up by is measured too, but has to be exact."""
        return self.trial_mode and self.compression_dict is not None

    def take_inside(self) -> dict[str, int]:
        """At the start of a struct: where to note the places of its fields. The structs in
        it do not get to see that."""
        inside, self.inside = self.inside, None
        return {} if inside is None else inside

    def measuring(self) -> "EncodeContext":
        """The context for encoding a value only to know its size. What encoders of
        nested types record in it does not get into the message."""
        context = EncodeContext(trial_mode=True)
        context.parents = self.parents.copy()
        context.field_positions = self.field_positions.copy()
        context.frames = self.frames.copy()
        context.arrays = self.arrays.copy()
        context.current_array = self.current_array
        context.absolute_byte_offset = self.absolute_byte_offset
        context.compression_dict = None if self.compression_dict is None else self.compression_dict.copy()
        return context

    def enter_struct(self, value: dict[str, Any], sizes: dict[str, _FieldSize] | None = None) -> None:
        """Before the fields of a struct. `sizes` has those of them that the types inside
        may ask the encoded size of."""
        self.parents.append(value)
        self.field_positions.append({})
        self.frames.append(_StructFrame(sizes or {}, len(self.arrays), self.current_array))

    def leave_struct(self) -> None:
        self.parents.pop()
        self.field_positions.pop()
        del self.arrays[self.frames.pop().array_count:]

    def parent_length(self, levels: int, path: str, encoding: str, while_measuring: int | None = 0, text: bool = False) -> int:
        """What a length_of field holds for a field of the struct `levels` levels up: its
        encoded size if it has a type of its own or is a union, unless only its `text`
        counts. Asked by something inside the field that is being measured, this gives
        `while_measuring`, or fails if the width of the length depends on it."""
        size = None if text or levels >= len(self.frames) else self.frames[-(levels + 1)].sizes.get(path)
        if size is None:
            return _logical_length(self._parent_value(levels, path), encoding)
        return size.get(self.trial_mode, lambda: self._measuring_parent(levels), while_measuring)

    def parent_bytes(self, levels: int, path: str) -> bytes:
        """What a crc32_of field covers for a field of the struct `levels` levels up."""
        return _as_bytes(self._parent_value(levels, path))

    def parent_count(self, levels: int, path: str) -> int:
        """The number of items of an array in the struct `levels` levels up."""
        return len(self._parent_value(levels, path) or ())

    def _parent_value(self, levels: int, path: str) -> Any:
        """What a path leads to from the struct `levels` levels up: None if that is not written."""
        name = path.split(".")[0]
        if levels >= len(self.parents) or name not in self.parents[-(levels + 1)]:
            raise BinSchemaError(ErrorCode.SCHEMA_MISMATCH, f"The struct {levels} levels up has no field '{name}'")
        return _value_at(self.parents[-(levels + 1)], path)

    def summed_size(self, levels: int, path: str) -> int:
        """What a sum_of_sizes counts of a field of the struct `levels` levels up: the bytes
        of what it holds, or its encoded size if it has a type of its own or is a union."""
        sizes = self.frames[-(levels + 1)].sizes if levels < len(self.frames) else {}
        size = sizes.get(f"{path}:content") or sizes.get(path)
        if size is None:
            raise BinSchemaError(ErrorCode.SCHEMA_MISMATCH, f"The struct {levels} levels up has no field '{path}'")
        return size.get(self.trial_mode, lambda: self._measuring_parent(levels))

    def _measuring_parent(self, levels: int) -> "EncodeContext":
        """The context for measuring a field of the struct `levels` levels up: where that
        is, with only the structs around it."""
        return self._measuring_in(len(self.frames) - 1 - levels)

    def _measuring_in(self, struct: int) -> "EncodeContext":
        """The context for measuring a field of one of the structs being encoded."""
        context = self.measuring()
        context.current_array = self.frames[struct].current_array
        if struct + 1 < len(self.frames):
            del context.arrays[self.frames[struct + 1].array_count:]
            for stack in (context.parents, context.field_positions, context.frames):
                del stack[struct + 1:]
        return context

    def _measuring_items(self, array: TrackedArray) -> "EncodeContext":
        """The context for measuring the items of an array: that of the struct it is in."""
        index = next(i for i, tracked in enumerate(self.arrays) if tracked is array)
        return self._measuring_in(max(i for i, frame in enumerate(self.frames) if frame.array_count <= index))

    def item_size(self, item: SelectedItem, while_measuring: int | None = 0) -> int:
        """The encoded size of an item of an array that measures its items."""
        return self._size_at(item.array, item.array.indices(item.item_type)[item.nth], while_measuring)

    def item_sizes(self, array_name: str, item_type: str, while_measuring: int | None = 0) -> int:
        """The encoded sizes of all items of a type together, in an array that measures its
        items."""
        array = self.tracked_array(array_name)
        return 0 if array is None else sum(self._size_at(array, index, while_measuring) for index in array.indices(item_type))

    def _size_at(self, array: TrackedArray, index: int, while_measuring: int | None) -> int:
        assert array.sizes is not None
        return array.sizes.get(index, self.trial_mode, lambda: self._measuring_items(array), while_measuring)

    def items_start(self) -> None:
        """The items of the current array come next, and may ask for the sizes of each other."""
        array = None if self.current_array is None else self.current_array.array
        if array is not None and array.sizes is not None and not self.trial_mode:
            array.sizes.starts(lambda: self._measuring_items(array))

    def value_key(self, encoder: Any, value: Any) -> bytes | None:
        """What a value is looked up by, given an encoder of its type: its bytes without
        any back_reference in it. None if this writes every value in full anyway."""
        if self.compression_dict is None:
            return None
        context = self.measuring()
        context.absolute_byte_offset = 0
        context.compression_dict = None
        return encoder.encode(value, context)

    def written_at(self, key: bytes | None) -> int | None:
        """Where the value with this key was written before."""
        return None if key is None or self.compression_dict is None else self.compression_dict.get(key)

    def record_value(self, key: bytes | None, encoder: "BitStreamEncoder", latest: bool = False) -> None:
        """A value is about to be written with `encoder`, and a back_reference can point
        to it. It points to the first place where a value was written, or to the `latest`.
        One that starts in the middle of a byte has no offset to point to."""
        if key is None or self.compression_dict is None or encoder.bit_position % 8 != 0:
            return
        if latest or key not in self.compression_dict:
            self.compression_dict[key] = self.absolute_byte_offset + encoder.byte_offset

    def track_array(self, name: str, items: Iterable[tuple[str, Any]], measure: Callable[["EncodeContext"], int] | None = None) -> None:
        """Before a struct with an array that selectors look into, given the type and
        value of its items: whatever comes before the array can refer to it already."""
        self.arrays.append(TrackedArray(name, items, measure))

    def tracked_array(self, name: str) -> TrackedArray | None:
        """The array of that name in the closest struct that has one."""
        for array in reversed(self.arrays):
            if array.name == name:
                return array
        if self.trial_mode:
            return None
        raise BinSchemaError(ErrorCode.INVALID_VALUE, f"No struct around this one has an array '{name}'")

    def enter_array(self, array: TrackedArray | None = None) -> ArrayIteration | None:
        """Start on the items of an array. Returns what leave_array needs."""
        outer = self.current_array
        self.current_array = ArrayIteration(array, self.trial_mode)
        return outer

    def leave_array(self, outer: ArrayIteration | None) -> None:
        self.current_array = outer

    def select(self, array_name: str, selector: str, item_type: str) -> SelectedItem | None:
        """The item that `selector`<item_type> on an array picks. For "corresponding",
        that depends on the item that is being encoded: within one array the nth item
        of a type goes with the nth of another; between arrays, items with the same
        index go together."""
        array = self.tracked_array(array_name)
        if array is None:
            return None
        items = array.of_type(item_type)
        if selector == "first":
            nth = 0
        elif selector == "last":
            nth = len(items) - 1
        elif self.current_array is None:
            return None
        else:
            nth = self.current_array.occurrence if self.current_array.array is array else self.current_array.index
        return SelectedItem(array, item_type, nth, items[nth]) if 0 <= nth < len(items) else None

    def move_patches(self, first: int, encoder: "BitStreamEncoder", offset: int) -> None:
        """The bytes with the patches from index `first` on go into `encoder`,
        where the one they start in is at `offset`."""
        for patch in self.deferred_patches[first:]:
            patch["local_position"] += offset * 8
            patch["owner_encoder"] = encoder

    def resolve_patches(self, encoder: "BitStreamEncoder", first: int) -> None:
        """Fill in the values that waited for a later part of the output, among
        the patches from index `first` on: those that were made since the caller
        began. What is not known yet stays, for the encoder around this one."""
        waiting = self.deferred_patches[first:]
        if waiting:
            self.deferred_patches[first:] = [p for p in waiting if not self._resolve_patch(encoder, p)]

    def require_resolved(self) -> None:
        """At the end of the message: a value that still waits would stay the zero that
        holds its place."""
        if self.deferred_patches:
            patch = self.deferred_patches[0]
            target = patch["field"] if patch["operation"] == "position" else patch["selected"].item_type
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"The position of '{target}' is still not known at the end of the message")

    def _resolve_patch(self, encoder: "BitStreamEncoder", p: dict[str, Any]) -> bool:
        """Each patch is a dict with:
          owner_encoder: the encoder that holds the field; re-pointed when its bytes
                         are added to those of the encoder around it
          local_position: the bit_position of the field in that encoder
          patch_type:    "uint8" | "uint16" | "uint32" | "uint64"
          endianness:    "big_endian" | "little_endian"
          operation:     "position" | "selector_position"
        """
        if p["owner_encoder"] is not encoder:
            return False
        if p["operation"] == "selector_position":
            selected = p["selected"]
            if selected is None:
                value = _not_found_position(p["patch_type"])
            else:
                position = selected.array.position(selected.item_type, selected.nth)
                if position is None:  # not written yet
                    return False
                value = position
        else:
            position = p["positions"].get(p["field"])
            if position is None:
                return False
            value = position
        encoder.patch_length(p["local_position"], value, p["patch_type"], p["endianness"])
        return True


BitOrder = Literal["msb_first", "lsb_first"]


class BitStreamEncoder:
    """Write bits to a byte stream."""

    def __init__(self, bit_order: BitOrder = "msb_first"):
        self._bytes: list[int] = []
        self._current_byte: int = 0
        self._bit_offset: int = 0  # Bits used in current_byte (0-7)
        self._start_bit: int = 0  # Bits of the first byte that come before this encoder's output (0-7)
        self._padding_bits: int = 0  # Bits that finish added to fill the last byte
        self._bit_order: BitOrder = bit_order

    def _write_bit(self, bit: int) -> None:
        if self._bit_order == "msb_first":
            self._current_byte |= (bit << (7 - self._bit_offset))
        else:
            self._current_byte |= (bit << self._bit_offset)

        self._bit_offset += 1

        if self._bit_offset == 8:
            self._bytes.append(self._current_byte)
            self._current_byte = 0
            self._bit_offset = 0

    def write_bits(self, value: int, size: int) -> None:
        if size < 1 or size > 64:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"Invalid bit size: {size} (must be 1-64)")

        if value >> size:
            raise _does_not_fit(value, f"{size} bits")

        if self._bit_order == "lsb_first":
            for i in range(size):
                self._write_bit((value >> i) & 1)
        else:
            for i in range(size - 1, -1, -1):
                self._write_bit((value >> i) & 1)

    def write_signed_bits(self, value: int, size: int) -> None:
        """Write a two's complement number of `size` bits."""
        if 1 <= size <= 64:
            limit = 1 << (size - 1)
            if not -limit <= value < limit:
                raise _does_not_fit(value, f"{size} signed bits")
            value &= (1 << size) - 1
        self.write_bits(value, size)

    # A negative value shifted right stays negative, so `value >> width` is zero
    # exactly when `value` fits in `width` bits.

    def write_uint8(self, value: int) -> None:
        if value >> 8:
            raise _does_not_fit(value, "uint8")
        if self._bit_offset == 0:
            self._bytes.append(value)
        else:
            for i in range(8):
                self._write_bit((value >> i) & 1)

    def write_uint16(self, value: int, endianness: Endianness) -> None:
        if value >> 16:
            raise _does_not_fit(value, "uint16")
        if endianness == "big_endian":
            self.write_uint8((value >> 8) & 0xFF)
            self.write_uint8(value & 0xFF)
        else:
            self.write_uint8(value & 0xFF)
            self.write_uint8((value >> 8) & 0xFF)

    def write_uint32(self, value: int, endianness: Endianness) -> None:
        if value >> 32:
            raise _does_not_fit(value, "uint32")
        if endianness == "big_endian":
            self.write_uint8((value >> 24) & 0xFF)
            self.write_uint8((value >> 16) & 0xFF)
            self.write_uint8((value >> 8) & 0xFF)
            self.write_uint8(value & 0xFF)
        else:
            self.write_uint8(value & 0xFF)
            self.write_uint8((value >> 8) & 0xFF)
            self.write_uint8((value >> 16) & 0xFF)
            self.write_uint8((value >> 24) & 0xFF)

    def write_uint64(self, value: int, endianness: Endianness) -> None:
        if value >> 64:
            raise _does_not_fit(value, "uint64")
        if endianness == "big_endian":
            for i in range(7, -1, -1):
                self.write_uint8((value >> (i * 8)) & 0xFF)
        else:
            for i in range(8):
                self.write_uint8((value >> (i * 8)) & 0xFF)

    def write_int8(self, value: int) -> None:
        if not -0x80 <= value <= 0x7F:
            raise _does_not_fit(value, "int8")
        self.write_uint8(value & 0xFF)

    def write_int16(self, value: int, endianness: Endianness) -> None:
        if not -0x8000 <= value <= 0x7FFF:
            raise _does_not_fit(value, "int16")
        self.write_uint16(value & 0xFFFF, endianness)

    def write_int32(self, value: int, endianness: Endianness) -> None:
        if not -0x8000_0000 <= value <= 0x7FFF_FFFF:
            raise _does_not_fit(value, "int32")
        self.write_uint32(value & 0xFFFF_FFFF, endianness)

    def write_int64(self, value: int, endianness: Endianness) -> None:
        if not -0x8000_0000_0000_0000 <= value <= 0x7FFF_FFFF_FFFF_FFFF:
            raise _does_not_fit(value, "int64")
        self.write_uint64(value & 0xFFFF_FFFF_FFFF_FFFF, endianness)

    def write_float32(self, value: float, endianness: Endianness) -> None:
        fmt = "<f" if endianness == "little_endian" else ">f"
        try:
            data = struct.pack(fmt, value)
        except OverflowError:
            raise _does_not_fit(value, "float32") from None
        for b in data:
            self.write_uint8(b)

    def write_float64(self, value: float, endianness: Endianness) -> None:
        fmt = "<d" if endianness == "little_endian" else ">d"
        data = struct.pack(fmt, value)
        for b in data:
            self.write_uint8(b)

    def write_varlength_der(self, value: int) -> None:
        if value < 0:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"DER length encoding requires non-negative value, got {value}")

        if value < 128:
            self.write_uint8(value)
        else:
            num_bytes = 0
            temp = value
            while temp > 0:
                num_bytes += 1
                temp = temp // 256
            if num_bytes > 8:
                raise BinSchemaError(ErrorCode.INVALID_VALUE, f"DER length too large: {num_bytes} bytes (max 8 supported)")

            self.write_uint8(0x80 | num_bytes)
            for i in range(num_bytes - 1, -1, -1):
                self.write_uint8((value >> (i * 8)) & 0xFF)

    def write_varlength_leb128(self, value: int) -> None:
        if value < 0:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"LEB128 encoding requires non-negative value, got {value}")
        if value >= 1 << 64:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"LEB128 value {value} does not fit in 64 bits")

        while True:
            byte = value & 0x7F
            value >>= 7
            if value != 0:
                byte |= 0x80
            self.write_uint8(byte)
            if value == 0:
                break

    def write_varlength_ebml(self, value: int) -> None:
        if value < 0:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"EBML VINT encoding requires non-negative value, got {value}")

        width = 1
        max_val = (1 << 7) - 2

        while value > max_val and width < 8:
            width += 1
            max_val = (1 << (width * 7)) - 2

        if value > max_val:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"EBML VINT value {value} too large for 8-byte encoding")

        marker_bit = 1 << (width * 7)
        encoded = marker_bit | value

        for i in range(width - 1, -1, -1):
            self.write_uint8((encoded >> (i * 8)) & 0xFF)

    def write_varlength_vlq(self, value: int) -> None:
        if value < 0:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"VLQ encoding requires non-negative value, got {value}")
        if value > 0x0FFFFFFF:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"VLQ value {value} exceeds maximum (0x0FFFFFFF)")

        byte_list: list[int] = []
        remaining = value

        byte_list.append(remaining & 0x7F)
        remaining >>= 7

        while remaining > 0:
            byte_list.append((remaining & 0x7F) | 0x80)
            remaining >>= 7

        for i in range(len(byte_list) - 1, -1, -1):
            self.write_uint8(byte_list[i])

    def write_varlength_zigzag(self, value: int) -> None:
        # ZigZag transform (64-bit) then LEB128
        if value < -(1 << 63) or value >= (1 << 63):
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"ZigZag value {value} out of 64-bit range")
        encoded = ((value << 1) ^ (value >> 63)) & 0xFFFFFFFFFFFFFFFF
        while True:
            byte = encoded & 0x7F
            encoded >>= 7
            if encoded != 0:
                byte |= 0x80
            self.write_uint8(byte)
            if encoded == 0:
                break

    def write_varlength_sleb128(self, value: int) -> None:
        # Signed LEB128 (sign-extension based)
        if value < -(1 << 63) or value >= (1 << 63):
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"SLEB128 value {value} out of 64-bit range")
        more = True
        while more:
            byte = value & 0x7F
            value >>= 7  # arithmetic shift in Python
            sign_bit = byte & 0x40
            if (value == 0 and not sign_bit) or (value == -1 and sign_bit):
                more = False
            else:
                byte |= 0x80
            self.write_uint8(byte)

    def write_bytes(self, data: bytes | bytearray | list[int]) -> None:
        for b in data:
            self.write_uint8(b)

    def write_terminated_text(self, text: str, encoding: str) -> None:
        """Write text and the zero that ends it."""
        _check_no_zero(text)
        self.write_bytes(_encode_text(text, encoding))
        self.write_bytes(b"\0\0" if encoding.startswith("utf-16") else b"\0")

    def write_padded_text(self, text: str, byte_length: int, encoding: str) -> None:
        """Write text that gets `byte_length` bytes, the rest of them zero."""
        _check_no_zero(text)
        data = _encode_text(text, encoding)
        if len(data) > byte_length:
            raise BinSchemaError(
                ErrorCode.INVALID_VALUE,
                f"{text!r} takes {len(data)} bytes in {encoding}, but there are {byte_length}",
            )
        self.write_bytes(data.ljust(byte_length, b"\0"))

    @property
    def byte_offset(self) -> int:
        return len(self._bytes)

    @property
    def bit_position(self) -> int:
        """Where the next bit goes, counted in bits."""
        return len(self._bytes) * 8 + self._bit_offset

    def get_byte_position(self) -> int:
        return len(self._bytes)

    def write_length(self, value: int, length_type: str, endianness: Endianness) -> None:
        """Write a length, count, size or position. Fails if `length_type`
        cannot hold it."""
        _check_length(value, length_type)
        if length_type == "uint8":
            self.write_uint8(value)
        elif length_type == "uint16":
            self.write_uint16(value, endianness)
        elif length_type == "uint32":
            self.write_uint32(value, endianness)
        else:
            self.write_uint64(value, endianness)

    def patch_length(self, position: int, value: int, length_type: str, endianness: Endianness) -> None:
        """write_length for a value that was not known yet when its field was
        written: fills in the zero that was written at that bit_position."""
        _check_length(value, length_type)
        offset, bit = divmod(position, 8)
        if bit > 0:
            self._patch_inside_byte(offset, bit, value, length_type, endianness)
        elif length_type == "uint8":
            self.patch_uint8(offset, value)
        elif length_type == "uint16":
            self.patch_uint16(offset, value, endianness)
        elif length_type == "uint32":
            self.patch_uint32(offset, value, endianness)
        else:
            self.patch_uint64(offset, value, endianness)

    def _patch_inside_byte(self, offset: int, bit: int, value: int, length_type: str, endianness: Endianness) -> None:
        """Its first and last byte have bits of other fields, which stay."""
        patch = BitStreamEncoder(self._bit_order)
        patch._bit_offset = bit
        patch.write_length(value, length_type, endianness)
        for i, byte in enumerate(patch._bytes):
            self._bytes[offset + i] |= byte
        last = offset + len(patch._bytes)
        if last < len(self._bytes):
            self._bytes[last] |= patch._current_byte
        else:
            self._current_byte |= patch._current_byte

    def patch_uint8(self, offset: int, value: int) -> None:
        self._bytes[offset] = value & 0xFF

    def patch_uint16(self, offset: int, value: int, endianness: Endianness) -> None:
        if endianness == "big_endian":
            self._bytes[offset] = (value >> 8) & 0xFF
            self._bytes[offset + 1] = value & 0xFF
        else:
            self._bytes[offset] = value & 0xFF
            self._bytes[offset + 1] = (value >> 8) & 0xFF

    def patch_uint32(self, offset: int, value: int, endianness: Endianness) -> None:
        if endianness == "big_endian":
            self._bytes[offset] = (value >> 24) & 0xFF
            self._bytes[offset + 1] = (value >> 16) & 0xFF
            self._bytes[offset + 2] = (value >> 8) & 0xFF
            self._bytes[offset + 3] = value & 0xFF
        else:
            self._bytes[offset] = value & 0xFF
            self._bytes[offset + 1] = (value >> 8) & 0xFF
            self._bytes[offset + 2] = (value >> 16) & 0xFF
            self._bytes[offset + 3] = (value >> 24) & 0xFF

    def patch_uint64(self, offset: int, value: int, endianness: Endianness) -> None:
        if endianness == "big_endian":
            for i in range(8):
                self._bytes[offset + i] = (value >> (56 - i * 8)) & 0xFF
        else:
            for i in range(8):
                self._bytes[offset + i] = (value >> (i * 8)) & 0xFF

    @property
    def content_size(self) -> int:
        """The bytes that the output takes, counting one that is only partly written."""
        return (self.bit_position - self._start_bit + 7) // 8

    def whole_byte_length(self) -> int:
        """The encoded length in bytes. Fails if the last byte is only partly
        written: such content has no byte length to put in a length prefix."""
        if self._bit_offset != self._start_bit:
            raise BinSchemaError(
                ErrorCode.ALIGNMENT_REQUIRED,
                f"Length-prefixed content ends {(self._bit_offset - self._start_bit) % 8} bits into a byte",
            )
        return len(self._bytes)

    def begin_content(self) -> "BitStreamEncoder":
        """An encoder for what goes behind a length that is not known yet. It
        starts at the same bit of a byte as this encoder is at, since the length
        is a whole number of bytes. `append_content` adds what it wrote."""
        content = BitStreamEncoder(self._bit_order)
        content._bit_offset = content._start_bit = self._bit_offset
        return content

    def append_content(self, content: "BitStreamEncoder") -> None:
        """Add what `content` wrote, behind the length that was written since
        `begin_content`."""
        # The byte that the length ends in is the one that the content starts in
        if content._bytes:
            self._bytes.append(self._current_byte | content._bytes[0])
            self._bytes.extend(content._bytes[1:])
            self._current_byte = content._current_byte
        else:
            self._current_byte |= content._current_byte
        self._bit_offset = content._bit_offset

    def begin_nested(self) -> "BitStreamEncoder":
        """An encoder for a value that comes next in this stream. It goes on from
        the bit this encoder is at, since that is where the value will be read
        from. Its offsets count from the byte this encoder is in."""
        nested = BitStreamEncoder(self._bit_order)
        nested._current_byte = self._current_byte
        nested._bit_offset = self._bit_offset
        return nested

    def end_nested(self, nested: "BitStreamEncoder") -> None:
        """Take over what `nested` wrote, up to the bit it ended at."""
        self._bytes.extend(nested._bytes)
        self._current_byte = nested._current_byte
        self._bit_offset = nested._bit_offset

    def finish(self) -> bytes:
        if self._bit_offset > 0:
            self._padding_bits = 8 - self._bit_offset
            self._bytes.append(self._current_byte)
            self._current_byte = 0
            self._bit_offset = 0
        return bytes(self._bytes)

    def finish_bits(self) -> list[int]:
        result_bytes = self.finish()
        bit_count = len(result_bytes) * 8 - self._padding_bits
        bits: list[int] = []
        for byte_index in range(len(result_bytes)):
            byte = result_bytes[byte_index]
            bits_in_byte = min(8, bit_count - byte_index * 8)
            if self._bit_order == "msb_first":
                for i in range(7, 7 - bits_in_byte, -1):
                    bits.append((byte >> i) & 1)
            else:
                for i in range(bits_in_byte):
                    bits.append((byte >> i) & 1)
        return bits


DEFAULT_MAX_NESTING_DEPTH = 128

_max_nesting_depth = DEFAULT_MAX_NESTING_DEPTH


def set_max_nesting_depth(levels: int) -> None:
    """Set how many values of recursive types may be nested in each other in one
    decode.

    Applies to every decode from now on. The default is 128; input that nests
    deeper fails with INVALID_VALUE. Python's own recursion limit still applies,
    so a much higher limit here needs ``sys.setrecursionlimit`` as well.
    """
    global _max_nesting_depth
    if levels < 0:
        raise BinSchemaError(ErrorCode.INVALID_VALUE, f"Invalid nesting limit: {levels}")
    _max_nesting_depth = levels


class DecodeFrame:
    """A run of input whose byte length was declared up front, being decoded
    item by item. Made by BitStreamDecoder.enter_frame."""

    __slots__ = ("outer", "end_byte", "end_bit", "last_cursor")

    def __init__(self, outer: tuple[int, bool], end_byte: int, end_bit: int):
        self.outer = outer
        self.end_byte = end_byte
        self.end_bit = end_bit
        self.last_cursor: tuple[int, int] | None = None


class BitStreamDecoder:
    """Read bits from a byte stream."""

    MAX_POSITION_STACK_DEPTH = 128

    # How many array items that take no input one decode accepts. Their count is
    # not limited by the input's size, so without a limit a few bytes could ask
    # for billions of them.
    MAX_ZERO_WIDTH_ITEMS = 65536

    def __init__(self, data: bytes | bytearray | list[int], bit_order: BitOrder = "msb_first"):
        if isinstance(data, list):
            self._bytes = bytes(data)
        else:
            self._bytes = bytes(data)
        # Reads stop here: the end of the input, or of the current frame. A
        # limit rather than a slice, because slicing bytes copies them.
        self._end: int = len(self._bytes)
        self._in_frame: bool = False
        self._byte_offset: int = 0
        self._bit_offset: int = 0
        self._bit_order: BitOrder = bit_order
        self._saved_positions: list[int] = []
        self._zero_width_items: int = 0
        # What compressed regions so far declared they expand to.
        self._decompressed_bytes: int = 0
        # Values of recursive types being decoded right now.
        self._nesting_depth: int = 0

    def _end_of_input(self) -> BinSchemaError:
        """The error for a read past the last readable byte.

        A frame's bytes were all available when it was entered, so running out
        inside one means the data is malformed. Reported as INCOMPLETE_DATA, a
        streaming caller would keep waiting for input that cannot help.
        """
        if self._in_frame:
            return BinSchemaError(ErrorCode.INVALID_VALUE, "Item runs past the declared byte length", position=self._byte_offset)
        return BinSchemaError(ErrorCode.INCOMPLETE_DATA, "Unexpected end of stream", position=self._byte_offset)

    def view_input(self) -> tuple[int, bool]:
        """Make the whole input readable, for a read at an absolute position
        that may lie outside the current frame. Hand the result to restore_view."""
        view = (self._end, self._in_frame)
        self._end = len(self._bytes)
        self._in_frame = False
        return view

    def restore_view(self, view: tuple[int, bool]) -> None:
        self._end, self._in_frame = view

    def enter_frame(self, byte_length: int) -> "DecodeFrame":
        """Start decoding a run of byte_length bytes. Until leave_frame, reads
        stop at the end of the run as they would at the end of the input."""
        partial = 1 if self._bit_offset > 0 else 0
        if byte_length > self._end - self._byte_offset - partial:
            raise self._end_of_input()
        frame = DecodeFrame((self._end, self._in_frame), self._byte_offset + byte_length, self._bit_offset)
        self._end = frame.end_byte + partial
        self._in_frame = True
        return frame

    def next_in_frame(self, frame: "DecodeFrame") -> bool:
        """Whether another item follows in the frame. Raises if the previous
        item took no input: nothing would ever fill the frame."""
        cursor = (self._byte_offset, self._bit_offset)
        if cursor >= (frame.end_byte, frame.end_bit):
            return False
        if cursor == frame.last_cursor:
            raise BinSchemaError(
                ErrorCode.INVALID_VALUE,
                "Item in a byte-length-prefixed array takes no input, so it can never fill the declared length",
                position=self._byte_offset,
            )
        frame.last_cursor = cursor
        return True

    def leave_frame(self, frame: "DecodeFrame") -> None:
        """End the frame. Raises unless its items filled it exactly."""
        if self._byte_offset != frame.end_byte or self._bit_offset != frame.end_bit:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, "Items do not fill the declared byte length", position=self._byte_offset)
        self.restore_view(frame.outer)

    def skip_frame(self, frame: "DecodeFrame") -> None:
        """End the frame whatever is left of it: decoding goes on behind it."""
        self._byte_offset = frame.end_byte
        self._bit_offset = frame.end_bit
        self.restore_view(frame.outer)

    def enter_region(self, region: "BitStreamDecoder") -> None:
        """Set up a decoder for a decompressed region.

        As in a frame, running out of bytes inside it means the data is
        malformed. It continues from what this decoder has used of the limits
        that hold for a whole decode; leave_region hands the result back, so that
        a region never gets a fresh allowance. Positions inside a region count
        from its start: for a run of the input itself, use enter_frame.
        """
        region._in_frame = True
        region._zero_width_items = self._zero_width_items
        region._decompressed_bytes = self._decompressed_bytes
        region._nesting_depth = self._nesting_depth

    def leave_region(self, region: "BitStreamDecoder") -> None:
        """Take over what the region's decoder has used of the limits."""
        self._zero_width_items = region._zero_width_items
        self._decompressed_bytes = region._decompressed_bytes

    def enter_nested(self) -> None:
        """Start decoding a value of a recursive type. The input decides how deep
        those go, so without a limit it could exhaust the stack."""
        if self._nesting_depth >= _max_nesting_depth:
            raise BinSchemaError(
                ErrorCode.INVALID_VALUE,
                f"Values are nested more than {_max_nesting_depth} levels deep (see set_max_nesting_depth)",
                position=self._byte_offset,
            )
        self._nesting_depth += 1

    def leave_nested(self) -> None:
        """End the value started by enter_nested."""
        self._nesting_depth -= 1

    def charge_decompressed(self, size: int, limit: int) -> None:
        """Count a region that expands to size bytes towards the limit for the
        whole decode. Called before decompressing it."""
        if self._decompressed_bytes + size > limit:
            raise BinSchemaError(
                ErrorCode.INVALID_VALUE,
                f"Compressed regions expand to more than {limit} bytes (see set_max_decompressed_size)",
                position=self._byte_offset,
            )
        self._decompressed_bytes += size

    def check_item_count(self, count: int, min_item_bits: int) -> int:
        """Validate an item count read from the input before decoding any items.

        min_item_bits is the least input one item can take: more items than the
        rest of the input can hold is an error. With 0 there is no such bound,
        and the loop calls next_item per item instead."""
        if count < 0:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"Invalid item count: {count}", position=self._byte_offset)
        if count * min_item_bits > self.remaining_bytes * 8:
            raise self._end_of_input()
        return count

    def next_item(self, cursor: int) -> int:
        """Called before each item of an array whose items may take no input,
        with the result of the previous call (-1 before the first item). Raises
        once the decode has seen more than MAX_ZERO_WIDTH_ITEMS items that took
        none."""
        position = self._byte_offset * 8 + self._bit_offset
        if position == cursor:
            self._zero_width_items += 1
            if self._zero_width_items > self.MAX_ZERO_WIDTH_ITEMS:
                raise BinSchemaError(ErrorCode.INVALID_VALUE, "Too many array items that take no input", position=self._byte_offset)
        return position

    @property
    def remaining_bytes(self) -> int:
        """Bytes left to read: inside a frame, up to its end."""
        return self._end - self._byte_offset

    def read_bit(self) -> int:
        if self._byte_offset >= self._end:
            raise self._end_of_input()

        current_byte = self._bytes[self._byte_offset]

        if self._bit_order == "msb_first":
            bit = (current_byte >> (7 - self._bit_offset)) & 1
        else:
            bit = (current_byte >> self._bit_offset) & 1

        self._bit_offset += 1
        if self._bit_offset == 8:
            self._byte_offset += 1
            self._bit_offset = 0

        return bit

    def read_signed_bits(self, size: int) -> int:
        """Read a two's complement number of `size` bits."""
        value = self.read_bits(size)
        return value - (1 << size) if value >> (size - 1) else value

    def read_bits(self, size: int) -> int:
        if size < 1 or size > 64:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"Invalid bit size: {size} (must be 1-64)")

        result = 0
        if self._bit_order == "lsb_first":
            for i in range(size):
                bit = self.read_bit()
                result |= (bit << i)
        else:
            for i in range(size - 1, -1, -1):
                bit = self.read_bit()
                result |= (bit << i)

        return result

    def read_uint8(self) -> int:
        if self._bit_offset == 0:
            if self._byte_offset >= self._end:
                raise self._end_of_input()
            val = self._bytes[self._byte_offset]
            self._byte_offset += 1
            return val
        else:
            result = 0
            for i in range(8):
                bit = self.read_bit()
                result |= (bit << i)
            return result

    def read_bytes_slice(self, n: int) -> bytes:
        if self._bit_offset != 0:
            raise BinSchemaError(ErrorCode.ALIGNMENT_REQUIRED, "read_bytes_slice requires byte alignment")
        if n < 0:
            raise BinSchemaError(ErrorCode.INVALID_VALUE, f"Invalid slice length: {n}", position=self._byte_offset)
        if self._byte_offset + n > self._end:
            raise self._end_of_input()
        result = self._bytes[self._byte_offset:self._byte_offset + n]
        self._byte_offset += n
        return result

    def read_terminated_bytes(self, unit: int) -> bytes:
        """Read up to the first code unit of `unit` bytes that is zero, and skip that."""
        data = bytearray()
        while True:
            data.append(self.read_uint8())
            if unit == 2:
                data.append(self.read_uint8())
            if data[-1] == 0 and data[-unit] == 0:
                return bytes(data[:-unit])

    def read_uint16(self, endianness: Endianness) -> int:
        if self._bit_offset == 0 and self._byte_offset + 2 <= self._end:
            b0 = self._bytes[self._byte_offset]
            b1 = self._bytes[self._byte_offset + 1]
            self._byte_offset += 2
            if endianness == "big_endian":
                return (b0 << 8) | b1
            else:
                return b0 | (b1 << 8)
        if endianness == "big_endian":
            high = self.read_uint8()
            low = self.read_uint8()
            return (high << 8) | low
        else:
            low = self.read_uint8()
            high = self.read_uint8()
            return (high << 8) | low

    def read_uint32(self, endianness: Endianness) -> int:
        if self._bit_offset == 0 and self._byte_offset + 4 <= self._end:
            b = self._bytes[self._byte_offset:self._byte_offset + 4]
            self._byte_offset += 4
            if endianness == "big_endian":
                return (b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]
            else:
                return b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)
        if endianness == "big_endian":
            b0 = self.read_uint8()
            b1 = self.read_uint8()
            b2 = self.read_uint8()
            b3 = self.read_uint8()
            return (b0 << 24) | (b1 << 16) | (b2 << 8) | b3
        else:
            b0 = self.read_uint8()
            b1 = self.read_uint8()
            b2 = self.read_uint8()
            b3 = self.read_uint8()
            return (b3 << 24) | (b2 << 16) | (b1 << 8) | b0

    def read_uint64(self, endianness: Endianness) -> int:
        if endianness == "big_endian":
            result = 0
            for i in range(8):
                result = (result << 8) | self.read_uint8()
            return result
        else:
            result = 0
            for i in range(8):
                result |= (self.read_uint8() << (i * 8))
            return result

    def read_int8(self) -> int:
        unsigned = self.read_uint8()
        return unsigned - 256 if unsigned > 127 else unsigned

    def read_int16(self, endianness: Endianness) -> int:
        unsigned = self.read_uint16(endianness)
        return unsigned - 65536 if unsigned > 32767 else unsigned

    def read_int32(self, endianness: Endianness) -> int:
        unsigned = self.read_uint32(endianness)
        return unsigned - 4294967296 if unsigned > 2147483647 else unsigned

    def read_int64(self, endianness: Endianness) -> int:
        unsigned = self.read_uint64(endianness)
        max_val = 1 << 63
        return unsigned - (1 << 64) if unsigned >= max_val else unsigned

    def read_float32(self, endianness: Endianness) -> float:
        data = bytes([self.read_uint8() for _ in range(4)])
        fmt = "<f" if endianness == "little_endian" else ">f"
        return struct.unpack(fmt, data)[0]

    def read_float64(self, endianness: Endianness) -> float:
        data = bytes([self.read_uint8() for _ in range(8)])
        fmt = "<d" if endianness == "little_endian" else ">d"
        return struct.unpack(fmt, data)[0]

    def read_varlength_der(self) -> int:
        first_byte = self.read_uint8()
        if first_byte < 0x80:
            return first_byte

        num_bytes = first_byte & 0x7F
        if num_bytes == 0:
            raise BinSchemaError(ErrorCode.INVALID_ENCODING, "DER indefinite length (0x80) not supported")
        if num_bytes > 8:
            raise BinSchemaError(ErrorCode.INVALID_ENCODING, f"DER length too large: {num_bytes} bytes (max 8 supported)")

        value = 0
        for _ in range(num_bytes):
            value = (value << 8) | self.read_uint8()
        if value < 128 or value >> (8 * (num_bytes - 1)) == 0:
            raise BinSchemaError(ErrorCode.INVALID_ENCODING, "DER length encoding is not minimal")
        return value

    def read_varlength_leb128(self) -> int:
        return self._read_leb128(canonical=False)

    def read_varlength_leb128_canonical(self) -> int:
        """Canonical LEB128: the bytes of minimal LEB128 and nothing else.

        Rejects over-long forms (a multi-byte encoding whose last byte is 0x00)
        and values above 64 bits, so each value has exactly one encoding.
        """
        return self._read_leb128(canonical=True)

    def _read_leb128(self, canonical: bool) -> int:
        # Unsigned LEB128 limited to 64 bits. The tenth byte may only carry
        # bit 63; later bytes may only pad (plain form), and are an error in
        # canonical form.
        result = 0
        index = 0
        while True:
            byte = self.read_uint8()
            payload = byte & 0x7F
            allowed = 0x7F if index < 9 else (0x01 if index == 9 else 0x00)
            if payload & ~allowed or (canonical and index == 9 and byte & 0x80):
                raise BinSchemaError(ErrorCode.INVALID_ENCODING, "LEB128 value too large (exceeds 64 bits)")
            if index < 10:
                result |= payload << (7 * index)
            if (byte & 0x80) == 0:
                if canonical and byte == 0 and index > 0:
                    raise BinSchemaError(ErrorCode.INVALID_ENCODING, "LEB128 encoding is not minimal (over-long form)")
                return result
            index += 1

    def read_varlength_ebml(self) -> int:
        first_byte = self.read_uint8()
        width = 1
        mask = 0x80
        while width <= 8 and (first_byte & mask) == 0:
            width += 1
            mask >>= 1
        if width > 8:
            raise BinSchemaError(ErrorCode.INVALID_ENCODING, "EBML VINT: no marker bit found in first byte")

        value = first_byte & (mask - 1)
        for _ in range(1, width):
            value = (value << 8) | self.read_uint8()
        return value

    def read_varlength_vlq(self) -> int:
        result = 0
        bytes_read = 0
        while True:
            if bytes_read >= 4:
                raise BinSchemaError(ErrorCode.INVALID_ENCODING, "VLQ value too large (exceeds 4 bytes)")
            byte = self.read_uint8()
            bytes_read += 1
            result = (result << 7) | (byte & 0x7F)
            if (byte & 0x80) == 0:
                break
        return result

    def read_varlength_zigzag(self) -> int:
        # Reuse the 64-bit LEB128 reader so bit-64 overflow is caught uniformly.
        encoded = self._read_leb128(canonical=False)
        return (encoded >> 1) ^ -(encoded & 1)

    def read_varlength_sleb128(self) -> int:
        result = 0
        index = 0
        while True:
            byte = self.read_uint8()
            payload = byte & 0x7F
            if index == 9:
                # Tenth byte carries only bit 63 (sign bit) + 6 sign-extension bits.
                if (byte & 0x80) or payload not in (0x00, 0x7F):
                    raise BinSchemaError(ErrorCode.INVALID_ENCODING, "SLEB128 value too large (exceeds 64 bits)")
                if payload == 0x7F:
                    result |= -(1 << 63)
                return result
            result |= payload << (7 * index)
            if (byte & 0x80) == 0:
                if byte & 0x40:
                    result |= -(1 << (7 * (index + 1)))
                return result
            index += 1

    @property
    def position(self) -> int:
        return self._byte_offset

    def seek(self, offset: int) -> None:
        if offset < 0 or offset > self._end:
            raise BinSchemaError(ErrorCode.OUT_OF_BOUNDS, f"Seek offset {offset} out of bounds (valid range: 0-{self._end})")
        self._byte_offset = offset
        self._bit_offset = 0

    def push_position(self) -> None:
        if len(self._saved_positions) >= self.MAX_POSITION_STACK_DEPTH:
            raise BinSchemaError(ErrorCode.STACK_OVERFLOW, f"Position stack overflow: maximum depth of {self.MAX_POSITION_STACK_DEPTH} exceeded")
        self._saved_positions.append((self._byte_offset, self._bit_offset))

    def pop_position(self) -> None:
        if not self._saved_positions:
            raise BinSchemaError(ErrorCode.STACK_OVERFLOW, "Position stack underflow: attempted to pop from empty stack")
        self._byte_offset, self._bit_offset = self._saved_positions.pop()

    def peek_uint8(self) -> int:
        if self._bit_offset != 0:
            raise BinSchemaError(ErrorCode.ALIGNMENT_REQUIRED, f"Peek not byte-aligned: bit offset is {self._bit_offset} (must be 0)")
        if self._byte_offset >= self._end:
            raise self._end_of_input()
        return self._bytes[self._byte_offset]

    def peek_uint16(self, endianness: Endianness) -> int:
        if self._bit_offset != 0:
            raise BinSchemaError(ErrorCode.ALIGNMENT_REQUIRED, f"Peek not byte-aligned: bit offset is {self._bit_offset} (must be 0)")
        if self._byte_offset + 2 > self._end:
            raise self._end_of_input()
        b0 = self._bytes[self._byte_offset]
        b1 = self._bytes[self._byte_offset + 1]
        if endianness == "big_endian":
            return (b0 << 8) | b1
        else:
            return b0 | (b1 << 8)

    def peek_uint32(self, endianness: Endianness) -> int:
        if self._bit_offset != 0:
            raise BinSchemaError(ErrorCode.ALIGNMENT_REQUIRED, f"Peek not byte-aligned: bit offset is {self._bit_offset} (must be 0)")
        if self._byte_offset + 4 > self._end:
            raise self._end_of_input()
        b = self._bytes[self._byte_offset:self._byte_offset + 4]
        if endianness == "big_endian":
            return (b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]
        else:
            return b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)

    def peek_uint8_at(self, offset: int) -> int:
        """Peek a byte `offset` bytes ahead of the current position without
        advancing. Used by signature-terminated arrays (which look for a
        multi-byte marker that begins the next element's encoded form)."""
        if self._bit_offset != 0:
            raise BinSchemaError(ErrorCode.ALIGNMENT_REQUIRED, f"Peek not byte-aligned: bit offset is {self._bit_offset} (must be 0)")
        idx = self._byte_offset + offset
        if idx < 0:
            raise BinSchemaError(ErrorCode.OUT_OF_BOUNDS, f"Peek before the start of the input: {idx}", position=idx)
        if idx >= self._end:
            raise self._end_of_input()
        return self._bytes[idx]

    def has_more(self) -> bool:
        return self._byte_offset < self._end or self._bit_offset > 0


class SeekableBitStreamDecoder(BitStreamDecoder):
    """BitStreamDecoder with random-access support.

    In Python, this is identical to BitStreamDecoder since we always
    have the full buffer. This class exists for API compatibility with
    generated code that references SeekableBitStreamDecoder.
    """
    pass
