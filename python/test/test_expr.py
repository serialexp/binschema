"""Operators of schema expressions, where Python's own differ or have no limit."""

import unittest

from runtime import BinSchemaError, ErrorCode, expr

LIMIT = 2**64 - 1


class ExprTest(unittest.TestCase):
    def test_exact_up_to_the_limit(self):
        self.assertEqual(expr.add(LIMIT, 0), LIMIT)
        self.assertIsNone(expr.add(LIMIT, 1))
        self.assertEqual(expr.sub(0, LIMIT), -LIMIT)
        self.assertIsNone(expr.sub(-LIMIT, 1))
        self.assertIsNone(expr.mul(2**32, 2**32))

    def test_truncates_toward_zero(self):
        self.assertEqual(expr.div(-7, 2), -3)
        self.assertEqual(expr.div(7, -2), -3)
        self.assertEqual(expr.rem(-7, 2), -1)
        self.assertEqual(expr.rem(7, -2), 1)
        self.assertIsNone(expr.div(1, 0))
        self.assertIsNone(expr.rem(1, 0))

    def test_bits_of_unsigned_values_only(self):
        for operator, expected in ((expr.and_, 2), (expr.or_, 7), (expr.xor, 5)):
            self.assertEqual(operator(6, 3), expected)
            self.assertIsNone(operator(-1, 1))
            self.assertIsNone(operator(1, None))

    def test_a_missing_value_compares_false(self):
        for compare in (expr.eq, expr.ne, expr.lt, expr.le, expr.gt, expr.ge):
            self.assertFalse(compare(None, 1))
            self.assertFalse(compare(1, None))
            self.assertFalse(compare(None, None))
        self.assertFalse(expr.is_true(None))
        self.assertFalse(expr.is_false(None))

    def test_a_count_is_not_negative(self):
        self.assertEqual(expr.count(3, "n"), 3)
        for value in (None, -1):
            with self.assertRaises(BinSchemaError) as caught:
                expr.count(value, "n")
            self.assertEqual(caught.exception.code, ErrorCode.INVALID_VALUE)


if __name__ == "__main__":
    unittest.main()
