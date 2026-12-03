package modelfeed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// getModelsRaw filters on `priceMax != null`, so a maximum of 0 is a filter (free models only), and
// `numericString` reads "" as 0. A minimum filters only when truthy. With the price switch off
// (Ports.Price), any request Node would filter on must fall back, whatever the other ports.
//
// Invariant guard (true before the price port too): every port but Price on changes nothing here.
func TestPriceRangeFallsBack(t *testing.T) {
	everyButPrice := Ports{IDs: true, Followed: true, HidePaid: true, NewCreators: true, PublishedRange: true,
		Query: true, Hidden: true, RecentlyAdded: true, SupportsGeneration: true, IsFeatured: true,
		Availability: true, Page: true, UnknownKeys: true, Pending: true, NullParity: true, PoiMinorOnly: true}
	for raw, want := range map[string]string{
		`{"json":{"priceMax":0}}`:                "input-priceMax",
		`{"json":{"priceMax":""}}`:               "input-priceMax",
		`{"json":{"priceMax":500}}`:              "input-priceMax",
		`{"json":{"priceMin":1}}`:                "input-priceMin",
		`{"json":{"priceMin":0,"priceMax":0}}`:   "input-priceMax",
		`{"json":{"priceMin":100,"priceMax":0}}`: "input-priceMin",
	} {
		for _, p := range []Ports{{}, everyButPrice} {
			if _, err := parseWith(t, raw, p); fallback.Reason(err) != want {
				t.Errorf("%+v %s: %v (%q), want %s", p, raw, err, fallback.Reason(err), want)
			}
		}
	}
	// Positive control: a minimum of 0 filters nothing, so it is parsed.
	if _, err := parseWith(t, `{"json":{"priceMin":0}}`, Ports{}); err != nil {
		t.Fatalf("priceMin 0: %v", err)
	}
}
