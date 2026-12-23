import unittest

from runtime.bitstream import BitStreamEncoder
from runtime.errors import BinSchemaError


class ContentTest(unittest.TestCase):
    """Content whose length goes first, and values filled in later, inside a byte.
    Outside a byte boundary, whole bytes are written from their lowest bit on."""

    def test_content_goes_on_from_the_bit_the_length_ends_at(self) -> None:
        for bit_order in ("msb_first", "lsb_first"):
            for data in ([], [0xC5], [0xC5, 0x31, 0xF0]):
                with self.subTest(bit_order=bit_order, data=data):
                    encoder = BitStreamEncoder(bit_order)
                    encoder.write_bits(5, 3)
                    content = encoder.begin_content()
                    content.write_bytes(data)
                    encoder.write_uint8(content.whole_byte_length())
                    encoder.append_content(content)
                    encoder.write_bits(9, 5)

                    expected = BitStreamEncoder(bit_order)
                    expected.write_bits(5, 3)
                    expected.write_uint8(len(data))
                    expected.write_bytes(data)
                    expected.write_bits(9, 5)
                    self.assertEqual(encoder.finish(), expected.finish())

    def test_content_of_a_partial_byte_has_no_length(self) -> None:
        encoder = BitStreamEncoder()
        encoder.write_bits(5, 3)
        content = encoder.begin_content()
        content.write_bits(1, 5)
        with self.assertRaisesRegex(BinSchemaError, "ends 5 bits into a byte"):
            content.whole_byte_length()

    def test_patch_leaves_the_bits_around_it(self) -> None:
        for bit_order in ("msb_first", "lsb_first"):
            for start in range(8):
                for after in (0, 3, 12):
                    for length_type, value in (("uint8", 0xC5), ("uint16", 0xC531), ("uint32", 0xC531F00D), ("uint64", 0xC531F00D8001BEEF)):
                        with self.subTest(bit_order=bit_order, start=start, after=after, length_type=length_type):
                            encoder, expected = BitStreamEncoder(bit_order), BitStreamEncoder(bit_order)
                            if start > 0:
                                encoder.write_bits((1 << start) - 1, start)
                                expected.write_bits((1 << start) - 1, start)
                            position = encoder.bit_position
                            encoder.write_length(0, length_type, "little_endian")
                            expected.write_length(value, length_type, "little_endian")
                            if after > 0:
                                encoder.write_bits((1 << after) - 1, after)
                                expected.write_bits((1 << after) - 1, after)
                            encoder.patch_length(position, value, length_type, "little_endian")
                            self.assertEqual(encoder.finish(), expected.finish())


if __name__ == "__main__":
    unittest.main()
