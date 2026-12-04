package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// `POST /api/search/[...path]` (DESIGN.md §18): shadowed at /internal/shadow/api/search, and served on
// the public route only with ServeSearch (FEED_GO_SERVE_SEARCH, default off).

const (
	// EndpointSearch is the route's feed_endpoint label.
	EndpointSearch = "site-search"
	// SearchPath is the route's prefix: `multi-search`, `indexes/:uid/search` and
	// `indexes/:uid/facet-search` under it.
	SearchPath = "/api/search"
)

// maxSearchBody is Next's API body-parser limit (`1mb`): a larger body is Node's 413, and falls back.
const maxSearchBody = 1 << 20

// The rate limit (src/server/utils/site-search-rate-limit.ts): a fixed window per user, else per
// client address, on the cache cluster under `site-search:rate-limit:<bucket>`.
const (
	searchRateUserMax = 300
	searchRateIPMax   = 600
	searchRateWindow  = 60 * time.Second
)

// SearchComparedHeaders are the headers compared on a site-search sample: the REST list
// (shadow.RESTComparedHeaders) without the ETag Next's res.json adds to a reshaped answer (the route
// answers `private, no-store`, so no cache revalidates with it, and Node's passthrough answer has
// none: this service writes none) and X-Expires (an `etag` query, whose sample's headers are not
// compared).
var SearchComparedHeaders = slices.DeleteFunc(slices.Clone(shadow.RESTComparedHeaders), func(h string) bool {
	return h == "etag" || h == "x-expires"
})

// RateCounter is the part of the cache client the public route's rate limit uses.
type RateCounter interface {
	Incr(ctx context.Context, key string) *redis.IntCmd
	Decr(ctx context.Context, key string) *redis.IntCmd
	TTL(ctx context.Context, key string) *redis.DurationCmd
	Expire(ctx context.Context, key string, expiration time.Duration) *redis.BoolCmd
}

// SearchDeps serves the public route. The shadow needs none of it: it reshapes the backend response
// Node recorded.
type SearchDeps struct {
	// Upstream is the search backend (sitesearch.Client); nil = every public request falls back
	// (`search-unconfigured`).
	Upstream sitesearch.Upstream
	// Rate is the cache cluster the rate-limit windows live on; nil = every public request falls back
	// (`search-rate-limit-unconfigured`).
	Rate RateCounter
	// KeyPrefix is prefixCacheKey's namespace (CACHE_KEY_NAMESPACE + ":", empty in production).
	KeyPrefix string
	// Passthrough is the Node app's `site-search-passthrough` switch, read only with
	// FEED_GO_SEARCH_LEAN_PASSTHROUGH (nil without it, or without FLIPT_URL). On, a request Node passes
	// through gets Node's passthrough answer (sitesearch.Compute), on the public route and in the
	// shadow alike; nil or off, every answer is checked and scanned in full.
	Passthrough interface{ On() bool }
	// IndexStamps reads an index's updatedAt for the serve-side parity replay's churn check (the search
	// backend's own client, set only with FEED_GO_SEARCH_PARITY_FACET_COUNTS on). nil: nothing is read,
	// and no replay is counted facet_counts.
	IndexStamps sitesearch.IndexStamper
}

// searchPassthrough is whether this request follows the Node app's passthrough (SearchDeps.Passthrough).
func (s *Server) searchPassthrough() bool {
	return s.Search != nil && s.Search.Passthrough != nil && s.Search.Passthrough.On()
}

var errSearchOff = fallback.New("search-off")

type searchBodyKey struct{}
type searchRecordedKey struct{}

func withSearchBody(ctx context.Context, body []byte) context.Context {
	return context.WithValue(ctx, searchBodyKey{}, body)
}

// ShadowSearchHandler is the internal compare endpoint for `POST /api/search/*`.
func (s *Server) ShadowSearchHandler(w http.ResponseWriter, r *http.Request) {
	s.shadowHandler(w, r, EndpointSearch) //nolint:contextcheck // the sample is compared after the 202 is written, on the server's background context: it must outlive the request
}

// searchRoute is compare's dispatch for the route: the request rebuild and the compute (the shadow's:
// the recorded backend response, and the call in the compared body). How the answers are compared is
// CompareSelection's.
func (s *Server) searchRoute(endpoint string) (
	build func(context.Context, ShadowRequest) (*http.Request, error),
	compute func(context.Context, *http.Request) (*computed, error),
	ok bool,
) {
	if endpoint != EndpointSearch {
		return nil, nil, false
	}
	return SyntheticSearchRequest, s.searchCompute(false), true
}

// SearchServable is feed_go_shadow_servable_total's reason for a sample the public route would have
// answered itself.
const SearchServable = "servable"

// SearchServeOnlyReasons are the hand-backs only the public route takes, so only the servable probe
// can count them on a shadow sample (observeSearchServable), in the order serving checks them.
// region-blocked is a drift signal there: Node answers a blocked region's 451 before it samples, so a
// sample counts it only when this service's region rules and Node's disagree.
var SearchServeOnlyReasons = []string{"region-blocked", "search-etag", "search-profanity"}

// searchServableComputeReasons are the servable probe's reasons any compute can end in, whatever the
// request (Server.within's, and a compute error): seeded with SearchServeOnlyReasons so that a reason
// in S's denominator does not lose its first sample to rate() on a new pod.
var searchServableComputeReasons = append(slices.Clone(computeFallbackReasons), HandbackReasonError)

// searchServeProbe is the public route's decision on a shadow sample: the first serve-only hand-back
// the compute passed (searchCompute notes it where serving would have stopped).
type searchServeProbe struct{ reason string }

type searchServeProbeKey struct{}

func (p *searchServeProbe) note(reason string) {
	if p != nil && p.reason == "" {
		p.reason = reason
	}
}

// observeSearchServable counts what the public route would have done with a shadow sample's request
// (feed_go_shadow_servable_total), once its compute has ended (compare, after computeWithin, so the
// budget's deadline, a cancellation and a panic are the reasons they are): SearchServable, else the
// reason it would hand the request back, in serving's order (searchPreCompute, then the compute's
// checks). The shadow computes and compares every sample it can, whatever the verdict: the profanity
// hand-back on civitai.com is where the PG cap applies. No-op for another endpoint, or a request
// without a probe (SyntheticSearchRequest attaches it).
//
// Not visible from a sample, so never counted: the rate-limit ceiling (Node samples only after its own
// limit passed the request; this route's count is Node's, each request counted once), a signed-out
// caller without a usable `cf-connecting-ip` (the sampler does not forward the header), the body size
// (Next refuses a body past 1 MiB, 413, before the handler), and the serve slots (a full pod's
// `bulkhead` depends on load, not the request). Nor is what Node never samples: a request with an API
// credential, and every answer but a 200 (its own 451, 429 and 422, a 4xx or 5xx from the backend). A
// shadow-only failure (search-no-upstream, the shadow budget's deadline) is counted under its reason.
func (s *Server) observeSearchServable(endpoint string, r *http.Request, err error) {
	if endpoint != EndpointSearch || s.Metrics == nil {
		return
	}
	probe, ok := r.Context().Value(searchServeProbeKey{}).(*searchServeProbe)
	if !ok {
		return
	}
	reason := ""
	if pre := s.searchPreCompute(r); pre != nil {
		reason = fallback.Reason(pre)
	} else {
		reason = searchServeVerdict(probe, err)
	}
	s.Metrics.ShadowServable.WithLabelValues(EndpointSearch, reason).Inc()
}

