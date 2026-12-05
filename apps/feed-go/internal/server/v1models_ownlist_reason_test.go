package server

import (
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The `reason` label of feed_go_v1_models_own_list_total: an own list handed back carries its fallback
// reason, bounded to the list route's known set (OwnListHandBackReasons; `other` outside it, `error` for
// a failure that is no fallback); every other outcome carries "". Every expected label is a literal.

func TestOwnListReason(t *testing.T) {
	for _, c := range []struct {
		err  error
		want string
	}{
		{fallback.New("v1-models-own-list-favorites-multiple"), "v1-models-own-list-favorites-multiple"},
		{fallback.New("v1-models-own-list-favorites-recently-added"), "v1-models-own-list-favorites-recently-added"},
		{fallback.New("v1-models-own-list-signed-out"), "v1-models-own-list-signed-out"},
		{fallback.New("v1-models-signed-in-file-preferences"), "v1-models-signed-in-file-preferences"},
		{fallback.New("v1-models-data-miss"), "v1-models-data-miss"},
		{fallback.New("v1-models-cursor"), "v1-models-cursor"},
		{fallback.New("v1-models-limit"), "v1-models-limit"},
		{fallback.New("deadline"), "deadline"},
		{fallback.New("panic"), "panic"},
		{fallback.Newf("v1-models-unconfigured-urls", "detail %d", 1), "v1-models-unconfigured-urls"},
		{errors.New("replica down"), "error"},
		{fallback.New("zz-not-a-list-reason"), "other"},
		{fallback.New("v1-images-off"), "other"},
	} {
		if got := ownListReason(c.err); got != c.want {
			t.Errorf("ownListReason(%v) = %q, want %q", c.err, got, c.want)
		}
	}
}

// Seeding: every caller's non-hand-back outcomes under reason "" only, and handed-back under each
// reason of the set, `other` and `error` included; nothing else.
func TestOwnListReasonSeeded(t *testing.T) {
	set := OwnListHandBackReasons()
	for _, want := range []string{
		"other", "error", "deadline", "canceled", "panic",
		"v1-models-own-list-favorites-gone", "v1-models-own-list-favorites-multiple",
		"v1-models-own-list-favorites-permission", "v1-models-own-list-favorites-query-page",
		"v1-models-own-list-favorites-recently-added", "v1-models-own-list-input",
		"v1-models-own-list-signed-out", "v1-models-own-list-unconfigured",
		"v1-models-signed-in-file-preferences", "v1-models-signed-in-own-username",
		"v1-models-unconfigured-urls", "v1-models-cursor", "v1-models-query",
	} {
		if !slices.Contains(set, want) {
			t.Errorf("OwnListHandBackReasons lacks %q", want)
		}
	}
	if slices.Contains(set, "") || slices.Contains(set, "v1-models-own-list-favorites-missing") {
		t.Fatal("OwnListHandBackReasons holds \"\" or favorites-missing (its own outcome)")
	}
	if !slices.IsSorted(set) || len(slices.Compact(slices.Clone(set))) != len(set) {
		t.Fatal("OwnListHandBackReasons is not sorted and unique")
	}

	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, c := range []string{"session", "full-key", "scoped-key"} {
		for _, o := range []string{"answered", "unauthorized", "fixed", "favorites-missing"} {
			if v, found := metricValue(t, reg, "feed_go_v1_models_own_list_total", map[string]string{"feed_endpoint": "v1-models", "caller": c, "outcome": o, "reason": ""}); !found || v != 0 {
				t.Errorf("{%s,%s,\"\"} = %v (found %v), want an exported 0", c, o, v, found)
			}
			if _, found := metricValue(t, reg, "feed_go_v1_models_own_list_total", map[string]string{"feed_endpoint": "v1-models", "caller": c, "outcome": o, "reason": "other"}); found {
				t.Errorf("{%s,%s,other} is exported: only handed-back carries a reason", c, o)
			}
		}
		for _, r := range []string{"other", "error", "v1-models-own-list-favorites-multiple"} {
			if v, found := metricValue(t, reg, "feed_go_v1_models_own_list_total", map[string]string{"feed_endpoint": "v1-models", "caller": c, "outcome": "handed-back", "reason": r}); !found || v != 0 {
				t.Errorf("{%s,handed-back,%s} = %v (found %v), want an exported 0", c, r, v, found)
			}
		}
		if _, found := metricValue(t, reg, "feed_go_v1_models_own_list_total", map[string]string{"feed_endpoint": "v1-models", "caller": c, "outcome": "handed-back", "reason": ""}); found {
			t.Errorf("{%s,handed-back,\"\"} is exported", c)
		}
	}
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() == "feed_go_v1_models_own_list_total" {
			if n, want := len(mf.GetMetric()), 3*(4+len(set)); n != want {
				t.Fatalf("%d seeded series, want %d (3 callers x (4 outcomes + %d hand-back reasons))", n, want, len(set))
			}
			return
		}
	}
	t.Fatal("feed_go_v1_models_own_list_total is not exported")
}

