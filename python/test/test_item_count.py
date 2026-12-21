"""Runtime tests for the limits on item counts read from the input.

Run from python/: uv run python -m unittest test.test_item_count
"""

import unittest

from runtime import BinSchemaError, BitStreamDecoder, ErrorCode


class ItemCountTest(unittest.TestCase):
    def assert_fails(self, code, call, *args):
        with self.assertRaises(BinSchemaError) as raised:
            call(*args)
        self.assertEqual(raised.exception.code, code)

    def test_count_is_bounded_by_the_input_left(self):
        decoder = BitStreamDecoder([1, 2, 3])
        decoder.read_uint8()
        self.assertEqual(decoder.check_item_count(2, 8), 2)
        self.assertEqual(decoder.check_item_count(5, 3), 5)
        self.assertEqual(decoder.check_item_count(1 << 64, 0), 1 << 64)
        self.assert_fails(ErrorCode.INCOMPLETE_DATA, decoder.check_item_count, 6, 3)
        self.assert_fails(ErrorCode.INVALID_VALUE, decoder.check_item_count, -1, 0)

    def test_zero_width_items_share_one_budget_per_decoder(self):
        decoder = BitStreamDecoder([1, 2])
        # The first item of a run, and items that took input, cost nothing.
        for _ in range(2):
            cursor = decoder.next_item(-1)
            for _ in range(BitStreamDecoder.MAX_ZERO_WIDTH_ITEMS // 2):
                cursor = decoder.next_item(cursor)
        cursor = decoder.next_item(-1)
        decoder.read_bit()
        cursor = decoder.next_item(cursor)
        self.assert_fails(ErrorCode.INVALID_VALUE, decoder.next_item, cursor)


if __name__ == "__main__":
    unittest.main()
