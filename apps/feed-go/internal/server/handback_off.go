package server

// Hand-back off (DESIGN.md §20): once a public route's Node implementation is deleted, a request this
// service does not answer there has nowhere to go. Handing it back would reach the Node app's thin
// forwarder, which sends it here again: a loop. So, for a route named in FEED_GO_HANDBACK_OFF
// (Server.HandBackOff), or for one request carrying NoHandbackHeader (the forwarder's own requests),
// handBack writes an explicit 503 instead of proxying: the tRPC error envelope on a tRPC route, a JSON
// body on a REST one, with X-Feed-Go-Served: go and the fallback reason in X-Feed-Go-Handback-Reason.
// Never a 404, never proxied.
//
// The fallback is counted exactly as before (serveFallback runs first, unchanged), so the hand-back
// share the deletion clock reads is continuous across the switch. A request whose client has gone
// (`canceled`) is written nothing, as before: serveFallback stops it before handBack.

import (
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// NoHandbackHeader marks one request as never to be handed back (any non-empty value): the Node app's
// thin forwarder sends it on every request it forwards here, so a request it forwarded is never sent
// back to it. A client sending it itself can only turn its own request's hand-back into this
// service's 503: it decides nothing else. The fallback proxy never forwards it (fallbackProxy).
const NoHandbackHeader = "X-Feed-Go-No-Handback"

// HandBackOffMessage is the message of the 503 a hand-back-off request is answered with, on the tRPC
// error envelope and the REST JSON body alike.
const HandBackOffMessage = "This service is temporarily unavailable — please retry."

// handBackOffBody is the REST 503 body: `{"error": HandBackOffMessage}`, as the app's other 503s.
var handBackOffBody = []byte(`{"error":` + strconv.Quote(HandBackOffMessage) + `}`)

// trpcProcedures are the tRPC procedure of each tRPC endpoint (the error envelope's path); an endpoint
// absent here is a REST one.
var trpcProcedures = map[string]string{
	EndpointAsPosts:     Procedure,
	EndpointModelGetAll: ProcedureModelGetAll,
	EndpointInfinite:    ProcedureInfinite,
}

// handBackOff reports whether a request on endpoint that this service does not answer is answered with
// the 503 instead of handed back: its route is in HandBackOff, or it carries NoHandbackHeader.
func (s *Server) handBackOff(r *http.Request, endpoint string) bool {
	return s.HandBackOff[endpoint] || r.Header.Get(NoHandbackHeader) != ""
}

// writeHandBackOff writes the hand-back-off 503 for endpoint, reason being the fallback reason
// (HandbackReasonError for a compute error):
//
//   - tRPC: the tRPC error envelope of SERVICE_UNAVAILABLE as the route writes an error for one
//     unbatched query (trpc.WriteAppError, in the request's write format), after the next.config.mjs
//     headers, as writeFeedUnavailable writes its 503;
//   - REST: `{"error": HandBackOffMessage}` under the JSON Content-Type, with the next.config.mjs
//     headers, `Access-Control-Allow-Origin: *` (every REST route answers any origin), `no-store` and
//     `Retry-After: 2`.
//
// Both carry X-Feed-Go-Served: go (this service wrote it) and the reason in HandbackReasonHeader.
func writeHandBackOff(w http.ResponseWriter, r *http.Request, endpoint, reason string) {
	h := w.Header()
	for _, x := range v1models.ConfigHeaders() {
		h.Set(x.Name, x.Value)
	}
	h.Set(ServedByHeader, ServedByGo)
	h.Set(HandbackReasonHeader, reason)
	if procedure, ok := trpcProcedures[endpoint]; ok {
		e := trpc.Error{Code: "SERVICE_UNAVAILABLE", HTTPStatus: http.StatusServiceUnavailable, Message: HandBackOffMessage}
		trpc.WriteAppError(w, procedure, &e, trpc.DevalueWrite(r.Context(), nil))
		return
	}
	h.Set("Content-Type", v1models.JSONContentType)
	h.Set("Content-Length", strconv.Itoa(len(handBackOffBody)))
	h.Set("Cache-Control", "no-store")
	h.Set("Retry-After", "2")
	h.Set("Access-Control-Allow-Origin", "*")
	w.WriteHeader(http.StatusServiceUnavailable)
	_, _ = w.Write(handBackOffBody) //nolint:gosec // G705: a constant JSON body, not reflected input
}

// HandBackOffFallbackEnv is, for each public route's endpoint label, the env var of the fallback upstream
// whose presence mounts that route (publicRoutes): a REST route is not mounted at all without it, and a
// tRPC route without FEED_GO_FALLBACK_URL answers its own INTERNAL_SERVER_ERROR before handBack. So a
// hand-back-off route still needs it set; it is never dialled once the route is listed.
var HandBackOffFallbackEnv = map[string]string{
	EndpointAsPosts:     "FEED_GO_FALLBACK_URL",
	EndpointModelGetAll: "FEED_GO_FALLBACK_URL",
	EndpointInfinite:    "FEED_GO_FALLBACK_URL",
	EndpointV1Models:    "FEED_GO_V1_FALLBACK_URL",
	EndpointV1ModelsID:  "FEED_GO_V1_FALLBACK_URL",
	EndpointV1Images:    "FEED_GO_V1_IMAGES_FALLBACK_URL",
	EndpointSearch:      "FEED_GO_SEARCH_FALLBACK_URL",
}

// CheckHandBackOff refuses a FEED_GO_HANDBACK_OFF naming anything but a public route's endpoint label
// (ServedEndpoints), since a typo would otherwise leave that route handing back silently, and one naming
// a route whose fallback URL is unset (fallbackSet reports whether an env var in
// HandBackOffFallbackEnv is set), since that route is then unmounted (the mux's 404) or answers its
// own INTERNAL_SERVER_ERROR, never the hand-back-off 503.
func CheckHandBackOff(set map[string]bool, fallbackSet func(env string) bool) error {
	labels := make([]string, 0, len(set))
	for e := range set {
		labels = append(labels, e)
	}
	sort.Strings(labels)
	var unknown, unmounted []string
	for _, e := range labels {
		env, ok := HandBackOffFallbackEnv[e]
		switch {
		case !ok || !slices.Contains(ServedEndpoints, e):
			unknown = append(unknown, e)
		case !fallbackSet(env):
			unmounted = append(unmounted, e+" needs "+env)
		}
	}
	if len(unknown) > 0 {
		return fmt.Errorf("FEED_GO_HANDBACK_OFF names %s, not among the public routes %s",
			strings.Join(unknown, ","), strings.Join(ServedEndpoints, ","))
	}
	if len(unmounted) > 0 {
		return fmt.Errorf("FEED_GO_HANDBACK_OFF: keep each listed route's fallback URL set (it decides the route is mounted; it is never dialled once listed): %s",
			strings.Join(unmounted, "; "))
	}
	return nil
}
