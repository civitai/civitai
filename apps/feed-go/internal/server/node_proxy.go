package server

// The node-proxy endpoints (DESIGN.md §20): one internal, never-proxying twin of every public route,
// for the Node app once its own implementation of that route is deleted. The Node app still receives
// such a route's requests (this service's hand-backs, and callers that reach the app directly: a
// batched tRPC call, a page's in-process call, an API host), and answers them by asking here.
//
// 🔴 Why not the public route: a request this service does not answer on a public route is handed
// back to the Node app (handBack, through the route's FEED_GO_*_FALLBACK_URL upstream). Were the
// app's handler to forward that request to the public route again, the two would pass it back and
// forth forever. Every endpoint here answers or says it does not (internalServe: a 204 carrying the
// reason), and has no upstream at all, so a request can make one round trip and never a loop.
//
// Contract (internal_serve.go): `POST /internal/node-proxy/<route>` with the shadow sample's body
// (ShadowRequest: `input`, `path` for a REST route, `headers` picked as the shadow sampler picks
// them). The answer:
//
//   - tRPC (the three procedures): a 200 carrying X-Feed-Go-Served: go and the superjson envelope of
//     the procedure's result (writeInternalTRPC), exactly the SSR serve endpoint's answer;
//   - REST (`/api/v1/images`, `/api/v1/models`, `/api/v1/models/[id]`, `/api/search/*`): a 200
//     carrying X-Feed-Go-Served: go, the answer's own status in NodeProxyAnswerStatusHeader, the names
//     of the answer's own headers in NodeProxyAnswerHeadersHeader (each of them written on this
//     response), and the answer's body. The answer is the one the public route writes (writeV1Models,
//     writeSearch, and the fixed answers it writes itself: writeV1Fixed, writeSearchRefusal), so its
//     status may be a 404 (`[id]`'s not-found), a 4xx fixed answer, or Next's 304;
//   - a 204 carrying X-Feed-Go-Served: node and X-Feed-Go-Handback-Reason for anything else.
//
// The request is the route's shadow synthetic request (SyntheticRequest, SyntheticInfiniteRequest,
// SyntheticModelGetAllRequest, SyntheticV1Request, SyntheticV1ModelsRequest, SyntheticSearchRequest)
// marked as node-proxied (withNodeProxied), and computed by the route's own compute as its public route
// runs it (serving): the same port switches, the same serve-only checks, the same fixed answers, the
// same budget (serveBudget, NodeParityBudget included), inside a serve slot from the one shared pool.
// The mark makes it an answered request, not a compared one (sampledRequest is false: `[id]`'s origin
// cache, the list's input ports and model.getAll's personal lead are read as the public route reads
// them), while its headers stay the app's post-policy ones (isSampled: the verified-crawler header is
// the app's decision).
//
// What the public route runs and this does not, and why:
//
//   - the route's serve switch (FEED_GO_SERVE_*): not read. A request reaches this endpoint only once a
//     route's Node implementation is gone, when a hand-back of it is answered nowhere else; off, the
//     public route hands every request back, and this endpoint is then what answers it. As on the SSR
//     serve endpoint, the Node app's own wiring is the switch;
//   - the browser and API request policy (the tRPC origin check and its API-key acceptance, the region
//     block, the crawler user-agent hand-back and the verified-crawler decision, `/api/search`'s region
//     check): the Node app's route already ran its own (createContext, applyApiRequestPolicy,
//     MixedAuthEndpoint) before its handler asked here, and a request it blocked never gets here;
//   - `/api/search`'s rate limit: the Node app's handler counts the request in its own window before
//     it asks, and each request is counted once;
//   - the serve-side parity replay and the eval capture: both sample public traffic only;
//   - the tRPC fixed answers (the origin 401, the input 400s, image.getInfinite's 503): each is decided
//     by the Node app's own route before its handler runs (createContext, the procedure's input
//     schema), except the failed feed call, which is handed back here (`feed-unavailable` /
//     `feed-status`) and which the Node app answers with its own 503.
//
// API credentials: the synthetic request carries only the credential's presence (the shadow sampler's
// `authorization: present`; auth.WithRedactedCredentials), never the key, so an API-key caller is the
// `bearer-token` hand-back on the tRPC routes, on `/api/v1/models` and on `/api/search`, as on a shadow
// sample. On `/api/v1/models/[id]` (V1BearerAuth) and `/api/v1/images` (ServeV1ImagesBearer) the
// shadow sampler's credential description (SampleCredentialHeader, `key:<hash>` and the classes in
// auth.SampleCredential*) is read as the key itself would be, so the caller sends that, never the key.

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// NodeProxyPathPrefix is the internal prefix of the node-proxy endpoints: `<prefix>/<procedure>` for
// a tRPC route, `<prefix><public path>` for a REST one (`/id` after the model list's for `[id]`).
const NodeProxyPathPrefix = "/internal/node-proxy"

