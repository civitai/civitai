package server

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/flipt"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
)

// generationDataRequiresLogin (the Node app's flag, civitai/civitai#11617): while it is on for a
// request's site, a signed-out image.getInfinite answers without `metaSelect`, and a served
// `/api/v1/images?withMeta=true` is counted against Node's `images-meta` limit. Off, nothing changes.

// gateWith is a gate whose switch for each color has read once: on for the colors in on, off for the
// rest, and never read (unknown) for the colors in unread.
func gateWith(t *testing.T, on []string, unread ...string) *GenerationDataGate {
	t.Helper()
	g := NewGenerationDataGate(func(_ context.Context, color string) (bool, error) {
		for _, c := range unread {
			if c == color {
				return false, errors.New("flipt down")
			}
		}
		for _, c := range on {
			if c == color {
				return true, nil
			}
		}
		return false, nil
	})
	for _, sw := range g.Switches() {
		sw.Refresh(context.Background())
	}
	return g
}

// The `domain` the flag is evaluated with is the Node app's getRequestBoardDomainColor for the host
// (testdata/golden/home-block/hosts.json, written from the real function by gen-home-block.mjs),
// including a blue alias whose blue primary is the red host resolving red; a host with a port, which
// Node matches to no color, has none.
func TestGenerationDataColorMatchesNode(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(goldenDir, "home-block", "hosts.json"))
	if err != nil {
		t.Fatal(err)
	}
	var tab struct {
		Env   map[string]string `json:"env"`
		Hosts []struct {
			Host   string  `json:"host"`
			Domain *string `json:"domain"`
		} `json:"hosts"`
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
	seen := map[string]int{}
	for _, h := range tab.Hosts {
		want := ""
		if h.Domain != nil {
			want = *h.Domain
		}
		if got := GenerationDataColor(h.Host, hosts, primaries); got != want {
			t.Errorf("%q: %q, want Node's %q", h.Host, got, want)
		}
		seen[want]++
		if strings.Contains(h.Host, ":") {
			seen["port"]++
		}
	}
	// Positive controls: the table reaches every answer, a ported host and the red-alias rule.
	for _, k := range []string{"green", "red", "", "port"} {
		if seen[k] == 0 {
			t.Errorf("hosts.json has no host answered %q", k)
		}
	}
	if got := GenerationDataColor("blue-alias.example.test", hosts, primaries); got != "red" {
		t.Fatalf("a blue alias of the red primary: %q, want red", got)
	}
}

// The context is buildFliptContext() for a signed-out request with the `domain` getFeatureFlags adds.
func TestGenerationDataContext(t *testing.T) {
	for _, c := range []struct {
		color, deployment string
		want              map[string]string
	}{
		{"red", "", map[string]string{"isLoggedIn": "false", "domain": "red"}},
		{"green", "deploy-7", map[string]string{"isLoggedIn": "false", "domain": "green", "deploymentId": "deploy-7"}},
		{"", "", map[string]string{"isLoggedIn": "false"}},
	} {
		if got := GenerationDataContext(c.color, c.deployment); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%q/%q: %v, want %v", c.color, c.deployment, got, c.want)
		}
	}
}

// Each color is its own evaluation: on, known off (a flag Flipt does not have included), or unknown
// (never read). No gate is off.
func TestGenerationDataGateState(t *testing.T) {
	g := NewGenerationDataGate(func(_ context.Context, color string) (bool, error) {
		switch color {
		case "red":
			return true, nil
		case "green":
			return false, nil
		case "blue":
			return false, flipt.ErrFlagNotFound
		}
		return false, errors.New("flipt down")
	})
	for _, sw := range g.Switches() {
		sw.Refresh(context.Background())
	}
	for color, want := range map[string]generationDataState{
		"red": generationDataOn, "green": generationDataOff, "blue": generationDataOff, "": generationDataUnknown,
	} {
		if got := g.state(color); got != want {
			t.Errorf("%q: %v, want %v", color, got, want)
		}
	}
	var none *GenerationDataGate
	if none.state("red") != generationDataOff {
		t.Fatal("no gate must read off")
	}
}

