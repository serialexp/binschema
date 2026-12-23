package runtime

import (
	"bytes"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// Text in the encodings of the schema: "utf8", "ascii", "latin1" and "utf16". The
// endianness matters for UTF-16 only. Text that an encoding does not have, and bytes
// that are no text in it, are errors.

// StringSize returns the number of bytes s takes in an encoding, without encoding it.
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

// WriteText writes text without anything that tells where it ends.
func (e *BitStreamEncoder) WriteText(text string, encoding string, endianness Endianness) error {
	if !utf8.ValidString(text) {
		return NewErrorf(ErrorInvalidUTF8, "string %q is not valid UTF-8", text)
	}
	switch encoding {
	case "utf16":
		for _, r := range text {
			if r > 0xFFFF {
				high, low := utf16.EncodeRune(r)
				e.WriteUint16(uint16(high), endianness)
				e.WriteUint16(uint16(low), endianness)
			} else {
				e.WriteUint16(uint16(r), endianness)
			}
		}
	case "latin1", "ascii":
		highest := rune(0xFF)
		if encoding == "ascii" {
			highest = 0x7F
		}
		for _, r := range text {
			if r > highest {
				return NewErrorf(ErrorInvalidValue, "character %q does not exist in %s", r, encoding)
			}
			e.WriteUint8(uint8(r))
		}
	default:
		if e.bitOffset == 0 {
			e.bytes = append(e.bytes, text...)
			return nil
		}
		for i := 0; i < len(text); i++ {
			e.WriteUint8(text[i])
		}
	}
	return nil
}

// checkNoZero fails if text that is read up to the first zero contains one.
func checkNoZero(text string) error {
	if strings.IndexByte(text, 0) >= 0 {
		return NewErrorf(ErrorInvalidValue, "string %q contains a zero, where it would end", text)
	}
	return nil
}

// WriteTerminatedText writes text and the zero that ends it.
func (e *BitStreamEncoder) WriteTerminatedText(text string, encoding string, endianness Endianness) error {
	if err := checkNoZero(text); err != nil {
		return err
	}
	if err := e.WriteText(text, encoding, endianness); err != nil {
		return err
	}
	if encoding == "utf16" {
		e.WriteUint8(0)
	}
	e.WriteUint8(0)
	return nil
}

// WritePaddedText writes text that gets byteLength bytes, the rest of them zero.
func (e *BitStreamEncoder) WritePaddedText(text string, byteLength int, encoding string, endianness Endianness) error {
	if err := checkNoZero(text); err != nil {
		return err
	}
	size := StringSize(text, encoding)
	if size > byteLength {
		return NewErrorf(ErrorInvalidValue, "string %q takes %d bytes in %s, but there are %d", text, size, encoding, byteLength)
	}
	if err := e.WriteText(text, encoding, endianness); err != nil {
		return err
	}
	for ; size < byteLength; size++ {
		e.WriteUint8(0)
	}
	return nil
}

// decodeText returns the text that all of data stands for.
func decodeText(data []byte, encoding string, endianness Endianness) (string, error) {
	switch encoding {
	case "utf16":
		return decodeUTF16(data, endianness)
	case "latin1":
		var text strings.Builder
		text.Grow(len(data))
		for _, b := range data {
			text.WriteRune(rune(b))
		}
		return text.String(), nil
	case "ascii":
		for i, b := range data {
			if b > 0x7F {
				return "", NewErrorf(ErrorInvalidEncoding, "byte %d at %d in a string is not ASCII", b, i)
			}
		}
	default:
		if !utf8.Valid(data) {
			return "", NewError(ErrorInvalidUTF8, "invalid UTF-8 in a string")
		}
	}
	return string(data), nil
}

func decodeUTF16(data []byte, endianness Endianness) (string, error) {
	if len(data)%2 != 0 {
		return "", NewErrorf(ErrorInvalidEncoding, "%d bytes are not a whole number of UTF-16 code units", len(data))
	}
	var text strings.Builder
	text.Grow(len(data) / 2)
	for i := 0; i < len(data); i += 2 {
		r := utf16Unit(data[i:], endianness)
		if utf16.IsSurrogate(r) {
			low := rune(0)
			if i+2 < len(data) {
				low = utf16Unit(data[i+2:], endianness)
			}
			r = utf16.DecodeRune(r, low)
			if r == utf8.RuneError {
				return "", NewError(ErrorInvalidEncoding, "unpaired surrogate in a UTF-16 string")
			}
			i += 2
		}
		text.WriteRune(r)
	}
	return text.String(), nil
}

func utf16Unit(data []byte, endianness Endianness) rune {
	if endianness == LittleEndian {
		return rune(data[0]) | rune(data[1])<<8
	}
	return rune(data[0])<<8 | rune(data[1])
}

// ReadText reads text that takes byteLength bytes.
func (d *BitStreamDecoder) ReadText(byteLength int, encoding string, endianness Endianness) (string, error) {
	data, err := d.ReadBytesSlice(byteLength)
	if err != nil {
		return "", err
	}
	return decodeText(data, encoding, endianness)
}

// ReadPaddedText reads text that takes byteLength bytes and ends at the first zero, if
// any. What follows that is padding, or left over.
func (d *BitStreamDecoder) ReadPaddedText(byteLength int, encoding string, endianness Endianness) (string, error) {
	data, err := d.ReadBytesSlice(byteLength)
	if err != nil {
		return "", err
	}
	return decodeText(untilZero(data, encoding), encoding, endianness)
}

func untilZero(data []byte, encoding string) []byte {
	if encoding != "utf16" {
		if end := bytes.IndexByte(data, 0); end >= 0 {
			return data[:end]
		}
		return data
	}
	for end := 0; end+1 < len(data); end += 2 {
		if data[end] == 0 && data[end+1] == 0 {
			return data[:end]
		}
	}
	return data
}

// ReadTerminatedText reads text up to the first zero, and skips that.
func (d *BitStreamDecoder) ReadTerminatedText(encoding string, endianness Endianness) (string, error) {
	var data []byte
	for {
		first, err := d.ReadUint8()
		if err != nil {
			return "", err
		}
		if encoding != "utf16" {
			if first == 0 {
				break
			}
			data = append(data, first)
			continue
		}
		second, err := d.ReadUint8()
		if err != nil {
			return "", err
		}
		if first == 0 && second == 0 {
			break
		}
		data = append(data, first, second)
	}
	return decodeText(data, encoding, endianness)
}
