package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"go.opentelemetry.io/otel/trace"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_GETALL_SERVE_USERNAME_MISS: model.getAll's 404 to a creator name neither database has
// (getModelsRaw's throwNotFoundError('User not found'), rethrown by getModelsFeed as the TRPCError it
// is) is written as the app's tRPC error envelope, only with the switch on and only on model.getAll.
func TestGetAllUserNotFoundAnswer(t *testing.T) {
	notFound := nodeanswer.Wrap(fallback.New("model-username-miss"), nodeanswer.Answer{Kind: nodeanswer.GetAllUserNotFound,
		Status: http.StatusNotFound, TRPCCode: "NOT_FOUND", TRPCMessage: "User not found"})
	write := func(on bool, endpoint, procedure string) (*httptest.ResponseRecorder, bool) {
		s := &Server{Metrics: NewMetrics(prometheus.NewRegistry()), Models: &modelfeed.Deps{},
			GetAllServeUsernameMiss: on, InfiniteServeUsernameMiss: true}
		w := httptest.NewRecorder()
		ok := s.answerTRPCFixed(context.Background(), trace.SpanFromContext(context.Background()), time.Now(), w, endpoint, procedure, false, notFound)
		return w, ok
	}
	w, ok := write(true, EndpointModelGetAll, ProcedureModelGetAll)
	want := trpcErrorBody("User not found", -32004, "NOT_FOUND", 404, ProcedureModelGetAll)
	if !ok || w.Code != 404 || w.Body.String() != want {
		t.Fatalf("on: written %v code %d body %s; want 404 %s", ok, w.Code, w.Body.String(), want)
	}
	if w.Header().Get(ServedByHeader) != ServedByGo {
		t.Error("not marked served by go")
	}
	if _, ok := write(false, EndpointModelGetAll, ProcedureModelGetAll); ok {
		t.Error("written with the switch off (the image feed's username switch on)")
	}
	if _, ok := write(true, EndpointInfinite, ProcedureInfinite); ok {
		t.Error("written on another route")
	}
}

// FEED_GO_GETALL_ANSWER_UNKNOWN_KEY: an API key the primary has no ApiKey row for is, in the app,
// getSessionFromBearerToken's null (src/server/auth/bearer-token.ts `if (!apiKey) return null`):
// resolveSession keeps that null without reading a cookie, createContext's isBearerAuth is false
// (`req.context.apiKeyId` is never set) so the Origin is checked as for any caller
// (isAllowedOriginRequest), and the context is cacheable as a signed-out one. So on an allowed Origin
// the answer is the signed-out one; on a foreign Origin or none, isAcceptableOrigin's 401.
// src/server/__tests__/createContext.unknown-key.test.ts holds the app to that.
func getAllUnknownKeyServer(t *testing.T, reg *prometheus.Registry, on bool, up http.Handler) (*Server, *getAllCapture, *atomic.Int32) {
	t.Helper()
	s, got := getAllCredServer(t, reg, true, up)
	reads := &atomic.Int32{}
	s.Resolver.APIKeys.Primary = noKeyRows(reads)
	s.GetAllAnswerUnknownKey = on
	return s, got, reads
}

func TestGetAllAnswerUnknownKeyRoute(t *testing.T) {
	signedOut := getAllWant{status: 200, viewer: nil}
	refused := getAllWant{status: 401, body: getAllOriginBody}
	unknown := getAllWant{status: 418, reason: "bearer-key-unknown"}
	const site, foreign = "https://site.example", "https://elsewhere.example"
	for _, c := range []struct {
		name    string
		headers map[string]string
		on, off getAllWant
	}{
		{"allowed Origin", map[string]string{"Origin": site}, signedOut, unknown},
		{"allowed Referer, no Origin", map[string]string{"Referer": site + "/models"}, signedOut, unknown},
		{"foreign Origin", map[string]string{"Origin": foreign}, refused, unknown},
		{"no Origin, no Referer", map[string]string{}, refused, unknown},
		// The bearer's null is final: the session cookie is never read, so the viewer stays nobody.
		{"allowed Origin, session cookie", map[string]string{"Origin": site, "Cookie": "__Secure-civ-token=x"}, signedOut, unknown},
		{"foreign Origin, session cookie", map[string]string{"Origin": foreign, "Cookie": "__Secure-civ-token=x"}, refused, unknown},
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
				s, got, reads := getAllUnknownKeyServer(t, reg, on, up)
				headers := map[string]string{"Authorization": "Bearer k-unknown"}
				for k, v := range c.headers {
					headers[k] = v
				}
				r := methodRequest(http.MethodGet, getAllTarget(`{"json":{"limit":10}}`), nil, headers)
				w := httptest.NewRecorder()
				getAllRoute.serve(s, w, r)
				want.check(t, name, reg, w, up, got)
				// The key was read on the primary: the decision is the miss fill's, not a skip.
				if reads.Load() == 0 {
					t.Fatalf("%s: the primary was never read", name)
				}
			})
		}
	}
}

