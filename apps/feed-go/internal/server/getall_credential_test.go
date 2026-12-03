package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"go.opentelemetry.io/otel/trace"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_GETALL_SERVE_CREDENTIAL: model.getAll decides every cached API key as the app does
// (src/server/createContext.ts, src/server/trpc.ts, src/server/services/oauth/enforce-token-scope.ts,
// src/server/auth/full-user-credential.ts, src/server/controllers/model.controller.ts):
//
//   - createContext resolves the key's user (getServerAuthSession, scope 'defer': no REST scope);
//     isBearerAuth admits any Origin for a key that stands for a session; withModeratorRightsFor
//     withholds a moderator's rights on any key but a full-scope personal one;
//   - enforceTokenScope: TokenScope.Full passes, any other scope must hold the procedure's
//     requiredScope, ModelsRead (model.router.ts `getAll: publicProcedure.meta({ requiredScope:
//     TokenScope.ModelsRead })`), or gets the 403 FORBIDDEN, ahead of the input schema;
//   - getModelsFeed reads the user with `heldViewer: isSessionOrFullUserKey(ctx)` (no owner view) and
//     no personal Hot lead (getPersonalLeadIdsForFeed returns [] for any other key).
//
// Every scope below is a literal TokenScope value (credentialResolver): ModelsRead is 4, so MediaRead
// (32) alone is refused here although image.getInfinite admits it.

// getAllForbiddenBody is enforceTokenScope's FORBIDDEN as the app's tRPC route writes it for model.getAll.
var getAllForbiddenBody = trpcErrorBody(keyScopeMessage, -32003, "FORBIDDEN", 403, ProcedureModelGetAll)

// getAllOriginBody is isAcceptableOrigin's UNAUTHORIZED as the app's tRPC route writes it for model.getAll.
var getAllOriginBody = trpcErrorBody(originMessage, -32001, "UNAUTHORIZED", 401, ProcedureModelGetAll)

var getAllRoute = malformedRoute{EndpointModelGetAll, ProcedureModelGetAll, func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeModelGetAllHTTP(w, r) }}

// The viewers a key's request is computed for (credentialResolver's users; the music flag is on).
var (
	getAllSession42 = &modelfeed.Viewer{ID: 42, Username: "viewer-a", IsModerator: false, CanSeeSongs: true}
	getAllKey42     = &modelfeed.Viewer{ID: 42, Username: "viewer-a", IsModerator: false, CanSeeSongs: true, KeyUser: true}
	getAllKeyMod77  = &modelfeed.Viewer{ID: 77, Username: "mod-b", IsModerator: false, CanSeeSongs: true, KeyUser: true}
	getAllMod77     = &modelfeed.Viewer{ID: 77, Username: "mod-b", IsModerator: true, CanSeeSongs: true}
)

func getAllKeyRequest(authorization string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureModelGetAll+"?input="+url.QueryEscape(`{"json":{"limit":10}}`), nil)
	r.Header.Set("Authorization", authorization)
	return r
}

