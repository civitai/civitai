package v1models

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_V1_MODELS_SERVE_FILTERS, _SERVE_AVAILABILITY and _SERVE_USER: what each reads from the query
// (modelsEndpointSchema's reading of it, literal), and the reason each key keeps with its switch off.
// Red before the change: every one was its `v1-models-<key>` fallback.

var filterPorts = ListPorts{Filters: true, Availability: true, User: true}

func TestParseListFilters(t *testing.T) {
	in, err := ParseListWith("hidePaid=true&onSale=1&checkpointType=Trained&fileFormats=SafeTensor&fileFormats=GGUF"+
		"&modelVersionIds=%2012%20,,7&rating=3.5&availability=Unsearchable&user=Artist%20Two", filterPorts)
	if err != nil {
		t.Fatal(err)
	}
	if !in.HidePaid || !in.OnSale || in.CheckpointType != "Trained" ||
		!reflect.DeepEqual(in.FileFormats, []string{"SafeTensor", "GGUF"}) ||
		!reflect.DeepEqual(in.ModelVersionIDs, []int{12, 0, 7}) || in.Availability != "Unsearchable" ||
		in.User != "Artist Two" || in.Username != "" {
		t.Errorf("parsed %+v", in)
	}
	// A repeated modelVersionIds is taken as it is (no split).
	in, err = ParseListWith("modelVersionIds=5&modelVersionIds=6", filterPorts)
	if err != nil || !reflect.DeepEqual(in.ModelVersionIDs, []int{5, 6}) {
		t.Errorf("repeated modelVersionIds: %+v %v", in, err)
	}
	// `hidePaid=false` and an empty `user` filter nothing.
	in, err = ParseListWith("hidePaid=false&user=", filterPorts)
	if err != nil || in.HidePaid || in.User != "" {
		t.Errorf("falsy: %+v %v", in, err)
	}
}

func TestParseListFiltersRefused(t *testing.T) {
	for q, want := range map[string]string{
		// Values the schema refuses, or this port does not read as the app does.
		"checkpointType=Bogus":            "v1-models-checkpointType",
		"availability=Hidden":             "v1-models-availability",
		"fileFormats=GGUF":                "v1-models-fileFormats",
		"fileFormats=GGUF&fileFormats=Pt": "v1-models-fileFormats",
		"modelVersionIds=1,x":             "v1-models-modelVersionIds",
		"modelVersionIds=1e3":             "v1-models-modelVersionIds",
		"modelVersionIds=3000000000":      "v1-models-modelVersionIds",
		"modelVersionIds=%E2%91%A0":       "v1-models-modelVersionIds",
		"rating=Mature":                   "v1-models-rating",
		"rating=1e2":                      "v1-models-rating",
		"user=a&user=b":                   "v1-models-user",
		"hidePaid=maybe":                  "v1-models-input-bool",
		"onSale=1&onSale=0":               "v1-models-input-duplicate",
	} {
		if _, err := ParseListWith(q, filterPorts); fallback.Reason(err) != want {
			t.Errorf("%q: %q (%v), want %q", q, fallback.Reason(err), err, want)
		}
	}
	// Each switch off: the key's own fallback, as before.
	for q, want := range map[string]string{
		"hidePaid=true":          "v1-models-hidePaid",
		"onSale=true":            "v1-models-onSale",
		"checkpointType=Trained": "v1-models-checkpointType",
		"modelVersionIds=1":      "v1-models-modelVersionIds",
		"rating=3":               "v1-models-rating",
		"availability=Public":    "v1-models-availability",
		"user=x":                 "v1-models-user",
	} {
		if _, err := ParseListWith(q, ListPorts{}); fallback.Reason(err) != want {
			t.Errorf("off %q: %q, want %q", q, fallback.Reason(err), want)
		}
	}
	// Each switch reads only its own keys.
	if _, err := ParseListWith("availability=Public", ListPorts{Filters: true, User: true}); fallback.Reason(err) != "v1-models-availability" {
		t.Errorf("availability under the other switches: %v", err)
	}
	if _, err := ParseListWith("user=x", ListPorts{Filters: true, Availability: true}); fallback.Reason(err) != "v1-models-user" {
		t.Errorf("user under the other switches: %v", err)
	}
	if _, err := ParseListWith("hidePaid=true", ListPorts{Availability: true, User: true}); fallback.Reason(err) != "v1-models-hidePaid" {
		t.Errorf("hidePaid under the other switches: %v", err)
	}
}

