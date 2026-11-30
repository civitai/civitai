package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
)

// pageGolden reads one case of testdata/golden/model-getall-zod/responses.json: the app's own answer
// (its real schema and errorFormatter through @trpc/server's handler, gen-getall-zod.mjs).
func pageGolden(t *testing.T, name string) (input, superjsonBody, devalueBody string) {
	t.Helper()
	b, err := os.ReadFile(goldenDir + "/model-getall-zod/responses.json")
	if err != nil {
		t.Fatal(err)
	}
	var g struct {
		Cases []struct {
			Name, Input, Body, DevalueBody string
			Status                         int
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	for _, c := range g.Cases {
		if c.Name == name {
			if c.Status != http.StatusBadRequest {
				t.Fatalf("%s: golden status %d", name, c.Status)
			}
			return c.Input, c.Body, c.DevalueBody
		}
	}
	t.Fatalf("no golden case %s", name)
	return "", "", ""
}

// FEED_GO_GETALL_SERVE_INPUT_PAGE: on the public model.getAll route, an input naming `page` as its
// only schema issue gets the app's ZodError 400, byte for byte (the golden), in the request's write
// format, once the viewer resolved; counted fixed_answer, nothing proxied. A viewer that does not
// resolve, a verified crawler, an input with a second issue, or the switch off is the input-page
// hand-back. Red before the change: every case was proxied.
func TestModelGetAllPageAnswer(t *testing.T) {
	input, superjsonBody, devalueBody := pageGolden(t, "page-beside-valid-keys")
	twoIssues, _, _ := pageGolden(t, "page-and-bad-sort")
	for _, c := range []struct {
		name     string
		input    string
		off      bool
		resolved error
		headers  map[string]string
		devalue  bool
		body     string // "" = handed back as input-page
	}{
		{"signed out", input, false, nil, nil, false, superjsonBody},
		{"devalue", input, false, nil, map[string]string{"x-client": "web", "x-client-version": "5.0.2080"}, true, devalueBody},
		{"switch off", input, true, nil, nil, false, ""},
		{"viewer unresolved", input, false, fallback.New("session-miss"), nil, false, ""},
		{"verified crawler", input, false, nil, map[string]string{verifiedBotHeader: "googlebot"}, false, ""},
		{"a second issue", twoIssues, false, nil, nil, false, ""},
	} {
		reg := prometheus.NewRegistry()
		up := &proxyRecorder{}
		s := &Server{
			Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up,
			ServeModelGetAll: true, WriteDevalue: c.devalue,
			Models: &modelfeed.Deps{Config: modelfeed.Config{Ports: modelfeed.Ports{Page: !c.off}}},
		}
		ctx := auth.WithResolved(context.Background(), nil, c.resolved)
		r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/trpc/model.getAll?input="+url.QueryEscape(c.input), nil)
		r.Header.Set("Origin", "https://site.example")
		for k, v := range c.headers {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, r)
		if c.body == "" {
			if w.Code != http.StatusTeapot || up.calls != 1 || modelsFallbacks(t, reg, "input-page") != 1 || modelsServeCount(t, reg, OutcomeFixedAnswer) != 0 {
				t.Errorf("%s: code=%d proxied=%d input-page=%v, want 418, 1, 1", c.name, w.Code, up.calls, modelsFallbacks(t, reg, "input-page"))
			}
			continue
		}
		want := map[string]string{
			"content-type":    "application/json",
			"vary":            "trpc-accept, accept",
			"cache-control":   privateCC,
			"x-frame-options": "DENY",
		}
		checkAnswer(t, c.name, w, http.StatusBadRequest, want, c.body)
		if up.calls != 0 || modelsServeCount(t, reg, OutcomeFixedAnswer) != 1 || modelsFallbacks(t, reg, "input-page") != 0 {
			t.Errorf("%s: proxied=%d fixed=%v, want 0, 1", c.name, up.calls, modelsServeCount(t, reg, OutcomeFixedAnswer))
		}
	}
}
