package server

import (
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The ratio counters exist at 0 from construction, so a new pod's first event is an increase rate()
// sees, not the creation of a series at 1 that it misses. Each series is looked up by Gather
// (metricValue), never by WithLabelValues, which would create the series it is meant to find.

// Every request outcome a path can reach is a 0 series per endpoint, and only those: served_cached
// on the single-model route alone (the only cached answer), on both modes; no served_empty on
// as-posts or home-block (their computes mark no trivial answer) nor on the single-model public route (its trivial
// answer, the not-found body, is not_found or a fallback there); region_blocked (the app's 451 written
// here) on every public route, serve mode only; feed_unavailable (the app's 503 for a failed feed
// call, written here) on the public image.getInfinite route only; not_found (Node's 404 written here)
// on the public single-model route only; fixed_answer (a Node answer written here without computing
// one) on every public route, serve mode only. home-block, resource-select, remix-gallery-cards and
// comment-section have
// a public route and no shadow, so no shadow series.
func TestRequestOutcomesAreSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	// serve: 22 public routes x served, served_empty, fallback, error, + v1-models-id served_cached,
	// - served_empty on as-posts, v1-models-id, site-search, home-block, resource-select,
	// remix-gallery-cards, comment-section, remix-gallery-visibility, user-creator, active-sales,
	// storyline-posts, sticker-placements, votable-tags, engaged-models, donation-goal, placement-space,
	// check-notifications and generation-data; shadow: 7 endpoints (not site-search, whose Node
	// implementation is deleted) x the same 4, + v1-models-id served_cached, - served_empty on as-posts;
	// + region_blocked on the 21 public routes that answer it (serve only; site-search hands it back);
	// + feed_unavailable on infinite (serve only); + not_found on v1-models-id (serve only); +
	// fixed_answer on the 22 public routes (serve only; site-search's is the profanity refusal); +
	// training_data_omitted on v1-models and v1-models-id (serve only).
	// v1-model-versions (23rd public route, no shadow): served, fallback, error (no served_empty),
	// region_blocked, not_found, fixed_answer and training_data_omitted. model-associated (24th public
	// route, also shadowed): served, served_empty, fallback, error, region_blocked and fixed_answer.
	// live-now, site-status, bug-latest and sticker-cosmetics (25th-28th public routes, no shadow):
	// served, fallback, error, region_blocked and fixed_answer each. chat-unread-count and
	// dismissed-announcements (29th-30th, no shadow): the same five each. free-standing and
	// search-hydration (31st-32nd, no shadow): the same five each. entity-collaborators and auctions
	// (33rd-34th, no shadow): the same five each. followed-announcements and contest-details (35th-36th,
	// no shadow): the same five each.
	if n := testutil.CollectAndCount(m.Requests); n != 24*4+1-19+7*4+1-1+23+1+2+24+3+4*5+2*5+2*5+2*5+2*5 {
		t.Fatalf("feed_go_requests_total has %d series at construction, want 219", n)
	}
	served := []string{"as-posts", "model-getall", "infinite", "v1-models", "v1-models-id", "v1-images", "site-search", "home-block", "resource-select", "remix-gallery-cards", "comment-section", "remix-gallery-visibility", "user-creator", "active-sales", "storyline-posts", "sticker-placements", "votable-tags", "engaged-models", "donation-goal", "placement-space", "check-notifications", "generation-data", "model-associated", "live-now", "site-status", "bug-latest", "sticker-cosmetics", "chat-unread-count", "dismissed-announcements", "free-standing", "search-hydration", "entity-collaborators", "auctions", "followed-announcements", "contest-details"}
	// The shadow's endpoints: model-associated (also served) and every public route but site-search (its
	// Node implementation is deleted), home-block, resource-select, remix-gallery-cards, comment-section,
	// remix-gallery-visibility, user-creator, active-sales, storyline-posts, sticker-placements,
	// votable-tags, engaged-models, donation-goal, placement-space, check-notifications and
	// generation-data.
	all := []string{"model-associated", "as-posts", "model-getall", "infinite", "v1-models", "v1-models-id", "v1-images"}
	for _, o := range []string{"served", "fallback", "error"} {
		l := map[string]string{"feed_endpoint": "site-search", "mode": "shadow", "outcome": o}
		if _, found := metricValue(t, reg, "feed_go_requests_total", l); found {
			t.Errorf("requests%v exists: site search is not shadowed", l)
		}
	}
	for mode, endpoints := range map[string][]string{"serve": served, "shadow": all} {
		for _, e := range endpoints {
			outcomes := []string{"served", "fallback", "error"}
			if e != "as-posts" && e != "site-search" && e != "home-block" && e != "resource-select" && e != "remix-gallery-cards" && e != "comment-section" && e != "remix-gallery-visibility" && e != "user-creator" && e != "active-sales" && e != "storyline-posts" && e != "sticker-placements" && e != "votable-tags" && e != "engaged-models" && e != "donation-goal" && e != "placement-space" && e != "check-notifications" && e != "generation-data" && e != "live-now" && e != "site-status" && e != "bug-latest" && e != "sticker-cosmetics" && e != "chat-unread-count" && e != "dismissed-announcements" && e != "free-standing" && e != "search-hydration" && e != "entity-collaborators" && e != "auctions" && e != "followed-announcements" && e != "contest-details" && (e != "v1-models-id" || mode == "shadow") {
				outcomes = append(outcomes, "served_empty")
			}
			for _, o := range outcomes {
				l := map[string]string{"feed_endpoint": e, "mode": mode, "outcome": o}
				if v, found := metricValue(t, reg, "feed_go_requests_total", l); !found || v != 0 {
					t.Errorf("requests%v = %v found=%v, want a 0 series", l, v, found)
				}
			}
		}
		l := map[string]string{"feed_endpoint": "v1-models-id", "mode": mode, "outcome": "served_cached"}
		if v, found := metricValue(t, reg, "feed_go_requests_total", l); !found || v != 0 {
			t.Errorf("requests%v = %v found=%v, want a 0 series", l, v, found)
		}
		l = map[string]string{"feed_endpoint": "as-posts", "mode": mode, "outcome": "served_cached"}
		if _, found := metricValue(t, reg, "feed_go_requests_total", l); found {
			t.Errorf("requests%v exists: as-posts has no cached answer", l)
		}
	}
	for _, l := range []map[string]string{
		{"feed_endpoint": "as-posts", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "as-posts", "mode": "shadow", "outcome": "served_empty"},
		{"feed_endpoint": "v1-models-id", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "site-search", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "site-search", "mode": "shadow", "outcome": "served_empty"},
		{"feed_endpoint": "home-block", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "home-block", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "home-block", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "remix-gallery-cards", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "remix-gallery-cards", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "remix-gallery-cards", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "remix-gallery-visibility", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "remix-gallery-visibility", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "remix-gallery-visibility", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "resource-select", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "resource-select", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "resource-select", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "comment-section", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "comment-section", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "comment-section", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "user-creator", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "user-creator", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "user-creator", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "active-sales", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "active-sales", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "active-sales", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "storyline-posts", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "storyline-posts", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "storyline-posts", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "sticker-placements", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "sticker-placements", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "sticker-placements", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "votable-tags", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "votable-tags", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "votable-tags", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "engaged-models", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "engaged-models", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "engaged-models", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "donation-goal", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "donation-goal", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "donation-goal", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "placement-space", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "placement-space", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "placement-space", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "check-notifications", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "check-notifications", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "check-notifications", "mode": "shadow", "outcome": "fallback"},
		{"feed_endpoint": "generation-data", "mode": "serve", "outcome": "served_empty"},
		{"feed_endpoint": "generation-data", "mode": "shadow", "outcome": "served"},
		{"feed_endpoint": "generation-data", "mode": "shadow", "outcome": "fallback"},
	} {
		if _, found := metricValue(t, reg, "feed_go_requests_total", l); found {
			t.Errorf("requests%v exists, but its path cannot count it", l)
		}
	}
	for _, e := range served {
		l := map[string]string{"feed_endpoint": e, "mode": "serve", "outcome": "region_blocked"}
		v, found := metricValue(t, reg, "feed_go_requests_total", l)
		if e == "site-search" {
			if found {
				t.Errorf("requests%v exists: site-search hands a blocked region back", l)
			}
			continue
		}
		if !found || v != 0 {
			t.Errorf("requests%v = %v found=%v, want a 0 series", l, v, found)
		}
	}
	for _, e := range all {
		l := map[string]string{"feed_endpoint": e, "mode": "shadow", "outcome": "region_blocked"}
		if _, found := metricValue(t, reg, "feed_go_requests_total", l); found {
			t.Errorf("requests%v exists: the shadow never answers a 451", l)
		}
	}
	if v, found := metricValue(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": "infinite", "mode": "serve", "outcome": "feed_unavailable"}); !found || v != 0 {
		t.Errorf("requests{infinite,serve,feed_unavailable} = %v found=%v, want a 0 series", v, found)
	}
	for _, mode := range []string{"serve", "shadow"} {
		for _, e := range all {
			if e == "infinite" && mode == "serve" {
				continue
			}
			l := map[string]string{"feed_endpoint": e, "mode": mode, "outcome": "feed_unavailable"}
			if _, found := metricValue(t, reg, "feed_go_requests_total", l); found {
				t.Errorf("requests%v exists: only the public image.getInfinite route answers the feed 503", l)
			}
		}
	}
	if v, found := metricValue(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": "v1-models-id", "mode": "serve", "outcome": "not_found"}); !found || v != 0 {
		t.Errorf("requests{v1-models-id,serve,not_found} = %v found=%v, want a 0 series", v, found)
	}
	for _, mode := range []string{"serve", "shadow"} {
		for _, e := range all {
			if e == "v1-models-id" && mode == "serve" {
				continue
			}
			l := map[string]string{"feed_endpoint": e, "mode": mode, "outcome": "not_found"}
			if _, found := metricValue(t, reg, "feed_go_requests_total", l); found {
				t.Errorf("requests%v exists: only the public single-model route answers Node's 404", l)
			}
		}
	}
	for _, e := range served {
		l := map[string]string{"feed_endpoint": e, "mode": "serve", "outcome": "fixed_answer"}
		v, found := metricValue(t, reg, "feed_go_requests_total", l)
		if !found || v != 0 {
			t.Errorf("requests%v = %v found=%v, want a 0 series", l, v, found)
		}
	}
	for _, e := range all {
		l := map[string]string{"feed_endpoint": e, "mode": "shadow", "outcome": "fixed_answer"}
		if _, found := metricValue(t, reg, "feed_go_requests_total", l); found {
			t.Errorf("requests%v exists: the shadow never writes a fixed answer", l)
		}
	}
	// training_data_omitted (a model answer with every Training Data file left out on a rules drift,
	// FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT): the two public model routes, serve only.
	for _, mode := range []string{"serve", "shadow"} {
		for _, e := range served {
			l := map[string]string{"feed_endpoint": e, "mode": mode, "outcome": "training_data_omitted"}
			v, found := metricValue(t, reg, "feed_go_requests_total", l)
			want := mode == "serve" && (e == "v1-models" || e == "v1-models-id")
			if found != want || v != 0 {
				t.Errorf("requests%v = %v found=%v, want found=%v at 0", l, v, found, want)
			}
		}
	}
	if _, found := metricValue(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": "v1-images", "mode": "serve", "outcome": "served_cached"}); found {
		t.Error("v1-images has no cached answer, yet a served_cached series exists")
	}
}

