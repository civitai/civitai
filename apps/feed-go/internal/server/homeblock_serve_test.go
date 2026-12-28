package server

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/homeblock"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// homeBlockFixture named name.
func homeBlockFixtureNamed(t *testing.T, name string) homeBlockFixture {
	t.Helper()
	for _, fx := range loadHomeBlockFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no home-block fixture %q", name)
	return homeBlockFixture{}
}

// checkHomeBlockHandedBack asserts the request was proxied to the Node app once, as itself, under reason: the
// answer is the upstream's (418 from the recorder), X-Feed-Go-Served: node, the reason counted once
// on the route, and nothing else counted served.
func checkHomeBlockHandedBack(t *testing.T, name string, reg *prometheus.Registry, w *httptest.ResponseRecorder, up *proxyRecorder, reason string) {
	t.Helper()
	if w.Code != http.StatusTeapot || up.calls != 1 {
		t.Errorf("%s: code %d, proxied %d; want the upstream's 418, proxied once", name, w.Code, up.calls)
	}
	if got := w.Header().Get(ServedByHeader); got != ServedByNode {
		t.Errorf("%s: %s = %q, want %q", name, ServedByHeader, got, ServedByNode)
	}
	if got := fallbackReasons(t, reg); !slices.Equal(got, []string{reason}) {
		t.Errorf("%s: fallback reasons %v, want [%s]", name, got, reason)
	}
	l := map[string]string{"feed_endpoint": EndpointHomeBlock, "mode": "serve", "reason": reason}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
		t.Errorf("%s: fallback%v = %v, want 1", name, l, v)
	}
}

// Off (the default), the route computes nothing and reads nothing: every request is the
// `home-block-off` fallback, proxied to the Node app as it came, like the other routes' `*-off`.
func TestHomeBlockOffHandsBack(t *testing.T) {
	if (&Server{}).ServeHomeBlock {
		t.Fatal("ServeHomeBlock is on in a zero Server")
	}
	fx := homeBlockFixtureNamed(t, "feed-green")
	reg := prometheus.NewRegistry()
	s, rdb, up := homeBlockServer(t, reg, fx)
	s.ServeHomeBlock = false
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, homeBlockRequest(fx.Request.Host, fx.Request.Input))
	checkHomeBlockHandedBack(t, "off", reg, w, up, "home-block-off")
	if db := s.HomeBlock.Replica.(*testkit.DB); len(db.Calls) != 0 || rdb.Calls != 0 {
		t.Errorf("off: %d replica queries, %d cache calls; want none", len(db.Calls), rdb.Calls)
	}
}

// On without its stores wired, every request is handed back (`home-block-unconfigured`).
func TestHomeBlockUnconfiguredHandsBack(t *testing.T) {
	fx := homeBlockFixtureNamed(t, "feed-green")
	reg := prometheus.NewRegistry()
	s, _, up := homeBlockServer(t, reg, fx)
	s.HomeBlock = nil
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, homeBlockRequest(fx.Request.Host, fx.Request.Input))
	checkHomeBlockHandedBack(t, "unconfigured", reg, w, up, "home-block-unconfigured")
}

