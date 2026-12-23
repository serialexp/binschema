// Package runtime provides the core BitStream encoder/decoder for BinSchema.
//
// This implementation is designed for cross-language compatibility with the
// TypeScript version. Core logic should be nearly identical, differing only
// in syntax (Go error returns vs TypeScript exceptions).
package runtime

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"math"
	"sync"
	"sync/atomic"
	"unicode/utf8"
)

// Endianness specifies byte order for multi-byte values
type Endianness int

const (
	BigEndian Endianness = iota
	LittleEndian
)

// BitOrder specifies bit packing order within bytes
type BitOrder int

const (
	MSBFirst BitOrder = iota // Most significant bit first (network order)
	LSBFirst                 // Least significant bit first (hardware bitfields)
)

// BitStreamEncoder writes bits to a byte stream
type BitStreamEncoder struct {
	bytes           []byte
	currentByte     byte
	bitOffset       int // Bits used in currentByte (0-7)
	startBit        int // Bits of the first byte that come before the output of this encoder (0-7)
	bitOrder        BitOrder
}

// NewBitStreamEncoder creates a new encoder with the specified bit order
func NewBitStreamEncoder(bitOrder BitOrder) *BitStreamEncoder {
	return &BitStreamEncoder{
		bytes:    make([]byte, 0),
		bitOrder: bitOrder,
	}
}

// Position returns the current byte position in the output stream
func (e *BitStreamEncoder) Position() int {
	if e.bitOffset > 0 {
		return len(e.bytes) + 1
	}
	return len(e.bytes)
}

// WholeByteLength is the number of bytes written, for use as a byte-length
// prefix. It fails when the last byte is only partly written: no byte count
// describes that length.
func (e *BitStreamEncoder) WholeByteLength() (int, error) {
	if e.bitOffset != e.startBit {
		return 0, NewErrorf(ErrorAlignmentRequired, "content of a byte-length-prefixed field must be a whole number of bytes, but it ends %d bits into a byte", (e.bitOffset-e.startBit+8)%8)
	}
	return len(e.bytes), nil
}

// WriteLength writes a length, count, size or position as an unsigned integer of
// width bytes (1, 2, 4 or 8). It fails if the value does not fit: a wrapped
// length would decode, without any error, to different data.
func (e *BitStreamEncoder) WriteLength(value uint64, width int, endianness Endianness) error {
	if width < 8 && value>>(8*width) != 0 {
		return NewErrorf(ErrorInvalidValue, "length %d does not fit in uint%d", value, 8*width)
	}
	switch width {
	case 1:
		e.WriteUint8(uint8(value))
	case 2:
		e.WriteUint16(uint16(value), endianness)
	case 4:
		e.WriteUint32(uint32(value), endianness)
	case 8:
		e.WriteUint64(value, endianness)
	default:
		return NewErrorf(ErrorInvalidValue, "invalid length width: %d bytes", width)
	}
	return nil
}

// FieldIDDelta is what a field_id_delta field writes: how far id is past the last
// one written. It fails when that is backwards.
func FieldIDDelta(id, last uint64) (uint64, error) {
	if id < last {
		return 0, NewErrorf(ErrorInvalidValue, "field id %d comes after %d", id, last)
	}
	return id - last, nil
}

// AddFieldIDDelta is the id of a field_id_delta field, delta past the last one. It
// fails if an unsigned number of numBits bits cannot hold it.
func AddFieldIDDelta(last, delta uint64, numBits int) (uint64, error) {
	id := last + delta
	if id < last || numBits < 64 && id>>numBits != 0 {
		return 0, NewErrorf(ErrorInvalidValue, "field id %d + %d does not fit in %d bits", last, delta, numBits)
	}
	return id, nil
}

// BitPosition tells where the next bit goes, counted in bits.
func (e *BitStreamEncoder) BitPosition() int {
	return len(e.bytes)*8 + e.bitOffset
}

// CompletedBytes returns the number of bytes written in full. It is where the
// offsets of an encoder from BeginNested start.
func (e *BitStreamEncoder) CompletedBytes() int {
	return len(e.bytes)
}

// BeginNested returns an encoder for a value that comes next in this stream. It
// goes on from the bit this encoder is at, since that is where the value will be
// read from. Its offsets count from the byte this encoder is in.
func (e *BitStreamEncoder) BeginNested() *BitStreamEncoder {
	return &BitStreamEncoder{
		currentByte: e.currentByte,
		bitOffset:   e.bitOffset,
		bitOrder:    e.bitOrder,
	}
}

// EndNested takes over what nested wrote, up to the bit it ended at.
func (e *BitStreamEncoder) EndNested(nested *BitStreamEncoder) {
	e.bytes = append(e.bytes, nested.bytes...)
	e.currentByte = nested.currentByte
	e.bitOffset = nested.bitOffset
}

// NewContent returns an encoder for content that goes behind its own length. It
// starts at the bit this encoder is at, which is also where the content will start:
// the length in between is a whole number of bytes. AppendContent adds what it wrote.
func (e *BitStreamEncoder) NewContent() *BitStreamEncoder {
	return &BitStreamEncoder{
		bitOffset: e.bitOffset,
		startBit:  e.bitOffset,
		bitOrder:  e.bitOrder,
	}
}

// AppendContent adds what content wrote, behind the length that was written since
// NewContent.
func (e *BitStreamEncoder) AppendContent(content *BitStreamEncoder) {
	// The byte that the length ends in is the one that the content starts in
	if len(content.bytes) > 0 {
		first := len(e.bytes)
		e.bytes = append(e.bytes, content.bytes...)
		e.bytes[first] |= e.currentByte
		e.currentByte = 0
	}
	e.currentByte |= content.currentByte
	e.bitOffset = content.bitOffset
}

// Finish returns the encoded bytes, flushing any partial byte
func (e *BitStreamEncoder) Finish() []byte {
	// Flush partial byte if any
	if e.bitOffset > 0 {
		e.bytes = append(e.bytes, e.currentByte)
		e.currentByte = 0
		e.bitOffset = 0
	}
	return e.bytes
}

// BitStreamDecoder reads bits from a byte stream
type BitStreamDecoder struct {
	bytes      []byte // What reads may touch: the input, or the input up to the current frame's end
	input      []byte // The whole input; offsets into bytes and input are the same
	inFrame    bool   // Whether bytes is bounded by a frame
	byteOffset int
	bitOffset  int // Bits read from current byte (0-7)
	bitOrder   BitOrder

	zeroWidthItems    int    // Array items decoded so far that took no input
	decompressedBytes uint64 // What compressed regions so far declared they expand to
	nestingDepth      uint64 // How many values of types that contain themselves are being decoded, one inside the other

	inRoot     bool        // Whether the struct that the decode started with has claimed to be the root
	rootValues []rootValue // What it has published so far
}