// Node's imageFeedInputForViewer: signed out with the flag on, no metaSelect; signed in, or the flag
// off, kept. Unknown, a signed-out request is handed back. A banned session, which Node evaluates as
// its user, is handed back unless the anonymous answer is off.
func TestInfiniteMetaSelectDecision(t *testing.T) {
	for _, c := range []struct {
		state            generationDataState
		signedIn, banned bool
		keep             bool
		reason           string
	}{
		{generationDataOn, false, false, false, ""},
		{generationDataOn, true, false, true, ""},
		{generationDataOff, false, false, true, ""},
		{generationDataUnknown, false, false, false, "generation-data-flag"},
		{generationDataUnknown, true, false, true, ""},
		{generationDataOn, false, true, false, "generation-data-viewer"},
		{generationDataUnknown, false, true, false, "generation-data-viewer"},
		{generationDataOff, false, true, true, ""},
	} {
		keep, err := infiniteMetaSelect(c.state, c.signedIn, c.banned)
		if keep != c.keep || fallback.Reason(err) != c.reason {
			t.Errorf("%v signedIn=%v banned=%v: keep=%v err=%v, want %v %q", c.state, c.signedIn, c.banned, keep, err, c.keep, c.reason)
		}
	}
}

// withoutMeta is Node's answer for the fixture's request without `metaSelect`: every image's `meta`
// null, everything else as recorded.
func withoutMeta(t *testing.T, envelope []byte) []byte {
	t.Helper()
	var env map[string]any
	if err := json.Unmarshal(envelope, &env); err != nil {
		t.Fatal(err)
	}
	items := env["json"].(map[string]any)["items"].([]any)
	withMeta := 0
	for _, it := range items {
		m := it.(map[string]any)
		if m["meta"] != nil {
			withMeta++
		}
		m["meta"] = nil
	}
	if withMeta == 0 {
		t.Fatal("control: the fixture's answer carries no meta to withhold")
	}
	out, err := json.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// A signed-out image.getInfinite asking for `metaSelect` (include-meta-select-served, on the blue
// host): with the flag on for blue, the page is served with every `meta` null and nothing else
// changed; known off, the answer is byte-identical to the one with no gate at all; never read, the
// request is handed back. The flag on for another color changes nothing here.
func TestInfiniteMetaSelectGenerationDataGate(t *testing.T) {
	fx := goldenLoad(t, filepath.Join(goldenDir, "infinite", "include-meta-select-served.json"))
	compute := func(g *GenerationDataGate) (*computed, error) {
		env := goldenSetup(t, fx)
		env.server.GenerationData = g
		ctx := context.Background()
		r, err := SyntheticInfiniteRequest(ctx, ShadowRequest{Input: fx.Request.Input, Headers: env.headers})
		if err != nil {
			t.Fatal(err)
		}
		return env.server.computeInfinite(ctx, r)
	}
	base, err := compute(nil)
	if err != nil {
		t.Fatalf("no gate: %v", err)
	}
	on, err := compute(gateWith(t, []string{"blue"}))
	if err != nil {
		t.Fatalf("on: %v (reason %q)", err, fallback.Reason(err))
	}
	rep, err := shadow.Compare(on.payload, withoutMeta(t, fx.Expect.Envelope))
	if err != nil {
		t.Fatal(err)
	}
	goldenReport(t, rep, on.payload)
	for name, g := range map[string]*GenerationDataGate{"off": gateWith(t, nil), "on elsewhere": gateWith(t, []string{"red", "green", ""})} {
		c, err := compute(g)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if string(c.payload) != string(base.payload) {
			t.Fatalf("%s: the answer differs from the one with no gate", name)
		}
	}
	if _, err := compute(gateWith(t, nil, "blue")); fallback.Reason(err) != "generation-data-flag" {
		t.Fatalf("unknown: %v, want the generation-data-flag hand-back", err)
	}
}

// computeV1For marks a served `withMeta=true` answer for the count only while the flag is on; the
// shadow (serving false) never does. Unknown, the served request is handed back.
func TestV1WithMetaGenerationDataMark(t *testing.T) {
	fx := goldenLoad(t, filepath.Join(goldenDir, "v1-images", "with-meta-feed-flat.json"))
	compute := func(g *GenerationDataGate, serving bool) (*computed, error) {
		env := goldenSetup(t, fx)
		env.server.GenerationData = g
		env.server.V1MetaRate = newFakeRate()
		ctx := context.Background()
		r, err := SyntheticV1Request(ctx, ShadowRequest{Input: fx.Request.Query, Path: fx.Request.Path, Headers: env.headers})
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Cf-Connecting-Ip", "203.0.113.7")
		return env.server.computeV1For(ctx, r, serving)
	}
	all := []string{"", "green", "blue", "red"}
	c, err := compute(gateWith(t, all), true)
	if err != nil || c.v1Meta == nil || c.v1Meta.user != nil {
		t.Fatalf("on, serving: %v, mark %+v; want the signed-out mark", err, c != nil && c.v1Meta != nil)
	}
	base, err := compute(nil, true)
	if err != nil || base.v1Meta != nil {
		t.Fatalf("no gate: %v, marked %v", err, base != nil && base.v1Meta != nil)
	}
	if string(c.payload) != string(base.payload) {
		t.Fatal("on: the body must stay the API's (meta kept), only counted")
	}
	if c, err := compute(gateWith(t, all), false); err != nil || c.v1Meta != nil {
		t.Fatalf("on, shadow: %v; want no mark", err)
	}
	if c, err := compute(gateWith(t, nil), true); err != nil || c.v1Meta != nil || string(c.payload) != string(base.payload) {
		t.Fatalf("off: %v; want the answer unmarked and unchanged", err)
	}
	if _, err := compute(gateWith(t, nil, all...), true); fallback.Reason(err) != "generation-data-flag" {
		t.Fatalf("unknown: %v, want the generation-data-flag hand-back", err)
	}
}

// checkPublicApiRateLimit's `images-meta` family on Node's keys: 30 a minute per address signed out,
// 120 per user; the window set on the first count; past the ceiling the charge is taken back and the
// request handed back (Node counts it and answers its 429); no address, or no store, handed back; a
// store error served uncounted.
func TestChargeV1Meta(t *testing.T) {
	ctx := context.Background()
	req := func(ip string) *http.Request {
		r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/v1/images?withMeta=true", nil)
		if ip != "" {
			r.Header.Set("Cf-Connecting-Ip", ip)
		}
		return r
	}
	rate := newFakeRate()
	s := &Server{V1MetaRate: rate, V1MetaRateKeyPrefix: "ns:"}
	ipKey := "ns:public-api:rate-limit:images-meta:ip:203.0.113.7"
	for i := 1; i <= 30; i++ {
		if err := s.chargeV1Meta(ctx, req("203.0.113.7"), nil); err != nil {
			t.Fatalf("request %d: %v", i, err)
		}
	}
	if rate.expires[ipKey] != v1MetaRateWindow {
		t.Fatalf("window %v, want 60s", rate.expires[ipKey])
	}
	if err := s.chargeV1Meta(ctx, req("203.0.113.7"), nil); fallback.Reason(err) != "v1-images-meta-rate-limited" {
		t.Fatalf("31st: %v, want the rate-limited hand-back", err)
	}
	if rate.count(ipKey) != 30 {
		t.Fatalf("31st not refunded: %d", rate.count(ipKey))
	}
	// A banned session is no user (whenBanned: 'anonymous'): the address's bucket.
	if err := s.chargeV1Meta(ctx, req("203.0.113.7"), &auth.SessionUser{ID: 9, Banned: true}); fallback.Reason(err) != "v1-images-meta-rate-limited" {
		t.Fatalf("banned: %v, want the address's (full) window", err)
	}
	user := &auth.SessionUser{ID: 9}
	userKey := "ns:public-api:rate-limit:images-meta:user:9"
	for i := 1; i <= 120; i++ {
		if err := s.chargeV1Meta(ctx, req("203.0.113.7"), user); err != nil {
			t.Fatalf("user request %d: %v", i, err)
		}
	}
	if err := s.chargeV1Meta(ctx, req(""), user); fallback.Reason(err) != "v1-images-meta-rate-limited" || rate.count(userKey) != 120 {
		t.Fatalf("121st user request: %v (count %d)", err, rate.count(userKey))
	}
	if err := s.chargeV1Meta(ctx, req(""), nil); fallback.Reason(err) != "v1-images-meta-rate-ip" {
		t.Fatalf("no address: %v", err)
	}
	if err := (&Server{}).chargeV1Meta(ctx, req("203.0.113.7"), nil); fallback.Reason(err) != "v1-images-meta-rate-unconfigured" {
		t.Fatalf("no store: %v", err)
	}
	down := newFakeRate()
	down.failIncr = true
	if err := (&Server{V1MetaRate: down}).chargeV1Meta(ctx, req("203.0.113.7"), nil); err != nil {
		t.Fatalf("store down: %v, want served (fail open)", err)
	}
}

// The public route counts a marked answer before it writes it and hands the request back past the
// ceiling; an unmarked answer (the flag off) is never counted.
func TestV1ImagesServeChargesMarkedAnswer(t *testing.T) {
	for _, marked := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		rate := newFakeRate()
		s.V1MetaRate = rate
		s.computeV1Fn = func(context.Context, *http.Request) (*computed, error) {
			c := &computed{payload: []byte(v1ListBody)}
			if marked {
				c.v1Meta = &v1MetaCharge{}
			}
			return c, nil
		}
		for i := 1; i <= 31; i++ {
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?withMeta=true", nil,
				map[string]string{"Cf-Connecting-Ip": "203.0.113.7"}))
			handedBack := w.Code == http.StatusTeapot
			if want := marked && i == 31; handedBack != want {
				t.Fatalf("marked=%v request %d: code %d, handed back %v, want %v", marked, i, w.Code, handedBack, want)
			}
		}
		want := map[bool]int64{true: 30, false: 0}[marked]
		if rate.charged() != want {
			t.Fatalf("marked=%v: counted %d, want %d", marked, rate.charged(), want)
		}
		if marked && (up.count() != 1 || routeFallbacks(t, reg, EndpointV1Images, "v1-images-meta-rate-limited") != 1) {
			t.Fatalf("proxied=%d, want the 31st handed back", up.count())
		}
	}
}

