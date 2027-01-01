package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/callerlimit"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/flipt"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// clNow is the limiter's clock: 1_800_000_037 s, 37 s into a 60 s window (ends in 23 s), 7 s into a 10 s
// window (ends in 3 s).
var clNow = time.UnixMilli(1_800_000_037_000)

// The keys user 41's session call to a general procedure adds to at clNow, under the default limits.
const (
	clSessionMinute = "trpc:caller-limit:{u:41}:session:general:60:30000000"
	clSessionTen    = "trpc:caller-limit:{u:41}:session:general:10:180000003"
	clAccountMinute = "trpc:caller-limit:{u:41}:account:general:60:30000000"
)

// registerCallerLimitScripts registers the shared fake of the counter and refund scripts (testkit.CallerLimitScript,
// testkit.CallerLimitRefundScript); the Lua itself runs against a real cluster in the integration tier.
func registerCallerLimitScripts() {
	testkit.Scripts[callerlimit.Script] = testkit.CallerLimitScript
	testkit.Scripts[callerlimit.RefundScript] = testkit.CallerLimitRefundScript
}

// clFlag is a flag reading: the variant key ("" no match) and whether it is known.
type clFlag struct {
	key   string
	known bool
}

func (f clFlag) read() (flipt.VariantDetail, bool) {
	if !f.known || f.key == "" {
		return flipt.VariantDetail{}, f.known
	}
	return flipt.VariantDetail{Match: true, Key: f.key}, true
}

// callerLimitServer is a server with every public route mounted (one recording upstream), every tRPC
// serve switch on, each tRPC route's compute replaced by resolveThenAnswer (Resolve, then a fixed
// answer), the request's origin allowed, and the caller limit over rd reading flag.
func callerLimitServer(t *testing.T, rd *testkit.Redis, flag clFlag) (*Server, *proxyRecorder, *prometheus.Registry) {
	t.Helper()
	registerCallerLimitScripts()
	reg := prometheus.NewRegistry()
	s := newPhaseServer(reg, 1, nil)
	fb := evalUpstreams(s)
	s.Resolver = &auth.Resolver{}
	s.AllowedOrigins = map[string]bool{"site.example.test": true}
	s.ServeModelGetAll, s.ServeInfinite, s.ServeHomeBlock, s.ServeRemixCards, s.ServeRemixVisibility = true, true, true, true, true
	s.ServeResourceSelect, s.ServeCommentSection, s.ServeUserCreator, s.ServeActiveSales, s.ServeStorylinePosts = true, true, true, true, true
	s.ServeStickerPlacements, s.ServeVotableTags, s.ServeEngagedModels, s.ServeDonationGoal, s.ServePlacementSpace = true, true, true, true, true
	s.ServeCheckNotifications, s.ServeGenerationData, s.ServeAssociated = true, true, true
	s.ServeLiveNow, s.ServeSiteStatus, s.ServeBugLatest, s.ServeStickerCosmetics = true, true, true, true
	s.ServeChatUnreadCount, s.ServeDismissedAnnouncements = true, true
	s.ServeFreeStanding, s.ServeSearchHydration = true, true
	s.ServeEntityCollaborators, s.ServeAuctions = true, true
	s.ServeFollowedAnnouncements, s.ServeContestDetails = true, true
	fn := func(ctx context.Context, r *http.Request) (*computed, error) {
		if _, err := s.Resolver.Resolve(ctx, r); err != nil {
			return nil, err
		}
		return &computed{payload: []byte(`{"result":{"data":{"json":1}}}`)}, nil
	}
	s.computeFn, s.computeModelsFn, s.computeInfiniteFn, s.computeHomeBlockFn, s.computeRemixCardsFn = fn, fn, fn, fn, fn
	s.computeRemixVisibilityFn, s.computeResourceSelectFn, s.computeCommentSectionFn, s.computeUserCreatorFn = fn, fn, fn, fn
	s.computeActiveSalesFn, s.computeStorylinePostsFn, s.computeStickerPlacementsFn, s.computeVotableTagsFn = fn, fn, fn, fn
	s.computeEngagedModelsFn, s.computeDonationGoalFn, s.computePlacementSpaceFn, s.computeCheckNotificationsFn = fn, fn, fn, fn
	s.computeGenerationDataFn, s.computeAssociatedFn = fn, fn
	s.computeLiveNowFn, s.computeSiteStatusFn, s.computeBugLatestFn, s.computeStickerCosmeticsFn = fn, fn, fn, fn
	s.computeChatUnreadCountFn, s.computeDismissedAnnouncementsFn = fn, fn
	s.computeFreeStandingFn, s.computeSearchHydrationFn = fn, fn
	s.computeEntityCollaboratorsFn, s.computeAuctionsFn = fn, fn
	s.computeFollowedAnnouncementsFn, s.computeContestDetailsFn = fn, fn
	s.CallerLimit = &CallerLimit{
		Limiter: &callerlimit.Limiter{Redis: rd, Now: func() time.Time { return clNow }},
		Flag:    flag.read,
		Count:   s.Metrics.CountTRPCCallerLimit,
	}
	t.Cleanup(s.CallerLimit.Wait)
	return s, fb, reg
}

