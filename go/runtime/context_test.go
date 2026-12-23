package runtime

import "testing"

func TestParentLength(t *testing.T) {
	outer := NewEncodingContext().ExtendWithParent(map[string]interface{}{"text": "hé", "name": "hé"})
	var inner *EncodingContext
	measured := 0
	outer.SetFieldSize("name", func() (uint64, error) {
		measured++
		// Something inside the field that asks for its size
		if size, err := inner.ParentLength(2, "name", "utf8", 7); err != nil || size != 7 {
			t.Errorf("while measuring: %d, %v", size, err)
		}
		if _, err := inner.ParentLength(2, "name", "utf8", NotMeasurable); err == nil {
			t.Error("a length of variable width cannot measure what it is in")
		}
		return 4, nil
	})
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
