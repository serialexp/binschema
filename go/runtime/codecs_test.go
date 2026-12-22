package runtime

import (
	"bytes"
	"compress/flate"
	"errors"
	"sync"
	"testing"
)

func codeOf(t *testing.T, err error) string {
	t.Helper()
	var known *BinSchemaError
	if !errors.As(err, &known) {
		t.Fatalf("expected a BinSchemaError, got %v", err)
	}
	return known.Code
}

func compress(t *testing.T, codec string, data []byte) []byte {
	t.Helper()
	c, err := ResolveCodec(codec)
	if err != nil {
		t.Fatal(err)
	}
	out, err := c.Compress(data)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func withDecompressedLimit(t *testing.T, limit uint64) {
	SetMaxDecompressedSize(limit)
	t.Cleanup(func() { SetMaxDecompressedSize(DefaultMaxDecompressedSize) })
}

func TestReadCompressedChecksDeclaredSize(t *testing.T) {
	data := bytes.Repeat([]byte("binschema "), 1000)
	for _, codec := range []string{"store", "deflate", "gzip"} {
		wire := compress(t, codec, data)
		read := func(size int) ([]byte, error) {
			return NewBitStreamDecoder(wire, MSBFirst).ReadCompressed(codec, uint64(size), uint64(len(wire)))
		}
		out, err := read(len(data))
		if err != nil || !bytes.Equal(out, data) {
			t.Errorf("%s: round trip failed: %v", codec, err)
		}
		for _, size := range []int{0, len(data) - 1, len(data) + 1, 200 << 20} {
			if _, err := read(size); err == nil || codeOf(t, err) != ErrorInvalidEncoding {
				t.Errorf("%s: declared size %d: got %v", codec, size, err)
			}
		}
	}
}

func TestReadCompressedLimitCoversWholeDecode(t *testing.T) {
	withDecompressedLimit(t, 10)
	d := NewBitStreamDecoder(make([]byte, 64), MSBFirst)
	if _, err := d.ReadCompressed("store", 6, 6); err != nil {
		t.Fatal(err)
	}
	// A region of its own continues the count, and hands it back.
	region := d.EnterRegion(make([]byte, 64), MSBFirst)
	if _, err := region.ReadCompressed("store", 4, 4); err != nil {
		t.Fatal(err)
	}
	d.LeaveRegion(region)
	if _, err := d.ReadCompressed("store", 0, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ReadCompressed("store", 1, 1); err == nil || codeOf(t, err) != ErrorInvalidValue {
		t.Fatalf("expected the limit to be used up, got %v", err)
	}
	d.Reset(make([]byte, 64), MSBFirst)
	if _, err := d.ReadCompressed("store", 10, 10); err != nil {
		t.Fatalf("a new decode starts afresh: %v", err)
	}
}

// countingCodec records what it was asked to do.
type countingCodec struct{ calls int }

func (c *countingCodec) Compress(data []byte) ([]byte, error) { return data, nil }
func (c *countingCodec) Decompress(data []byte, expectedSize int) ([]byte, error) {
	c.calls++
	return nil, errors.New("custom failure")
}

func TestReadCompressedCustomCodec(t *testing.T) {
	withDecompressedLimit(t, 10)
	codec := &countingCodec{}
	RegisterCodec("counting-test", codec)
	d := NewBitStreamDecoder(make([]byte, 64), MSBFirst)
	if _, err := d.ReadCompressed("counting-test", 11, 1); err == nil || codeOf(t, err) != ErrorInvalidValue {
		t.Fatalf("expected INVALID_VALUE, got %v", err)
	}
	if codec.calls != 0 {
		t.Fatal("the codec ran although the declared size exceeds the limit")
	}
	if _, err := d.ReadCompressed("counting-test", 1, 1); err == nil || codeOf(t, err) != ErrorInvalidEncoding {
		t.Fatalf("expected INVALID_ENCODING, got %v", err)
	}
}

// Run with -race (just test-go-runtime): the registry is shared by all goroutines.
func TestRegisterCodecWhileResolving(t *testing.T) {
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for n := 0; n < 1000; n++ {
				RegisterCodec("concurrent-test", storeCodec{})
			}
		}()
		go func() {
			defer wg.Done()
			for n := 0; n < 1000; n++ {
				if _, err := ResolveCodec("store"); err != nil {
					t.Error(err)
				}
			}
		}()
	}
	wg.Wait()
}

// countingReader records how much of a stream was consumed.
type countingReader struct {
	data []byte
	read int
}

func (r *countingReader) Read(p []byte) (int, error) {
	n := copy(p, r.data[r.read:])
	r.read += n
	return n, nil
}

func TestReadExactStopsAtDeclaredSize(t *testing.T) {
	wire := compress(t, "deflate", make([]byte, 64<<20))
	in := &countingReader{data: wire}
	if _, err := readExact(flate.NewReader(in), 1000); err == nil {
		t.Fatal("expected an error")
	}
	if in.read > len(wire)/2 {
		t.Fatalf("read %d of %d compressed bytes for 1000 bytes of output", in.read, len(wire))
	}
}

func TestGzipTrailer(t *testing.T) {
	wire := compress(t, "gzip", []byte("payload"))
	codec, _ := ResolveCodec("gzip")
	for name, bad := range map[string][]byte{
		"two members":    append(append([]byte{}, wire...), wire...),
		"trailing byte":  append(append([]byte{}, wire...), 0),
		"missing length": wire[:len(wire)-4],
	} {
		if _, err := codec.Decompress(bad, 7); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}