// clRequest is c's request from site.example.test, with u (or err) pre-resolved as its viewer.
func clRequest(c handBackCase, u *auth.SessionUser, err error) *http.Request {
	r := handBackRequest(c, map[string]string{"Origin": "https://site.example.test"})
	return r.WithContext(auth.WithResolved(r.Context(), u, err))
}

func clCount(rd *testkit.Redis, key string) int64 {
	v, _ := rd.String(key)
	n, _ := strconv.ParseInt(string(v), 10, 64)
	return n
}

func clMetric(t *testing.T, reg *prometheus.Registry, endpoint, mode, outcome string) float64 {
	t.Helper()
	return nodeCount(t, reg, "feed_go_trpc_caller_limit_total", map[string]string{EndpointLabel: endpoint, "mode": mode, "outcome": outcome})
}

var clViewer = &auth.SessionUser{ID: 41, Username: "viewer"}

// trpcCases are handBackCases' tRPC routes.
func trpcCases(t *testing.T) map[string]handBackCase {
	t.Helper()
	out := map[string]handBackCase{}
	for p, c := range handBackCases {
		if c.trpc {
			out[p] = c
		}
	}
	if len(out) != 31 {
		t.Fatalf("%d tRPC routes, want 31 (update handBackCases)", len(out))
	}
	return out
}

// Every public tRPC route counts a signed-in call into the shared counters (one count per call) and,
// under enforce, refuses one over the caller limit with the app's 429, never computing or proxying it.
// The ledger is publicRoutes itself: a tRPC route mounted without the limit fails here.
func TestCallerLimitOnEveryPublicTRPCRoute(t *testing.T) {
	cases := trpcCases(t)
	n := 0
	for _, rt := range publicRoutes(muxServer()) {
		// The batch route counts each of its calls as that call's own route does (TestTRPCBatchCallerLimit).
		if strings.HasPrefix(rt.pattern, "/api/trpc/") && rt.pattern != trpcBatchPattern {
			n++
			if _, ok := cases[rt.pattern]; !ok {
				t.Fatalf("public tRPC route %s has no case", rt.pattern)
			}
		}
	}
	if n != len(cases) {
		t.Fatalf("%d public tRPC routes, %d cases", n, len(cases))
	}
	for pattern, c := range cases {
		t.Run(pattern, func(t *testing.T) {
			rd := testkit.NewRedis()
			s, fb, reg := callerLimitServer(t, rd, clFlag{"enforce", true})
			mux := PublicMux(s)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, clRequest(c, clViewer, nil))
			if w.Code != http.StatusOK || fb.calls != 0 {
				t.Fatalf("under the limit: %d (proxied %d), want served", w.Code, fb.calls)
			}
			// One count, in the counters of this procedure's group (the detail procedure's own too).
			wantKeys := 3
			if callerlimit.ImageDetailProcedures[strings.TrimPrefix(pattern, "/api/trpc/")] {
				wantKeys = 6
			}
			if got := len(rd.AllKeys()); got != wantKeys || clCount(rd, clSessionMinute) != 1 || clCount(rd, clAccountMinute) != 1 {
				t.Fatalf("keys %v, want %d counters at 1", rd.AllKeys(), wantKeys)
			}
			rd.SetStringTTL(clSessionTen, []byte("1500"), 20*time.Second)
			w = httptest.NewRecorder()
			mux.ServeHTTP(w, clRequest(c, clViewer, nil))
			if w.Code != http.StatusTooManyRequests || fb.calls != 0 || w.Header().Get("Retry-After") != "3" ||
				!strings.Contains(w.Body.String(), `"message":"`+callerlimit.Message+`"`) ||
				!strings.Contains(w.Body.String(), `"path":"`+strings.TrimPrefix(pattern, "/api/trpc/")+`"`) {
				t.Fatalf("over the limit: %d (proxied %d) Retry-After %q %s, want the 429", w.Code, fb.calls, w.Header().Get("Retry-After"), w.Body.String())
			}
			if clCount(rd, clAccountMinute) != 1 {
				t.Fatalf("a refused call added to the account: %d", clCount(rd, clAccountMinute))
			}
			if clMetric(t, reg, c.endpoint, "enforce", CallerLimitCounted) != 1 || clMetric(t, reg, c.endpoint, "enforce", CallerLimitLimited) != 1 {
				t.Fatal("decisions not counted: want counted 1, limited 1")
			}
		})
	}
}