// Every shadow result the compare path can count is a 0 series per endpoint: the diff results
// (fields, order, membership) and the matches they are a share of, and only those.
func TestShadowResultsAreSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	// source="shadow": 7 endpoints (not site-search: not shadowed, its Node implementation is deleted) x
	// 10 results, less match_cached on the 6 without a cached answer, order on v1-models-id (one model:
	// ClassifyV1ModelID has no order), and match_empty on as-posts. source="serve-parity" (the
	// same family, seedServeParity): the 1 replayed tRPC feed endpoint (infinite: not as-posts or
	// model-getall, whose Node implementations are deleted, so they are not replayed) x 6 results; neither
	// model route, the list or v1-models-id, nor the images route (the Node implementation of each is
	// deleted, so none is replayed); remix-gallery-visibility x 4
	// (match, fields, bad_request, node_not_found: one object, so no order, membership or match_empty;
	// no cached answer); site search is not replayed (its Node implementation is deleted), so none of
	// its serve-parity results. A curried vector collects the whole family.
	// v1-model-versions is not replayed either (its Node implementation is deleted, DESIGN.md §20.8).
	if n := testutil.CollectAndCount(m.ShadowResults); n != 7*10-6-1-1+1*6+4 {
		t.Fatalf("feed_go_shadow_compare_total has %d series at construction, want 62 + 6 + 4", n)
	}
	common := []string{"match", "fields", "membership", "unsupported", "deadline", "go_error", "bad_request"}
	for _, e := range []string{"as-posts", "v1-images", "infinite", "model-getall", "v1-models", "v1-models-id", "model-associated"} {
		results := append([]string(nil), common...)
		if e != "v1-models-id" {
			results = append(results, "order")
		}
		if e != "as-posts" {
			results = append(results, "match_empty")
		}
		for _, r := range results {
			if v, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": e, "result": r}); !found || v != 0 {
				t.Errorf("shadow_compare{%s,%s} = %v found=%v, want a 0 series", e, r, v, found)
			}
		}
	}
	if v, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": "v1-models-id", "result": "match_cached"}); !found || v != 0 {
		t.Errorf("shadow_compare{v1-models-id,match_cached} = %v found=%v, want a 0 series", v, found)
	}
	for _, c := range [][2]string{{"as-posts", "match_cached"}, {"v1-models-id", "order"}, {"as-posts", "match_empty"}, {"site-search", "order"}, {"site-search", "match_empty"}, {"site-search", "match"}, {"site-search", "deadline"}} {
		if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": c[0], "result": c[1]}); found {
			t.Errorf("shadow_compare{%s,%s} exists, but the compare path cannot count it", c[0], c[1])
		}
	}
}

