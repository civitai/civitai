package modelfeed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// refusedKey is the key a schemaRefused mark names, or "" when err carries none.
func refusedKey(err error) string {
	a, ok := nodeanswer.From(err)
	if !ok || a.Kind != nodeanswer.TRPCMalformed || a.Status != 400 || a.TRPCCode != "BAD_REQUEST" {
		return ""
	}
	return a.TRPCMessage
}

// getAllModelsInputSchema's own refusals carry the validator's 400 (schemaRefused), naming the key;
// the refusals only this parser makes (zod reads them, or the app rewrites them first) carry none.
func TestParseSchemaRefusals(t *testing.T) {
	for raw, want := range map[string]string{
		`{"json":{"sort":"Nope"}}`:                 "Invalid input: sort",
		`{"json":{"period":"Decade"}}`:             "Invalid input: period",
		`{"json":{"periodMode":"x"}}`:              "Invalid input: periodMode",
		`{"json":{"checkpointType":"x"}}`:          "Invalid input: checkpointType",
		`{"json":{"allowNoCredit":"yes"}}`:         "Invalid input: allowNoCredit",
		`{"json":{"fileFormats":"SafeTensor"}}`:    "Invalid input: fileFormats",
		`{"json":{"fileFormats":["exe"]}}`:         "Invalid input: fileFormats",
		`{"json":{"disableMinor":1}}`:              "Invalid input: disableMinor",
		`{"json":{"tag":5}}`:                       "Invalid input: tag",
		`{"json":{"username":false}}`:              "Invalid input: username",
		`{"json":{"types":"Nope"}}`:                "Invalid input: types",
		`{"json":{"baseModels":[1]}}`:              "Invalid input: baseModels",
		`{"json":{"page":2}}`:                      "Invalid input: page",
		`{"json":{"page":0}}`:                      "Invalid input: page",
		`{"json":{"limit":"5"}}`:                   "",
		`{"json":{"browsingLevel":"x"}}`:           "",
		`{"json":{"excludedTagIds":[1.5]}}`:        "",
		`{"json":{"hidePaid":"maybe"}}`:            "",
		`{"json":{"allowCommercialUse":["Nope"]}}`: "",
	} {
		_, err := parseWith(t, raw, Ports{})
		if err == nil {
			t.Errorf("%s: parsed, want a refusal", raw)
			continue
		}
		if got := refusedKey(err); got != want {
			t.Errorf("%s: %q (%v), want %q", raw, got, err, want)
		}
	}
	// The ported shapes' own refusals, with their switch on.
	for raw, want := range map[string]string{
		`{"json":{"query":5}}`:          "Invalid input: query",
		`{"json":{"isFeatured":"yes"}}`: "Invalid input: isFeatured",
		`{"json":{"pending":1}}`:        "Invalid input: pending",
		`{"json":{"minorOnly":"x"}}`:    "Invalid input: minorOnly",
		`{"json":{"availability":"x"}}`: "Invalid input: availability",
	} {
		_, err := parseWith(t, raw, Ports{Query: true, IsFeatured: true, Pending: true, PoiMinorOnly: true, Availability: true})
		if got := refusedKey(err); got != want {
			t.Errorf("on, %s: %q (%v), want %q", raw, got, err, want)
		}
	}
}

// parseCursor's string-form refusals (pagination-helpers.ts parseCursor's throwBadRequestError): a
// wrong arity and an unparseable or out-of-range number token carry the 400; a date token this
// service does not read as JavaScript's Date does carries none.
func TestCursorRefusals(t *testing.T) {
	for cursor, want := range map[string]string{
		"5":                  "Invalid input: cursor", // one token for Newest's two fields
		"1|2|3":              "Invalid input: cursor",
		"x|5":                "Invalid input: cursor",
		"2147483648|5":       "Invalid input: cursor",
		"2026-13-45T99:00|5": "",
	} {
		_, err := (&PageQuery{Take: 2, Sort: SortNewest, Cursor: cursor, BrowsingLevel: 1}).Build()
		if fallback.Reason(err) != "model-cursor" || refusedKey(err) != want {
			t.Errorf("%q: %q %q (%v), want model-cursor %q", cursor, fallback.Reason(err), refusedKey(err), err, want)
		}
	}
}
