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