// prepareModelGetAllViewer with the switch on and off, for every key class.
func TestGetAllServeCredentialViewer(t *testing.T) {
	forbidden := nodeanswer.Answer{Kind: nodeanswer.GetAllKeyScope, Status: 403, TRPCCode: "FORBIDDEN", TRPCMessage: keyScopeMessage}
	for _, c := range []struct {
		name, key string
		on        bool
		viewer    *modelfeed.Viewer // want req.Viewer
		reason    string            // want fallback reason ("" = none)
		answer    *nodeanswer.Answer
	}{
		{"full-scope personal key", "k-full-user", true, getAllSession42, "", nil},
		{"moderator's full-scope personal key", "k-mod-full", true, getAllMod77, "", nil},
		{"ModelsRead alone", "k-models-read", true, getAllKey42, "", nil},
		{"ReadOnly preset", "k-read-only", true, getAllKey42, "", nil},
		{"read scopes holding ModelsRead", "k-read-no-media", true, getAllKey42, "", nil},
		{"System key holding Full", "k-system-full", true, getAllKey42, "", nil},
		{"Full plus AppBlocksSubmit", "k-full-plus", true, getAllKey42, "", nil},
		{"moderator, ModelsRead", "k-mod-models", true, getAllKeyMod77, "", nil},
		{"MediaRead alone", "k-media-read", true, nil, "getall-key-scope", &forbidden},
		{"AIServicesRead alone", "k-ai-services", true, nil, "getall-key-scope", &forbidden},
		{"moderator, no ModelsRead", "k-mod-media", true, nil, "getall-key-scope", &forbidden},
		{"banned user's key", "k-banned-models", true, nil, "", nil},
		{"OAuth client key", "k-oauth", true, nil, "bearer-key-uncacheable", nil},
		{"switch off: ModelsRead alone", "k-models-read", false, nil, "bearer-scoped-key", nil},
		{"switch off: MediaRead alone", "k-media-read", false, nil, "bearer-scoped-key", nil},
		{"switch off: moderator, ModelsRead", "k-mod-models", false, nil, "bearer-scoped-key", nil},
		{"switch off: full-scope personal key", "k-full-user", false, getAllSession42, "", nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := &Server{Resolver: credentialResolver(t), Models: &modelfeed.Deps{}, Music: &stubUserFlag{on: true},
				GetAllServeCredential: c.on}
			req, user, err := s.prepareModelGetAllViewer(context.Background(), getAllKeyRequest("Bearer "+c.key))
			if got := fallback.Reason(err); got != c.reason {
				t.Fatalf("reason %q (%v), want %q", got, err, c.reason)
			}
			if c.reason == "" && err != nil {
				t.Fatalf("err %v, want none", err)
			}
			a, marked := nodeanswer.From(err)
			if (c.answer != nil) != marked || (c.answer != nil && !reflect.DeepEqual(a, *c.answer)) {
				t.Fatalf("answer %+v (marked %v), want %+v", a, marked, c.answer)
			}
			if err != nil {
				return
			}
			if !reflect.DeepEqual(req.Viewer, c.viewer) {
				t.Fatalf("viewer %+v, want %+v", req.Viewer, c.viewer)
			}
			// The session user is still the request's (a key user is never edge-cached), except a key
			// that stands for no session.
			if (user != nil) != (c.viewer != nil) {
				t.Fatalf("session user %+v, want one exactly when there is a viewer", user)
			}
		})
	}
}

// getAllCapture is what model.getAll's compute read: the viewer prepareModelGetAllViewer built.
type getAllCapture struct {
	calls  int
	viewer *modelfeed.Viewer
}

// getAllCredServer is malformedServer (TRPCAnswerMalformed on) with credentialResolver, the switch as
// on, the `page` and null answers on, and a compute that runs prepareModelGetAllViewer and records the
// viewer it built. The infinite credential switches are on too: they decide nothing on model.getAll.
func getAllCredServer(t *testing.T, reg *prometheus.Registry, on bool, up http.Handler) (*Server, *getAllCapture) {
	t.Helper()
	s := malformedServer(reg, true, up)
	s.Resolver = credentialResolver(t)
	s.Resolver.APIKeys.OrchestratorToken = orchestratorTestToken
	s.Music = &stubUserFlag{on: true}
	s.GetAllServeCredential = on
	s.InfiniteServeCredential, s.InfiniteServeCredentialPaths = true, true
	s.Models = &modelfeed.Deps{Config: modelfeed.Config{Ports: modelfeed.Ports{Page: true, NullParity: true}}}
	got := &getAllCapture{}
	s.computeModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		req, _, err := s.prepareModelGetAllViewer(ctx, r)
		if err != nil {
			return nil, err
		}
		got.calls++
		got.viewer = req.Viewer
		return &computed{payload: []byte(servedPayload)}, nil
	}
	return s, got
}

// getAllWant is one request's expected outcome: served (status 200, the viewer it was computed for),
// a fixed answer (status, body), handed back (status 418, reason and its safe detail) or the
// hand-back-off 503.
type getAllWant struct {
	status int
	body   string
	reason string
	detail string
	viewer *modelfeed.Viewer
}