// rootValue is a decoded value of the message, for the types nested in it that
// refer to it as `_root.<path>`.
type rootValue struct {
	path  string
	value Int
}

// NewBitStreamDecoder creates a new decoder with the specified bit order
func NewBitStreamDecoder(bytes []byte, bitOrder BitOrder) *BitStreamDecoder {
	return &BitStreamDecoder{
		bytes:    bytes,
		input:    bytes,
		bitOrder: bitOrder,
	}
}

// Reset resets the decoder to read from new data, allowing reuse
func (d *BitStreamDecoder) Reset(bytes []byte, bitOrder BitOrder) {
	d.bytes = bytes
	d.input = bytes
	d.inFrame = false
	d.byteOffset = 0
	d.bitOffset = 0
	d.bitOrder = bitOrder
	d.zeroWidthItems = 0
	d.decompressedBytes = 0
	d.nestingDepth = 0
	d.LeaveRoot()
}

// Decoder pools for different bit orders
var (
	decoderPoolMSB = sync.Pool{
		New: func() interface{} {
			return &BitStreamDecoder{bitOrder: MSBFirst}
		},
	}
	decoderPoolLSB = sync.Pool{
		New: func() interface{} {
			return &BitStreamDecoder{bitOrder: LSBFirst}
		},
	}
)

// AcquireDecoder gets a decoder from the pool
func AcquireDecoder(bytes []byte, bitOrder BitOrder) *BitStreamDecoder {
	var d *BitStreamDecoder
	if bitOrder == MSBFirst {
		d = decoderPoolMSB.Get().(*BitStreamDecoder)
	} else {
		d = decoderPoolLSB.Get().(*BitStreamDecoder)
	}
	d.Reset(bytes, bitOrder)
	return d
}

// ReleaseDecoder returns a decoder to the pool
func ReleaseDecoder(d *BitStreamDecoder) {
	if d == nil {
		return
	}
	d.bytes = nil // Allow GC of the byte slice
	d.input = nil
	if d.bitOrder == MSBFirst {
		decoderPoolMSB.Put(d)
	} else {
		decoderPoolLSB.Put(d)
	}
}

// Position returns the current byte offset
func (d *BitStreamDecoder) Position() int {
	return d.byteOffset
}

// SkipBytes skips the specified number of bytes, returning an error if out of bounds.
func (d *BitStreamDecoder) SkipBytes(n int) error {
	if n < 0 {
		return NewErrorf(ErrorInvalidValue, "cannot skip negative bytes: %d", n)
	}
	if n > len(d.bytes)-d.byteOffset {
		return d.endOfInput()
	}
	d.byteOffset += n
	return nil
}

// Seek sets the current byte offset to an absolute position, returning an error if out of bounds.
func (d *BitStreamDecoder) Seek(offset int) error {
	if offset < 0 || offset > len(d.bytes) {
		return NewErrorf(ErrorOutOfBounds, "seek offset %d out of bounds (valid range: 0-%d)", offset, len(d.bytes))
	}
	d.byteOffset = offset
	d.bitOffset = 0 // Reset bit offset when seeking
	return nil
}

// endOfInput is the error for a read past the last readable byte. A frame's
// bytes were all available when it was entered, so running out inside one means
// the data is malformed. Reported as incomplete, a streaming caller would keep
// waiting for input that cannot help.
func (d *BitStreamDecoder) endOfInput() error {
	if d.inFrame {
		return NewErrorAt(ErrorInvalidValue, "item runs past the declared byte length", d.byteOffset)
	}
	return NewErrorAt(ErrorIncompleteData, "unexpected end of stream", d.byteOffset)
}

// DecodeView is what a decoder may read: the whole input or a frame of it.
type DecodeView struct {
	bytes   []byte
	inFrame bool
}

// ViewInput makes the whole input readable, for a read at an absolute position
// that may lie outside the current frame. Hand the result to RestoreView.
func (d *BitStreamDecoder) ViewInput() DecodeView {
	view := DecodeView{d.bytes, d.inFrame}
	d.bytes = d.input
	d.inFrame = false
	return view
}

// RestoreView undoes ViewInput.
func (d *BitStreamDecoder) RestoreView(view DecodeView) {
	d.bytes = view.bytes
	d.inFrame = view.inFrame
}

// DecodeFrame is a run of input whose byte length was declared up front, being
// decoded item by item.
type DecodeFrame struct {
	outer    DecodeView
	endByte  int
	endBit   int
	lastByte int // Cursor before the current item, -1 before the first one
	lastBit  int
}

// EnterFrame starts decoding a run of byteLength bytes. Until LeaveFrame, reads
// stop at the end of the run as they would at the end of the input.
func (d *BitStreamDecoder) EnterFrame(byteLength uint64) (DecodeFrame, error) {
	available := len(d.bytes) - d.byteOffset
	partial := 0
	if d.bitOffset > 0 {
		partial = 1
		available--
	}
	if available < 0 || byteLength > uint64(available) {
		return DecodeFrame{}, d.endOfInput()
	}
	endByte := d.byteOffset + int(byteLength)
	frame := DecodeFrame{
		outer:    DecodeView{d.bytes, d.inFrame},
		endByte:  endByte,
		endBit:   d.bitOffset,
		lastByte: -1,
	}
	d.bytes = d.bytes[:endByte+partial]
	d.inFrame = true
	return frame, nil
}

// NextInFrame reports whether another item follows in the frame. It fails if the
// previous item took no input: nothing would ever fill the frame.
func (d *BitStreamDecoder) NextInFrame(frame *DecodeFrame) (bool, error) {
	if d.byteOffset > frame.endByte || (d.byteOffset == frame.endByte && d.bitOffset >= frame.endBit) {
		return false, nil
	}
	if d.byteOffset == frame.lastByte && d.bitOffset == frame.lastBit {
		return false, NewErrorAt(ErrorInvalidValue, "item in a byte-length-prefixed array takes no input, so it can never fill the declared length", d.byteOffset)
	}
	frame.lastByte = d.byteOffset
	frame.lastBit = d.bitOffset
	return true, nil
}

// LeaveFrame ends the frame. It fails unless the items filled it exactly.
func (d *BitStreamDecoder) LeaveFrame(frame *DecodeFrame) error {
	if d.byteOffset != frame.endByte || d.bitOffset != frame.endBit {
		return NewErrorAt(ErrorInvalidValue, "items do not fill the declared byte length", d.byteOffset)
	}
	d.RestoreView(frame.outer)
	return nil
}

