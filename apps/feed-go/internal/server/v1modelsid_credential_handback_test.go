package server

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/prometheus/client_golang/prometheus"
)

// `/api/v1/models/[id]` with its route in FEED_GO_HANDBACK_OFF: the Node app still owns the
// credential decision there (withBlockScope verifies a block token, its approval and scope; the app
// then forwards the anonymous request), so a fallback this service ends in only because of the
// request's credential is handed back to the app, not answered with the hand-back-off 503. Every other
// fallback on the route, the same reasons on any other route, and any request carrying
// NoHandbackHeader (the app's own forward, which carries no credential) still get the 503.

// The credential reasons the `[id]` route can end in, as a literal.
var idCredentialReasonsWant = []string{
	"v1-models-block-token",
	"bearer-token",
	"bearer-multiple-headers",
	"bearer-malformed",
	"bearer-unconfigured",
	"bearer-key-cache-miss",
	"bearer-key-unknown",
	"bearer-key-miss-failed",
	"bearer-key-revoked",
	"bearer-key-expiry",
	"bearer-key-uncacheable",
	"bearer-key-cache-shape",
	"bearer-last-used",
	"bearer-last-used-busy",
}

// A block JWT on a public `[id]` request (FEED_GO_V1_BEARER_AUTH on): the route ends in
// `v1-models-block-token`, and with the route in FEED_GO_HANDBACK_OFF the request is still proxied to
// the Node app, whose withBlockScope decides the token.
func TestHandBackOffStillHandsBackABlockTokenOnModelID(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, computes := serveV1Server(t, reg, true)
	s.Resolver, _ = v1BearerResolver(t)
	s.V1BearerAuth = true
	s.HandBackOff = map[string]bool{EndpointV1ModelsID: true}
	r := v1Request("/api/v1/models/42", map[string]string{"Authorization": "Bearer a.b.c"})
	w := httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, r)
	if n := v1Count(t, reg, EndpointV1ModelsID, "feed_go_fallback_total", map[string]string{"reason": "v1-models-block-token"}); n != 1 {
		t.Fatalf("v1-models-block-token = %v, want 1 (the precondition)", n)
	}
	if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 || w.Header().Get(ServedByHeader) != ServedByNode {
		t.Fatalf("code=%d proxied=%d computes=%d served=%q, want handed back to the Node app (418, 1, 0, node)",
			w.Code, up.count(), *computes, w.Header().Get(ServedByHeader))
	}
	// The same request carrying NoHandbackHeader is the 503: the app's own forward never carries a
	// credential, so a header-carrying request with one is a client's, and gets nothing new.
	r = v1Request("/api/v1/models/42", map[string]string{"Authorization": "Bearer a.b.c", NoHandbackHeader: "1"})
	w = httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable || up.count() != 1 || w.Header().Get(HandbackReasonHeader) != "v1-models-block-token" {
		t.Fatalf("with %s: code=%d proxied=%d reason=%q, want the 503 and no further proxy",
			NoHandbackHeader, w.Code, up.count(), w.Header().Get(HandbackReasonHeader))
	}
}

// Each credential reason on `[id]` is handed back with the route in FEED_GO_HANDBACK_OFF; with
// NoHandbackHeader it is the 503. Controls: a reason that is not a credential's on `[id]`, and the same
// credential reasons on another route, are the 503.
func TestHandBackOffHandsBackModelIDCredentialReasons(t *testing.T) {
	id := handBackCase{http.MethodGet, V1ModelsPath + "/42", EndpointV1ModelsID, "", false}
	for _, reason := range idCredentialReasonsWant {
		reg := prometheus.NewRegistry()
		s, up := handBackServer(reg)
		s.HandBackOff = map[string]bool{EndpointV1ModelsID: true, EndpointV1Images: true}
		w := httptest.NewRecorder()
		s.handBack(s.V1Fallback, w, handBackRequest(id, nil), EndpointV1ModelsID, fallback.New(reason))
		if w.Code != http.StatusTeapot || up.n.Load() != 1 {
			t.Errorf("%s on [id]: code %d proxied %d, want handed back (418, 1)", reason, w.Code, up.n.Load())
		}
		c := id
		c.reason = reason
		w = httptest.NewRecorder()
		s.handBack(s.V1Fallback, w, handBackRequest(id, map[string]string{NoHandbackHeader: "1"}), EndpointV1ModelsID, fallback.New(reason))
		checkHandBackOff503(t, reason+" with "+NoHandbackHeader, c, w, up.n.Load()-1)
		// Scope control: the same reason on another route in FEED_GO_HANDBACK_OFF is the 503.
		img := handBackCase{http.MethodGet, V1ImagesPath + "?limit=2", EndpointV1Images, reason, false}
		w = httptest.NewRecorder()
		s.handBack(s.V1ImagesFallback, w, handBackRequest(img, nil), EndpointV1Images, fallback.New(reason))
		checkHandBackOff503(t, reason+" on v1-images", img, w, up.n.Load()-1)
	}
	// Control: a fallback on `[id]` that is not a credential's is the 503.
	for _, reason := range []string{"v1-models-off", "v1-models-not-found", "v1-models-origin-list", "v1-models-id"} {
		reg := prometheus.NewRegistry()
		s, up := handBackServer(reg)
		s.HandBackOff = map[string]bool{EndpointV1ModelsID: true}
		c := id
		c.reason = reason
		w := httptest.NewRecorder()
		s.handBack(s.V1Fallback, w, handBackRequest(c, nil), EndpointV1ModelsID, fallback.New(reason))
		checkHandBackOff503(t, reason+" on [id]", c, w, up.n.Load())
	}
}

// The reason set, as a literal: only `[id]`, exactly these reasons.
func TestNodeOwnedReasonsLedger(t *testing.T) {
	if len(nodeOwnedReasons) != 1 || !slices.Equal(nodeOwnedReasons[EndpointV1ModelsID], idCredentialReasonsWant) {
		t.Fatalf("nodeOwnedReasons = %v, want only %s: %v", nodeOwnedReasons, EndpointV1ModelsID, idCredentialReasonsWant)
	}
}
