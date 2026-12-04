package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_INFINITE_NULL_PARITY (Server.InfiniteNullParity, feed.InfiniteNullRefused). Measured on the public route
// (2026-12-03): `{"json":{"limit":1,"cursor":null}}` was answered 200 with a page by this service, and
// the same input handed to the app (an unknown key beside it) its 400 BAD_REQUEST (invalid_union:
// expected bigint / number / string, received null). With the switch on, a null the schema refuses is
// the 400 here (this service's message), and a batch of one is handed back as it came (no batch error
// is written here). Red before the reader: every refused case below was computed and served.

// nullServer is a server serving image.getInfinite with the null switch set as on; its compute runs the
// real input and viewer steps (prepareInfiniteViewer) and answers a fixed page when they pass, so a
// served answer means the input was taken.
func nullServer(on bool) (*Server, *prometheus.Registry, *urlRecorder, *bool) {
	reg := prometheus.NewRegistry()
	up := &urlRecorder{}
	s := &Server{
		Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up,
		ServeInfinite: true, InfiniteServeBatch: true, InfiniteNullParity: on,
		Infinite: &feed.InfiniteDeps{Ports: feed.InfinitePorts{HubID: true}},
		Resolver: &auth.Resolver{},
		// The request's host (methodRequest) is a blue one: a signed-in viewer there has no cap.
		Hosts: browsing.HostColors{"blue": {"site.example.test"}},
	}
	ran := false
	s.computeInfiniteFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		if _, _, _, err := s.prepareInfiniteViewer(ctx, r); err != nil {
			return nil, err
		}
		ran = true
		return &computed{payload: []byte(batchEnvelope)}, nil
	}
	return s, reg, up, &ran
}

func nullTarget(json string) string {
	return "/api/trpc/" + ProcedureInfinite + "?input=" + url.QueryEscape(json)
}

func TestInfiniteNullAnswered(t *testing.T) {
	signedIn := &auth.SessionUser{ID: 5}
	cookie := map[string]string{"Origin": "https://site.example", "Cookie": auth.SessionCookieBase + "=x"}
	for _, c := range []struct {
		name    string
		input   string
		headers map[string]string
		user    *auth.SessionUser
		resolve error
		on      bool
		// want: "served", "handback" (input-invalid), or the 400's path.
		want string
	}{
		{"cursor null, signed out (the live case)", `{"json":{"limit":1,"cursor":null}}`, siteOrigin, nil, nil, true, "cursor"},
		{"cursor null, signed in", `{"json":{"cursor":null}}`, cookie, signedIn, nil, true, "cursor"},
		{"limit null", `{"json":{"limit":null}}`, siteOrigin, nil, nil, true, "limit"},
		{"withMeta null", `{"json":{"withMeta":null}}`, siteOrigin, nil, nil, true, "withMeta"},
		{"userId null", `{"json":{"userId":null}}`, siteOrigin, nil, nil, true, "userId"},
		{"sort null", `{"json":{"sort":null}}`, siteOrigin, nil, nil, true, "sort"},
		{"include null", `{"json":{"include":null}}`, siteOrigin, nil, nil, true, "include"},
		{"a nested null", `{"json":{"hubExcludedSources":[{"type":"User","targetId":null}]}}`, siteOrigin, nil, nil, true, "hubExcludedSources.0.targetId"},
		{"a session not decided here", `{"json":{"cursor":null}}`, cookie, nil, fallback.New("session-cache-miss"), true, "handback"},
		// Controls.
		{"switch off: served, as before", `{"json":{"limit":1,"cursor":null}}`, siteOrigin, nil, nil, false, "served"},
		{"an undefined-annotated null: absent", `{"json":{"cursor":null},"meta":{"values":{"cursor":["undefined"]}}}`, siteOrigin, nil, nil, true, "served"},
		{"fromPlatform null: accepted", `{"json":{"fromPlatform":null}}`, siteOrigin, nil, nil, true, "served"},
		{"notPublished null: accepted", `{"json":{"notPublished":null}}`, siteOrigin, nil, nil, true, "served"},
		{"browsingLevel null under a cap (signed out)", `{"json":{"browsingLevel":null}}`, siteOrigin, nil, nil, true, "served"},
		{"preCapBrowsingLevel null under a cap", `{"json":{"preCapBrowsingLevel":null}}`, siteOrigin, nil, nil, true, "served"},
		// No cap: the schema sees the null.
		{"browsingLevel null, nothing capped", `{"json":{"browsingLevel":null}}`, cookie, signedIn, nil, true, "browsingLevel"},
		{"preCapBrowsingLevel null, nothing capped", `{"json":{"preCapBrowsingLevel":null}}`, cookie, signedIn, nil, true, "preCapBrowsingLevel"},
		// A banned viewer's cap is the signed-out one (trpcViewer moves it off ctx.user): the page.
		{"browsingLevel null, a banned viewer", `{"json":{"browsingLevel":null}}`, cookie, &auth.SessionUser{ID: 5, Banned: true}, nil, true, "served"},
		{"browsingLevel null, nothing capped, switch off", `{"json":{"browsingLevel":null}}`, cookie, signedIn, nil, false, "served"},
	} {
		s, reg, up, ran := nullServer(c.on)
		r := methodRequest(http.MethodGet, nullTarget(c.input), nil, c.headers)
		r = r.WithContext(auth.WithResolved(r.Context(), c.user, c.resolve))
		w := httptest.NewRecorder()
		s.ServeInfiniteHTTP(w, r)
		switch c.want {
		case "served":
			if !*ran || w.Code != http.StatusOK || len(up.urls) != 0 || infiniteServeCount(t, reg, OutcomeFixedAnswer) != 0 {
				t.Errorf("%s: computed %v code %d proxied %v, want served", c.name, *ran, w.Code, up.urls)
			}
		case "handback":
			if *ran || w.Code != http.StatusTeapot || len(up.urls) != 1 || infiniteServeFallbacks(t, reg, "input-invalid") != 1 {
				t.Errorf("%s: computed %v code %d proxied %v input-invalid %v, want the input-invalid hand-back", c.name,
					*ran, w.Code, up.urls, infiniteServeFallbacks(t, reg, "input-invalid"))
			}
		default:
			checkAnswer(t, c.name, w, http.StatusBadRequest, fixedTRPCHeaders,
				trpcErrorBody(InputNullMessage(c.want), -32600, "BAD_REQUEST", 400, ProcedureInfinite))
			if *ran || len(up.urls) != 0 || infiniteServeCount(t, reg, OutcomeFixedAnswer) != 1 {
				t.Errorf("%s: computed %v proxied %v fixed %v, want the 400 alone", c.name, *ran, up.urls,
					infiniteServeCount(t, reg, OutcomeFixedAnswer))
			}
		}
	}
}

