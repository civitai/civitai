package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/devalue"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// assocServeServer is a server with the public model.getAssociatedResourcesCardData route mounted:
// every hand-back proxied to up, the compute replaced by compute.
func assocServeServer(reg *prometheus.Registry, on bool, compute func(context.Context, *http.Request) (*computed, error)) (*Server, *proxyRecorder) {
	up := &proxyRecorder{}
	return &Server{
		Metrics:             NewMetrics(reg),
		Log:                 quietLog(),
		AllowedOrigins:      allowed,
		Fallback:            up,
		Resolver:            &auth.Resolver{},
		ServeAssociated:     on,
		computeAssociatedFn: compute,
	}, up
}

// assocPublicRequest is a browser's GET of the public route with assocInput (an allowed Origin).
func assocPublicRequest() *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureAssociated+"?input="+url.QueryEscape(assocInput), nil)
	r.Header.Set("Origin", "https://site.example")
	return r
}

// Off (the default), every request on the public route is the `model-associated-off` fallback: proxied
// as it came, nothing computed. On, the compute's answer is written here (ServedByGo) and nothing is
// proxied.
func TestAssociatedPublicRouteSwitch(t *testing.T) {
	computes := 0
	compute := func(context.Context, *http.Request) (*computed, error) {
		computes++
		return &computed{payload: []byte(`{"json":[{"id":5001}]}`)}, nil
	}
	reg := prometheus.NewRegistry()
	s, up := assocServeServer(reg, false, compute)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, assocPublicRequest())
	if up.calls != 1 || computes != 0 || w.Header().Get(ServedByHeader) != ServedByNode {
		t.Fatalf("off: proxied %d, computed %d, served by %q; want 1, 0, node", up.calls, computes, w.Header().Get(ServedByHeader))
	}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": EndpointAssociated, "mode": "serve", "reason": "model-associated-off"}); v != 1 {
		t.Fatalf("off: fallback model-associated-off = %v, want 1", v)
	}

	reg = prometheus.NewRegistry()
	s, up = assocServeServer(reg, true, compute)
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, assocPublicRequest())
	body, _ := io.ReadAll(w.Body)
	if w.Code != http.StatusOK || up.calls != 0 || computes != 1 || w.Header().Get(ServedByHeader) != ServedByGo {
		t.Fatalf("on: status %d, proxied %d, computed %d, served by %q; want 200, 0, 1, go",
			w.Code, up.calls, computes, w.Header().Get(ServedByHeader))
	}
	if want := `{"result":{"data":{"json":[{"id":5001}]}}}`; string(body) != want {
		t.Fatalf("on: body %s, want %s", body, want)
	}
	if v, _ := metricValue(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": EndpointAssociated, "mode": "serve", "outcome": "served"}); v != 1 {
		t.Fatalf("on: requests served = %v, want 1", v)
	}
}

// The viewers the compute hands back before reading anything: a verified crawler (the header, or the
// public route's own crawler decision) and an API key's user.
func TestComputeAssociatedViewerHandBacks(t *testing.T) {
	db := &testkit.DB{} // no route: any read fails the case
	s := &Server{Associated: &modelfeed.AssocDeps{Deps: &modelfeed.Deps{DB: db}}, Resolver: &auth.Resolver{}}
	for _, c := range []struct {
		name   string
		ctx    context.Context
		user   *auth.SessionUser
		reason string
	}{
		{"API key", context.Background(), &auth.SessionUser{ID: 7, APIKey: true}, ReasonAssociatedAPIKey},
		{"verified crawler decided here", withCrawlerDecision(context.Background(), "googlebot"), nil, "verified-bot"},
	} {
		r := assocPublicRequest()
		r = r.WithContext(auth.WithResolved(c.ctx, c.user, nil))
		_, err := s.computeAssociated(r.Context(), r)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", c.name, got, err, c.reason)
		}
	}
	if len(db.Calls) != 0 {
		t.Errorf("a hand-back read the database: %v", db.Calls)
	}
}

