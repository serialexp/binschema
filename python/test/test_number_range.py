"""Runtime tests for numbers at and beyond the edges of their fields.

Run from python/: uv run python -m unittest test.test_number_range
"""

import math
import unittest

from runtime import BinSchemaError, BitStreamDecoder, BitStreamEncoder, ErrorCode

BIG = "big_endian"

# Writer, lowest and highest value, size in bytes
INTEGER_WRITERS = {
    "uint8": (lambda e, v: e.write_uint8(v), 0, 0xFF, 1),
    "uint16": (lambda e, v: e.write_uint16(v, BIG), 0, 0xFFFF, 2),
    "uint32": (lambda e, v: e.write_uint32(v, BIG), 0, 2**32 - 1, 4),
    "uint64": (lambda e, v: e.write_uint64(v, BIG), 0, 2**64 - 1, 8),
    "int8": (lambda e, v: e.write_int8(v), -(2**7), 2**7 - 1, 1),
    "int16": (lambda e, v: e.write_int16(v, BIG), -(2**15), 2**15 - 1, 2),
    "int32": (lambda e, v: e.write_int32(v, BIG), -(2**31), 2**31 - 1, 4),
    "int64": (lambda e, v: e.write_int64(v, BIG), -(2**63), 2**63 - 1, 8),
    "24 bits": (lambda e, v: e.write_bits(v, 24), 0, 2**24 - 1, 3),
    "24 signed bits": (lambda e, v: e.write_signed_bits(v, 24), -(2**23), 2**23 - 1, 3),
}


class NumberRangeTest(unittest.TestCase):
    def assert_refused(self, write, value):
        encoder = BitStreamEncoder()
        with self.assertRaises(BinSchemaError) as raised:
            write(encoder, value)
        self.assertEqual(raised.exception.code, ErrorCode.INVALID_VALUE)
        self.assertEqual(bytes(encoder.finish()), b"")

    def test_integers(self):
        for name, (write, lowest, highest, size) in INTEGER_WRITERS.items():
            with self.subTest(name):
                self.assert_refused(write, lowest - 1)
                self.assert_refused(write, highest + 1)
                for value in (lowest, highest):
                    encoder = BitStreamEncoder()
                    write(encoder, value)
                    self.assertEqual(bytes(encoder.finish()), value.to_bytes(size, "big", signed=lowest < 0))

    def test_signed_bits_keep_their_sign(self):
        for size in (1, 5, 64):
            for value in (-(1 << (size - 1)), (1 << (size - 1)) - 1):
                encoder = BitStreamEncoder()
                encoder.write_signed_bits(value, size)
                self.assertEqual(BitStreamDecoder(encoder.finish()).read_signed_bits(size), value)

    def test_signed_bits_of_no_width(self):
        for size in (-1, 0, 65):
            self.assert_refused(lambda e, v, size=size: e.write_signed_bits(v, size), 0)

    def test_float32(self):
        def write(encoder, value):
            encoder.write_float32(value, BIG)

        self.assert_refused(write, 2.0**128)
        self.assert_refused(write, -(2.0**128))
        for value in ((2 - 2.0**-23) * 2.0**127, math.inf, -math.inf, math.nan):
            write(BitStreamEncoder(), value)


if __name__ == "__main__":
    unittest.main()
