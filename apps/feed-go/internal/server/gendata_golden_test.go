package server

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/flipt"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_V1_IMAGES_SERVE_META_VIEWER and FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED, held to the REAL
// Node handler through testdata/golden/v1-images-meta/cases.json. Node's run of that handler over every
// case (src/tests/api/v1/images/index.test.ts) went with the handler (DESIGN.md §20.5), so the file is
// now a frozen record of Node's answers.

type v1MetaGoldenCase struct {
	Name   string `json:"name"`
	Viewer *struct {
		ID         int    `json:"id"`
		Credential string `json:"credential"`
	} `json:"viewer"`
	Flag   bool              `json:"flag"`
	Query  map[string]string `json:"query"`
	Count  int64             `json:"count"`
	TTL    int64             `json:"ttl"`
	Expect struct {
		Status  int               `json:"status"`
		Counted *string           `json:"counted"`
		Headers map[string]string `json:"headers"`
		Body    string            `json:"body"`
		ETag    string            `json:"etag"`
	} `json:"expect"`
}

type v1MetaGolden struct {
	Now   time.Time          `json:"now"`
	IP    string             `json:"ip"`
	Cases []v1MetaGoldenCase `json:"cases"`
}

func loadV1MetaGolden(t *testing.T) v1MetaGolden {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(goldenDir, "v1-images-meta", "cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var g v1MetaGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Cases) == 0 {
		t.Fatal("control: no cases")
	}
	return g
}

// fakeViewerFlag is GenerationDataViewer: one answer for every viewer, and each evaluation recorded.
type fakeViewerFlag struct {
	on    bool
	err   error
	calls []fakeViewerCall
}

type fakeViewerCall struct {
	entity string
	ctx    map[string]string
}

func (f *fakeViewerFlag) Enabled(_ context.Context, entity string, ctx map[string]string) (bool, error) {
	f.calls = append(f.calls, fakeViewerCall{entity, maps.Clone(ctx)})
	return f.on, f.err
}

// v1MetaGoldenServer is the public images route with both switches on, the case's window seeded so
// this request's INCR reads c.Count, the anonymous evaluation the OPPOSITE of the viewer's for a
// signed-in case (so only the per-viewer evaluation can produce the answer) and the case's for a
// signed-out one, and a compute that resolves the case's viewer and runs the real decision.
func v1MetaGoldenServer(t *testing.T, reg *prometheus.Registry, g v1MetaGolden, c v1MetaGoldenCase, on bool) (*Server, *v1Upstream, *fakeRate, *fakeViewerFlag, string) {
	t.Helper()
	s, up, _ := serveV1ImagesServer(t, reg, true)
	key := "public-api:rate-limit:images-meta:ip:" + g.IP
	var user *auth.SessionUser
	if c.Viewer != nil {
		user = &auth.SessionUser{ID: c.Viewer.ID, APIKey: c.Viewer.Credential == "key"}
		key = "public-api:rate-limit:images-meta:user:" + strconv.Itoa(c.Viewer.ID)
	}
	rate := newFakeRate()
	if c.Count > 1 {
		rate.counts[key] = c.Count - 1
	}
	if c.TTL > 0 {
		rate.expires[key] = time.Duration(c.TTL) * time.Second
	}
	anon := c.Flag
	if user != nil {
		anon = !c.Flag
	}
	var colorsOn []string
	if anon {
		colorsOn = []string{"", "green", "blue", "red"}
	}
	viewer := &fakeViewerFlag{on: c.Flag}
	s.V1MetaRate = rate
	s.GenerationData = gateWith(t, colorsOn)
	s.GenerationDataViewer = viewer
	s.V1ImagesServeMetaViewer = on
	s.V1ImagesAnswerMetaRateLimited = on
	s.v1MetaNow = func() time.Time { return g.Now }
	s.V1ImagesAnswerPageLimit = true
	s.computeV1Fn = func(ctx context.Context, r *http.Request) (*computed, error) {
		mark, err := s.v1MetaDecision(ctx, r, user, true)
		if err != nil {
			return nil, err
		}
		if c.Query["page"] != "" {
			// The paging guard's 429 feed.ServeV1 returns past the decision, marked as computeV1For
			// marks it (TestV1WithMetaFixedAnswerCarriesCharge holds computeV1For to that).
			return nil, withV1MetaCharge(nodeanswer.Wrap(fallback.New("v1-page-limit"), nodeanswer.Answer{
				Kind: nodeanswer.V1ImagesPageLimit, Status: http.StatusTooManyRequests, Body: []byte(nodeanswer.PageLimitBody),
			}), mark, user)
		}
		out := &computed{payload: []byte(v1ListBody)}
		if mark {
			out.v1Meta = &v1MetaCharge{user: user}
		}
		return out, nil
	}
	return s, up, rate, viewer, key
}