// The refusal is the app's (runCallerRateLimit's throwRateLimited through errorFormatter), pinned
// literally at the limiter's clock: TOO_MANY_REQUESTS, the message, data.rateLimit, Retry-After.
func TestCallerLimitRefusalIsTheApps(t *testing.T) {
	rd := testkit.NewRedis()
	s, _, _ := callerLimitServer(t, rd, clFlag{"enforce", true})
	rd.SetStringTTL(clSessionMinute, []byte("6000"), time.Minute)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, clRequest(handBackCases["/api/trpc/"+ProcedureInfinite], clViewer, nil))
	const want = `{"error":{"json":{"message":"Too many requests from this account or API key. Please slow down and retry shortly.","code":-32029,"data":{"code":"TOO_MANY_REQUESTS","httpStatus":429,"path":"image.getInfinite","rateLimit":{"retryAfterSeconds":23,"retryAt":"2027-01-15T08:01:00.000Z"}}}}}`
	if w.Code != http.StatusTooManyRequests || w.Body.String() != want || w.Header().Get("Retry-After") != "23" ||
		w.Header().Get(ServedByHeader) != ServedByGo {
		t.Fatalf("%d %s (Retry-After %q, served %q)\nwant 429 %s", w.Code, w.Body.String(), w.Header().Get("Retry-After"), w.Header().Get(ServedByHeader), want)
	}
}