// The fallback reasons every compute can end in (Server.within: deadline, canceled, panic) are 0
// series for each mode's endpoints, with serve's `error` and `bulkhead`; serving, the
// request-determined reasons are seeded too (TestRequestFallbackReasonsAreSeeded); the other
// endpoint-specific reasons stay lazy.
func TestComputeFallbackReasonsAreSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	// The sum, in order: each serve route x (bulkhead, error, deadline, canceled, panic); each
	// shadow endpoint x (deadline, canceled, panic); each probe endpoint x the same three; and the
	// request-determined serve series (TestRequestFallbackReasonsAreSeeded); the key-state serve
	// series (TestKeyStateFallbackReasonsAreSeeded); and the viewer-state serve series
	// (TestViewerStateFallbackReasonsAreSeeded); and the flag-state serve series, generationDataRequiresLogin's
	// and imageHotSort's (TestFlagStateFallbackReasonsAreSeeded).
	// The last 3: model-associated's shadow hand-backs (AssociatedShadowReasons).
	// The viewer-state 1 + 2 + 1: model.getAll's pending hold, model-associated's API key and session,
	// image.getInfinite's own media tab.
	const want = 36*5 + 7*3 + 4*3 + 546 + 2 + 1 + 2 + 1 + 8 + 3
	if n := testutil.CollectAndCount(m.Fallbacks); n != want {
		t.Fatalf("feed_go_fallback_total has %d series at construction, want %d", n, want)
	}
	cases := map[string]struct {
		endpoints, reasons []string
	}{
		"serve":  {[]string{"as-posts", "model-getall", "infinite", "v1-models", "v1-models-id", "v1-images", "site-search", "home-block", "resource-select", "remix-gallery-cards", "comment-section", "remix-gallery-visibility", "user-creator", "active-sales", "storyline-posts", "sticker-placements", "votable-tags", "engaged-models", "donation-goal", "placement-space", "check-notifications", "generation-data", "model-associated", "live-now", "site-status", "bug-latest", "sticker-cosmetics", "chat-unread-count", "dismissed-announcements", "free-standing", "search-hydration", "entity-collaborators", "auctions", "followed-announcements", "contest-details"}, []string{"bulkhead", "error", "deadline", "canceled", "panic"}},
		"shadow": {[]string{"as-posts", "v1-images", "infinite", "model-getall", "v1-models", "v1-models-id", "model-associated"}, []string{"deadline", "canceled", "panic"}},
		"probe":  {[]string{"as-posts", "infinite", "model-getall", "v1-images"}, []string{"deadline", "canceled", "panic"}},
	}
	// model-associated's shadow hand-backs are 0 series; another of its reasons stays lazy.
	for _, r := range []string{"verified-bot", "model-assoc-articles", "model-assoc-wildcards"} {
		if v, found := metricValue(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": "model-associated", "mode": "shadow", "reason": r}); !found || v != 0 {
			t.Errorf("fallback{model-associated,shadow,%s} = %v found=%v, want a 0 series", r, v, found)
		}
	}
	if _, found := metricValue(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": "model-associated", "mode": "shadow", "reason": "model-assoc-sponsored"}); found {
		t.Error("fallback{model-associated,shadow,model-assoc-sponsored} is seeded")
	}
	// Site search has no shadow (its Node implementation is deleted): none of its shadow series.
	for _, r := range []string{"deadline", "canceled", "panic"} {
		if _, found := metricValue(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": "site-search", "mode": "shadow", "reason": r}); found {
			t.Errorf("fallback{site-search,shadow,%s} is seeded", r)
		}
	}
	for mode, c := range cases {
		for _, e := range c.endpoints {
			for _, r := range c.reasons {
				l := map[string]string{"feed_endpoint": e, "mode": mode, "reason": r}
				if v, found := metricValue(t, reg, "feed_go_fallback_total", l); !found || v != 0 {
					t.Errorf("fallback%v = %v found=%v, want a 0 series", l, v, found)
				}
			}
		}
	}
}