func v1MetaGoldenRequest(g v1MetaGolden, c v1MetaGoldenCase) *http.Request {
	target := "/api/v1/images?limit=10&withMeta=true"
	if c.Query != nil {
		q := url.Values{}
		for k, v := range c.Query {
			q.Set(k, v)
		}
		target = "/api/v1/images?" + q.Encode()
	}
	return methodRequest(http.MethodGet, target, nil, map[string]string{"Cf-Connecting-Ip": g.IP})
}

// Every golden case, both switches on: Node's status; the window Node counts, counted once (or none);
// a 429 with Node's body, Retry-After, Cache-Control and Next's ETag over that body, nothing proxied;
// a signed-in or keyed viewer evaluated as its user (entity its id, its context signed in). Red before
// the switches: a signed-in case was decided by the anonymous evaluation (seeded the opposite here),
// and an over-limit case was handed back.
func TestV1MetaMatchesNodeGolden(t *testing.T) {
	g := loadV1MetaGolden(t)
	seen := map[int]int{}
	for _, c := range g.Cases {
		reg := prometheus.NewRegistry()
		s, up, rate, viewer, key := v1MetaGoldenServer(t, reg, g, c, true)
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, v1MetaGoldenRequest(g, c))
		seen[c.Expect.Status]++
		if w.Code != c.Expect.Status {
			t.Errorf("%s: status %d, want Node's %d (proxied %d)", c.Name, w.Code, c.Expect.Status, up.count())
			continue
		}
		if up.count() != 0 {
			t.Errorf("%s: proxied %d, want 0", c.Name, up.count())
		}
		wantCount := c.Count - 1
		if c.Count <= 1 {
			wantCount = 0
		}
		if c.Expect.Counted != nil {
			if *c.Expect.Counted != key {
				t.Fatalf("%s: golden key %q, harness key %q", c.Name, *c.Expect.Counted, key)
			}
			wantCount = c.Count
		}
		if got := rate.count(key); got != wantCount {
			t.Errorf("%s: window %d, want %d", c.Name, got, wantCount)
		}
		if c.Viewer != nil {
			id := strconv.Itoa(c.Viewer.ID)
			if len(viewer.calls) != 1 || viewer.calls[0].entity != id ||
				viewer.calls[0].ctx["userId"] != id || viewer.calls[0].ctx["isLoggedIn"] != "true" {
				t.Errorf("%s: evaluations %+v, want one as user %s", c.Name, viewer.calls, id)
			}
		} else if len(viewer.calls) != 0 {
			t.Errorf("%s: a signed-out request was evaluated per viewer: %+v", c.Name, viewer.calls)
		}
		if c.Expect.Status != http.StatusTooManyRequests {
			if w.Body.String() != v1ListBody {
				t.Errorf("%s: body %q, want the computed page", c.Name, w.Body.String())
			}
			continue
		}
		if got := w.Body.String(); got != c.Expect.Body {
			t.Errorf("%s: body\n  %s\nwant Node's\n  %s", c.Name, got, c.Expect.Body)
		}
		if c.Expect.Headers == nil {
			// An answer whose headers the handler leaves to the endpoint wrapper (the paging 429).
			if got := w.Header().Get("ETag"); got != c.Expect.ETag {
				t.Errorf("%s: ETag %q, want Next's %q", c.Name, got, c.Expect.ETag)
			}
		} else {
			want := restHeaders(map[string]string{"etag": c.Expect.ETag, "content-type": "application/json; charset=utf-8"})
			maps.Copy(want, c.Expect.Headers)
			if got := responseHeaders(w.Header()); !maps.Equal(got, want) {
				t.Errorf("%s: headers\n  %v\nwant\n  %v", c.Name, got, want)
			}
		}
		if fixedCount(t, reg, EndpointV1Images) != 1 {
			t.Errorf("%s: not counted fixed_answer", c.Name)
		}
	}
	if seen[http.StatusOK] == 0 || seen[http.StatusTooManyRequests] == 0 {
		t.Fatalf("control: outcomes %v, want both 200 and 429", seen)
	}
}

