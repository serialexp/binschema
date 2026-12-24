package runtime

import (
	"errors"
	"math"
	"testing"
)

func errorCode(err error) string {
	var e *BinSchemaError
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func TestCheckItemCount(t *testing.T) {
	d := NewBitStreamDecoder([]byte{1, 2, 3}, MSBFirst)
	if _, err := d.ReadUint8(); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		count uint64
		bits  int
		want  string
	}{
		{2, 8, ""},
		{3, 8, ErrorIncompleteData},
		{5, 3, ""},
		{6, 3, ErrorIncompleteData},
		{math.MaxInt, 64, ErrorIncompleteData},
		{math.MaxInt, 0, ""},
		{math.MaxInt + 1, 0, ErrorInvalidValue},
		{math.MaxUint64, 8, ErrorIncompleteData},
	} {
		n, err := d.CheckItemCount(UintOf(c.count), c.bits)
		if got := errorCode(err); got != c.want {
			t.Errorf("CheckItemCount(%d, %d): error %q, want %q", c.count, c.bits, got, c.want)
		}
		if err == nil && uint64(n) != c.count {
			t.Errorf("CheckItemCount(%d, %d) = %d", c.count, c.bits, n)
		}
	}
	for _, count := range []Int{{}, IntOf(-1)} {
		if _, err := d.CheckItemCount(count, 8); errorCode(err) != ErrorInvalidValue {
			t.Errorf("CheckItemCount(%+v): error %v, want %s", count, err, ErrorInvalidValue)
		}
	}
	if got := d.ItemCapacity(math.MaxInt); got != 2 {
		t.Errorf("ItemCapacity = %d, want the 2 bytes left", got)
	}
}

func TestZeroWidthItemsShareOneBudgetPerDecoder(t *testing.T) {
	d := NewBitStreamDecoder([]byte{1, 2}, MSBFirst)
	next := func(cursor *int) {
		t.Helper()
		if err := d.NextItem(cursor); err != nil {
			t.Fatal(err)
		}
	}
	// The first item of a run, and items that took input, cost nothing.
	for run := 0; run < 2; run++ {
		cursor := -1
		next(&cursor)
		for i := 0; i < MaxZeroWidthItems/2; i++ {
			next(&cursor)
		}
	}
	cursor := -1
	next(&cursor)
	if _, err := d.ReadBit(); err != nil {
		t.Fatal(err)
	}
	next(&cursor)
	if got := errorCode(d.NextItem(&cursor)); got != ErrorInvalidValue {
		t.Errorf("error %q, want %q", got, ErrorInvalidValue)
	}

	d.Reset([]byte{1}, MSBFirst)
	next(&cursor)
	next(&cursor)
}
