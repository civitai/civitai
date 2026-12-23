package auth

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// headerDeliveredToken (ListOptions.MalformedKey) admits only what a header value delivers: printable
// ASCII, tab and bytes above 0x7e; any other control byte or DEL is not decided.
func TestHeaderDeliveredToken(t *testing.T) {
	for _, c := range []struct {
		token string
		want  bool
	}{
		{"k-read", true}, {"k-r\tad", true}, {"k-r\xe9ad", true}, {"k-r\xa0", true},
		{"k-r\x00ad", false}, {"k-r\x01ad", false}, {"k-r\x1fad", false}, {"k-r\x7fad", false}, {"k r", false},
	} {
		if got := headerDeliveredToken(c.token); got != c.want {
			t.Errorf("%q = %v, want %v", c.token, got, c.want)
		}
	}
}

// jsTrimLatin1 is JS's trim over latin-1 characters: tab, LF, VT, FF, CR, space and 0xa0 off both ends,
// nothing inside, and 0x85 (no JS whitespace) kept.
func TestJSTrimLatin1(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"\tk-read", "k-read"}, {"k-read\t", "k-read"}, {"\xa0k-read", "k-read"}, {"k-read\xa0", "k-read"},
		{" \t\xa0\r\n\v\fk-read\xa0\t ", "k-read"}, {"k-r\tad", "k-r\tad"}, {"\x85k-read", "\x85k-read"},
		{"k-read\xc2\xa0", "k-read\xc2"}, {"\t\xa0", ""},
	} {
		if got := jsTrimLatin1(c.in); got != c.want {
			t.Errorf("%q -> %q, want %q", c.in, got, c.want)
		}
	}
}

// ListOptions.MalformedKey on the list credential (ListCredentialWith): a header bearer still malformed
// once JS-trimmed is the no-row key (class miss, UnknownKey, no principal read: no row can hold its
// hash); one that trims to a well-formed key (getSessionFromBearerToken hashes `key.trim()`, so it
// authenticates in Node), a `?token=`, and every malformed key with the option off stay
// `bearer-malformed` (class other), not the unknown key.
func TestListCredentialMalformedKey(t *testing.T) {
	f, reads := restFixture(t)
	const list = "/api/v1/models?limit=2"
	authz := func(v string) [2]string { return [2]string{"Authorization", v} }
	for _, c := range []struct {
		name    string
		target  string
		headers [][2]string
		on      bool
		class   string
		unknown bool
	}{
		{"a latin-1 byte", list, [][2]string{authz("Bearer k-r\xe9ad")}, true, ListKeyMiss, true},
		{"a tab inside", list, [][2]string{authz("Bearer k-re\tad")}, true, ListKeyMiss, true},
		{"trimmed, still malformed", list, [][2]string{authz("Bearer \xa0k-r\xe9ad\t")}, true, ListKeyMiss, true},
		{"leading tab around a valid-shaped key", list, [][2]string{authz("Bearer \tk-read")}, true, ListKeyOther, false},
		{"trailing tab around a valid-shaped key", list, [][2]string{authz("Bearer k-read\t")}, true, ListKeyOther, false},
		{"leading 0xa0 around a valid-shaped key", list, [][2]string{authz("Bearer \xa0k-read")}, true, ListKeyOther, false},
		{"trailing 0xa0 around a valid-shaped key", list, [][2]string{authz("Bearer k-read\xa0")}, true, ListKeyOther, false},
		{"a ?token= with a space", list + "&token=k+read", nil, true, ListKeyOther, false},
		{"off", list, [][2]string{authz("Bearer k-r\xe9ad")}, false, ListKeyOther, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			reads.Store(0)
			r := restRequest(c.target, c.headers...)
			class, _, err := f.r.ListCredentialWith(r.Context(), r, ListOptions{MalformedKey: c.on})
			if fallback.Reason(err) != "bearer-malformed" || class != c.class || UnknownKey(err) != c.unknown {
				t.Fatalf("class %q err %v unknown %v, want %q bearer-malformed unknown %v", class, err, UnknownKey(err), c.class, c.unknown)
			}
			if n := reads.Load(); n != 0 {
				t.Fatalf("principal reads = %d, want 0", n)
			}
		})
	}
}