// With both switches off, the cases they decide are handed back as before: a signed-in or keyed
// caller whose anonymous evaluation is on (`generation-data-viewer`), and a signed-out caller past its
// window (`v1-images-meta-rate-limited`, its window not counted here). Nothing is evaluated per viewer.
func TestV1MetaGoldenSwitchesOffHandBack(t *testing.T) {
	g := loadV1MetaGolden(t)
	handedBack := 0
	for _, c := range g.Cases {
		reg := prometheus.NewRegistry()
		s, up, rate, viewer, key := v1MetaGoldenServer(t, reg, g, c, false)
		before := rate.count(key)
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, v1MetaGoldenRequest(g, c))
		if len(viewer.calls) != 0 {
			t.Errorf("%s: evaluated per viewer with the switch off", c.Name)
		}
		var reason string
		switch {
		case c.Viewer != nil && !c.Flag:
			// The anonymous evaluation (seeded the opposite) is on.
			reason = "generation-data-viewer"
		case c.Viewer == nil && c.Expect.Headers["retry-after"] != "":
			reason = "v1-images-meta-rate-limited"
		default:
			continue
		}
		handedBack++
		if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Images, reason) != 1 {
			t.Errorf("%s: code %d proxied %d, want the %s hand-back", c.Name, w.Code, up.count(), reason)
		}
		if rate.count(key) != before {
			t.Errorf("%s: counted here (%d -> %d)", c.Name, before, rate.count(key))
		}
	}
	if handedBack < 2 {
		t.Fatalf("control: %d cases reached a hand-back", handedBack)
	}
}