// searchPreCompute is the public route's check between buffering the body and the compute: a blocked
// region is handed back whatever AnswerRegionBlocked says (the handler applies the policy after
// MixedAuthEndpoint, so Node's 451 here carries the wrapper's Vary, CORS and Cache-Control headers,
// and a method other than POST is its 405 first). SearchAnswerRegionBlocked answers it with those
// headers where searchRegionDecided holds (writeSearchRegionBlocked); the hand-back's safe detail names
// why one was not. The servable probe runs it too.
func (s *Server) searchPreCompute(r *http.Request) error {
	if regionMatches(s.RegionBlockRules, r) {
		if why := searchRegionUndecided(r); why != "" {
			if why == "credential" {
				// An API key the wrapper resolves without refusing (FEED_GO_SEARCH_SERVE_CREDENTIAL).
				return s.searchRegionCredential(r)
			}
			return fallback.Safef("region-blocked", "%s", why)
		}
		return errRegionBlocked
	}
	return nil
}

// searchRegionUndecided names the first reason the handler's 451 cannot be written here for a blocked
// region's request, or "" when MixedAuthEndpoint passes it to the handler unchanged and so the 451 is
// the whole answer (searchRegionDecided): before the handler, Next routes the path and parses the body
// (a malformed JSON body is its 400, an empty one `{}`), the wrapper answers a method other than POST
// (its 405), picks the Cache-Control on the credential and a verified crawler, resolves a credential's
// session (a banned one is refused; a cookie may be rolled), and reads an `etag` query (it may answer
// first). Each value is a fixed string, safe to log.
func searchRegionUndecided(r *http.Request) string {
	switch {
	case r.Method != http.MethodPost:
		return "method"
	case !searchRouted(r.URL):
		return "path"
	case v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery):
		return "credential"
	case len(r.Header.Values(verifiedBotHeader)) > 0:
		return "crawler"
	case etagQueryPossible(r.URL.RawQuery):
		return "etag"
	case searchJSONBody(r) != nil:
		return "content-type"
	}
	body, ok := r.Context().Value(searchBodyKey{}).([]byte)
	if !ok || len(body) == 0 || !json.Valid(body) {
		return "body"
	}
	return ""
}

// etagQueryPossible reports whether the wrapper may read an `etag` query: any `etag` key Node's
// lenient parser (feed.ParseSearch) reads, or a query it does not read as Node does (a malformed escape
// url.ParseQuery would drop, `?etag=%zz`, is a non-empty value there, which checkNotUpToDate reads).
func etagQueryPossible(raw string) bool {
	params, err := feed.ParseSearch(raw)
	if err != nil {
		return true
	}
	for _, p := range params {
		if p.Key == "etag" {
			return true
		}
	}
	return false
}

// searchRegionDecided reports whether err is a blocked region's hand-back whose answer is the
// handler's 451 alone (searchRegionUndecided found nothing in the way).
func searchRegionDecided(err error) bool {
	return errors.Is(err, errRegionBlocked)
}

// writeSearchRegionBlocked writes Node's answer to a blocked region on this route, for a request
// searchRegionUndecided passed (or, with an API key, searchRegionCredential): the wrapper's headers
// (searchWrapperHeaders: next.config's, the Vary the credential picks, the CORS headers), the wrapper's
// Cache-Control (for a credential PRIVATE_CACHE_CONTROL, else addPublicCacheHeaders at its default
// max-age: a verified crawler is never decided here), then the API policy's status, Content-Type and
// body (applyApiRequestPolicy's `res.end`: no ETag). Plus X-Feed-Go-Served: go; X-Handled-By (the app's
// pod name) is not written, as on every answer.
func writeSearchRegionBlocked(w http.ResponseWriter, credentialed bool) {
	ans := apipolicy.RegionBlockResponse()
	h := w.Header()
	for _, x := range searchWrapperHeaders(credentialed) {
		h.Set(x.Name, x.Value)
	}
	if credentialed {
		h.Set("Cache-Control", searchPrivateCacheControl)
	} else {
		h.Set("Cache-Control", searchPublicCacheControl)
	}
	h.Set("Content-Type", ans.ContentType)
	h.Set("Content-Length", strconv.Itoa(len(ans.Body)))
	h.Set(ServedByHeader, ServedByGo)
	w.WriteHeader(ans.Status)
	_, _ = w.Write([]byte(ans.Body)) //nolint:gosec // G705: the policy's constant body, not reflected input
}

// searchPublicCacheControl is MixedAuthEndpoint's addPublicCacheHeaders at its default max-age
// (PUBLIC_CACHE_MAX_AGE, 300: `public, s-maxage=300, stale-while-revalidate=150`).
const searchPublicCacheControl = "public, s-maxage=300, stale-while-revalidate=150"

// searchServeVerdict is the servable probe's reason after searchPreCompute passed: a serve-only
// hand-back noted in the compute wins (serving stops at the first check it fails); one noted inside the compute was passed before any failure there (noted only once reached);
// then the compute's own fallback reason ("error" for a compute error); else SearchServable.
func searchServeVerdict(probe *searchServeProbe, err error) string {
	if probe.reason != "" {
		return probe.reason
	}
	if err != nil {
		if reason := fallback.Reason(err); reason != "" {
			return reason
		}
		return HandbackReasonError
	}
	return SearchServable
}

// searchServeOnly is a check only the public route makes: serving, the request is handed back with
// handBack (written as a literal fallback.New at the call site, so the seeded-reason ledger sees it);
// in the shadow its reason is noted on the sample's servable probe (observeSearchServable) and the
// compute goes on.
func searchServeOnly(r *http.Request, serving bool, handBack error) error {
	if serving {
		return handBack
	}
	if probe, ok := r.Context().Value(searchServeProbeKey{}).(*searchServeProbe); ok {
		probe.note(fallback.Reason(handBack))
	}
	return nil
}

