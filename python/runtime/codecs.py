"""Codec registry for ``compressed`` regions.

A ``compressed`` field serializes its inner type to a buffer, runs it through a
named codec, and frames the result. Built-in codecs:

  - ``store``   - identity passthrough (no compression).
  - ``deflate`` - raw DEFLATE (RFC 1951), via :mod:`zlib` with ``wbits=-15``.
  - ``gzip``    - gzip container (RFC 1952), one member per region.

The registry is pluggable: register additional codecs (zstd, lz4, snappy, ...)
with :func:`register_codec` before encoding/decoding. Generated code calls
:func:`resolve_codec` to encode and :func:`decompress_region` to decode; an
unknown name raises a :class:`BinSchemaError` so the failure is loud rather than
silently producing wrong bytes.
"""

from __future__ import annotations

import gzip
import zlib
from abc import ABC, abstractmethod
from typing import TYPE_CHECKING

from .errors import BinSchemaError, ErrorCode

if TYPE_CHECKING:
    from .bitstream import BitStreamDecoder  # which itself imports this module


class Codec(ABC):
    """A codec transforms a byte buffer in both directions."""

    @abstractmethod
    def compress(self, data: bytes) -> bytes:
        """Transform inner-encoded bytes into the wire representation."""

    @abstractmethod
    def decompress(self, data: bytes, expected_size: int) -> bytes:
        """Reverse :meth:`compress`.

        ``expected_size`` is the size the input declares for the output. It is
        within the limit of :func:`set_max_decompressed_size`, but the data may
        still expand to something else entirely: an implementation should stop
        once it has produced more than ``expected_size`` bytes. Whatever it
        returns is checked against the declared size, and whatever it raises is
        reported as INVALID_ENCODING.
        """


def _inflate_exact(data: bytes, expected_size: int, wbits: int) -> tuple[bytes, bytes]:
    """Expand a whole DEFLATE stream to exactly ``expected_size`` bytes. Returns
    the output and whatever follows the stream."""
    decompressor = zlib.decompressobj(wbits=wbits)
    # One byte more than declared is enough to tell that there is too much.
    out = decompressor.decompress(data, expected_size + 1)
    if len(out) != expected_size:
        actual = "more" if len(out) > expected_size else str(len(out))
        raise BinSchemaError(ErrorCode.INVALID_ENCODING, f"Decompressed size mismatch: expected {expected_size}, got {actual}")
    if not decompressor.eof:
        raise BinSchemaError(ErrorCode.INVALID_ENCODING, "Compressed data ends before its end marker")
    return out, decompressor.unused_data


class StoreCodec(Codec):
    def compress(self, data: bytes) -> bytes:
        return bytes(data)

    def decompress(self, data: bytes, expected_size: int) -> bytes:
        return bytes(data)


class DeflateCodec(Codec):
    def compress(self, data: bytes) -> bytes:
        # Raw DEFLATE (RFC 1951): wbits=-15 strips the zlib header/checksum so
        # the output matches Go's compress/flate and Rust's flate2 raw deflate.
        compressor = zlib.compressobj(level=zlib.Z_DEFAULT_COMPRESSION, wbits=-15)
        out = compressor.compress(bytes(data))
        out += compressor.flush()
        return out

    def decompress(self, data: bytes, expected_size: int) -> bytes:
        return _inflate_exact(bytes(data), expected_size, -15)[0]


class GzipCodec(Codec):
    def compress(self, data: bytes) -> bytes:
        return gzip.compress(bytes(data))

    def decompress(self, data: bytes, expected_size: int) -> bytes:
        # wbits=31 expects a gzip header, and verifies the checksum in the trailer.
        out, rest = _inflate_exact(bytes(data), expected_size, 31)
        if rest:
            raise BinSchemaError(ErrorCode.INVALID_ENCODING, f"{len(rest)} bytes after the gzip member")
        return out


_REGISTRY: dict[str, Codec] = {
    "store": StoreCodec(),
    "deflate": DeflateCodec(),
    "gzip": GzipCodec(),
}


def register_codec(name: str, codec: Codec) -> None:
    """Register (or override) a codec by name.

    Use for codecs that aren't built in (zstd/lz4/snappy/...) by wrapping the
    library of your choice in a :class:`Codec`.
    """
    _REGISTRY[name] = codec


def resolve_codec(name: str) -> Codec:
    """Resolve a codec by name.

    Raises :class:`BinSchemaError` if the name isn't a built-in and hasn't been
    registered.
    """
    codec = _REGISTRY.get(name)
    if codec is None:
        raise BinSchemaError(
            ErrorCode.INVALID_ENCODING,
            f"no codec registered for '{name}' (built-in: store, deflate, gzip)",
        )
    return codec

DEFAULT_MAX_DECOMPRESSED_SIZE = 256 * 1024 * 1024

_max_decompressed_size = DEFAULT_MAX_DECOMPRESSED_SIZE


def set_max_decompressed_size(size: int) -> None:
    """Set how many bytes the ``compressed`` regions of one decode may expand to
    in all, nested regions included.

    Applies to every decode from now on. The default is 256 MiB; a region that
    would exceed the limit fails with INVALID_VALUE before anything is
    decompressed.
    """
    global _max_decompressed_size
    if size < 0:
        raise BinSchemaError(ErrorCode.INVALID_VALUE, f"Invalid decompressed size limit: {size}")
    _max_decompressed_size = size


def decompress_region(decoder: BitStreamDecoder, codec_name: str, uncompressed_size: int, compressed_length: int) -> bytes:
    """Read the ``compressed_length`` bytes of a region from ``decoder`` and
    expand them to exactly ``uncompressed_size`` bytes. Both sizes come from the
    input."""
    decoder.charge_decompressed(uncompressed_size, _max_decompressed_size)
    compressed = decoder.read_bytes_slice(compressed_length)
    codec = resolve_codec(codec_name)
    try:
        out = codec.decompress(compressed, uncompressed_size)
    except BinSchemaError:
        raise
    except Exception as error:
        raise BinSchemaError(ErrorCode.INVALID_ENCODING, f"Cannot decompress ({codec_name}): {error}") from error
    if len(out) != uncompressed_size:
        raise BinSchemaError(ErrorCode.INVALID_ENCODING, f"Decompressed size mismatch: expected {uncompressed_size}, got {len(out)}")
    return out