// ModeNodeProxy is the `mode` label of a node-proxy request on feed_go_requests_total,
// feed_go_fallback_total, feed_go_request_duration_seconds, feed_go_errors_total and
// feed_go_search_profanity_total, and its panics' `where`: apart from `serve` (the public routes) and
// ModeSSR (page prefetches), so neither absorbs it.
const ModeNodeProxy = "node-proxy"

// The REST answer's own status and the names of its own headers, on a node-proxy 200.
const (
	NodeProxyAnswerStatusHeader  = "X-Feed-Go-Answer-Status"
	NodeProxyAnswerHeadersHeader = "X-Feed-Go-Answer-Headers"
)

// maxNodeProxyBody bounds a node-proxy body: an input and a few headers. A site search's input is its
// JSON body (Next refuses one past 1 MiB), written as a JSON string, so up to six times longer when
// every byte is escaped.
const maxNodeProxyBody = 8 << 20

// nodeProxyWriteAllowance is the time past a node-proxy request's budget its answer may take to write.
// The internal listener's write deadline (InternalWriteTimeout) is below NodeParityBudget, so each
// node-proxy request moves its own deadline to its budget plus this before it computes.
const nodeProxyWriteAllowance = 10 * time.Second

// nodeProxiedKey marks a request rebuilt by a node-proxy endpoint (withNodeProxied).
type nodeProxiedKey struct{}

func withNodeProxied(ctx context.Context) context.Context {
	return context.WithValue(ctx, nodeProxiedKey{}, true)
}

// isNodeProxied reports whether ctx (a request's, or one derived from it) is a node-proxy request's.
func isNodeProxied(ctx context.Context) bool {
	v, _ := ctx.Value(nodeProxiedKey{}).(bool)
	return v
}

// errNodeProxyPath is a REST node-proxy body whose `path` is not its route's (a 400).
var errNodeProxyPath = errors.New("node-proxy: path is not the route's")

// nodeProxyRoute is one node-proxy endpoint: the public route it twins, its path, and how its request
// is rebuilt, computed and answered.
type nodeProxyRoute struct {
	// publicPattern is the pattern its public twin is mounted under (publicRoutes).
	publicPattern string
	path          string
	endpoint      string
	// build rebuilds the request (the route's synthetic builder; the node-proxy mark is added by the
	// caller), refusing a path that is not the route's.
	build func(context.Context, ShadowRequest) (*http.Request, error)
	// compute is the route's compute as the public route runs it (serving).
	compute func(s *Server) func(context.Context, *http.Request) (*computed, error)
	// prepare is the request as the public route hands it to compute (nil: as built).
	prepare func(s *Server, r *http.Request) *http.Request
	// rest: the answer is a REST one (nodeProxyAnswerWriter); otherwise a tRPC envelope.
	rest bool
	// write writes a REST answer (nil for tRPC: writeInternalTRPC).
	write func(w http.ResponseWriter, r *http.Request, c *computed)
	// fixed writes the fixed answer err carries when the public route answers it (nil: none).
	fixed func(s *Server, w http.ResponseWriter, r *http.Request, endpoint string, err error) (nodeanswer.Answer, bool)
}

