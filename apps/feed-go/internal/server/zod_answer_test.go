package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// zodGolden is one file of testdata/golden/zod-errors (gen-zod-errors.mjs): the app's own answers,
// captured from its schema, zod, tRPC's resolveResponse and its errorFormatter, per query string and
// write format.
type zodGolden struct {
	Answers []struct {
		Query     string `json:"query"`
		Superjson struct {
			Status int    `json:"status"`
			Body   string `json:"body"`
		} `json:"superjson"`
		Devalue struct {
			Status int    `json:"status"`
			Body   string `json:"body"`
		} `json:"devalue"`
	} `json:"answers"`
}

func readZodGolden(t *testing.T, name string) zodGolden {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(goldenDir, "zod-errors", name+".json")) //nolint:gosec // G304: a testdata path
	if err != nil {
		t.Fatal(err)
	}
	var g zodGolden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Answers) != 3 {
		t.Fatalf("%s: %d answers, want 3", name, len(g.Answers))
	}
	return g
}

// FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE: an image.getInfinite GET with no `input` (none, an empty one,
// or the query-string form some clients send) from an accepted origin with no credential is the
// app's 400, byte for byte as the golden captured it, in both write formats, with the origin 401's
// headers; nothing proxied, counted fixed_answer. Off, with a credential, batched, or another envelope
// shape, it is the `input-envelope` fallback, proxied as before.
func TestInfiniteNoInputAnswer(t *testing.T) {
	g := readZodGolden(t, "infinite-no-input")
	const base = "/api/trpc/image.getInfinite"
	webClient := map[string]string{"Origin": "https://site.example", "x-client": "web", "x-client-version": "5.0.2080"}
	type tc struct {
		name    string
		target  string
		headers map[string]string
		devalue bool
		off     bool
		status  int
		body    string // "" = handed back
	}
	cases := make([]tc, 0, 2*len(g.Answers)+16)
	for _, a := range g.Answers {
		if a.Superjson.Status != http.StatusBadRequest || a.Devalue.Status != http.StatusBadRequest {
			t.Fatalf("golden %q: statuses %d / %d, want 400", a.Query, a.Superjson.Status, a.Devalue.Status)
		}
		cases = append(cases,
			tc{"superjson " + a.Query, base + a.Query, map[string]string{"Origin": "https://site.example"}, false, false, 400, a.Superjson.Body},
			tc{"devalue " + a.Query, base + a.Query, webClient, true, false, 400, a.Devalue.Body},
		)
	}
	cases = append(cases,
		tc{"a JSON content type", base, map[string]string{"Origin": "https://site.example", "Content-Type": "application/json"}, false, false, 400, g.Answers[0].Superjson.Body},
		tc{"off", base, map[string]string{"Origin": "https://site.example"}, false, true, 0, ""},
		tc{"a session cookie", base, map[string]string{"Origin": "https://site.example", "Cookie": "__Secure-civ-token=x"}, false, false, 0, ""},
		// A `?token=` is the request policy's own concern first; handed back either way.
		tc{"a token query", base + "?token=k", map[string]string{"Origin": "https://site.example"}, false, false, -1, ""},
		tc{"an Authorization header", base, map[string]string{"Origin": "https://site.example", "Authorization": "Bearer k"}, false, false, 0, ""},
		tc{"a batch", base + "?batch=1", map[string]string{"Origin": "https://site.example"}, false, false, 0, ""},
		tc{"an object without json", base + "?input=%7B%7D", map[string]string{"Origin": "https://site.example"}, false, false, 0, ""},
		tc{"not JSON", base + "?input=x", map[string]string{"Origin": "https://site.example"}, false, false, 0, ""},
		// Go's query parser drops these `input` pairs; the app reads them (and answers 200): handed back.
		tc{"an input with a raw semicolon", base + "?input=%7B%22json%22%3A%7B%22baseModels%22%3A%5B%22a;b%22%5D%7D%7D", map[string]string{"Origin": "https://site.example"}, false, false, 0, ""},
		tc{"a malformed escape", base + "?input=%7B%22json%22%3A%7B%22a%22%3A%22100%%22%7D%7D", map[string]string{"Origin": "https://site.example"}, false, false, 0, ""},
		// tRPC refuses these content types before the procedure (405); Next refuses a GET body first.
		tc{"an octet-stream GET", base, map[string]string{"Origin": "https://site.example", "Content-Type": "application/octet-stream"}, false, false, 0, ""},
		tc{"a form-data GET", base, map[string]string{"Origin": "https://site.example", "Content-Type": "multipart/form-data; boundary=x"}, false, false, 0, ""},
	)
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		up := &proxyRecorder{}
		s := &Server{
			Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up,
			ServeInfinite: true, InfiniteServeInputEnvelope: !c.off, WriteDevalue: c.devalue,
			Infinite: &feed.InfiniteDeps{},
		}
		w := httptest.NewRecorder()
		s.ServeInfiniteHTTP(w, methodRequest(http.MethodGet, c.target, nil, c.headers))
		if c.body == "" {
			envelope := infiniteServeFallbacks(t, reg, "input-envelope") == 1 || c.status == -1
			if w.Code != http.StatusTeapot || up.calls != 1 || !envelope || infiniteServeCount(t, reg, OutcomeFixedAnswer) != 0 {
				t.Errorf("%s: code=%d proxied=%d envelope=%v, want 418, 1 and one input-envelope fallback",
					c.name, w.Code, up.calls, infiniteServeFallbacks(t, reg, "input-envelope"))
			}
			continue
		}
		want := map[string]string{
			"content-type":    "application/json",
			"vary":            "trpc-accept, accept",
			"cache-control":   privateCC,
			"x-frame-options": "DENY",
		}
		checkAnswer(t, c.name, w, c.status, want, c.body)
		if up.calls != 0 || infiniteServeCount(t, reg, OutcomeFixedAnswer) != 1 || infiniteServeFallbacks(t, reg, "input-envelope") != 0 {
			t.Errorf("%s: proxied=%d fixed=%v, want 0, 1", c.name, up.calls, infiniteServeCount(t, reg, OutcomeFixedAnswer))
		}
	}
}

// The answer belongs to image.getInfinite only: the gallery and model.getAll keep their hand-back on a
// GET with no input even with the switch on (their schemas differ, so would their ZodErrors).
func TestInfiniteNoInputOnlyOnItsRoute(t *testing.T) {
	err := errNoInputFor(httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/image.getImagesAsPostsInfinite", nil), trpc.ErrNoInput)
	if a, ok := nodeanswer.From(err); !ok || a.Kind != nodeanswer.InfiniteNoInput {
		t.Fatalf("control: the error carries no answer: %v", err)
	}
	s := &Server{InfiniteServeInputEnvelope: true, Metrics: NewMetrics(prometheus.NewRegistry()), Log: quietLog()}
	w := httptest.NewRecorder()
	if s.answerTRPCFixed(context.Background(), nil, time.Time{}, w, EndpointAsPosts, "image.getImagesAsPostsInfinite", false, err) {
		t.Fatalf("answered on the gallery route: %d %s", w.Code, w.Body.String())
	}
}