// Get and Del complete fakeRate as a V1MetaCounter: a window's count (redis.Nil when absent), and its
// removal.
func (f *fakeRate) Get(ctx context.Context, key string) *redis.StringCmd {
	f.mu.Lock()
	defer f.mu.Unlock()
	cmd := redis.NewStringCmd(ctx, "get", key)
	if n, ok := f.counts[key]; ok {
		cmd.SetVal(strconv.FormatInt(n, 10))
	} else {
		cmd.SetErr(redis.Nil)
	}
	return cmd
}

func (f *fakeRate) Del(ctx context.Context, keys ...string) *redis.IntCmd {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, k := range keys {
		delete(f.counts, k)
		delete(f.expires, k)
	}
	cmd := redis.NewIntCmd(ctx, "del")
	cmd.SetVal(int64(len(keys)))
	return cmd
}

// A signed-out `withMeta=true` request whose window is already full, or that has no usable address,
// is handed back before the page is read: the feed is never asked, and nothing is counted.
func TestV1WithMetaPrecheckBeforeCompute(t *testing.T) {
	fx := goldenLoad(t, filepath.Join(goldenDir, "v1-images", "with-meta-feed-flat.json"))
	key := "public-api:rate-limit:images-meta:ip:203.0.113.7"
	for _, c := range []struct {
		name, ip string
		count    int64
		reason   string
	}{
		{"full window", "203.0.113.7", 30, "v1-images-meta-rate-limited"},
		{"no address", "", 0, "v1-images-meta-rate-ip"},
		{"room left (control)", "203.0.113.7", 29, ""},
	} {
		env := goldenSetup(t, fx)
		env.server.GenerationData = gateWith(t, []string{"", "green", "blue", "red"})
		rate := newFakeRate()
		if c.count > 0 {
			rate.counts[key] = c.count
		}
		env.server.V1MetaRate = rate
		ctx := context.Background()
		r, err := SyntheticV1Request(ctx, ShadowRequest{Input: fx.Request.Query, Path: fx.Request.Path, Headers: env.headers})
		if err != nil {
			t.Fatal(err)
		}
		if c.ip != "" {
			r.Header.Set("Cf-Connecting-Ip", c.ip)
		}
		_, err = env.server.computeV1For(ctx, r, true)
		hits := 0
		env.feed.mu.Lock()
		for _, n := range env.feed.hits {
			hits += n
		}
		env.feed.mu.Unlock()
		if fallback.Reason(err) != c.reason {
			t.Fatalf("%s: %v, want %q", c.name, err, c.reason)
		}
		if (c.reason != "") != (hits == 0) {
			t.Fatalf("%s: the feed was asked %d times", c.name, hits)
		}
		if rate.count(key) != c.count {
			t.Fatalf("%s: the precheck counted (%d, want %d)", c.name, rate.count(key), c.count)
		}
	}
}

