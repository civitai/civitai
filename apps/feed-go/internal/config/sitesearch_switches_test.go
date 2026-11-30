package config

import "testing"

// The switches are off unless set, and each reads its own variable.
func TestSiteSearchSwitches(t *testing.T) {
	keys := []string{"FEED_GO_SEARCH_FAST_DECODE", "FEED_GO_SEARCH_ACCEPT_BR", "FEED_GO_SEARCH_HTTP1", "FEED_GO_SEARCH_LEAN_PASSTHROUGH", "FEED_GO_SEARCH_PARITY_FACET_COUNTS", "FEED_GO_SEARCH_SERVE_PROFANITY"}
	for _, k := range keys {
		t.Setenv(k, "")
	}
	// read is each switch in keys' order.
	read := func() [6]bool {
		c := LoadSiteSearch()
		return [6]bool{c.FastDecode, c.AcceptBrotli, c.HTTP1, c.LeanPassthrough, c.ParityFacetCounts, c.ServeProfanity}
	}
	if got := read(); got != [6]bool{} {
		t.Fatalf("defaults %v, want every switch off", got)
	}
	for i, k := range keys {
		t.Setenv(k, "true")
		want := [6]bool{}
		want[i] = true
		if got := read(); got != want {
			t.Errorf("%s=true: %v, want only it on", k, got)
		}
		t.Setenv(k, "")
	}
}
