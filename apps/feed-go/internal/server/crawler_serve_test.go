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
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// googlebotAddr is in a googlebot range of apipolicy.json (34.22.85.0/27); outsideAddr is in none.
const (
	googlebotAddr = "34.22.85.1"
	outsideAddr   = "34.22.85.32"
)

// The three tRPC feed routes with FEED_GO_SERVE_CRAWLERS off hand every crawler user agent to the app
// (`crawler-user-agent`); on, they decide the verified-crawler header as the app's policy does and
// compute: a crawler in its published range is a verified crawler (verifiedCrawler true inside the
// computation), one outside it or a browser's spoofed header none, a crawler request only the app
// reads exactly is `crawler-unreadable`, and a blocked region is still `region-blocked` first.
func TestServeCrawlersSwitch(t *testing.T) {
	type route struct {
		name  string
		path  string
		serve func(*Server, http.ResponseWriter, *http.Request)
		wire  func(*Server, func(context.Context, *http.Request) (*computed, error))
	}
	routes := []route{
		{EndpointAsPosts, "/api/trpc/" + Procedure, (*Server).ServeHTTP,
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) { s.computeFn = fn }},
		{EndpointInfinite, "/api/trpc/" + ProcedureInfinite, (*Server).ServeInfiniteHTTP,
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) {
				s.ServeInfinite, s.computeInfiniteFn = true, fn
			}},
		{EndpointModelGetAll, "/api/trpc/" + ProcedureModelGetAll, (*Server).ServeModelGetAllHTTP,
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) {
				s.ServeModelGetAll, s.computeModelsFn = true, fn
			}},
	}
	cases := []struct {
		name    string
		on      bool
		headers map[string]string
		// reason is the hand-back ("" = computed here); crawler is verifiedCrawler inside the computation.
		reason  string
		crawler bool
	}{
		{"off: a crawler in its range is handed back", false, map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": googlebotAddr}, "crawler-user-agent", false},
		{"off: a browser is computed (control)", false, map[string]string{"User-Agent": browserUA, "Cf-Connecting-Ip": googlebotAddr}, "", false},
		{"on: a crawler in its range is a verified crawler", true, map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": googlebotAddr}, "", true},
		{"on: a crawler outside its range is none", true, map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": outsideAddr}, "", false},
		{"on: a browser's spoofed header is none", true, map[string]string{"User-Agent": browserUA, "Cf-Connecting-Ip": googlebotAddr, verifiedBotHeader: "googlebot"}, "", false},
		{"on: an address only the app reads", true, map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": "0x22.22.85.1"}, "crawler-unreadable", false},
		{"on: a blocked region first", true, map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": googlebotAddr, "cf-ipcountry": "GB"}, "region-blocked", false},
	}
	for _, rt := range routes {
		for _, c := range cases {
			reg := prometheus.NewRegistry()
			fb := &proxyRecorder{}
			calls, sawCrawler := 0, false
			s := serveServer(reg, nil, fb)
			rt.wire(s, func(ctx context.Context, r *http.Request) (*computed, error) {
				calls++
				sawCrawler = verifiedCrawler(r)
				return served(nil)(ctx, r)
			})
			s.ServeCrawlers = c.on
			s.RegionBlockRules = blockRules(t)
			r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, rt.path+"?input=%7B%7D", nil)
			r.Header.Set("Origin", "https://site.example")
			for k, v := range c.headers {
				r.Header.Set(k, v)
			}
			rt.serve(s, httptest.NewRecorder(), r)
			if c.reason != "" {
				if fb.calls != 1 || calls != 0 || fallbackCount(t, reg, c.reason) != 1 {
					t.Errorf("%s, %s: proxied=%d computed=%d %s=%v, want 1, 0, 1", rt.name, c.name, fb.calls, calls, c.reason, fallbackCount(t, reg, c.reason))
				}
				continue
			}
			if fb.calls != 0 || calls != 1 || sawCrawler != c.crawler {
				t.Errorf("%s, %s: proxied=%d computed=%d crawler=%v, want 0, 1, %v", rt.name, c.name, fb.calls, calls, sawCrawler, c.crawler)
			}
		}
	}
}

// image.getImagesAsPostsInfinite with FEED_GO_SERVE_CRAWLERS on computes a verified crawler as the
// app does: signed in for the cap where NSFW is viewable (requestDomainBrowsingLevelCap: all five
// levels on the NSFW host, PG on the SFW host or from a restricted region), never a viewer (no
// viewerId), never edge-cached (createContext). A crawler decided on the public route and one on a
// Node sample (the app's header) alike; a header the app does not name, or a public request's spoofed
// header, is a signed-out visitor. Off, a request carrying the header is `verified-bot`.
func TestComputeAsPostsVerifiedCrawler(t *testing.T) {
	f := newComputeFixture(t)
	f.s.ServeCrawlers = true
	sampled := func(hdr map[string]string) *http.Request {
		r, err := SyntheticRequest(context.Background(), ShadowRequest{Input: computeInput, Headers: hdr})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	publicAsking := func(input, host string, hdr map[string]string) *http.Request {
		r, err := f.s.trpcRequestPolicy(computeRequest(host, input, hdr))
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	public := func(host string, hdr map[string]string) *http.Request {
		r, err := f.s.trpcRequestPolicy(computeRequest(host, computeInput, hdr))
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	const (
		all = "levels=1%2C2%2C4%2C8%2C16&excludePoi=1&sort=newest&limit=20"
		pg  = "levels=1&excludePoi=1&sort=newest&limit=20"
		// Where mature content is not viewable the gallery serves Newest as Most Reactions.
		pgSfw  = "levels=1&excludePoi=1&sort=reactions&limit=20"
		viewer = "levels=1%2C2%2C4%2C8%2C16&excludePoi=1&viewerId=42&sort=newest&limit=20"
	)
	for _, c := range []struct {
		name, query, class string
		r                  *http.Request
	}{
		{"public: a crawler on the NSFW host", all, "crawler", public("red.example", map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": googlebotAddr})},
		{"public: a crawler on the SFW host", pgSfw, "crawler", public("green.example", map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": googlebotAddr})},
		{"public: a crawler outside its range", pg, "anon", public("red.example", map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": outsideAddr})},
		{"public: a browser's spoofed header", pg, "anon", public("red.example", map[string]string{"User-Agent": browserUA, verifiedBotHeader: "googlebot"})},
		{"sample: bingbot on the NSFW host", all, "crawler", sampled(map[string]string{"host": "red.example", verifiedBotHeader: "bingbot"})},
		{"sample: a crawler from a restricted region", pgSfw, "crawler", sampled(map[string]string{"host": "red.example", verifiedBotHeader: "googlebot", "cf-ipcountry": "GB"})},
		{"sample: a crawler with a session", viewer, "user", sampled(map[string]string{"host": "red.example", verifiedBotHeader: "googlebot", "cookie": "civ-token=" + f.token(t, 42)})},
		{"sample: a header the app does not name", pg, "anon", sampled(map[string]string{"host": "red.example", verifiedBotHeader: "1"})},
		// Most Reactions is served alike in every region: the one case here an edge cache may keep.
		{"public: a browser's spoofed header, Most Reactions", pgSfw, "anon", publicAsking(
			`{"json":{"browsingLevel":31,"sort":"Most Reactions","limit":10,"disablePoi":true}}`,
			"red.example", map[string]string{"User-Agent": browserUA, verifiedBotHeader: "googlebot"})},
	} {
		f.feed.queries = nil
		out, err := f.s.compute(context.Background(), c.r)
		if err != nil {
			t.Errorf("%s: %v (reason %q)", c.name, err, fallback.Reason(err))
			continue
		}
		if len(f.feed.queries) != 1 || f.feed.queries[0] != c.query {
			t.Errorf("%s: feed queries %q, want [%q]", c.name, f.feed.queries, c.query)
		}
		if out.viewerClass != c.class {
			t.Errorf("%s: viewer class %q, want %q", c.name, out.viewerClass, c.class)
		}
		// A crawler is never edge-cached, nor an anonymous Newest gallery on the NSFW host, which is served
		// by region (browsing.SortByRegion).
		if cacheable := c.class == "anon" && c.query == pgSfw; cacheable != (out.ttl != nil && *out.ttl == trpc.SignedOutTTL) {
			t.Errorf("%s: ttl %v, want edge-cacheable %v", c.name, out.ttl, cacheable)
		}
	}
	f.s.ServeCrawlers = false
	if _, err := f.s.compute(context.Background(), sampled(map[string]string{"host": "red.example", verifiedBotHeader: "googlebot"})); fallback.Reason(err) != "verified-bot" {
		t.Errorf("off: %v (%q), want verified-bot", err, fallback.Reason(err))
	}
}

// model.getAll with FEED_GO_SERVE_CRAWLERS on prepares a verified crawler with the app's cap
// (requestDomainBrowsingLevelCap: uncapped where NSFW is viewable, PG on the SFW host) and no viewer; a
// header the app does not name and a public request's spoofed one are signed-out visitors (PG). Off,
// TestModelGetAllVerifiedBotFallsBack pins the `verified-bot` hand-back.
func TestModelGetAllVerifiedCrawlerOn(t *testing.T) {
	ctx := auth.WithResolved(context.Background(), nil, nil)
	const input = `{"json":{"browsingLevel":31}}`
	s := &Server{Models: &modelfeed.Deps{}, Hosts: goldenHosts, HostPrimaries: goldenPrimaries, ServeCrawlers: true}
	sampled := func(host, bot string) *http.Request {
		r, err := SyntheticModelGetAllRequest(ctx, ShadowRequest{Input: input, Headers: map[string]string{"host": host, verifiedBotHeader: bot}})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	public := func(host string, hdr map[string]string) *http.Request {
		r, err := http.NewRequestWithContext(ctx, http.MethodGet, "/api/trpc/"+ProcedureModelGetAll+"?input="+url.QueryEscape(input), nil)
		if err != nil {
			t.Fatal(err)
		}
		r.Host = host
		for k, v := range hdr {
			r.Header.Set(k, v)
		}
		r, err = s.trpcRequestPolicy(r)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	for _, c := range []struct {
		name string
		r    *http.Request
		cap  int
	}{
		{"sample: googlebot on red", sampled("red.example.test", "googlebot"), 0},
		{"sample: bingbot on blue", sampled("blue.example.test", "bingbot"), 0},
		{"sample: googlebot on green", sampled("green.example.test", "googlebot"), browsing.PublicLevels},
		{"sample: a header the app does not name", sampled("red.example.test", "1"), browsing.PublicLevels},
		{"public: a crawler in its range on red", public("red.example.test", map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": googlebotAddr}), 0},
		{"public: a browser's spoofed header on red", public("red.example.test", map[string]string{"User-Agent": browserUA, verifiedBotHeader: "googlebot"}), browsing.PublicLevels},
	} {
		mreq, user, err := s.prepareModelGetAllViewer(ctx, c.r)
		if err != nil || user != nil || mreq.Viewer != nil || mreq.Cap != c.cap {
			t.Errorf("%s: err %v (%q) user %v viewer %v cap %d, want prepared, no viewer, cap %d", c.name, err, fallback.Reason(err), user, mreq.Viewer, mreq.Cap, c.cap)
		}
	}
}

// A verified crawler on the SFW host has the signed-out cap (requestDomainBrowsingLevelCap), so the
// app's answer for it is a signed-out visitor's body; only the cache policy differs (createContext:
// never edge-cached). Every signed-out served golden fixture on the SFW host of both routes, sent as a
// Node sample carrying the app's verified-crawler header, must give Node's recorded body, no cache
// TTL and the crawler class with FEED_GO_SERVE_CRAWLERS on.
func TestGoldenVerifiedCrawlerOnSFWHost(t *testing.T) {
	type golden struct {
		dir, procedure string
		min            int
		compute        func(*Server, context.Context, *http.Request) (*computed, error)
		setup          func(testing.TB, *goldenFixture) *goldenEnv
	}
	for _, g := range []golden{
		{"model-getall", ProcedureModelGetAll, goldenMinModels, (*Server).computeModelGetAll, goldenSetupModels},
		{"as-posts", Procedure, goldenMinAsPosts, (*Server).compute, goldenSetup},
	} {
		ran := 0
		for _, path := range goldenFiles(t, g.dir, g.min) {
			fx := goldenLoad(t, path)
			if fx.Request.Session != nil || fx.Expect.Fallback != "" || fx.Request.Headers["host"] != "green.example.test" {
				continue
			}
			ran++
			t.Run(g.dir+"/"+fx.Name, func(t *testing.T) {
				// On only: the harness holds a served fixture to every read Node made, which a hand-back
				// never makes; the off hand-back is TestModelGetAllVerifiedBotFallsBack's and
				// TestComputeAsPostsVerifiedCrawler's.
				env := g.setup(t, fx)
				env.server.ServeCrawlers = true
				headers := map[string]string{verifiedBotHeader: "googlebot"}
				for k, v := range env.headers {
					headers[k] = v
				}
				ctx := context.Background()
				var r *http.Request
				var err error
				if g.procedure == ProcedureModelGetAll {
					r, err = SyntheticModelGetAllRequest(ctx, ShadowRequest{Input: fx.Request.Input, Headers: headers})
				} else {
					r, err = SyntheticRequest(ctx, ShadowRequest{Input: fx.Request.Input, Headers: headers})
				}
				if err != nil {
					t.Fatal(err)
				}
				c, err := g.compute(env.server, ctx, r)
				if err != nil {
					t.Fatalf("%v (%q)", err, fallback.Reason(err))
				}
				rep, err := shadow.Compare(c.payload, fx.Expect.Envelope)
				if err != nil {
					t.Fatalf("compare: %v", err)
				}
				goldenReport(t, rep, c.payload)
				if c.ttl != nil || c.viewerClass != FeedViewerCrawler {
					t.Errorf("ttl %v class %q, want none and %q", c.ttl, c.viewerClass, FeedViewerCrawler)
				}
			})
		}
		// Positive control: the filter selected fixtures to run (13 model-getall, 21 as-posts today).
		if ran < 5 {
			t.Errorf("%s: %d signed-out SFW-host fixtures ran, want at least 5", g.dir, ran)
		}
	}
}

// A crawler request served with FEED_GO_SERVE_CRAWLERS on is captured for the eval corpus as the app's
// route sees it after its policy: the decided crawler's header set and the crawler class (T2 and T3),
// and a browser's spoofed header removed (a signed-out visitor). The serve-parity replay itself still
// sends the request to Node as it came, so Node decides the header again. Driven on image.getInfinite,
// the FEED_GO_SERVE_CRAWLERS route still replayed: image.getImagesAsPostsInfinite's and model.getAll's
// Node implementations are deleted, so neither is replayed.
func TestEvalCaptureServedCrawler(t *testing.T) {
	signedOut := func(ctx context.Context, r *http.Request) (*computed, error) {
		if _, err := (&auth.Resolver{}).Resolve(auth.WithResolved(ctx, nil, nil), r); err != nil {
			return nil, err
		}
		return &computed{payload: []byte(servedPayload)}, nil
	}
	for _, c := range []struct {
		name, ua, sent, recorded, class string
	}{
		{"a crawler in its range", crawlerUA, "", "googlebot", FeedViewerCrawler},
		{"a browser's spoofed header", browserUA, "googlebot", "", FeedViewerAnon},
	} {
		reg := prometheus.NewRegistry()
		node := nodeAnswering(`{"json":{"items":[]}}`)
		rec := &fakeRecorder{}
		s, _ := paritySrv(reg, signedOut, node)
		s.ServeCrawlers = true
		s.ServeInfinite, s.computeInfiniteFn = true, signedOut
		s.EvalCapture = &EvalCapture{Recorder: rec, ServeRate: 1, Queue: make(chan struct{}, 4), Random: func() float64 { return 0 }}
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+ProcedureInfinite+"?input=%7B%7D", nil)
		r.Header.Set("Origin", "https://site.example")
		r.Header.Set("User-Agent", c.ua)
		r.Header.Set("Cf-Connecting-Ip", googlebotAddr)
		if c.sent != "" {
			r.Header.Set(verifiedBotHeader, c.sent)
		}
		s.ServeInfiniteHTTP(httptest.NewRecorder(), r)
		s.shadows.Wait()
		got := rec.got()
		if len(got) != 2 {
			t.Fatalf("%s: %d captures, want 2 (serve and serve-parity)", c.name, len(got))
		}
		for _, g := range got {
			if g.Request.Headers["X-Civitai-Verified-Bot"] != c.recorded || g.Viewer.Class != c.class || !g.ViewerKnown {
				t.Errorf("%s, %s: recorded header %q class %q known %v, want %q %q", c.name, g.Source,
					g.Request.Headers["X-Civitai-Verified-Bot"], g.Viewer.Class, g.ViewerKnown, c.recorded, c.class)
			}
		}
		if len(node.headers) != 1 || node.headers[0].Get(verifiedBotHeader) != c.sent || node.headers[0].Get("Cf-Connecting-Ip") != googlebotAddr {
			t.Errorf("%s: the replay to Node sent %v, want the request's own headers", c.name, node.headers)
		}
	}
}