// nodeProxyRoutes is every node-proxy endpoint, one per public route (TestNodeProxyTwinsEveryPublicRoute
// holds the two lists to each other).
func nodeProxyRoutes() []nodeProxyRoute {
	trpcRoute := func(procedure, endpoint string, build func(context.Context, ShadowRequest) (*http.Request, error),
		compute func(*Server) func(context.Context, *http.Request) (*computed, error)) nodeProxyRoute {
		return nodeProxyRoute{
			publicPattern: "/api/trpc/" + procedure,
			path:          NodeProxyPathPrefix + "/" + procedure,
			endpoint:      endpoint,
			build: func(ctx context.Context, req ShadowRequest) (*http.Request, error) {
				return build(ctx, ShadowRequest{Input: req.Input, Headers: req.Headers})
			},
			compute: compute,
		}
	}
	return []nodeProxyRoute{
		trpcRoute(Procedure, EndpointAsPosts, SyntheticRequest, (*Server).asPostsCompute),
		trpcRoute(ProcedureModelGetAll, EndpointModelGetAll, SyntheticModelGetAllRequest, (*Server).modelGetAllCompute),
		func() nodeProxyRoute {
			rt := trpcRoute(ProcedureInfinite, EndpointInfinite, SyntheticInfiniteRequest, (*Server).infiniteCompute)
			rt.prepare = (*Server).infiniteRequest
			return rt
		}(),
		{
			publicPattern: V1ModelsPath,
			path:          NodeProxyPathPrefix + V1ModelsPath,
			endpoint:      EndpointV1Models,
			build: restBuild(SyntheticV1ModelsRequest, func(p string) bool {
				return p == "" || p == V1ModelsPath
			}),
			compute: func(s *Server) func(context.Context, *http.Request) (*computed, error) {
				return s.v1ModelsCompute(EndpointV1Models, true)
			},
			rest: true, write: writeNodeProxyV1, fixed: nodeProxyV1Fixed,
		},
		{
			publicPattern: V1ModelsPath + "/",
			path:          NodeProxyPathPrefix + V1ModelsPath + "/id",
			endpoint:      EndpointV1ModelsID,
			// The real path (`/api/v1/models/<id>`): the builder would read an empty one as the list.
			build: restBuild(SyntheticV1ModelsRequest, func(p string) bool {
				rest, ok := strings.CutPrefix(p, V1ModelsPath+"/")
				return ok && rest != ""
			}),
			compute: func(s *Server) func(context.Context, *http.Request) (*computed, error) {
				return s.v1ModelsCompute(EndpointV1ModelsID, true)
			},
			rest: true, write: writeNodeProxyV1, fixed: nodeProxyV1Fixed,
		},
		{
			publicPattern: V1ImagesPath,
			path:          NodeProxyPathPrefix + V1ImagesPath,
			endpoint:      EndpointV1Images,
			build: restBuild(SyntheticV1Request, func(p string) bool {
				return p == "" || p == V1ImagesPath
			}),
			compute: func(s *Server) func(context.Context, *http.Request) (*computed, error) {
				return s.v1ImagesCompute(true)
			},
			rest: true, write: writeNodeProxyV1, fixed: nodeProxyV1Fixed,
		},
		{
			publicPattern: SearchPath + "/",
			path:          NodeProxyPathPrefix + SearchPath,
			endpoint:      EndpointSearch,
			build: restBuild(SyntheticSearchRequest, func(p string) bool {
				return strings.HasPrefix(p, SearchPath+"/")
			}),
			compute: func(s *Server) func(context.Context, *http.Request) (*computed, error) {
				return s.searchCompute(true)
			},
			rest:  true,
			write: func(w http.ResponseWriter, _ *http.Request, c *computed) { writeSearch(w, c) },
			fixed: func(s *Server, w http.ResponseWriter, r *http.Request, _ string, err error) (nodeanswer.Answer, bool) {
				a, ok := s.searchRefusalAnswer(err)
				if ok {
					writeSearchRefusal(w, r, a)
				}
				return a, ok
			},
		},
	}
}

// restBuild is a REST route's build: its synthetic builder over the sample's input, path and headers
// alone (a recorded search-backend answer, `upstream`, is never read: a node-proxy search calls the
// backend), the path checked first (pathOK).
func restBuild(build func(context.Context, ShadowRequest) (*http.Request, error), pathOK func(string) bool) func(context.Context, ShadowRequest) (*http.Request, error) {
	return func(ctx context.Context, req ShadowRequest) (*http.Request, error) {
		if !pathOK(req.Path) {
			return nil, errNodeProxyPath
		}
		return build(ctx, ShadowRequest{Input: req.Input, Path: req.Path, Headers: req.Headers})
	}
}

