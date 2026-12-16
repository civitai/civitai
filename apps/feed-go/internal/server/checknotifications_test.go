package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/checknotifications"
)

// unusedCountClient is a count client for a server whose test never reaches the count (its
// endpoint is never dialled).
func unusedCountClient() *checknotifications.CountClient {
	c, err := checknotifications.NewCountClient("http://127.0.0.1:9", "unused", nil)
	if err != nil {
		panic(err)
	}
	return c
}

// checkNotificationsCase is the golden fixture `full-menu`: every part read, the boxes counted
// through their definitions.
func checkNotificationsCase(t *testing.T) checkNotificationsFixture {
	t.Helper()
	for _, fx := range loadCheckNotificationsFixtures(t) {
		if fx.Name == "full-menu" {
			return fx
		}
	}
	t.Fatal("no check-notifications fixture full-menu")
	return checkNotificationsFixture{}
}

// handedBack requires the request to have been the fallback reason, proxied once, with nothing read
// and the notification service never called.
func handedBack(t *testing.T, name string, reg *prometheus.Registry, up *proxyRecorder, db *checkNotificationsDB, svc *fakeNotifications, reason string) {
	t.Helper()
	if up.calls != 1 || len(db.used) != 0 || len(svc.calls) != 0 {
		t.Errorf("%s: proxied %d times, reads %v, %d count calls; want 1, none, none", name, up.calls, db.used, len(svc.calls))
	}
	l := map[string]string{"feed_endpoint": EndpointCheckNotifications, "mode": "serve", "reason": reason}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
		t.Errorf("%s: fallback%v = %v, want 1 (reasons %v)", name, l, v, endpointFallbackReasons(t, reg, EndpointCheckNotifications))
	}
}

// Off (the default), every request is the `check-notifications-off` fallback, proxied as it came with
// nothing read or called; on without the count client, the replica or the resolver,
// `check-notifications-unconfigured`.
func TestCheckNotificationsOffAndUnconfigured(t *testing.T) {
	fx := checkNotificationsCase(t)
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeCheckNotifications = false }, "check-notifications-off"},
		{"no deps", func(s *Server) { s.CheckNotifications = nil }, "check-notifications-unconfigured"},
		{"no count client", func(s *Server) { s.CheckNotifications.Notifications = nil }, "check-notifications-unconfigured"},
		{"no replica", func(s *Server) { s.CheckNotifications.Replica = nil }, "check-notifications-unconfigured"},
		{"no resolver", func(s *Server) { s.Resolver = nil }, "check-notifications-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, up, db, svc := checkNotificationsServer(t, reg, fx)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, checkNotificationsRequest(fx.Request.Host, fx.Request.Input, &auth.SessionUser{ID: fx.Viewer.ID}, fx.Request.Headers))
		handedBack(t, k.name, reg, up, db, svc, k.reason)
	}
}

