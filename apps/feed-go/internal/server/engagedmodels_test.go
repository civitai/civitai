package server

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/engagedmodels"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// mixedCase is the golden fixture `mixed` (both statements answer rows).
func mixedCase(t *testing.T) engagedModelsFixture {
	t.Helper()
	for _, fx := range loadEngagedModelsFixtures(t) {
		if fx.Name == "mixed" {
			return fx
		}
	}
	t.Fatal("no engaged-models fixture mixed")
	return engagedModelsFixture{}
}

// Off (the default), every request is the `engaged-models-off` fallback, proxied as it came with
// nothing read; on without the replica or the resolver, `engaged-models-unconfigured`.
func TestEngagedModelsOffAndUnconfigured(t *testing.T) {
	fx := mixedCase(t)
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeEngagedModels = false }, "engaged-models-off"},
		{"no deps", func(s *Server) { s.EngagedModels = nil }, "engaged-models-unconfigured"},
		{"no replica", func(s *Server) { s.EngagedModels.Replica = nil }, "engaged-models-unconfigured"},
		{"no resolver", func(s *Server) { s.Resolver = nil }, "engaged-models-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, up, db := engagedModelsServer(t, reg, fx)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, engagedModelsRequest(fx.Request.Input, &auth.SessionUser{ID: fx.UserID}, nil))
		if up.calls != 1 || len(db.used) != 0 {
			t.Errorf("%s: proxied %d times, statements %v; want 1 and none", k.name, up.calls, db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointEngagedModels, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}

// deletedUser is a session user whose cached entry carries deletedAt v.
func deletedUser(t *testing.T, v any) *auth.SessionUser {
	t.Helper()
	u, err := auth.SessionUserFrom(7, map[string]any{"id": int64(7), "deletedAt": v})
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// The viewers not answered here are handed back before anything is read: signed out, a verified
// crawler, a banned session, an API key's user, a deleted user (and one whose deletedAt is not read). A
// moderator is served (TestEngagedModelsGolden), and so is a session whose deletedAt is null.
func TestEngagedModelsViewerHandBacks(t *testing.T) {
	fx := mixedCase(t)
	for _, k := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"signed out", nil, nil, ReasonEngagedModelsSignedOut},
		{"verified crawler", &auth.SessionUser{ID: 7}, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
		{"banned", &auth.SessionUser{ID: 7, Banned: true}, nil, "engaged-models-banned"},
		{"API key", &auth.SessionUser{ID: 7, APIKey: true}, nil, "engaged-models-api-key"},
		{"deleted", deletedUser(t, "2026-12-01T00:00:00.000Z"), nil, ReasonEngagedModelsDeleted},
		{"deletedAt unread", deletedUser(t, struct{}{}), nil, ReasonEngagedModelsDeleted},
	} {
		s, _, db := engagedModelsServer(t, prometheus.NewRegistry(), fx)
		r := engagedModelsRequest(fx.Request.Input, k.user, k.headers)
		_, err := s.computeEngagedModels(r.Context(), r)
		if got := fallback.Reason(err); got != k.reason {
			t.Errorf("%s: reason %q (%v), want %q", k.name, got, err, k.reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements %v; want none", k.name, db.used)
		}
	}
	// A null deletedAt is a live account: served, for the session's own id.
	fx.UserID = 7
	s, _, _ := engagedModelsServer(t, prometheus.NewRegistry(), fx)
	s.EngagedModels.Replica = &testkit.DB{Routes: []testkit.Route{{Match: "", Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows([]string{"modelId", "type"}), nil
	}}}}
	r := engagedModelsRequest(fx.Request.Input, deletedUser(t, nil), nil)
	if out, err := s.computeEngagedModels(r.Context(), r); err != nil || out == nil {
		t.Errorf("deletedAt null: %v, want served", err)
	}
}

// Inputs the schema refuses, or this port does not answer, are handed back before anything is read;
// so is any method but GET.
func TestEngagedModelsInputHandBacks(t *testing.T) {
	fx := mixedCase(t)
	for in, reason := range map[string]string{
		`{"json":{}}`:                                   "input-invalid",
		`{"json":{"modelIds":[]}}`:                      "input-invalid",
		`{"json":{"modelIds":"1"}}`:                     "input-invalid",
		`{"json":{"modelIds":["1"]}}`:                   "input-invalid",
		`{"json":{"ids":[1]}}`:                          "input-unknown-key",
		`{"json":{"modelIds":[1],"x":1}}`:               "input-unknown-key",
		`{"json":{"modelIds":[1.5]}}`:                   engagedmodels.ReasonID,
		`{"json":{"modelIds":[2147483648]}}`:            engagedmodels.ReasonID,
		`{"json":{"modelIds":[3,-2147483649]}}`:         engagedmodels.ReasonID,
		`{"json":{"modelIds":[3,1e300],"authed":true}}`: engagedmodels.ReasonID,
	} {
		s, _, db := engagedModelsServer(t, prometheus.NewRegistry(), fx)
		r := engagedModelsRequest(in, &auth.SessionUser{ID: fx.UserID}, nil)
		_, err := s.computeEngagedModels(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements %v; want none", in, db.used)
		}
	}
	s, _, _ := engagedModelsServer(t, prometheus.NewRegistry(), fx)
	r := engagedModelsRequest(fx.Request.Input, &auth.SessionUser{ID: fx.UserID}, nil)
	r.Method = http.MethodPost
	if _, err := s.computeEngagedModels(r.Context(), r); fallback.Reason(err) != "method" {
		t.Errorf("POST: %v, want the method fallback", err)
	}
}

// An engagement type outside the enum is handed back through the public route, proxied; a failed
// statement is an error, proxied too, and never a partial answer.
func TestEngagedModelsRowHandBacks(t *testing.T) {
	fx := mixedCase(t)
	for _, k := range []struct {
		name   string
		route  testkit.Route
		reason string
	}{
		{"type outside the enum", testkit.Route{Match: "", SQLRows: func(sql string, _ []any) (*testkit.Rows, error) {
			if sql == fx.Expect.Statements[0].SQL {
				return testkit.NewRows([]string{"modelId", "type"}, []any{101, "Recommended"}), nil
			}
			return testkit.NewRows([]string{"modelId", "modelVersionId"}), nil
		}}, engagedmodels.ReasonType},
		{"a failed statement", testkit.Route{Match: "", SQLRows: func(sql string, _ []any) (*testkit.Rows, error) {
			if sql == fx.Expect.Statements[1].SQL {
				return nil, errors.New("replica down")
			}
			return testkit.NewRows([]string{"modelId", "type"}), nil
		}}, "error"},
	} {
		reg := prometheus.NewRegistry()
		s, up, _ := engagedModelsServer(t, reg, fx)
		s.EngagedModels.Replica = &testkit.DB{Routes: []testkit.Route{k.route}}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, engagedModelsRequest(fx.Request.Input, &auth.SessionUser{ID: fx.UserID}, nil))
		if up.calls != 1 || w.Header().Get(ServedByHeader) == ServedByGo {
			t.Errorf("%s: proxied %d times, served by %q; want 1 and not go", k.name, up.calls, w.Header().Get(ServedByHeader))
		}
		l := map[string]string{"feed_endpoint": EndpointEngagedModels, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1 (reasons %v)", k.name, l, v, endpointFallbackReasons(t, reg, EndpointEngagedModels))
		}
	}
}