func (w getAllWant) check(t *testing.T, name string, reg *prometheus.Registry, rec *httptest.ResponseRecorder, up *proxyRecorder, got *getAllCapture) {
	t.Helper()
	switch w.status {
	case http.StatusOK:
		if rec.Code != 200 || up.calls != 0 || got.calls != 1 {
			t.Fatalf("%s: code %d proxied %d computed %d, want 200, 0, 1", name, rec.Code, up.calls, got.calls)
		}
		if !reflect.DeepEqual(got.viewer, w.viewer) {
			t.Fatalf("%s: viewer %+v, want %+v", name, got.viewer, w.viewer)
		}
	case http.StatusTeapot:
		checkHandedBack(t, name, reg, getAllRoute, rec, up, w.reason)
		if got.calls != 0 {
			t.Fatalf("%s: computed %d, want 0", name, got.calls)
		}
	case http.StatusServiceUnavailable:
		if rec.Code != 503 || up.calls != 0 || got.calls != 0 {
			t.Fatalf("%s: code %d proxied %d computed %d, want 503, 0, 0", name, rec.Code, up.calls, got.calls)
		}
	default:
		checkFixed(t, name, reg, getAllRoute, rec, up, w.status, w.body)
		if got.calls != 0 {
			t.Fatalf("%s: computed %d, want 0", name, got.calls)
		}
	}
}

func getAllTarget(input string) string {
	if input == "" {
		return "/api/trpc/" + ProcedureModelGetAll
	}
	return "/api/trpc/" + ProcedureModelGetAll + "?input=" + url.QueryEscape(input)
}

// A key's answer on model.getAll from an allowed Origin, a foreign one and none: with the switch on
// every key is decided as the app decides it (a key that stands for no session keeps the app's 401
// where the Origin is refused, and is signed out where it is allowed); with it off a scoped key is the
// `bearer-scoped-key` hand-back, as before. A full-scope personal key is unchanged.
func TestGetAllServeCredentialRoute(t *testing.T) {
	served := func(v *modelfeed.Viewer) getAllWant { return getAllWant{status: 200, viewer: v} }
	forbidden := getAllWant{status: 403, body: getAllForbiddenBody}
	refused := getAllWant{status: 401, body: getAllOriginBody}
	scoped := getAllWant{status: 418, reason: "bearer-scoped-key"}
	const site, foreign = "https://site.example", "https://elsewhere.example"
	for _, c := range []struct {
		name, auth, origin string
		on, off            getAllWant
	}{
		{"full-scope personal key", "Bearer k-full-user", site, served(getAllSession42), served(getAllSession42)},
		{"full-scope personal key, foreign Origin", "Bearer k-full-user", foreign, served(getAllSession42), served(getAllSession42)},
		{"moderator's full-scope personal key, foreign Origin", "Bearer k-mod-full", foreign, served(getAllMod77), served(getAllMod77)},
		{"ModelsRead alone", "Bearer k-models-read", site, served(getAllKey42), scoped},
		{"ModelsRead alone, foreign Origin", "Bearer k-models-read", foreign, served(getAllKey42), scoped},
		{"ModelsRead alone, no Origin", "Bearer k-models-read", "", served(getAllKey42), scoped},
		{"ReadOnly preset, foreign Origin", "Bearer k-read-only", foreign, served(getAllKey42), scoped},
		{"System key holding Full", "Bearer k-system-full", site, served(getAllKey42), scoped},
		{"moderator, ModelsRead", "Bearer k-mod-models", site, served(getAllKeyMod77), scoped},
		{"moderator, ModelsRead, foreign Origin", "Bearer k-mod-models", foreign, served(getAllKeyMod77), scoped},
		{"MediaRead alone", "Bearer k-media-read", site, forbidden, scoped},
		{"MediaRead alone, foreign Origin", "Bearer k-media-read", foreign, forbidden, scoped},
		{"AIServicesRead alone, no Origin", "Bearer k-ai-services", "", forbidden, scoped},
		{"moderator, no ModelsRead", "Bearer k-mod-media", site, forbidden, scoped},
		// A key that stands for no session: signed out on an allowed Origin, the app's 401 elsewhere.
		{"banned user's key", "Bearer k-banned-models", site, served(nil), served(nil)},
		{"banned user's key, foreign Origin", "Bearer k-banned-models", foreign, refused, refused},
		{"client-credentials key, foreign Origin", "Bearer k-client-creds", foreign, refused, refused},
		{"runner key, no Origin", "Bearer k-runner", "", refused, refused},
		{"download token, foreign Origin", "Bearer github:secret", foreign, refused, refused},
		{"orchestrator token, foreign Origin", "Bearer " + orchestratorTestToken, foreign, refused, refused},
		// Not decided here, whatever the switch.
		{"OAuth client key", "Bearer k-oauth", site, getAllWant{status: 418, reason: "bearer-key-uncacheable"},
			getAllWant{status: 418, reason: "bearer-key-uncacheable"}},
		{"OAuth client key, foreign Origin", "Bearer k-oauth", foreign, getAllWant{status: 418, reason: "bearer-key-uncacheable"},
			getAllWant{status: 418, reason: "bearer-key-uncacheable"}},
		{"unknown key, foreign Origin", "Bearer k-unknown", foreign, getAllWant{status: 418, reason: "bearer-key-cache-miss"},
			getAllWant{status: 418, reason: "bearer-key-cache-miss"}},
	} {
		for _, on := range []bool{true, false} {
			want := c.off
			if on {
				want = c.on
			}
			name := c.name + " / switch " + map[bool]string{true: "on", false: "off"}[on]
			t.Run(name, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				up := &proxyRecorder{}
				s, got := getAllCredServer(t, reg, on, up)
				headers := map[string]string{"Authorization": c.auth}
				if c.origin != "" {
					headers["Origin"] = c.origin
				}
				r := methodRequest(http.MethodGet, getAllTarget(`{"json":{"limit":10}}`), nil, headers)
				w := httptest.NewRecorder()
				getAllRoute.serve(s, w, r)
				want.check(t, name, reg, w, up, got)
			})
		}
	}
}

