package runtime

import "testing"

func TestParentLength(t *testing.T) {
	outer := NewEncodingContext().ExtendWithParent(map[string]interface{}{"text": "hé", "name": "hé"})
	var inner *EncodingContext
	measured := 0
	outer.SetFieldSize("name", NewFieldSize(func() (uint64, error) {
		measured++
		// Something inside the field that asks for its size
		if size, err := inner.ParentLength(2, "name", "utf8", 7); err != nil || size != 7 {
			t.Errorf("while measuring: %d, %v", size, err)
		}
		if _, err := inner.ParentLength(2, "name", "utf8", NotMeasurable); err == nil {
			t.Error("a length of variable width cannot measure what it is in")
		}
		return 4, nil
	}))
	inner = outer.ExtendWithParent(nil)

	for i := 0; i < 2; i++ {
		if size, err := inner.ParentLength(2, "name", "utf8", 0); err != nil || size != 4 {
			t.Errorf("size of the field: %d, %v", size, err)
		}
	}
	if measured != 1 {
		t.Errorf("measured %d times", measured)
	}
	if size, err := inner.ParentLength(2, "text", "utf8", 0); err != nil || size != 3 {
		t.Errorf("bytes of the text: %d, %v", size, err)
	}
	if size, err := inner.ParentText(2, "name", "latin1"); err != nil || size != 2 {
		t.Errorf("bytes of the text of the field: %d, %v", size, err)
	}
	if _, err := inner.ParentLength(2, "other", "utf8", 0); err == nil {
		t.Error("no such field")
	}
	if _, err := inner.ParentLength(3, "name", "utf8", 0); err == nil {
		t.Error("no such struct")
	}
}

func TestPlacedFieldSize(t *testing.T) {
	ctx := NewEncodingContext()
	next := uint64(0)
	newSize := func(size uint64) *FieldSize {
		next = size
		return NewPlacedFieldSize(func() (uint64, error) { return next, nil })
	}
	expect := func(what string, size *FieldSize, ctx *EncodingContext, want uint64) {
		t.Helper()
		if got, err := size.Get(ctx, 0); err != nil || got != want {
			t.Errorf("%s: %d, %v", what, got, err)
		}
	}

	size := newSize(4)
	expect("before the field", size, ctx, 4)
	if err := size.Written(32); err != nil {
		t.Error(err)
	}
	next = 2
	expect("after the field", size, ctx, 4)

	size = newSize(4)
	expect("before the field", size, ctx, 4)
	if err := size.Written(16); err == nil {
		t.Error("the length that was written is wrong")
	}

	size = newSize(4)
	expect("in a trial run", size, ctx.Measuring(), 4)
	next = 3
	expect("after a trial run", size, ctx, 3)

	size = newSize(4)
	expect("in a trial run", size, ctx.Measuring(), 4)
	if err := size.Written(17); err != nil {
		t.Error(err)
	}
	expect("only measured before", size, ctx, 3)

	size = newSize(4)
	if err := size.Starts(ctx); err != nil {
		t.Error(err)
	}
	next = 2
	expect("inside the field", size, ctx, 4)
}

func TestEncodeInFull(t *testing.T) {
	encoder := NewBitStreamEncoder(MSBFirst)
	encoder.WriteUint8(9)
	ctx := NewEncodingContext()
	ctx.RecordValue([]byte("abc"), encoder)

	calls := 0
	var encode func(depth int) func(ctx *EncodingContext) ([]byte, error)
	encode = func(depth int) func(ctx *EncodingContext) ([]byte, error) {
		return func(ctx *EncodingContext) ([]byte, error) {
			calls++
			if offset, ok := ctx.RecordedOffset([]byte("abc")); ok {
				t.Errorf("a pointer to %d in a value that is written in full", offset)
			}
			ctx.RecordValue([]byte("inner"), encoder)
			if depth == 0 {
				return []byte("abc"), nil
			}
			if _, err := ctx.EncodeInFull(encode(depth - 1)); err != nil {
				return nil, err
			}
			return encode(depth - 1)(ctx)
		}
	}
	encoded, err := ctx.EncodeInFull(encode(40))
	if err != nil || string(encoded) != "abc" || calls != 41 {
		t.Errorf("%q, %v after %d calls", encoded, err, calls)
	}
	if offset, ok := ctx.RecordedOffset(encoded); !ok || offset != 1 {
		t.Errorf("recorded at %d, %v", offset, ok)
	}
	if _, ok := ctx.RecordedOffset([]byte("inner")); ok {
		t.Error("a value that was not written is recorded")
	}
}

func TestContextModes(t *testing.T) {
	expect := func(name string, ctx *EncodingContext, measuring, inFull bool) {
		t.Helper()
		if ctx.IsMeasuring() != measuring || ctx.IsInFull() != inFull {
			t.Errorf("%s: measuring %v, in full %v", name, ctx.IsMeasuring(), ctx.IsInFull())
		}
	}
	ctx := NewEncodingContext()
	expect("no context", nil, false, false)
	expect("writing", ctx, false, false)
	expect("measuring", ctx.Measuring(), true, false)
	if _, err := ctx.EncodeInFull(func(inner *EncodingContext) ([]byte, error) {
		expect("in full", inner, true, true)
		expect("nested in full", inner.ExtendWithParent(nil), true, true)
		return nil, nil
	}); err != nil {
		t.Error(err)
	}
}