// The request-level hand-backs of the route, each from the fixture's servable request with one thing
// changed, and each under its own reason; the unchanged request (the control) is served. A hand-back
// leaves the cache as it was.
func TestHomeBlockRouteHandsBack(t *testing.T) {
	fx := homeBlockFixtureNamed(t, "feed-green")
	input := fx.Request.Input
	cases := []struct {
		name   string
		mutate func(r *http.Request)
		reason string // "" = served
	}{
		{"control: the fixture's request", func(*http.Request) {}, ""},
		{"a POST", func(r *http.Request) { r.Method = http.MethodPost }, "method"},
		{"a batch", func(r *http.Request) {
			r.URL.RawQuery = "batch=1&input=" + url.QueryEscape(`{"0":`+input+`}`)
		}, "input-envelope"},
		{"no input", func(r *http.Request) { r.URL.RawQuery = "" }, "input-envelope"},
		{"an id that is a fraction", func(r *http.Request) {
			r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":{"id":101.5}}`)
		}, "home-block-id"},
		{"no id", func(r *http.Request) { r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":{}}`) }, "home-block-no-id"},
		{"a domain outside the enum", func(r *http.Request) {
			r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":{"id":101,"domain":"purple"}}`)
		}, "input-invalid"},
		{"a key the schema strips", func(r *http.Request) {
			r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":{"id":101,"limit":2}}`)
		}, "input-unknown-key"},
		{"a host with a port", func(r *http.Request) { r.Host = fx.Request.Host + ":443" }, "home-block-host-port"},
		{"an API key (none configured here)", func(r *http.Request) { r.Header.Set("Authorization", "Bearer abc") }, "bearer-token"},
		{"the verified-crawler header", func(r *http.Request) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, rdb, up := homeBlockServer(t, reg, fx)
		before := homeBlockCacheState(rdb)
		r := homeBlockRequest(fx.Request.Host, input)
		c.mutate(r)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.Body {
				t.Errorf("%s: code %d, proxied %d, reasons %v; want Node's answer served here", c.name, w.Code, up.calls, fallbackReasons(t, reg))
			}
			continue
		}
		checkHomeBlockHandedBack(t, c.name, reg, w, up, c.reason)
		if after := homeBlockCacheState(rdb); after != before {
			t.Errorf("%s: the cache changed", c.name)
		}
	}
}

// FEED_GO_HOME_BLOCK_SERVE_COSMETIC_SHOP off (the zero Deps), a CosmeticShop block is handed back as
// before (`home-block-cosmetic-shop`) even with its entry present, reading no entry.
func TestHomeBlockCosmeticShopOffHandsBack(t *testing.T) {
	if (&homeblock.Deps{}).ServeCosmeticShop {
		t.Fatal("ServeCosmeticShop is on in a zero Deps")
	}
	for _, name := range []string{"cosmetic-shop-empty-green", "cosmetic-shop-section-red"} {
		fx := homeBlockFixtureNamed(t, name)
		reg := prometheus.NewRegistry()
		s, rdb, up := homeBlockServer(t, reg, fx)
		s.HomeBlock.ServeCosmeticShop = false
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, homeBlockRequest(fx.Request.Host, fx.Request.Input))
		checkHomeBlockHandedBack(t, name, reg, w, up, "home-block-cosmetic-shop")
		if rdb.Calls != 0 {
			t.Errorf("%s: %d cache calls; want none", name, rdb.Calls)
		}
	}
}

// With the switch on, the served section fixture's block marked `random` rotates in Node
// (getHomeBlockById), so it is handed back under its own reason; the unchanged fixture is served.
func TestHomeBlockRotatingCosmeticShopHandsBack(t *testing.T) {
	fx := homeBlockFixtureNamed(t, "cosmetic-shop-section-red")
	const plain, rotating = `"maxItems": 8}`, `"random": true, "maxItems": 8}`
	if strings.Count(fx.DB.HomeBlock.Metadata, plain) != 1 {
		t.Fatalf("the fixture's metadata %s has no %s to mark random", fx.DB.HomeBlock.Metadata, plain)
	}
	fx.DB.HomeBlock.Metadata = strings.Replace(fx.DB.HomeBlock.Metadata, plain, rotating, 1)
	reg := prometheus.NewRegistry()
	s, rdb, up := homeBlockServer(t, reg, fx)
	before := homeBlockCacheState(rdb)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, homeBlockRequest(fx.Request.Host, fx.Request.Input))
	checkHomeBlockHandedBack(t, "rotating", reg, w, up, "home-block-cosmetic-shop-rotation")
	if after := homeBlockCacheState(rdb); after != before {
		t.Errorf("rotating: the cache changed")
	}
}