// The no-input, `page` and null answers come after enforceTokenScope in the app: with the switch on a
// scoped key without ModelsRead gets the 403 there and any other key the input's 400, on an allowed
// Origin and a foreign one alike. With it off a scoped key keeps the path's own hand-back on an
// allowed Origin (`input-envelope`, `input-page`, `input-invalid`) and `bearer-scoped-key` on a
// foreign one; a full-scope personal key is the 400 either way.
func TestGetAllServeCredentialInputAnswers(t *testing.T) {
	pageInput, pageBody, _ := pageGolden(t, "page-beside-valid-keys")
	nullInput, nullBody := nullGolden(t, "null-tag")
	noInput := getAllWant{status: 400, body: trpcErrorBody(noInputMessage, -32600, "BAD_REQUEST", 400, ProcedureModelGetAll)}
	page := getAllWant{status: 400, body: pageBody}
	null := getAllWant{status: 400, body: nullBody}
	forbidden := getAllWant{status: 403, body: getAllForbiddenBody}
	scoped := getAllWant{status: 418, reason: "bearer-scoped-key"}
	const site, foreign = "https://site.example", "https://elsewhere.example"
	for _, c := range []struct {
		name, input, origin, key string
		on, off                  getAllWant
	}{
		{"no input, MediaRead", "", site, "k-media-read", forbidden, getAllWant{status: 418, reason: "input-envelope"}},
		{"no input, moderator without ModelsRead", "", site, "k-mod-media", forbidden, getAllWant{status: 418, reason: "input-envelope"}},
		{"no input, ModelsRead", "", site, "k-models-read", noInput, getAllWant{status: 418, reason: "input-envelope"}},
		{"no input, System key", "", site, "k-system-full", noInput, getAllWant{status: 418, reason: "input-envelope"}},
		{"no input, full-scope key", "", site, "k-full-user", noInput, noInput},
		{"page, MediaRead", pageInput, site, "k-media-read", forbidden, getAllWant{status: 418, reason: "input-page"}},
		{"page, ModelsRead", pageInput, site, "k-models-read", page, getAllWant{status: 418, reason: "input-page"}},
		{"page, moderator with ModelsRead", pageInput, site, "k-mod-models", page, getAllWant{status: 418, reason: "input-page"}},
		{"page, full-scope key", pageInput, site, "k-full-user", page, page},
		{"null, AIServicesRead", nullInput, site, "k-ai-services", forbidden, getAllWant{status: 418, reason: "input-invalid"}},
		{"null, ReadOnly preset", nullInput, site, "k-read-only", null, getAllWant{status: 418, reason: "input-invalid"}},
		{"null, full-scope key", nullInput, site, "k-full-user", null, null},
		{"foreign origin, no input, MediaRead", "", foreign, "k-media-read", forbidden, scoped},
		{"foreign origin, no input, ModelsRead", "", foreign, "k-models-read", noInput, scoped},
		{"foreign origin, page, MediaRead", pageInput, foreign, "k-media-read", forbidden, scoped},
		{"foreign origin, page, ModelsRead", pageInput, foreign, "k-models-read", page, scoped},
		{"no Origin, null, ModelsRead", nullInput, "", "k-models-read", null, scoped},
	} {
		for _, on := range []bool{true, false} {
			want := c.off
			if on {
				want = c.on
			}
			name := c.name + " / switch " + map[bool]string{true: "on", false: "off"}[on]
			t.Run(name, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				up := &proxyRecorder{}
				s, got := getAllCredServer(t, reg, on, up)
				headers := map[string]string{"Authorization": "Bearer " + c.key}
				if c.origin != "" {
					headers["Origin"] = c.origin
				}
				r := methodRequest(http.MethodGet, getAllTarget(c.input), nil, headers)
				w := httptest.NewRecorder()
				getAllRoute.serve(s, w, r)
				want.check(t, name, reg, w, up, got)
			})
		}
	}
}