// Every request this port does not answer as Node does is handed back by name before anything is read
// or the notification service is called.
func TestCheckNotificationsRouteHandBacks(t *testing.T) {
	fx := checkNotificationsCase(t)
	viewer := &auth.SessionUser{ID: fx.Viewer.ID}
	for _, k := range []struct {
		name    string
		method  string
		input   string
		user    *auth.SessionUser
		headers map[string]string
		mutate  func(*Server)
		reason  string
	}{
		{"signed out", "", fx.Request.Input, nil, nil, nil, ReasonCheckNotificationsSignedOut},
		{"banned", "", fx.Request.Input, &auth.SessionUser{ID: fx.Viewer.ID, Banned: true}, nil, nil, "check-notifications-banned"},
		{"api key", "", fx.Request.Input, &auth.SessionUser{ID: fx.Viewer.ID, APIKey: true}, nil, nil, "check-notifications-api-key"},
		{"moderator", "", fx.Request.Input, &auth.SessionUser{ID: fx.Viewer.ID, IsModerator: true}, nil, nil, "check-notifications-moderator"},
		{"verified bot", "", fx.Request.Input, viewer, map[string]string{verifiedBotHeader: "googlebot"}, nil, "verified-bot"},
		{"post", http.MethodPost, fx.Request.Input, viewer, nil, nil, "method"},
		{"not an envelope", "", `{"authed":true}`, viewer, nil, nil, "input-envelope"},
		{"mystery-box flag not read", "", fx.Request.Input, viewer, nil, func(s *Server) { s.MysteryBoxReader = nil }, ReasonCheckNotificationsMysteryBoxFlagUnknown},
		{"mystery-box flag failed", "", fx.Request.Input, viewer, nil, func(s *Server) { s.MysteryBoxReader = &stubUserFlag{err: errors.New("down")} }, ReasonCheckNotificationsMysteryBoxFlagUnknown},
		{"user-menu-v2 flag not read", "", fx.Request.Input, viewer, nil, func(s *Server) { s.UserMenuV2Reader = nil }, ReasonCheckNotificationsUserMenuFlagUnknown},
		{"user-menu-v2 flag failed", "", fx.Request.Input, viewer, nil, func(s *Server) { s.UserMenuV2Reader = &stubUserFlag{err: errors.New("down")} }, ReasonCheckNotificationsUserMenuFlagUnknown},
		{"country not ASCII", "", fx.Request.Input, viewer, map[string]string{"cf-ipcountry": "ÉS"}, nil, ReasonCheckNotificationsRegionHeader},
	} {
		reg := prometheus.NewRegistry()
		s, up, db, svc := checkNotificationsServer(t, reg, fx)
		if k.mutate != nil {
			k.mutate(s)
		}
		r := checkNotificationsRequest(fx.Request.Host, k.input, k.user, k.headers)
		if k.method != "" {
			r.Method = k.method
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		handedBack(t, k.name, reg, up, db, svc, k.reason)
	}

	// A country header sent twice: Node joins the values.
	reg := prometheus.NewRegistry()
	s, up, db, svc := checkNotificationsServer(t, reg, fx)
	r := checkNotificationsRequest(fx.Request.Host, fx.Request.Input, viewer, nil)
	r.Header.Add("cf-ipcountry", "US")
	r.Header.Add("cf-ipcountry", "DE")
	PublicMux(s).ServeHTTP(httptest.NewRecorder(), r)
	handedBack(t, "country twice", reg, up, db, svc, ReasonCheckNotificationsRegionHeader)
}

// The procedure takes no input: no `input` parameter, an empty object and the web client's `authed`
// are answered alike (the fixture's answer), and the flags are read for the session's user with the
// context Node's flags use.
func TestCheckNotificationsInputShapesServed(t *testing.T) {
	fx := checkNotificationsCase(t)
	for _, input := range []string{"", `{"json":{}}`, `{"json":{"authed":true}}`, `{"json":{"anything":[1,2]}}`} {
		reg := prometheus.NewRegistry()
		s, up, _, _ := checkNotificationsServer(t, reg, fx)
		box := &stubUserFlag{on: true}
		s.MysteryBoxReader = box
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, checkNotificationsRequest(fx.Request.Host, input, &auth.SessionUser{ID: fx.Viewer.ID}, fx.Request.Headers))
		if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody {
			t.Errorf("input %q: status %d, proxied %d, body %s; want 200, 0, the fixture's", input, w.Code, up.calls, w.Body.String())
		}
		calls := box.asked()
		if len(calls) != 1 || calls[0].entityID != strconv.Itoa(fx.Viewer.ID) || calls[0].ctx["userId"] != strconv.Itoa(fx.Viewer.ID) {
			t.Errorf("input %q: mystery-box read %+v, want once for user %d", input, calls, fx.Viewer.ID)
		}
	}
}

// requestServableLevels for a session: no host is PG; a host where mature content is not viewable
// (green, an unknown host, or a restricted region) is PG/PG13; otherwise every level.
func TestCheckNotificationsLevels(t *testing.T) {
	s := &Server{Hosts: remixHosts, RegionRules: []browsing.RegionRule{{Region: "GB"}}}
	for _, k := range []struct {
		host, country string
		want          int
	}{
		{"", "", browsing.PublicLevels},
		{"green.example.test", "", browsing.SFWLevels},
		{"unknown.example.test", "", browsing.SFWLevels},
		{"red.example.test", "", browsing.AllLevels},
		{"blue.example.test", "US", browsing.AllLevels},
		{"red.example.test", "GB", browsing.SFWLevels},
	} {
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+ProcedureCheckNotifications, nil)
		r.Host = k.host
		if k.country != "" {
			r.Header.Set("cf-ipcountry", k.country)
		}
		if got := s.checkNotificationsLevels(r); got != k.want {
			t.Errorf("host %q country %q: levels %d, want %d", k.host, k.country, got, k.want)
		}
	}
}

