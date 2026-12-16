package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT defaults off, reads apart from FEED_GO_V1_MODELS_SERVE_OWN_LIST,
// and is refused at startup without that switch, or without FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED
// (the list reads the sort only with it), each with its own literal message. Off, it never refuses.
func TestV1ModelsServeOwnListRecentSwitch(t *testing.T) {
	t.Setenv("FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT", "")
	t.Setenv("FEED_GO_V1_MODELS_SERVE_OWN_LIST", "")
	if LoadV1Models().ServeOwnListRecent {
		t.Fatal("FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT unset reads as on")
	}
	t.Setenv("FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT", "true")
	if c := LoadV1Models(); !c.ServeOwnListRecent || c.ServeOwnList {
		t.Fatalf("FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT=true reads recent=%v own-list=%v, want true, false", c.ServeOwnListRecent, c.ServeOwnList)
	}

	const noOwnList = "FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT is on without FEED_GO_V1_MODELS_SERVE_OWN_LIST: GET /api/v1/models reads a favorites list only with that switch"
	const noSort = "FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT is on without FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED: GET /api/v1/models reads sort=Recently Added only with that switch"
	for _, c := range []struct {
		name                string
		recent, own, sortRA bool
		refusal             string // "" = starts
	}{
		{"all off", false, false, false, ""},
		{"own list alone", false, true, false, ""},
		{"recent with both", true, true, true, ""},
		{"recent without the own list", true, false, true, noOwnList},
		{"recent alone", true, false, false, noOwnList},
		{"recent without the sort answer", true, true, false, noSort},
	} {
		err := V1Models{
			ServeOwnListRecent: c.recent, ServeOwnList: c.own, AnswerSortRecentlyAdded: c.sortRA,
			ServeSignedIn: true, RestScopeEnforceSet: true,
		}.ValidateOwnList()
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("%s: %v, want it to start", c.name, err)
		case c.refusal != "" && (err == nil || err.Error() != c.refusal):
			t.Errorf("%s: %v, want the refusal %q", c.name, err, c.refusal)
		}
	}
}