// A malformed envelope whose `json` is not an object, on model.getAll's refused-Origin path with a
// scoped key, as on image.getInfinite (originKeyEnvelope): a `json` of null or an array reaches
// enforceTokenScope in the app, so a key without ModelsRead (whose answer there is the 403, not the
// schema's 400) is handed back `getall-key-scope-envelope`; a key holding it gets the envelope's 400;
// a primitive `json` keeps the envelope's 400 (operator decision 2026-12-01). An allowed Origin and a
// full-scope personal key keep the 400 whatever the switch.
func TestGetAllServeCredentialEnvelope(t *testing.T) {
	envelope := getAllWant{status: 400, body: trpcErrorBody(envelopeMessage, -32600, "BAD_REQUEST", 400, ProcedureModelGetAll)}
	keyScope := getAllWant{status: 418, reason: "getall-key-scope-envelope"}
	scoped := getAllWant{status: 418, reason: "bearer-scoped-key"}
	const foreign, site = "https://elsewhere.example", "https://site.example"
	for _, c := range []struct {
		name, input, origin, key string
		on, off                  getAllWant
	}{
		{"json null, MediaRead", `{"json":null}`, foreign, "k-media-read", keyScope, scoped},
		{"json array, moderator without ModelsRead", `{"json":[1]}`, foreign, "k-mod-media", keyScope, scoped},
		{"json null, no Origin, AIServicesRead", `{"json":null}`, "", "k-ai-services", keyScope, scoped},
		{"json null, ModelsRead", `{"json":null}`, foreign, "k-models-read", envelope, scoped},
		{"json empty array, System key holding Full", `{"json":[]}`, foreign, "k-system-full", envelope, scoped},
		{"json a number, MediaRead", `{"json":5}`, foreign, "k-media-read", envelope, scoped},
		{"json null, full-scope personal key", `{"json":null}`, foreign, "k-full-user", envelope, envelope},
		{"json null, allowed Origin, MediaRead", `{"json":null}`, site, "k-media-read", envelope, envelope},
	} {
		for _, on := range []bool{true, false} {
			want := c.off
			if on {
				want = c.on
			}
			name := c.name + " / switch " + map[bool]string{true: "on", false: "off"}[on]
			t.Run(name, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				up := &proxyRecorder{}
				s, got := getAllCredServer(t, reg, on, up)
				headers := map[string]string{"Authorization": "Bearer " + c.key}
				if c.origin != "" {
					headers["Origin"] = c.origin
				}
				r := methodRequest(http.MethodGet, getAllTarget(c.input), nil, headers)
				w := httptest.NewRecorder()
				getAllRoute.serve(s, w, r)
				want.check(t, name, reg, w, up, got)
			})
		}
	}
}

