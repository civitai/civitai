package modelfeed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// getModelsRaw filters on `priceMax != null`, so a maximum of 0 is a filter (free models only), and
// `numericString` reads "" as 0. A minimum filters only when truthy. Go ports neither bound: any
// request Node would filter on must fall back.
func TestPriceRangeFallsBack(t *testing.T) {
	for raw, want := range map[string]string{
		`{"json":{"priceMax":0}}`:                "input-priceMax",
		`{"json":{"priceMax":""}}`:               "input-priceMax",
		`{"json":{"priceMax":500}}`:              "input-priceMax",
		`{"json":{"priceMin":1}}`:                "input-priceMin",
		`{"json":{"priceMin":0,"priceMax":0}}`:   "input-priceMax",
		`{"json":{"priceMin":100,"priceMax":0}}`: "input-priceMin",
	} {
		if _, err := parseWith(t, raw, Ports{}); fallback.Reason(err) != want {
			t.Errorf("%s: %v (%q), want %s", raw, err, fallback.Reason(err), want)
		}
	}
	// Positive control: a minimum of 0 filters nothing, so it is parsed.
	if _, err := parseWith(t, `{"json":{"priceMin":0}}`, Ports{}); err != nil {
		t.Fatalf("priceMin 0: %v", err)
	}
}
