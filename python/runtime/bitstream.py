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
from typing import Literal
from .errors import BinSchemaError, ErrorCode
# Re-exported so generated code (and the test harness, which rewrites the
# runtime import to `runtime.bitstream`) can pull the codec registry from a
# single module name.
from .codecs import resolve_codec, register_codec, decompress_region, Codec

Endianness = Literal["big_endian", "little_endian"]


def compute_crc32(data: bytes | bytearray) -> int:
    """Compute CRC32 checksum, returning unsigned 32-bit value."""
    return zlib.crc32(data) & 0xFFFFFFFF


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
    """Decode bytes to a string, converting Python's UnicodeDecodeError into
    a BinSchemaError tagged with ErrorCode.INVALID_UTF8. Codegen calls this
    instead of `bytes.decode(...)` so that consumers across languages can
    pattern-match on a stable error code rather than catching language-
    specific exception types."""
    try:
        return data.decode(encoding)
    except UnicodeDecodeError as e:
        raise BinSchemaError(
            ErrorCode.INVALID_UTF8,
            f"Invalid {encoding} bytes: {e.reason} at position {e.start}",
        ) from e


_MAX_LENGTH = {
    "uint8": 0xFF,
    "uint16": 0xFFFF,
    "uint32": 0xFFFFFFFF,
    "uint64": 0xFFFFFFFFFFFFFFFF,
}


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


def _resolve_deferred_patches(encoder, patches, array_offsets, array_iterations):
    """Try to resolve deferred selector-target position_of patches against
    the current ctx state. Returns the list of still-unresolved patches.

    Each patch is a dict with:
      local_offset:  byte position in `encoder._bytes` to patch
      patch_type:    "uint8" | "uint16" | "uint32" | "uint64"
      endianness:    "big_endian" | "little_endian"
      alignment:     1 (default) or higher for aligned positions
      target_spec:   the unparsed target string, e.g. "../items[first<T>]"

    Patches that successfully resolve are written into `encoder._bytes` via
    patch_length, which fails if the field cannot hold the value. Unresolved
    ones (e.g. target array not yet encoded) are returned so the next outer
    encoder gets another shot.
    """
    import re
    remaining = []
    for p in patches:
        # Skip patches whose local_offset is into a different encoder buffer.
        # owner_encoder is tagged at registration time and re-pointed when the
        # sub-encoder bytes get spliced into the parent. We only resolve here
        # if we are the owner.
        owner = p.get("owner_encoder")
        if owner is not None and owner is not encoder:
            remaining.append(p)
            continue
        # Parent-ref patches: look up the field offset in the captured parent
        # dict by reference. Resolves once the parent records the offset.
        if p.get("operation") == "sum_of_sizes":
            total = 0
            all_done = True
            for pdict, pname in p.get("parent_field_targets", []):
                if pname not in pdict:
                    all_done = False
                    break
                start, end = pdict[pname]["start"], pdict[pname].get("end")
                if end is None:  # still being written
                    all_done = False
                    break
                total += end - start
            if not all_done:
                remaining.append(p)
                continue
            encoder.patch_length(p["local_offset"], total, p["patch_type"], p["endianness"])
            continue
        if "parent_field_dict" in p:
            pdict = p["parent_field_dict"]
            pname = p["parent_field_name"]
            op = p.get("operation", "position")
            if pname in pdict:
                start, end = pdict[pname]["start"], pdict[pname].get("end")
                if op == "crc32":
                    if end is None:  # still being written
                        remaining.append(p)
                        continue
                    resolved = zlib.crc32(bytes(encoder._bytes[start:end])) & 0xFFFFFFFF
                else:
                    resolved = start
                    alignment = p.get("alignment", 1)
                    if alignment > 1:
                        resolved = resolved + ((alignment - (resolved % alignment)) % alignment)
                encoder.patch_length(p["local_offset"], resolved, p["patch_type"], p["endianness"])
                continue
            else:
                remaining.append(p)
                continue
        target = p.get("target_spec", "")
        resolved = None
        found = True
        m_fl = re.match(r"^(?:\.\./)*([^[]+)\[(first|last)<(\w+)>\](.*)$", target)
        m_co = re.match(r"^(?:\.\./)*([^[]+)\[corresponding<(\w+)>\](.*)$", target)
        if m_fl:
            arr_name = m_fl.group(1)
            selector = m_fl.group(2)
            filter_type = m_fl.group(3)
            entries = array_offsets.get(arr_name)
            iter_state = array_iterations.get(arr_name, {})
            # If the array hasn't started encoding OR is still mid-iteration,
            # defer resolution — the outer encoder will retry once the array
            # is fully encoded.
            if entries is None or not iter_state.get("done", False):
                remaining.append(p)
                continue
            iterable = entries if selector == "first" else reversed(entries)
            for off, item in iterable:
                t = item.get("type") if isinstance(item, dict) else None
                if t is None or t == filter_type:
                    resolved = off
                    break
            if resolved is None:
                # Array exists, fully encoded, but no matching item — sentinel.
                found = False
                resolved = _not_found_position(p["patch_type"])
        elif m_co:
            arr_name = m_co.group(1)
            filter_type = m_co.group(2)
            entries = array_offsets.get(arr_name)
            iter_state = array_iterations.get(arr_name, {})
            # For corresponding<T>, we can resolve mid-iteration because the
            # current item's typeIndices counter already reflects its index;
            # but at minimum the array's first entry must exist.
            if entries is None:
                remaining.append(p)
                continue
            target_idx = iter_state.get("typeIndices", {}).get(filter_type, 1) - 1
            count = 0
            for off, item in entries:
                t = item.get("type") if isinstance(item, dict) else None
                if t is None or t == filter_type:
                    if count == target_idx:
                        resolved = off
                        break
                    count += 1
            if resolved is None:
                if not iter_state.get("done", False):
                    # Target occurrence not yet encoded — try again later.
                    remaining.append(p)
                    continue
                found = False
                resolved = _not_found_position(p["patch_type"])
        else:
            # Not a selector target — let the caller handle it (e.g. plain ../field
            # parent refs which are not deferred-patched).
            remaining.append(p)
            continue

        if resolved is None:
            remaining.append(p)
            continue

        # Apply alignment.
        alignment = p.get("alignment", 1)
        if alignment > 1 and found:
            resolved = resolved + ((alignment - (resolved % alignment)) % alignment)

        encoder.patch_length(p["local_offset"], resolved, p["patch_type"], p["endianness"])
    return remaining