// X-Feed-Go-No-Handback grants nothing: with the switch off a scoped key is the hand-back-off 503
// (never computed, never proxied), the key-scope envelope shape stays unanswered with it on, and every
// decided key gets exactly the answer it gets without the header.
func TestGetAllServeCredentialNoHandback(t *testing.T) {
	for _, c := range []struct {
		name, key, input string
		on               bool
		want             getAllWant
	}{
		{"switch off, ModelsRead", "k-models-read", `{"json":{"limit":10}}`, false, getAllWant{status: 503}},
		{"switch off, MediaRead", "k-media-read", `{"json":{"limit":10}}`, false, getAllWant{status: 503}},
		{"switch on, envelope, MediaRead", "k-media-read", `{"json":null}`, true, getAllWant{status: 503}},
		{"switch on, MediaRead", "k-media-read", `{"json":{"limit":10}}`, true, getAllWant{status: 403, body: getAllForbiddenBody}},
		{"switch on, banned user's key", "k-banned-models", `{"json":{"limit":10}}`, true, getAllWant{status: 401, body: getAllOriginBody}},
		{"switch on, ModelsRead", "k-models-read", `{"json":{"limit":10}}`, true, getAllWant{status: 200, viewer: getAllKey42}},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s, got := getAllCredServer(t, reg, c.on, up)
			r := methodRequest(http.MethodGet, getAllTarget(c.input), nil, map[string]string{
				"Origin": "https://elsewhere.example", "Authorization": "Bearer " + c.key, NoHandbackHeader: "1",
			})
			w := httptest.NewRecorder()
			getAllRoute.serve(s, w, r)
			c.want.check(t, c.name, reg, w, up, got)
		})
	}
}

// The switch decides model.getAll only: image.getImagesAsPostsInfinite keeps the `bearer-scoped-key`
// hand-back for a key holding ModelsRead, and image.getInfinite (its own switches off) keeps it too.
func TestGetAllServeCredentialOtherRoutes(t *testing.T) {
	for _, rt := range []malformedRoute{malformedRoutes[0], malformedRoutes[1]} {
		for _, origin := range []string{"https://site.example", "https://elsewhere.example"} {
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s, _ := getAllCredServer(t, reg, true, up)
			s.InfiniteServeCredential, s.InfiniteServeCredentialPaths = false, false
			computes := 0
			s.computeFn = func(ctx context.Context, r *http.Request) (*computed, error) {
				if _, err := s.Resolver.Resolve(ctx, r); err != nil {
					return nil, err
				}
				computes++
				return &computed{payload: []byte(servedPayload)}, nil
			}
			s.computeInfiniteFn = s.computeFn
			r := methodRequest(http.MethodGet, "/api/trpc/"+rt.procedure+"?input="+url.QueryEscape(`{"json":{"limit":10}}`), nil,
				map[string]string{"Origin": origin, "Authorization": "Bearer k-models-read"})
			w := httptest.NewRecorder()
			rt.serve(s, w, r)
			checkHandedBack(t, rt.endpoint+" "+origin, reg, rt, w, up, "bearer-scoped-key")
			if computes != 0 {
				t.Fatalf("%s %s: computed %d, want 0", rt.endpoint, origin, computes)
			}
		}
	}
}

// The seam keyScopeViewer opens: each route's switch decides its own route only. With only the getAll
// switch on, image.getInfinite's viewer (and its paths, keyScopePaths) still hands a scoped key back;
// with only the infinite switches on, model.getAll's does. The positive control: each route's own
// switch decides the same key there.
func TestKeyScopeViewerSwitchPerRoute(t *testing.T) {
	for _, c := range []struct {
		name                    string
		infinite, paths, getAll bool
		endpoint                string
		key                     string
		decided                 bool // keyScopeViewer decides the key (no bearer-scoped-key)
	}{
		{"getAll on, infinite route", false, false, true, EndpointInfinite, "k-media-read", false},
		{"getAll on, infinite route, ModelsRead", false, false, true, EndpointInfinite, "k-models-read", false},
		{"infinite on, getAll route", true, true, false, EndpointModelGetAll, "k-models-read", false},
		{"infinite on, getAll route, MediaRead", true, true, false, EndpointModelGetAll, "k-media-read", false},
		{"infinite on, infinite route", true, true, false, EndpointInfinite, "k-media-read", true},
		{"getAll on, getAll route", false, false, true, EndpointModelGetAll, "k-models-read", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := &Server{Resolver: credentialResolver(t), InfiniteServeCredential: c.infinite,
				InfiniteServeCredentialPaths: c.paths, GetAllServeCredential: c.getAll}
			r := getAllKeyRequest("Bearer " + c.key)
			_, keyUser, err := s.keyScopeViewer(context.Background(), r, c.endpoint)
			if c.decided {
				if err != nil || !keyUser {
					t.Fatalf("err %v key user %v, want the key decided as its user", err, keyUser)
				}
			} else if fallback.Reason(err) != "bearer-scoped-key" || keyUser {
				t.Fatalf("err %v (%q) key user %v, want the bearer-scoped-key hand-back", err, fallback.Reason(err), keyUser)
			}
			if got := s.keyScopePaths(c.endpoint); got != c.decided {
				t.Fatalf("keyScopePaths(%s) = %v, want %v", c.endpoint, got, c.decided)
			}
		})
	}
}