// Invariant guards (these series were seeded before the outcome seeding, and still are): the panic
// counter per where, and every devalue write result on the tRPC routes. The error counter is NOT
// seeded: its class label is ~70 values per endpoint and mode, far past what is ever reached.
func TestPanicsDevalueSeededErrorsLazy(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	if n := testutil.CollectAndCount(m.Panics); n != 5 {
		t.Errorf("feed_go_panics_total has %d series, want 5", n)
	}
	for _, w := range []string{"serve", "shadow", "probe", "serve-parity", "eval-capture"} {
		if v, found := metricValue(t, reg, "feed_go_panics_total", map[string]string{"where": w}); !found || v != 0 {
			t.Errorf("panics{%s} = %v found=%v, want a 0 series", w, v, found)
		}
	}
	for _, e := range []string{"as-posts", "model-getall", "infinite"} {
		if v, found := metricValue(t, reg, "feed_go_devalue_write_total", map[string]string{"feed_endpoint": e, "result": "superjson_fallback"}); !found || v != 0 {
			t.Errorf("devalue_write{%s,superjson_fallback} = %v found=%v, want a 0 series", e, v, found)
		}
	}
	if n := testutil.CollectAndCount(m.Errors); n != 0 {
		t.Errorf("feed_go_errors_total has %d series at construction, want none (unbounded class)", n)
	}
}

// wantRequestFallbackReasons is RequestFallbackReasons as a literal: every reason a request alone
// decides, per public route, that the route's serve path can produce.
var wantRequestFallbackReasons = map[string][]string{
	EndpointAsPosts: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key", "input-sort", "input-include",
		"input-include-no-cosmetics", "input-cursor", "input-tools", "input-techniques",
		"input-collectionId", "input-collectionTagId", "input-postId", "input-postIds", "input-userId",
		"input-username", "input-hubId", "input-hubExcludedSources", "input-imageId", "input-reviewId",
		"input-skip", "input-ids", "input-prioritizedUserIds", "input-reactions", "input-followed",
		"input-hidden", "input-newCreators", "input-includeBaseModel", "input-pending",
		"input-pendingReviewOnly", "input-poiOnly", "input-minorOnly", "input-withTags", "input-jumpTo",
		"input-baseModels", "input-notPublished", "input-scheduled", "input-publishedOnly",
	},
	EndpointInfinite: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token",
		"input-envelope", "input-invalid", "input-unknown-key", "input-sort", "input-include",
		"input-cursor", "input-tools", "input-techniques",
		"input-collectionTagId", "ids-not-int4", "collection-id", "collection-tag-id",
		"infinite-user-zero", "prioritized-cursor", "collection-random-cursor", "collection-random-post-id",
		"input-postIds", "input-hubId", "input-hubExcludedSources", "input-imageId", "input-reviewId",
		"input-skip", "input-hidden", "input-includeBaseModel", "input-pendingReviewOnly",
		"input-poiOnly", "input-minorOnly", "input-withTags", "input-jumpTo", "input-notPublished",
		"input-scheduled", "input-publishedOnly",
	},
	EndpointModelGetAll: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key", "input-ids",
		"model-cursor", "model-sort-recently-added", "model-collection-id", "model-ids", "model-version-ids",
		"input-hidePaid", "input-published-range",
		"input-query", "input-hidden", "input-followed", "input-newCreators",
		"input-pending", "input-supportsGeneration",
		"input-isFeatured", "input-availability", "input-publishedFrom", "input-publishedTo",
		"input-poiOnly", "input-minorOnly", "input-page", "input-priceMin", "input-priceMax",
		"input-downloadable",
		// The price port's leftovers (FEED_GO_GETALL_SERVE_PRICE on): a value the schema refuses, and a
		// string JS Number may read otherwise.
		"input-price-invalid", "input-price-unread",
	},
	EndpointV1Models: {
		"method", "region-blocked", "crawler-user-agent", "bearer-token",
		"v1-models-conditional", "v1-models-host", "v1-models-session-cookie", "v1-models-etag",
		"v1-models-query-encoding", "v1-models-authed-only", "v1-models-query", "v1-models-limit",
		"v1-models-input-number", "v1-models-sort", "v1-models-input-enum", "v1-models-input-duplicate",
		"v1-models-input-bool", "v1-models-ids", "v1-models-page-limit", "v1-models-cursor",
		"v1-models-input-enum-array", "v1-models-ids-number", "v1-models-query-cursor",
		"v1-models-sort-recently-added-query", "v1-models-ids-db-error", "v1-models-query-utf8",
		"v1-models-base-models-empty",
		"v1-models-tagname", "v1-models-user", "v1-models-rating", "v1-models-checkpointType",
		"v1-models-needsReview", "v1-models-paidAccess", "v1-models-hidePaid", "v1-models-onSale",
		"v1-models-modelVersionIds", "v1-models-supportsGeneration", "v1-models-fromPlatform",
		"v1-models-followed", "v1-models-newCreators", "v1-models-collectionId",
		"v1-models-collectionItemStatus", "v1-models-fileFormats", "v1-models-pending",
		"v1-models-collectionTagId", "v1-models-availability", "v1-models-disablePoi",
		"v1-models-disableMinor", "v1-models-isFeatured", "v1-models-poiOnly", "v1-models-minorOnly",
		"v1-models-allowNoCredit", "v1-models-allowCommercialUse", "v1-models-allowDerivatives",
		"v1-models-allowDifferentLicense", "v1-models-priceMin", "v1-models-priceMax", "v1-models-downloadable", "v1-models-downloadDisabled", "v1-models-browsingLevel", "v1-models-excludedModelIds",
		"v1-models-excludedUserIds", "v1-models-excludedTagIds", "v1-models-excludedImageIds",
	},
	EndpointV1ModelsID: {
		"method", "region-blocked", "crawler-user-agent", "bearer-token",
		"v1-models-conditional", "v1-models-host", "v1-models-origin", "v1-models-path", "v1-models-id",
		"v1-models-id-unread",
	},
	EndpointV1ModelVersions: {
		"method", "region-blocked", "crawler-user-agent", "bearer-token", "v1-model-versions-session-cookie",
		"v1-model-versions-etag", "v1-model-versions-conditional", "v1-model-versions-path", "v1-model-versions-id",
		"v1-models-host", "v1-model-versions-region",
	},
	EndpointV1Images: {
		"method", "region-blocked", "crawler-user-agent", "bearer-token",
		"v1-images-conditional", "v1-images-session-cookie", "input-unknown-key",
		"v1-host", "v1-query-encoding", "v1-input-duplicate", "v1-input-number", "v1-input-username",
		"v1-input-period", "v1-input-type", "v1-input-ids", "v1-input-bool", "v1-image-id", "v1-tags",
		"v1-base-models", "v1-user-zero", "v1-model-only", "v1-sort", "v1-with-tags", "v1-cursor",
		"v1-legacy-cursor", "v1-page-limit",
	},
	EndpointSearch: {
		"method", "region-blocked", "bearer-token", "search-path", "search-etag", "search-content-type",
		"search-body-size", "search-input", "search-input-invalid", "search-input-duplicate",
		"input-unknown-key", "search-index", "search-rate-limit-ip", "search-profanity",
		// FEED_GO_SEARCH_ANSWER_METHOD's hand-backs (searchMethod).
		"search-method-method", "search-method-path", "search-method-body", "search-method-conditional",
	},
	EndpointHomeBlock: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointRemixCards: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointRemixVisibility: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointResourceSelect: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointCommentSection: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointUserCreator: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointActiveSales: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointStorylinePosts: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointStickerPlacements: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointVotableTags: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointEngagedModels: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointDonationGoal: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointPlacementSpace: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	// No input schema: nothing is input-invalid or an unknown key.
	EndpointCheckNotifications: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope",
	},
	EndpointGenerationData: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointAssociated: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	// No input schema: nothing is input-invalid or an unknown key.
	EndpointLiveNow: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope",
	},
	EndpointSiteStatus: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope",
	},
	// A `domain` outside the enum is input-invalid; other keys are stripped (no input-unknown-key).
	EndpointBugLatest: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid",
	},
	EndpointStickerCosmetics: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	// No input schema: nothing is input-invalid or an unknown key.
	EndpointChatUnreadCount: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope",
	},
	// A `domain` outside the enum is input-invalid; other keys are stripped (no input-unknown-key).
	EndpointDismissedAnnouncements: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid",
	},
	// getPlacementSpaceSchema's input (placementspace.ParseInput).
	EndpointFreeStanding: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	// getUserSearchHydrationSchema's input (searchhydration.ParseInput).
	EndpointSearchHydration: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	// getEntityCollaboratorsInput's input (entitycollaborators.ParseInput).
	EndpointEntityCollaborators: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	// No input schema, as chat.getUnreadCount.
	// The procedure's input (followedannouncements.ParseInput).
	EndpointFollowedAnnouncements: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	// getByIdSchema's input (contestdetails.ParseInput).
	EndpointContestDetails: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope", "input-invalid", "input-unknown-key",
	},
	EndpointAuctions: {
		"method", "region-blocked", "crawler-user-agent", "crawler-unreadable",
		"bearer-malformed", "bearer-multiple-headers", "bearer-query-token", "verified-bot",
		"input-envelope",
	},
}