// SyntheticSearchRequest rebuilds the request a site-search sample describes: a POST to its path with
// its JSON body (`input`, the body Node parsed, as JSON.stringify writes it) and the forwarded headers,
// with the backend response Node recorded (`upstream`) on its context. It is marked as a sample, its
// credentials redacted (the sampler never mirrors a request that carried one).
func SyntheticSearchRequest(ctx context.Context, req ShadowRequest) (*http.Request, error) {
	ctx = withSampled(auth.WithRedactedCredentials(ctx))
	body := []byte(req.Input)
	ctx = withSearchBody(ctx, body)
	// The public route's decision on the sample (observeSearchServable).
	ctx = context.WithValue(ctx, searchServeProbeKey{}, &searchServeProbe{})
	if len(req.Upstream) > 0 {
		ctx = context.WithValue(ctx, searchRecordedKey{}, sitesearch.Recorded{Body: req.Upstream})
	}
	path := req.Path
	if path == "" {
		return nil, errors.New("site-search sample without a path")
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, SearchPath, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	u, err := url.Parse(path)
	if err != nil {
		return nil, err
	}
	r.URL = u
	r.RequestURI = ""
	for k, v := range req.Headers {
		r.Header.Set(k, v)
	}
	r.Header.Set("Content-Type", "application/json")
	if h := req.Headers["host"]; h != "" {
		r.Host = h
	}
	return r, nil
}

// ClassifySearch classifies a site-search comparison of the two `{upstream, body}` documents (the
// search call and the answer): `match`; `membership` when the search call differs (the query this
// service would send is not Node's, so the hits could differ); `fields` when the call is the same and
// the answer differs (the shaping). Two answer bodies (a serve-side parity replay, CompareSearch) are
// classifySearchBodies'.
func ClassifySearch(r *shadow.Report, goBody, nodeBody []byte) string {
	if !isSearchDocument(goBody) {
		return classifySearchBodies(r, goBody, nodeBody)
	}
	if r.Match {
		return "match"
	}
	for _, d := range r.Diffs {
		if d.Category == "upstream" || strings.HasPrefix(d.Category, "upstream.") {
			return "membership"
		}
	}
	return "fields"
}

// searchShadowDocument is what a site-search sample is compared as: the call and the answer, in the
// shape the Node sampler sends as `node`.
func searchShadowDocument(ans *sitesearch.Answer) []byte {
	out := make([]byte, 0, len(ans.Body)+len(ans.Call.Body)+64)
	out = append(out, `{"upstream":{"path":`...)
	out = strconv.AppendQuote(out, ans.Call.Path)
	out = append(out, `,"body":`...)
	out = append(out, ans.Call.Body...)
	out = append(out, `},"body":`...)
	out = append(out, ans.Body...)
	return append(out, '}')
}

// searchResponseHeaders are the headers Node sends with a site-search 200, in the order it sets them:
// next.config's (configheaders.json), MixedAuthEndpoint's Vary and CORS headers (POST only), and the
// handler's own Cache-Control, which replaces the wrapper's and the API policy's. Content-Type and
// Content-Length are transport; X-Handled-By names the pod. Node's reshaped answer also carries the
// ETag res.json computes, which is not written here (SearchComparedHeaders).
func searchResponseHeaders(credentialed bool) []v1models.Header {
	return append(searchWrapperHeaders(credentialed), v1models.Header{Name: "Cache-Control", Value: "private, no-store"})
}

// searchWrapperHeaders are the headers on every answer the route writes, in the order Node sets them:
// next.config's (configheaders.json), then MixedAuthEndpoint's Vary and addCorsHeaders' CORS headers
// (allowedMethods ['POST']). The wrapper's 405 and preflight carry these alone (searchMethod).
func searchWrapperHeaders(credentialed bool) []v1models.Header {
	vary := "Authorization"
	if credentialed {
		vary = "Authorization, Cookie"
	}
	return append(v1models.ConfigHeaders(),
		v1models.Header{Name: "Vary", Value: vary},
		v1models.Header{Name: "Access-Control-Allow-Origin", Value: "*"},
		v1models.Header{Name: "Access-Control-Allow-Headers", Value: "Authorization, Content-Type, *"},
		v1models.Header{Name: "Access-Control-Allow-Methods", Value: "POST"},
	)
}

// searchMethodPreflight and searchMethodNotAllowed are MixedAuthEndpoint's answers to a method the
// route does not take (src/server/utils/endpoint-helpers.ts): addCorsHeaders' preflight to OPTIONS
// (`res.status(200).end()`), and the wrapper's 405 to any other (`res.status(405).json(...)`), both
// before the wrapper's Cache-Control write and before the handler (its API policy and its own
// Cache-Control), so with no Cache-Control at all: the route is outside the proxy matcher.
var (
	searchMethodPreflight  = nodeanswer.Answer{Kind: nodeanswer.SearchMethod, Status: http.StatusOK, Preflight: true}
	searchMethodNotAllowed = nodeanswer.Answer{
		Kind: nodeanswer.SearchMethod, Status: http.StatusMethodNotAllowed, Body: []byte(nodeanswer.MethodNotAllowedBody),
	}
)

// searchMethod decides a public request's method first, as the wrapper does, when SearchAnswerMethod
// (FEED_GO_SEARCH_ANSWER_METHOD) is on: nil for a POST (or with the switch off: the compute's
// `method` check stands, after the region check, as before); else the wrapper's answer over the
// `method` fallback (nodeanswer.SearchMethod), or a hand-back naming what Next could answer
// otherwise. In order:
//
//   - a method outside searchAnsweredMethods (Node's HTTP parser refuses a lowercase or unknown token
//     with its own 400, and CONNECT never reaches the app; Go's server hands any token to the
//     handler): `search-method-method`;
//   - a path Next does not route to this handler (searchRouted): `search-method-path`;
//   - a request Next's body parser can refuse first (bodyless: the API resolver parses the body before
//     the wrapper runs, whatever the method, and answers a 400 or a 413): `search-method-body`;
//   - OPTIONS: the preflight (no body, so no ETag: no conditional reading);
//   - a conditional request whose headers Next's fresh reads differently from v1models.Fresh (the 405
//     has Next's ETag, so Next may answer it 304): `search-method-conditional`;
//   - any other method: the 405.
//
// No credential, session or region is read: the wrapper answers before any of them (the handler
// applies the API policy), so a credential only picks the Vary and a blocked region gets the same
// answer.
func (s *Server) searchMethod(r *http.Request) error {
	if !s.SearchAnswerMethod || r.Method == http.MethodPost {
		return nil
	}
	if !searchAnsweredMethods[r.Method] {
		return fallback.New("search-method-method")
	}
	routed := searchRouted(r.URL) || (s.SearchAnswerMethodEscapedPath && searchRoutedEscaped(r.URL))
	if !routed {
		return fallback.New("search-method-path")
	}
	if !bodyless(r) {
		return fallback.New("search-method-body")
	}
	if r.Method == http.MethodOptions {
		return nodeanswer.Wrap(fallback.New("method"), searchMethodPreflight)
	}
	if v1models.ConditionalUnsupported(r.Header) {
		return fallback.New("search-method-conditional")
	}
	return nodeanswer.Wrap(fallback.New("method"), searchMethodNotAllowed)
}

// searchAnsweredMethods are the methods searchMethod answers: the common ones, each in the method
// table of Node's HTTP parser (llhttp), so the request reaches the wrapper. Any other is handed back.
var searchAnsweredMethods = map[string]bool{
	http.MethodGet: true, http.MethodHead: true, http.MethodPut: true, http.MethodDelete: true,
	http.MethodPatch: true, http.MethodOptions: true,
}

// searchRouted reports whether Next routes u to `/api/search/[...path]` as it came: one or more
// non-empty segments under SearchPath, none `.` or `..` (Next's trailing-slash redirect and its path
// normalisation answer those first), no escape Go decoded (Next's catch-all decodes segments its own
// way), and not the sibling `/api/search/token` route (a static route wins over the catch-all; any
// case of it is handed back rather than relied on as case-sensitive).
func searchRouted(u *url.URL) bool {
	rest, ok := strings.CutPrefix(u.Path, SearchPath+"/")
	if !ok || u.RawPath != "" || rest == "" || strings.EqualFold(rest, "token") {
		return false
	}
	for seg := range strings.SplitSeq(rest, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// searchRoutedEscaped reports whether Next routes an ESCAPED path (u.RawPath set, which searchRouted
// refuses) to `/api/search/[...path]`: Next matches the raw path and decodes each catch-all segment
// with decodeURIComponent, so it routes when every raw segment under SearchPath is non-empty and
// decodes cleanly (valid escapes, valid UTF-8: otherwise decodeURIComponent throws and Next answers
// 400), and no decoded segment is `.` or `..` (normalised first). Handed back besides (false): an
// escaped slash (`%2F`, read differently across Next versions) and a decoded `token` in any case (the
// sibling static route). The answer to such a request is the wrapper's, whatever the path says.
// A raw backslash or raw non-ASCII byte is not one Next reads as decoded here (it redirects or its
// HTTP parser refuses it); parity for those rests on the hand-back proxy, which forwards
// url.URL.EscapedPath (re-escaping them, a path Next does route here) rather than the raw request URI.
func searchRoutedEscaped(u *url.URL) bool {
	if u.RawPath == "" {
		return false
	}
	rest, ok := strings.CutPrefix(u.RawPath, SearchPath+"/")
	if !ok || rest == "" || strings.Contains(strings.ToLower(rest), "%2f") {
		return false
	}
	var decoded []string
	for seg := range strings.SplitSeq(rest, "/") {
		d, err := url.PathUnescape(seg)
		if err != nil || seg == "" || !utf8.ValidString(d) || d == "" || d == "." || d == ".." {
			return false
		}
		decoded = append(decoded, d)
	}
	return !strings.EqualFold(strings.Join(decoded, "/"), "token")
}

// writeSearchMethod writes the wrapper's answer (searchMethod) as Node does: the headers
// searchWrapperHeaders gives it (the request's credential form decides the Vary); for the preflight,
// addCorsHeaders' Access-Control-Max-Age after them and no body; for the 405, Next's ETag over the body
// and the body under res.json's Content-Type, or Next's 304 to a conditional request that ETag
// satisfies (sendEtagResponse, whatever the status set). Plus X-Feed-Go-Served: go. X-Handled-By (the
// app's pod name) is not written, as on every answer.
func writeSearchMethod(w http.ResponseWriter, r *http.Request, a nodeanswer.Answer) {
	h := w.Header()
	for _, x := range searchWrapperHeaders(v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery)) {
		h.Set(x.Name, x.Value)
	}
	h.Set(ServedByHeader, ServedByGo)
	if a.Preflight {
		h.Set("Access-Control-Max-Age", v1models.CORSMaxAge)
		h.Set("Content-Length", "0")
		w.WriteHeader(a.Status)
		return
	}
	etag := v1models.ETag(a.Body)
	h.Set("ETag", etag)
	if v1models.Fresh(r.Header, etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", v1models.JSONContentType)
	h.Set("Content-Length", strconv.Itoa(len(a.Body)))
	w.WriteHeader(a.Status)
	_, _ = w.Write(a.Body) //nolint:gosec // G705: a constant JSON body under application/json, not reflected input
}

// searchJSONBody checks the request carries JSON as Next's body parser reads it (application/json,
// UTF-8): any other type is a string body zod refuses, another charset is decoded by iconv, and neither
// is reproduced (`search-content-type`).
func searchJSONBody(r *http.Request) error {
	mt, params, ok := nextContentType(r.Header)
	if !ok || (mt != "application/json" && mt != "application/ld+json") || !utf8Charset(params) {
		return fallback.New("search-content-type")
	}
	return nil
}

// utf8Charset reports whether a Content-Type's charset is absent or utf-8 (raw-body's default, which
// this service reads as it is read).
func utf8Charset(params map[string]string) bool {
	cs, ok := params["charset"]
	return !ok || strings.EqualFold(cs, "utf-8")
}

// The `content-type` package's grammar (next/dist/compiled/content-type, which Next's parseBody reads
// the header with): a token (RFC 7230 tchars), and each parameter `; name=value` with a token or a quoted
// string.
const ctTChars = "[!#$%&'*+.^_`|~0-9A-Za-z-]+"

var (
	ctTypeRe  = regexp.MustCompile(`^` + ctTChars + `/` + ctTChars + `$`)
	ctParamRe = regexp.MustCompile(`^; *(` + ctTChars + `) *= *("(?:[\x0b\x20\x21\x23-\x5b\x5d-\x7e]|\\[\x0b\x20-\x7e])*"|` + ctTChars + `) *`)
	ctQuoted  = regexp.MustCompile(`\\([\x0b\x20-\x7e])`)
)

// nextContentType is the media type and parameters Next's parseBody reads from r's Content-Type:
// `parse(req.headers['content-type'] || 'text/plain')`, and `text/plain` when that throws (a type that
// is not `token/token`, a trailing `;`, a parameter out of the grammar). ok is false where the reading
// is not reproduced: several Content-Type lines (Node keeps the first, a proxy may not) or a byte
// outside ASCII (latin-1 in Node).
func nextContentType(h http.Header) (mt string, params map[string]string, ok bool) {
	values := h.Values("Content-Type")
	switch {
	case len(values) > 1:
		return "", nil, false
	case len(values) == 0 || values[0] == "":
		return "text/plain", nil, true
	}
	v := values[0]
	for i := 0; i < len(v); i++ {
		if v[i] >= 0x80 {
			return "", nil, false
		}
	}
	idx := strings.IndexByte(v, ';')
	typ := v
	if idx >= 0 {
		typ = v[:idx]
	}
	typ = strings.Trim(typ, " \t\n\v\f\r")
	if !ctTypeRe.MatchString(typ) {
		return "text/plain", nil, true
	}
	params = map[string]string{}
	if idx >= 0 {
		for idx < len(v) {
			m := ctParamRe.FindStringSubmatch(v[idx:])
			if m == nil {
				break
			}
			idx += len(m[0])
			val := m[2]
			if val[0] == '"' {
				val = ctQuoted.ReplaceAllString(val[1:len(val)-1], "$1")
			}
			params[strings.ToLower(m[1])] = val
		}
		if idx != len(v) {
			return "text/plain", nil, true
		}
	}
	return strings.ToLower(typ), params, true
}

// searchCompute is the route's compute, the shadow's and the public route's alike (serving tells them
// apart). In order: the method, the path, any API credential (`bearer-token`, unless
// FEED_GO_SEARCH_SERVE_CREDENTIAL lets the session decide it: searchCredential), on the public route an
// `etag` query (`search-etag`: MixedAuthEndpoint may add X-Expires from its database), the body, the
// session (a banned one is Node's 403: `search-banned`), the profanity refusal civitai.com applies
// (`search-profanity`, searchProfane), the viewer, the rate limit (public route only), then the port.
// The public route's own checks (searchServeOnly) are noted on a shadow sample's servable probe.
func (s *Server) searchCompute(serving bool) func(context.Context, *http.Request) (*computed, error) {
	return func(ctx context.Context, r *http.Request) (*computed, error) {
		if r.Method != http.MethodPost {
			return nil, fallback.New("method")
		}
		rest, ok := strings.CutPrefix(r.URL.Path, SearchPath+"/")
		if !ok || r.URL.RawPath != "" {
			// An escaped segment is decoded by Next's catch-all in a way not reproduced.
			return nil, fallback.New("search-path")
		}
		// A refusal Node writes only after its rate limit and profanity check (searchRefusalLater): the
		// path's 404 or the body's 400, carried to the end of the checks below.
		var later error
		route, index, err := sitesearch.ParsePath(rest)
		if err != nil {
			if later = s.searchRefusalLater(serving, r, err); later == nil {
				return nil, err
			}
		}
		// An API credential: decided by the session below only with FEED_GO_SEARCH_SERVE_CREDENTIAL.
		if err := s.searchCredential(r, serving); err != nil {
			return nil, err
		}
		etag := etagChecked(r)
		if etag {
			if err := searchServeOnly(r, serving, fallback.New("search-etag")); err != nil {
				return nil, err
			}
		}
		// textBody: Next's body parser reads the body as a string, which only an unrouted path's 404
		// (route() reads no body) answers as Node does (searchTextBody).
		textBody := false
		if err := searchJSONBody(r); err != nil {
			if later == nil || !searchTextBody(r) {
				return nil, err
			}
			textBody = true
		}
		// The body and a sample's recorded answer ride on the REQUEST's context: ctx is the computation's
		// own (computeWithin derives it from its caller's context, which is not the request's in the
		// shadow).
		body, _ := r.Context().Value(searchBodyKey{}).([]byte)
		if len(body) == 0 && !textBody && serving && s.SearchAnswerInvalid {
			// Next's JSON parser reads an empty body as `{}` (parseJson's special case).
			body = []byte("{}")
		}
		var req *sitesearch.Request
		if later == nil {
			if req, err = sitesearch.ParseBodyWith(route, index, body, serving && s.SearchStripUnknownKeys); err != nil {
				if later = s.searchRefusalLater(serving, r, err); later == nil {
					return nil, s.searchBodyParserAnswer(serving, r, body, err)
				}
			}
		} else if !textBody && !sitesearch.ValidBody(body) {
			// Next's body parser answers an unreadable body before the route does.
			return nil, s.searchBodyParserAnswer(serving, r, body, fallback.New("search-input"))
		}
		if s.Resolver == nil {
			return nil, fallback.New("search-unconfigured")
		}
		user, keyUser, err := s.searchResolve(ctx, r, serving)
		if err != nil {
			return nil, err
		}
		if user != nil && user.Banned {
			return nil, s.searchBannedAnswer(serving, fallback.New("search-banned"))
		}
		if user != nil && user.BrowsingPrefsUnread {
			return nil, fallback.New("search-session-shape")
		}
		color := s.Hosts.ColorOf(r.Host)
		// civitai.com refuses a profane search (searchProfanityVerdict). Serving, an unproven answer is
		// handed back, and so is a refusal unless FEED_GO_SEARCH_SERVE_PROFANITY answers it
		// (searchRefuses: Node's 422, written after the rate limit below, as Node checks the limit
		// first); a shadow sample is checked and counted (feed_go_search_profanity_total), noted on its
		// servable probe, and computed regardless (Node samples a request only after its own check has
		// passed it).
		refuse := false
		var texts []string
		if color == "green" {
			// Only the SFW site reads them (searchProfanityVerdict).
			if texts, err = searchQueryTexts(req, body, later, textBody); err != nil {
				return nil, err
			}
		}
		if verdict := s.searchProfanityVerdict(ctx, serving, color, texts); verdict != profanity.Clean {
			if s.searchRefuses(serving, verdict, r) {
				refuse = true
			} else if err := searchServeOnly(r, serving, fallback.New("search-profanity")); err != nil {
				return nil, err
			}
		}
		restricted := regionMatches(s.RegionRules, r)
		sess := sitesearch.Session{}
		if user != nil {
			sess = sitesearch.Session{
				SignedIn: true, ID: user.ID, IsModerator: user.IsModerator,
				BrowsingLevel: user.BrowsingLevel, ShowNsfw: user.ShowNsfw, KeyUser: keyUser,
			}
		}
		sess.CanViewNsfw = browsing.CanViewNsfw(color, restricted, sess.IsModerator)
		viewer := sitesearch.ViewerOf(sess)

		// A shadow sample's recorded response (sitesearch.Recorded), else the backend when serving.
		up, recorded := r.Context().Value(searchRecordedKey{}).(sitesearch.Upstream)
		switch {
		case recorded:
		case serving && s.Search != nil && s.Search.Upstream != nil:
			up = s.Search.Upstream
		case !serving:
			return nil, fallback.New("search-no-upstream")
		default:
			return nil, fallback.New("search-unconfigured")
		}
		if serving {
			key, max, err := s.searchRateKey(r, user)
			if err != nil {
				return nil, err
			}
			if s.chargeSearch(ctx, r, key) > int64(max) {
				// Node answers its 429 and counts the request: written here with SearchAnswerRateLimited (the
				// charge kept), else handed back (the charge refunded first).
				return nil, s.searchRateLimited(ctx, key)
			}
		}
		if refuse {
			// Node's refusal, the request counted in its window as Node counts it (the charge is kept:
			// serveSearchLabelled writes the answer instead of handing the request back).
			return nil, nodeanswer.Wrap(fallback.New("search-profanity"), searchRefusal)
		}
		if later != nil {
			// Node's route() refusal, after the rate limit counted the request (the charge is kept).
			return nil, later
		}
		// The churn check's first read, on a request drawn for the replay (withSearchParityDraw): each
		// index the call reads, just before the call (nil when a read fails: the replay is then
		// classified as with the check off).
		var before []indexStamp
		if serving && searchSampledBefore(r) && req.CheckIndexes() == nil {
			before = s.readIndexStamps(ctx, searchStampBefore, req.IndexUIDs())
		}
		ans, err := sitesearch.Compute(ctx, up, req, viewer, s.searchPassthrough())
		if err != nil {
			return nil, s.searchComputeAnswer(serving, err)
		}
		c := &computed{payload: ans.Body, searchBefore: before}
		if !serving {
			c.payload = searchShadowDocument(ans)
		}
		if !etag {
			c.headers = searchResponseHeaders(v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery))
		}
		return c, nil
	}
}

// searchProfanityVerdict is civitai.com's profanity refusal (profaneSearchCheck, over isProfaneSearch's
// queries) on the SFW site: Clean on any other site (the check does not run); else the check's verdict,
// `profane` when it refuses the request, `unproven` when it cannot prove Node's answer (non-ASCII
// text, an unread flag or list; see internal/profanity). Counted per mode in
// feed_go_search_profanity_total: a shadow sample is one Node passed, so `profane` there is a
// disagreement and `unproven` the share the check hands back.
func (s *Server) searchProfanityVerdict(ctx context.Context, serving bool, color string, texts []string) profanity.Verdict {
	if color != "green" {
		return profanity.Clean
	}
	ctx, phase := tracing.StartPhase(ctx, tracing.PhaseSearchProfanity)
	defer phase.End()
	res := s.SearchProfanity.Check(ctx, texts)
	mode := "shadow"
	if serving {
		mode = "serve"
	}
	s.SearchProfanity.Observe(mode, res)
	return res.Verdict
}

// searchRefusal is Node's answer to a site search its profanity check refuses
// (src/pages/api/search/[...path].ts: `res.status(422).json(...)`), less the route's headers
// (writeSearchRefusal adds them).
var searchRefusal = nodeanswer.Answer{
	Kind:   nodeanswer.SearchProfanity,
	Status: http.StatusUnprocessableEntity,
	Body:   []byte(nodeanswer.SearchRefusedBody),
}

// searchRefuses reports whether the public route answers a non-clean verdict with Node's refusal
// itself (FEED_GO_SEARCH_SERVE_PROFANITY): only a `profane` one (an unproven verdict is handed back),
// and not for a conditional request whose headers Next's fresh reads differently from v1models.Fresh
// (v1models.ConditionalUnsupported: res.json gives the refusal Next's ETag, and fresh decides its 304).
// Never in the shadow.
func (s *Server) searchRefuses(serving bool, verdict profanity.Verdict, r *http.Request) bool {
	if !serving || !s.SearchServeProfanity || verdict != profanity.Profane {
		return false
	}
	return !v1models.ConditionalUnsupported(r.Header)
}

// writeSearchRefusal writes Node's profanity refusal: the status, the headers the route's 200 carries
// (searchResponseHeaders: the request's credential form decides the Vary), Next's ETag over the body,
// and the body under res.json's Content-Type; a conditional request that ETag satisfies gets Next's
// 304 instead (sendEtagResponse, whatever the status the handler set), as writeV1Fixed writes it.
// Plus X-Feed-Go-Served: go. X-Handled-By (the app's pod name) is not written, as on every answer.
func writeSearchRefusal(w http.ResponseWriter, r *http.Request, a nodeanswer.Answer) {
	h := w.Header()
	for _, x := range searchResponseHeaders(v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery)) {
		h.Set(x.Name, x.Value)
	}
	if a.RetryAfter != "" {
		h.Set("Retry-After", a.RetryAfter)
	}
	etag := v1models.ETag(a.Body)
	h.Set("ETag", etag)
	h.Set(ServedByHeader, ServedByGo)
	if v1models.Fresh(r.Header, etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", v1models.JSONContentType)
	h.Set("Content-Length", strconv.Itoa(len(a.Body)))
	w.WriteHeader(a.Status)
	_, _ = w.Write(a.Body) //nolint:gosec // G705: a constant JSON body under application/json, not reflected input
}

// searchRateKey is checkSiteSearchRateLimit's key and ceiling: the signed-in user's bucket, else the
// client address's. The address is resolveClientIp's first source, `cf-connecting-ip`, read as
// isIpAddress reads it; a request without one Node keys by another derivation (request-ip), not
// reproduced: `search-rate-limit-ip`.
func (s *Server) searchRateKey(r *http.Request, user *auth.SessionUser) (string, int, error) {
	if s.Search == nil || s.Search.Rate == nil {
		return "", 0, fallback.New("search-rate-limit-unconfigured")
	}
	prefix := s.Search.KeyPrefix + "site-search:rate-limit:"
	if user != nil {
		return prefix + "user:" + strconv.Itoa(user.ID), searchRateUserMax, nil
	}
	ip, ok := edgeClientIP(r.Header)
	if !ok {
		return "", 0, fallback.New("search-rate-limit-ip")
	}
	return prefix + "ip:" + ip, searchRateIPMax, nil
}

// edgeClientIP is resolveClientIp's `cf-connecting-ip` arm: the header's first value, trimmed, when
// isIpAddress accepts it (at most 45 characters, no zone, an IP address). A value with a byte outside
// printable ASCII is refused rather than trimmed as JavaScript trims it.
func edgeClientIP(h http.Header) (string, bool) {
	values := h.Values("Cf-Connecting-Ip")
	if len(values) == 0 {
		return "", false
	}
	v := strings.Trim(values[0], " \t")
	for i := 0; i < len(v); i++ {
		if v[i] < 0x21 || v[i] > 0x7e {
			return "", false
		}
	}
	if v == "" || len(v) > 45 || strings.Contains(v, "%") {
		return "", false
	}
	if _, err := netip.ParseAddr(v); err != nil {
		return "", false
	}
	return v, true
}

// searchCharge is the rate-limit window a public request was counted in (chargeSearch), so a request
// handed to Node afterwards is refunded (refundSearch): Node counts it again when it arrives, and each
// request must be counted once, by whichever side answers it.
type searchCharge struct{ key string }

type searchChargeKey struct{}

func withSearchCharge(ctx context.Context, charge *searchCharge) context.Context {
	return context.WithValue(ctx, searchChargeKey{}, charge)
}

// chargeSearch is checkFixedWindowWith's write, done first as Node does it so concurrent requests each
// read their own count: INCR, and the window's expiry set on the first request or re-asserted when
// lost. It returns the count, 0 when the store failed (fail open, as checkFixedWindow does: then
// nothing is charged and nothing is refunded).
func (s *Server) chargeSearch(ctx context.Context, r *http.Request, key string) int64 {
	count, err := s.Search.Rate.Incr(ctx, key).Result()
	if err != nil {
		return 0
	}
	if charge, ok := r.Context().Value(searchChargeKey{}).(*searchCharge); ok {
		charge.key = key
	}
	if count == 1 {
		s.Search.Rate.Expire(ctx, key, searchRateWindow)
	} else if ttl, err := s.Search.Rate.TTL(ctx, key).Result(); err == nil && ttl < 0 {
		s.Search.Rate.Expire(ctx, key, searchRateWindow)
	}
	return count
}

// refundSearch takes back a charge for a request this route did not answer. It runs whatever state the
// request's context is in (a gone client included), bounded by its own timeout; an error is ignored.
func (s *Server) refundSearch(ctx context.Context, charge *searchCharge) {
	if charge.key == "" || s.Search == nil || s.Search.Rate == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	s.Search.Rate.Decr(ctx, charge.key)
}

// ServeSearchHTTP is the public `POST /api/search/*` route. With ServeSearch off every request is the
// `search-off` fallback: nothing is read or computed, no serve slot is taken, the request is proxied as
// it came.
func (s *Server) ServeSearchHTTP(w http.ResponseWriter, r *http.Request) {
	withProfileLabels(r.Context(), EndpointSearch, "serve", func(ctx context.Context) {
		s.serveSearchLabelled(w, r.WithContext(ctx))
	})
}

// bufferSearchBody reads the body (up to maxSearchBody) onto the request's context for the compute and
// leaves r.Body replayable for the fallback proxy. Past the limit it is `search-body-size` (Node's 413);
// a read that fails (the client went away) is `canceled`, which is not proxied.
func bufferSearchBody(r *http.Request) (*http.Request, error) {
	if r.Body == nil || r.Body == http.NoBody {
		return r.WithContext(withSearchBody(r.Context(), nil)), nil
	}
	buf, err := io.ReadAll(io.LimitReader(r.Body, maxSearchBody+1))
	if err != nil {
		return r, fallback.New("canceled")
	}
	orig := r.Body
	r = r.WithContext(withSearchBody(r.Context(), buf))
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(buf), orig), orig}
	if len(buf) > maxSearchBody {
		return r, fallback.New("search-body-size")
	}
	return r, nil
}

