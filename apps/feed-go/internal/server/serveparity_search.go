package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
)

// The serve-side parity replay of `POST /api/search/*` (DESIGN.md §7.2, §18.6). A sampled served
// search is replayed to the Node app the route hands back to (SearchUpstream), POST with the served
// request's path, body and headers (its session cookie, Host and edge headers: what the answer
// depended on). The replay can only compare the two ANSWERS: Node's response carries no search call,
// so the shadow's `{upstream, body}` document is not available; and the two answers come from two
// backend calls at different instants (CompareSearch, classifySearchBodies).

// sampleSearchParity is sampleParity for a served search: the replay also carries the request's body
// (the buffered copy the compute read), the rate-limit window the request was counted in and the churn
// check's first read (computed.searchBefore). A request drawn before its compute (withSearchParityDraw)
// is not drawn again. Call it before c is released. nil when not sampled.
func (s *Server) sampleSearchParity(r *http.Request, c *computed, charge *searchCharge) *parityReplay {
	var rep *parityReplay
	if d, ok := r.Context().Value(searchParityDrawKey{}).(*searchParityDraw); ok {
		if d.sampled {
			rep = s.sampledParity(r, EndpointSearch, c, nil)
		}
	} else {
		rep = s.sampleParity(r, EndpointSearch, c, nil)
	}
	if rep == nil {
		return nil
	}
	rep.body, _ = r.Context().Value(searchBodyKey{}).([]byte)
	rep.rateKey = charge.key
	rep.indexBefore = c.searchBefore
	return rep
}

// refundReplayCharge keeps a replayed search counted once. Go counted the request in its rate-limit
// window when it served it (chargeSearch); Node's handler counts the replay again in the same window
// (checkSiteSearchRateLimit: INCR on the same `site-search:rate-limit:<bucket>` key, before it
// answers, a 429 included). So when Node answered the replay itself (a status of its own: not the
// proxy's empty 502 for a Node it could not reach, and not a replay that got no answer before its
// deadline), Go takes back one count (DECR, as refundSearch does for a hand-back). Nothing on the
// replay asks Node to skip its rate limit: the replay header only opts out of the shadow sampler.
//
// The rare edges, each at most one count in that viewer's current window: Node failed open (its
// store errored, so it counted nothing) or refused the replay before its rate limit (the API request
// policy, the wrapper's method check: answers Go would not have served), and the refund under-counts
// by one; a replay that timed out or broke after Node counted it is not refunded, and over-counts by
// one.
func (s *Server) refundReplayCharge(ctx context.Context, rep *parityReplay, outcome string, rec *replayRecorder) {
	if rep.rateKey == "" || !nodeAnsweredReplay(outcome, rec) {
		return
	}
	s.refundSearch(ctx, &searchCharge{key: rep.rateKey})
}

// nodeAnsweredReplay reports whether the Node app itself answered a replay: the upstream returned
// normally (no mid-body abort) with a status, which is not the fallback proxy's own empty 502.
func nodeAnsweredReplay(outcome string, rec *replayRecorder) bool {
	if outcome != "" || rec.status == 0 {
		return false
	}
	return rec.status != http.StatusBadGateway || rec.body.Len() > 0
}

// isSearchDocument reports whether body is a site-search shadow document (`{upstream, body}`,
// searchShadowDocument; the Node sampler's `node`) rather than an answer body: a top-level object
// with an `upstream` member, the exact name. No search answer has one (a search: `hits`, a
// multi-search: `results`, a facet search: `facetHits`, with the backend's own members).
func isSearchDocument(body []byte) bool {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(body, &top); err != nil {
		return false
	}
	_, ok := top["upstream"]
	return ok
}

// errSearchForms: one side is a shadow document and the other an answer body (counted bad_request).
var errSearchForms = errors.New("site-search: a shadow document compared with an answer body")

