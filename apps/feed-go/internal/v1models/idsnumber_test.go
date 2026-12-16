package v1models

import (
	"slices"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// FEED_GO_V1_MODELS_SERVE_IDS_NUMBER: an `ids` part Number() reads as an integer within int4 is that
// id, as getModelsRaw binds it (civitai.com 2026-12-01, `/api/v1/models?limit=3&<query>`: `ids=0x10,
// %2B12` listed 16 and 12, `ids=1e1&ids=%2012` 10 and 12, `ids=0b11,0o7` 3; `ids=-2147483648`,
// `ids=2147483647` and `ids=-0` nothing, a 200). A fraction or an integer outside int4 is the app's 500
// (`ids=-2147483649`, `ids=1.5`, `ids=9007199254740.0`, and `2147483648` measured before): still handed
// back, under its own reason `v1-models-ids-db-error`. Off, every one is `v1-models-ids` as before. Red before the change: each
// listed id was handed back.
func TestIDsNumber(t *testing.T) {
	on := ListPorts{IDsNumber: true}
	for q, want := range map[string][]int{
		"ids=0x10,%2B12":    {16, 12},
		"ids=1e1&ids=%2012": {10, 12},
		"ids=0b11,0o7":      {3, 7},
		"ids=-2147483648":   {-2147483648},
		"ids=2147483647":    {2147483647},
		"ids=-0":            {0},
		"ids=1,2,":          {1, 2, 0},
		"ids=,":             {0, 0},
		"ids=5.0,-5":        {5, -5},
		"ids=1.0e1,%091%0A": {10, 1},
		"ids=1&ids=%205":    {1, 5},
	} {
		in, err := ParseListWith(q, on)
		if err != nil || !slices.Equal(in.IDs, want) {
			t.Errorf("on %s: %v %v, want %v", q, in, err, want)
		}
		if q == "ids=2147483647" {
			continue // plain digits: read with the switch off too
		}
		if _, err := ParseListWith(q, ListPorts{}); fallback.Reason(err) != "v1-models-ids" {
			t.Errorf("off %s: %v, want v1-models-ids", q, err)
		}
	}
	// Plain digits past int4, whatever the switches (civitai.com 2026-12-01: `ids=2147483648` and
	// `ids=9999999999` each the app's 500). Red before the change: listed, an empty 200.
	for _, q := range []string{"ids=2147483648", "ids=9999999999", "ids=1,4294967296"} {
		for _, p := range []ListPorts{{}, on} {
			if in, err := ParseListWith(q, p); fallback.Reason(err) != "v1-models-ids-db-error" {
				t.Errorf("%s %+v: %v %v, want v1-models-ids-db-error", q, p, in, err)
			}
		}
	}
	// The app's 500 (the database refuses the bound value): handed back under its own reason.
	for _, q := range []string{"ids=1.5", "ids=2147483648", "ids=-2147483649", "ids=9007199254740.0"} {
		if _, err := ParseListWith(q, on); fallback.Reason(err) != "v1-models-ids-db-error" {
			t.Errorf("on %s: %v, want v1-models-ids-db-error", q, err)
		}
	}
	// Not read here: non-ASCII text, Infinity (the schema's 400 naming it: civitai.com 2026-12-01,
	// `ids=Infinity` and `ids=1,-Infinity`), a number ParseFloat cannot read.
	for _, q := range []string{"ids=1,abc%C3%A9", "ids=Infinity", "ids=1,-Infinity", "ids=1e400"} {
		if _, err := ParseListWith(q, on); fallback.Reason(err) != "v1-models-ids-number" {
			t.Errorf("on %s: %v, want v1-models-ids-number", q, err)
		}
	}
}

// FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING: a `%` not followed by two hex digits is kept, as Next's
// `req.query` keeps it (civitai.com 2026-12-01: the cursor token `a%%2041` read as `a% 41`, `%41%2` as
// `A%2`), so `query=a%%20b` searches `a% b`. Bytes that decode to invalid UTF-8 still fall back. Off,
// the query is `v1-models-query-encoding` as before. Red before the change: every one fell back.
func TestQueryEncodingLenient(t *testing.T) {
	on := ListPorts{QueryEncoding: true}
	for q, want := range map[string]string{
		"query=a%%20b": "a% b",
		"query=%41%2":  "A%2",
		"query=100%":   "100%",
		"query=%zz":    "%zz",
	} {
		in, err := ParseListWith(q, on)
		if err != nil || in.Text != want {
			t.Errorf("on %s: %+v %v, want text %q", q, in, err, want)
		}
		if _, err := ParseListWith(q, ListPorts{}); fallback.Reason(err) != "v1-models-query-encoding" {
			t.Errorf("off %s: %v, want v1-models-query-encoding", q, err)
		}
	}
	if _, err := ParseListWith("query=%ff%", on); fallback.Reason(err) != "v1-models-query-utf8" {
		t.Errorf("invalid UTF-8: %v, want v1-models-query-utf8", err)
	}
}