func (s *Server) serveSearchLabelled(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	ctx, span := s.startSpan(r.Context(), r.Header, "serve", EndpointSearch)
	defer span.End()
	if s.Tracer != nil {
		r = r.WithContext(ctx)
	}
	var (
		c      *computed
		err    error
		charge = &searchCharge{}
	)
	if !s.ServeSearch {
		err = errSearchOff
	} else if err = s.searchMethod(r); err == nil {
		// searchMethod (FEED_GO_SEARCH_ANSWER_METHOD) decided a method other than POST before anything
		// is read, as the wrapper decides it: its answer is written below, a hand-back proxied as it came.
		if r, err = bufferSearchBody(r); err != nil {
			// Next's body parser refuses a body past its limit before the route runs.
			err = s.searchBodyParserAnswer(true, r, nil, err)
		} else {
			// The API request policy's region block only: this path is not bot-aware, so the app removes
			// any verified-crawler header rather than deciding one (the crawler user agent does not
			// matter). searchPreCompute: a blocked region is always handed back.
			if err = s.searchPreCompute(r); err == nil {
				r = r.WithContext(withSearchCharge(r.Context(), charge)) //nolint:contextcheck // derived from the request's own context (which carries the span when tracing is on)
				// With the replay's churn check on, the sample is drawn here, before the compute reads the
				// indexes and calls the backend (sampleSearchParity does not draw again).
				r = s.withSearchParityDraw(r)
				c, err = s.computeServe(r, EndpointSearch, s.searchCompute(true))
			}
		}
	}
	if err != nil {
		// A blocked region the wrapper passes to the handler unchanged (FEED_GO_SEARCH_ANSWER_REGION_BLOCKED):
		// the handler's 451 with the wrapper's headers. Nothing was charged (the compute never ran).
		if s.SearchAnswerRegionBlocked && searchRegionDecided(err) {
			writeSearchRegionBlocked(w, v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery))
			setOutcome(span, OutcomeRegionBlocked)
			s.Metrics.Requests.WithLabelValues(EndpointSearch, "serve", OutcomeRegionBlocked).Inc()
			tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(EndpointSearch, "serve", OutcomeRegionBlocked), time.Since(start).Seconds())
			return
		}
		// The profanity refusal (FEED_GO_SEARCH_SERVE_PROFANITY): Node's 422, written here; its charge is
		// kept, as Node counts the request.
		if a, ok := nodeanswer.From(err); ok && a.Kind == nodeanswer.SearchProfanity && s.SearchServeProfanity {
			writeSearchRefusal(w, r, a)
			s.countFixed(ctx, span, start, EndpointSearch, a, err)
			return
		}
		// The handler's later refusals (FEED_GO_SEARCH_ANSWER_INVALID, _UPSTREAM_REJECTION, _RATE_LIMITED):
		// written as the profanity refusal is, the charge kept, as Node counts the request. A conditional
		// request Next's fresh may read otherwise is handed back (the answer carries Next's ETag).
		if a, ok := nodeanswer.From(err); ok && searchHandlerAnswer[a.Kind] && s.fixedAnswerOn(a.Kind) &&
			!v1models.ConditionalUnsupported(r.Header) {
			writeSearchRefusal(w, r, a)
			s.countFixed(ctx, span, start, EndpointSearch, a, err)
			return
		}
		// Next's body-parser refusal and the wrapper's banned 403 (FEED_GO_SEARCH_ANSWER_BODY_PARSER,
		// _ANSWER_BANNED), both before the handler: nothing was charged.
		if a, ok := nodeanswer.From(err); ok && s.fixedAnswerOn(a.Kind) && (a.Kind == nodeanswer.SearchBodyParser ||
			(a.Kind == nodeanswer.SearchBanned && !v1models.ConditionalUnsupported(r.Header))) {
			if a.Kind == nodeanswer.SearchBodyParser {
				writeSearchBodyParser(w, a)
			} else {
				writeSearchBanned(w, r, a)
			}
			s.countFixed(ctx, span, start, EndpointSearch, a, err)
			return
		}
		// The wrapper's 405 or preflight (FEED_GO_SEARCH_ANSWER_METHOD): nothing was charged.
		if a, ok := nodeanswer.From(err); ok && a.Kind == nodeanswer.SearchMethod && s.fixedAnswerOn(a.Kind) {
			writeSearchMethod(w, r, a)
			s.countFixed(ctx, span, start, EndpointSearch, a, err)
			return
		}
		// Not answered here: Node counts it (or nobody reads it).
		s.refundSearch(ctx, charge)
	}
	if err == nil {
		_, phase := tracing.StartPhase(ctx, tracing.PhaseSearchWrite)
		phase.SetInt(tracing.AttrResponseBytes, len(c.payload))
		writeSearch(w, c)
		phase.End()
		// The serve-side parity sample (off by default) copies what it compares before the release; its
		// replay starts only after the answer is written and never touches w.
		replay := s.sampleSearchParity(r, c, charge)
		c.release()
		setOutcome(span, "served")
		s.Metrics.Requests.WithLabelValues(EndpointSearch, "serve", "served").Inc()
		tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(EndpointSearch, "serve", "served"), time.Since(start).Seconds())
		s.startParity(replay) //nolint:contextcheck // the replay runs after the answer, on the server's background context (Close cancels it): it must outlive the request
		return
	}
	if !s.serveFallback(ctx, span, start, EndpointSearch, err) {
		return
	}
	s.handBack(s.SearchFallback, w, r, EndpointSearch, err)
}