// getModelsRaw's clauses for the filters, in Node's order: modelVersionIds and checkpointType after the
// ids; hidePaid and onSale after paidAccess; the availability in place of `!= 'Private'`; fileFormats
// after the cursor (the golden fixtures list-filter-* pin the whole statement against Node's).
func TestRawQueryFilterClauses(t *testing.T) {
	text, args, err := RawQuery(&RawInput{IncludeWithheld: true,
		Sort: SortHighestRated, IDs: []int{5}, ModelVersionIDs: []int{12, 0}, CheckpointType: "Merge",
		Types: []string{"Checkpoint", "LORA"}, HidePaid: true, OnSale: true, Availability: "EarlyAccess",
		FileFormats: []string{"GGUF"}, BrowsingLevel: 7,
	})
	if err != nil {
		t.Fatal(err)
	}
	n := NormalizeSQL(text)
	for _, want := range []string{
		`AND mm."modelId" IN ($5) AND EXISTS ( SELECT 1 FROM "ModelVersion" mv WHERE mv."id" IN ($6,$7) AND mv."modelId" = mm."modelId" ) ` +
			`AND (m."checkpointType" = $8::"CheckpointType" OR m."type" IN ('LORA'::"ModelType")) AND`,
		`AND (NOT EXISTS ( SELECT 1 FROM "PaidAccess" pa JOIN "ModelVersion" mv ON mv.id = pa."entityId" WHERE pa."entityType" = 'ModelVersion' ` +
			`AND (pa."endsAt" IS NULL OR pa."endsAt" > NOW()) AND mv.status = 'Published'::"ModelStatus" AND mv."modelId" = m.id ) ` +
			`OR EXISTS ( SELECT 1 FROM "ModelVersion" fv WHERE fv."modelId" = m.id AND fv.status = 'Published'::"ModelStatus" AND NOT EXISTS (`,
		`AND EXISTS ( SELECT 1 FROM "ModelVersionSaleItem" si`,
		`AND mm."availability" = $9::"Availability" AND`,
		`AND EXISTS ( SELECT 1 FROM "ModelFile" mf JOIN "ModelVersion" mv ON mf."modelVersionId" = mv."id" AND mv."modelId" = mm."modelId" ` +
			`WHERE mf."modelVersionId" = mv."id" AND mf."type" = 'Model' AND (mf."metadata" @> '{"format": "GGUF"}') ) AND (mm."nsfwLevel" & $10) != 0`,
	} {
		if !strings.Contains(n, want) {
			t.Errorf("statement lacks\n %s\nin\n %s", want, n)
		}
	}
	if strings.Contains(n, `"availability" != 'Private'`) {
		t.Error("an availability filter keeps the default != 'Private' clause")
	}
	if !reflect.DeepEqual(args, []any{"Archived", "Checkpoint", "LORA", "Published", 5, 12, 0, "Merge", "EarlyAccess", 7, 101}) {
		t.Errorf("args %#v", args)
	}
	// hidePrivateModels holds the free version to Public.
	text, _, _ = RawQuery(&RawInput{IncludeWithheld: true, Sort: SortHighestRated, HidePaid: true, hidePrivate: true, BrowsingLevel: 1})
	if !strings.Contains(NormalizeSQL(text), `AND fv.status = 'Published'::"ModelStatus" AND fv.availability = 'Public'::"Availability" AND NOT EXISTS`) {
		t.Errorf("hidePrivate: the free version is not held to Public:\n %s", NormalizeSQL(text))
	}
	// checkpointType with no types: every non-Checkpoint type stays.
	text, _, _ = RawQuery(&RawInput{IncludeWithheld: true, Sort: SortHighestRated, CheckpointType: "Trained", BrowsingLevel: 1})
	if !strings.Contains(NormalizeSQL(text), `(m."checkpointType" = $3::"CheckpointType" OR m."type" != 'Checkpoint')`) {
		t.Errorf("checkpointType alone:\n %s", NormalizeSQL(text))
	}
	// checkpointType with types that hold no Checkpoint: no clause.
	text, _, _ = RawQuery(&RawInput{IncludeWithheld: true, Sort: SortHighestRated, CheckpointType: "Trained", Types: []string{"LORA"}, BrowsingLevel: 1})
	if strings.Contains(text, `"checkpointType"`) {
		t.Errorf("checkpointType without a Checkpoint type:\n %s", NormalizeSQL(text))
	}
}

// A Private listing that is not the viewer's own is getModelsRaw's 401, as handleEndpointError writes it
// (civitai.com, 2026-12-01: `{"message":"You are not authorized to perform this action"}` under
// `no-store, max-age=0`).
func TestAvailabilityPrivateAnswer(t *testing.T) {
	err := ErrAvailabilityPrivate()
	a, ok := nodeanswer.From(err)
	if !ok || a.Kind != nodeanswer.V1ModelsAvailabilityPrivate || a.Status != 401 ||
		string(a.Body) != `{"message":"You are not authorized to perform this action"}` || a.CacheControl != "no-store, max-age=0" ||
		fallback.Reason(err) != "v1-models-availability" {
		t.Errorf("%+v over %q", a, fallback.Reason(err))
	}
}

// An availability=Private on a caller's own list is handed back before anything is read; another
// availability there is not.
func TestServeListFiltersHandedBack(t *testing.T) {
	d := &Deps{Config: Config{ServeUser: true, ServeAvailability: true}}
	req := ListRequest{Serving: true, Viewer: &ListViewer{ID: 7}, OwnList: true, Query: "availability=Private&followed=true"}
	if _, err := ServeList(context.Background(), d, nil, req); fallback.Reason(err) != "v1-models-availability-own-list" {
		t.Errorf("Private own list: %v, want v1-models-availability-own-list", err)
	}
	req.Query = "availability=Public&followed=true"
	if _, err := ServeList(context.Background(), d, nil, req); fallback.Reason(err) == "v1-models-availability-own-list" {
		t.Errorf("Public own list handed back as %v", err)
	}
}