// MaxZeroWidthItems is how many array items that take no input one decode
// accepts. Their count is not limited by the input's size, so without a limit a
// few bytes could ask for billions of them.
const MaxZeroWidthItems = 1 << 16

// maxLazyCapacity caps the reservation for items that may take no input.
const maxLazyCapacity = 1024

// CheckItemCount validates an item count read from the input before anything is
// allocated for it. minItemBits is the least input one item can take: more items
// than the rest of the input can hold is an error. With minItemBits 0 there is
// no such bound; size the slice with ItemCapacity and call NextItem per item.
func (d *BitStreamDecoder) CheckItemCount(count uint64, minItemBits int) (int, error) {
	if count > math.MaxInt {
		return 0, NewErrorAt(ErrorInvalidValue, "item count is negative or too large", d.byteOffset)
	}
	if minItemBits > 0 && count > uint64(len(d.bytes)-d.byteOffset)*8/uint64(minItemBits) {
		return 0, d.endOfInput()
	}
	return int(count), nil
}

// ItemCapacity is how much room to reserve for count items that may take no
// input. The slice grows past it if the items really are there.
func (d *BitStreamDecoder) ItemCapacity(count int) int {
	return min(count, len(d.bytes)-d.byteOffset, maxLazyCapacity)
}

// NextItem is called before each item of an array whose items may take no
// input. cursor starts at -1. It fails once the decode has seen more than
// MaxZeroWidthItems items that took none.
func (d *BitStreamDecoder) NextItem(cursor *int) error {
	position := d.byteOffset*8 + d.bitOffset
	if position == *cursor {
		d.zeroWidthItems++
		if d.zeroWidthItems > MaxZeroWidthItems {
			return NewErrorAt(ErrorInvalidValue, "too many array items that take no input", d.byteOffset)
		}
	}
	*cursor = position
	return nil
}

// DefaultMaxNestingDepth is the limit that applies until SetMaxNestingDepth is
// called.
const DefaultMaxNestingDepth = 128

var maxNestingDepth atomic.Uint64

func init() { maxNestingDepth.Store(DefaultMaxNestingDepth) }

// SetMaxNestingDepth sets how deep values of types that contain themselves may be
// nested. It applies to every decode from now on. A value nested deeper fails with
// INVALID_VALUE.
func SetMaxNestingDepth(levels uint64) { maxNestingDepth.Store(levels) }

// EnterNested starts decoding a value of a type that contains itself. It fails
// beyond the nesting limit.
func (d *BitStreamDecoder) EnterNested() error {
	if d.nestingDepth >= maxNestingDepth.Load() {
		return NewErrorAt(ErrorInvalidValue, "value is nested too deep (see SetMaxNestingDepth)", d.byteOffset)
	}
	d.nestingDepth++
	return nil
}

// LeaveNested ends what EnterNested started.
func (d *BitStreamDecoder) LeaveNested() { d.nestingDepth-- }

// EnterRoot reports whether the struct about to be decoded is the message itself:
// the outermost one of this decode. That one publishes the values which nested
// types refer to, and has to call LeaveRoot when it is done.
func (d *BitStreamDecoder) EnterRoot() bool {
	if d.inRoot {
		return false
	}
	d.inRoot = true
	return true
}

// LeaveRoot ends what EnterRoot started.
func (d *BitStreamDecoder) LeaveRoot() {
	d.inRoot = false
	d.rootValues = d.rootValues[:0]
}

// SetRootValue publishes the value of the message's field at path, which starts
// with `_root.`.
func (d *BitStreamDecoder) SetRootValue(path string, value Int) {
	d.rootValues = append(d.rootValues, rootValue{path, value})
}

// RootCount returns the length that the message's field at path holds. It fails
// if the message has no such value, or has not decoded it yet.
func (d *BitStreamDecoder) RootCount(path string) (int, error) {
	for _, published := range d.rootValues {
		if published.path == path {
			return published.value.Count(path)
		}
	}
	return Int{}.Count(path)
}

// EnterRegion returns a decoder for part of the value whose bytes are all there:
// a decompressed region, or a run of the input. As in a frame, running out of
// bytes inside it means the data is malformed. It continues from what d has used
// of the limits that hold for a whole decode; LeaveRegion hands the result back,
// so that splitting up the input never gets it a fresh allowance.
func (d *BitStreamDecoder) EnterRegion(bytes []byte, bitOrder BitOrder) *BitStreamDecoder {
	return &BitStreamDecoder{
		bytes:             bytes,
		input:             bytes,
		inFrame:           true,
		bitOrder:          bitOrder,
		zeroWidthItems:    d.zeroWidthItems,
		decompressedBytes: d.decompressedBytes,
		nestingDepth:      d.nestingDepth,
		inRoot:            d.inRoot,
		rootValues:        d.rootValues,
	}
}

// LeaveRegion takes over what the region's decoder has used of the limits.
func (d *BitStreamDecoder) LeaveRegion(region *BitStreamDecoder) {
	d.zeroWidthItems = region.zeroWidthItems
	d.decompressedBytes = region.decompressedBytes
}

// Len returns the length of the readable bytes: inside a frame, up to its end
func (d *BitStreamDecoder) Len() int {
	return len(d.bytes)
}

// Bytes returns the readable bytes: inside a frame, the input up to its end
func (d *BitStreamDecoder) Bytes() []byte {
	return d.bytes
}

// ReadBytesSlice returns a slice of the input buffer without copying.
// Only valid when byte-aligned. The returned slice references the decoder's
// input data and is only valid as long as that data is alive.
func (d *BitStreamDecoder) ReadBytesSlice(n int) ([]byte, error) {
	if d.bitOffset != 0 {
		return nil, NewError(ErrorAlignmentRequired, "ReadBytesSlice requires byte alignment")
	}
	if n < 0 {
		return nil, NewErrorf(ErrorInvalidValue, "invalid slice length: %d", n)
	}
	if n > len(d.bytes)-d.byteOffset {
		return nil, d.endOfInput()
	}
	slice := d.bytes[d.byteOffset : d.byteOffset+n]
	d.byteOffset += n
	return slice, nil
}

// ReadUint8 reads an 8-bit unsigned integer
func (d *BitStreamDecoder) ReadUint8() (uint8, error) {
	if d.bitOffset == 0 {
		// Byte-aligned: read directly
		if d.byteOffset >= len(d.bytes) {
			return 0, d.endOfInput()
		}
		val := d.bytes[d.byteOffset]
		d.byteOffset++
		return val, nil
	}

	// Not byte-aligned: read bit by bit (LSB first for byte values)
	var result uint8
	for i := 0; i < 8; i++ {
		bit, err := d.ReadBit()
		if err != nil {
			return 0, err
		}
		result |= bit << i
	}
	return result, nil
}

