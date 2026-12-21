package runtime

import (
	"bytes"
	"testing"
)

func TestWriteLengthBounds(t *testing.T) {
	cases := []struct {
		width int
		max   uint64
		bytes []byte
	}{
		{1, 0xFF, []byte{0xFF}},
		{2, 0xFFFE, []byte{0xFE, 0xFF}},
		{4, 0xFFFFFFFE, []byte{0xFE, 0xFF, 0xFF, 0xFF}},
		{8, 0xFFFFFFFFFFFFFFFE, []byte{0xFE, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}},
	}
	for _, c := range cases {
		e := NewBitStreamEncoder(MSBFirst)
		if err := e.WriteLength(c.max, c.width, LittleEndian); err != nil {
			t.Fatalf("width %d: %v", c.width, err)
		}
		if got := e.Finish(); !bytes.Equal(got, c.bytes) {
			t.Errorf("width %d: got % x, want % x", c.width, got, c.bytes)
		}
	}
}

func TestWriteLengthRejectsOverflowWithoutWriting(t *testing.T) {
	for _, c := range []struct {
		width int
		value uint64
	}{{1, 0x100}, {2, 0x10000}, {4, 0x100000000}, {3, 1}} {
		e := NewBitStreamEncoder(MSBFirst)
		if err := e.WriteLength(c.value, c.width, BigEndian); err == nil {
			t.Errorf("width %d accepted %d", c.width, c.value)
		}
		if n := e.Position(); n != 0 {
			t.Errorf("width %d: wrote %d bytes before failing", c.width, n)
		}
	}
}