// CompareSearch is site-search's comparator. Two shadow documents (a shadow sample: the search call
// and the answer, both reshaped from the ONE backend response Node recorded) are compared as
// CompareJSON compares them, every member included. Two answer bodies (a serve-side parity replay:
// Go's answer and Node's, from two backend calls) are compared the same way except for what only the
// backend's own instant decides:
//
//   - `processingTimeMs` (a search's, a facet search's, each multi-search result's) is the backend's
//     timing of its own call, passed through untouched by both sides, so it differs on nearly every
//     replay and says nothing about either port: it is not compared.
//   - a `facetDistribution` difference is counted under the `facetDistribution` category itself, its
//     path cut there: below it the keys are facet VALUES (index data), which would make an unbounded
//     metric label and put index values in the log.
//
// One side a document and the other a body is an error (bad_request).
func CompareSearch(goBody, nodeBody []byte) (*shadow.Report, error) {
	goDoc := isSearchDocument(goBody)
	if goDoc != isSearchDocument(nodeBody) {
		return nil, errSearchForms
	}
	r, err := shadow.CompareJSON(goBody, nodeBody)
	if err != nil || goDoc {
		return r, err
	}
	kept := make([]shadow.Diff, 0, len(r.Diffs))
	for _, d := range r.Diffs {
		if searchTimingCategory(d.Category) {
			continue
		}
		if c, p, ok := cutFacetDistribution(d.Category, d.Path); ok {
			if slices.ContainsFunc(kept, func(k shadow.Diff) bool { return k.Path == p && k.Kind == d.Kind }) {
				continue
			}
			d.Category, d.Path = c, p
		}
		kept = append(kept, d)
	}
	r.Diffs = kept
	r.Match = len(kept) == 0 && !r.Truncated
	return r, nil
}

// searchTimingCategory: the backend's own timing member of a search, facet search or multi-search
// result.
func searchTimingCategory(category string) bool {
	return category == "processingTimeMs" || category == "results.*.processingTimeMs"
}

// cutFacetDistribution cuts a category and its path at their `facetDistribution` segment (a search's
// or a multi-search result's), keeping the segment. ok false when neither is under one.
func cutFacetDistribution(category, path string) (string, string, bool) {
	cut := func(s string) (string, bool) {
		segs := strings.Split(s, ".")
		for i, seg := range segs {
			if seg == "facetDistribution" && (i == 0 || (i == 2 && segs[0] == "results")) {
				return strings.Join(segs[:i+1], "."), i+1 < len(segs)
			}
		}
		return s, false
	}
	c, below := cut(category)
	if !below {
		return category, path, false
	}
	p, _ := cut(path)
	return c, p, true
}

// searchSetCategories are the members of a search answer that count the whole matched set rather
// than describe one hit, so index churn between the two backend calls moves them with the same page of
// hits: `estimatedTotalHits`, `totalHits`, `totalPages`, `facetDistribution`, `facetStats`, a facet
// search's `facetHits.*.count`. Each is matched at the top level and in each multi-search result. The
// members the backend ECHOES from the call (`query`, `limit`, `offset`, `page`, `hitsPerPage`,
// `indexUid`, `facetQuery`) are deliberately not here: no churn changes them, so a difference there is
// the two ports sending different calls, and it is `fields`, never read as the churn floor.
var searchSetCategories = []string{
	"estimatedTotalHits", "totalHits", "totalPages", "facetDistribution", "facetStats", "facetHits.*.count",
}

// searchSetCategory reports whether a diff's category is one of searchSetCategories (or below one),
// at the top level or in a multi-search result.
func searchSetCategory(category string) bool {
	c := strings.TrimPrefix(category, "results.*.")
	for _, s := range searchSetCategories {
		if c == s || strings.HasPrefix(c, s+".") {
			return true
		}
	}
	return false
}