// ReadBit reads a single bit
func (d *BitStreamDecoder) ReadBit() (uint8, error) {
	if d.byteOffset >= len(d.bytes) {
		return 0, d.endOfInput()
	}

	currentByte := d.bytes[d.byteOffset]
	var bit uint8

	if d.bitOrder == MSBFirst {
		// MSB first: read from left to right
		bit = (currentByte >> (7 - d.bitOffset)) & 1
	} else {
		// LSB first: read from right to left
		bit = (currentByte >> d.bitOffset) & 1
	}

	d.bitOffset++

	if d.bitOffset == 8 {
		d.byteOffset++
		d.bitOffset = 0
	}

	return bit, nil
}

// ReadBits reads numBits and returns the value respecting bit order setting
// MSB first: First bit read is the MSB of the value
// LSB first: First bit read is the LSB of the value
// numBits must be 1 to 64.
func (d *BitStreamDecoder) ReadBits(numBits int) (uint64, error) {
	if numBits < 1 || numBits > 64 {
		return 0, NewErrorf(ErrorInvalidValue, "invalid bit size: %d (must be 1-64)", numBits)
	}

	// Fast path: MSB-first reads of <=8 bits
	if d.bitOrder == MSBFirst && numBits <= 8 {
		if d.byteOffset >= len(d.bytes) {
			return 0, d.endOfInput()
		}
		bitsAvailable := 8 - d.bitOffset
		if numBits <= bitsAvailable {
			// All bits from current byte — single shift+mask
			shift := bitsAvailable - numBits
			mask := uint8((1 << numBits) - 1)
			result := uint64((d.bytes[d.byteOffset] >> shift) & mask)
			d.bitOffset += numBits
			if d.bitOffset == 8 {
				d.bitOffset = 0
				d.byteOffset++
			}
			return result, nil
		}
		// Cross byte boundary — read from two bytes
		if d.byteOffset+1 >= len(d.bytes) {
			return 0, d.endOfInput()
		}
		// Bits from current byte (high bits of result)
		bitsFromFirst := bitsAvailable
		bitsFromSecond := numBits - bitsFromFirst
		maskFirst := uint8((1 << bitsFromFirst) - 1)
		highPart := uint64(d.bytes[d.byteOffset]&maskFirst) << bitsFromSecond
		// Bits from next byte (low bits of result)
		shift := 8 - bitsFromSecond
		maskSecond := uint8((1 << bitsFromSecond) - 1)
		lowPart := uint64((d.bytes[d.byteOffset+1] >> shift) & maskSecond)
		d.byteOffset++
		d.bitOffset = bitsFromSecond
		if d.bitOffset == 8 {
			d.bitOffset = 0
			d.byteOffset++
		}
		return highPart | lowPart, nil
	}

	var result uint64
	if d.bitOrder == LSBFirst {
		// LSB first: first bit read is bit 0 of result
		for i := 0; i < numBits; i++ {
			bit, err := d.ReadBit()
			if err != nil {
				return 0, err
			}
			result |= uint64(bit) << i
		}
	} else {
		// MSB first: first bit read is bit (numBits-1) of result
		for i := numBits - 1; i >= 0; i-- {
			bit, err := d.ReadBit()
			if err != nil {
				return 0, err
			}
			result |= uint64(bit) << i
		}
	}
	return result, nil
}

// WriteUint8 writes an 8-bit unsigned integer
func (e *BitStreamEncoder) WriteUint8(value uint8) {
	if e.bitOffset == 0 {
		// Byte-aligned: write directly
		e.bytes = append(e.bytes, value)
	} else {
		// Not byte-aligned: write bit by bit (LSB first for byte values)
		for i := 0; i < 8; i++ {
			bit := (value >> i) & 1
			e.WriteBit(bit)
		}
	}
}

// WriteBytes writes a slice of bytes to the encoder
func (e *BitStreamEncoder) WriteBytes(data []byte) {
	if e.bitOffset == 0 {
		// Byte-aligned: append directly
		e.bytes = append(e.bytes, data...)
	} else {
		// Not byte-aligned: write byte by byte
		for _, b := range data {
			e.WriteUint8(b)
		}
	}
}

// WriteBit writes a single bit
func (e *BitStreamEncoder) WriteBit(bit uint8) {
	if e.bitOrder == MSBFirst {
		// MSB first: fill from left to right
		e.currentByte |= (bit << (7 - e.bitOffset))
	} else {
		// LSB first: fill from right to left
		e.currentByte |= (bit << e.bitOffset)
	}

	e.bitOffset++

	if e.bitOffset == 8 {
		e.bytes = append(e.bytes, e.currentByte)
		e.currentByte = 0
		e.bitOffset = 0
	}
}

// WriteBits writes numBits from value respecting bit order setting
// MSB first: Write MSB of value first (video codecs, network protocols)
// LSB first: Write LSB of value first (hardware bitfields)
// numBits must be 1 to 64. It fails if value needs more bits than that.
func (e *BitStreamEncoder) WriteBits(value uint64, numBits int) error {
	if numBits < 1 || numBits > 64 {
		return NewErrorf(ErrorInvalidValue, "invalid bit size: %d (must be 1-64)", numBits)
	}
	if numBits < 64 && value>>numBits != 0 {
		return NewErrorf(ErrorInvalidValue, "%d does not fit in %d bits", value, numBits)
	}

	// Fast path: MSB-first writes of <=8 bits that fit in current byte
	if e.bitOrder == MSBFirst && numBits <= 8 {
		bitsAvailable := 8 - e.bitOffset
		if numBits <= bitsAvailable {
			// All bits fit in current byte
			e.currentByte |= uint8(value) << (bitsAvailable - numBits)
			e.bitOffset += numBits
			if e.bitOffset == 8 {
				e.bytes = append(e.bytes, e.currentByte)
				e.currentByte = 0
				e.bitOffset = 0
			}
			return nil
		}
	}

	if e.bitOrder == LSBFirst {
		for i := 0; i < numBits; i++ {
			bit := uint8((value >> i) & 1)
			e.WriteBit(bit)
		}
	} else {
		for i := numBits - 1; i >= 0; i-- {
			bit := uint8((value >> i) & 1)
			e.WriteBit(bit)
		}
	}
	return nil
}

// WriteSignedBits writes value as a two's complement number of numBits bits (1 to 64).
// It fails if such a number cannot hold it.
func (e *BitStreamEncoder) WriteSignedBits(value int64, numBits int) error {
	if numBits < 1 || numBits > 64 {
		return NewErrorf(ErrorInvalidValue, "invalid bit size: %d (must be 1-64)", numBits)
	}
	unused := 64 - numBits
	if value<<unused>>unused != value {
		return NewErrorf(ErrorInvalidValue, "%d does not fit in %d signed bits", value, numBits)
	}
	return e.WriteBits(uint64(value)<<unused>>unused, numBits)
}