// The per-viewer evaluation is the one getFeatureFlags({ user, req }) makes: entity the user's id,
// buildFliptContext(user, host) (the session's targeting properties, `domain` for a colored host).
// A failed read is decided on the per-color answer (TestV1MetaViewerUnreadAnsweredOnTheColorAnswer);
// the table below sets every color answer off (gateWith(t, nil)), so its "read failed" row is the off arm: uncounted. A moderator on a credential short of the full
// scope is evaluated as a plain user (`isModerator` false), as applySessionScope withholds the flag from
// the session Node evaluates. A flag Flipt does not have is off.
func TestV1MetaViewerEvaluation(t *testing.T) {
	ctx := context.Background()
	r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/v1/images?withMeta=true", nil)
	r.Host = "red.example.test"
	tier := "gold"
	user := &auth.SessionUser{ID: 9, Tier: &tier, IsEarlyAdopter: true, Onboarding: 16}
	newServer := func(f *fakeViewerFlag) *Server {
		return &Server{
			GenerationData: gateWith(t, nil), GenerationDataViewer: f, V1ImagesServeMetaViewer: true,
			Hosts: browsing.HostColors{"red": {"red.example.test"}}, V1MetaRate: newFakeRate(),
			FliptDeploymentID: "deploy-7",
		}
	}
	f := &fakeViewerFlag{on: true}
	mark, err := newServer(f).v1MetaDecision(ctx, r, user, true)
	if err != nil || !mark {
		t.Fatalf("on: mark=%v err=%v, want marked", mark, err)
	}
	want := map[string]string{
		"userId": "9", "isModerator": "false", "tier": "gold", "isLoggedIn": "true", "isMember": "true",
		"isEarlyAdopter": "true", "appBuilderApproved": "false", "isInCreatorProgram": "true",
		"deploymentId": "deploy-7", "domain": "red",
	}
	if len(f.calls) != 1 || f.calls[0].entity != "9" || !maps.Equal(f.calls[0].ctx, want) {
		t.Fatalf("evaluations %+v, want entity 9 with %v", f.calls, want)
	}
	for _, c := range []struct {
		name   string
		f      *fakeViewerFlag
		user   *auth.SessionUser
		full   bool
		mark   bool
		reason string
	}{
		{"off", &fakeViewerFlag{}, user, true, false, ""},
		{"not in flipt", &fakeViewerFlag{err: flipt.ErrFlagNotFound}, user, true, false, ""},
		{"read failed: served uncounted", &fakeViewerFlag{err: errors.New("flipt down")}, user, true, false, ""},
		{"moderator, scoped key: evaluated as a plain user", &fakeViewerFlag{on: true}, &auth.SessionUser{ID: 9, IsModerator: true, APIKey: true}, false, true, ""},
		{"moderator, full", &fakeViewerFlag{on: true}, &auth.SessionUser{ID: 9, IsModerator: true}, true, true, ""},
	} {
		mark, err := newServer(c.f).v1MetaDecision(ctx, r, c.user, c.full)
		if mark != c.mark || fallback.Reason(err) != c.reason {
			t.Errorf("%s: mark=%v err=%v, want %v %q", c.name, mark, err, c.mark, c.reason)
		}
	}
	// The scoped moderator's evaluation context reads isModerator false; a full credential's, true.
	for _, c := range []struct {
		full bool
		want string
	}{{false, "false"}, {true, "true"}} {
		mf := &fakeViewerFlag{on: true}
		mod := &auth.SessionUser{ID: 9, IsModerator: true, APIKey: true}
		if _, err := newServer(mf).v1MetaDecision(ctx, r, mod, c.full); err != nil {
			t.Fatalf("moderator, full %v: %v", c.full, err)
		}
		if len(mf.calls) != 1 || mf.calls[0].ctx["isModerator"] != c.want {
			t.Fatalf("moderator, full %v: evaluations %+v, want isModerator %s", c.full, mf.calls, c.want)
		}
		if !mod.IsModerator {
			t.Fatal("the caller's user was changed: it may be a cache's, shared")
		}
	}
	// A banned session is signed out on this route: decided by the anonymous evaluation, never per viewer.
	b := &fakeViewerFlag{on: true}
	s := newServer(b)
	s.GenerationData = gateWith(t, []string{"red"})
	r.Header.Set("Cf-Connecting-Ip", "203.0.113.7")
	if mark, err := s.v1MetaDecision(ctx, r, &auth.SessionUser{ID: 9, Banned: true}, true); err != nil || !mark || len(b.calls) != 0 {
		t.Fatalf("banned: mark=%v err=%v evaluations=%d, want the signed-out mark", mark, err, len(b.calls))
	}
}

// ttlDownRate is a store whose TTL reads fail after the count.
type ttlDownRate struct{ *fakeRate }

func (f ttlDownRate) TTL(ctx context.Context, key string) *redis.DurationCmd {
	cmd := redis.NewDurationCmd(ctx, time.Second, "ttl", key)
	cmd.SetErr(errors.New("down"))
	return cmd
}