// SearchFacetCountsResult is the result a site-search replay counts, with
// FEED_GO_SEARCH_PARITY_FACET_COUNTS on (ServeParity.SearchFacetCounts), when its only difference is a
// churnable count over the same hits (searchChurnable) AND every index the request read moved between
// a read taken just before Go's backend call and one taken once Node answered (searchChurnClassifier):
// index churn between the two calls, told apart from a port difference by the index itself. A replay
// whose reads were not taken, failed, or show an index that did not move is `membership`, as with the
// switch off; so is every other count difference.
const SearchFacetCountsResult = "facet_counts"

// The churn check's verdicts (feed_go_search_parity_churn_total), one per replay whose only difference
// is a churnable count.
const (
	SearchChurnMoved   = "moved"
	SearchChurnUnmoved = "unmoved"
	SearchChurnUnread  = "unread"
)

// SearchChurnVerdicts are every verdict, seeded at 0.
var SearchChurnVerdicts = []string{SearchChurnMoved, SearchChurnUnmoved, SearchChurnUnread}

// The phases of feed_go_search_parity_index_reads_total.
const (
	searchStampBefore = "before"
	searchStampAfter  = "after"
)

// searchIndexStampTimeout bounds one phase's reads (every index of the request, read in turn). The
// first phase runs on the served request, before its backend call, so it is kept short; a read past it
// fails, and the replay is classified as with the switch off.
const searchIndexStampTimeout = 100 * time.Millisecond

// classifySearchBodies is ClassifySearch for two answer bodies (a serve-side parity replay):
// classifySearchReplay's result.
func classifySearchBodies(r *shadow.Report, goBody, nodeBody []byte) string {
	result, _ := classifySearchReplay(r, goBody, nodeBody)
	return result
}

// classifySearchReplay classifies two answer bodies (a serve-side parity replay). The answers come
// from two backend calls, so a document indexed, removed or re-ranked between them is a real
// difference of the two answers that neither port caused; the classification keeps that apart from
// the shaping as far as the bodies allow:
//
//   - `match`: no difference (CompareSearch).
//   - `membership`: the hits differ as a set (keyed by `id`; a facet search's `facetHits` by `value`;
//     a multi-search's per result), or the hits are the same and every difference is in a count over
//     the matched set (searchSetCategories; countsOnly true). Index churn between the two calls lands
//     here (as does a call that differs enough to change the hits). With
//     FEED_GO_SEARCH_PARITY_FACET_COUNTS on, searchChurnClassifier makes a churnable countsOnly
//     replay over indexes that moved `facet_counts`.
//   - `order`: the same hits in another order (a re-rank between the calls, or a different sort).
//   - `fields`: the same hits in the same order, and a hit or another member differs: the shaping, a
//     member the backend echoes from the call (`query`, `limit`, …: the calls differ), or a hit document
//     updated between the two calls (its stats, say), which the bodies cannot tell apart.
//     feed_go_shadow_field_diffs_total's category names which.
func classifySearchReplay(r *shadow.Report, goBody, nodeBody []byte) (result string, countsOnly bool) {
	if r.Match {
		return "match", false
	}
	g, errG := searchHitKeys(goBody)
	n, errN := searchHitKeys(nodeBody)
	if errG != nil || errN != nil {
		return "fields", false
	}
	if !slices.Equal(g, n) {
		if slices.Equal(slices.Sorted(slices.Values(g)), slices.Sorted(slices.Values(n))) {
			return "order", false
		}
		return "membership", false
	}
	if r.Truncated {
		return "fields", false
	}
	for _, d := range r.Diffs {
		if !searchSetCategory(d.Category) {
			return "fields", false
		}
	}
	return "membership", true
}