// The modes: off counts nothing; log counts and never refuses (over a limit: `over`, served); before
// the flag's first read a call is counted log-only; the log-only switch overrides an enforcing flag.
func TestCallerLimitModes(t *testing.T) {
	c := handBackCases["/api/trpc/"+ProcedureUserCreator]
	t.Run("off", func(t *testing.T) {
		rd := testkit.NewRedis()
		s, fb, _ := callerLimitServer(t, rd, clFlag{"off-all", true})
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, clRequest(c, clViewer, nil))
		if w.Code != http.StatusOK || fb.calls != 0 || len(rd.AllKeys()) != 0 || rd.Calls != 0 {
			t.Fatalf("%d, keys %v, %d store calls; want served, nothing counted", w.Code, rd.AllKeys(), rd.Calls)
		}
	})
	for _, flag := range []clFlag{{"log", true}, {"", true}, {"shadow", true}} {
		t.Run("log "+flag.key, func(t *testing.T) {
			rd := testkit.NewRedis()
			s, fb, reg := callerLimitServer(t, rd, flag)
			rd.SetStringTTL(clSessionMinute, []byte("6000"), time.Minute)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, clRequest(c, clViewer, nil))
			s.CallerLimit.Wait()
			if w.Code != http.StatusOK || fb.calls != 0 || clCount(rd, clSessionMinute) != 6001 {
				t.Fatalf("%d, counter %d; want served and counted (6001)", w.Code, clCount(rd, clSessionMinute))
			}
			if clMetric(t, reg, c.endpoint, "log", CallerLimitOver) != 1 {
				t.Fatal("over not counted")
			}
		})
	}
	// Before the flag's first read: counted log-only and served, never handed back (with hand-back off
	// too, where the route could not hand it back anyway).
	for _, off := range []bool{false, true} {
		t.Run("unread, hand-back off "+strconv.FormatBool(off), func(t *testing.T) {
			rd := testkit.NewRedis()
			s, fb, reg := callerLimitServer(t, rd, clFlag{"enforce", false})
			if off {
				s.HandBackOff = map[string]bool{c.endpoint: true}
			}
			rd.SetStringTTL(clSessionMinute, []byte("6000"), time.Minute)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, clRequest(c, clViewer, nil))
			s.CallerLimit.Wait()
			if w.Code != http.StatusOK || fb.calls != 0 || clCount(rd, clSessionMinute) != 6001 {
				t.Fatalf("%d proxied %d counter %d; want served, counted log-only", w.Code, fb.calls, clCount(rd, clSessionMinute))
			}
			if clMetric(t, reg, c.endpoint, "log", CallerLimitOver) != 1 {
				t.Fatal("over not counted in log mode")
			}
		})
	}
	// FEED_GO_TRPC_CALLER_LIMIT=log: log-only whatever the flag says (it enforces here), never read.
	t.Run("log-only switch", func(t *testing.T) {
		rd := testkit.NewRedis()
		s, fb, reg := callerLimitServer(t, rd, clFlag{"enforce", true})
		s.CallerLimit.LogOnly = true
		reads := 0
		s.CallerLimit.Flag = func() (flipt.VariantDetail, bool) { reads++; return clFlag{"enforce", true}.read() }
		rd.SetStringTTL(clSessionMinute, []byte("6000"), time.Minute)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, clRequest(c, clViewer, nil))
		s.CallerLimit.Wait()
		if w.Code != http.StatusOK || fb.calls != 0 || clCount(rd, clSessionMinute) != 6001 || reads != 0 {
			t.Fatalf("%d proxied %d counter %d flag reads %d; want served, counted, the flag unread", w.Code, fb.calls, clCount(rd, clSessionMinute), reads)
		}
		if clMetric(t, reg, c.endpoint, "log", CallerLimitOver) != 1 || clMetric(t, reg, c.endpoint, "enforce", CallerLimitLimited) != 0 {
			t.Fatal("want over (log), never limited")
		}
	})
}

// Who is counted: a session and a full-scope key (its own bucket) and a banned moderator are; a
// moderator, a signed-out call and a fallback are not; a key whose id was not read is handed back.
func TestCallerLimitSubjects(t *testing.T) {
	c := handBackCases["/api/trpc/"+ProcedureHomeBlock]
	for _, tc := range []struct {
		name    string
		u       *auth.SessionUser
		err     error
		key     string // the caller counter written ("" none)
		proxied int
	}{
		{"session", clViewer, nil, clSessionMinute, 0},
		{"full-scope key", &auth.SessionUser{ID: 41, APIKey: true, APIKeyID: 977}, nil, "trpc:caller-limit:{u:41}:key:977:general:60:30000000", 0},
		{"banned moderator", &auth.SessionUser{ID: 41, IsModerator: true, Banned: true}, nil, clSessionMinute, 0},
		{"moderator", &auth.SessionUser{ID: 41, IsModerator: true}, nil, "", 0},
		{"signed out", nil, nil, "", 0},
		{"fallback", nil, fallback.New("session-cache-miss"), "", 1},
		{"key without an id", &auth.SessionUser{ID: 41, APIKey: true}, nil, "", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rd := testkit.NewRedis()
			s, fb, _ := callerLimitServer(t, rd, clFlag{"enforce", true})
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, clRequest(c, tc.u, tc.err))
			if fb.calls != tc.proxied {
				t.Fatalf("proxied %d, want %d (code %d)", fb.calls, tc.proxied, w.Code)
			}
			if tc.key == "" {
				if keys := rd.AllKeys(); len(keys) != 0 {
					t.Fatalf("counted %v, want nothing", keys)
				}
				return
			}
			if clCount(rd, tc.key) != 1 {
				t.Fatalf("keys %v, want %s at 1", rd.AllKeys(), tc.key)
			}
		})
	}
}

