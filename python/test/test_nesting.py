"""Runtime tests for the limit on how deep values of recursive types may nest.

Run from python/: uv run python -m unittest test.test_nesting
"""

import unittest

from runtime import BinSchemaError, BitStreamDecoder, ErrorCode, set_max_nesting_depth
from runtime.bitstream import DEFAULT_MAX_NESTING_DEPTH


class NestingTest(unittest.TestCase):
    def tearDown(self):
        set_max_nesting_depth(DEFAULT_MAX_NESTING_DEPTH)

    def test_limit_covers_regions(self):
        set_max_nesting_depth(3)
        decoder = BitStreamDecoder(b"\x01\x02")
        decoder.enter_nested()
        region = BitStreamDecoder(b"\x03")
        decoder.enter_region(region)
        region.enter_nested()
        region.enter_nested()
        with self.assertRaises(BinSchemaError) as raised:
            region.enter_nested()
        self.assertEqual(raised.exception.code, ErrorCode.INVALID_VALUE)
        # Leaving a level makes room for a sibling.
        region.leave_nested()
        region.enter_nested()


if __name__ == "__main__":
    unittest.main()
