"""Runtime tests for decompressing regions whose sizes come from the input.

Run from python/: uv run python -m unittest test.test_codecs
"""

import unittest

from runtime import BinSchemaError, BitStreamDecoder, Codec, ErrorCode, register_codec, resolve_codec, set_max_decompressed_size
from runtime.codecs import DEFAULT_MAX_DECOMPRESSED_SIZE, decompress_region


class CountingCodec(Codec):
    calls = 0

    def compress(self, data):
        return data

    def decompress(self, data, expected_size):
        self.calls += 1
        raise ValueError("custom failure")


class CodecsTest(unittest.TestCase):
    def tearDown(self):
        set_max_decompressed_size(DEFAULT_MAX_DECOMPRESSED_SIZE)

    def assert_fails(self, code, call, *args):
        with self.assertRaises(BinSchemaError) as raised:
            call(*args)
        self.assertEqual(raised.exception.code, code)

    def test_declared_size_must_match(self):
        data = b"binschema " * 1000
        for name in ("store", "deflate", "gzip"):
            wire = resolve_codec(name).compress(data)

            def read(size):
                return decompress_region(BitStreamDecoder(wire), name, size, len(wire))

            self.assertEqual(read(len(data)), data)
            for size in (0, len(data) - 1, len(data) + 1, 200 << 20):
                self.assert_fails(ErrorCode.INVALID_ENCODING, read, size)
            self.assert_fails(ErrorCode.INVALID_VALUE, read, 1 << 64)

    def test_limit_covers_the_whole_decode(self):
        set_max_decompressed_size(10)
        decoder = BitStreamDecoder(bytes(64))
        decompress_region(decoder, "store", 6, 6)
        # A region of its own continues the count, and hands it back.
        region = BitStreamDecoder(bytes(64))
        decoder.enter_region(region)
        decompress_region(region, "store", 4, 4)
        decoder.leave_region(region)
        decompress_region(decoder, "store", 0, 0)
        self.assert_fails(ErrorCode.INVALID_VALUE, decompress_region, decoder, "store", 1, 1)

    def test_custom_codec(self):
        set_max_decompressed_size(10)
        codec = CountingCodec()
        register_codec("counting-test", codec)
        decoder = BitStreamDecoder(bytes(64))
        self.assert_fails(ErrorCode.INVALID_VALUE, decompress_region, decoder, "counting-test", 11, 1)
        self.assertEqual(codec.calls, 0)
        self.assert_fails(ErrorCode.INVALID_ENCODING, decompress_region, decoder, "counting-test", 1, 1)

    def test_gzip_region_is_one_complete_member(self):
        codec = resolve_codec("gzip")
        wire = codec.compress(b"payload")
        for bad in (wire + wire, wire + b"\0", wire[:-4]):
            self.assert_fails(ErrorCode.INVALID_ENCODING, codec.decompress, bad, 7)

    def test_running_out_inside_a_region_is_not_recoverable(self):
        decoder = BitStreamDecoder(bytes(4))
        region = BitStreamDecoder(bytes(1))
        decoder.enter_region(region)
        self.assert_fails(ErrorCode.INVALID_VALUE, region.read_uint16, "big_endian")


if __name__ == "__main__":
    unittest.main()