// A call counted here and then handed back to the app (which counts it itself) is taken back: once,
// in both modes. The hand-back-off 503 (the app never sees it) and a refused call are not.
func TestCallerLimitRefundsAHandBack(t *testing.T) {
	c := handBackCases["/api/trpc/"+ProcedureUserCreator]
	for _, mode := range []string{"enforce", "log"} {
		t.Run(mode, func(t *testing.T) {
			rd := testkit.NewRedis()
			s, fb, reg := callerLimitServer(t, rd, clFlag{mode, true})
			resolveThen := func(ctx context.Context, r *http.Request) (*computed, error) {
				if _, err := s.Resolver.Resolve(ctx, r); err != nil {
					return nil, err
				}
				return nil, fallback.New("user-creator-showcase")
			}
			s.computeUserCreatorFn = resolveThen
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, clRequest(c, clViewer, nil))
			s.CallerLimit.Wait()
			if fb.calls != 1 || clCount(rd, clSessionMinute) != 0 || clCount(rd, clAccountMinute) != 0 || !rd.Has(clSessionMinute) {
				t.Fatalf("proxied %d, counters %d/%d; want handed back and taken back to 0", fb.calls, clCount(rd, clSessionMinute), clCount(rd, clAccountMinute))
			}
			if clMetric(t, reg, c.endpoint, mode, CallerLimitRefunded) != 1 {
				t.Fatal("refund not counted")
			}
			// Hand-back off: the 503 is this service's answer, and the count stands.
			s.HandBackOff = map[string]bool{c.endpoint: true}
			w = httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, clRequest(c, clViewer, nil))
			s.CallerLimit.Wait()
			if w.Code != http.StatusServiceUnavailable || clCount(rd, clSessionMinute) != 1 {
				t.Fatalf("hand-back off: %d, counter %d; want the 503 and the count kept", w.Code, clCount(rd, clSessionMinute))
			}
		})
	}
}

// A batched call over the limit is handed back for the app to refuse (it counts the call again), so
// this service's count is taken back: one count per call.
func TestCallerLimitBatchedRefusalHandsBack(t *testing.T) {
	rd := testkit.NewRedis()
	s, fb, _ := callerLimitServer(t, rd, clFlag{"enforce", true})
	s.InfiniteServeBatch = true
	rd.SetStringTTL(clSessionMinute, []byte("6000"), time.Minute)
	c := handBackCase{http.MethodGet, "/api/trpc/" + ProcedureInfinite + "?batch=1&input=%7B%220%22%3A%7B%22json%22%3A%7B%7D%7D%7D", EndpointInfinite, "", true}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, clRequest(c, clViewer, nil))
	s.CallerLimit.Wait()
	if fb.calls != 1 || w.Code != http.StatusTeapot || clCount(rd, clSessionMinute) != 6000 {
		t.Fatalf("%d proxied %d counter %d; want handed back and taken back to 6000", w.Code, fb.calls, clCount(rd, clSessionMinute))
	}
}

// Where a batched call cannot be handed back (the route's hand-back off, or X-Feed-Go-No-Handback), its
// refusal is the app's batch answer, written here, pinned literally at the limiter's clock: the one
// call's error element in an array, status 429, Retry-After (retryAfterHeader: every call refused with
// rate-limit meta). Never the hand-back-off 503, and the count stands (the app never sees the call).
func TestCallerLimitBatchedRefusalWhenHandBackIsOff(t *testing.T) {
	const want = `[{"error":{"json":{"message":"Too many requests from this account or API key. Please slow down and retry shortly.","code":-32029,"data":{"code":"TOO_MANY_REQUESTS","httpStatus":429,"path":"image.getInfinite","rateLimit":{"retryAfterSeconds":23,"retryAt":"2027-01-15T08:01:00.000Z"}}}}}]`
	c := handBackCase{http.MethodGet, "/api/trpc/" + ProcedureInfinite + "?batch=1&input=%7B%220%22%3A%7B%22json%22%3A%7B%7D%7D%7D", EndpointInfinite, "", true}
	for _, how := range []string{"FEED_GO_HANDBACK_OFF", NoHandbackHeader} {
		t.Run(how, func(t *testing.T) {
			rd := testkit.NewRedis()
			s, fb, _ := callerLimitServer(t, rd, clFlag{"enforce", true})
			s.InfiniteServeBatch = true
			r := clRequest(c, clViewer, nil)
			if how == NoHandbackHeader {
				r.Header.Set(NoHandbackHeader, "1")
			} else {
				s.HandBackOff = map[string]bool{EndpointInfinite: true}
			}
			rd.SetStringTTL(clSessionMinute, []byte("6000"), time.Minute)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, r)
			s.CallerLimit.Wait()
			if w.Code != http.StatusTooManyRequests || w.Body.String() != want || w.Header().Get("Retry-After") != "23" ||
				w.Header().Get(ServedByHeader) != ServedByGo || fb.calls != 0 || clCount(rd, clSessionMinute) != 6001 {
				t.Fatalf("%d %s (Retry-After %q, proxied %d, counter %d)\nwant 429 %s", w.Code, w.Body.String(),
					w.Header().Get("Retry-After"), fb.calls, clCount(rd, clSessionMinute), want)
			}
		})
	}
}

