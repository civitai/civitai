package v1models

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// ParseList's 401 and 429 fallbacks carry Node's answers (src/pages/api/v1/models/index.ts), reasons
// unchanged: authedOnlyOptions' 401 whatever else the query holds (it is the handler's first check),
// and the paging guard's 429, with the handler's own `private, no-store` for a truthy nsfw (set before
// the guard). Red before the change: neither fallback carried an answer.
func TestParseListCarriesNodesFixedAnswers(t *testing.T) {
	const (
		unauthorized = `{"error":"Unauthorized"}`
		pageLimit    = `{"error":"You've requested too many pages, please use cursors instead"}`
	)
	for _, c := range []struct {
		query, reason string
		kind          nodeanswer.Kind
		status        int
		body, cc      string
	}{
		{"favorites=true", "v1-models-authed-only", nodeanswer.V1ModelsAuthedOnly, 401, unauthorized, ""},
		{"hidden=", "v1-models-authed-only", nodeanswer.V1ModelsAuthedOnly, 401, unauthorized, ""},
		{"limit=999&hidden=false", "v1-models-authed-only", nodeanswer.V1ModelsAuthedOnly, 401, unauthorized, ""},
		{"page=11&limit=100", "v1-models-page-limit", nodeanswer.V1ModelsPageLimit, 429, pageLimit, ""},
		{"page=2&limit=501&nsfw=false", "", "", 0, "", ""}, // limit > 100 is the schema's 400 first
		{"page=11&limit=100&nsfw=true", "v1-models-page-limit", nodeanswer.V1ModelsPageLimit, 429, pageLimit, "private, no-store"},
		{"page=11&limit=100&nsfw=no", "v1-models-page-limit", nodeanswer.V1ModelsPageLimit, 429, pageLimit, ""},
	} {
		_, err := ParseList(c.query)
		a, ok := nodeanswer.From(err)
		if c.kind == "" {
			if ok {
				t.Errorf("%s: answer %+v, want none", c.query, a)
			}
			continue
		}
		if fallback.Reason(err) != c.reason {
			t.Errorf("%s: reason %q, want %q", c.query, fallback.Reason(err), c.reason)
		}
		if !ok || a.Kind != c.kind || a.Status != c.status || string(a.Body) != c.body || a.CacheControl != c.cc || a.Preflight {
			t.Errorf("%s: answer %+v (body %s) ok=%v, want %s %d %s cc=%q", c.query, a, a.Body, ok, c.kind, c.status, c.body, c.cc)
		}
	}
	// Control: a cursor pages past the guard (usingPaging is `page && !cursor`): no answer, no error.
	if _, err := ParseList("page=11&limit=100&cursor=5"); err != nil {
		t.Fatalf("page with a cursor: %v", err)
	}
}

// The fixed answers' headers (FixedHeaders): the wrapper's, Cache-Control replaced when the answer
// names one, and a preflight's Access-Control-Max-Age without an ETag (addCorsHeaders,
// src/server/utils/endpoint-helpers.ts: CORS_MAX_AGE_SECONDS 7200; `end()` has no ETag). ETags are
// Next's generateETag over each body (node, 2026-11-28).
func TestFixedHeaders(t *testing.T) {
	body := []byte(`{"error":"Method not allowed"}`)
	got := HeaderMap(FixedHeaders(HeaderInput{}, body, "max-age=0, private, no-cache", false))
	want := map[string]string{
		"x-frame-options":              "DENY",
		"vary":                         "Authorization",
		"access-control-allow-origin":  "*",
		"access-control-allow-headers": "Authorization, Content-Type, *",
		"access-control-allow-methods": "GET",
		"cache-control":                "max-age=0, private, no-cache",
		"etag":                         `"gz8ozgte0mu"`,
	}
	if !equalMaps(got, want) {
		t.Errorf("405 headers %v, want %v", got, want)
	}
	got = HeaderMap(FixedHeaders(HeaderInput{Credentialed: true}, nil, "max-age=0, private, no-cache", true))
	want = map[string]string{
		"x-frame-options":              "DENY",
		"vary":                         "Authorization, Cookie",
		"access-control-allow-origin":  "*",
		"access-control-allow-headers": "Authorization, Content-Type, *",
		"access-control-allow-methods": "GET",
		"access-control-max-age":       "7200",
		"cache-control":                "max-age=0, private, no-cache",
	}
	if !equalMaps(got, want) {
		t.Errorf("preflight headers %v, want %v", got, want)
	}
	got = HeaderMap(FixedHeaders(HeaderInput{}, []byte(`{"error":"Unauthorized"}`), "", false))
	if got["cache-control"] != "public, s-maxage=300, stale-while-revalidate=150" || got["etag"] != `"12cyln96apxo"` {
		t.Errorf("401 headers %v: want the wrapper's public Cache-Control and ETag \"12cyln96apxo\"", got)
	}
}

func equalMaps(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if bv, ok := b[k]; !ok || bv != v {
			return false
		}
	}
	return true
}
