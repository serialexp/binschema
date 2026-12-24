"""The operators of schema expressions (``conditional``, ``when``, ``count_expr``).

``packages/binschema/src/schema/expression.ts`` says what an expression means. A value
that cannot be evaluated (a field that is not there, a division by zero, a result
beyond 64 bits) is ``None``, which every operator passes on and every comparison answers
with ``False``.
"""

from .errors import BinSchemaError, ErrorCode

_LIMIT = 0xFFFFFFFFFFFFFFFF


def get(value, *path):
    """The value of a field, by the names on the way to it."""
    for name in path:
        if value is None:
            return None
        value = value.get(name)
    return value


def _limited(value):
    return value if -_LIMIT <= value <= _LIMIT else None


def add(left, right):
    return None if left is None or right is None else _limited(left + right)


def sub(left, right):
    return None if left is None or right is None else _limited(left - right)


def mul(left, right):
    return None if left is None or right is None else _limited(left * right)


def div(left, right):
    """Truncates toward zero, where ``//`` rounds down."""
    if left is None or not right:
        return None
    quotient = abs(left) // abs(right)
    return quotient if (left < 0) == (right < 0) else -quotient


def rem(left, right):
    """Has the sign of ``left``, where ``%`` has that of ``right``."""
    if left is None or not right:
        return None
    remainder = abs(left) % abs(right)
    return -remainder if left < 0 else remainder


def and_(left, right):
    return None if left is None or right is None or left < 0 or right < 0 else left & right


def or_(left, right):
    return None if left is None or right is None or left < 0 or right < 0 else left | right


def xor(left, right):
    return None if left is None or right is None or left < 0 or right < 0 else left ^ right


def eq(left, right):
    return left is not None and right is not None and left == right


def ne(left, right):
    return left is not None and right is not None and left != right


def lt(left, right):
    return left is not None and right is not None and left < right


def le(left, right):
    return left is not None and right is not None and left <= right


def gt(left, right):
    return left is not None and right is not None and left > right


def ge(left, right):
    return left is not None and right is not None and left >= right


def is_true(value):
    """Whether ``value`` is there and true, or not zero."""
    return value is not None and bool(value)


def is_false(value):
    """Whether ``value`` is there and false, or zero."""
    return value is not None and not value


def count(value, expression):
    """The value of a ``count_expr``, which has to be a count."""
    if value is None:
        raise BinSchemaError(ErrorCode.INVALID_VALUE, f"count '{expression}' cannot be evaluated")
    if value < 0:
        raise BinSchemaError(ErrorCode.INVALID_VALUE, f"count '{expression}' is {value}")
    return int(value)


def check_count(value, expression, items):
    """Refuse a number of items that is not the one that ``expression`` states."""
    if count(value, expression) != items:
        raise BinSchemaError(ErrorCode.INVALID_VALUE, f"'{expression}' is {value}, but there are {items} items")


def check_size(value, expression, bits):
    """Refuse a number of bits that is not that of the bytes that ``expression`` states."""
    if count(value, expression) * 8 != bits:
        raise BinSchemaError(ErrorCode.INVALID_VALUE, f"'{expression}' is {value}, but there are {bits / 8:g} bytes")