// A signed-in or keyed caller is evaluated by Node as its user: while the anonymous answer is on or
// unknown its `withMeta=true` is handed back, never counted here; off, nothing changes. A banned
// session is signed out on this route (whenBanned: 'anonymous').
func TestV1MetaDecisionViewer(t *testing.T) {
	ctx := context.Background()
	r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/v1/images?withMeta=true", nil)
	r.Host = "red.example.test"
	r.Header.Set("Cf-Connecting-Ip", "203.0.113.7")
	user := &auth.SessionUser{ID: 9}
	banned := &auth.SessionUser{ID: 9, Banned: true}
	hosts := browsing.HostColors{"red": {"red.example.test"}}
	for _, c := range []struct {
		name   string
		gate   *GenerationDataGate
		user   *auth.SessionUser
		mark   bool
		reason string
	}{
		{"on, signed in", gateWith(t, []string{"red"}), user, false, "generation-data-viewer"},
		{"unknown, signed in", gateWith(t, nil, "red"), user, false, "generation-data-viewer"},
		{"off, signed in", gateWith(t, nil), user, false, ""},
		{"on, banned", gateWith(t, []string{"red"}), banned, true, ""},
		{"on, signed out", gateWith(t, []string{"red"}), nil, true, ""},
		{"unknown, signed out", gateWith(t, nil, "red"), nil, false, "generation-data-flag"},
	} {
		s := &Server{GenerationData: c.gate, Hosts: hosts, V1MetaRate: newFakeRate()}
		mark, err := s.v1MetaDecision(ctx, r, c.user, true)
		if mark != c.mark || fallback.Reason(err) != c.reason {
			t.Errorf("%s: mark=%v err=%v, want %v %q", c.name, mark, err, c.mark, c.reason)
		}
	}
}