// writeSearch writes a computed answer as Node writes its JSON: the headers, Next's JSON Content-Type
// and the body.
func writeSearch(w http.ResponseWriter, c *computed) {
	h := w.Header()
	for _, x := range c.headers {
		h.Set(x.Name, x.Value)
	}
	h.Set("Content-Type", v1models.JSONContentType)
	h.Set("Content-Length", strconv.Itoa(len(c.payload)))
	h.Set(ServedByHeader, ServedByGo)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(c.payload) //nolint:gosec // G705: a computed JSON body under application/json, not reflected input
}

// searchHandlerAnswer are the handler's answers after its rate limit (serveSearchLabelled writes them
// with the route's headers, the charge kept).
var searchHandlerAnswer = map[nodeanswer.Kind]bool{
	nodeanswer.SearchInvalid:           true,
	nodeanswer.SearchUpstreamRejection: true,
	nodeanswer.SearchRateLimited:       true,
}

// The handler's refusals SearchAnswerInvalid writes (SiteSearchError's body: message, code, type).
var (
	searchNotFound = nodeanswer.Answer{Kind: nodeanswer.SearchInvalid, Status: http.StatusNotFound, Body: []byte(nodeanswer.SearchNotFoundBody)}
	searchInvalid  = nodeanswer.Answer{Kind: nodeanswer.SearchInvalid, Status: http.StatusBadRequest, Body: []byte(nodeanswer.SearchInvalidBody)}
	searchNoIndex  = nodeanswer.Answer{Kind: nodeanswer.SearchInvalid, Status: http.StatusForbidden, Body: []byte(nodeanswer.SearchIndexBody)}
)

