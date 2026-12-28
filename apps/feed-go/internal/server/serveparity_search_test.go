package server

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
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