// The request-determined fallback reasons exist at 0 on a fresh registry, for mode serve on their
// own route only: a comparison of fallback rates over a window that subtracts them reads a new
// process's first such fallback as an increase, not as the birth of its series.
func TestRequestFallbackReasonsAreSeeded(t *testing.T) {
	got := RequestFallbackReasons()
	if !slices.Equal(slices.Sorted(maps.Keys(got)), slices.Sorted(slices.Values(ServedEndpoints))) {
		t.Fatalf("RequestFallbackReasons covers %v, want the served endpoints %v", slices.Sorted(maps.Keys(got)), ServedEndpoints)
	}
	total := 0
	for e, want := range wantRequestFallbackReasons {
		w := slices.Sorted(slices.Values(want))
		if g := got[e]; !slices.Equal(g, w) {
			t.Errorf("RequestFallbackReasons()[%s] =\n  %v\nwant\n  %v", e, g, w)
		}
		total += len(want)
	}
	if total != 546 {
		t.Errorf("the literal holds %d (endpoint, reason) pairs, want 546", total)
	}

	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for e, reasons := range wantRequestFallbackReasons {
		for _, r := range reasons {
			l := map[string]string{"feed_endpoint": e, "mode": "serve", "reason": r}
			if v, found := metricValue(t, reg, "feed_go_fallback_total", l); !found || v != 0 {
				t.Errorf("fallback%v = %v found=%v, want a 0 series", l, v, found)
			}
			for _, mode := range []string{"shadow", "probe"} {
				if mode == "shadow" && e == EndpointAssociated && slices.Contains(AssociatedShadowReasons, r) {
					continue // model-associated's shadow hand-backs (TestComputeFallbackReasonsAreSeeded)
				}
				l := map[string]string{"feed_endpoint": e, "mode": mode, "reason": r}
				if _, found := metricValue(t, reg, "feed_go_fallback_total", l); found {
					t.Errorf("fallback%v exists: only the serve series are seeded", l)
				}
			}
		}
	}
	// Reachable nowhere, or not on that route: no phantom series.
	for _, c := range [][2]string{
		{EndpointV1Models, "v1-models-favorites"},             // authed-only wins (a 401)
		{EndpointV1Models, "v1-models-hidden"},                // authed-only wins (a 401)
		{EndpointV1Models, "v1-models-path"},                  // the route's pattern is the list path itself
		{EndpointV1Models, "v1-models-origin"},                // the single-model route's check
		{EndpointV1ModelsID, "v1-models-etag"},                // the list's check
		{EndpointAsPosts, "bearer-token"},                     // the tRPC routes: API keys not configured
		{EndpointInfinite, "verified-bot"},                    // getInfinite reads a verified crawler
		{EndpointInfinite, "input-collectionId"},              // getInfinite answers a collection
		{EndpointV1Models, "bearer-malformed"},                // preflight refuses every credential first (switch-gated: §16.12)
		{EndpointAsPosts, "v1-host"},                          // GET /api/v1/images's reason, not the gallery's
		{EndpointV1Images, "v1-path"},                         // the route's pattern is the images path itself
		{EndpointV1Images, "v1-models-host"},                  // the model routes' check
		{EndpointV1Images, "v1-images-session"},               // a resolved session: not the request alone
		{EndpointHomeBlock, "bearer-token"},                   // the tRPC routes: API keys not configured
		{EndpointHomeBlock, "input-ids"},                      // model.getAll's input, not this one's
		{EndpointRemixCards, "bearer-token"},                  // the tRPC routes: API keys not configured
		{EndpointRemixCards, "input-ids"},                     // model.getAll's input, not this one's
		{EndpointRemixVisibility, "bearer-token"},             // the tRPC routes: API keys not configured
		{EndpointRemixVisibility, "input-ids"},                // model.getAll's input, not this one's
		{EndpointResourceSelect, "bearer-token"},              // the tRPC routes: API keys not configured
		{EndpointCommentSection, "bearer-token"},              // the tRPC routes: API keys not configured
		{EndpointCommentSection, "input-ids"},                 // model.getAll's input, not this one's
		{EndpointUserCreator, "bearer-token"},                 // the tRPC routes: API keys not configured
		{EndpointUserCreator, "input-ids"},                    // model.getAll's input, not this one's
		{EndpointActiveSales, "bearer-token"},                 // the tRPC routes: API keys not configured
		{EndpointActiveSales, "input-ids"},                    // model.getAll's input, not this one's
		{EndpointStorylinePosts, "bearer-token"},              // the tRPC routes: API keys not configured
		{EndpointStorylinePosts, "input-ids"},                 // model.getAll's input, not this one's
		{EndpointStickerPlacements, "bearer-token"},           // the tRPC routes: API keys not configured
		{EndpointStickerPlacements, "input-ids"},              // model.getAll's input, not this one's
		{EndpointVotableTags, "bearer-token"},                 // the tRPC routes: API keys not configured
		{EndpointVotableTags, "input-ids"},                    // model.getAll's input, not this one's
		{EndpointEngagedModels, "bearer-token"},               // the tRPC routes: API keys not configured
		{EndpointEngagedModels, "input-ids"},                  // model.getAll's input, not this one's
		{EndpointDonationGoal, "bearer-token"},                // the tRPC routes: API keys not configured
		{EndpointDonationGoal, "input-ids"},                   // model.getAll's input, not this one's
		{EndpointPlacementSpace, "bearer-token"},              // the tRPC routes: API keys not configured
		{EndpointPlacementSpace, "input-ids"},                 // model.getAll's input, not this one's
		{EndpointCheckNotifications, "bearer-token"},          // the tRPC routes: API keys not configured
		{EndpointCheckNotifications, "input-invalid"},         // no input schema
		{EndpointGenerationData, "bearer-token"},              // the tRPC routes: API keys not configured
		{EndpointGenerationData, "input-ids"},                 // model.getAll's input, not this one's
		{EndpointAssociated, "bearer-token"},                  // the tRPC routes: API keys not configured
		{EndpointAssociated, "input-ids"},                     // model.getAll's input, not this one's
		{EndpointLiveNow, "bearer-token"},                     // the tRPC routes: API keys not configured
		{EndpointLiveNow, "input-invalid"},                    // no input schema
		{EndpointSiteStatus, "bearer-token"},                  // the tRPC routes: API keys not configured
		{EndpointSiteStatus, "input-invalid"},                 // no input schema
		{EndpointBugLatest, "bearer-token"},                   // the tRPC routes: API keys not configured
		{EndpointBugLatest, "input-unknown-key"},              // zod strips unknown keys
		{EndpointStickerCosmetics, "bearer-token"},            // the tRPC routes: API keys not configured
		{EndpointStickerCosmetics, "input-ids"},               // model.getAll's input, not this one's
		{EndpointChatUnreadCount, "bearer-token"},             // the tRPC routes: API keys not configured
		{EndpointChatUnreadCount, "input-invalid"},            // no input schema
		{EndpointDismissedAnnouncements, "bearer-token"},      // the tRPC routes: API keys not configured
		{EndpointDismissedAnnouncements, "input-unknown-key"}, // zod strips unknown keys
		{EndpointFreeStanding, "bearer-token"},                // the tRPC routes: API keys not configured
		{EndpointFreeStanding, "input-ids"},                   // model.getAll's input, not this one's
		{EndpointSearchHydration, "bearer-token"},             // the tRPC routes: API keys not configured
		{EndpointSearchHydration, "input-ids"},                // model.getAll's input, not this one's
		{EndpointEntityCollaborators, "bearer-token"},         // the tRPC routes: API keys not configured
		{EndpointEntityCollaborators, "input-ids"},            // model.getAll's input, not this one's
		{EndpointAuctions, "bearer-token"},                    // the tRPC routes: API keys not configured
		{EndpointAuctions, "input-invalid"},                   // no input schema
		{EndpointFollowedAnnouncements, "bearer-token"},       // the tRPC routes: API keys not configured
		{EndpointFollowedAnnouncements, "input-ids"},          // model.getAll's input, not this one's
		{EndpointContestDetails, "bearer-token"},              // the tRPC routes: API keys not configured
		{EndpointContestDetails, "input-ids"},                 // model.getAll's input, not this one's
	} {
		l := map[string]string{"feed_endpoint": c[0], "mode": "serve", "reason": c[1]}
		if _, found := metricValue(t, reg, "feed_go_fallback_total", l); found {
			t.Errorf("fallback%v exists, but that route cannot produce it", l)
		}
	}
}