// searchChurnable reports whether a countsOnly difference (classifySearchReplay) is one index churn
// can explain with the same page of hits, so that the churn check may read it as churn:
//
//   - not a facet search (a `facetHits` member on either side): its counts are its whole answer;
//   - every difference is a `value` one: a facet value, a count or a stat present on one side only is
//     a difference in what the two calls asked or how it was shaped, not in how many matched;
//   - every difference is in a result with at least one hit (the top level's `hits`, or
//     `results[i].hits` for a difference under `results.<i>.`): a zero-hit query (a facet-only query,
//     `limit: 0`) is its counts alone, so equal hits say nothing about the two calls matching alike.
func searchChurnable(r *shadow.Report, goBody, nodeBody []byte) bool {
	type shape struct {
		FacetHits json.RawMessage   `json:"facetHits"`
		Hits      []json.RawMessage `json:"hits"`
		Results   []struct {
			Hits []json.RawMessage `json:"hits"`
		} `json:"results"`
	}
	var g, n shape
	if json.Unmarshal(goBody, &g) != nil || json.Unmarshal(nodeBody, &n) != nil {
		return false
	}
	if g.FacetHits != nil || n.FacetHits != nil || len(r.Diffs) == 0 {
		return false
	}
	for _, d := range r.Diffs {
		if d.Kind != "value" {
			return false
		}
		rest, multi := strings.CutPrefix(d.Path, "results.")
		if !multi {
			if len(g.Hits) == 0 {
				return false
			}
			continue
		}
		seg, _, _ := strings.Cut(rest, ".")
		i, err := strconv.Atoi(seg)
		if err != nil || i < 0 || i >= len(g.Results) || len(g.Results[i].Hits) == 0 {
			return false
		}
	}
	return true
}

// indexStamp is one index's `updatedAt` as the backend answered it at one instant (readIndexStamps).
type indexStamp struct{ uid, at string }

// searchIndexesMoved reports whether every index of before moved by after: after holds the same
// indexes in the same order, and each one's updatedAt differs. A replay whose request read two indexes
// of which one moved is not moved: a count over the other has no churn to explain it, and the
// difference cannot be pinned to the index that did (fail toward the gate).
func searchIndexesMoved(before, after []indexStamp) bool {
	if len(before) == 0 || len(before) != len(after) {
		return false
	}
	for i := range before {
		if before[i].uid != after[i].uid || before[i].at == after[i].at {
			return false
		}
	}
	return true
}

// readIndexStamps reads each of uids' updatedAt (SearchDeps.IndexStamps), in turn, all within
// searchIndexStampTimeout, counting each read under phase (feed_go_search_parity_index_reads_total).
// nil when there is no reader, nothing to read, more indexes than the route can name
// (sitesearch.Indexes), or any read fails.
func (s *Server) readIndexStamps(ctx context.Context, phase string, uids []string) []indexStamp {
	if s.Search == nil || s.Search.IndexStamps == nil || len(uids) == 0 || len(uids) > len(sitesearch.Indexes) {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, searchIndexStampTimeout)
	defer cancel()
	out := make([]indexStamp, 0, len(uids))
	for _, uid := range uids {
		at, err := s.Search.IndexStamps.IndexUpdatedAt(ctx, uid)
		if err != nil {
			result := "error"
			if errors.Is(err, sitesearch.ErrIndexForbidden) {
				// The key may not read index metadata: the check can then never read a stamp, and the
				// switch classifies every replay as with it off.
				result = "forbidden"
			}
			s.Metrics.SearchParityIndexReads.WithLabelValues(EndpointSearch, phase, result).Inc()
			return nil
		}
		s.Metrics.SearchParityIndexReads.WithLabelValues(EndpointSearch, phase, "ok").Inc()
		out = append(out, indexStamp{uid: uid, at: at})
	}
	return out
}