// Past the ceiling after the compute (the window filled meanwhile), with the 429 switch: Node's 429 and
// the count kept, as checkFixedWindowWith keeps it. A TTL that cannot be read is Node's fail-open: served,
// still counted. Off: refunded and handed back, as before.
func TestChargeV1MetaAnswersPastCeiling(t *testing.T) {
	ctx := context.Background()
	r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/v1/images?withMeta=true", nil)
	r.Header.Set("Cf-Connecting-Ip", "203.0.113.7")
	key := "public-api:rate-limit:images-meta:ip:203.0.113.7"
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	rate := newFakeRate()
	rate.counts[key], rate.expires[key] = 30, 9*time.Second
	s := &Server{V1MetaRate: rate, V1ImagesAnswerMetaRateLimited: true, v1MetaNow: func() time.Time { return now }}
	err := s.chargeV1Meta(ctx, r, nil)
	a, ok := nodeanswer.From(err)
	if !ok || a.Kind != nodeanswer.V1ImagesMetaRateLimited || a.RetryAfter != "9" || fallback.Reason(err) != "v1-images-meta-rate-limited" {
		t.Fatalf("%v (%+v), want the 429 over the rate-limited hand-back", err, a)
	}
	if !json.Valid(a.Body) || rate.count(key) != 31 {
		t.Fatalf("body %s, count %d: want valid JSON and the count kept", a.Body, rate.count(key))
	}
	down := ttlDownRate{newFakeRate()}
	down.counts[key] = 30
	if err := (&Server{V1MetaRate: down, V1ImagesAnswerMetaRateLimited: true}).chargeV1Meta(ctx, r, nil); err != nil || down.count(key) != 31 {
		t.Fatalf("ttl unreadable: %v count %d, want served and counted", err, down.count(key))
	}
	off := newFakeRate()
	off.counts[key] = 30
	if err := (&Server{V1MetaRate: off}).chargeV1Meta(ctx, r, nil); fallback.Reason(err) != "v1-images-meta-rate-limited" || off.count(key) != 30 {
		t.Fatalf("switch off: %v count %d, want the hand-back refunded", err, off.count(key))
	}
	if _, ok := nodeanswer.From(s.chargeV1Meta(ctx, r, nil)); !ok {
		t.Fatal("control: a second request past the ceiling is not answered")
	}
}

// fullReadRate reads every window as full, whatever it counts: the window turned over between the
// precheck's read and its count.
type fullReadRate struct{ *fakeRate }

func (f fullReadRate) Get(ctx context.Context, key string) *redis.StringCmd {
	cmd := redis.NewStringCmd(ctx, "get", key)
	cmd.SetVal("30")
	return cmd
}

// A precheck that reads a full window, with the 429 switch, counts as Node does: a window that turned
// over meanwhile (the count lands within the ceiling) is taken back and left to the charge after the
// compute, nothing left behind.
func TestPrecheckV1MetaWindowTurnedOver(t *testing.T) {
	ctx := context.Background()
	r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/v1/images?withMeta=true", nil)
	r.Header.Set("Cf-Connecting-Ip", "203.0.113.7")
	rate := fullReadRate{newFakeRate()}
	s := &Server{V1MetaRate: rate, V1ImagesAnswerMetaRateLimited: true}
	charge, err := s.precheckV1Meta(ctx, r, nil)
	if err != nil || !charge {
		t.Fatalf("charge=%v err=%v, want the compute to go on, counted after", charge, err)
	}
	rate.mu.Lock()
	defer rate.mu.Unlock()
	if len(rate.counts) != 0 {
		t.Fatalf("left behind: %v", rate.counts)
	}
}

// The 429 body is sendRestRateLimited's JSON.stringify, retryAt in Date.toISOString's form (UTC,
// milliseconds) whatever the clock's zone or sub-millisecond part.
func TestV1MetaRateLimitedAnswerBody(t *testing.T) {
	loc := time.FixedZone("x", -5*3600)
	now := time.Date(2026, 12, 7, 7, 0, 0, 123456789, loc)
	a := v1MetaRateLimitedAnswer(17, now)
	want := `{"error":"Rate limit exceeded, please retry shortly.","message":"Rate limit exceeded, please retry shortly.","code":"TOO_MANY_REQUESTS","rateLimit":{"retryAfterSeconds":17,"retryAt":"2026-12-07T12:00:17.123Z"}}`
	if string(a.Body) != want || a.RetryAfter != "17" || a.CacheControl != "no-store, max-age=0" || a.Status != http.StatusTooManyRequests {
		t.Fatalf("%+v\nbody %s\nwant %s", a, a.Body, want)
	}
}