// wantKeyStateFallbackReasons is keyStateFallbackReasons as a literal: the hand-back reasons an API
// key's scope decides (key state, not the request alone), seeded for mode serve on their route only.
var wantKeyStateFallbackReasons = map[string][]string{
	EndpointInfinite:    {"infinite-key-scope-envelope"},
	EndpointModelGetAll: {"getall-key-scope-envelope"},
}

// wantViewerStateFallbackReasons is viewerStateFallbackReasons as a literal: on model.getAll, the
// hand-back of a `pending` page whose image read the review-hold rule changes
// (modelfeed.ReasonPendingHeld, FEED_GO_GETALL_HANDBACK_PENDING_HELD): the session's viewer (signed in,
// moderator, key user) decides it with the input, so it is not request-determined.
var wantViewerStateFallbackReasons = map[string][]string{
	EndpointModelGetAll: {"model-getall-pending-held"},
	EndpointAssociated:  {"model-assoc-api-key", "model-associated-signed-in"},
	EndpointInfinite:    {"infinite-own-media-tab"},
}

// The viewer-state reasons exist at 0 for mode serve on their own route only, are modelfeed's own
// reason, and are outside the request-determined class (requestDeterminedRe, RequestFallbackReasons).
func TestViewerStateFallbackReasonsAreSeeded(t *testing.T) {
	if !maps.EqualFunc(viewerStateFallbackReasons, wantViewerStateFallbackReasons, slices.Equal[[]string]) {
		t.Fatalf("viewerStateFallbackReasons = %v, want %v", viewerStateFallbackReasons, wantViewerStateFallbackReasons)
	}
	if modelfeed.ReasonPendingHeld != "model-getall-pending-held" {
		t.Fatalf("modelfeed.ReasonPendingHeld = %q", modelfeed.ReasonPendingHeld)
	}
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	request := RequestFallbackReasons()
	for e, reasons := range wantViewerStateFallbackReasons {
		for _, r := range reasons {
			if requestDeterminedRe.MatchString(r) {
				t.Errorf("%q matches requestDeterminedRe, but the session's viewer decides it", r)
			}
			for re, rs := range request {
				if slices.Contains(rs, r) {
					t.Errorf("RequestFallbackReasons()[%s] holds %q, a viewer-state reason", re, r)
				}
			}
			for _, ep := range ServedEndpoints {
				for _, mode := range []string{"serve", "shadow", "probe"} {
					l := map[string]string{"feed_endpoint": ep, "mode": mode, "reason": r}
					v, found := metricValue(t, reg, "feed_go_fallback_total", l)
					if ep == e && mode == "serve" {
						if !found || v != 0 {
							t.Errorf("fallback%v = %v found=%v, want a 0 series", l, v, found)
						}
					} else if found {
						t.Errorf("fallback%v exists: only %s serve is seeded with it", l, e)
					}
				}
			}
		}
	}
}

