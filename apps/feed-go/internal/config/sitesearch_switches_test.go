package config

import (
	"reflect"
	"testing"
)

// The switches are off unless set, and each reads its own variable.
func TestSiteSearchSwitches(t *testing.T) {
	keys := []string{"FEED_GO_SEARCH_FAST_DECODE", "FEED_GO_SEARCH_ACCEPT_BR", "FEED_GO_SEARCH_HTTP1", "FEED_GO_SEARCH_LEAN_PASSTHROUGH", "FEED_GO_SEARCH_SERVE_PROFANITY", "FEED_GO_SEARCH_PROFANITY_UNICODE", "FEED_GO_SEARCH_ANSWER_METHOD", "FEED_GO_SEARCH_SERVE_CREDENTIAL"}
	for _, k := range keys {
		t.Setenv(k, "")
	}
	// read is each switch in keys' order.
	read := func() [8]bool {
		c := LoadSiteSearch()
		return [8]bool{c.FastDecode, c.AcceptBrotli, c.HTTP1, c.LeanPassthrough, c.ServeProfanity, c.ProfanityUnicode, c.AnswerMethod, c.ServeCredential}
	}
	if got := read(); got != [8]bool{} {
		t.Fatalf("defaults %v, want every switch off", got)
	}
	for i, k := range keys {
		t.Setenv(k, "true")
		want := [8]bool{}
		want[i] = true
		if got := read(); got != want {
			t.Errorf("%s=true: %v, want only it on", k, got)
		}
		t.Setenv(k, "")
	}
}

// The churn check's variables are read by nothing since site search's serve-side parity replay was
// deleted (DESIGN.md §20.3): a deployment that still sets them loads the same config and starts.
func TestSiteSearchRetiredParityVariablesAreInert(t *testing.T) {
	t.Setenv("FEED_GO_SEARCH_PARITY_FACET_COUNTS", "")
	t.Setenv("FEED_GO_SEARCH_METADATA_API_KEY", "")
	t.Setenv("FEED_GO_SEARCH_METADATA_API_KEY_NEXT", "")
	t.Setenv("FEED_GO_SERVE_SEARCH", "true")
	t.Setenv("FEED_GO_SEARCH_FALLBACK_URL", "http://node.test:3000")
	t.Setenv("NEXT_PUBLIC_SEARCH_HOST", "http://search.test")
	unset := LoadSiteSearch()
	if err := unset.Validate(); err != nil {
		t.Fatalf("control: %v", err)
	}
	t.Setenv("FEED_GO_SEARCH_PARITY_FACET_COUNTS", "true")
	t.Setenv("FEED_GO_SEARCH_METADATA_API_KEY", "metadata-key")
	t.Setenv("FEED_GO_SEARCH_METADATA_API_KEY_NEXT", "metadata-key-next")
	set := LoadSiteSearch()
	if !reflect.DeepEqual(set, unset) {
		t.Fatalf("with the retired variables set: %+v, want %+v", set, unset)
	}
	if err := set.Validate(); err != nil {
		t.Fatalf("with the retired variables set, Validate: %v", err)
	}
}
