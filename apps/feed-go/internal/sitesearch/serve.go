// Package sitesearch ports `POST /api/search/[...path]` (src/pages/api/search/[...path].ts and
// src/server/services/site-search.service.ts): the site's search UI speaks the Meilisearch protocol to
// this route, which validates the body, holds every query to the viewer's clauses, forwards it to the
// search backend and reshapes the hits the viewer may not receive as sent. DESIGN.md §18.
//
// This package is the part that depends on no server: the body's schema (input.go), the viewer and
// its clauses (viewer.go), the hit shaping (shape.go) and the backend call (upstream.go). The session,
// the host and the rate limit are read by internal/server.
package sitesearch

import (
	"context"
	"errors"
	"slices"
	"strconv"

	"go.opentelemetry.io/otel/attribute"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
)

// UpstreamCall is the search call a request makes: the backend path and the JSON body.
type UpstreamCall struct {
	Path string
	Body []byte
}

// Answer is a computed answer: the body Node would write with a 200, and the call it was computed
// from (the shadow compares the call too).
type Answer struct {
	Body []byte
	Call UpstreamCall
}

// withViewerClauses mirrors withViewerClauses in site-search.service.ts: with no clause the
// client's filter as sent (absent stays absent); otherwise a list of the client's parts (a string
// is one part, an empty string part is dropped) followed by the clauses. The list form is what
// keeps a client string from closing a parenthesis around them: Meilisearch parses each element on
// its own.
func withViewerClauses(f *Filter, raw []byte, clauses []string) ([]byte, bool) {
	if len(clauses) == 0 {
		return raw, f != nil
	}
	out := []byte{'['}
	n := 0
	add := func(b []byte) {
		if n > 0 {
			out = append(out, ',')
		}
		out = append(out, b...)
		n++
	}
	if f != nil {
		if !f.IsList {
			if f.String != "" {
				add(appendJSString(nil, f.String))
			}
		} else {
			for _, p := range f.Parts {
				if !p.IsGroup {
					if p.String != "" {
						add(appendJSString(nil, p.String))
					}
					continue
				}
				g := []byte{'['}
				for i, s := range p.Group {
					if i > 0 {
						g = append(g, ',')
					}
					g = appendJSString(g, s)
				}
				add(append(g, ']'))
			}
		}
	}
	for _, c := range clauses {
		add(appendJSString(nil, c))
	}
	return append(out, ']'), true
}

// attributesToFetch mirrors attributesToFetch in site-search.service.ts: a models query that lists
// its attributes also fetches `sfwName` (unless it lists it or `*`), which shapeModelHit removes
// again.
func attributesToFetch(uid string, attrs []string) []string {
	if uid != ModelsIndex || slices.Contains(attrs, "sfwName") || slices.Contains(attrs, "*") {
		return attrs
	}
	return append(slices.Clone(attrs), "sfwName")
}

// body is withViewer(uid, params, viewer) as JSON: the params in their order, `filter` rewritten
// (appended when the client sent none and a clause applies), `attributesToRetrieve` extended.
func (p *Params) body(uid string, v Viewer) []byte {
	o := &object{}
	for _, f := range p.fields {
		o.members = append(o.members, member(f))
	}
	raw, _ := o.get("filter")
	if filter, ok := withViewerClauses(p.Filter, raw, Clauses(uid, v)); ok {
		o.set("filter", filter)
	}
	if p.HasAttributes {
		attrs := attributesToFetch(uid, p.AttributesToRetrieve)
		b := []byte{'['}
		for i, a := range attrs {
			if i > 0 {
				b = append(b, ',')
			}
			b = appendJSString(b, a)
		}
		o.set("attributesToRetrieve", append(b, ']'))
	}
	return o.bytes()
}

// Call is the search call Node makes for the request and viewer.
func (r *Request) Call(v Viewer) UpstreamCall {
	switch r.Route {
	case RouteMulti:
		out := []byte(`{"queries":[`)
		for i, q := range r.Queries {
			if i > 0 {
				out = append(out, ',')
			}
			out = append(out, q.body(q.IndexUID, v)...)
		}
		return UpstreamCall{Path: "/multi-search", Body: append(out, "]}"...)}
	case RouteSearch:
		return UpstreamCall{Path: "/indexes/" + r.Index + "/search", Body: r.Params.body(r.Index, v)}
	default:
		return UpstreamCall{Path: "/indexes/" + r.Index + "/facet-search", Body: r.Params.body(r.Index, v)}
	}
}

var errUpstreamShape = fallback.New("search-upstream-shape")

