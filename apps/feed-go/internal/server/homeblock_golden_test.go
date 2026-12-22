package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/homeblock"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// homeBlockGoldenDir holds Node's answers to homeBlock.getHomeBlock on the shared-cache hit, written
// by testdata/golden/gen-home-block.mjs through the real msgpackr, superjson, tRPC response writer,
// input schema, host mapping and cache-header builder.
const homeBlockGoldenDir = "../../testdata/golden/home-block"

type homeBlockFixture struct {
	Name string `json:"name"`
	// Now is the instant the request runs at ("" = any): a clone's system-metadata entry is read
	// against it.
	Now     string `json:"now"`
	Request struct {
		Host  string `json:"host"`
		Input string `json:"input"`
	} `json:"request"`
	DB struct {
		HomeBlock struct {
			ID       int    `json:"id"`
			Metadata string `json:"metadata"`
			Type     string `json:"type"`
			UserID   int    `json:"userId"`
			SourceID *int   `json:"sourceId"`
		} `json:"homeBlock"`
	} `json:"db"`
	Redis struct {
		Key    string `json:"key"`
		Packed string `json:"packed"`
	} `json:"redis"`
	// SystemRedis is getSystemBlockMetadata's entry, on a clone's fixture only.
	SystemRedis *struct {
		Key    string `json:"key"`
		Packed string `json:"packed"`
	} `json:"systemRedis"`
	Expect struct {
		Status  int               `json:"status"`
		Headers map[string]string `json:"headers"`
		Body    string            `json:"body"`
	} `json:"expect"`
}

// homeBlockHosts is hosts.json's env read as config.Load reads SERVER_DOMAIN_<COLOR> and its _ALIASES.
func homeBlockHosts(t *testing.T) (browsing.HostColors, map[string]string) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(homeBlockGoldenDir, "hosts.json"))
	if err != nil {
		t.Fatal(err)
	}
	var tab struct {
		Env map[string]string `json:"env"`
	}
	if err := json.Unmarshal(b, &tab); err != nil {
		t.Fatal(err)
	}
	hosts, primaries := browsing.HostColors{}, map[string]string{}
	for _, color := range []string{"green", "blue", "red"} {
		up := strings.ToUpper(color)
		var list []string
		if h := tab.Env["SERVER_DOMAIN_"+up]; h != "" {
			list = append(list, h)
			primaries[color] = strings.ToLower(h)
		}
		for _, a := range strings.Split(tab.Env["SERVER_DOMAIN_"+up+"_ALIASES"], ",") {
			if a = strings.TrimSpace(a); a != "" {
				list = append(list, a)
			}
		}
		hosts[color] = list
	}
	return hosts, primaries
}

