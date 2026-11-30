package server

// The SSR serve endpoint (DESIGN.md §14.12): a page's getServerSideProps in the Node app asks this
// service for the `image.getInfinite` page it would otherwise compute in-process
// (`ssg.image.getInfinite.prefetchInfinite`), and seeds its dehydrated state with the answer.
//
// It is the shadow sample's request, answered rather than compared: the same body shape the Node
// sampler posts (the raw `input` and the forwarded headers: the session cookies only, host, region,
// the verified-crawler header the app decided), rebuilt into the same synthetic request
// (SyntheticInfiniteRequest), and computed by the same compute the public route runs
// (computeInfinite, with every image.getInfinite port switch). What it does not run is the public
// route's browser policy: the origin check, the region block and the crawler user-agent hand-back
// belong to the app's /api/trpc route, which a page's in-process call never passes through either.
//
// The answer is never a hand-back proxied to the Node app: a request this service does not answer is
// told so (ServedByNode and the fallback reason) and the caller runs its own resolver, so a failure
// here costs the caller one round trip and never a second computation in another pool.

import (
	"context"
	"net/http"
)

// SSRServePathPrefix is the internal route of the SSR serve endpoint: `<prefix><procedure>`.
const SSRServePathPrefix = "/internal/serve/"

// ModeSSR is the `mode` label of an SSR serve request on feed_go_requests_total,
// feed_go_fallback_total, feed_go_request_duration_seconds and feed_go_errors_total.
const ModeSSR = "ssr"

// maxSSRServeBody bounds an SSR serve body: an input and a few headers, never a response.
const maxSSRServeBody = 1 << 20

// SSRServeInfiniteHandler is `POST /internal/serve/image.getInfinite`. A served answer is a 200
// carrying ServedByGo and the superjson envelope (`{json, meta}`) of the procedure's result, as the
// shadow comparison computes it (writeInternalTRPC); anything else this service does not answer (a
// fallback, a compute error, a full pod) is a 204 carrying ServedByNode and the fallback reason in
// HandbackReasonHeader (HandbackReasonError for a compute error). A malformed body is a 400, any
// method but POST a 405. Nothing is proxied. The body is internalServe's (internal_serve.go), shared
// with the node-proxy endpoints.
func (s *Server) SSRServeInfiniteHandler(w http.ResponseWriter, r *http.Request) {
	s.internalServe(w, r, internalServeRoute{
		endpoint: EndpointInfinite,
		mode:     ModeSSR,
		maxBody:  maxSSRServeBody,
		// The shadow sample's `input` and `headers` alone: any other field is ignored.
		build: func(ctx context.Context, req ShadowRequest) (*http.Request, error) {
			return SyntheticInfiniteRequest(ctx, ShadowRequest{Input: req.Input, Headers: req.Headers})
		},
		compute: s.ssrCompute,
		write:   writeInternalTRPC,
	})
}

// ssrCompute is the answer to one SSR serve request, or why there is none: the shadow sample's
// synthetic request (SyntheticInfiniteRequest: its credential the sampler's placeholder, so an API
// credential stays the `bearer-token` fallback; its verified-crawler header the app's own decision)
// computed by computeInfinite inside a serve slot under the request budget. The slot is the public
// routes' (MaxInFlight): this endpoint reads the same replica pool, so a full pod is the `bulkhead`
// fallback here too. r carries the caller's request context: when it gives up, the compute is the
// `canceled` fallback.
func (s *Server) ssrCompute(r *http.Request) (*computed, error) {
	// The request budget, never NodeParityBudget: the caller bounds its own wait well below it, and a
	// computation it stopped waiting for is cancelled with its request.
	return s.computeInSlot(r, EndpointInfinite, ModeSSR, s.budget(), s.infiniteCompute())
}
