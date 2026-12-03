package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// A malformed envelope whose `json` is not an object, on image.getInfinite's refused-Origin path with a
// scoped key (FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS on). In the app (src/server/trpc.ts
// publicProcedure) applyDomainFeature and then enforceTokenScope run before the input schema:
//
//   - a `json` of null or an array passes applyDomainFeature, so a key without MediaRead gets
//     enforceTokenScope's 403, not the schema's 400: handed back `infinite-key-scope-envelope`, never
//     answered here; a key with MediaRead (or TokenScope.Full) reaches the schema's 400, answered;
//   - a primitive `json` is applyDomainFeature's 500 where the domain caps the levels (its write to a
//     primitive throws), and enforceTokenScope's 403 or the schema's 400 where it does not: no single
//     status, so handed back `infinite-key-envelope-primitive` for every scoped key.
//
// With the paths switch off the refused-Origin path is the `bearer-scoped-key` hand-back, as before; an
// allowed Origin and a full-scope personal key keep the envelope's 400 (operator decision 2026-12-01).
func TestInfiniteCredentialPathsEnvelope(t *testing.T) {
	envelope := pathsWant{status: 400, body: trpcErrorBody(envelopeMessage, -32600, "BAD_REQUEST", 400, ProcedureInfinite)}
	keyScope := pathsWant{status: 418, reason: "infinite-key-scope-envelope"}
	primitive := pathsWant{status: 418, reason: "infinite-key-envelope-primitive"}
	scoped := pathsWant{status: 418, reason: "bearer-scoped-key"}
	const foreign, site = "https://elsewhere.example", "https://site.example"
	for _, c := range []struct {
		name, input, origin, key string
		on, off                  pathsWant // paths on; paths off
	}{
		{"json null, ModelsRead", `{"json":null}`, foreign, "k-models-read", keyScope, scoped},
		{"json null, AIServicesRead", `{"json":null}`, foreign, "k-ai-services", keyScope, scoped},
		{"json array, read scopes without MediaRead", `{"json":[1]}`, foreign, "k-read-no-media", keyScope, scoped},
		{"json empty array, moderator without MediaRead", `{"json":[]}`, foreign, "k-mod-models", keyScope, scoped},
		{"json null, no Origin, ModelsRead", `{"json":null}`, "", "k-models-read", keyScope, scoped},
		{"json null, MediaRead", `{"json":null}`, foreign, "k-media-read", envelope, scoped},
		{"json array, System key holding Full", `{"json":[1]}`, foreign, "k-system-full", envelope, scoped},
		{"json null, moderator with MediaRead", `{"json":null}`, foreign, "k-mod-media", envelope, scoped},
		{"json a number, MediaRead", `{"json":5}`, foreign, "k-media-read", primitive, scoped},
		{"json a string, ModelsRead", `{"json":"x"}`, foreign, "k-models-read", primitive, scoped},
		{"json a boolean, no Origin, ReadOnly preset", `{"json":true}`, "", "k-read-only", primitive, scoped},
		// Unchanged by the switch.
		{"json null, full-scope personal key", `{"json":null}`, foreign, "k-full-user", envelope, envelope},
		{"json a number, full-scope personal key", `{"json":5}`, foreign, "k-full-user", envelope, envelope},
		{"json null, allowed Origin, ModelsRead", `{"json":null}`, site, "k-models-read", envelope, envelope},
		{"json a number, allowed Origin, MediaRead", `{"json":5}`, site, "k-media-read", envelope, envelope},
		{"not JSON, ModelsRead", "x", foreign, "k-models-read", envelope, scoped},
		{"no json key, ModelsRead", `{"limit":2}`, foreign, "k-models-read", envelope, scoped},
		{"json a number with a root annotation, ModelsRead", `{"json":5,"meta":{"values":["Date"]}}`, foreign, "k-models-read",
			pathsWant{status: 418, reason: "input-envelope"}, scoped},
	} {
		for _, paths := range []bool{true, false} {
			want := c.off
			if paths {
				want = c.on
			}
			name := c.name + " / paths " + map[bool]string{true: "on", false: "off"}[paths]
			t.Run(name, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				up := &proxyRecorder{}
				s, got := pathsServer(t, reg, true, paths, up)
				headers := map[string]string{"Authorization": "Bearer " + c.key}
				if c.origin != "" {
					headers["Origin"] = c.origin
				}
				r := methodRequest(http.MethodGet, infiniteTarget(c.input), nil, headers)
				w := httptest.NewRecorder()
				infiniteRoute.serve(s, w, r)
				want.check(t, name, reg, w, up, got)
			})
		}
	}
}

// X-Feed-Go-No-Handback grants nothing here: the key-scope shape is still not answered (the
// hand-back-off 503, never computed, never proxied).
func TestInfiniteCredentialPathsEnvelopeNoHandback(t *testing.T) {
	for _, input := range []string{`{"json":null}`, `{"json":5}`} {
		reg := prometheus.NewRegistry()
		up := &proxyRecorder{}
		s, got := pathsServer(t, reg, true, true, up)
		r := methodRequest(http.MethodGet, infiniteTarget(input), nil, map[string]string{
			"Origin": "https://elsewhere.example", "Authorization": "Bearer k-models-read", NoHandbackHeader: "1",
		})
		w := httptest.NewRecorder()
		infiniteRoute.serve(s, w, r)
		pathsWant{status: 503}.check(t, input, reg, w, up, got)
	}
}

// originKeyEnvelope on a viewer infiniteViewer does not decide (a resolver answer that carries no
// scoped key) hands that answer back as it is.
func TestOriginKeyEnvelopeUndecidedViewer(t *testing.T) {
	s, _ := pathsServer(t, prometheus.NewRegistry(), true, true, &proxyRecorder{})
	r := methodRequest(http.MethodGet, infiniteTarget(`{"json":null}`), nil, map[string]string{"Authorization": "Bearer k-models-read"})
	ctx := withRefusedOriginKey(auth.WithResolved(context.Background(), nil, fallback.New("bearer-key-cache-miss")))
	_, perr := trpc.ParseInput(r)
	fb := envelopeFallback(r, perr)
	if got := fallback.Reason(s.originKeyEnvelope(ctx, r, fb)); got != "bearer-key-cache-miss" {
		t.Fatalf("reason %q, want bearer-key-cache-miss", got)
	}
	if refusedOriginKey(context.Background()) || !refusedOriginKey(ctx) {
		t.Fatal("refusedOriginKey does not read withRefusedOriginKey's mark")
	}
}

// envelopeJSONNullOrArray: true only for an envelope whose `json` is null or an array.
func TestEnvelopeJSONNullOrArray(t *testing.T) {
	for input, want := range map[string]bool{
		`{"json":null}`: true, `{"json": [1]}`: true, `{"json":[]}`: true,
		`{"json":5}`: false, `{"json":"[1]"}`: false, `{"json":false}`: false, `{"json":{}}`: false,
		`{"limit":2}`: false, "x": false, "null": false, `[1]`: false, "": false,
	} {
		r := methodRequest(http.MethodGet, infiniteTarget(input), nil, nil)
		if got := envelopeJSONNullOrArray(r); got != want {
			t.Errorf("envelopeJSONNullOrArray(%s) = %v, want %v", input, got, want)
		}
	}
}
