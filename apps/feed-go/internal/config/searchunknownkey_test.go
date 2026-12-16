package config

import (
	"strings"
	"testing"
)

// FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY: off unless set, read from its own variable (the FEED_GO_SEARCH_
// prefix: a FEED_GO_SITE_SEARCH_ name would read as every route's), and refused without the key
// resolver (FEED_GO_BEARER_AUTH) or the route's credential switch (FEED_GO_SEARCH_SERVE_CREDENTIAL).
func TestSearchAnswerUnknownKeySwitch(t *testing.T) {
	t.Setenv("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY", "")
	t.Setenv("FEED_GO_V1_ANSWER_UNKNOWN_KEY", "true") // the v1 switch is another variable
	if LoadSiteSearch().AnswerUnknownKey {
		t.Fatal("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY is on by default (or reads FEED_GO_V1_ANSWER_UNKNOWN_KEY)")
	}
	t.Setenv("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY", "true")
	if !LoadSiteSearch().AnswerUnknownKey {
		t.Fatal("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY=true is not read")
	}
	t.Setenv("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY", "")
	t.Setenv("FEED_GO_SITE_SEARCH_ANSWER_UNKNOWN_KEY", "true")
	if LoadSiteSearch().AnswerUnknownKey {
		t.Fatal("FEED_GO_SITE_SEARCH_ANSWER_UNKNOWN_KEY is read: the switch's name must keep the FEED_GO_SEARCH_ prefix")
	}
}

func TestSearchAnswerUnknownKeyPrerequisites(t *testing.T) {
	for _, c := range []struct {
		name                 string
		on, credential, keys bool
		want                 string // a substring of the refusal; "" = accepted
	}{
		{"off: nothing needed", false, false, false, ""},
		{"on with both prerequisites", true, true, true, ""},
		{"on without FEED_GO_BEARER_AUTH", true, true, false, "FEED_GO_BEARER_AUTH"},
		{"on without FEED_GO_SEARCH_SERVE_CREDENTIAL", true, false, true, "FEED_GO_SEARCH_SERVE_CREDENTIAL"},
		{"on without either", true, false, false, "FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY is on without"},
	} {
		t.Run(c.name, func(t *testing.T) {
			err := SiteSearch{AnswerUnknownKey: c.on, ServeCredential: c.credential}.ValidateUnknownKey(c.keys)
			switch {
			case c.want == "" && err != nil:
				t.Fatalf("refused: %v", err)
			case c.want != "" && err == nil:
				t.Fatalf("accepted, want a refusal naming %q", c.want)
			case c.want != "" && !strings.Contains(err.Error(), c.want):
				t.Fatalf("refusal %q does not name %q", err, c.want)
			}
		})
	}
}
