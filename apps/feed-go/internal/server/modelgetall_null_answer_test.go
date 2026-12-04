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

// nullGolden reads one case of testdata/golden/model-getall-zod/null.json, the app's own answer.
func nullGolden(t *testing.T, name string) (input, body string) {
	t.Helper()
	b, err := os.ReadFile(goldenDir + "/model-getall-zod/null.json")
	if err != nil {
		t.Fatal(err)
	}
	var g struct {
		Cases []struct {
			Name, Input, Body string
			Status            int
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	for _, c := range g.Cases {
		if c.Name == name && c.Status == http.StatusBadRequest {
			return c.Input, c.Body
		}
	}
	t.Fatalf("no 400 golden case %s", name)
	return "", ""
}

// FEED_GO_GETALL_NULL_PARITY on the public model.getAll route: `{"tag": null}`, which this service
// used to compute as an absent tag (a 200), gets the app's ZodError 400 byte for byte once the viewer
// resolved, counted fixed_answer; with the switch off it is computed as before; a viewer that does not
// resolve is the plain input-invalid hand-back.
func TestModelGetAllNullAnswer(t *testing.T) {
	input, body := nullGolden(t, "null-tag")
	for _, c := range []struct {
		name     string
		off      bool
		resolved error
		want     string // "answer", "computed", "handed back"
	}{
		{"on", false, nil, "answer"},
		{"off", true, nil, "computed"},
		{"viewer unresolved", false, fallback.New("session-miss"), "handed back"},
	} {
		reg := prometheus.NewRegistry()
		up := &proxyRecorder{}
		s := &Server{
			Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up,
			ServeModelGetAll: true,
			Models:           &modelfeed.Deps{Config: modelfeed.Config{Ports: modelfeed.Ports{NullParity: !c.off}}},
		}
		ctx := auth.WithResolved(context.Background(), nil, c.resolved)
		r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/trpc/model.getAll?input="+url.QueryEscape(input), nil)
		r.Header.Set("Origin", "https://site.example")
		w := httptest.NewRecorder()
		if c.off {
			// Off, the input parses and reaches the compute (stubbed here: the parse is what is pinned).
			if _, _, err := s.prepareModelGetAllViewer(ctx, r); err != nil {
				t.Fatalf("off: prepare %v, want the input read with the tag absent", err)
			}
			continue
		}
		s.ServeModelGetAllHTTP(w, r)
		switch c.want {
		case "answer":
			want := map[string]string{
				"content-type":    "application/json",
				"vary":            "trpc-accept, accept",
				"cache-control":   privateCC,
				"x-frame-options": "DENY",
			}
			checkAnswer(t, c.name, w, http.StatusBadRequest, want, body)
			if up.calls != 0 || modelsServeCount(t, reg, OutcomeFixedAnswer) != 1 {
				t.Errorf("%s: proxied=%d fixed=%v, want 0, 1", c.name, up.calls, modelsServeCount(t, reg, OutcomeFixedAnswer))
			}
		case "handed back":
			if w.Code != http.StatusTeapot || up.calls != 1 || modelsFallbacks(t, reg, "input-invalid") != 1 {
				t.Errorf("%s: code=%d proxied=%d input-invalid=%v, want 418, 1, 1", c.name, w.Code, up.calls, modelsFallbacks(t, reg, "input-invalid"))
			}
		}
	}
}
