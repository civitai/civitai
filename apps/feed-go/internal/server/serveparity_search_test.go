package server

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
)

// The serve-side parity comparison of `POST /api/search/*` (DESIGN.md §7.2, §18.6): two answer bodies
// compared and classified (CompareSearch, ClassifySearch), and the churn check's classifier. Site
// search is no longer replayed (its Node implementation is deleted, DESIGN.md §20.3; the replay tests
// went with it, and sitesearch_node_deleted_test.go pins that it is not replayed); the comparison and
// the classifier are still the code a replay would run, held here directly.

// Two answer bodies, compared and classified directly (multi-search and facet search included): the
// literal result for each, and the diff categories CompareSearch leaves.
func TestCompareSearchBodies(t *testing.T) {
	cases := []struct {
		name, goBody, nodeBody, result string
		categories                     []string
	}{
		{"multi-search, timing only",
			`{"results":[{"indexUid":"a","hits":[{"id":1}],"processingTimeMs":0},{"indexUid":"b","hits":[],"processingTimeMs":1}]}`,
			`{"results":[{"indexUid":"a","hits":[{"id":1}],"processingTimeMs":4},{"indexUid":"b","hits":[],"processingTimeMs":2}]}`,
			"match", nil},
		{"multi-search, a hit moved to the other result",
			`{"results":[{"indexUid":"a","hits":[{"id":1}]},{"indexUid":"b","hits":[{"id":2}]}]}`,
			`{"results":[{"indexUid":"a","hits":[{"id":2}]},{"indexUid":"b","hits":[{"id":1}]}]}`,
			"membership", []string{"results.*.hits.*.id", "results.*.hits.*.id"}},
		{"multi-search, a result's count",
			`{"results":[{"indexUid":"a","hits":[{"id":1}],"estimatedTotalHits":1}]}`,
			`{"results":[{"indexUid":"a","hits":[{"id":1}],"estimatedTotalHits":3}]}`,
			"membership", []string{"results.*.estimatedTotalHits"}},
		{"multi-search, a result's facet values",
			`{"results":[{"hits":[],"facetDistribution":{"tags":{"x":1,"y":1}}}]}`,
			`{"results":[{"hits":[],"facetDistribution":{"tags":{"x":2,"y":2}}}]}`,
			"membership", []string{"results.*.facetDistribution"}},
		{"facet search, a count",
			`{"facetHits":[{"value":"x","count":1}],"facetQuery":"x","processingTimeMs":0}`,
			`{"facetHits":[{"value":"x","count":2}],"facetQuery":"x","processingTimeMs":5}`,
			"membership", []string{"facetHits.*.count"}},
		{"facet search, re-ranked",
			`{"facetHits":[{"value":"x","count":1},{"value":"y","count":1}]}`,
			`{"facetHits":[{"value":"y","count":1},{"value":"x","count":1}]}`,
			"order", []string{"facetHits.*.value", "facetHits.*.value"}},
		{"same hits, the count and a hit's field", `{"hits":[{"id":1,"name":"a"}],"estimatedTotalHits":1}`,
			`{"hits":[{"id":1,"name":"b"}],"estimatedTotalHits":2}`, "fields", []string{"estimatedTotalHits", "hits.*.name"}},
		{"an extra member", `{"hits":[]}`, `{"hits":[],"extra":1}`, "fields", []string{"extra"}},
		// An echoed call member differs only when the two ports sent different calls: never churn.
		{"the echoed limit, same hits", `{"hits":[{"id":1}],"limit":21,"estimatedTotalHits":1}`,
			`{"hits":[{"id":1}],"limit":20,"estimatedTotalHits":1}`, "fields", []string{"limit"}},
		{"a result's echoed query, same hits", `{"results":[{"indexUid":"a","hits":[{"id":1}],"query":"u"}]}`,
			`{"results":[{"indexUid":"a","hits":[{"id":1}],"query":"t"}]}`, "fields", []string{"results.*.query"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, err := CompareSearch([]byte(tc.goBody), []byte(tc.nodeBody))
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, d := range r.Diffs {
				got = append(got, d.Category)
			}
			if len(got) != len(tc.categories) {
				t.Fatalf("categories %q, want %q", got, tc.categories)
			}
			for i := range got {
				if got[i] != tc.categories[i] {
					t.Fatalf("categories %q, want %q", got, tc.categories)
				}
			}
			if res := ClassifySearch(r, []byte(tc.goBody), []byte(tc.nodeBody)); res != tc.result {
				t.Fatalf("ClassifySearch = %q, want %q", res, tc.result)
			}
		})
	}
	// A cut facet path names no facet value (the log reads the path).
	r, err := CompareSearch([]byte(`{"facetDistribution":{"user":{"alice":1}}}`), []byte(`{"facetDistribution":{"user":{"bob":1}}}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Diffs) != 2 || r.Diffs[0] != (shadow.Diff{Path: "facetDistribution", Category: "facetDistribution", Kind: "missing-in-node"}) ||
		r.Diffs[1] != (shadow.Diff{Path: "facetDistribution", Category: "facetDistribution", Kind: "missing-in-go"}) {
		t.Fatalf("facet diffs %+v, want one missing-in-node and one missing-in-go at facetDistribution", r.Diffs)
	}
}

// Two shadow documents (`{upstream, body}`, one backend response reshaped by both sides) are compared
// as CompareJSON compared them before the replay existed, every member included: a processingTimeMs
// difference there is a real difference (the same recorded response reshaped), fields; a call that
// differs is membership. A document against a body is bad_request (an error).
func TestCompareSearchDocumentsAsBefore(t *testing.T) {
	const call = `{"path":"/indexes/tools_v2/search","body":{"q":"t"}}`
	cases := []struct {
		name, goDoc, nodeDoc, result string
		categories                   []string
	}{
		{"same", `{"upstream":` + call + `,"body":{"hits":[{"id":1}],"processingTimeMs":0}}`,
			`{"upstream":` + call + `,"body":{"hits":[{"id":1}],"processingTimeMs":0}}`, "match", nil},
		{"the timing", `{"upstream":` + call + `,"body":{"hits":[{"id":1}],"processingTimeMs":0}}`,
			`{"upstream":` + call + `,"body":{"hits":[{"id":1}],"processingTimeMs":2}}`, "fields", []string{"body.processingTimeMs"}},
		{"the call", `{"upstream":{"path":"/indexes/tools_v2/search","body":{"q":"u"}},"body":{"hits":[]}}`,
			`{"upstream":` + call + `,"body":{"hits":[]}}`, "membership", []string{"upstream.body.q"}},
		{"another hit (no order in a shadow)", `{"upstream":` + call + `,"body":{"hits":[{"id":1},{"id":2}]}}`,
			`{"upstream":` + call + `,"body":{"hits":[{"id":2},{"id":1}]}}`, "fields", []string{"body.hits.*.id", "body.hits.*.id"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, err := CompareSearch([]byte(tc.goDoc), []byte(tc.nodeDoc))
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, d := range r.Diffs {
				got = append(got, d.Category)
			}
			if len(got) != len(tc.categories) {
				t.Fatalf("categories %q, want %q", got, tc.categories)
			}
			for i := range got {
				if got[i] != tc.categories[i] {
					t.Fatalf("categories %q, want %q", got, tc.categories)
				}
			}
			if res := ClassifySearch(r, []byte(tc.goDoc), []byte(tc.nodeDoc)); res != tc.result {
				t.Fatalf("ClassifySearch = %q, want %q", res, tc.result)
			}
		})
	}
	if _, err := CompareSearch([]byte(`{"upstream":`+call+`,"body":{"hits":[]}}`), []byte(`{"hits":[]}`)); err == nil {
		t.Fatal("a document against a body compared, want an error")
	}
	if _, err := CompareSearch([]byte(`{"hits":[]}`), []byte(`{"upstream":`+call+`,"body":{"hits":[]}}`)); err == nil {
		t.Fatal("a body against a document compared, want an error")
	}
}

// The churn check's index reads in these tests: each read is logged (stamp:<uid>) on the event log the
// fake backend (go-post) and the Node app (node) write to, and answers its index's next scripted
// updatedAt ("" = a failed read; past the script, a failed read).
type churnEvents struct {
	mu  sync.Mutex
	log []string
}

func (e *churnEvents) add(s string) {
	e.mu.Lock()
	e.log = append(e.log, s)
	e.mu.Unlock()
}

func (e *churnEvents) get() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return slices.Clone(e.log)
}

type scriptedStamps struct {
	ev      *churnEvents
	mu      sync.Mutex
	answers map[string][]string
	n       map[string]int
}

func (f *scriptedStamps) IndexUpdatedAt(_ context.Context, uid string) (string, error) {
	if f.ev != nil {
		f.ev.add("stamp:" + uid)
	}
	f.mu.Lock()
	if f.n == nil {
		f.n = map[string]int{}
	}
	i := f.n[uid]
	f.n[uid]++
	f.mu.Unlock()
	if a := f.answers[uid]; i < len(a) && a[i] == "forbidden" {
		return "", fmt.Errorf("%w (status 403)", sitesearch.ErrIndexForbidden)
	}
	if a := f.answers[uid]; i < len(a) && a[i] != "" {
		return a[i], nil
	}
	return "", errors.New("index read failed")
}

// eventUpstream is the fake backend, logging go-post on each call.
type eventUpstream struct {
	ev    *churnEvents
	inner sitesearch.Upstream
}

func (u eventUpstream) Post(ctx context.Context, path string, body []byte) (*sitesearch.Response, error) {
	u.ev.add("go-post")
	return u.inner.Post(ctx, path, body)
}

func churnReads(t *testing.T, reg *prometheus.Registry, phase, result string) float64 {
	t.Helper()
	// Not seeded since site search is not replayed (ParityEndpoints): an absent series is 0.
	v, _ := metricValue(t, reg, "feed_go_search_parity_index_reads_total", map[string]string{"feed_endpoint": "site-search", "phase": phase, "result": result})
	return v
}

func churnVerdicts(t *testing.T, reg *prometheus.Registry) map[string]float64 {
	t.Helper()
	out := map[string]float64{}
	for _, v := range []string{"moved", "unmoved", "unread"} {
		// Not seeded since site search is not replayed (ParityEndpoints): an absent series is 0.
		n, _ := metricValue(t, reg, "feed_go_search_parity_churn_total", map[string]string{"feed_endpoint": "site-search", "verdict": v})
		if n != 0 {
			out[v] = n
		}
	}
	return out
}

// The classifier the replay runs with FEED_GO_SEARCH_PARITY_FACET_COUNTS on (searchChurnClassifier),
// over two literal answer bodies and the served request's first read: a churnable count difference over
// the same hits is facet_counts only when every index read moved by the second read; an index that did
// not move, a failed second read or no first read is membership. Every other difference is classified
// as with the switch off (ClassifySearch), and reads nothing: another hit, a re-rank, a hit's field, an
// echoed member, and the counts churn cannot explain (a zero-hit query's, a facet search's, a facet
// value or count on one side only), each of these with every index moved.
func TestSearchChurnClassifier(t *testing.T) {
	const t0, t1 = "2026-11-29T21:00:00.125Z", "2026-11-29T21:00:04.5Z"
	const u0, u1 = "2026-11-29T20:59:58.75Z", "2026-11-29T21:00:02.25Z"
	tools := []indexStamp{{uid: "tools_v2", at: t0}}
	both := []indexStamp{{uid: "tools_v2", at: t0}, {uid: "users_v3", at: u0}}
	moved := map[string][]string{"tools_v2": {t1}, "users_v3": {u1}}
	const multiGo = `{"results":[{"indexUid":"tools_v2","hits":[{"id":131}],"facetDistribution":{"tags":{"x":21}}},{"indexUid":"users_v3","hits":[{"id":132}],"estimatedTotalHits":41}]}`
	const multiNode = `{"results":[{"indexUid":"tools_v2","hits":[{"id":131}],"facetDistribution":{"tags":{"x":23}}},{"indexUid":"users_v3","hits":[{"id":132}],"estimatedTotalHits":43}]}`
	cases := []struct {
		name, goBody, nodeBody string
		before                 []indexStamp
		after                  map[string][]string
		off, on, verdict       string
		afterReads             float64
	}{
		{"facetDistribution, the index moved",
			`{"hits":[{"id":101},{"id":102}],"facetDistribution":{"type":{"a":3,"b":4}}}`,
			`{"hits":[{"id":101},{"id":102}],"facetDistribution":{"type":{"a":5,"b":6}}}`,
			tools, moved, "membership", "facet_counts", "moved", 1},
		{"facetDistribution, the index did not move",
			`{"hits":[{"id":101},{"id":102}],"facetDistribution":{"type":{"a":3,"b":4}}}`,
			`{"hits":[{"id":101},{"id":102}],"facetDistribution":{"type":{"a":5,"b":6}}}`,
			tools, map[string][]string{"tools_v2": {t0}}, "membership", "membership", "unmoved", 1},
		{"facetDistribution, the second read failed",
			`{"hits":[{"id":101},{"id":102}],"facetDistribution":{"type":{"a":3,"b":4}}}`,
			`{"hits":[{"id":101},{"id":102}],"facetDistribution":{"type":{"a":5,"b":6}}}`,
			tools, map[string][]string{"tools_v2": {""}}, "membership", "membership", "unread", 1},
		{"facetDistribution, no first read",
			`{"hits":[{"id":101},{"id":102}],"facetDistribution":{"type":{"a":3,"b":4}}}`,
			`{"hits":[{"id":101},{"id":102}],"facetDistribution":{"type":{"a":5,"b":6}}}`,
			nil, moved, "membership", "membership", "unread", 0},
		{"estimatedTotalHits and facetStats, moved",
			`{"hits":[{"id":111}],"estimatedTotalHits":17,"facetStats":{"size":{"min":2,"max":9}}}`,
			`{"hits":[{"id":111}],"estimatedTotalHits":19,"facetStats":{"size":{"min":2,"max":13}}}`,
			tools, moved, "membership", "facet_counts", "moved", 1},
		{"totalHits and totalPages, moved",
			`{"hits":[{"id":121}],"totalHits":41,"totalPages":7}`,
			`{"hits":[{"id":121}],"totalHits":43,"totalPages":8}`,
			tools, moved, "membership", "facet_counts", "moved", 1},
		{"multi-search, both indexes moved", multiGo, multiNode, both, moved, "membership", "facet_counts", "moved", 2},
		{"multi-search, one of two indexes moved", multiGo, multiNode, both,
			map[string][]string{"tools_v2": {t1}, "users_v3": {u0}}, "membership", "membership", "unmoved", 2},
		{"multi-search, the first index did not move", multiGo, multiNode, both,
			map[string][]string{"tools_v2": {t0}, "users_v3": {u1}}, "membership", "membership", "unmoved", 2},
		{"a zero-hit search's count, moved",
			`{"hits":[],"estimatedTotalHits":5}`, `{"hits":[],"estimatedTotalHits":6}`,
			tools, moved, "membership", "membership", "", 0},
		{"multi-search, a zero-hit query's facets, moved",
			`{"results":[{"indexUid":"tools_v2","hits":[{"id":141}]},{"indexUid":"tools_v2","hits":[],"facetDistribution":{"tags":{"x":21}}}]}`,
			`{"results":[{"indexUid":"tools_v2","hits":[{"id":141}]},{"indexUid":"tools_v2","hits":[],"facetDistribution":{"tags":{"x":23}}}]}`,
			tools, moved, "membership", "membership", "", 0},
		{"facet search, a count, moved",
			`{"facetHits":[{"value":"p","count":51},{"value":"q","count":52}],"facetQuery":"p"}`,
			`{"facetHits":[{"value":"p","count":53},{"value":"q","count":52}],"facetQuery":"p"}`,
			tools, moved, "membership", "membership", "", 0},
		{"a facet value on one side only, moved",
			`{"hits":[{"id":151}],"facetDistribution":{"type":{"a":61}}}`,
			`{"hits":[{"id":151}],"facetDistribution":{"type":{"a":61,"b":1}}}`,
			tools, moved, "membership", "membership", "", 0},
		{"a count on one side only, moved",
			`{"hits":[{"id":155}]}`, `{"hits":[{"id":155}],"estimatedTotalHits":3}`,
			tools, moved, "membership", "membership", "", 0},
		{"another hit and a facet count, moved",
			`{"hits":[{"id":161},{"id":162}],"facetDistribution":{"type":{"a":71}}}`,
			`{"hits":[{"id":161},{"id":163}],"facetDistribution":{"type":{"a":72}}}`,
			tools, moved, "membership", "membership", "", 0},
		{"re-ranked with a facet count, moved",
			`{"hits":[{"id":171},{"id":172}],"facetDistribution":{"type":{"a":81}}}`,
			`{"hits":[{"id":172},{"id":171}],"facetDistribution":{"type":{"a":82}}}`,
			tools, moved, "order", "order", "", 0},
		{"a hit's field with a facet count, moved",
			`{"hits":[{"id":181,"name":"Brush"}],"facetDistribution":{"type":{"a":91}}}`,
			`{"hits":[{"id":181,"name":"Pencil"}],"facetDistribution":{"type":{"a":92}}}`,
			tools, moved, "fields", "fields", "", 0},
		{"the echoed limit with a count, moved",
			`{"hits":[{"id":191}],"limit":24,"estimatedTotalHits":93}`,
			`{"hits":[{"id":191}],"limit":25,"estimatedTotalHits":94}`,
			tools, moved, "fields", "fields", "", 0},
		{"timing only, moved",
			`{"hits":[{"id":195}],"processingTimeMs":3}`, `{"hits":[{"id":195}],"processingTimeMs":8}`,
			tools, moved, "match", "match", "", 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, err := CompareSearch([]byte(tc.goBody), []byte(tc.nodeBody))
			if err != nil {
				t.Fatal(err)
			}
			if got := ClassifySearch(r, []byte(tc.goBody), []byte(tc.nodeBody)); got != tc.off {
				t.Errorf("switch off: ClassifySearch = %q, want %q", got, tc.off)
			}
			reg := prometheus.NewRegistry()
			stamps := &scriptedStamps{answers: tc.after}
			s := &Server{Metrics: NewMetrics(reg), Search: &SearchDeps{IndexStamps: stamps}}
			classify := s.searchChurnClassifier(context.Background(), &parityReplay{endpoint: EndpointSearch, indexBefore: tc.before})
			if got := classify(r, []byte(tc.goBody), []byte(tc.nodeBody)); got != tc.on {
				t.Errorf("switch on: result %q, want %q", got, tc.on)
			}
			want := map[string]float64{}
			if tc.verdict != "" {
				want[tc.verdict] = 1
			}
			if got := churnVerdicts(t, reg); !maps.Equal(got, want) {
				t.Errorf("churn verdicts %v, want %v", got, want)
			}
			if got := churnReads(t, reg, "after", "ok") + churnReads(t, reg, "after", "error"); got != tc.afterReads {
				t.Errorf("after reads %v, want %v", got, tc.afterReads)
			}
		})
	}
}

// Every index the request read must have moved: one index, moved or not; two, both, one or neither;
// a read that is missing, of other indexes, or of no index is not moved.
func TestSearchIndexesMoved(t *testing.T) {
	a0, a1 := indexStamp{uid: "tools_v2", at: "2026-11-29T21:00:00.125Z"}, indexStamp{uid: "tools_v2", at: "2026-11-29T21:00:04.5Z"}
	b0, b1 := indexStamp{uid: "users_v3", at: "2026-11-29T20:59:58.75Z"}, indexStamp{uid: "users_v3", at: "2026-11-29T21:00:02.25Z"}
	cases := []struct {
		name          string
		before, after []indexStamp
		want          bool
	}{
		{"one index, moved", []indexStamp{a0}, []indexStamp{a1}, true},
		{"one index, not moved", []indexStamp{a0}, []indexStamp{a0}, false},
		{"two, both moved", []indexStamp{a0, b0}, []indexStamp{a1, b1}, true},
		{"two, the second did not move", []indexStamp{a0, b0}, []indexStamp{a1, b0}, false},
		{"two, the first did not move", []indexStamp{a0, b0}, []indexStamp{a0, b1}, false},
		{"no second read", []indexStamp{a0}, nil, false},
		{"no first read", nil, []indexStamp{a1}, false},
		{"neither", nil, nil, false},
		{"a second read of fewer indexes", []indexStamp{a0, b0}, []indexStamp{a1}, false},
		{"a second read of another index", []indexStamp{a0}, []indexStamp{b1}, false},
	}
	for _, tc := range cases {
		if got := searchIndexesMoved(tc.before, tc.after); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}
