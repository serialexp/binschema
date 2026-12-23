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
        outer = {"text": "hé", "name": "hé", "head": {"text": "abc"}, "unwritten": None}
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
        self.assertEqual(context.parent_length(1, "unwritten", "utf-8"), 0)
        self.assertEqual(context.parent_length(1, "unwritten.text", "utf-8"), 0)
        self.assertEqual(context.parent_count(1, "unwritten"), 0)
        self.assertEqual(context.parent_bytes(1, "unwritten"), b"")
        for path in ("head", "absent", "absent.text"):
            with self.assertRaises(BinSchemaError):
                context.parent_length(1, path, "utf-8")

        context.leave_struct()
        self.assertEqual([array.name for array in context.arrays], ["outer"])
        context.leave_struct()
        self.assertEqual(context.arrays, [])


class SummedSizeTest(unittest.TestCase):
    def test_content_counts_if_that_is_known_and_else_the_encoded_size(self):
        context = EncodeContext()
        context.enter_struct({}, {"text": _FieldSize(lambda _: 9)})
        context.enter_struct({}, {
            "text": _FieldSize(lambda _: 4), "text:content": _FieldSize(lambda _: 3), "pair": _FieldSize(lambda _: 2),
        })
        context.enter_struct({})
        self.assertEqual([context.summed_size(1, "text"), context.summed_size(1, "pair"), context.summed_size(2, "text")], [3, 2, 9])
        for levels, path in (2, "pair"), (3, "text"):
            with self.assertRaises(BinSchemaError):
                context.summed_size(levels, path)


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


class ItemSizesTest(unittest.TestCase):
    def setUp(self):
        self.next = [4, 2]
        self.contexts = []
        self.context = EncodeContext()
        self.outer = {}
        self.context.enter_struct(self.outer)
        self.context.track_array("items", [("Entry", 1), ("Entry", 2)], self.measure)
        self.context.enter_struct({})
        self.context.track_array("other", [])

    def measure(self, context):
        self.contexts.append(context)
        self.write(context, self.next)
        return 0

    def write(self, context, sizes):
        outer = context.enter_array(context.tracked_array("items"))
        for index, size in enumerate(sizes):
            context.current_array.index = index
            context.current_array.start_item("Entry", index)
            context.current_array.item_written(size * 8)
        context.leave_array(outer)

    def sizes(self, context=None):
        context = context or self.context
        return [context.item_size(context.select("items", selector, "Entry")) for selector in ("first", "last")]

    def test_the_items_are_measured_together_where_they_are(self):
        self.assertEqual(self.sizes(), [4, 2])
        self.assertEqual(self.context.item_sizes("items", "Entry"), 6)
        self.assertEqual(self.context.item_sizes("items", "Else"), 0)
        self.assertEqual(len(self.contexts), 1)
        self.assertEqual(self.contexts[0].parents, [self.outer])
        self.assertEqual([array.name for array in self.contexts[0].arrays], ["items"])

    def test_a_wrong_size_in_front_of_an_item_is_an_error(self):
        self.context.item_size(self.context.select("items", "last", "Entry"))
        with self.assertRaises(BinSchemaError):
            self.write(self.context, [9, 9])

    def test_what_a_trial_run_measured_does_not_count(self):
        self.assertEqual(self.sizes(self.context.measuring()), [4, 2])
        self.next = [3, 5]
        self.assertEqual(self.sizes(), [3, 5])

    def test_a_written_item_keeps_its_size(self):
        self.write(self.context.measuring(), [9, 9])
        self.write(self.context, [7])
        self.assertEqual(self.sizes(), [7, 2])

    def test_a_trial_run_leaves_no_positions(self):
        self.write(self.context.measuring(), [4, 2])
        array = self.context.tracked_array("items")
        self.assertIsNone(array.position("Entry", 0))
        self.write(self.context, [4, 2])
        self.assertEqual(array.position("Entry", 1), 1)

    def test_a_size_in_what_is_being_measured(self):
        seen = []

        def measure(context):
            item = context.select("items", "first", "Entry")
            seen.append(context.item_size(item, 7))
            with self.assertRaises(BinSchemaError):
                context.item_size(item, None)
            self.write(context, [4])
            seen.append(context.item_size(item, 7))
            return 0

        context = EncodeContext()
        context.enter_struct({})
        context.track_array("items", [("Entry", 1)], measure)
        self.assertEqual(context.item_sizes("items", "Entry"), 4)
        self.assertEqual(seen, [7, 4])


class DeferredPositionTest(unittest.TestCase):
    def setUp(self):
        self.context = EncodeContext()
        self.encoder = BitStreamEncoder()
        self.encoder.write_uint8(0)
        self.positions = {}
        self.context.deferred_patches.append({
            "local_position": 0, "patch_type": "uint8", "endianness": "big_endian", "operation": "position",
            "owner_encoder": self.encoder, "positions": self.positions, "field": "body",
        })

    def test_a_position_that_got_known_is_filled_in(self):
        self.positions["body"] = 7
        self.context.resolve_patches(self.encoder, 0)
        self.context.require_resolved()
        self.assertEqual(self.encoder.finish(), b"\x07")

    def test_a_position_that_never_gets_known_is_an_error(self):
        self.context.resolve_patches(self.encoder, 0)
        with self.assertRaisesRegex(BinSchemaError, "body"):
            self.context.require_resolved()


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