// The request's own budget ending is the `deadline` fallback, never a degraded zero: a notification
// service slower than the budget hands the request back (Node then answers it in full).
func TestCheckNotificationsBudgetIsNotADegrade(t *testing.T) {
	fx := checkNotificationsCase(t)
	reg := prometheus.NewRegistry()
	s, up, _, _ := checkNotificationsServer(t, reg, fx)
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(2 * time.Second):
		}
	}))
	defer slow.Close()
	c, err := checknotifications.NewCountClient(slow.URL, checkNotificationsToken, nil)
	if err != nil {
		t.Fatal(err)
	}
	s.CheckNotifications.Notifications = c
	s.RequestBudget = 200 * time.Millisecond
	PublicMux(s).ServeHTTP(httptest.NewRecorder(), checkNotificationsRequest(fx.Request.Host, fx.Request.Input, &auth.SessionUser{ID: fx.Viewer.ID}, fx.Request.Headers))
	if up.calls != 1 {
		t.Errorf("proxied %d times, want 1", up.calls)
	}
	l := map[string]string{"feed_endpoint": EndpointCheckNotifications, "mode": "serve", "reason": "deadline"}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
		t.Errorf("fallback%v = %v, want 1 (reasons %v)", l, v, endpointFallbackReasons(t, reg, EndpointCheckNotifications))
	}
	for _, part := range checknotifications.Parts {
		l := map[string]string{"feed_endpoint": EndpointCheckNotifications, "part": part}
		if v, _ := metricValue(t, reg, "feed_go_check_notifications_degraded_total", l); v != 0 {
			t.Errorf("degraded%v = %v, want 0", l, v)
		}
	}
}

// The package's hand-backs reach the route by name: an event's box, and a count answer Node reads with
// a TypeError, each proxied with nothing answered.
func TestCheckNotificationsServeHandBacks(t *testing.T) {
	fx := checkNotificationsCase(t)
	for _, k := range []struct {
		name   string
		mutate func(*checkNotificationsFixture)
		reason string
	}{
		{"event box", func(f *checkNotificationsFixture) {
			def := *f.Prisma.ItemDefinition
			def.Rows = append(def.Rows[:0:0], def.Rows...)
			def.Rows[1].Params = []byte(`{"event":"holiday","emptyRule":"keep"}`)
			f.Prisma.ItemDefinition = &def
		}, checknotifications.ReasonEventBox},
		{"count not a list", func(f *checkNotificationsFixture) {
			f.Notifications.Attempts = f.Notifications.Attempts[:1:1]
			f.Notifications.Attempts[0].Body = `{"count":1}`
		}, checknotifications.ReasonCountAnswer},
		{"count empty body", func(f *checkNotificationsFixture) {
			f.Notifications.Attempts = f.Notifications.Attempts[:1:1]
			f.Notifications.Attempts[0].Body = ``
		}, checknotifications.ReasonCountAnswer},
		{"category all", func(f *checkNotificationsFixture) {
			f.Notifications.Attempts = f.Notifications.Attempts[:1:1]
			f.Notifications.Attempts[0].Body = `[{"category":"All","count":1}]`
		}, checknotifications.ReasonCountCategory},
		{"count fraction", func(f *checkNotificationsFixture) {
			f.Notifications.Attempts = f.Notifications.Attempts[:1:1]
			f.Notifications.Attempts[0].Body = `[{"category":"Comment","count":1.5}]`
		}, checknotifications.ReasonCountValue},
	} {
		f := fx
		f.Notifications.Attempts = slices.Clone(fx.Notifications.Attempts)
		k.mutate(&f)
		reg := prometheus.NewRegistry()
		s, up, _, _ := checkNotificationsServer(t, reg, f)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, checkNotificationsRequest(f.Request.Host, f.Request.Input, &auth.SessionUser{ID: f.Viewer.ID}, f.Request.Headers))
		if up.calls != 1 || strings.Contains(w.Body.String(), `"all"`) {
			t.Errorf("%s: proxied %d times, body %s; want handed back", k.name, up.calls, w.Body.String())
		}
		l := map[string]string{"feed_endpoint": EndpointCheckNotifications, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1 (reasons %v)", k.name, l, v, endpointFallbackReasons(t, reg, EndpointCheckNotifications))
		}
	}
}
