package server

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// rowsDroppedFixture is the deleted Node `[id]` handler's own answer for model 5098, recorded before the
// deletion: the model statement returns its row, getModelsWithVersions drops it (its only version is a
// Draft), and the handler answers 404 `{"error":"No model with id 5098"}`.
const rowsDroppedFixture = "../../testdata/golden/v1-models/detail-not-found-no-published-version.json"

// v1RowsDroppedETag is Next 16.4.5's generateETag over that 404 body (the header golden
// detail-not-found-no-published-version; the same generator gives the existing 5099 and 42 ETags).
const v1RowsDroppedETag = `"11yzef1tnx1x"`

// rowsDroppedV1Server is serveV1Server with the real `[id]` compute over the fixture's world: the model
// statement answers the fixture's model row, and the cache holds the fixture's entries.
func rowsDroppedV1Server(t *testing.T, reg *prometheus.Registry, answerNotFound, rowsDropped bool) (*Server, *v1Upstream, *int) {
	t.Helper()
	raw, err := os.ReadFile(rowsDroppedFixture)
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Now   string `json:"now"`
		World struct {
			Models []map[string]any `json:"models"`
		} `json:"world"`
		Redis map[string]struct {
			Packed string  `json:"packed"`
			Raw    *string `json:"raw"`
		} `json:"redis"`
		Expect struct {
			Status int    `json:"status"`
			Body   string `json:"body"`
		} `json:"expect"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	if fx.Expect.Status != http.StatusNotFound || fx.Expect.Body != `{"error":"No model with id 5098"}` || len(fx.World.Models) != 1 {
		t.Fatalf("the fixture is not Node's 404 for one dropped row: status %d body %s rows %d", fx.Expect.Status, fx.Expect.Body, len(fx.World.Models))
	}
	now, err := time.Parse(time.RFC3339Nano, fx.Now)
	if err != nil {
		t.Fatal(err)
	}
	cache := testkit.NewRedis()
	for key, e := range fx.Redis {
		if e.Raw != nil {
			// A plain string value (the blocked-browsing-tags list), as the v1models golden harness sets it.
			cache.SetString(key, []byte(*e.Raw))
			continue
		}
		b, err := base64.StdEncoding.DecodeString(e.Packed)
		if err != nil || len(b) == 0 {
			t.Fatalf("redis %s: no packed or raw value (%v)", key, err)
		}
		cache.SetString(key, b)
	}
	cols := []string{
		"id", "name", "sfwName", "coverImageId", "sfwCoverImageId", "description", "sfwDescription",
		"allowNoCredit", "allowCommercialUse", "allowDerivatives", "allowDifferentLicense", "type", "minor",
		"sfwOnly", "poi", "nsfw", "nsfwLevel", "modelNsfwLevel", "status", "createdAt", "lastVersionAt", "publishedAt", "locked",
		"meta", "mode", "availability", "rank", "userId", "cursorId",
	}
	row := make([]any, len(cols))
	for i, c := range cols {
		row[i] = reviveDate(fx.World.Models[0][c])
	}
	statements := 0
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `as "cursorId"`, Rows: func([]any) (*testkit.Rows, error) {
			statements++
			return testkit.NewRows(cols, row), nil
		}},
		// No paid-access gate on the model.
		{Match: `AS deadline`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"modelId", "deadline", "versionIds"}), nil
		}},
	}}
	s, up, _ := serveV1Server(t, reg, true)
	s.computeV1ModelsFn = nil
	packed := &hydrate.PackedReader{Redis: cache, Now: func() time.Time { return now }}
	s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{
		DB: db, Packed: packed, Sources: &hydrate.Sources{Packed: packed, Cache: cache, Replica: db},
		Gallery: &feed.GalleryStore{Cache: cache, DB: db},
		Addons:  (&feed.AddonSource{Sys: testkit.NewRedis()}).Addons,
		Config: v1models.Config{
			ImageLocation: "https://i.example", BaseURL: "https://s.example",
			AnswerNotFound: answerNotFound, IDAnswerRowsDropped: rowsDropped,
		},
		Now: func() time.Time { return now },
	}}
	return s, up, &statements
}

// reviveDate turns a fixture's `{"$date": …}` into the time the driver would scan.
func reviveDate(v any) any {
	if m, ok := v.(map[string]any); ok && len(m) == 1 {
		if d, ok := m["$date"].(string); ok {
			tm, err := time.Parse(time.RFC3339Nano, d)
			if err != nil {
				panic(err)
			}
			return tm.UTC()
		}
	}
	return v
}

// FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED (with ANSWER_NOT_FOUND): a public `[id]` request for a model
// the statement finds but getModelsWithVersions drops is answered here with exactly the deleted Node
// handler's 404: status, body bytes, every header (the 200's headers over that body, Next's JSON
// Content-Type and ETag), counted as outcome not_found and not as a hand-back; a request naming the
// ETag gets Next's 304. Off, the same request is handed back (`v1-models-not-found`, detail
// `rows-dropped`), as before. Through the real compute: the statement, the caches and the switch are
// each read where production reads them. Red before the change: handed back with the switch on too.
func TestServeV1ModelsAnswersRowsDropped(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, statements := rowsDroppedV1Server(t, reg, true, true)
	w := httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, v1Request("/api/v1/models/5098", nil))
	if *statements != 1 {
		t.Fatalf("model statements: %d, want 1 (the row must come from the statement)", *statements)
	}
	if up.count() != 0 {
		t.Fatalf("proxied %d, want the 404 answered here (code=%d)", up.count(), w.Code)
	}
	if w.Code != http.StatusNotFound || w.Body.String() != `{"error":"No model with id 5098"}` {
		t.Errorf("code=%d body=%s, want Node's 404", w.Code, w.Body.String())
	}
	got := map[string]string{}
	for k, v := range w.Header() {
		if len(v) != 1 {
			t.Fatalf("%s sent %d times: %q", k, len(v), v)
		}
		got[k] = v[0]
	}
	want := map[string]string{
		"X-Frame-Options":              "DENY",
		"Vary":                         "Authorization",
		"Access-Control-Allow-Origin":  "*",
		"Access-Control-Allow-Headers": "Authorization, Content-Type, *",
		"Access-Control-Allow-Methods": "GET",
		"Cache-Control":                "private, no-store",
		"Etag":                         v1RowsDroppedETag,
		"Content-Type":                 "application/json; charset=utf-8",
		"Content-Length":               "33",
		"X-Feed-Go-Served":             "go",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("404 headers:\n got  %v\n want %v", got, want)
	}
	if n := v1Count(t, reg, EndpointV1ModelsID, "feed_go_requests_total", map[string]string{"outcome": OutcomeNotFound}); n != 1 {
		t.Errorf("not_found = %v, want 1", n)
	}
	for _, o := range []string{"served", "served_empty", "fallback"} {
		if n := v1Count(t, reg, EndpointV1ModelsID, "feed_go_requests_total", map[string]string{"outcome": o}); n != 0 {
			t.Errorf("%s = %v, want 0", o, n)
		}
	}
	if n := v1Count(t, reg, EndpointV1ModelsID, "feed_go_fallback_total", map[string]string{"reason": "v1-models-not-found"}); n != 0 {
		t.Errorf("v1-models-not-found = %v, want 0", n)
	}

	// Next's 304 to a request naming the 404's ETag.
	w = httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, v1Request("/api/v1/models/5098", map[string]string{"If-None-Match": v1RowsDroppedETag}))
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 || w.Header().Get("ETag") != v1RowsDroppedETag || up.count() != 0 {
		t.Errorf("If-None-Match: code=%d body=%q ETag=%q proxied=%d, want a 304", w.Code, w.Body.String(), w.Header().Get("ETag"), up.count())
	}

	// Off (the default), or on without ANSWER_NOT_FOUND: handed back as before.
	for _, c := range []struct {
		name              string
		notFound, dropped bool
	}{
		{"switch off", true, false},
		{"ANSWER_NOT_FOUND off", false, true},
	} {
		reg := prometheus.NewRegistry()
		s, up, _ := rowsDroppedV1Server(t, reg, c.notFound, c.dropped)
		w := httptest.NewRecorder()
		s.ServeV1ModelsIDHTTP(w, v1Request("/api/v1/models/5098", nil))
		if w.Code != http.StatusTeapot || up.count() != 1 ||
			v1Count(t, reg, EndpointV1ModelsID, "feed_go_fallback_total", map[string]string{"reason": "v1-models-not-found"}) != 1 ||
			v1Count(t, reg, EndpointV1ModelsID, "feed_go_requests_total", map[string]string{"outcome": OutcomeNotFound}) != 0 {
			t.Errorf("%s: code=%d proxied=%d, want a v1-models-not-found hand-back", c.name, w.Code, up.count())
		}
	}
}
