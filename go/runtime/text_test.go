package runtime

import (
	"errors"
	"testing"
)

func TestTextErrorCodes(t *testing.T) {
	check := func(what string, err error, code string) {
		t.Helper()
		var failure *BinSchemaError
		if !errors.As(err, &failure) || failure.Code != code {
			t.Errorf("%s: got %v, want %s", what, err, code)
		}
	}
	encoder := NewBitStreamEncoder(MSBFirst)
	check("é in ASCII", encoder.WriteText("é", "ascii", BigEndian), ErrorInvalidValue)
	check("€ in Latin-1", encoder.WriteText("€", "latin1", BigEndian), ErrorInvalidValue)
	check("a zero", encoder.WriteTerminatedText("a\x00", "utf8", BigEndian), ErrorInvalidValue)
	check("too long", encoder.WritePaddedText("abc", 2, "utf8", BigEndian), ErrorInvalidValue)
	// A Go string can hold any bytes
	for _, encoding := range []string{"utf8", "ascii", "latin1", "utf16"} {
		check("not UTF-8, in "+encoding, encoder.WriteText("a\xff", encoding, BigEndian), ErrorInvalidUTF8)
	}

	for _, wrong := range []struct{ bytes, encoding, code string }{
		{"\xC3", "utf8", ErrorInvalidUTF8},
		{"\xC3", "ascii", ErrorInvalidEncoding},
		{"\x00A\x00", "utf16", ErrorInvalidEncoding},
		{"\xD8\x3D", "utf16", ErrorInvalidEncoding},
		{"\xDE\x00\xD8\x3D", "utf16", ErrorInvalidEncoding},
	} {
		_, err := NewBitStreamDecoder([]byte(wrong.bytes), MSBFirst).ReadText(len(wrong.bytes), wrong.encoding, BigEndian)
		check(wrong.encoding, err, wrong.code)
	}
}

func TestReplacementCharacterIsText(t *testing.T) {
	text, err := NewBitStreamDecoder([]byte{0xFF, 0xFD}, MSBFirst).ReadText(2, "utf16", BigEndian)
	if err != nil || text != "\uFFFD" {
		t.Errorf("got %q, %v", text, err)
	}
}