// searchRefusalLater is the public route's answer to a request route() refuses, which Node writes only
// after its rate limit and its profanity check (both read before `route`), so the compute carries it to
// the end of its checks; nil when the request is handed back now (err stands). With SearchAnswerInvalid,
// serving only:
//
//   - `search-path` on a path Next's catch-all receives as it came (searchRouted: unescaped, not the
//     `token` route): route()'s 404 (it reads no body);
//   - `search-input-invalid` on a body the schema certainly refuses (sitesearch.Refused): parse()'s 400,
//     whatever else the body holds (zod reports one issue; this service writes its own message).
//
// Anything this cannot prove (an escaped path, a value the reader could not scan) is handed back.
func (s *Server) searchRefusalLater(serving bool, r *http.Request, err error) error {
	if !serving || !s.SearchAnswerInvalid {
		return nil
	}
	switch fallback.Reason(err) {
	case "search-path":
		if searchRouted(r.URL) {
			return nodeanswer.Wrap(err, searchNotFound)
		}
	case "search-input-invalid":
		if sitesearch.Refused(err) {
			return nodeanswer.Wrap(err, searchInvalid)
		}
	}
	return nil
}

// searchQueryTexts are the texts civitai.com's profanity check reads (siteSearchQueries(req.body)): the
// parsed request's, or, for a request route() will refuse (later), the raw body's as JSON.parse reads
// it (none for a body Next reads as a string, textBody); a body whose reading is not reproduced hands
// the request back under the refusal's own reason.
func searchQueryTexts(req *sitesearch.Request, body []byte, later error, textBody bool) ([]string, error) {
	if later == nil {
		return req.QueryTexts(), nil
	}
	if textBody {
		// siteSearchQueries of a string body: none.
		return nil, nil
	}
	texts, ok := sitesearch.RawQueryTexts(body)
	if !ok {
		var a *nodeanswer.Error
		if errors.As(later, &a) {
			return nil, a.Fallback
		}
		return nil, later
	}
	return texts, nil
}