// The answer an unknown key gets is exactly the no-credential request's: the same prepared request
// and no session user, so the compute (and its signed-out cache policy) is the same.
func TestGetAllUnknownKeyIsTheSignedOutRequest(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _, _ := getAllUnknownKeyServer(t, reg, true, &proxyRecorder{})
	withKey := getAllKeyRequest("Bearer k-unknown")
	plain := getAllKeyRequest("")
	plain.Header.Del("Authorization")
	keyReq, keyUser, err := s.prepareModelGetAllViewer(context.Background(), withKey)
	if err != nil {
		t.Fatalf("unknown key: %v (%q)", err, fallback.Reason(err))
	}
	plainReq, plainUser, err := s.prepareModelGetAllViewer(context.Background(), plain)
	if err != nil {
		t.Fatalf("no credential: %v", err)
	}
	if keyUser != nil || plainUser != nil {
		t.Fatalf("session users %+v, %+v; want none", keyUser, plainUser)
	}
	if !reflect.DeepEqual(keyReq, plainReq) {
		t.Fatalf("unknown key's request %+v, the no-credential one %+v", keyReq, plainReq)
	}
	// Off, the same request is the hand-back.
	s.GetAllAnswerUnknownKey = false
	if _, _, err := s.prepareModelGetAllViewer(context.Background(), getAllKeyRequest("Bearer k-unknown")); fallback.Reason(err) != "bearer-key-unknown" {
		t.Fatalf("off: %v, want bearer-key-unknown", err)
	}
}

// The switch decides an unknown key only: every other key refusal stays what it was, switch on.
func TestGetAllUnknownKeyOnlyUnknownKeys(t *testing.T) {
	for _, c := range []struct{ name, auth, reason string }{
		{"a key never read (no primary)", "Bearer k-unknown", "bearer-key-cache-miss"},
		{"several Authorization lines", "", "bearer-multiple-headers"},
	} {
		reg := prometheus.NewRegistry()
		s, _ := getAllCredServer(t, reg, true, &proxyRecorder{})
		s.GetAllAnswerUnknownKey = true
		r := getAllKeyRequest(c.auth)
		if c.auth == "" {
			r.Header.Del("Authorization")
			r.Header.Add("Authorization", "Bearer a")
			r.Header.Add("Authorization", "Bearer b")
		}
		if _, _, err := s.prepareModelGetAllViewer(context.Background(), r); fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v, want %s", c.name, err, c.reason)
		}
	}
	// On image.getInfinite an unknown key is still handed back, whatever this switch.
	reg := prometheus.NewRegistry()
	s, _, _ := getAllUnknownKeyServer(t, reg, true, &proxyRecorder{})
	if _, _, err := s.keyScopeViewer(context.Background(), infiniteKeyRequest("Bearer k-unknown"), EndpointInfinite); fallback.Reason(err) != "bearer-key-unknown" {
		t.Errorf("image.getInfinite: %v, want bearer-key-unknown", err)
	}
}

// Both switches default off, and each validator refuses what its switch cannot do.
func TestGetAllHandbackSwitchConfig(t *testing.T) {
	if s := (&Server{}); s.GetAllServeUsernameMiss || s.GetAllAnswerUnknownKey || s.fixedAnswerOn(nodeanswer.GetAllUserNotFound) {
		t.Fatal("a zero Server answers a username miss or an unknown key")
	}
	c := &config.Config{GetAllServeUsernameMiss: true}
	if c.ValidateGetAllUsernameMiss(false) == nil || c.ValidateGetAllUsernameMiss(true) != nil {
		t.Error("ValidateGetAllUsernameMiss: want a refusal exactly without the primary")
	}
	if (&config.Config{}).ValidateGetAllUsernameMiss(false) != nil {
		t.Error("ValidateGetAllUsernameMiss refuses the switch off")
	}
	k := &config.Config{GetAllAnswerUnknownKey: true}
	if k.ValidateGetAllUnknownKey(false) == nil || k.ValidateGetAllUnknownKey(true) != nil {
		t.Error("ValidateGetAllUnknownKey: want a refusal exactly without FEED_GO_BEARER_AUTH")
	}
	if (&config.Config{}).ValidateGetAllUnknownKey(false) != nil {
		t.Error("ValidateGetAllUnknownKey refuses the switch off")
	}
}
