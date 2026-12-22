package runtime

import (
	"errors"
	"testing"
)

func TestNestingLimitCoversRegions(t *testing.T) {
	SetMaxNestingDepth(3)
	t.Cleanup(func() { SetMaxNestingDepth(DefaultMaxNestingDepth) })

	enter := func(d *BitStreamDecoder) {
		t.Helper()
		if err := d.EnterNested(); err != nil {
			t.Fatal(err)
		}
	}
	d := NewBitStreamDecoder([]byte{1, 2}, MSBFirst)
	enter(d)
	region := d.EnterRegion([]byte{3}, MSBFirst)
	enter(region)
	enter(region)
	var bsErr *BinSchemaError
	if err := region.EnterNested(); !errors.As(err, &bsErr) || bsErr.Code != ErrorInvalidValue {
		t.Fatalf("fourth level: got %v, want %s", err, ErrorInvalidValue)
	}
	// Leaving a level makes room for a sibling.
	region.LeaveNested()
	enter(region)
}