// ReadSignedBits reads a two's complement number of numBits bits (1 to 64).
func (d *BitStreamDecoder) ReadSignedBits(numBits int) (int64, error) {
	value, err := d.ReadBits(numBits)
	if err != nil {
		return 0, err
	}
	unused := 64 - numBits
	return int64(value<<unused) >> unused, nil
}

// ReadUint16 reads a 16-bit unsigned integer
func (d *BitStreamDecoder) ReadUint16(endianness Endianness) (uint16, error) {
	if d.bitOffset == 0 {
		if d.byteOffset+2 > len(d.bytes) {
			return 0, d.endOfInput()
		}
		var v uint16
		if endianness == BigEndian {
			v = binary.BigEndian.Uint16(d.bytes[d.byteOffset:])
		} else {
			v = binary.LittleEndian.Uint16(d.bytes[d.byteOffset:])
		}
		d.byteOffset += 2
		return v, nil
	}

	// Not byte-aligned: fallback to byte-at-a-time
	if endianness == BigEndian {
		high, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		low, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		return (uint16(high) << 8) | uint16(low), nil
	}

	low, err := d.ReadUint8()
	if err != nil {
		return 0, err
	}
	high, err := d.ReadUint8()
	if err != nil {
		return 0, err
	}
	return (uint16(high) << 8) | uint16(low), nil
}

// ReadUint32 reads a 32-bit unsigned integer
func (d *BitStreamDecoder) ReadUint32(endianness Endianness) (uint32, error) {
	if d.bitOffset == 0 {
		if d.byteOffset+4 > len(d.bytes) {
			return 0, d.endOfInput()
		}
		var v uint32
		if endianness == BigEndian {
			v = binary.BigEndian.Uint32(d.bytes[d.byteOffset:])
		} else {
			v = binary.LittleEndian.Uint32(d.bytes[d.byteOffset:])
		}
		d.byteOffset += 4
		return v, nil
	}

	// Not byte-aligned: fallback to byte-at-a-time
	if endianness == BigEndian {
		b0, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		b1, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		b2, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		b3, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		return (uint32(b0) << 24) | (uint32(b1) << 16) | (uint32(b2) << 8) | uint32(b3), nil
	}

	b0, err := d.ReadUint8()
	if err != nil {
		return 0, err
	}
	b1, err := d.ReadUint8()
	if err != nil {
		return 0, err
	}
	b2, err := d.ReadUint8()
	if err != nil {
		return 0, err
	}
	b3, err := d.ReadUint8()
	if err != nil {
		return 0, err
	}
	return (uint32(b3) << 24) | (uint32(b2) << 16) | (uint32(b1) << 8) | uint32(b0), nil
}

// ReadUint64 reads a 64-bit unsigned integer
func (d *BitStreamDecoder) ReadUint64(endianness Endianness) (uint64, error) {
	if d.bitOffset == 0 {
		if d.byteOffset+8 > len(d.bytes) {
			return 0, d.endOfInput()
		}
		var v uint64
		if endianness == BigEndian {
			v = binary.BigEndian.Uint64(d.bytes[d.byteOffset:])
		} else {
			v = binary.LittleEndian.Uint64(d.bytes[d.byteOffset:])
		}
		d.byteOffset += 8
		return v, nil
	}

	// Not byte-aligned: fallback to byte-at-a-time
	if endianness == BigEndian {
		var result uint64
		for i := 0; i < 8; i++ {
			b, err := d.ReadUint8()
			if err != nil {
				return 0, err
			}
			result = (result << 8) | uint64(b)
		}
		return result, nil
	}

	var result uint64
	for i := 0; i < 8; i++ {
		b, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		result = result | (uint64(b) << (i * 8))
	}
	return result, nil
}

// PeekUint8 reads an 8-bit unsigned integer without advancing the stream position
func (d *BitStreamDecoder) PeekUint8() (uint8, error) {
	// Save current position
	savedByteOffset := d.byteOffset
	savedBitOffset := d.bitOffset

	// Read the value
	val, err := d.ReadUint8()

	// Restore position
	d.byteOffset = savedByteOffset
	d.bitOffset = savedBitOffset

	return val, err
}

// PeekUint16 reads a 16-bit unsigned integer without advancing the stream position
func (d *BitStreamDecoder) PeekUint16(endianness Endianness) (uint16, error) {
	// Save current position
	savedByteOffset := d.byteOffset
	savedBitOffset := d.bitOffset

	// Read the value
	val, err := d.ReadUint16(endianness)

	// Restore position
	d.byteOffset = savedByteOffset
	d.bitOffset = savedBitOffset

	return val, err
}

// PeekUint32 reads a 32-bit unsigned integer without advancing the stream position
func (d *BitStreamDecoder) PeekUint32(endianness Endianness) (uint32, error) {
	// Save current position
	savedByteOffset := d.byteOffset
	savedBitOffset := d.bitOffset

	// Read the value
	val, err := d.ReadUint32(endianness)

	// Restore position
	d.byteOffset = savedByteOffset
	d.bitOffset = savedBitOffset

	return val, err
}

// PeekUint64 reads a 64-bit unsigned integer without advancing the stream position
func (d *BitStreamDecoder) PeekUint64(endianness Endianness) (uint64, error) {
	// Save current position
	savedByteOffset := d.byteOffset
	savedBitOffset := d.bitOffset

	// Read the value
	val, err := d.ReadUint64(endianness)

	// Restore position
	d.byteOffset = savedByteOffset
	d.bitOffset = savedBitOffset

	return val, err
}

// ReadInt8 reads an 8-bit signed integer (two's complement)
func (d *BitStreamDecoder) ReadInt8() (int8, error) {
	unsigned, err := d.ReadUint8()
	if err != nil {
		return 0, err
	}
	// Two's complement conversion using casting
	return int8(unsigned), nil
}

// ReadInt16 reads a 16-bit signed integer (two's complement)
func (d *BitStreamDecoder) ReadInt16(endianness Endianness) (int16, error) {
	unsigned, err := d.ReadUint16(endianness)
	if err != nil {
		return 0, err
	}
	// Two's complement conversion using casting
	return int16(unsigned), nil
}

// ReadInt32 reads a 32-bit signed integer (two's complement)
func (d *BitStreamDecoder) ReadInt32(endianness Endianness) (int32, error) {
	unsigned, err := d.ReadUint32(endianness)
	if err != nil {
		return 0, err
	}
	// Two's complement conversion using casting
	return int32(unsigned), nil
}

