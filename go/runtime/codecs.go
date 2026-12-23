package runtime

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"errors"
	"io"
	"math"
	"sync"
	"sync/atomic"
)

// Codec transforms a byte buffer in both directions for `compressed` regions.
//
// A `compressed` field serializes its inner type to a buffer, runs it through a
// named codec, and frames the result. Built-in codecs:
//
//   - "store"   — identity passthrough (no compression).
//   - "deflate" — raw DEFLATE (RFC 1951), via compress/flate.
//   - "gzip"    — gzip container (RFC 1952), via compress/gzip.
//
// Register additional codecs (zstd, lz4, snappy, …) with RegisterCodec.
type Codec interface {
	// Compress transforms the inner-encoded bytes into the wire representation.
	Compress(data []byte) ([]byte, error)
	// Decompress reverses Compress. expectedSize is the size the input declares
	// for the output. It is within the limit of SetMaxDecompressedSize, but the
	// data may still expand to something else entirely: an implementation should
	// stop once it has produced more than expectedSize bytes. Whatever it
	// returns is checked against the declared size, and an error that is not a
	// *BinSchemaError is reported as INVALID_ENCODING.
	Decompress(data []byte, expectedSize int) ([]byte, error)
}

type storeCodec struct{}

func (storeCodec) Compress(data []byte) ([]byte, error) { return data, nil }
func (storeCodec) Decompress(data []byte, expectedSize int) ([]byte, error) {
	return data, nil
}

// maxDeflateRatio is DEFLATE's best ratio: 258 bytes from a one-bit length and a
// one-bit distance code.
const maxDeflateRatio = 1032

// checkDeflateRatio rejects a declared size that data can not possibly expand
// to, so that the output buffer is proportional to the input.
func checkDeflateRatio(data []byte, expectedSize int) error {
	if expectedSize/maxDeflateRatio > len(data) {
		return NewErrorf(ErrorInvalidEncoding, "decompressed size mismatch: %d bytes cannot expand to %d", len(data), expectedSize)
	}
	return nil
}

// readExact reads exactly expectedSize bytes and the end of the stream, which is
// also what makes a decompressor verify its trailer.
func readExact(r io.Reader, expectedSize int) ([]byte, error) {
	out := make([]byte, expectedSize)
	if n, err := io.ReadFull(r, out); err != nil {
		return nil, NewErrorf(ErrorInvalidEncoding, "decompressed size mismatch: expected %d, got %d (%v)", expectedSize, n, err)
	}
	var extra [1]byte
	n, err := io.ReadFull(r, extra[:])
	if n > 0 {
		return nil, NewErrorf(ErrorInvalidEncoding, "decompressed size mismatch: expected %d, got more", expectedSize)
	}
	if err != io.EOF {
		return nil, err
	}
	return out, nil
}

type deflateCodec struct{}

func (deflateCodec) Compress(data []byte) ([]byte, error) {
	var buf bytes.Buffer
	w, err := flate.NewWriter(&buf, flate.DefaultCompression)
	if err != nil {
		return nil, err
	}
	if _, err := w.Write(data); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (deflateCodec) Decompress(data []byte, expectedSize int) ([]byte, error) {
	if err := checkDeflateRatio(data, expectedSize); err != nil {
		return nil, err
	}
	in := bytes.NewReader(data)
	r := flate.NewReader(in)
	defer r.Close()
	out, err := readExact(r, expectedSize)
	if err != nil {
		return nil, err
	}
	// The region is one stream and nothing else, in every runtime.
	if in.Len() > 0 {
		return nil, NewErrorf(ErrorInvalidEncoding, "%d bytes after the DEFLATE stream", in.Len())
	}
	return out, nil
}

type gzipCodec struct{}

func (gzipCodec) Compress(data []byte) ([]byte, error) {
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	if _, err := w.Write(data); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (gzipCodec) Decompress(data []byte, expectedSize int) ([]byte, error) {
	if err := checkDeflateRatio(data, expectedSize); err != nil {
		return nil, err
	}
	in := bytes.NewReader(data)
	r, err := gzip.NewReader(in)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	// The region is one gzip member and nothing else, in every runtime.
	r.Multistream(false)
	out, err := readExact(r, expectedSize)
	if err != nil {
		return nil, err
	}
	if in.Len() > 0 {
		return nil, NewErrorf(ErrorInvalidEncoding, "%d bytes after the gzip member", in.Len())
	}
	return out, nil
}

var codecRegistryMu sync.RWMutex

var codecRegistry = map[string]Codec{
	"store":   storeCodec{},
	"deflate": deflateCodec{},
	"gzip":    gzipCodec{},
}

// RegisterCodec registers (or overrides) a codec by name. Use for codecs that
// aren't built in (e.g. zstd/lz4/snappy) by wrapping the library of your choice.
// It is safe to call while other goroutines encode and decode, which may then
// call the codec concurrently.
func RegisterCodec(name string, codec Codec) {
	codecRegistryMu.Lock()
	defer codecRegistryMu.Unlock()
	codecRegistry[name] = codec
}

// ResolveCodec resolves a codec by name. Returns an error if the name isn't a
// built-in and hasn't been registered.
func ResolveCodec(name string) (Codec, error) {
	codecRegistryMu.RLock()
	codec, ok := codecRegistry[name]
	codecRegistryMu.RUnlock()
	if !ok {
		return nil, NewErrorf(ErrorInvalidEncoding, "no codec registered for '%s' (built-in: store, deflate, gzip)", name)
	}
	return codec, nil
}

// DefaultMaxDecompressedSize is the limit that applies until
// SetMaxDecompressedSize is called: 256 MiB.
const DefaultMaxDecompressedSize = 256 << 20

var maxDecompressedSize atomic.Uint64

func init() { maxDecompressedSize.Store(DefaultMaxDecompressedSize) }

// SetMaxDecompressedSize sets how many bytes the `compressed` regions of one
// decode may expand to in all, nested regions included. It applies to every
// decode from now on. A region that would exceed the limit fails with
// INVALID_VALUE before anything is decompressed.
func SetMaxDecompressedSize(bytes uint64) { maxDecompressedSize.Store(bytes) }

// ReadCompressed reads the compressedLength bytes of a region and expands them to
// exactly uncompressedSize bytes. Both sizes come from the input.
func (d *BitStreamDecoder) ReadCompressed(codecName string, uncompressedSize, compressedLength uint64) ([]byte, error) {
	limit := maxDecompressedSize.Load()
	if d.decompressedBytes > limit || uncompressedSize > limit-d.decompressedBytes || uncompressedSize > math.MaxInt {
		return nil, NewErrorAt(ErrorInvalidValue, "compressed regions expand to more than the limit (see SetMaxDecompressedSize)", d.byteOffset)
	}
	d.decompressedBytes += uncompressedSize
	if compressedLength > uint64(len(d.bytes)-d.byteOffset) {
		return nil, d.endOfInput()
	}
	compressed, err := d.ReadBytesSlice(int(compressedLength))
	if err != nil {
		return nil, err
	}
	codec, err := ResolveCodec(codecName)
	if err != nil {
		return nil, err
	}
	out, err := codec.Decompress(compressed, int(uncompressedSize))
	if err != nil {
		var known *BinSchemaError
		if errors.As(err, &known) {
			return nil, err
		}
		return nil, NewErrorf(ErrorInvalidEncoding, "cannot decompress (%s): %v", codecName, err)
	}
	if uint64(len(out)) != uncompressedSize {
		return nil, NewErrorf(ErrorInvalidEncoding, "decompressed size mismatch: expected %d, got %d", uncompressedSize, len(out))
	}
	return out, nil
}