// computeV1For marks an answer of Node's own that comes after the images-meta decision (the paging
// guard's 429 here) with the count it decided (withV1MetaCharge), so the public route can count it as
// Node does; a request not marked (the flag off) carries no mark. Red before the fix: unmarked.
func TestV1WithMetaFixedAnswerCarriesCharge(t *testing.T) {
	fx := goldenLoad(t, filepath.Join(goldenDir, "v1-images", "with-meta-feed-flat.json"))
	for _, on := range []bool{true, false} {
		env := goldenSetup(t, fx)
		var colors []string
		if on {
			colors = []string{"", "green", "blue", "red"}
		}
		env.server.GenerationData = gateWith(t, colors)
		env.server.V1MetaRate = newFakeRate()
		ctx := context.Background()
		r, err := SyntheticV1Request(ctx, ShadowRequest{Input: "withMeta=true&limit=10&page=200", Path: fx.Request.Path, Headers: env.headers})
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Cf-Connecting-Ip", "203.0.113.7")
		_, err = env.server.computeV1For(ctx, r, true)
		a, ok := nodeanswer.From(err)
		if !ok || a.Kind != nodeanswer.V1ImagesPageLimit {
			t.Fatalf("on=%v: %v, want the paging 429", on, err)
		}
		var marked *v1MetaChargedError
		if got := errors.As(err, &marked); got != on {
			t.Fatalf("on=%v: marked=%v", on, got)
		}
		if on && marked.charge.user != nil {
			t.Fatalf("signed out: marked for user %+v", marked.charge.user)
		}
	}
}

// The public route counts a marked fixed answer it writes: under the ceiling the answer is written and
// counted once; at the ceiling Node's 429 replaces it (the count kept), or with the 429 switch off it
// is refunded and handed back; a fixed answer whose switch is off is handed back uncounted (Node
// counts it). Red before the fix: never counted.
func TestV1ImagesServeChargesMarkedFixedAnswer(t *testing.T) {
	key := "public-api:rate-limit:images-meta:ip:203.0.113.7"
	pageLimit := nodeanswer.Wrap(fallback.New("v1-page-limit"), nodeanswer.Answer{
		Kind: nodeanswer.V1ImagesPageLimit, Status: http.StatusTooManyRequests, Body: []byte(nodeanswer.PageLimitBody),
	})
	for _, c := range []struct {
		name           string
		seed           int64
		pageOn, rateOn bool
		code           int
		body           string
		count          int64
		proxied        int
	}{
		{"under the ceiling", 4, true, true, 429, nodeanswer.PageLimitBody, 5, 0},
		{"at the ceiling, 429 on", 30, true, true, 429, "Rate limit exceeded", 31, 0},
		{"at the ceiling, 429 off", 30, true, false, http.StatusTeapot, "", 30, 1},
		{"page answer off", 4, false, true, http.StatusTeapot, "", 4, 1},
	} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		rate := newFakeRate()
		rate.counts[key], rate.expires[key] = c.seed, 20*time.Second
		s.V1MetaRate = rate
		s.V1ImagesAnswerPageLimit, s.V1ImagesAnswerMetaRateLimited = c.pageOn, c.rateOn
		s.computeV1Fn = func(context.Context, *http.Request) (*computed, error) {
			return nil, withV1MetaCharge(pageLimit, true, nil)
		}
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?withMeta=true&page=200", nil,
			map[string]string{"Cf-Connecting-Ip": "203.0.113.7"}))
		if w.Code != c.code || up.count() != c.proxied || rate.count(key) != c.count {
			t.Errorf("%s: code %d proxied %d count %d, want %d %d %d", c.name, w.Code, up.count(), rate.count(key), c.code, c.proxied, c.count)
		}
		if c.body != "" && !strings.Contains(w.Body.String(), c.body) {
			t.Errorf("%s: body %q, want %q", c.name, w.Body.String(), c.body)
		}
	}
	// Unmarked (the flag off for the caller): written, never counted.
	reg := prometheus.NewRegistry()
	s, _, _ := serveV1ImagesServer(t, reg, true)
	rate := newFakeRate()
	s.V1MetaRate, s.V1ImagesAnswerPageLimit = rate, true
	s.computeV1Fn = func(context.Context, *http.Request) (*computed, error) {
		return nil, withV1MetaCharge(pageLimit, false, nil)
	}
	w := httptest.NewRecorder()
	s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?withMeta=true&page=200", nil,
		map[string]string{"Cf-Connecting-Ip": "203.0.113.7"}))
	if w.Code != 429 || rate.charged() != 0 {
		t.Fatalf("unmarked: code %d counted %d, want 429 and nothing counted", w.Code, rate.charged())
	}
}
