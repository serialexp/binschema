"""What encoders of nested types get from the structs around them."""

import unittest

from runtime.bitstream import BitStreamEncoder, EncodeContext, _FieldSize
from runtime.errors import BinSchemaError


class ParentLengthTest(unittest.TestCase):
    def test_a_field_is_measured_once_and_where_it_is(self):
        contexts = []

        def size_of_name(context):
            contexts.append(context)
            # Something inside the field that asks for its size
            context.enter_struct({})
            self.assertEqual(context.parent_length(1, "name", "utf-8", 7), 7)
            with self.assertRaises(BinSchemaError):
                context.parent_length(1, "name", "utf-8", None)
            context.leave_struct()
            return 4

        context = EncodeContext()
        outer = {"text": "hé", "name": "hé", "head": {"text": "abc"}}
        context.enter_struct(outer, {"name": _FieldSize(size_of_name)})
        context.track_array("outer", [])
        context.enter_struct({})
        context.track_array("inner", [])

        self.assertEqual([context.parent_length(1, "name", "utf-8") for _ in range(2)], [4, 4])
        self.assertEqual(len(contexts), 1)
        self.assertEqual(contexts[0].parents, [outer])
        self.assertEqual([array.name for array in contexts[0].arrays], ["outer"])
        self.assertEqual(len(context.parents), 2)

        self.assertEqual(context.parent_length(1, "text", "utf-8"), 3)
        self.assertEqual(context.parent_length(1, "name", "latin-1", text=True), 2)
        self.assertEqual(context.parent_length(1, "head.text", "utf-8"), 3)
        self.assertEqual(context.parent_length(1, "absent", "utf-8"), 0)
        with self.assertRaises(BinSchemaError):
            context.parent_length(1, "head", "utf-8")

        context.leave_struct()
        self.assertEqual([array.name for array in context.arrays], ["outer"])
        context.leave_struct()
        self.assertEqual(context.arrays, [])


class PlacedFieldSizeTest(unittest.TestCase):
    def setUp(self):
        self.next = 4
        self.size = _FieldSize(lambda _context: self.next, placed=True)

    def get(self, trial=False):
        return self.size.get(trial, EncodeContext)

    def test_a_length_behind_the_field_has_the_size_it_was_written_with(self):
        self.assertEqual(self.get(), 4)
        self.size.written(32)
        self.next = 2
        self.assertEqual(self.get(), 4)

    def test_a_wrong_length_in_front_of_the_field_is_an_error(self):
        self.assertEqual(self.get(), 4)
        with self.assertRaises(BinSchemaError):
            self.size.written(16)

    def test_what_a_trial_run_measured_does_not_count(self):
        self.assertEqual(self.get(trial=True), 4)
        self.next = 3
        self.assertEqual(self.get(), 3)

        self.size = _FieldSize(lambda _context: 4, placed=True)
        self.assertEqual(self.get(trial=True), 4)
        self.size.written(17)
        self.assertEqual(self.get(), 3)

    def test_a_length_in_the_field_has_the_size_from_before_it_started(self):
        self.size.starts(EncodeContext)
        self.next = 2
        self.assertEqual(self.get(), 4)


class ValueKeyTest(unittest.TestCase):
    def test_a_value_goes_by_its_bytes_in_full(self):
        test = self

        class Encoder:
            def encode(self, value, context):
                test.assertIsNone(context.value_key(self, value))
                test.assertIsNone(context.written_at(b"abc"))
                context.record_value(b"inner", BitStreamEncoder("msb_first"))
                return value.encode()

        encoder = BitStreamEncoder("msb_first")
        encoder.write_uint8(9)
        context = EncodeContext()
        key = context.value_key(Encoder(), "abc")
        self.assertEqual(key, b"abc")
        self.assertIsNone(context.written_at(key))
        context.record_value(key, encoder)
        self.assertEqual(context.written_at(key), 1)
        self.assertIsNone(context.written_at(b"inner"))

        encoder.write_uint8(9)
        context.record_value(key, encoder)
        self.assertEqual(context.written_at(key), 1)
        context.record_value(key, encoder, latest=True)
        self.assertEqual(context.written_at(key), 2)


if __name__ == "__main__":
    unittest.main()
