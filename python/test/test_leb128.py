"""Runtime tests for LEB128 decoding: canonical form and the 64-bit limit.

Run from python/: uv run python -m unittest test.test_leb128
"""

import unittest

from runtime import BinSchemaError, BitStreamDecoder, BitStreamEncoder, ErrorCode

U64_MAX = (1 << 64) - 1
U64_MAX_LEB = [0xFF] * 9 + [0x01]


def read_leb(data, canonical):
    decoder = BitStreamDecoder(data)
    if canonical:
        return decoder.read_varlength_leb128_canonical()
    return decoder.read_varlength_leb128()


class Leb128Test(unittest.TestCase):
    def assert_invalid(self, data, canonical):
        with self.assertRaises(BinSchemaError) as raised:
            read_leb(data, canonical)
        self.assertEqual(raised.exception.code, ErrorCode.INVALID_ENCODING)

    def test_canonical_round_trips_minimal_forms(self):
        for value in [0, 127, 128, 16383, 16384, U64_MAX]:
            encoder = BitStreamEncoder()
            encoder.write_varlength_leb128(value)
            self.assertEqual(read_leb(encoder.finish(), True), value)
        self.assertEqual(read_leb(U64_MAX_LEB, True), U64_MAX)

    def test_canonical_rejects_over_long_forms(self):
        for data in [[0x80, 0x00], [0x81, 0x00], [0xFF, 0x00], [0x80, 0x80, 0x00]]:
            self.assert_invalid(data, True)
            # Plain LEB128 accepts the padded form.
            read_leb(data, False)

    def test_rejects_values_above_64_bits(self):
        tenth_too_big = [0xFF] * 9 + [0x02]
        padded_past_ten = [0x80] * 10 + [0x01]
        for data in [tenth_too_big, padded_past_ten]:
            self.assert_invalid(data, False)
            self.assert_invalid(data, True)
        # An eleventh byte is never canonical, even one that carries no bits.
        eleven_bytes = [0xFF] * 9 + [0x81, 0x00]
        self.assert_invalid(eleven_bytes, True)
        self.assertEqual(read_leb(eleven_bytes, False), U64_MAX)

    def test_sleb128_i64_extremes_and_overflow(self):
        i64_min = -(1 << 63)
        i64_max = (1 << 63) - 1
        for value in [i64_min, i64_max, -1, 0]:
            enc = BitStreamEncoder()
            enc.write_varlength_sleb128(value)
            dec = BitStreamDecoder(enc.finish())
            self.assertEqual(dec.read_varlength_sleb128(), value)
        for bad in [
            [0x80] * 9 + [0x01],
            [0xFF] * 9 + [0x7E],
            [0x80] * 10 + [0x00],
        ]:
            with self.assertRaises(BinSchemaError) as raised:
                BitStreamDecoder(bad).read_varlength_sleb128()
            self.assertEqual(raised.exception.code, ErrorCode.INVALID_ENCODING)

    def test_der_up_to_8_bytes(self):
        for value in [0x80000000, 0x100000000, U64_MAX]:
            enc = BitStreamEncoder()
            enc.write_varlength_der(value)
            dec = BitStreamDecoder(enc.finish())
            self.assertEqual(dec.read_varlength_der(), value)
        with self.assertRaises(BinSchemaError) as raised:
            BitStreamDecoder([0x89] + [0] * 9).read_varlength_der()
        self.assertEqual(raised.exception.code, ErrorCode.INVALID_ENCODING)

    def test_der_rejects_lengths_with_a_shorter_encoding(self):
        for data in [[0x81, 0x7F], [0x81, 0x00], [0x82, 0x00, 0x80]]:
            with self.assertRaises(BinSchemaError) as raised:
                BitStreamDecoder(data).read_varlength_der()
            self.assertEqual(raised.exception.code, ErrorCode.INVALID_ENCODING)

    def test_writers_reject_values_out_of_range(self):
        u64 = 1 << 64
        for method, values in {
            "write_varlength_der": [-1, u64],
            "write_varlength_leb128": [-1, u64],
            "write_varlength_ebml": [-1, (1 << 56) - 1, u64],
            "write_varlength_vlq": [-1, 0x10000000],
            "write_varlength_zigzag": [1 << 63, -(1 << 63) - 1],
            "write_varlength_sleb128": [1 << 63, -(1 << 63) - 1],
        }.items():
            for value in values:
                with self.subTest(method=method, value=value):
                    encoder = BitStreamEncoder()
                    with self.assertRaises(BinSchemaError) as raised:
                        getattr(encoder, method)(value)
                    self.assertEqual(raised.exception.code, ErrorCode.INVALID_VALUE)
                    self.assertEqual(encoder.finish(), b"")

    def test_negative_lengths_and_offsets_do_not_move_backwards(self):
        decoder = BitStreamDecoder([1, 2, 3])
        decoder.seek(1)
        with self.assertRaises(BinSchemaError):
            decoder.read_bytes_slice(-1)
        with self.assertRaises(BinSchemaError):
            decoder.peek_uint8_at(-2)
        self.assertEqual(decoder.position, 1)
        self.assertEqual(decoder.peek_uint8_at(1), 3)


if __name__ == "__main__":
    unittest.main()