// searchChurnClassifier is site-search's replay classifier with FEED_GO_SEARCH_PARITY_FACET_COUNTS on,
// built once Node has answered the replay. It classifies as classifySearchBodies does, except a
// countsOnly, churnable (searchChurnable) difference: for that one alone it reads the indexes again
// (only when the served request's first read, rep.indexBefore, was taken), and the replay is
// `facet_counts` when every index moved (searchIndexesMoved), `membership` otherwise. Each such
// replay counts its verdict (feed_go_search_parity_churn_total). The second read is taken after the
// comparison rather than before it, so only those replays pay for it; the window it closes then ends
// the comparison's time later than Node's answer.
func (s *Server) searchChurnClassifier(ctx context.Context, rep *parityReplay) func(*shadow.Report, []byte, []byte) string {
	return func(r *shadow.Report, goBody, nodeBody []byte) string {
		result, countsOnly := classifySearchReplay(r, goBody, nodeBody)
		if !countsOnly || !searchChurnable(r, goBody, nodeBody) {
			return result
		}
		var after []indexStamp
		if rep.indexBefore != nil {
			uids := make([]string, len(rep.indexBefore))
			for i, b := range rep.indexBefore {
				uids[i] = b.uid
			}
			after = s.readIndexStamps(ctx, searchStampAfter, uids)
		}
		verdict := SearchChurnUnread
		if rep.indexBefore != nil && after != nil {
			verdict = SearchChurnUnmoved
			if searchIndexesMoved(rep.indexBefore, after) {
				verdict = SearchChurnMoved
				result = SearchFacetCountsResult
			}
		}
		s.Metrics.SearchParityChurn.WithLabelValues(EndpointSearch, verdict).Inc()
		return result
	}
}

// searchParityDraw is a served search's sample decision, drawn before its compute while the churn
// check is on (searchChurnCheck), so that a sampled request's indexes are read before Go's backend
// call (searchCompute) and the sample is not drawn twice (sampleSearchParity).
type searchParityDraw struct{ sampled bool }

type searchParityDrawKey struct{}

// searchChurnCheck reports whether a served search is drawn before its compute: the replay is on for
// the route, FEED_GO_SEARCH_PARITY_FACET_COUNTS is on, and there is an index reader.
func (s *Server) searchChurnCheck() bool {
	return s.Parity.on(EndpointSearch) && s.Parity.SearchFacetCounts && s.Search != nil && s.Search.IndexStamps != nil
}

// withSearchParityDraw draws r's sample before its compute when the churn check is on (r as it was
// otherwise).
func (s *Server) withSearchParityDraw(r *http.Request) *http.Request {
	if !s.searchChurnCheck() {
		return r
	}
	return r.WithContext(context.WithValue(r.Context(), searchParityDrawKey{}, &searchParityDraw{sampled: s.Parity.draw()}))
}

// searchSampledBefore reports whether a served request was drawn for the sample before its compute
// (withSearchParityDraw), so its indexes are read before the backend call.
func searchSampledBefore(r *http.Request) bool {
	d, ok := r.Context().Value(searchParityDrawKey{}).(*searchParityDraw)
	return ok && d.sampled
}

// searchHitKeys is an answer body's hit sequence: a search's `hits[].id`, a facet search's
// `facetHits[].value`, a multi-search's `results[i].hits[].id` (each prefixed with its result's
// position, so a hit that moves to another result is a different key). A key is the member's JSON
// text.
func searchHitKeys(body []byte) ([]string, error) {
	type hit struct {
		ID json.RawMessage `json:"id"`
	}
	var b struct {
		Hits      []hit `json:"hits"`
		FacetHits []struct {
			Value json.RawMessage `json:"value"`
		} `json:"facetHits"`
		Results []struct {
			Hits []hit `json:"hits"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &b); err != nil {
		return nil, err
	}
	var out []string
	for _, h := range b.Hits {
		out = append(out, "hits:"+string(h.ID))
	}
	for _, f := range b.FacetHits {
		out = append(out, "facetHits:"+string(f.Value))
	}
	for i, res := range b.Results {
		for _, h := range res.Hits {
			out = append(out, "results."+strconv.Itoa(i)+":"+string(h.ID))
		}
	}
	return out, nil
}