// The key-state reasons exist at 0 for mode serve on their own route only, are emitted by the code,
// and are outside the request-determined class (requestDeterminedRe, RequestFallbackReasons): a key's
// scope is key state, so a consumer subtracting request-determined reasons must not subtract them.
func TestKeyStateFallbackReasonsAreSeeded(t *testing.T) {
	if !maps.EqualFunc(keyStateFallbackReasons, wantKeyStateFallbackReasons, slices.Equal[[]string]) {
		t.Fatalf("keyStateFallbackReasons = %v, want %v", keyStateFallbackReasons, wantKeyStateFallbackReasons)
	}
	src, err := os.ReadFile("infinite_credential.go")
	if err != nil {
		t.Fatal(err)
	}
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	request := RequestFallbackReasons()
	for e, reasons := range wantKeyStateFallbackReasons {
		for _, r := range reasons {
			if requestDeterminedRe.MatchString(r) {
				t.Errorf("%q matches requestDeterminedRe, but a key's scope decides it", r)
			}
			for re, rs := range request {
				if slices.Contains(rs, r) {
					t.Errorf("RequestFallbackReasons()[%s] holds %q, a key-state reason", re, r)
				}
			}
			if !strings.Contains(string(src), `fallback.New("`+r+`")`) {
				t.Errorf("no fallback.New(%q) in infinite_credential.go", r)
			}
			for _, ep := range ServedEndpoints {
				for _, mode := range []string{"serve", "shadow", "probe"} {
					l := map[string]string{"feed_endpoint": ep, "mode": mode, "reason": r}
					v, found := metricValue(t, reg, "feed_go_fallback_total", l)
					if ep == e && mode == "serve" {
						if !found || v != 0 {
							t.Errorf("fallback%v = %v found=%v, want a 0 series", l, v, found)
						}
					} else if found {
						t.Errorf("fallback%v exists: only %s serve can produce it", l, e)
					}
				}
			}
		}
	}
}

// requestDeterminedRe is the class of fallback reasons a request alone decides (its method, region,
// user agent, credential form, path, query or input), as names: anchored, as a label matcher is.
// It mirrors the reason set an external consumer of feed_go_fallback_total subtracts as
// request-determined (plus `bearer-token`, seeded here on the REST model routes): a change to either
// list must be made to both, and to unservedRequestReasons below.
var requestDeterminedRe = regexp.MustCompile(`^(?:input-.+|method|region-blocked|crawler-user-agent|crawler-unreadable|verified-bot|bearer-token|bearer-malformed|bearer-multiple-headers|bearer-query-token|model-cursor|model-sort-recently-added|model-collection-id|model-ids|model-version-ids|collection-id|collection-tag-id|collection-random-cursor|collection-random-post-id|ids-not-int4|infinite-user-zero|prioritized-cursor|v1-images-(?:conditional|session-cookie)|v1-model-versions-(?:session-cookie|etag|conditional|path|id|region)|search-(?:method-(?:method|path|body|conditional)|path|etag|content-type|body-size|input|input-invalid|input-duplicate|index|rate-limit-ip|profanity)|v1-models-(?:origin|session-cookie|conditional|etag|host|path|id|id-unread|ids|ids-number|ids-db-error|base-models-empty|query|query-encoding|query-utf8|query-cursor|authed-only|sort|sort-recently-added-query|limit|page-limit|cursor|input-enum|input-enum-array|input-number|input-bool|input-duplicate|tagname|user|rating|favorites|hidden|checkpointType|needsReview|paidAccess|hidePaid|onSale|modelVersionIds|supportsGeneration|fromPlatform|followed|newCreators|collectionId|collectionItemStatus|fileFormats|pending|collectionTagId|availability|disablePoi|disableMinor|isFeatured|poiOnly|minorOnly|allowNoCredit|allowCommercialUse|allowDerivatives|allowDifferentLicense|priceMin|priceMax|downloadable|downloadDisabled|browsingLevel|excludedModelIds|excludedUserIds|excludedTagIds|excludedImageIds)|v1-(?:host|path|query-encoding|input-duplicate|input-number|input-username|input-period|input-type|input-ids|input-bool|image-id|tags|base-models|user-zero|model-only|sort|with-tags|cursor|legacy-cursor|page-limit))$`)