// Rejection is a backend 4xx Node passes to the client as it came (postToSearch: any 4xx but 401 and
// 403, "so the client can tell a bad filter from an outage"), at its status with its body JSON.parse'd
// and written again by res.json.
type Rejection struct {
	Status int
	// Body is the backend's JSON object as JSON.stringify writes it again: each key and string value as
	// a JS string literal, booleans and null as they are.
	Body []byte
}

type rejectionError struct {
	error
	rejection Rejection
}

func (e *rejectionError) Unwrap() error { return e.error }

// RejectionOf returns the backend rejection err carries (a `search-upstream-status` fallback Node
// passes through), if any.
func RejectionOf(err error) (Rejection, bool) {
	var e *rejectionError
	if errors.As(err, &e) {
		return e.rejection, true
	}
	return Rejection{}, false
}

// rejectionOf is a backend answer Node passes through as a Rejection: a 4xx but 401 and 403 whose body
// is one flat JSON object in valid UTF-8, without a duplicate key (JSON.parse's last-wins is not
// reproduced), whose values JSON.stringify writes back byte for byte as written here.
// Any other body (Node's res.json of what its parse gave, `undefined` included) is not answered here.
func rejectionOf(status int, body []byte) (Rejection, bool) {
	if status < 400 || status > 499 || status == 401 || status == 403 || !validBody(body) {
		return Rejection{}, false
	}
	raw := trim(body)
	if !isObject(raw) {
		return Rejection{}, false
	}
	o, err := parseObject(raw)
	if err != nil {
		return Rejection{}, false
	}
	for i, m := range o.members {
		// JSON.parse orders an array-index key first and reads nested values with last-wins, and
		// JSON.stringify respells a number (`1.50` is `1.5`): a flat object with name keys whose values
		// are strings, booleans or null (Meilisearch's `{message, code, type, link}`) only, each string
		// written again as JSON.stringify writes it.
		if isArrayIndex(m.key) {
			return Rejection{}, false
		}
		switch v := m.val; {
		case isString(v):
			if loneSurrogateEscape(v) {
				return Rejection{}, false
			}
			str, err := decodeString(v)
			if err != nil {
				return Rejection{}, false
			}
			o.members[i].val = appendJSString(nil, str)
		case string(v) == "true" || string(v) == "false" || isNull(v):
		default:
			return Rejection{}, false
		}
	}
	return Rejection{Status: status, Body: o.bytes()}, true
}

// Passthrough reports whether the Node app, with `site-search-passthrough` on, sends this request's
// 200 as the backend's bytes, unparsed (site-search.service.ts): siteMultiSearch when no query's index
// needs shaping for the viewer, siteIndexSearch when its index does not, siteFacetSearch always.
func (r *Request) Passthrough(v Viewer) bool {
	switch r.Route {
	case RouteMulti:
		for _, q := range r.Queries {
			if HitsNeedShaping(q.IndexUID, v) {
				return false
			}
		}
		return true
	case RouteSearch:
		return !HitsNeedShaping(r.Index, v)
	default:
		return true
	}
}

// jsonObjectBytes is readJsonObjectBytes's check (site-search.service.ts), the only one Node makes on a
// body it passes through: past the JSON whitespace around it, the body opens with `{` and closes with
// a later `}`.
func jsonObjectBytes(b []byte) bool {
	start, end := 0, len(b)-1
	for start <= end && isWS(b[start]) {
		start++
	}
	for end >= start && isWS(b[end]) {
		end--
	}
	return start < end && b[start] == '{' && b[end] == '}'
}

// Compute answers a parsed request for a viewer from up: the call, then the hits shaped as Node shapes
// them. A backend that does not answer 200 with a JSON body falls back (Node answers its own 4xx/5xx):
// `search-upstream-unavailable` (no answer), `search-upstream-status`, `search-upstream-shape`.
//
// nodePassthrough says the Node app's `site-search-passthrough` is on (and FEED_GO_SEARCH_LEAN_PASSTHROUGH
// lets this follow it). Then a request Node passes through (Request.Passthrough) gets Node's
// passthrough answer: the backend's bytes as they came, after Node's own check (jsonObjectBytes) and
// nothing else. Node sends those bytes whatever they hold, so the full check (validBody) and the scans
// would only hand a body back to Node for Node to send the same bytes.
func Compute(ctx context.Context, up Upstream, req *Request, v Viewer, nodePassthrough bool) (*Answer, error) {
	if err := req.CheckIndexes(); err != nil {
		return nil, err
	}
	call := req.Call(v)
	res, err := up.Post(ctx, call.Path, call.Body)
	if err != nil {
		return nil, fallback.Wrap("search-upstream-unavailable", err)
	}
	if res.Status != 200 {
		fb := fallback.Safef("search-upstream-status", "%d", res.Status)
		if rj, ok := rejectionOf(res.Status, res.Body); ok {
			return nil, &rejectionError{error: fb, rejection: rj}
		}
		return nil, fb
	}
	_, phase := tracing.StartPhase(ctx, tracing.PhaseSearchValidate)
	phase.SetInt(tracing.AttrResponseBytes, len(res.Body))
	if nodePassthrough && req.Passthrough(v) {
		ok := jsonObjectBytes(res.Body)
		phase.Set(attrPassthrough.Bool(true))
		phase.End()
		if !ok {
			return nil, errUpstreamShape
		}
		return &Answer{Body: res.Body, Call: call}, nil
	}
	valid := validBody(res.Body)
	phase.End()
	if !valid {
		return nil, errUpstreamShape
	}
	out, err := shapeAnswer(ctx, trim(res.Body), req, v)
	if err != nil {
		return nil, errUpstreamShape
	}
	return &Answer{Body: out, Call: call}, nil
}