// ReadInt64 reads a 64-bit signed integer (two's complement)
func (d *BitStreamDecoder) ReadInt64(endianness Endianness) (int64, error) {
	unsigned, err := d.ReadUint64(endianness)
	if err != nil {
		return 0, err
	}
	// Two's complement conversion using casting
	return int64(unsigned), nil
}

// WriteUint16 writes a 16-bit unsigned integer
func (e *BitStreamEncoder) WriteUint16(value uint16, endianness Endianness) {
	if e.bitOffset == 0 {
		var buf [2]byte
		if endianness == BigEndian {
			binary.BigEndian.PutUint16(buf[:], value)
		} else {
			binary.LittleEndian.PutUint16(buf[:], value)
		}
		e.bytes = append(e.bytes, buf[:]...)
		return
	}
	if endianness == BigEndian {
		e.WriteUint8(uint8((value >> 8) & 0xFF))
		e.WriteUint8(uint8(value & 0xFF))
	} else {
		e.WriteUint8(uint8(value & 0xFF))
		e.WriteUint8(uint8((value >> 8) & 0xFF))
	}
}

// WriteUint32 writes a 32-bit unsigned integer
func (e *BitStreamEncoder) WriteUint32(value uint32, endianness Endianness) {
	if e.bitOffset == 0 {
		var buf [4]byte
		if endianness == BigEndian {
			binary.BigEndian.PutUint32(buf[:], value)
		} else {
			binary.LittleEndian.PutUint32(buf[:], value)
		}
		e.bytes = append(e.bytes, buf[:]...)
		return
	}
	if endianness == BigEndian {
		e.WriteUint8(uint8((value >> 24) & 0xFF))
		e.WriteUint8(uint8((value >> 16) & 0xFF))
		e.WriteUint8(uint8((value >> 8) & 0xFF))
		e.WriteUint8(uint8(value & 0xFF))
	} else {
		e.WriteUint8(uint8(value & 0xFF))
		e.WriteUint8(uint8((value >> 8) & 0xFF))
		e.WriteUint8(uint8((value >> 16) & 0xFF))
		e.WriteUint8(uint8((value >> 24) & 0xFF))
	}
}

// WriteUint64 writes a 64-bit unsigned integer
func (e *BitStreamEncoder) WriteUint64(value uint64, endianness Endianness) {
	if e.bitOffset == 0 {
		var buf [8]byte
		if endianness == BigEndian {
			binary.BigEndian.PutUint64(buf[:], value)
		} else {
			binary.LittleEndian.PutUint64(buf[:], value)
		}
		e.bytes = append(e.bytes, buf[:]...)
		return
	}
	if endianness == BigEndian {
		e.WriteUint8(uint8((value >> 56) & 0xFF))
		e.WriteUint8(uint8((value >> 48) & 0xFF))
		e.WriteUint8(uint8((value >> 40) & 0xFF))
		e.WriteUint8(uint8((value >> 32) & 0xFF))
		e.WriteUint8(uint8((value >> 24) & 0xFF))
		e.WriteUint8(uint8((value >> 16) & 0xFF))
		e.WriteUint8(uint8((value >> 8) & 0xFF))
		e.WriteUint8(uint8(value & 0xFF))
	} else {
		e.WriteUint8(uint8(value & 0xFF))
		e.WriteUint8(uint8((value >> 8) & 0xFF))
		e.WriteUint8(uint8((value >> 16) & 0xFF))
		e.WriteUint8(uint8((value >> 24) & 0xFF))
		e.WriteUint8(uint8((value >> 32) & 0xFF))
		e.WriteUint8(uint8((value >> 40) & 0xFF))
		e.WriteUint8(uint8((value >> 48) & 0xFF))
		e.WriteUint8(uint8((value >> 56) & 0xFF))
	}
}

// WriteInt8 writes an 8-bit signed integer (two's complement)
func (e *BitStreamEncoder) WriteInt8(value int8) {
	// Two's complement conversion using casting
	e.WriteUint8(uint8(value))
}

// WriteInt16 writes a 16-bit signed integer (two's complement)
func (e *BitStreamEncoder) WriteInt16(value int16, endianness Endianness) {
	// Two's complement conversion using casting
	e.WriteUint16(uint16(value), endianness)
}

// WriteInt32 writes a 32-bit signed integer (two's complement)
func (e *BitStreamEncoder) WriteInt32(value int32, endianness Endianness) {
	// Two's complement conversion using casting
	e.WriteUint32(uint32(value), endianness)
}

// WriteInt64 writes a 64-bit signed integer (two's complement)
func (e *BitStreamEncoder) WriteInt64(value int64, endianness Endianness) {
	// Two's complement conversion using casting
	e.WriteUint64(uint64(value), endianness)
}

// ReadFloat32 reads a 32-bit IEEE 754 float
func (d *BitStreamDecoder) ReadFloat32(endianness Endianness) (float32, error) {
	bits, err := d.ReadUint32(endianness)
	if err != nil {
		return 0, err
	}
	return math.Float32frombits(bits), nil
}

// ReadFloat64 reads a 64-bit IEEE 754 float
func (d *BitStreamDecoder) ReadFloat64(endianness Endianness) (float64, error) {
	bits, err := d.ReadUint64(endianness)
	if err != nil {
		return 0, err
	}
	return math.Float64frombits(bits), nil
}

// WriteFloat32 writes a 32-bit IEEE 754 float
func (e *BitStreamEncoder) WriteFloat32(value float32, endianness Endianness) {
	e.WriteUint32(math.Float32bits(value), endianness)
}

// WriteFloat64 writes a 64-bit IEEE 754 float
func (e *BitStreamEncoder) WriteFloat64(value float64, endianness Endianness) {
	e.WriteUint64(math.Float64bits(value), endianness)
}

// WriteVarlengthDER writes a variable-length integer using DER encoding
// - Short form: 0x00-0x7F (values 0-127)
// - Long form: 0x80+N followed by N bytes big-endian (values 128+)
func (e *BitStreamEncoder) WriteVarlengthDER(value uint64) {
	if value < 128 {
		// Short form: single byte
		e.WriteUint8(uint8(value))
		return
	}

	// Long form: determine number of bytes needed
	numBytes := 0
	temp := value
	for temp > 0 {
		numBytes++
		temp >>= 8
	}

	// Write length-of-length byte
	e.WriteUint8(uint8(0x80 | numBytes))

	// Write length bytes in big-endian order
	for i := numBytes - 1; i >= 0; i-- {
		e.WriteUint8(uint8((value >> (i * 8)) & 0xFF))
	}
}

