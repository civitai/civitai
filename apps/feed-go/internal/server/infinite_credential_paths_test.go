package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
)

// FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS: image.getInfinite's paths that resolve an API key outside
// infiniteViewer decide a `bearer-scoped-key` as infiniteViewer does. The app's order on those paths
// (src/server/createContext.ts, src/server/trpc.ts, src/server/services/oauth/enforce-token-scope.ts):
//
//   - createContext: isBearerAuth (req.context.apiKeyId set, which getSessionFromBearerToken does only
//     for a key whose user it kept) makes any Origin acceptable, so a scoped or System key that stands
//     for a session passes isAcceptableOrigin; a key that stands for none (a banned user's, a
//     client-credentials or runner key, a download token, the orchestrator token) is held to the
//     origin: the 401;
//   - enforceTokenScope: TokenScope.Full passes, any other scope needs MediaRead or gets the 403;
//   - then the input validator (the no-input and sort 400s), then the handler with credentialViews.

// orchestratorTestToken is the orchestrator service token pathsServer configures.
const orchestratorTestToken = "orchestrator-test-token"

// infiniteForbiddenBody is enforceTokenScope's FORBIDDEN as the app's tRPC route writes it.
var infiniteForbiddenBody = trpcErrorBody(keyScopeMessage, -32003, "FORBIDDEN", 403, ProcedureInfinite)

// infiniteOriginBody is isAcceptableOrigin's UNAUTHORIZED as the app's tRPC route writes it.
var infiniteOriginBody = trpcErrorBody(originMessage, -32001, "UNAUTHORIZED", 401, ProcedureInfinite)

var infiniteRoute = malformedRoute{EndpointInfinite, ProcedureInfinite, func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeInfiniteHTTP(w, r) }}

// pathsCapture is what image.getInfinite's compute read: the viewer prepareInfiniteViewer built.
type pathsCapture struct {
	calls    int
	viewer   *feed.Viewer
	username string
	keyUser  *feed.Viewer
}

// pathsServer is malformedServer (TRPCAnswerMalformed on) with credentialResolver, the credential
// switch as cred and the paths switch as paths, and a compute that runs prepareInfiniteViewer and
// records the viewer it built.
func pathsServer(t *testing.T, reg *prometheus.Registry, cred, paths bool, up http.Handler) (*Server, *pathsCapture) {
	t.Helper()
	s := malformedServer(reg, true, up)
	s.Resolver = credentialResolver(t)
	s.Resolver.APIKeys.OrchestratorToken = orchestratorTestToken
	s.Music = &stubUserFlag{on: true}
	s.InfiniteServeCredential = cred
	s.InfiniteServeCredentialPaths = paths
	s.InfiniteAnswerInputSort = true
	got := &pathsCapture{}
	s.computeInfiniteFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		req, _, _, err := s.prepareInfiniteViewer(ctx, r)
		if err != nil {
			return nil, err
		}
		got.calls++
		got.viewer, got.username, got.keyUser = req.Viewer, req.ViewerUsername, req.KeyUser
		return &computed{payload: []byte(servedPayload)}, nil
	}
	return s, got
}

// pathsWant is one request's expected outcome: served (status 200, the viewer it was computed for),
// a fixed answer (status, body), handed back (status 418, reason) or the hand-back-off 503.
type pathsWant struct {
	status   int
	body     string
	reason   string
	viewer   *feed.Viewer
	username string
	keyUser  *feed.Viewer
}

func (w pathsWant) check(t *testing.T, name string, reg *prometheus.Registry, rec *httptest.ResponseRecorder, up *proxyRecorder, got *pathsCapture) {
	t.Helper()
	switch w.status {
	case http.StatusOK:
		if rec.Code != 200 || up.calls != 0 || got.calls != 1 {
			t.Fatalf("%s: code %d proxied %d computed %d, want 200, 0, 1", name, rec.Code, up.calls, got.calls)
		}
		if !reflect.DeepEqual(got.viewer, w.viewer) || got.username != w.username || !reflect.DeepEqual(got.keyUser, w.keyUser) {
			t.Fatalf("%s: viewer %+v %q, key user %+v; want %+v %q, %+v", name, got.viewer, got.username, got.keyUser,
				w.viewer, w.username, w.keyUser)
		}
	case http.StatusTeapot:
		checkHandedBack(t, name, reg, infiniteRoute, rec, up, w.reason)
		if got.calls != 0 {
			t.Fatalf("%s: computed %d, want 0", name, got.calls)
		}
	case http.StatusServiceUnavailable:
		if rec.Code != 503 || up.calls != 0 || got.calls != 0 {
			t.Fatalf("%s: code %d proxied %d computed %d, want 503, 0, 0", name, rec.Code, up.calls, got.calls)
		}
	default:
		checkFixed(t, name, reg, infiniteRoute, rec, up, w.status, w.body)
		if got.calls != 0 {
			t.Fatalf("%s: computed %d, want 0", name, got.calls)
		}
	}
}