// shapeAnswer is the reshaping of a checked body for the request's route: the `search shape` phase.
func shapeAnswer(ctx context.Context, body []byte, req *Request, v Viewer) (out []byte, err error) {
	_, phase := tracing.StartPhase(ctx, tracing.PhaseSearchShape)
	defer func() {
		phase.SetInt(tracing.AttrResponseBytes, len(out))
		phase.End()
	}()
	switch req.Route {
	case RouteFacet:
		// Facet values carry no hits: nothing is shaped.
		return body, nil
	case RouteSearch:
		return shapeSearch(body, req.Index, v)
	default:
		return shapeMulti(body, req.Queries, v)
	}
}

// attrPassthrough marks a `search validate` phase that made only Node's passthrough check.
var attrPassthrough = attribute.Key("feed_go.search.passthrough")

// shapeSearch is siteIndexSearch's `{ ...body, hits: shapeHits(uid, body.hits, viewer) }`.
func shapeSearch(body []byte, uid string, v Viewer) ([]byte, error) {
	if !isObject(body) {
		return nil, errShape
	}
	if !HitsNeedShaping(uid, v) {
		return body, nil
	}
	o, err := parseObject(body)
	if err != nil {
		return nil, err
	}
	if err := shapeResult(o, uid, v); err != nil {
		return nil, err
	}
	return o.appendTo(make([]byte, 0, len(body))), nil
}

// shapeResult reshapes one result object's `hits` in place: an absent result stays absent (JSON.stringify
// drops `hits: undefined`), a capped absent list becomes [] at the end.
func shapeResult(o *object, uid string, v Viewer) error {
	hits, present := o.get("hits")
	shaped, keep, err := ShapeHits(uid, hits, present, v)
	if err != nil {
		return err
	}
	if !keep {
		o.del("hits")
		return nil
	}
	o.set("hits", shaped)
	return nil
}

// shapeMulti is siteMultiSearch's `{ ...body, results: body.results?.map(...) }`: each result shaped by
// its own indexUid, else the query's at its position.
func shapeMulti(body []byte, queries []*Params, v Viewer) ([]byte, error) {
	if !isObject(body) {
		return nil, errShape
	}
	o, err := parseObject(body)
	if err != nil {
		return nil, err
	}
	resultsRaw, ok := o.get("results")
	if !ok {
		return body, nil
	}
	// `null?.map` drops the member and anything else but a list throws: neither is reproduced.
	if !isArray(resultsRaw) {
		return nil, errShape
	}
	results, err := parseArray(resultsRaw)
	if err != nil {
		return nil, err
	}
	changed := false
	for i, r := range results {
		if !isObject(r) {
			return nil, errShape
		}
		ro, err := parseObject(r)
		if err != nil {
			return nil, err
		}
		uid := ""
		if raw, ok := ro.get("indexUid"); ok && !isNull(raw) {
			if !isString(raw) {
				return nil, errShape
			}
			if uid, err = decodeString(raw); err != nil {
				return nil, err
			}
		} else if i < len(queries) {
			uid = queries[i].IndexUID
		}
		if !HitsNeedShaping(uid, v) {
			continue
		}
		if err := shapeResult(ro, uid, v); err != nil {
			return nil, err
		}
		results[i] = ro.bytes()
		changed = true
	}
	if !changed {
		return body, nil
	}
	o.set("results", appendArray(make([]byte, 0, len(resultsRaw)), results))
	return o.appendTo(make([]byte, 0, len(body))), nil
}

// isArrayIndex reports whether a key is a canonical array index (`0`, `17`; not `017`), which a
// JavaScript object orders ahead of its other keys.
func isArrayIndex(k string) bool {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < '0' || k[i] > '9' {
			return false
		}
	}
	n, err := strconv.ParseUint(k, 10, 64)
	return err == nil && n < 1<<32-1
}