// VarlengthDERSize calculates the encoded size of a DER variable-length integer
// - Short form (0-127): 1 byte
// - Long form (128+): 1 + ceil(log256(value)) bytes
func VarlengthDERSize(value uint64) int {
	if value < 128 {
		return 1
	}

	// Count bytes needed for the value
	numBytes := 0
	temp := value
	for temp > 0 {
		numBytes++
		temp >>= 8
	}

	// 1 byte for 0x80+N, plus N bytes for value
	return 1 + numBytes
}

// VarlengthLEB128Size calculates the encoded byte size of an unsigned LEB128 value.
func VarlengthLEB128Size(value uint64) int {
	size := 1
	for value >= 0x80 {
		value >>= 7
		size++
	}
	return size
}

// VarlengthVLQSize calculates the encoded byte size of a VLQ (MIDI-style)
// value: 7 bits per byte, like LEB128 but most significant group first.
func VarlengthVLQSize(value uint64) int {
	return VarlengthLEB128Size(value)
}

// VarlengthEBMLSize calculates the encoded byte size of an EBML VINT: n bytes
// hold 7*n value bits, of which the all-ones value is reserved.
func VarlengthEBMLSize(value uint64) int {
	size := 1
	for size < 8 && value >= (uint64(1)<<(7*uint(size)))-1 {
		size++
	}
	return size
}

// VarlengthZigZagSize calculates the encoded byte size of a zigzag-encoded
// signed integer (zigzag transform then LEB128).
func VarlengthZigZagSize(value int64) int {
	zz := uint64((value << 1) ^ (value >> 63))
	size := 1
	for zz >= 0x80 {
		zz >>= 7
		size++
	}
	return size
}

// VarlengthSLEB128Size calculates the encoded byte size of a signed LEB128 value.
func VarlengthSLEB128Size(value int64) int {
	size := 0
	for {
		b := uint8(value & 0x7F)
		value >>= 7
		size++
		signBitSet := (b & 0x40) != 0
		if (value == 0 && !signBitSet) || (value == -1 && signBitSet) {
			break
		}
	}
	return size
}

// WriteVarlengthLEB128 writes a variable-length integer using LEB128 encoding
// - MSB continuation bit, little-endian, 7 bits per byte
// - Used in Protocol Buffers, WebAssembly, DWARF
func (e *BitStreamEncoder) WriteVarlengthLEB128(value uint64) {
	for {
		b := uint8(value & 0x7F) // Get lower 7 bits
		value >>= 7              // Shift right by 7 bits

		if value != 0 {
			b |= 0x80 // Set continuation bit
		}

		e.WriteUint8(b)

		if value == 0 {
			break
		}
	}
}

// WriteVarlengthZigZag writes a signed integer using zigzag + unsigned LEB128.
// zigzag(n) = (n << 1) ^ (n >> 63). Used by protobuf sint and Thrift compact.
func (e *BitStreamEncoder) WriteVarlengthZigZag(value int64) {
	zz := uint64((value << 1) ^ (value >> 63))
	e.WriteVarlengthLEB128(zz)
}

// WriteVarlengthSLEB128 writes a signed integer using signed LEB128 (SLEB128).
// Sign-extension based; distinct wire format from zigzag. Used by DWARF / WASM.
func (e *BitStreamEncoder) WriteVarlengthSLEB128(value int64) {
	for {
		b := uint8(value & 0x7F)
		value >>= 7 // arithmetic shift (Go >> on signed is arithmetic)
		signBitSet := (b & 0x40) != 0
		if (value == 0 && !signBitSet) || (value == -1 && signBitSet) {
			e.WriteUint8(b)
			break
		}
		b |= 0x80
		e.WriteUint8(b)
	}
}

// WriteVarlengthEBML writes a variable-length integer using EBML VINT encoding
// - Leading zeros indicate width, self-synchronizing
// - Used in Matroska/WebM
// - Max 8 bytes (56 bits), of which the all-ones value is reserved
func (e *BitStreamEncoder) WriteVarlengthEBML(value uint64) error {
	if value > (uint64(1)<<56)-2 {
		return NewErrorf(ErrorInvalidValue, "EBML VINT value %d exceeds maximum (2^56 - 2)", value)
	}

	// Determine width needed (including marker bit)
	// 1 byte: 0-126 (7 bits data)
	// 2 bytes: 127-16382 (14 bits data)
	// 3 bytes: 16383-2097151 (21 bits data)
	// etc.

	width := 1
	maxVal := (uint64(1) << 7) - 2 // -2 because marker bit takes one value

	for value > maxVal && width < 8 {
		width++
		maxVal = (uint64(1) << (width * 7)) - 2
	}

	// Set marker bit: leading zeros followed by 1
	markerBit := uint64(1) << (width * 7)
	encoded := markerBit | value

	// Write bytes in big-endian order
	for i := width - 1; i >= 0; i-- {
		e.WriteUint8(uint8((encoded >> (i * 8)) & 0xFF))
	}
	return nil
}

// WriteVarlengthVLQ writes a variable-length integer using VLQ encoding (MIDI style)
// - MSB-first (big-endian), 7 bits per byte, MSB is continuation bit
// - Used in MIDI files, Git packfiles
// - Max 4 bytes (28 bits), max value 0x0FFFFFFF
func (e *BitStreamEncoder) WriteVarlengthVLQ(value uint64) error {
	if value > 0x0FFFFFFF {
		return NewErrorf(ErrorInvalidValue, "VLQ value %d exceeds maximum (0x0FFFFFFF)", value)
	}

	// Collect bytes in reverse order (LSB first)
	var bytes [4]uint8
	numBytes := 0

	// First byte (LSB) has continuation bit = 0
	bytes[numBytes] = uint8(value & 0x7F)
	numBytes++
	value >>= 7

	// Subsequent bytes have continuation bit = 1
	for value > 0 && numBytes < 4 {
		bytes[numBytes] = uint8((value & 0x7F) | 0x80)
		numBytes++
		value >>= 7
	}

	// Write bytes in reverse order (MSB first)
	for i := numBytes - 1; i >= 0; i-- {
		e.WriteUint8(bytes[i])
	}
	return nil
}

// ReadVarlengthDER reads a variable-length integer using DER encoding
// - Short form: 0x00-0x7F (values 0-127)
// - Long form: 0x80+N followed by N bytes big-endian (values 128+)
func (d *BitStreamDecoder) ReadVarlengthDER() (uint64, error) {
	firstByte, err := d.ReadUint8()
	if err != nil {
		return 0, err
	}

	if firstByte < 0x80 {
		// Short form: single byte value
		return uint64(firstByte), nil
	}

	// Long form: 0x80 + number of length bytes
	numBytes := int(firstByte & 0x7F)

	if numBytes == 0 {
		return 0, NewError(ErrorInvalidEncoding, "DER indefinite length (0x80) not supported")
	}

	if numBytes > 8 {
		return 0, NewErrorf(ErrorInvalidEncoding, "DER length too large: %d bytes (max 8 supported)", numBytes)
	}

	// Read length bytes in big-endian order
	var value uint64
	for i := 0; i < numBytes; i++ {
		b, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		value = (value << 8) | uint64(b)
	}

	if value < 128 || value>>(8*(numBytes-1)) == 0 {
		return 0, NewError(ErrorInvalidEncoding, "DER length encoding is not minimal")
	}

	return value, nil
}

