package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

// HasSessionToken is readSessionToken's yes or no over the same slots Resolve reads: any non-empty
// value in one of the mode's names, valid or not (a signed-out request can carry one), on any
// Cookie line; an empty value, another cookie's name or a slot the mode does not read is none.
func TestHasSessionToken(t *testing.T) {
	cases := []struct {
		name    string
		names   []string
		cookies []string
		want    bool
	}{
		{"no cookie", sharedMode, nil, false},
		{"shared slot, garbage", sharedMode, []string{"__Secure-civ-token=not.a.token"}, true},
		{"host slot, shared mode", sharedMode, []string{"a=1; __Host-civ-token=x"}, true},
		{"on a second line", sharedMode, []string{"a=1", "__Secure-civ-token=x"}, true},
		{"empty value", sharedMode, []string{"__Secure-civ-token=; b=2"}, false},
		{"a legacy name", sharedMode, []string{"__Secure-civitai-token=x; civitai-token=y"}, false},
		{"shared slot, legacy read off", hostModeNoLegacy, []string{"__Secure-civ-token=x"}, false},
		{"host slot, legacy read off", hostModeNoLegacy, []string{"__Host-civ-token=x"}, true},
	}
	for _, c := range cases {
		r := &Resolver{CookieNames: FixedCookieNames(c.names...)}
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/", nil)
		for _, line := range c.cookies {
			req.Header.Add("Cookie", line)
		}
		if got := r.HasSessionToken(req); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
		if token, name := SessionTokenOf(req, c.names); (token != "") != c.want || (name != "") != c.want {
			t.Errorf("%s: SessionTokenOf %q %q", c.name, token, name)
		}
	}
	// No cookie names configured: nothing is read.
	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/", nil)
	req.Header.Set("Cookie", "__Secure-civ-token=x")
	if (&Resolver{}).HasSessionToken(req) {
		t.Fatal("no cookie names: a token")
	}
}