// The message names the path, and nothing the request sent but a schema key (literal).
func TestInputNullMessage(t *testing.T) {
	if got := InputNullMessage("cursor"); got != "Invalid input: cursor does not accept null" {
		t.Errorf("message %q", got)
	}
}

// A batch of one call (FEED_GO_INFINITE_SERVE_BATCH) holding a refused null is handed back as it came
// (no batch error envelope is written here), under input-invalid, never served; X-Feed-Go-No-Handback
// on it grants nothing: the hand-back-off 503, not a page. Controls: an accepted null, and the switch
// off, are served as a batch as before.
func TestInfiniteNullBatch(t *testing.T) {
	refused := `{"0":{"json":{"limit":1,"cursor":null}}}`
	for _, c := range []struct {
		name    string
		call    string
		on      bool
		headers map[string]string
		want    string // "served", "handback", "503"
	}{
		{"cursor null", refused, true, siteOrigin, "handback"},
		{"a nested null", `{"0":{"json":{"tags":[null]}}}`, true, siteOrigin, "handback"},
		{"cursor null, no-handback header", refused, true, map[string]string{"Origin": "https://site.example", NoHandbackHeader: "1"}, "503"},
		{"fromPlatform null", `{"0":{"json":{"fromPlatform":null}}}`, true, siteOrigin, "served"},
		{"switch off", refused, false, siteOrigin, "served"},
	} {
		s, reg, up, ran := nullServer(c.on)
		target := batchTarget("batch", "1", "input", c.call)
		r := methodRequest(http.MethodGet, target, nil, c.headers)
		r = r.WithContext(auth.WithResolved(r.Context(), nil, nil))
		w := httptest.NewRecorder()
		s.ServeInfiniteHTTP(w, r)
		switch c.want {
		case "served":
			if !*ran || w.Code != http.StatusOK || w.Body.String() != nodeBatchOfOne || len(up.urls) != 0 {
				t.Errorf("%s: computed %v code %d body %s proxied %v, want the batch served", c.name, *ran, w.Code, w.Body.String(), up.urls)
			}
		case "handback":
			if *ran || w.Code != http.StatusTeapot || len(up.urls) != 1 || up.urls[0] != target ||
				infiniteServeFallbacks(t, reg, "input-invalid") != 1 || infiniteServeCount(t, reg, OutcomeFixedAnswer) != 0 {
				t.Errorf("%s: computed %v code %d proxied %v, want the batch handed back as it came under input-invalid", c.name, *ran, w.Code, up.urls)
			}
		case "503":
			if *ran || w.Code != http.StatusServiceUnavailable || len(up.urls) != 0 || infiniteServeFallbacks(t, reg, "input-invalid") != 1 {
				t.Errorf("%s: computed %v code %d proxied %v, want the hand-back-off 503", c.name, *ran, w.Code, up.urls)
			}
		}
	}
}

// levelNullAnswer, decided on the cap: under one, nothing (the page); with none, the 400 for a request
// read as the app reads it, else the hand-back; a crawler is handed back.
func TestLevelNullAnswer(t *testing.T) {
	get := methodRequest(http.MethodGet, nullTarget(`{"json":{"browsingLevel":null}}`), nil, siteOrigin)
	post := methodRequest(http.MethodPost, nullTarget(`{"json":{"browsingLevel":null}}`), nil, siteOrigin)
	if err := levelNullAnswer(get, "browsingLevel", browsing.PublicLevels, false); err != nil {
		t.Errorf("under a cap: %v, want none", err)
	}
	if err := levelNullAnswer(get, "browsingLevel", browsing.PublicLevels, true); err != nil {
		t.Errorf("a crawler under a cap: %v, want none", err)
	}
	if err := levelNullAnswer(get, "browsingLevel", 0, false); !isKind(err, nodeanswer.InfiniteInputNull) {
		t.Errorf("no cap: %v, want the 400", err)
	}
	for name, err := range map[string]error{
		"a crawler":           levelNullAnswer(get, "browsingLevel", 0, true),
		"not read as the app": levelNullAnswer(post, "browsingLevel", 0, false),
	} {
		if err == nil || isKind(err, nodeanswer.InfiniteInputNull) || fallback.Reason(err) != "input-invalid" {
			t.Errorf("%s: %v, want the input-invalid hand-back", name, err)
		}
	}
}