// ReadVarlengthLEB128 reads a variable-length integer using LEB128 encoding
// - MSB continuation bit, little-endian, 7 bits per byte
// - Used in Protocol Buffers, WebAssembly, DWARF
func (d *BitStreamDecoder) ReadVarlengthLEB128() (uint64, error) {
	return d.readLEB128(false)
}

// ReadVarlengthLEB128Canonical reads canonical LEB128: the bytes of minimal
// LEB128 and nothing else. It rejects over-long forms (a multi-byte encoding
// whose last byte is 0x00) and values above 64 bits, so each value has exactly
// one encoding.
func (d *BitStreamDecoder) ReadVarlengthLEB128Canonical() (uint64, error) {
	return d.readLEB128(true)
}

// readLEB128 reads unsigned LEB128 limited to 64 bits. The tenth byte may only
// carry bit 63; later bytes may only pad (plain form) and are an error in
// canonical form.
func (d *BitStreamDecoder) readLEB128(canonical bool) (uint64, error) {
	var result uint64
	for index := 0; ; index++ {
		b, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		payload := b & 0x7F
		var allowed byte
		switch {
		case index < 9:
			allowed = 0x7F
		case index == 9:
			allowed = 0x01
		}
		if payload&^allowed != 0 || (canonical && index == 9 && b&0x80 != 0) {
			return 0, NewError(ErrorInvalidEncoding, "LEB128 value too large (exceeds 64 bits)")
		}
		if index < 10 {
			result |= uint64(payload) << (7 * uint(index))
		}
		if b&0x80 == 0 {
			if canonical && b == 0 && index > 0 {
				return 0, NewError(ErrorInvalidEncoding, "LEB128 encoding is not minimal (over-long form)")
			}
			return result, nil
		}
	}
}

// ReadVarlengthZigZag reads a zigzag-encoded signed integer (LEB128 then decode).
func (d *BitStreamDecoder) ReadVarlengthZigZag() (int64, error) {
	u, err := d.ReadVarlengthLEB128()
	if err != nil {
		return 0, err
	}
	// zigzag decode: (u >> 1) ^ -(u & 1)
	return int64(u>>1) ^ -int64(u&1), nil
}

// ReadVarlengthSLEB128 reads a signed LEB128 (SLEB128) integer limited to 64 bits with sign extension.
func (d *BitStreamDecoder) ReadVarlengthSLEB128() (int64, error) {
	var result uint64
	for index := uint(0); ; index++ {
		b, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		payload := b & 0x7F
		if index == 9 {
			// Tenth byte carries only bit 63 (sign bit) + 6 sign-extension bits.
			if (b&0x80) != 0 || (payload != 0x00 && payload != 0x7F) {
				return 0, NewError(ErrorInvalidEncoding, "SLEB128 value too large (exceeds 64 bits)")
			}
			if payload == 0x7F {
				result |= uint64(1) << 63
			}
			return int64(result), nil
		}
		result |= uint64(payload) << (7 * index)
		if (b & 0x80) == 0 {
			shift := 7 * (index + 1)
			if (b & 0x40) != 0 {
				result |= ^uint64(0) << shift
			}
			return int64(result), nil
		}
	}
}

// ReadVarlengthEBML reads a variable-length integer using EBML VINT encoding
// - Leading zeros indicate width, self-synchronizing
// - Used in Matroska/WebM
func (d *BitStreamDecoder) ReadVarlengthEBML() (uint64, error) {
	firstByte, err := d.ReadUint8()
	if err != nil {
		return 0, err
	}

	// Find width by counting leading zeros
	width := 1
	mask := uint8(0x80)

	for width <= 8 && (firstByte&mask) == 0 {
		width++
		mask >>= 1
	}

	if width > 8 {
		return 0, NewError(ErrorInvalidEncoding, "EBML VINT: no marker bit found in first byte")
	}

	// Start with first byte, removing marker bit
	value := uint64(firstByte & (mask - 1))

	// Read remaining bytes
	for i := 1; i < width; i++ {
		b, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		value = (value << 8) | uint64(b)
	}

	return value, nil
}

// ReadVarlengthVLQ reads a variable-length integer using VLQ encoding (MIDI style)
// - MSB-first (big-endian), 7 bits per byte, MSB is continuation bit
// - Used in MIDI files, Git packfiles
// - Max 4 bytes (28 bits), max value 0x0FFFFFFF
func (d *BitStreamDecoder) ReadVarlengthVLQ() (uint64, error) {
	var result uint64
	bytesRead := 0

	for {
		if bytesRead >= 4 {
			return 0, NewError(ErrorInvalidEncoding, "VLQ value too large (exceeds 4 bytes)")
		}

		b, err := d.ReadUint8()
		if err != nil {
			return 0, err
		}
		bytesRead++

		// Add 7 bits of data (MSB-first, so shift existing bits left)
		result = (result << 7) | uint64(b&0x7F)

		// Check continuation bit
		if (b & 0x80) == 0 {
			// No continuation bit, we're done
			break
		}
	}

	return result, nil
}

// CRC32 computes the CRC32 checksum (IEEE polynomial) of the given data.
// This matches the CRC32 implementation used by ZIP and other formats.
func CRC32(data []byte) uint32 {
	return crc32.ChecksumIEEE(data)
}

// StringSize returns the number of bytes s takes in an encoding of the schema
// ("utf8", "ascii", "latin1" or "utf16"), without encoding it.
func StringSize(s string, encoding string) int {
	switch encoding {
	case "utf16":
		return UTF16Size(s)
	case "latin1", "ascii":
		return utf8.RuneCountInString(s)
	}
	return len(s)
}

// UTF16Size returns the number of bytes s takes in UTF-16, without encoding it.
func UTF16Size(s string) int {
	size := 0
	for _, r := range s {
		if r > 0xFFFF {
			size += 4 // surrogate pair
		} else {
			size += 2
		}
	}
	return size
}

// UntilZero returns what precedes the first zero byte of a fixed-length string.
// The rest is padding, or left over.
func UntilZero(data []byte) []byte {
	if end := bytes.IndexByte(data, 0); end >= 0 {
		return data[:end]
	}
	return data
}