// searchRateLimited is the request past its window: with SearchAnswerRateLimited, Node's 429 with
// Retry-After as checkFixedWindowWith computes it (the key's TTL after the count, in whole seconds, when
// positive; else the window's); else, or when the TTL cannot be read (Node then fails open and serves
// the request), the `search-rate-limited` hand-back.
func (s *Server) searchRateLimited(ctx context.Context, key string) error {
	fb := fallback.New("search-rate-limited")
	if !s.SearchAnswerRateLimited {
		return fb
	}
	ttl, err := s.Search.Rate.TTL(ctx, key).Result()
	if err != nil {
		return fb
	}
	secs := int64(searchRateWindow / time.Second)
	if ttl >= time.Second {
		secs = int64(ttl / time.Second)
	}
	return nodeanswer.Wrap(fb, nodeanswer.Answer{
		Kind: nodeanswer.SearchRateLimited, Status: http.StatusTooManyRequests,
		Body: []byte(nodeanswer.SearchRateLimitedBody), RetryAfter: strconv.FormatInt(secs, 10),
	})
}

// searchComputeAnswer marks a compute refusal Node writes itself, serving only: the backend's 4xx
// passed through (SearchAnswerUpstreamRejection, sitesearch.RejectionOf) and assertSiteSearchIndex's 403
// (SearchAnswerInvalid). Any other error is returned as it is.
func (s *Server) searchComputeAnswer(serving bool, err error) error {
	if !serving {
		return err
	}
	if rj, ok := sitesearch.RejectionOf(err); ok && s.SearchAnswerUpstreamRejection {
		return nodeanswer.Wrap(err, nodeanswer.Answer{Kind: nodeanswer.SearchUpstreamRejection, Status: rj.Status, Body: rj.Body})
	}
	if fallback.Reason(err) == "search-index" && s.SearchAnswerInvalid {
		return nodeanswer.Wrap(err, searchNoIndex)
	}
	return err
}

