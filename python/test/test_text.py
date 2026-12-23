"""Text that a string cannot hold, and bytes that are no text in its encoding."""

import unittest

from runtime.bitstream import BitStreamEncoder, _decode_text, _encode_text
from runtime.errors import BinSchemaError, ErrorCode


class TextTest(unittest.TestCase):
    def assert_code(self, code, call):
        with self.assertRaises(BinSchemaError) as raised:
            call()
        self.assertEqual(raised.exception.code, code)

    def test_text_that_an_encoding_does_not_have(self):
        for text, encoding in [("é", "ascii"), ("€", "latin-1"), ("\ud83d", "utf-8"), ("\ud83d", "utf-16-be")]:
            with self.subTest(encoding=encoding):
                self.assert_code(ErrorCode.INVALID_VALUE, lambda: _encode_text(text, encoding))

    def test_text_that_has_no_room(self):
        encoder = BitStreamEncoder()
        self.assert_code(ErrorCode.INVALID_VALUE, lambda: encoder.write_terminated_text("a\0", "utf-8"))
        self.assert_code(ErrorCode.INVALID_VALUE, lambda: encoder.write_padded_text("abc", 2, "utf-8"))

    def test_bytes_that_are_no_text(self):
        self.assert_code(ErrorCode.INVALID_UTF8, lambda: _decode_text(b"\xc3", "utf-8"))
        for data, encoding in [(b"\xc3", "ascii"), (b"\0A\0", "utf-16-be"), (b"\xd8\x3d", "utf-16-be")]:
            with self.subTest(encoding=encoding):
                self.assert_code(ErrorCode.INVALID_ENCODING, lambda: _decode_text(data, encoding))


if __name__ == "__main__":
    unittest.main()