// The ledger: every own-list and signed-in reason the list route's code can hand back once the caller
// is decided is in the set, so a new one is attributed rather than read as `other`. It fails when the
// code grows a reason the set lacks; the exclusions are the reasons that never reach handed-back.
func TestOwnListHandBackReasonLedger(t *testing.T) {
	notHandedBack := map[string]string{
		"v1-models-own-list-favorites-missing": "its own outcome, favorites-missing",
		"v1-models-own-list-key-no-session":    "the 401, answered here: outcome unauthorized",
		"v1-models-own-list-key-scope":         "the 401, answered here: outcome unauthorized",
		"v1-models-signed-in-own-list":         "the switch off: no caller is decided",
		"v1-models-key-own-list":               "the switch off, or a key with no user (unknown, uncacheable): no caller is decided",
		"v1-models-signed-in-moderator":        "before the caller is decided",
	}
	// `own-list` anywhere in the name (v1-models-availability-own-list ends in it), and every signed-in reason.
	lit := regexp.MustCompile(`"(v1-models-(?:[a-z0-9-]*own-list[a-z0-9-]*|signed-in-[a-z0-9-]+))"`)
	found := map[string]bool{}
	files := 0
	for _, dir := range []string{".", filepath.Join("..", "v1models")} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			name := e.Name()
			if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
				continue
			}
			b, err := os.ReadFile(filepath.Join(dir, name)) //nolint:gosec // G304: this module's own Go sources
			if err != nil {
				t.Fatal(err)
			}
			files++
			for _, m := range lit.FindAllStringSubmatch(string(b), -1) {
				found[m[1]] = true
			}
		}
	}
	// Positive control: the scan reads the sources and sees reasons known to be there.
	if files < 10 || !found["v1-models-own-list-favorites-gone"] || !found["v1-models-signed-in-file-preferences"] || !found["v1-models-own-list-key-scope"] {
		t.Fatalf("the scan read %d files and found %v: it does not see the sources", files, found)
	}
	set := OwnListHandBackReasons()
	for r := range found {
		if _, skip := notHandedBack[r]; skip {
			continue
		}
		if !slices.Contains(set, r) {
			t.Errorf("%s can be handed back on an own list but is not in OwnListHandBackReasons (it would read as other)", r)
		}
	}
	for r := range notHandedBack {
		if !found[r] {
			t.Errorf("the exclusion %s is no longer in the sources: drop it", r)
		}
	}
}

// End to end: a session's favorites list handed back is counted under its own reason, a failed read
// under `error`, and (FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT) a Recently Added favorites list is
// handed back under its reason with the switch off and goes past the reads with it on.
func TestServeV1ModelsOwnListHandBackReason(t *testing.T) {
	f := newComputeFixture(t)
	db := func(fail bool, rows ...[]any) *testkit.DB {
		return &testkit.DB{Routes: []testkit.Route{
			{Match: `FROM "Collection" WHERE "userId" = $1`, Rows: func([]any) (*testkit.Rows, error) {
				if fail {
					return nil, errors.New("replica down")
				}
				return testkit.NewRows([]string{"id", "type"}, rows...), nil
			}},
			{Match: `FROM "Collection" c WHERE c.id = $1`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows([]string{"userId"}, []any{42}), nil
			}},
		}}
	}
	both := [][]any{{11, "Article"}, {12, "Model"}}
	for _, tc := range []struct {
		name     string
		target   string
		recent   bool
		db       *testkit.DB
		fallback string // feed_go_fallback_total's reason
		reason   string // the own-list counter's
	}{
		{"two Model bookmark collections", ownListPath + "&favorites=true", false, db(false, []any{11, "Article"}, []any{12, "Model"}, []any{14, "Model"}), "v1-models-own-list-favorites-multiple", "v1-models-own-list-favorites-multiple"},
		{"the bookmark read failed", ownListPath + "&favorites=true", false, db(true), "error", "error"},
		{"Recently Added, the switch off", ownListPath + "&favorites=true&sort=Recently%20Added", false, db(false, both...), "v1-models-own-list-favorites-recently-added", "v1-models-own-list-favorites-recently-added"},
		{"Recently Added, the switch on: past the reads", ownListPath + "&favorites=true&sort=Recently%20Added", true, db(false, both...), "v1-models-unconfigured-urls", "v1-models-unconfigured-urls"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1Server(t, reg, true)
			s.computeV1ModelsFn = nil // the real compute
			s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{DB: tc.db, Config: v1models.Config{
				BaseURL: "https://s.example", AnswerSortRecentlyAdded: true, ServeOwnListRecent: tc.recent,
			}}}
			s.Resolver = f.s.Resolver
			s.V1ListAnonSessions, s.V1ListSignedIn, s.V1ModelsServeOwnList, s.RestScopeEnforce = true, true, true, "enforce"
			s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request(tc.target, map[string]string{"Cookie": "civ-token=" + f.token(t, 42)}))
			if up.count() != 1 {
				t.Fatalf("proxied=%d, want 1", up.count())
			}
			if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.fallback}); n != 1 {
				t.Fatalf("fallback{%s} = %v, want 1", tc.fallback, n)
			}
			assertOwnListCounts(t, reg, "session", "handed-back", tc.reason)
		})
	}
}