// searchTextBody reports whether Next's body parser reads r's body as a UTF-8 string (parseBody: any
// Content-Type but JSON and form, `text/plain` when absent or unparseable, nextContentType; raw-body
// decodes UTF-8 with replacement, so any bytes under the limit). Another charset is not reproduced.
func searchTextBody(r *http.Request) bool {
	mt, params, ok := nextContentType(r.Header)
	if !ok || mt == "application/json" || mt == "application/ld+json" || mt == "application/x-www-form-urlencoded" {
		return false
	}
	return utf8Charset(params)
}

// searchBodyParserAnswer marks a body Next's API body parser refuses before the route runs
// (api-utils/node/parse-body.js, sent with sendError), serving only, with SearchAnswerBodyParser, for a
// request Next routes to this handler as it came (searchRouted) whose charset raw-body decodes as UTF-8
// (searchParserCharset): `search-body-size` (raw-body's limit, 1 MB: 413 `Body exceeded 1mb limit`)
// and `search-input` for a JSON body JSON.parse refuses (searchInvalidJSON: 400 `Invalid JSON`). Any
// other error, or a body this cannot prove JSON.parse refuses, is returned as it is.
func (s *Server) searchBodyParserAnswer(serving bool, r *http.Request, body []byte, err error) error {
	if !serving || !s.SearchAnswerBodyParser || !searchRouted(r.URL) || !searchParserCharset(r) {
		return err
	}
	switch fallback.Reason(err) {
	case "search-body-size":
		return nodeanswer.Wrap(err, nodeanswer.Answer{
			Kind: nodeanswer.SearchBodyParser, Status: http.StatusRequestEntityTooLarge, Body: []byte(nodeanswer.BodyTooLargeText),
		})
	case "search-input":
		if searchInvalidJSON(r, body) {
			return nodeanswer.Wrap(err, nodeanswer.Answer{
				Kind: nodeanswer.SearchBodyParser, Status: http.StatusBadRequest, Body: []byte(nodeanswer.InvalidJSONText),
			})
		}
	}
	return err
}

// searchParserCharset reports whether raw-body decodes r's body as UTF-8: a Content-Type Next reads
// (nextContentType) whose charset is absent or utf-8. Another charset (iconv's) is not reproduced.
func searchParserCharset(r *http.Request) bool {
	_, params, ok := nextContentType(r.Header)
	return ok && utf8Charset(params)
}

// searchMaxParserNesting bounds the brackets a body may hold for searchInvalidJSON: Go's JSON checker
// refuses nesting past 10000, which JSON.parse may read.
const searchMaxParserNesting = 1000

// searchInvalidJSON reports whether JSON.parse certainly refuses body as Next hands it over: a JSON
// Content-Type (parseJson), a non-empty body (an empty one is `{}`), valid UTF-8 (raw-body replaces an
// invalid byte, which JSON.parse may then read), no byte-order mark (iconv strips it), not valid JSON,
// and too few brackets for nesting to be why.
func searchInvalidJSON(r *http.Request, body []byte) bool {
	if searchJSONBody(r) != nil || len(body) == 0 || !utf8.Valid(body) || bytes.HasPrefix(body, []byte("\xef\xbb\xbf")) {
		return false
	}
	if bytes.Count(body, []byte("["))+bytes.Count(body, []byte("{")) > searchMaxParserNesting {
		return false
	}
	return !json.Valid(body)
}

// writeSearchBodyParser writes Next's body-parser refusal as sendError writes it: the status, the
// message as the body with no Content-Type (`res.end(message)`), next.config's headers alone (the
// wrapper never ran), no ETag. Plus X-Feed-Go-Served: go. Next also sets the message as the status
// line's reason phrase, which Go's server does not write (HTTP/2 has none).
func writeSearchBodyParser(w http.ResponseWriter, a nodeanswer.Answer) {
	h := w.Header()
	for _, x := range v1models.ConfigHeaders() {
		h.Set(x.Name, x.Value)
	}
	h["Content-Type"] = nil
	h.Set("Content-Length", strconv.Itoa(len(a.Body)))
	h.Set(ServedByHeader, ServedByGo)
	w.WriteHeader(a.Status)
	_, _ = w.Write(a.Body) //nolint:gosec // G705: a constant text body, not reflected input
}

// searchBanned is getApiAuthSession's refusal of a banned session (whenBanned 'refuse').
var searchBanned = nodeanswer.Answer{Kind: nodeanswer.SearchBanned, Status: http.StatusForbidden, Body: []byte(nodeanswer.BannedBody)}

// searchBannedAnswer marks a banned session's `search-banned` hand-back with the wrapper's 403, serving
// only, with SearchAnswerBanned; a conditional request Next's fresh may read otherwise (the 403 has
// Next's ETag) stays handed back. The wrapper refuses it before the handler: nothing is charged.
func (s *Server) searchBannedAnswer(serving bool, err error) error {
	if !serving || !s.SearchAnswerBanned {
		return err
	}
	return nodeanswer.Wrap(err, searchBanned)
}

// writeSearchBanned writes the wrapper's 403 as Node does: the wrapper's headers (searchWrapperHeaders,
// the request's credential form deciding the Vary), its Cache-Control for a credential, Next's ETag over
// the body and the body under res.json's Content-Type, or Next's 304 to a conditional request that ETag
// satisfies. Plus X-Feed-Go-Served: go.
func writeSearchBanned(w http.ResponseWriter, r *http.Request, a nodeanswer.Answer) {
	h := w.Header()
	for _, x := range searchWrapperHeaders(v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery)) {
		h.Set(x.Name, x.Value)
	}
	h.Set("Cache-Control", searchPrivateCacheControl)
	etag := v1models.ETag(a.Body)
	h.Set("ETag", etag)
	h.Set(ServedByHeader, ServedByGo)
	if v1models.Fresh(r.Header, etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", v1models.JSONContentType)
	h.Set("Content-Length", strconv.Itoa(len(a.Body)))
	w.WriteHeader(a.Status)
	_, _ = w.Write(a.Body) //nolint:gosec // G705: a constant JSON body under application/json, not reflected input
}