// writeNodeProxyV1 writes a REST model or images answer as the public route does (writeV1Models, a
// 304 when the request's conditional headers name its ETag).
func writeNodeProxyV1(w http.ResponseWriter, r *http.Request, c *computed) {
	writeV1Models(w, c, notModified(r, c))
}

// nodeProxyV1Fixed writes a REST route's fixed answer when its public route answers it (v1FixedAnswer).
func nodeProxyV1Fixed(s *Server, w http.ResponseWriter, r *http.Request, endpoint string, err error) (nodeanswer.Answer, bool) {
	a, ok := s.v1FixedAnswer(r, endpoint, err)
	if ok {
		writeV1Fixed(w, r, a)
	}
	return a, ok
}

// nodeProxyHandler is the handler of one node-proxy endpoint.
func (s *Server) nodeProxyHandler(rt nodeProxyRoute) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		budget := s.serveBudget(rt.endpoint)
		// The internal listener's write deadline is InternalWriteTimeout; a node-proxy answer may be
		// computed under NodeParityBudget, so this request's own deadline covers its budget. A writer
		// without a deadline (a test recorder) has nothing to move.
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(max(InternalWriteTimeout, budget+nodeProxyWriteAllowance)))
		fn := rt.compute(s)
		route := internalServeRoute{
			endpoint: rt.endpoint,
			mode:     ModeNodeProxy,
			maxBody:  maxNodeProxyBody,
			build: func(ctx context.Context, req ShadowRequest) (*http.Request, error) {
				return rt.build(withNodeProxied(ctx), req)
			},
			compute: func(r *http.Request) (*computed, error) {
				if rt.prepare != nil {
					r = rt.prepare(s, r)
				}
				return s.computeInSlot(r, rt.endpoint, ModeNodeProxy, budget, fn)
			},
			write: writeInternalTRPC,
		}
		if rt.rest {
			route.write = func(w http.ResponseWriter, r *http.Request, c *computed) {
				rt.write(&nodeProxyAnswerWriter{w: w}, r, c)
			}
			if rt.fixed != nil {
				route.fixed = func(w http.ResponseWriter, r *http.Request, err error) (nodeanswer.Answer, bool) {
					return rt.fixed(s, &nodeProxyAnswerWriter{w: w}, r, rt.endpoint, err)
				}
			}
		}
		s.internalServe(w, r, route)
	}
}

// nodeProxyAnswerWriter carries a REST answer on a node-proxy 200 (see the file comment): the headers
// the public route's writer sets are written as they are, their names listed in
// NodeProxyAnswerHeadersHeader (sorted, canonical), its status in NodeProxyAnswerStatusHeader, and the
// body as it is. Content-Length (transport) and X-Feed-Go-Served (this response's own) are not listed.
type nodeProxyAnswerWriter struct {
	w     http.ResponseWriter
	wrote bool
}

func (a *nodeProxyAnswerWriter) Header() http.Header { return a.w.Header() }

func (a *nodeProxyAnswerWriter) WriteHeader(status int) {
	if a.wrote {
		return
	}
	a.wrote = true
	h := a.w.Header()
	names := make([]string, 0, len(h))
	for name := range h {
		switch http.CanonicalHeaderKey(name) {
		case "Content-Length", ServedByHeader, NodeProxyAnswerStatusHeader, NodeProxyAnswerHeadersHeader, HandbackReasonHeader:
			continue
		}
		names = append(names, http.CanonicalHeaderKey(name))
	}
	slices.Sort(names)
	h.Set(NodeProxyAnswerHeadersHeader, strings.Join(names, ", "))
	h.Set(NodeProxyAnswerStatusHeader, strconv.Itoa(status))
	h.Set(ServedByHeader, ServedByGo)
	a.w.WriteHeader(http.StatusOK)
}

func (a *nodeProxyAnswerWriter) Write(b []byte) (int, error) {
	if !a.wrote {
		a.WriteHeader(http.StatusOK)
	}
	return a.w.Write(b)
}
