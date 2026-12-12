package v1models

import (
	"context"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// placeholders are a statement's bound-value markers, compared without their numbers.
var placeholders = regexp.MustCompile(`\$[0-9]+`)

// containsRun reports whether vals holds run, contiguous and in order.
func containsRun(vals, run []any) bool {
	for i := 0; i+len(run) <= len(vals); i++ {
		if reflect.DeepEqual(vals[i:i+len(run)], run) {
			return true
		}
	}
	return false
}

// descRoute answers the description statement with rows.
func descRoute(rows ...map[string]any) testkit.Route {
	return testkit.Route{Match: `FROM "ImageConnection" ic`, Rows: func([]any) (*testkit.Rows, error) {
		return toRows(descImageColumns, rows), nil
	}}
}

// The list's price range (`priceMin` / `priceMax`, civitai#11385) and Download Available filter
// (`downloadable`, civitai#11689), each behind its own switch (FEED_GO_V1_MODELS_SERVE_PRICE,
// FEED_GO_V1_MODELS_SERVE_DOWNLOADABLE), and the owner view of a description
// (FEED_GO_V1_MODELS_SERVE_DESCRIPTION_OWNER) through ServeList. Every expected value is written from
// the Node code named beside it: modelsEndpointSchema (src/server/schema/model.schema.ts:138-144:
// numericString(z.number().int().min(0).max(MAX_PRICE_FILTER)), booleanString()), numericString's
// `Number(val)` (src/utils/zod-helpers.ts:19-28), getModelsRaw's clauses (model.service.ts, `if
// (priceMin || priceMax != null)`, `if (downloadable)`). The Node-checked statements are the
// list-filter-price-* and list-filter-downloadable* golden fixtures.

// inputField is ListInput's field name, read by name (nil when it does not exist).
func inputField(in *ListInput, name string) any {
	f := reflect.ValueOf(in).Elem().FieldByName(name)
	if !f.IsValid() {
		return nil
	}
	if f.Kind() == reflect.Pointer {
		if f.IsNil() {
			return nil
		}
		return f.Elem().Interface()
	}
	return f.Interface()
}

// portDeps are Deps with the named Config switches on.
func portDeps(switches ...string) *Deps {
	d := &Deps{}
	for _, s := range switches {
		withSwitch(&d.Config, s)
	}
	return d
}

// Off (the default), each key keeps its old reason on a public request; on, its own switch lifts it
// and not the other's.
func TestPriceDownloadableSwitches(t *testing.T) {
	for _, c := range []struct {
		raw, reason, sw string
	}{
		{"priceMin=1", "v1-models-priceMin", "ServePrice"},
		{"priceMax=500", "v1-models-priceMax", "ServePrice"},
		{"downloadable=true", "v1-models-downloadable", "ServeDownloadable"},
	} {
		if _, err := portDeps().ParseList(c.raw, true); reason(err) != c.reason {
			t.Errorf("%s off: reason %q (%v), want %q", c.raw, reason(err), err, c.reason)
		}
		other := "ServeDownloadable"
		if c.sw == other {
			other = "ServePrice"
		}
		if _, err := portDeps(other).ParseList(c.raw, true); reason(err) != c.reason {
			t.Errorf("%s with only %s: reason %q, want %q", c.raw, other, reason(err), c.reason)
		}
		if _, err := portDeps(c.sw).ParseList(c.raw, true); err != nil {
			t.Errorf("%s with %s: %v (%s)", c.raw, c.sw, err, reason(err))
		}
		// A shadow sample reads it whatever the switch says.
		if _, err := portDeps().ParseList(c.raw, false); err != nil {
			t.Errorf("%s shadow: %v (%s)", c.raw, err, reason(err))
		}
	}
}

// The values, as the schema reads req.query.
func TestPriceDownloadableParse(t *testing.T) {
	d := portDeps("ServePrice", "ServeDownloadable")
	type want struct {
		min  int
		max  any // nil: absent
		down bool
	}
	for raw, w := range map[string]want{
		"priceMin=100&priceMax=500": {min: 100, max: 500},
		// Number("") is 0: a minimum of 0 is none (`priceMin ?`), a maximum of 0 is one.
		"priceMin=&priceMax=": {max: 0},
		"priceMin=0":          {},
		// Leading zeros: Number() reads the decimal integer.
		"priceMax=0010": {max: 10},
		// MAX_PRICE_FILTER itself.
		"priceMin=10000000": {min: 10000000},
		// booleanString's stringbool.
		"downloadable=yes":          {down: true},
		"downloadable=ENABLED":      {down: true},
		"downloadable=0":            {},
		"downloadable=false":        {},
		"downloadable=1&priceMin=7": {min: 7, down: true},
	} {
		in, err := d.ParseList(raw, true)
		if err != nil {
			t.Errorf("%s: %v (%s)", raw, err, reason(err))
			continue
		}
		if got := inputField(in, "PriceMin"); got != w.min {
			t.Errorf("%s: PriceMin %v, want %d", raw, got, w.min)
		}
		if got := inputField(in, "PriceMax"); !reflect.DeepEqual(got, w.max) {
			t.Errorf("%s: PriceMax %v, want %v", raw, got, w.max)
		}
		if got := inputField(in, "Downloadable"); got != w.down {
			t.Errorf("%s: Downloadable %v, want %v", raw, got, w.down)
		}
	}
	// Handed back: what the schema refuses (above the maximum, a repeated key: an array), and what
	// Number() reads in a spelling not read here (an exponent, a sign, a fraction, a hex literal,
	// whitespace); a value stringbool refuses, or a repeated boolean.
	for raw, want := range map[string]string{
		"priceMin=10000001":             "v1-models-priceMin",
		"priceMax=99999999999999999":    "v1-models-priceMax",
		"priceMin=1&priceMin=2":         "v1-models-priceMin",
		"priceMin=1e2":                  "v1-models-priceMin",
		"priceMin=%2B5":                 "v1-models-priceMin",
		"priceMax=-1":                   "v1-models-priceMax",
		"priceMax=1.0":                  "v1-models-priceMax",
		"priceMax=0x10":                 "v1-models-priceMax",
		"priceMin=%205":                 "v1-models-priceMin",
		"downloadable=maybe":            "v1-models-input-bool",
		"downloadable=":                 "v1-models-input-bool",
		"downloadable=1&downloadable=1": "v1-models-input-duplicate",
	} {
		if _, err := d.ParseList(raw, true); reason(err) != want {
			t.Errorf("%s: reason %q (%v), want %q", raw, reason(err), err, want)
		}
	}
}

// The clauses, through ServeList on a public request: each in its place in getModelsRaw's AND list
// (the price range after onSale and before the availability, Download Available after
// supportsGeneration), held to Public versions under hidePrivateModels and not with `user`.
func TestServeListPriceDownloadableClauses(t *testing.T) {
	const (
		priceTerms = `COALESCE( CASE WHEN jsonb_typeof(pa.terms->'download'->'price') = 'number' ` +
			`THEN (pa.terms->'download'->>'price')::numeric END, CASE WHEN pa.terms->'generation'->'free' IS NULL ` +
			`AND jsonb_typeof(pa.terms->'generation'->'price') = 'number' THEN (pa.terms->'generation'->>'price')::numeric END)`
		live = `pa."entityType" = 'ModelVersion' AND (pa."endsAt" IS NULL OR pa."endsAt" > NOW()) ` +
			`AND mv.status = 'Published'::"ModelStatus"`
	)
	gated := func(public, bounds string) string {
		return `EXISTS ( SELECT 1 FROM "PaidAccess" pa JOIN "ModelVersion" mv ON mv.id = pa."entityId" WHERE ` + live +
			` AND mv."modelId" = m.id ` + public + `AND ` + bounds + ` )`
	}
	free := func(public string) string {
		return `EXISTS ( SELECT 1 FROM "ModelVersion" fv WHERE fv."modelId" = m.id AND fv.status = 'Published'::"ModelStatus" ` +
			public + `AND NOT EXISTS ( SELECT 1 FROM "PaidAccess" pa JOIN "ModelVersion" mv ON mv.id = pa."entityId" WHERE ` +
			live + ` AND mv.id = fv.id ) )`
	}
	downloadable := func(public string) string {
		return `EXISTS ( SELECT 1 FROM "ModelVersion" dmv WHERE dmv."modelId" = m.id AND dmv.status = 'Published'::"ModelStatus" ` +
			`AND dmv."usageControl" = 'Download'::"ModelUsageControl" ` + public + `)`
	}
	const (
		mvPublic  = `AND mv.availability = 'Public'::"Availability" `
		fvPublic  = `AND fv.availability = 'Public'::"Availability" `
		dmvPublic = `AND dmv.availability = 'Public'::"Availability" `
	)
	for _, c := range []struct {
		q      string
		clause string
		args   []any // the bound values the clause adds, in order
	}{
		{"priceMin=100&priceMax=500", `mm."status" = $::"ModelStatus" AND ` + gated(mvPublic, priceTerms+` >= $ AND `+priceTerms+` <= $`) +
			` AND mm."availability" != 'Private'::"Availability"`, []any{"Published", 100, 500}},
		{"priceMax=0", `mm."status" = $::"ModelStatus" AND (` + free(fvPublic) + ` OR ` + gated(mvPublic, priceTerms+` <= $`) + `)` +
			` AND mm."availability" != 'Private'::"Availability"`, []any{"Published", 0}},
		{"user=Someone&priceMin=5", `AND ` + gated("", priceTerms+` >= $`), nil},
		{"downloadable=true", `AND mm."availability" != 'Private'::"Availability" AND ` + downloadable(dmvPublic) +
			` AND (mm."nsfwLevel" & $`, nil},
		{"user=Someone&downloadable=true", `AND ` + downloadable("") + ` AND (mm."nsfwLevel" & $`, nil},
	} {
		w := newTestWorld()
		w.usernames["Someone"] = 1001
		d := w.deps(t)
		withSwitch(&d.Config, "ServePrice")
		withSwitch(&d.Config, "ServeDownloadable")
		withSwitch(&d.Config, "ServeUser")
		if _, err := ServeList(context.Background(), d, d.Sources, ListRequest{Query: c.q, Path: "/api/v1/models",
			Host: "site.example.test", Serving: true}); err != nil {
			t.Errorf("%s: %v (%s)", c.q, err, reason(err))
			continue
		}
		n := placeholders.ReplaceAllString(NormalizeSQL(w.modelStatement(t)), "$$")
		if !strings.Contains(n, c.clause) {
			t.Errorf("%s: statement lacks\n %s\nin\n %s", c.q, c.clause, n)
		}
		// The bounds right after the status, minimum first.
		if args := w.modelArgs[len(w.modelArgs)-1]; c.args != nil && !containsRun(args, c.args) {
			t.Errorf("%s: args %#v lack %v in order", c.q, args, c.args)
		}
	}
	// `downloadable=false` and `priceMin=0` add no clause (`if (downloadable)`, `priceMin ||`).
	w := newTestWorld()
	d := w.deps(t)
	withSwitch(&d.Config, "ServePrice")
	withSwitch(&d.Config, "ServeDownloadable")
	if _, err := ServeList(context.Background(), d, d.Sources, ListRequest{Query: "downloadable=false&priceMin=0",
		Path: "/api/v1/models", Host: "site.example.test", Serving: true}); err != nil {
		t.Fatalf("%v (%s)", err, reason(err))
	}
	for _, absent := range []string{`"usageControl"`, `pa.terms`} {
		if n := NormalizeSQL(w.modelStatement(t)); strings.Contains(n, absent) {
			t.Errorf("unfiltered statement holds %q:\n%s", absent, n)
		}
	}
}

// The owner view through ServeList: a signed-in viewer's own model whose description names a linked
// image held for csam review (withheld from its author) and a Pending one (kept for its author). Off,
// the page is handed back; on, the held image leaves and the Pending one stays.
func TestServeListDescriptionOwner(t *testing.T) {
	const held, pending = "aaaaaaaa-0000-4000-8000-0000000000b1", "aaaaaaaa-0000-4000-8000-0000000000b2"
	text := `<p><img src="` + cdn(held) + `" /></p><p><img src="` + cdn(pending) + `" /></p>`
	serve := func(t *testing.T, on bool, viewer *ListViewer) (string, error) {
		t.Helper()
		w := newTestWorld()
		w.modelRow["description"] = text
		d := w.deps(t)
		d.DescriptionMediaRaw = func() bool { return false }
		row := func(id int, key string) map[string]any {
			r := descImageRow(id, key, "Scanned")
			r["entityId"], r["userId"] = int64(5001), int64(1001)
			return r
		}
		heldRow, pendingRow := row(1, held), row(2, pending)
		heldRow["needsReview"] = "csam"
		pendingRow["ingestion"] = "Pending"
		w.db.Routes = append(w.db.Routes, descRoute(heldRow, pendingRow))
		if on {
			withSwitch(&d.Config, "ServeDescriptionOwner")
		}
		ans, err := ServeList(context.Background(), d, d.Sources, ListRequest{Path: "/api/v1/models",
			Host: "site.example.test", Serving: true, Viewer: viewer})
		if err != nil {
			return "", err
		}
		if ans.TrainingDataOmitted {
			// The one answer the serve-parity sampler never replays (sampledParity).
			t.Fatal("answered with the Training Data files omitted")
		}
		body, err := superjson.Plain(ans.Body)
		return string(body), err
	}
	owner := &ListViewer{ID: 1001, Username: "owner_a"}
	if _, err := serve(t, false, owner); reason(err) != "v1-models-description-owner" {
		t.Fatalf("off: reason %q (%v), want v1-models-description-owner", reason(err), err)
	}
	body, err := serve(t, true, owner)
	if err != nil {
		t.Fatalf("on: %v (%s)", err, reason(err))
	}
	wantDesc := `<p></p><p><img src=\"` + cdn(pending) + `\" /></p>`
	if !strings.Contains(body, wantDesc) {
		t.Fatalf("on: body lacks the owner view %s:\n%s", wantDesc, body)
	}
	// Another signed-in viewer reads the reader filter: the Pending image leaves too.
	body, err = serve(t, true, &ListViewer{ID: 4242, Username: "viewer_b"})
	if err != nil {
		t.Fatalf("reader: %v (%s)", err, reason(err))
	}
	if strings.Contains(body, pending) {
		t.Fatalf("reader: served the Pending image:\n%s", body)
	}
}
