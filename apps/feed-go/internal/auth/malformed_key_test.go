package auth

import "testing"

// headerDeliveredToken (ListOptions.MalformedKey) admits only what a header value delivers: printable
// ASCII, tab and bytes above 0x7e; any other control byte or DEL is not decided.
func TestHeaderDeliveredToken(t *testing.T) {
	for token, want := range map[string]bool{
		"k-read": true, "k-r\tad": true, "k-r\xe9ad": true, "k-r\xa0": true,
		"k-r\x00ad": false, "k-r\x01ad": false, "k-r\x1fad": false, "k-r\x7fad": false, "k r": false,
	} {
		if got := headerDeliveredToken(token); got != want {
			t.Errorf("%q = %v, want %v", token, got, want)
		}
	}
}

// jsTrimLatin1 is JS's trim over latin-1 characters: tab, LF, VT, FF, CR, space and 0xa0 off both ends,
// nothing inside, and 0x85 (no JS whitespace) kept.
func TestJSTrimLatin1(t *testing.T) {
	for in, want := range map[string]string{
		"\tk-read": "k-read", "k-read\t": "k-read", "\xa0k-read": "k-read", "k-read\xa0": "k-read",
		" \t\xa0\r\n\v\fk-read\xa0\t ": "k-read", "k-r\tad": "k-r\tad", "\x85k-read": "\x85k-read",
		"k-read\xc2\xa0": "k-read\xc2", "\t\xa0": "",
	} {
		if got := jsTrimLatin1(in); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}