BitOrder = Literal["msb_first", "lsb_first"]


class BitStreamEncoder:
    """Write bits to a byte stream."""

    def __init__(self, bit_order: BitOrder = "msb_first"):
        self._bytes: list[int] = []
        self._current_byte: int = 0
        self._bit_offset: int = 0  # Bits used in current_byte (0-7)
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

        value = value & ((1 << size) - 1)

        if self._bit_order == "lsb_first":
            for i in range(size):
                self._write_bit((value >> i) & 1)
        else:
            for i in range(size - 1, -1, -1):
                self._write_bit((value >> i) & 1)

    def write_uint8(self, value: int) -> None:
        if self._bit_offset == 0:
            self._bytes.append(value & 0xFF)
        else:
            for i in range(8):
                self._write_bit((value >> i) & 1)

    def write_uint16(self, value: int, endianness: Endianness) -> None:
        if endianness == "big_endian":
            self.write_uint8((value >> 8) & 0xFF)
            self.write_uint8(value & 0xFF)
        else:
            self.write_uint8(value & 0xFF)
            self.write_uint8((value >> 8) & 0xFF)

    def write_uint32(self, value: int, endianness: Endianness) -> None:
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
        if endianness == "big_endian":
            for i in range(7, -1, -1):
                self.write_uint8((value >> (i * 8)) & 0xFF)
        else:
            for i in range(8):
                self.write_uint8((value >> (i * 8)) & 0xFF)

    def write_int8(self, value: int) -> None:
        unsigned = (256 + value) if value < 0 else value
        self.write_uint8(unsigned)

    def write_int16(self, value: int, endianness: Endianness) -> None:
        unsigned = (65536 + value) if value < 0 else value
        self.write_uint16(unsigned, endianness)

    def write_int32(self, value: int, endianness: Endianness) -> None:
        unsigned = (4294967296 + value) if value < 0 else value
        self.write_uint32(unsigned & 0xFFFFFFFF, endianness)

    def write_int64(self, value: int, endianness: Endianness) -> None:
        unsigned = ((1 << 64) + value) if value < 0 else value
        self.write_uint64(unsigned, endianness)

    def write_float32(self, value: float, endianness: Endianness) -> None:
        fmt = "<f" if endianness == "little_endian" else ">f"
        data = struct.pack(fmt, value)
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

    @property
    def byte_offset(self) -> int:
        return len(self._bytes)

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

    def patch_length(self, offset: int, value: int, length_type: str, endianness: Endianness) -> None:
        """write_length for a value that was not known yet when its field was
        written: overwrites the placeholder at `offset`."""
        _check_length(value, length_type)
        if length_type == "uint8":
            self.patch_uint8(offset, value)
        elif length_type == "uint16":
            self.patch_uint16(offset, value, endianness)
        elif length_type == "uint32":
            self.patch_uint32(offset, value, endianness)
        else:
            self.patch_uint64(offset, value, endianness)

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

    def whole_byte_length(self) -> int:
        """The encoded length in bytes. Fails if the last byte is only partly
        written: such content has no byte length to put in a length prefix."""
        if self._bit_offset > 0:
            raise BinSchemaError(
                ErrorCode.ALIGNMENT_REQUIRED,
                f"Length-prefixed content ends {self._bit_offset} bits into a byte",
            )
        return len(self._bytes)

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

    def enter_region(self, region: "BitStreamDecoder") -> None:
        """Set up a decoder for part of the value whose bytes are all there: a
        decompressed region, or a run of the input.

        As in a frame, running out of bytes inside it means the data is
        malformed. It continues from what this decoder has used of the limits
        that hold for a whole decode; leave_region hands the result back, so that
        splitting up the input never gets it a fresh allowance.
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
            raise BinSchemaError(ErrorCode.INVALID_VALUE, "Position stack underflow: attempted to pop from empty stack")
        self._byte_offset, self._bit_offset = self._saved_positions.pop()

    def peek_uint8(self) -> int:
        if self._bit_offset != 0:
            raise BinSchemaError(ErrorCode.ALIGNMENT_REQUIRED, f"Peek not byte-aligned: bit offset is {self._bit_offset} (must be 0)")
        if self._byte_offset >= self._end:
            raise BinSchemaError(ErrorCode.OUT_OF_BOUNDS, f"Peek out of bounds at offset {self._byte_offset} (buffer size: {self._end})", position=self._byte_offset)
        return self._bytes[self._byte_offset]

    def peek_uint16(self, endianness: Endianness) -> int:
        if self._bit_offset != 0:
            raise BinSchemaError(ErrorCode.ALIGNMENT_REQUIRED, f"Peek not byte-aligned: bit offset is {self._bit_offset} (must be 0)")
        if self._byte_offset + 2 > self._end:
            raise BinSchemaError(ErrorCode.OUT_OF_BOUNDS, f"Peek out of bounds at offset {self._byte_offset} (buffer size: {self._end})", position=self._byte_offset)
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
            raise BinSchemaError(ErrorCode.OUT_OF_BOUNDS, f"Peek out of bounds at offset {self._byte_offset} (buffer size: {self._end})", position=self._byte_offset)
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
        if idx < 0 or idx >= self._end:
            raise BinSchemaError(ErrorCode.OUT_OF_BOUNDS, f"Peek out of bounds at offset {idx} (buffer size: {self._end})", position=idx)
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