// getPersonalLeadIdsForFeed returns [] for a key that is not a full-scope personal key before it reads
// the flag: a key user's Hot page is plain Hot, page 1 and later pages alike, and the flag is never
// asked. A full-scope personal key is the session's, so the flagged page falls back as before.
func TestGetAllServeCredentialNoPersonalLead(t *testing.T) {
	for _, c := range []struct {
		name, key, input string
		reason           string // "" = served without a lead
		asked            int
	}{
		{"ModelsRead, page 1", "k-models-read", leadHotPage1, "", 0},
		{"ModelsRead, page 2", "k-models-read", leadHotPage2, "", 0},
		{"moderator, ModelsRead, page 1", "k-mod-models", leadHotPage1, "", 0},
		{"full-scope personal key, page 1", "k-full-user", leadHotPage1, ReasonPersonalHotLead, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			flag := &stubUserFlag{on: true}
			s := &Server{Resolver: credentialResolver(t), Models: &modelfeed.Deps{}, Music: &stubUserFlag{on: true},
				PersonalHotLead: flag, GetAllServeCredential: true}
			r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
				"/api/trpc/"+ProcedureModelGetAll+"?input="+url.QueryEscape(c.input), nil)
			r.Header.Set("Authorization", "Bearer "+c.key)
			req, user, err := s.prepareModelGetAllViewer(context.Background(), r)
			if err != nil {
				t.Fatalf("prepare: %v", err)
			}
			err = s.personalHotLead(context.Background(), &req, user)
			if got := fallback.Reason(err); got != c.reason || (c.reason == "" && err != nil) {
				t.Fatalf("lead gate %v (%q), want %q", err, got, c.reason)
			}
			if req.PersonalLeadCursor || req.PersonalLeadFirstPage {
				t.Fatalf("marked for a lead (cursor %v, page 1 %v), want neither", req.PersonalLeadCursor, req.PersonalLeadFirstPage)
			}
			if n := len(flag.asked()); n != c.asked {
				t.Fatalf("flag asked %d times, want %d", n, c.asked)
			}
		})
	}
}

// The 403 is written only on model.getAll, and only with the switch on: a GetAllKeyScope answer is
// not written on another tRPC route (answerTRPCFixed's per-route kinds). The positive control: the
// same answer on model.getAll is written, a 403 FORBIDDEN.
func TestGetAllKeyScopeOnlyOnItsRoute(t *testing.T) {
	answer := func() error {
		return nodeanswer.Wrap(fallback.New("getall-key-scope"), nodeanswer.Answer{
			Kind: nodeanswer.GetAllKeyScope, Status: 403, TRPCCode: "FORBIDDEN", TRPCMessage: keyScopeMessage,
		})
	}
	span := trace.SpanFromContext(context.Background())
	for _, c := range []struct {
		endpoint, procedure string
		on, written         bool
	}{
		{EndpointModelGetAll, ProcedureModelGetAll, true, true},
		{EndpointModelGetAll, ProcedureModelGetAll, false, false},
		{EndpointInfinite, ProcedureInfinite, true, false},
		{EndpointAsPosts, Procedure, true, false},
	} {
		s := &Server{Metrics: NewMetrics(prometheus.NewRegistry()), GetAllServeCredential: c.on}
		w := httptest.NewRecorder()
		if got := s.answerTRPCFixed(context.Background(), span, time.Now(), w, c.endpoint, c.procedure, false, answer()); got != c.written {
			t.Errorf("%s (switch %v): written %v, want %v", c.endpoint, c.on, got, c.written)
		}
		if c.written && (w.Code != 403 || w.Body.String() != getAllForbiddenBody) {
			t.Errorf("%s: %d %s, want 403 %s", c.endpoint, w.Code, w.Body.String(), getAllForbiddenBody)
		}
	}
}