func infiniteTarget(input string) string {
	if input == "" {
		return "/api/trpc/" + ProcedureInfinite
	}
	return "/api/trpc/" + ProcedureInfinite + "?input=" + url.QueryEscape(input)
}

// A key's answer on image.getInfinite from an Origin the app refuses unless the key resolves to a
// session (a foreign Origin, and none at all): with both switches on, every key is decided as
// infiniteViewer decides it on an allowed Origin. A key that stands for no session keeps the app's
// 401, a key the resolver does not decide keeps its own hand-back, whatever the switches. With the
// paths switch off, or the credential switch off, a scoped key is the `bearer-scoped-key` hand-back.
func TestInfiniteCredentialPathsOrigin(t *testing.T) {
	key42 := &feed.Viewer{ID: 42, IsModerator: false, CanSeeSongs: true}
	mod77 := &feed.Viewer{ID: 77, IsModerator: false, CanSeeSongs: true}
	full := pathsWant{status: 200, viewer: key42, username: "viewer-a"}
	// The one key keeping the moderator's rights: withModeratorRightsFor keeps them for a full-scope
	// personal key, and credentialViews gives it the owner's and moderator's views.
	modFull := pathsWant{status: 200, viewer: &feed.Viewer{ID: 77, IsModerator: true, CanSeeSongs: true}, username: "mod-b"}
	asKey := pathsWant{status: 200, keyUser: key42}
	forbidden := pathsWant{status: 403, body: infiniteForbiddenBody}
	refused := pathsWant{status: 401, body: infiniteOriginBody}
	scoped := pathsWant{status: 418, reason: "bearer-scoped-key"}
	for _, c := range []struct {
		name, auth       string
		on, off, credOff pathsWant // paths on; paths off; paths on with the credential switch off
	}{
		// Unchanged by either switch: the full-scope personal key, and every key that is no session.
		{"full-scope personal key", "Bearer k-full-user", full, full, full},
		{"moderator's full-scope personal key", "Bearer k-mod-full", modFull, modFull, modFull},
		{"banned user's key", "Bearer k-banned-models", refused, refused, refused},
		{"client-credentials key", "Bearer k-client-creds", refused, refused, refused},
		{"runner key", "Bearer k-runner", refused, refused, refused},
		{"download token", "Bearer github:secret", refused, refused, refused},
		{"orchestrator token", "Bearer " + orchestratorTestToken, refused, refused, refused},
		{"unknown key", "Bearer k-unknown", pathsWant{status: 418, reason: "bearer-key-cache-miss"},
			pathsWant{status: 418, reason: "bearer-key-cache-miss"}, pathsWant{status: 418, reason: "bearer-key-cache-miss"}},
		{"OAuth client key", "Bearer k-oauth", pathsWant{status: 418, reason: "bearer-key-uncacheable"},
			pathsWant{status: 418, reason: "bearer-key-uncacheable"}, pathsWant{status: 418, reason: "bearer-key-uncacheable"}},
		// Decided with the paths switch on.
		{"MediaRead alone", "Bearer k-media-read", asKey, scoped, scoped},
		{"ReadOnly preset", "Bearer k-read-only", asKey, scoped, scoped},
		{"System key holding Full", "Bearer k-system-full", asKey, scoped, scoped},
		{"Full plus AppBlocksSubmit", "Bearer k-full-plus", asKey, scoped, scoped},
		{"moderator, MediaRead", "Bearer k-mod-media", pathsWant{status: 200, keyUser: mod77}, scoped, scoped},
		{"ModelsRead alone", "Bearer k-models-read", forbidden, scoped, scoped},
		{"AIServicesRead alone", "Bearer k-ai-services", forbidden, scoped, scoped},
		{"read scopes without MediaRead", "Bearer k-read-no-media", forbidden, scoped, scoped},
		{"moderator, no MediaRead", "Bearer k-mod-models", forbidden, scoped, scoped},
	} {
		for _, origin := range []string{"https://elsewhere.example", ""} {
			for _, sw := range []struct {
				label       string
				cred, paths bool
				want        pathsWant
			}{
				{"paths on", true, true, c.on},
				{"paths off", true, false, c.off},
				{"credential off", false, true, c.credOff},
			} {
				name := c.name + " / origin " + origin + " / " + sw.label
				t.Run(name, func(t *testing.T) {
					reg := prometheus.NewRegistry()
					up := &proxyRecorder{}
					s, got := pathsServer(t, reg, sw.cred, sw.paths, up)
					headers := map[string]string{"Authorization": c.auth}
					if origin != "" {
						headers["Origin"] = origin
					}
					r := methodRequest(http.MethodGet, infiniteTarget(`{"json":{"limit":10}}`), nil, headers)
					w := httptest.NewRecorder()
					infiniteRoute.serve(s, w, r)
					sw.want.check(t, name, reg, w, up, got)
				})
			}
		}
	}
}