// expiredRate is a window that expired between the count and the refund: the count reads past the
// ceiling, but the key is gone by the time it is taken back.
type expiredRate struct{ *fakeRate }

func (e expiredRate) Incr(ctx context.Context, key string) *redis.IntCmd {
	cmd := redis.NewIntCmd(ctx, "incr", key)
	cmd.SetVal(31)
	return cmd
}

// The refund of an expired window leaves no key behind (a DECR on a missing key makes -1 with no
// expiry, which would take one off the next window for good).
func TestChargeV1MetaRefundAfterExpiry(t *testing.T) {
	ctx := context.Background()
	r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/v1/images?withMeta=true", nil)
	r.Header.Set("Cf-Connecting-Ip", "203.0.113.7")
	rate := expiredRate{newFakeRate()}
	s := &Server{V1MetaRate: rate}
	if err := s.chargeV1Meta(ctx, r, nil); fallback.Reason(err) != "v1-images-meta-rate-limited" {
		t.Fatalf("%v, want the rate-limited hand-back", err)
	}
	rate.mu.Lock()
	defer rate.mu.Unlock()
	if len(rate.counts) != 0 {
		t.Fatalf("keys left behind: %v", rate.counts)
	}
}

// wantFlagStateFallbackReasons is flagStateFallbackReasons as a literal.
var wantFlagStateFallbackReasons = map[string][]string{
	EndpointInfinite: {"generation-data-flag", "generation-data-viewer"},
	EndpointV1Images: {"generation-data-flag", "generation-data-viewer", "v1-images-meta-rate-ip",
		"v1-images-meta-rate-limited", "v1-images-meta-rate-unconfigured", "v1-sort-hot-flag"},
}

// generationDataRequiresLogin's hand-backs exist at 0 for mode serve on their own route only, from
// construction, so their volume is visible from a pod's start; they are outside the request-determined
// class (requestDeterminedRe, RequestFallbackReasons): the flag's state decides them.
func TestFlagStateFallbackReasonsAreSeeded(t *testing.T) {
	if !maps.EqualFunc(flagStateFallbackReasons, wantFlagStateFallbackReasons, slices.Equal[[]string]) {
		t.Fatalf("flagStateFallbackReasons = %v, want %v", flagStateFallbackReasons, wantFlagStateFallbackReasons)
	}
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	request := RequestFallbackReasons()
	for e, reasons := range wantFlagStateFallbackReasons {
		for _, r := range reasons {
			if requestDeterminedRe.MatchString(r) {
				t.Errorf("%q matches requestDeterminedRe, but the flag's state decides it", r)
			}
			for re, rs := range request {
				if slices.Contains(rs, r) {
					t.Errorf("RequestFallbackReasons()[%s] holds %q, a flag-state reason", re, r)
				}
			}
			l := map[string]string{"feed_endpoint": e, "mode": "serve", "reason": r}
			if v, found := metricValue(t, reg, "feed_go_fallback_total", l); !found || v != 0 {
				t.Errorf("fallback%v = %v found=%v, want a 0 series", l, v, found)
			}
		}
	}
}
