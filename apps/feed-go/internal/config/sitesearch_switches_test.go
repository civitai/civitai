package config

import "testing"

// The switches are off unless set, and each reads its own variable.
func TestSiteSearchSwitches(t *testing.T) {
	for _, k := range []string{"FEED_GO_SEARCH_FAST_DECODE", "FEED_GO_SEARCH_ACCEPT_BR", "FEED_GO_SEARCH_HTTP1", "FEED_GO_SEARCH_LEAN_PASSTHROUGH", "FEED_GO_SEARCH_PARITY_FACET_COUNTS"} {
		t.Setenv(k, "")
	}
	if c := LoadSiteSearch(); c.FastDecode || c.AcceptBrotli || c.HTTP1 || c.LeanPassthrough || c.ParityFacetCounts {
		t.Fatalf("defaults %+v, want every switch off", c)
	}
	t.Setenv("FEED_GO_SEARCH_FAST_DECODE", "true")
	if c := LoadSiteSearch(); !c.FastDecode || c.AcceptBrotli || c.HTTP1 || c.LeanPassthrough || c.ParityFacetCounts {
		t.Errorf("FAST_DECODE: %+v", c)
	}
	t.Setenv("FEED_GO_SEARCH_FAST_DECODE", "")
	t.Setenv("FEED_GO_SEARCH_ACCEPT_BR", "1")
	if c := LoadSiteSearch(); c.FastDecode || !c.AcceptBrotli || c.HTTP1 || c.LeanPassthrough || c.ParityFacetCounts {
		t.Errorf("ACCEPT_BR: %+v", c)
	}
	t.Setenv("FEED_GO_SEARCH_ACCEPT_BR", "")
	t.Setenv("FEED_GO_SEARCH_HTTP1", "yes")
	if c := LoadSiteSearch(); c.FastDecode || c.AcceptBrotli || !c.HTTP1 || c.LeanPassthrough || c.ParityFacetCounts {
		t.Errorf("HTTP1: %+v", c)
	}
	t.Setenv("FEED_GO_SEARCH_HTTP1", "")
	t.Setenv("FEED_GO_SEARCH_LEAN_PASSTHROUGH", "true")
	if c := LoadSiteSearch(); c.FastDecode || c.AcceptBrotli || c.HTTP1 || !c.LeanPassthrough || c.ParityFacetCounts {
		t.Errorf("LEAN_PASSTHROUGH: %+v", c)
	}
	t.Setenv("FEED_GO_SEARCH_LEAN_PASSTHROUGH", "")
	t.Setenv("FEED_GO_SEARCH_PARITY_FACET_COUNTS", "true")
	if c := LoadSiteSearch(); c.FastDecode || c.AcceptBrotli || c.HTTP1 || c.LeanPassthrough || !c.ParityFacetCounts {
		t.Errorf("PARITY_FACET_COUNTS: %+v", c)
	}
}