// The no-input and sort answers come after enforceTokenScope in the app: with both switches on, a
// scoped key without MediaRead gets the 403 there and any other key the input's 400, on an allowed
// Origin and a foreign one alike. With the paths switch off a scoped key keeps the path's own
// hand-back on an allowed Origin (`input-envelope`, `input-sort`) and `bearer-scoped-key` on a foreign
// one; a full-scope personal key is the 400 either way.
func TestInfiniteCredentialPathsNoInputAndSort(t *testing.T) {
	noInput := pathsWant{status: 400, body: trpcErrorBody(noInputMessage, -32600, "BAD_REQUEST", 400, ProcedureInfinite)}
	badSort := pathsWant{status: 400, body: trpcErrorBody(InputSortMessage, -32600, "BAD_REQUEST", 400, ProcedureInfinite)}
	forbidden := pathsWant{status: 403, body: infiniteForbiddenBody}
	for _, c := range []struct {
		name, input, origin, key string
		on, off                  pathsWant
	}{
		{"no input, ModelsRead", "", "https://site.example", "k-models-read", forbidden, pathsWant{status: 418, reason: "input-envelope"}},
		{"no input, moderator without MediaRead", "", "https://site.example", "k-mod-models", forbidden, pathsWant{status: 418, reason: "input-envelope"}},
		{"no input, MediaRead", "", "https://site.example", "k-media-read", noInput, pathsWant{status: 418, reason: "input-envelope"}},
		{"no input, System key", "", "https://site.example", "k-system-full", noInput, pathsWant{status: 418, reason: "input-envelope"}},
		{"no input, full-scope key", "", "https://site.example", "k-full-user", noInput, noInput},
		{"sort, ModelsRead", `{"json":{"sort":"Most%20Reactions"}}`, "https://site.example", "k-models-read", forbidden, pathsWant{status: 418, reason: "input-sort"}},
		{"sort, MediaRead", `{"json":{"sort":"Most%20Reactions"}}`, "https://site.example", "k-media-read", badSort, pathsWant{status: 418, reason: "input-sort"}},
		{"sort, full-scope key", `{"json":{"sort":"Most%20Reactions"}}`, "https://site.example", "k-full-user", badSort, badSort},
		{"foreign origin, no input, ModelsRead", "", "https://elsewhere.example", "k-models-read", forbidden, pathsWant{status: 418, reason: "bearer-scoped-key"}},
		{"foreign origin, no input, MediaRead", "", "https://elsewhere.example", "k-media-read", noInput, pathsWant{status: 418, reason: "bearer-scoped-key"}},
		{"foreign origin, sort, ModelsRead", `{"json":{"sort":"Most%20Reactions"}}`, "https://elsewhere.example", "k-models-read", forbidden, pathsWant{status: 418, reason: "bearer-scoped-key"}},
		{"foreign origin, sort, MediaRead", `{"json":{"sort":"Most%20Reactions"}}`, "https://elsewhere.example", "k-media-read", badSort, pathsWant{status: 418, reason: "bearer-scoped-key"}},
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
				r := methodRequest(http.MethodGet, infiniteTarget(c.input), nil, map[string]string{"Origin": c.origin, "Authorization": "Bearer " + c.key})
				w := httptest.NewRecorder()
				infiniteRoute.serve(s, w, r)
				want.check(t, name, reg, w, up, got)
			})
		}
	}
}

