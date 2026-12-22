package runtime

import (
	"testing"
	"unicode/utf16"
)

func TestUTF16SizeMatchesEncoding(t *testing.T) {
	for _, s := range []string{"", "abc", "é", "日本", "a😀b", "\xff", "a\xf0\x9fb", "\uffff"} {
		want := len(utf16.Encode([]rune(s))) * 2
		if got := UTF16Size(s); got != want {
			t.Errorf("UTF16Size(%q) = %d, want %d", s, got, want)
		}
	}
}