// unservedRequestReasons are the request-determined reasons no public route produces: `v1-path`
// (feed.ServeV1's nextPage on a path other than the images route's, which a shadow sample can carry
// and the public route, mounted on that exact path, cannot). Part of the same mirrored reason set as
// requestDeterminedRe: keep it in step with that consumer's list.
var unservedRequestReasons = []string{"v1-path"}

// prefixedReasonSites are the call sites that build a fallback reason at run time (`"input-" + k`),
// per file. A new one fails TestRequestFallbackReasonsAreEmitted until its reasons are seeded, or it
// is listed here as outside the request-determined class.
var prefixedReasonSites = map[string]int{
	"internal/feed/input.go":      2, // parseInput's unsupported keys; int4IDs (tools, techniques)
	"internal/modelfeed/input.go": 1, // Parse's unsupported keys
	"internal/v1models/query.go":  1, // ParseList's unported keys
	"internal/feed/infinite.go":   1, // feed-<refusal>: the feed service's query mapper refused it, not seeded
	"internal/feed/pager.go":      1, // feed-<refusal>: the same, on the posts gallery
	// comment-mask-<profanity reason>: the masking filter's state (its flag and lists), not the request's
	"internal/server/commentv3.go": 1,
}

var (
	literalReasonRe  = regexp.MustCompile(`fallback\.(?:New|Newf|Safef|NewfSafe|Wrap)\(\s*"([^"]+)"\s*(\+)?`)
	reasonCallSiteRe = regexp.MustCompile(`fallback\.(?:New|Newf|Safef|NewfSafe|Wrap)\(`)
)

// Every seeded reason is one the code emits, and every request-determined reason the code emits is
// seeded (or is one no public route produces: unservedRequestReasons). A reason written as a literal at a
// fallback call site is found in the module's source; a reason built from a key is produced by the
// route's own parser on an input holding that key.
func TestRequestFallbackReasonsAreEmitted(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	literals := map[string]bool{}
	prefixed := map[string]int{}
	scanned, sites := 0, 0
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if name := d.Name(); name == "testdata" || name == "node_modules" || (strings.HasPrefix(name, ".") && path != root) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		b, err := os.ReadFile(path) //nolint:gosec // G304: path is a source file of this module, from the walk
		if err != nil {
			return err
		}
		scanned++
		rel, _ := filepath.Rel(root, path)
		sites += len(reasonCallSiteRe.FindAll(b, -1))
		for _, m := range literalReasonRe.FindAllSubmatch(b, -1) {
			if len(m[2]) > 0 {
				prefixed[filepath.ToSlash(rel)]++
				continue
			}
			literals[string(m[1])] = true
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// Positive controls: the scan read the module, and found its known literals and key-built sites.
	if scanned < 50 || sites < 200 || !literals["method"] || !literals["v1-models-conditional"] || !literals["bulkhead"] {
		t.Fatalf("scanned %d files, %d call sites (method %v, v1-models-conditional %v, bulkhead %v): the scan sees no module",
			scanned, sites, literals["method"], literals["v1-models-conditional"], literals["bulkhead"])
	}
	if !maps.Equal(prefixed, prefixedReasonSites) {
		t.Errorf("key-built reason sites = %v, want %v", prefixed, prefixedReasonSites)
	}

	seeded := map[string]bool{}
	for e, reasons := range RequestFallbackReasons() {
		for _, r := range reasons {
			seeded[r] = true
			if !requestDeterminedRe.MatchString(r) {
				t.Errorf("%s seeds %q, which no request alone decides", e, r)
			}
			if literals[r] {
				continue
			}
			if got := parsedReason(e, r); got != r {
				t.Errorf("%s seeds %q: no literal call site, and its parser on that key answers %q", e, r, got)
			}
		}
	}
	for r := range literals {
		if requestDeterminedRe.MatchString(r) && !seeded[r] && !slices.Contains(unservedRequestReasons, r) {
			t.Errorf("the code emits %q, a request-determined reason no route seeds", r)
		}
	}
	for _, r := range unservedRequestReasons {
		if !literals[r] {
			t.Errorf("unservedRequestReasons lists %q, which no call site emits", r)
		}
		if seeded[r] {
			t.Errorf("unservedRequestReasons lists %q, which a route seeds", r)
		}
	}
}

// parsedReason is the fallback reason the endpoint's own parser answers for an input holding only the
// key reason names (input-<key>, v1-models-<key>): a truthy value, or for an int4 id list one entry
// past int4. "" when the parser does not fall back.
func parsedReason(endpoint, reason string) string {
	if endpoint == EndpointV1Models {
		k, ok := strings.CutPrefix(reason, "v1-models-")
		if !ok {
			return ""
		}
		_, err := v1models.ParseList(k + "=1")
		return fallback.Reason(err)
	}
	k, ok := strings.CutPrefix(reason, "input-")
	if !ok {
		return ""
	}
	in := map[string]any{k: float64(1)}
	if k == "tools" || k == "techniques" {
		in = map[string]any{k: []any{float64(1 << 32)}}
	}
	var err error
	switch endpoint {
	case EndpointAsPosts:
		_, err = feed.Parse(in)
	case EndpointInfinite:
		_, err = feed.ParseInfinite(in)
	case EndpointModelGetAll:
		_, err = modelfeed.ParseWith(in, modelfeed.Ports{})
	default:
		return ""
	}
	return fallback.Reason(err)
}