// A served call the serve-parity sampler replays to the app (whose publicProcedure counts the replay)
// is taken back before the replay is sent: the app sees the caller's counter as it was before the
// call, so the replay's count stands for the call (one count) and an enforcing app does not refuse
// the replay of a call this service admitted.
func TestCallerLimitParityReplayTakesBackTheCount(t *testing.T) {
	for _, mode := range []string{"enforce", "log"} {
		t.Run(mode, func(t *testing.T) {
			registerCallerLimitScripts()
			rd := testkit.NewRedis()
			reg := prometheus.NewRegistry()
			var atReplay []int64
			var mu sync.Mutex
			node := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				mu.Lock()
				atReplay = append(atReplay, clCount(rd, clSessionMinute), clCount(rd, clAccountMinute))
				mu.Unlock()
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"result":{"data":` + servedPayload + `}}`))
			})
			s, fb := paritySrv(reg, nil, node)
			s.Resolver = &auth.Resolver{}
			s.computeInfiniteFn = func(ctx context.Context, r *http.Request) (*computed, error) {
				if _, err := s.Resolver.Resolve(ctx, r); err != nil {
					return nil, err
				}
				return &computed{payload: []byte(servedPayload)}, nil
			}
			s.CallerLimit = &CallerLimit{
				Limiter: &callerlimit.Limiter{Redis: rd, Now: func() time.Time { return clNow }},
				Flag:    clFlag{mode, true}.read,
			}
			r := parityRequest()
			r = r.WithContext(auth.WithResolved(r.Context(), clViewer, nil))
			w := httptest.NewRecorder()
			s.withCallerLimit(EndpointInfinite, http.HandlerFunc(s.ServeInfiniteHTTP)).ServeHTTP(w, r)
			s.shadows.Wait()
			s.CallerLimit.Wait()
			if w.Code != http.StatusOK || fb.calls != 0 {
				t.Fatalf("served %d (proxied %d), want Go's answer", w.Code, fb.calls)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(atReplay) != 2 || atReplay[0] != 0 || atReplay[1] != 0 {
				t.Fatalf("caller and account counters when the replay reached the app: %v, want [0 0] (taken back first)", atReplay)
			}
			// Once everything settled (a log-only count runs in the background, maybe after the replay
			// left): this service's count is taken back, so the app's count of the replay is the only one.
			if got := []int64{clCount(rd, clSessionMinute), clCount(rd, clAccountMinute)}; got[0] != 0 || got[1] != 0 || !rd.Has(clSessionMinute) {
				t.Fatalf("counters after the replay %v, want counted and taken back to [0 0]", got)
			}
		})
	}
}

// The store down or slow admits the call uncounted (error), at most the enforce deadline late.
func TestCallerLimitFailsOpen(t *testing.T) {
	c := handBackCases["/api/trpc/"+ProcedureUserCreator]
	rd := testkit.NewRedis()
	s, fb, reg := callerLimitServer(t, rd, clFlag{"enforce", true})
	rd.Err = testkit.ErrDown
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, clRequest(c, clViewer, nil))
	if w.Code != http.StatusOK || fb.calls != 0 || clMetric(t, reg, c.endpoint, "enforce", CallerLimitError) != 1 {
		t.Fatalf("down: %d, want served and an error counted", w.Code)
	}
	rd.Err = nil
	rd.Delay = 2 * time.Second
	s.CallerLimit.Limiter.EnforceDeadline = 30 * time.Millisecond
	start := time.Now()
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, clRequest(c, clViewer, nil))
	if w.Code != http.StatusOK || time.Since(start) > time.Second {
		t.Fatalf("slow: %d after %v, want served at the deadline", w.Code, time.Since(start))
	}
}

// A scoped key is counted where the route admits it, after the token-scope check, as the app counts it
// after enforceTokenScope: a key the check refuses is never counted; a moderator's scoped key is
// counted (the app withholds its moderator rights); over the limit, the admitted key is refused.
func TestCallerLimitScopedKeyAfterTheScopeCheck(t *testing.T) {
	registerCallerLimitScripts()
	for _, tc := range []struct {
		name, key string
		counter   string // "" none
		limited   bool
	}{
		{"MediaRead key", "k-media-read", "trpc:caller-limit:{u:42}:key:2:general:60:30000000", false},
		{"moderator's MediaRead key", "k-mod-media", "trpc:caller-limit:{u:77}:key:9:general:60:30000000", false},
		{"refused by scope", "k-models-read", "", false},
		{"MediaRead key over the limit", "k-media-read", "trpc:caller-limit:{u:42}:key:2:general:60:30000000", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rd := testkit.NewRedis()
			if tc.limited {
				rd.SetStringTTL(tc.counter, []byte("6000"), time.Minute)
			}
			s := muxServer()
			s.Resolver = credentialResolver(t)
			s.InfiniteServeCredential = true
			s.CallerLimit = &CallerLimit{
				Limiter: &callerlimit.Limiter{Redis: rd, Now: func() time.Time { return clNow }},
				Flag:    clFlag{"enforce", true}.read,
			}
			var got error
			h := s.withCallerLimit(EndpointInfinite, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				// Twice, as the route reads the viewer ahead of the input and again in the compute: one count.
				_, _, _ = s.keyScopeViewer(r.Context(), r, EndpointInfinite)
				_, _, got = s.keyScopeViewer(r.Context(), r, EndpointInfinite)
			}))
			h.ServeHTTP(httptest.NewRecorder(), infiniteKeyRequest("Bearer "+tc.key))
			switch {
			case tc.counter == "":
				if keys := rd.AllKeys(); len(keys) != 0 || got == nil {
					t.Fatalf("counted %v (err %v); want the scope refusal, uncounted", keys, got)
				}
			case tc.limited:
				if fallback.Reason(got) != ReasonCallerRateLimited || clCount(rd, tc.counter) != 6001 {
					t.Fatalf("err %v, counter %d; want refused", got, clCount(rd, tc.counter))
				}
			default:
				if got != nil || clCount(rd, tc.counter) != 1 {
					t.Fatalf("err %v, keys %v; want admitted and %s at 1", got, rd.AllKeys(), tc.counter)
				}
			}
		})
	}
}

// The OAuth client's subject is its client for its user, and a moderator's scoped key is counted; a
// viewer's subject follows callerLimitSubject.
func TestCallerLimitSubjectOf(t *testing.T) {
	s, counted, keyed := scopedKeySubject(auth.ScopedKey{User: &auth.SessionUser{ID: 42, APIKeyID: 12}, OAuthClient: true, ClientID: "client-1"})
	if !counted || !keyed || s != callerlimit.OAuthSubject(42, 12, "client-1") || s.Bucket != "oauth:client-1" {
		t.Fatalf("oauth: %+v %v %v", s, counted, keyed)
	}
	if s, counted, keyed := scopedKeySubject(auth.ScopedKey{User: &auth.SessionUser{ID: -1, APIKeyID: 3, IsModerator: true}}); !counted || !keyed || s != callerlimit.APIKeySubject(-1, 3) {
		t.Fatalf("moderator's key: %+v %v %v", s, counted, keyed)
	}
	if _, counted, keyed := scopedKeySubject(auth.ScopedKey{User: &auth.SessionUser{ID: 42}}); counted || keyed {
		t.Fatal("a key without an id keyed")
	}
	if _, counted, _ := scopedKeySubject(auth.ScopedKey{}); counted {
		t.Fatal("no user counted")
	}
}
