package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The `/api/v1/models` input answers written end to end (FEED_GO_V1_MODELS_ANSWER_INPUT_ENUM, _SORT,
// _INPUT_BOOL, _IDS, _QUERY, _SORT_RECENTLY_ADDED, _SERVE_USERNAME_MISS): the schema's 400 (the body
// testdata/golden/v1-models-input/schema.json holds for `sort=Foo`, written by the app's own stack),
// the handler's 400 to a text query with `page`, and getModelsRaw's 400 and 404 as handleEndpointError
// writes them (`{"message":…}` under noStore's `no-store, max-age=0`; src/server/utils/
// endpoint-helpers.ts), each with the wrapper's Vary and CORS headers and Next's ETag (computed with
// next/dist/server/lib/etag.js, node, 2026-11-29). Counted fixed_answer; off, each is handed back with
// the reason it had. Red before the change: every one was proxied.

const (
	sortFooETag         = `"15tw24ptooohv"`
	queryPageETag       = `"ir4s766wr029"`
	recentlyAddedBody   = `{"message":"Recently Added sort requires a collectionId"}`
	recentlyAddedETag   = `"6ecjhytyef1l"`
	userNotFoundBody    = `{"message":"User not found"}`
	userNotFoundETag    = `"najje947cfs"`
	handlerErrorCC      = "no-store, max-age=0"
	v1ModelsPublicCC    = "public, s-maxage=300, stale-while-revalidate=150"
	v1ModelsJSONContent = "application/json; charset=utf-8"
)

// sortFooBody is the app's 400 to `sort=Foo`, read from the golden.
func sortFooBody(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/golden/v1-models-input/schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var g struct {
		Cases []struct {
			Query, Body string
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	for _, c := range g.Cases {
		if c.Query == "sort=Foo" && c.Body != "" {
			return c.Body
		}
	}
	t.Fatal("no sort=Foo 400 in the golden")
	return ""
}

// inputAnswerServer is serveV1Server whose list compute parses the query with the model port's deps
// (v1models.Deps.ParseList, under cfg's switches) and then returns err, standing for what ServeList
// returned (nil: the fake list body).
func inputAnswerServer(t *testing.T, reg *prometheus.Registry, cfg v1models.Config, err error) (*Server, *v1Upstream) {
	s, up, _ := serveV1Server(t, reg, true)
	s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{Config: cfg}}
	inner := s.computeV1ModelsFn
	s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		if _, perr := s.V1Models.Deps.ParseList(r.URL.RawQuery, true); perr != nil {
			return nil, perr
		}
		if err != nil {
			return nil, err
		}
		return inner(ctx, r)
	}
	return s, up
}

func TestV1ModelsInputAnswers(t *testing.T) {
	sortBody := sortFooBody(t)
	for _, c := range []struct {
		name, query string
		cfg         v1models.Config
		ret         error
		status      int
		headers     map[string]string
		body        string
		reason      string
	}{
		{"schema 400", "sort=Foo", v1models.Config{AnswerSort: true}, nil, 400,
			restHeaders(map[string]string{"cache-control": v1ModelsPublicCC, "etag": sortFooETag, "content-type": v1ModelsJSONContent}), sortBody, "v1-models-sort"},
		// Before the handler sets nsfw's Cache-Control: the wrapper's.
		{"schema 400, nsfw", "sort=Foo&nsfw=true", v1models.Config{AnswerSort: true}, nil, 400,
			restHeaders(map[string]string{"cache-control": v1ModelsPublicCC, "etag": sortFooETag, "content-type": v1ModelsJSONContent}), sortBody, "v1-models-sort"},
		{"query page 400", "query=cat&page=2", v1models.Config{AnswerQuery: true}, nil, 400,
			restHeaders(map[string]string{"cache-control": v1ModelsPublicCC, "etag": queryPageETag, "content-type": v1ModelsJSONContent}), nodeanswer.QueryPageBody, "v1-models-query"},
		{"query page 400, nsfw", "query=cat&page=2&nsfw=1", v1models.Config{AnswerQuery: true}, nil, 400,
			restHeaders(map[string]string{"cache-control": "private, no-store", "etag": queryPageETag, "content-type": v1ModelsJSONContent}), nodeanswer.QueryPageBody, "v1-models-query"},
		{"recently added 400", "sort=Recently+Added", v1models.Config{AnswerSortRecentlyAdded: true}, v1models.ErrSortRecentlyAdded(), 400,
			restHeaders(map[string]string{"cache-control": handlerErrorCC, "etag": recentlyAddedETag, "content-type": v1ModelsJSONContent}), recentlyAddedBody, "v1-models-sort"},
		{"user not found 404", "username=nobody", v1models.Config{ServeUsernameMiss: true}, v1models.ErrUserNotFound(), 404,
			restHeaders(map[string]string{"cache-control": handlerErrorCC, "etag": userNotFoundETag, "content-type": v1ModelsJSONContent}), userNotFoundBody, "v1-models-username-miss"},
		// Each switch answers only its own kind: another one on, this one handed back.
		{"schema 400, only the query switch", "sort=Foo", v1models.Config{AnswerQuery: true}, nil, 0, nil, "", "v1-models-sort"},
		{"query page, only the sort switch", "query=cat&page=2", v1models.Config{AnswerSort: true}, nil, 0, nil, "", "v1-models-query"},
		{"recently added off", "sort=Recently+Added", v1models.Config{AnswerSort: true}, nil, 0, nil, "", "v1-models-sort"},
		{"user not found off", "username=nobody", v1models.Config{AnswerSortRecentlyAdded: true}, v1models.ErrUserNotFound(), 0, nil, "", "v1-models-username-miss"},
		{"every switch off", "period=Foo", v1models.Config{}, nil, 0, nil, "", "v1-models-input-enum"},
	} {
		reg := prometheus.NewRegistry()
		s, up := inputAnswerServer(t, reg, c.cfg, c.ret)
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+c.query, nil, nil))
		if c.status == 0 {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Models, c.reason) != 1 || fixedCount(t, reg, EndpointV1Models) != 0 {
				t.Errorf("%s: code=%d proxied=%d, want 418, 1 and one %s fallback", c.name, w.Code, up.count(), c.reason)
			}
			continue
		}
		checkAnswer(t, c.name, w, c.status, c.headers, c.body)
		if up.count() != 0 || fixedCount(t, reg, EndpointV1Models) != 1 || routeFallbacks(t, reg, EndpointV1Models, c.reason) != 0 {
			t.Errorf("%s: proxied=%d fixed=%v fallback=%v, want 0, 1, 0", c.name, up.count(), fixedCount(t, reg, EndpointV1Models), routeFallbacks(t, reg, EndpointV1Models, c.reason))
		}
		// The answer carries Next's ETag: a conditional request it satisfies is Next's 304.
		w = httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+c.query, nil, map[string]string{"If-None-Match": c.headers["etag"]}))
		if w.Code != http.StatusNotModified || w.Body.Len() != 0 {
			t.Errorf("%s conditional: code=%d body=%q, want 304", c.name, w.Code, w.Body.String())
		}
	}
}
