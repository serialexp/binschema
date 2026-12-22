package runtime

import (
	"errors"
	"math"
	"testing"
)

func readLEB(t *testing.T, bytes []byte, canonical bool) (uint64, error) {
	t.Helper()
	d := NewBitStreamDecoder(bytes, MSBFirst)
	if canonical {
		return d.ReadVarlengthLEB128Canonical()
	}
	return d.ReadVarlengthLEB128()
}

func isInvalidEncoding(err error) bool {
	var bsErr *BinSchemaError
	return errors.As(err, &bsErr) && bsErr.Code == ErrorInvalidEncoding
}

var u64MaxLEB = []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01}

func TestCanonicalLEB128RoundTripsMinimalForms(t *testing.T) {
	for _, value := range []uint64{0, 127, 128, 16383, 16384, math.MaxUint64} {
		e := NewBitStreamEncoder(MSBFirst)
		e.WriteVarlengthLEB128(value)
		got, err := readLEB(t, e.Finish(), true)
		if err != nil || got != value {
			t.Fatalf("value %d: got %d, %v", value, got, err)
		}
	}
	if got, err := readLEB(t, u64MaxLEB, true); err != nil || got != math.MaxUint64 {
		t.Fatalf("u64 max: got %d, %v", got, err)
	}
}

func TestCanonicalLEB128RejectsOverLongForms(t *testing.T) {
	for _, bytes := range [][]byte{{0x80, 0x00}, {0x81, 0x00}, {0xff, 0x00}, {0x80, 0x80, 0x00}} {
		if _, err := readLEB(t, bytes, true); !isInvalidEncoding(err) {
			t.Fatalf("% x: canonical error %v", bytes, err)
		}
		// Plain LEB128 accepts the padded form.
		if _, err := readLEB(t, bytes, false); err != nil {
			t.Fatalf("% x: plain error %v", bytes, err)
		}
	}
}

func TestLEB128RejectsValuesAbove64Bits(t *testing.T) {
	tenthTooBig := []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02}
	paddedPastTen := []byte{0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01}
	for _, bytes := range [][]byte{tenthTooBig, paddedPastTen} {
		for _, canonical := range []bool{false, true} {
			if _, err := readLEB(t, bytes, canonical); !isInvalidEncoding(err) {
				t.Fatalf("% x canonical=%v: error %v", bytes, canonical, err)
			}
		}
	}
	// An eleventh byte is never canonical, even one that carries no bits.
	elevenBytes := []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x81, 0x00}
	if _, err := readLEB(t, elevenBytes, true); !isInvalidEncoding(err) {
		t.Fatalf("eleven bytes canonical: error %v", err)
	}
	if got, err := readLEB(t, elevenBytes, false); err != nil || got != math.MaxUint64 {
		t.Fatalf("eleven bytes plain: got %d, %v", got, err)
	}
}

func TestSLEB128ExtremesAndOverflow(t *testing.T) {
	for _, value := range []int64{math.MinInt64, math.MaxInt64, -1, 0} {
		e := NewBitStreamEncoder(MSBFirst)
		e.WriteVarlengthSLEB128(value)
		d := NewBitStreamDecoder(e.Finish(), MSBFirst)
		got, err := d.ReadVarlengthSLEB128()
		if err != nil || got != value {
			t.Fatalf("sleb128 %d: got %d, %v", value, got, err)
		}
	}
	for _, bad := range [][]byte{
		{0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01},
		{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7e},
		{0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00},
	} {
		d := NewBitStreamDecoder(bad, MSBFirst)
		if _, err := d.ReadVarlengthSLEB128(); !isInvalidEncoding(err) {
			t.Fatalf("sleb128 bad % x: got err %v", bad, err)
		}
	}
}

func TestBoundsSafety(t *testing.T) {
	d := NewBitStreamDecoder([]byte{1, 2, 3}, MSBFirst)
	if err := d.Seek(-1); err == nil {
		t.Fatalf("expected error on negative seek")
	}
	if err := d.Seek(4); err == nil {
		t.Fatalf("expected error on seek past end")
	}
	if err := d.SkipBytes(-1); err == nil {
		t.Fatalf("expected error on negative skip")
	}
	if err := d.SkipBytes(4); err == nil {
		t.Fatalf("expected error on skip past end")
	}
	if _, err := d.ReadBytesSlice(-1); err == nil {
		t.Fatalf("expected error on negative ReadBytesSlice")
	}

	e := NewBitStreamEncoder(MSBFirst)
	if err := e.WriteVarlengthVLQ(0x0FFFFFFF); err != nil {
		t.Fatalf("expected max VLQ value to succeed, got %v", err)
	}
	if err := e.WriteVarlengthVLQ(0x10000000); err == nil {
		t.Fatalf("expected error for VLQ value > 0x0FFFFFFF")
	}
}

func isInvalidValue(err error) bool {
	var bsErr *BinSchemaError
	return errors.As(err, &bsErr) && bsErr.Code == ErrorInvalidValue
}

func TestBitWidthsOutsideRangeAreRejected(t *testing.T) {
	for _, order := range []BitOrder{MSBFirst, LSBFirst} {
		for _, width := range []int{-1, 0, 65} {
			e := NewBitStreamEncoder(order)
			if err := e.WriteBits(1, width); !isInvalidValue(err) {
				t.Fatalf("WriteBits width %d: error %v", width, err)
			}
			if out := e.Finish(); len(out) != 0 {
				t.Fatalf("WriteBits width %d wrote % x", width, out)
			}
			d := NewBitStreamDecoder(make([]byte, 16), order)
			if _, err := d.ReadBits(width); !isInvalidValue(err) || d.Position() != 0 {
				t.Fatalf("ReadBits width %d: error %v, position %d", width, err, d.Position())
			}
		}
	}
}

func TestEBMLRejectsValuesBeyondTheMarker(t *testing.T) {
	for _, value := range []uint64{1<<56 - 1, 1 << 56, math.MaxUint64} {
		e := NewBitStreamEncoder(MSBFirst)
		if err := e.WriteVarlengthEBML(value); !isInvalidValue(err) {
			t.Fatalf("value %d: error %v", value, err)
		}
		if out := e.Finish(); len(out) != 0 {
			t.Fatalf("value %d wrote % x", value, out)
		}
	}
}
