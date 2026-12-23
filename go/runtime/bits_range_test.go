package runtime

import "testing"

func TestBitsThatDoNotFitAreRejected(t *testing.T) {
	for _, order := range []BitOrder{MSBFirst, LSBFirst} {
		for _, width := range []int{1, 3, 8, 12, 63} {
			e := NewBitStreamEncoder(order)
			if err := e.WriteBits(1<<width, width); !isInvalidValue(err) {
				t.Fatalf("WriteBits width %d: error %v", width, err)
			}
			if err := e.WriteBits(1<<width-1, width); err != nil {
				t.Fatalf("WriteBits width %d: %v", width, err)
			}
		}
	}
}

func TestSignedBits(t *testing.T) {
	for _, order := range []BitOrder{MSBFirst, LSBFirst} {
		for _, width := range []int{1, 4, 12, 63, 64} {
			lowest := int64(-1) << (width - 1)
			for _, value := range []int64{lowest, -1, 0, -(lowest + 1)} {
				e := NewBitStreamEncoder(order)
				if err := e.WriteSignedBits(value, width); err != nil {
					t.Fatalf("WriteSignedBits(%d, %d): %v", value, width, err)
				}
				got, err := NewBitStreamDecoder(e.Finish(), order).ReadSignedBits(width)
				if err != nil || got != value {
					t.Fatalf("ReadSignedBits(%d) = %d, %v; expected %d", width, got, err, value)
				}
			}
			if width == 64 {
				continue
			}
			for _, value := range []int64{lowest - 1, -lowest} {
				if err := NewBitStreamEncoder(order).WriteSignedBits(value, width); !isInvalidValue(err) {
					t.Fatalf("WriteSignedBits(%d, %d): error %v", value, width, err)
				}
			}
		}
		for _, width := range []int{-1, 0, 65} {
			if err := NewBitStreamEncoder(order).WriteSignedBits(0, width); !isInvalidValue(err) {
				t.Fatalf("WriteSignedBits width %d: error %v", width, err)
			}
			if _, err := NewBitStreamDecoder(make([]byte, 16), order).ReadSignedBits(width); !isInvalidValue(err) {
				t.Fatalf("ReadSignedBits width %d: error %v", width, err)
			}
		}
	}
}
