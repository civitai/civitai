package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/server"
)

// Off at rate 0 (FEED_GO_SERVE_PARITY_SAMPLE_RATE unset) or without any upstream; on, its replays
// reach each route's own fallback target with the request's own path, query and Host: the tRPC
// routes' (FEED_GO_FALLBACK_URL) through Upstream, the model routes' (FEED_GO_V1_FALLBACK_URL)
// through V1Upstream; a target left unset leaves that upstream nil. Site search is not replayed (its
// Node implementation is deleted), so the sampler has no upstream for it. 4 slots and a 10 s deadline
// (literals: the constants are the only setting).
func TestNewServeParity(t *testing.T) {
	target, _ := url.Parse("http://node.test")
	if p := newServeParity(0, nil, target, target, nil); p != nil {
		t.Fatalf("rate 0: %+v, want nil (off)", p)
	}
	if p := newServeParity(0.5, nil, nil, nil, nil); p != nil {
		t.Fatalf("no target: %+v, want nil (off)", p)
	}
	type hit struct{ app, url, host string }
	var (
		mu   sync.Mutex
		hits []hit
	)
	app := func(name string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			hits = append(hits, hit{name, r.URL.String(), r.Host})
			mu.Unlock()
			w.WriteHeader(http.StatusTeapot)
		}))
	}
	trpcApp, v1App := app("trpc"), app("v1")
	defer trpcApp.Close()
	defer v1App.Close()
	trpcTarget, _ := url.Parse(trpcApp.URL)
	v1Target, _ := url.Parse(v1App.URL)
	p := newServeParity(0.005, nil, trpcTarget, v1Target, nil)
	if p == nil || p.Rate != 0.005 || cap(p.Queue) != 4 || p.Timeout != 10*time.Second || p.Upstream == nil || p.V1Upstream == nil {
		t.Fatalf("on: %+v, want rate 0.005, 4 slots, 10s, both upstreams", p)
	}
	send := func(h http.Handler, method, target string) int {
		r := httptest.NewRequestWithContext(context.Background(), method, target, nil)
		r.Host = "civitai.example"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	c1 := send(p.Upstream, http.MethodGet, "/api/trpc/image.getInfinite?input=%7B%7D")
	c2 := send(p.V1Upstream, http.MethodGet, "/api/v1/models?limit=2")
	if c1 != http.StatusTeapot || c2 != http.StatusTeapot {
		t.Fatalf("codes %d, %d, want 418, 418", c1, c2)
	}
	mu.Lock()
	got := append([]hit(nil), hits...)
	mu.Unlock()
	want := []hit{{"trpc", "/api/trpc/image.getInfinite?input=%7B%7D", "civitai.example"}, {"v1", "/api/v1/models?limit=2", "civitai.example"}}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("replays reached %+v, want %+v", got, want)
	}
	// Any target alone: only its upstream is set.
	if p := newServeParity(0.005, nil, trpcTarget, nil, nil); p == nil || p.Upstream == nil || p.V1Upstream != nil {
		t.Fatalf("tRPC target only: %+v, want Upstream set, V1Upstream nil", p)
	}
	if p := newServeParity(0.005, nil, nil, v1Target, nil); p == nil || p.Upstream != nil || p.V1Upstream == nil {
		t.Fatalf("v1 target only: %+v, want V1Upstream set, Upstream nil", p)
	}
}

// FEED_GO_SERVE_PARITY_ENDPOINT_RATES at startup (validateParityRates): a rate for the model-versions
// route or the model list is refused, now that neither is replayed (the Node implementation of each is
// deleted, DESIGN.md §20.8 and the list's), so a deployment still naming one fails the rollout of this
// release rather than starting. A rate for a replayed route (infinite, remix-gallery-visibility) is
// accepted: the control.
func TestValidateParityRatesRefusesModelVersions(t *testing.T) {
	// Both model REST routes whose Node implementations are deleted: model-versions and the list.
	for _, c := range []struct{ rates, endpoint string }{
		{"v1-model-versions=0.01", "v1-model-versions"},
		{"v1-models=0.01", "v1-models"},
		{"infinite=0.5,v1-models=0.01", "v1-models"},
	} {
		rates, err := config.ParseParityRates(c.rates)
		if err != nil {
			t.Fatal(err)
		}
		err = validateParityRates(rates)
		if err == nil || !strings.Contains(err.Error(), `FEED_GO_SERVE_PARITY_ENDPOINT_RATES names "`+c.endpoint+`", which the serve-side parity sampler does not replay`) {
			t.Fatalf("%s: err %v, want the startup refusal naming %s", c.rates, err, c.endpoint)
		}
	}
	for _, v := range []string{"infinite=0.5", "infinite=0.5,remix-gallery-visibility=0.1", ""} {
		rates, err := config.ParseParityRates(v)
		if err != nil {
			t.Fatal(err)
		}
		if err := validateParityRates(rates); err != nil {
			t.Errorf("control %q: %v, want accepted", v, err)
		}
	}
}

// FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS at startup (withModelVersionsKeys): on, with a key, it is
// accepted and does nothing, since the route is not replayed: the sampler's key switch stays off and the
// secret is not taken. Startup still refuses it on without any key (config.ValidateModelVersionsParityKeys,
// unchanged). A nil sampler stays nil.
func TestModelVersionsKeysAreInertWhenNotReplayed(t *testing.T) {
	p := withModelVersionsKeys(&server.ServeParity{Rate: 1}, true, "a-test-secret")
	if p == nil || p.V1ModelVersionsKeys || p.KeyReplaySecret != "" {
		t.Fatalf("switch on with a key: %+v, want the sampler unchanged (keys off, no secret)", p)
	}
	if withModelVersionsKeys(nil, true, "a-test-secret") != nil {
		t.Fatal("a nil sampler gained a key switch")
	}
	if err := (config.V1Models{ModelVersionsParityKeys: true}).ValidateModelVersionsParityKeys("a-test-secret"); err != nil {
		t.Fatalf("switch on with a key: %v, want accepted at startup", err)
	}
	if err := (config.V1Models{ModelVersionsParityKeys: true}).ValidateModelVersionsParityKeys(""); err == nil {
		t.Fatal("switch on without a key: accepted, want the startup refusal (unchanged)")
	}
}