// A signed-in answer to a web client that reads devalue is written as devalue on the public route; a
// signed-out one stays superjson (it carries the public TTL, and devalue is never edge-cached).
func TestComputeAssociatedDevalue(t *testing.T) {
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "Model" WHERE "id" = $1`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"poi", "userId"}, []any{false, 1001}), nil
		}},
		{Match: `FROM "ModelAssociations"`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"toModelId", "toArticleId"}), nil
		}},
	}}
	s := &Server{Associated: &modelfeed.AssocDeps{Deps: &modelfeed.Deps{DB: db}, Promotions: feed.PromotionsOff}, Resolver: &auth.Resolver{}}
	want, err := devalue.Payload([]any{})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name    string
		user    *auth.SessionUser
		devalue bool
		payload string
	}{
		{"signed in", &auth.SessionUser{ID: 1003}, true, string(want)},
		{"signed out", nil, false, `{"json":[]}`},
	} {
		r := assocPublicRequest()
		ctx := auth.WithResolved(trpc.WithDevalueWrite(context.Background()), c.user, nil)
		out, err := s.computeAssociated(ctx, r.WithContext(ctx))
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if out.devalue != c.devalue || string(out.payload) != c.payload {
			t.Errorf("%s: devalue=%v payload %s; want %v %s", c.name, out.devalue, out.payload, c.devalue, c.payload)
		}
		out.release()
	}
}

// greenHost is ctx.features.isGreen: the whole Host header among the green hosts.
func TestGreenHost(t *testing.T) {
	hosts := browsing.HostColors{"green": {"civitai.example"}, "blue": {"blue.example"}, "red": {"red.example"}}
	for host, want := range map[string]bool{
		"civitai.example":      true,
		"CIVITAI.example":      true,
		"civitai.example:3000": false, // Node compares the host with its port
		"blue.example":         false,
		"red.example":          false,
		"elsewhere.example":    false,
		"":                     true, // hasFeature: no host matches every server
	} {
		if got := greenHost(host, hosts); got != want {
			t.Errorf("greenHost(%q) = %v, want %v", host, got, want)
		}
	}
}

// recordingFlag is a UserFlagReader answering on (or err), recording what it was asked.
type recordingFlag struct {
	on      bool
	err     error
	entity  string
	evalCtx map[string]string
	reads   int
}

func (f *recordingFlag) Enabled(_ context.Context, entity string, evalCtx map[string]string) (bool, error) {
	f.reads++
	f.entity, f.evalCtx = entity, evalCtx
	return f.on, f.err
}

// The `wildcards` flag is read as Node's hasFeature reads it: the user's id and buildFliptContext(user,
// host) signed in, `anonymous` and the anonymous context signed out, each with the host's domain; only
// when asked (a shown Wildcards card), and not at all without a reader.
func TestWildcardsFlagTargeting(t *testing.T) {
	flag := &recordingFlag{on: true}
	s := &Server{WildcardsReader: flag, Hosts: browsing.HostColors{"green": {"civitai.example"}}, FliptDeploymentID: "dep"}
	read := s.wildcardsFlag("civitai.example", nil)
	if flag.reads != 0 {
		t.Fatal("the flag was read before a Wildcards card asked")
	}
	if on, err := read(context.Background()); !on || err != nil {
		t.Fatalf("anon: %v %v", on, err)
	}
	if flag.entity != "anonymous" || !reflect.DeepEqual(flag.evalCtx, map[string]string{"isLoggedIn": "false", "deploymentId": "dep", "domain": "green"}) {
		t.Errorf("anon: entity %q ctx %v", flag.entity, flag.evalCtx)
	}
	tier := "gold"
	if _, err := s.wildcardsFlag("civitai.example", &auth.SessionUser{ID: 7, IsModerator: true, Tier: &tier})(context.Background()); err != nil {
		t.Fatal(err)
	}
	if flag.entity != "7" || flag.evalCtx["userId"] != "7" || flag.evalCtx["isModerator"] != "true" ||
		flag.evalCtx["tier"] != "gold" || flag.evalCtx["isLoggedIn"] != "true" || flag.evalCtx["domain"] != "green" {
		t.Errorf("user: entity %q ctx %v", flag.entity, flag.evalCtx)
	}
	// A host with no color: no domain property.
	if _, err := s.wildcardsFlag("elsewhere.example", nil)(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, has := flag.evalCtx["domain"]; has {
		t.Errorf("no color: ctx %v carries a domain", flag.evalCtx)
	}
	flag.err = errors.New("flipt down")
	if _, err := s.wildcardsFlag("civitai.example", nil)(context.Background()); err == nil {
		t.Error("a failed read was not returned")
	}
	if (&Server{}).wildcardsFlag("civitai.example", nil) != nil {
		t.Error("no reader: want nil (a Wildcards card is handed back)")
	}
}

// Signed-out first: with FEED_GO_SERVE_ASSOCIATED on alone, a public request that carries a session
// (signed in, banned, an API key's user) is the `model-associated-signed-in` hand-back, read nothing;
// with FEED_GO_SERVE_ASSOCIATED_SIGNED_IN on too it is computed as before. A signed-out request is
// computed either way. The shadow is never gated (TestComputeAssociatedDevalue computes a session).
func TestAssociatedSignedInGate(t *testing.T) {
	for _, c := range []struct {
		name     string
		user     *auth.SessionUser
		signedIn bool
		reason   string // "" = served
	}{
		{"signed out, base switch only", nil, false, ""},
		{"signed out, both switches", nil, true, ""},
		{"session, base switch only", &auth.SessionUser{ID: 1003}, false, ReasonAssociatedSignedIn},
		{"banned session, base switch only", &auth.SessionUser{ID: 1003, Banned: true}, false, ReasonAssociatedSignedIn},
		{"API key, base switch only", &auth.SessionUser{ID: 1003, APIKey: true}, false, ReasonAssociatedSignedIn},
		{"session, both switches", &auth.SessionUser{ID: 1003}, true, ""},
	} {
		db := &testkit.DB{Routes: []testkit.Route{
			{Match: `FROM "Model" WHERE "id" = $1`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows([]string{"poi", "userId"}, []any{false, 1001}), nil
			}},
			{Match: `FROM "ModelAssociations"`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows([]string{"toModelId", "toArticleId"}), nil
			}},
		}}
		reg := prometheus.NewRegistry()
		s, up := assocServeServer(reg, true, nil)
		s.ServeAssociatedSignedIn = c.signedIn
		s.Associated = &modelfeed.AssocDeps{Deps: &modelfeed.Deps{DB: db}, Promotions: feed.PromotionsOff}
		r := assocPublicRequest()
		r = r.WithContext(auth.WithResolved(r.Context(), c.user, nil))
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Errorf("%s: status %d, proxied %d, served by %q; want served here (reasons %v)", c.name, w.Code, up.calls,
					w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, EndpointAssociated))
			}
			continue
		}
		if up.calls != 1 || len(db.Calls) != 0 {
			t.Errorf("%s: proxied %d, statements %v; want 1 and none", c.name, up.calls, db.Calls)
		}
		l := map[string]string{"feed_endpoint": EndpointAssociated, "mode": "serve", "reason": c.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", c.name, l, v)
		}
	}
}