func loadHomeBlockFixtures(t *testing.T) []homeBlockFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(homeBlockGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	var out []homeBlockFixture
	for _, p := range paths {
		if filepath.Base(p) == "hosts.json" {
			continue
		}
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx homeBlockFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures (an empty directory would compare nothing), clones
	// among them, and inputs carrying the `authed: true` a signed-in browser's tRPC client adds
	// (authedCacheBypassLink), a clone's among them, and CosmeticShop blocks (served with the
	// switch on).
	clones, authed, authedClones, shops := 0, 0, 0, 0
	for _, fx := range out {
		if fx.DB.HomeBlock.Type == "CosmeticShop" {
			shops++
		}
		clone := fx.SystemRedis != nil && fx.DB.HomeBlock.SourceID != nil
		if clone {
			clones++
		}
		if strings.Contains(fx.Request.Input, `"authed":true`) {
			authed++
			if clone {
				authedClones++
			}
		}
	}
	if len(out) < 12 || clones < 3 || authed < 2 || authedClones < 1 || shops < 3 {
		t.Fatalf("%d home-block fixtures, %d clones, %d authed (%d clones), %d CosmeticShop; want at least 12, 3, 2 (1), 3",
			len(out), clones, authed, authedClones, shops)
	}
	return out
}

// homeBlockServer is a server with the route on, over a replica holding the fixture's row and a cache
// holding its one entry, proxying anything it hands back to up.
func homeBlockServer(t *testing.T, reg *prometheus.Registry, fx homeBlockFixture) (*Server, *testkit.Redis, *proxyRecorder) {
	t.Helper()
	row := fx.DB.HomeBlock
	db := &testkit.DB{Routes: []testkit.Route{{
		Match: `FROM "HomeBlock"`,
		Rows: func(args []any) (*testkit.Rows, error) {
			out := testkit.NewRows([]string{"id", "metadata", "type", "userId", "sourceId"})
			if id, ok := args[0].(int); ok && id == row.ID {
				var src any
				if row.SourceID != nil {
					src = *row.SourceID
				}
				out.Data = append(out.Data, []any{row.ID, row.Metadata, row.Type, row.UserID, src})
			}
			return out, nil
		},
	}}}
	packed, err := base64.StdEncoding.DecodeString(fx.Redis.Packed)
	if err != nil {
		t.Fatal(err)
	}
	rdb := testkit.NewRedis()
	rdb.SetString(fx.Redis.Key, packed)
	if fx.SystemRedis != nil {
		sys, err := base64.StdEncoding.DecodeString(fx.SystemRedis.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(fx.SystemRedis.Key, sys)
	}
	now := time.Now
	if fx.Now != "" {
		at, err := time.Parse(time.RFC3339Nano, fx.Now)
		if err != nil {
			t.Fatal(err)
		}
		now = func() time.Time { return at }
	}
	hosts, primaries := homeBlockHosts(t)
	up := &proxyRecorder{}
	s := &Server{
		Metrics:        NewMetrics(reg),
		Log:            quietLog(),
		AllowedOrigins: allowed,
		Fallback:       up,
		Resolver:       &auth.Resolver{},
		Hosts:          hosts,
		HostPrimaries:  primaries,
		ServeHomeBlock: true,
		HomeBlock:      &homeblock.Deps{Replica: db, Cache: rdb, Now: now, ServeCosmeticShop: true},
	}
	return s, rdb, up
}

// homeBlockRequest is a browser's GET of the procedure with input on host (an allowed Origin, as the
// web client sends).
func homeBlockRequest(host, input string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureHomeBlock+"?input="+url.QueryEscape(input), nil)
	r.Host = host
	r.Header.Set("Origin", "https://site.example")
	return r
}

// On the shared-cache hit, the public route answers what Node answers, byte for byte: the body (the
// cached block with the row's identity and metadata laid over it, every Date in the items annotated)
// and every header Node's answer carries (edgeCacheIt's public 60 s Cache-Control, tRPC's Vary, the
// Content-Type), and no other header but feed-go's own X-Feed-Go-Served. Nothing is proxied and the
// cache is not written.
func TestHomeBlockGolden(t *testing.T) {
	for _, fx := range loadHomeBlockFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb, up := homeBlockServer(t, reg, fx)
			before := homeBlockCacheState(rdb)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, homeBlockRequest(fx.Request.Host, fx.Request.Input))
			if w.Code != fx.Expect.Status {
				t.Fatalf("status %d (served by %q, reason %q), want Node's %d", w.Code, w.Header().Get(ServedByHeader),
					fallbackReasons(t, reg), fx.Expect.Status)
			}
			body, _ := io.ReadAll(w.Body)
			if string(body) != fx.Expect.Body {
				t.Errorf("body:\n got %s\nwant %s", body, fx.Expect.Body)
			}
			got := map[string]string{}
			for k, v := range w.Header() {
				k = strings.ToLower(k)
				if k == strings.ToLower(ServedByHeader) || k == strings.ToLower(VersionHeader) {
					continue
				}
				got[k] = strings.Join(v, ", ")
			}
			for k, v := range fx.Expect.Headers {
				if got[k] != v {
					t.Errorf("header %s = %q, want Node's %q", k, got[k], v)
				}
			}
			for k := range got {
				if _, ok := fx.Expect.Headers[k]; !ok {
					t.Errorf("header %s = %q, which Node's answer does not carry", k, got[k])
				}
			}
			if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
				t.Errorf("served by %q, proxied %d times; want go and 0", w.Header().Get(ServedByHeader), up.calls)
			}
			if after := homeBlockCacheState(rdb); after != before {
				t.Errorf("the cache changed:\n before %s\n after  %s", before, after)
			}
			l := map[string]string{"feed_endpoint": EndpointHomeBlock, "mode": "serve", "outcome": "served"}
			if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
				t.Errorf("requests%v = %v, want 1", l, v)
			}
		})
	}
}

// homeBlockCacheState is every key the fake cache holds and its value.
func homeBlockCacheState(r *testkit.Redis) string {
	keys := r.AllKeys()
	slices.Sort(keys)
	var b strings.Builder
	for _, k := range keys {
		v, _ := r.String(k)
		b.WriteString(k + "=" + strconv.Quote(string(v)) + ";")
	}
	return b.String()
}

// fallbackReasons is every feed_go_fallback_total{feed_endpoint="home-block"} reason counted above 0.
func fallbackReasons(t *testing.T, reg *prometheus.Registry) []string {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, mf := range mfs {
		if mf.GetName() != "feed_go_fallback_total" {
			continue
		}
		for _, m := range mf.GetMetric() {
			if m.GetCounter().GetValue() == 0 {
				continue
			}
			l := map[string]string{}
			for _, lp := range m.GetLabel() {
				l[lp.GetName()] = lp.GetValue()
			}
			if l["feed_endpoint"] == EndpointHomeBlock {
				out = append(out, l["reason"])
			}
		}
	}
	return out
}
