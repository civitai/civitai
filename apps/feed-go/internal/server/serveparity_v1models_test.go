package server

import (
	"net/http"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

// The serve-side parity sampler's helpers for the public /api/v1 routes (DESIGN.md §7.2): a sampled
// answer this service served is replayed to the /api/v1 Node app (V1Upstream, never the tRPC
// Upstream). Neither public model route is replayed any more: the Node implementation of each is
// deleted (DESIGN.md §20.6 the list, §20.7 `[id]`; modellist_node_deleted_test.go,
// v1modelsid_node_deleted_test.go). The model-versions route's replays use the same upstream
// (v1modelversions_test.go).

// v1ParitySrv is serveV1Server with the sampler on at rate 1: a model route's replay goes to v1, the
// /api/v1 Node app; trpc is the tRPC Node app, which no model-route replay may reach.
func v1ParitySrv(t *testing.T, reg *prometheus.Registry, v1 http.Handler) (s *Server, trpcNode *nodeStub) {
	t.Helper()
	s, _, _ = serveV1Server(t, reg, true)
	trpcNode = nodeAnswering(servedPayload)
	s.Parity = &ServeParity{Rate: 1, Upstream: trpcNode, V1Upstream: v1, Queue: make(chan struct{}, 4),
		Timeout: 2 * time.Second, Random: func() float64 { return 0 }}
	return s, trpcNode
}

// restAnswer is the Node app's answer to a model route: status, body, and the response headers the
// public route writes for that body (literals: TestServeV1ModelsOnServesTheList and
// TestServeV1ModelsOnServesOneModel pin the same values on Go's side).
func restAnswer(status int, body, cacheControl, etag string) *nodeStub {
	return &nodeStub{status: status, body: body, respHdr: map[string]string{
		"X-Frame-Options":              "DENY",
		"Vary":                         "Authorization",
		"Access-Control-Allow-Origin":  "*",
		"Access-Control-Allow-Headers": "Authorization, Content-Type, *",
		"Access-Control-Allow-Methods": "GET",
		"Cache-Control":                cacheControl,
		"Etag":                         etag,
		"Content-Type":                 "application/json; charset=utf-8",
	}}
}

const (
	v1PublicCC = "public, s-maxage=300, stale-while-revalidate=150"
	v1DetailCC = "private, no-store"
)

func v1ParityOutcome(t *testing.T, reg *prometheus.Registry, endpoint, outcome string) float64 {
	t.Helper()
	v, _ := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": endpoint, "outcome": outcome})
	return v
}

func v1ParityTotal(t *testing.T, reg *prometheus.Registry, endpoint string) float64 {
	t.Helper()
	sum := 0.0
	for _, o := range ServeParityOutcomes {
		sum += v1ParityOutcome(t, reg, endpoint, o)
	}
	return sum
}

// parityReplaysQueryToken's set, as a literal ledger: an `[id]` answer of class api-key (the credential
// decided) to a request with a non-empty `token` query value and no Authorization line. An
// Authorization line of any value, an empty one included, no non-empty token, another class or no
// request is no replay; the list and images routes keep their own rules. (The function is unreached
// now that neither model route is in ParityEndpoints, v1modelsid_node_deleted_test.go and
// modellist_node_deleted_test.go; kept, with this ledger, as parityReplaysCredential is.)
func TestParityReplaysCredentialOnIDQueryToken(t *testing.T) {
	if V1ViewerAPIKey != "api-key" {
		t.Fatalf("V1ViewerAPIKey = %q", V1ViewerAPIKey)
	}
	req := func(target string, auth ...string) *http.Request {
		r := v1Request(target, nil)
		for _, a := range auth {
			r.Header.Add("Authorization", a)
		}
		return r
	}
	for _, c := range []struct {
		name     string
		endpoint string
		r        *http.Request
		class    string
		want     bool
	}{
		{"?token=", EndpointV1ModelsID, req("/api/v1/models/42?token=k"), V1ViewerAPIKey, true},
		{"empty then a ?token=", EndpointV1ModelsID, req("/api/v1/models/42?token=&token=k"), V1ViewerAPIKey, true},
		{"Bearer and a ?token=", EndpointV1ModelsID, req("/api/v1/models/42?token=k", "Bearer k"), V1ViewerAPIKey, false},
		{"empty Authorization and a ?token=", EndpointV1ModelsID, req("/api/v1/models/42?token=k", ""), V1ViewerAPIKey, false},
		{"Bearer only", EndpointV1ModelsID, req("/api/v1/models/42", "Bearer k"), V1ViewerAPIKey, false},
		{"empty ?token=", EndpointV1ModelsID, req("/api/v1/models/42?token="), V1ViewerAPIKey, false},
		{"no credential", EndpointV1ModelsID, req("/api/v1/models/42"), V1ViewerAPIKey, false},
		{"?token=, credential not decided", EndpointV1ModelsID, req("/api/v1/models/42?token=k"), "", false},
		{"?token=, another class", EndpointV1ModelsID, req("/api/v1/models/42?token=k"), V1ModelsViewerAPIKeySignedOut, false},
		{"no request", EndpointV1ModelsID, nil, V1ViewerAPIKey, false},
		{"the list's ?token= api-key", EndpointV1Models, req("/api/v1/models?token=k"), V1ViewerAPIKey, false},
		{"images ?token=", EndpointV1Images, req("/api/v1/images?token=k"), V1ImagesViewerAPIKeyAnon, false},
	} {
		if got := parityReplaysCredential(c.endpoint, c.r, &computed{viewerClass: c.class}); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	if parityReplaysCredential(EndpointV1ModelsID, req("/api/v1/models/42?token=k"), nil) {
		t.Error("a nil answer replays")
	}
}