// bearerOrigin is shared with image.getImagesAsPostsInfinite and model.getAll: there a scoped key from a
// refused Origin stays the `bearer-scoped-key` hand-back exactly as before (the key still carried, no
// detail, nothing computed), whatever the infinite switches. On image.getInfinite with the paths
// switch off the hand-back names its path (`origin`); with it on the compute reads the same answer.
func TestBearerOriginScopedKeyByEndpoint(t *testing.T) {
	for _, rt := range []malformedRoute{malformedRoutes[0], malformedRoutes[2]} {
		for _, key := range []string{"k-media-read", "k-models-read"} {
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s, _ := pathsServer(t, reg, true, true, up)
			computes := 0
			count := func(context.Context, *http.Request) (*computed, error) {
				computes++
				return &computed{payload: []byte(servedPayload)}, nil
			}
			s.computeFn, s.computeModelsFn = count, count
			r := methodRequest(http.MethodGet, "/api/trpc/"+rt.procedure+"?input="+url.QueryEscape(`{"json":{"limit":10}}`), nil,
				map[string]string{"Origin": "https://elsewhere.example", "Authorization": "Bearer " + key})
			w := httptest.NewRecorder()
			rt.serve(s, w, r)
			checkHandedBack(t, rt.endpoint+" "+key, reg, rt, w, up, "bearer-scoped-key")
			if computes != 0 {
				t.Fatalf("%s %s: computed %d, want 0", rt.endpoint, key, computes)
			}
			_, err := s.bearerOrigin(rt.endpoint, count)(context.Background(), r)
			if _, carried := auth.ScopedKeyOf(err); fallback.Reason(err) != "bearer-scoped-key" || fallback.SafeDetail(err) != "" || !carried || computes != 0 {
				t.Fatalf("%s %s: %q / %q carried %v computed %d, want bearer-scoped-key / \"\" / true / 0",
					rt.endpoint, key, fallback.Reason(err), fallback.SafeDetail(err), carried, computes)
			}
		}
	}
	for _, c := range []struct {
		name        string
		cred, paths bool
		detail      string // the hand-back's safe detail; "" with computed
		computed    bool
	}{
		{"paths off", true, false, "origin", false},
		{"credential off", false, true, "origin", false},
		{"both off", false, false, "origin", false},
		{"paths on", true, true, "", true},
	} {
		s, _ := pathsServer(t, prometheus.NewRegistry(), c.cred, c.paths, &proxyRecorder{})
		var seen error
		fn := s.bearerOrigin(EndpointInfinite, func(ctx context.Context, r *http.Request) (*computed, error) {
			_, seen = s.Resolver.Resolve(ctx, r)
			return &computed{}, nil
		})
		r := methodRequest(http.MethodGet, infiniteTarget(`{"json":{"limit":10}}`), nil,
			map[string]string{"Origin": "https://elsewhere.example", "Authorization": "Bearer k-media-read"})
		_, err := fn(context.Background(), r)
		if c.computed {
			if k, ok := auth.ScopedKeyOf(seen); err != nil || !ok || k.User == nil || k.User.ID != 42 || k.Scope != 32 {
				t.Fatalf("%s: err %v, compute saw %v (key %+v), want nil and user 42's MediaRead key", c.name, err, seen, k)
			}
			continue
		}
		if fallback.Reason(err) != "bearer-scoped-key" || fallback.SafeDetail(err) != c.detail || seen != nil {
			t.Fatalf("%s: %q / %q (computed %v), want bearer-scoped-key / %q, not computed", c.name, fallback.Reason(err),
				fallback.SafeDetail(err), seen, c.detail)
		}
	}
}

// X-Feed-Go-No-Handback changes no credential decision: with the paths switch off a scoped key from a
// refused Origin is the hand-back-off 503 (never computed, never proxied), and with it on each key gets
// exactly the answer it gets without the header.
func TestInfiniteCredentialPathsNoHandback(t *testing.T) {
	key42 := &feed.Viewer{ID: 42, IsModerator: false, CanSeeSongs: true}
	for _, c := range []struct {
		name, key string
		paths     bool
		want      pathsWant
	}{
		{"paths off, MediaRead", "k-media-read", false, pathsWant{status: 503}},
		{"paths off, ModelsRead", "k-models-read", false, pathsWant{status: 503}},
		{"paths on, ModelsRead", "k-models-read", true, pathsWant{status: 403, body: infiniteForbiddenBody}},
		{"paths on, banned user's key", "k-banned-models", true, pathsWant{status: 401, body: infiniteOriginBody}},
		{"paths on, MediaRead", "k-media-read", true, pathsWant{status: 200, keyUser: key42}},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s, got := pathsServer(t, reg, true, c.paths, up)
			r := methodRequest(http.MethodGet, infiniteTarget(`{"json":{"limit":10}}`), nil, map[string]string{
				"Origin": "https://elsewhere.example", "Authorization": "Bearer " + c.key, NoHandbackHeader: "1",
			})
			w := httptest.NewRecorder()
			infiniteRoute.serve(s, w, r)
			c.want.check(t, c.name, reg, w, up, got)
		})
	}
}
