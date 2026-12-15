package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// placement.getRemixGalleryVisibility has no Node shadow, so the serve-side parity sampler is the only
// comparison of what it serves. These pin that its served answers are replayed to the tRPC fallback
// upstream and compared, and that a replay Node answers with its NOT_FOUND (the router's host check
// refusing a host Go served) is its own mismatch, `node_not_found`, not `upstream_status`. Outcome and
// result names are the literals DESIGN.md §7.2 documents.

// visibilityAnswer is a served visibility answer's superjson envelope (a few of its members).
const visibilityAnswer = `{"json":{"open":true,"hasEntries":false,"render":true,"price":100,"ownerId":610}}`

// nodeNotFoundBody is how the Node app writes one unbatched query's NOT_FOUND to a replay (superjson).
const nodeNotFoundBody = `{"error":{"json":{"message":"Could not find entity","code":-32004,"data":{"code":"NOT_FOUND","httpStatus":404,"path":"placement.getRemixGalleryVisibility"}}}}`

// visibilityParity serves one visibility request through the public route with the sampler at rate 1,
// against node, and returns the registry once the replay has finished.
func visibilityParity(t *testing.T, node http.Handler, setup func(*Server)) *prometheus.Registry {
	t.Helper()
	reg := prometheus.NewRegistry()
	fn := func(context.Context, *http.Request) (*computed, error) {
		return &computed{payload: []byte(visibilityAnswer)}, nil
	}
	s, fb := paritySrv(reg, fn, node)
	s.ServeRemixVisibility = true
	s.computeRemixVisibilityFn = fn
	if setup != nil {
		setup(s)
	}
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureRemixVisibility+"?input=%7B%22json%22%3A%7B%22imageId%22%3A5100%7D%7D", nil)
	r.Header.Set("Origin", "https://site.example")
	w := httptest.NewRecorder()
	s.ServeRemixVisibilityHTTP(w, r)
	s.shadows.Wait()
	if w.Code != http.StatusOK || w.Body.String() != `{"result":{"data":`+visibilityAnswer+`}}` || fb.calls != 0 {
		t.Fatalf("served code=%d body=%q proxied=%d, want Go's answer", w.Code, w.Body.String(), fb.calls)
	}
	return reg
}

func TestServeParityRemixVisibilityComparesServedAnswers(t *testing.T) {
	for _, tc := range []struct {
		name, nodeEnv, result string
	}{
		{"the same answer", visibilityAnswer, "match"},
		{"another price", `{"json":{"open":true,"hasEntries":false,"render":true,"price":200,"ownerId":610}}`, "fields"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			node := nodeAnswering(tc.nodeEnv)
			reg := visibilityParity(t, node, nil)
			if n := node.callCount(); n != 1 {
				t.Fatalf("replays = %d, want 1", n)
			}
			if got := node.urls[0]; got != "/api/trpc/"+ProcedureRemixVisibility+"?input=%7B%22json%22%3A%7B%22imageId%22%3A5100%7D%7D" {
				t.Fatalf("replay url %q", got)
			}
			if v := parityOutcome(t, reg, EndpointRemixVisibility, "compared"); v != 1 {
				t.Fatalf("serve_parity{remix-gallery-visibility,compared} = %v, want 1", v)
			}
			if v := compareCount(t, reg, EndpointRemixVisibility, tc.result, SourceServeParity); v != 1 {
				t.Fatalf("compare{%s,serve-parity} = %v, want 1", tc.result, v)
			}
		})
	}
}

// Node refusing the host (its router's host check: NOT_FOUND) where Go served it: node_not_found, as
// an outcome and as a comparison result, and nothing else.
func TestServeParityRemixVisibilityNodeNotFound(t *testing.T) {
	node := &nodeStub{status: http.StatusNotFound, body: nodeNotFoundBody}
	reg := visibilityParity(t, node, nil)
	if n := node.callCount(); n != 1 {
		t.Fatalf("replays = %d, want 1", n)
	}
	if v := parityOutcome(t, reg, EndpointRemixVisibility, "node_not_found"); v != 1 {
		t.Fatalf("serve_parity{node_not_found} = %v, want 1", v)
	}
	for _, o := range []string{"upstream_status", "compared", "bad_body"} {
		if v := parityOutcome(t, reg, EndpointRemixVisibility, o); v != 0 {
			t.Fatalf("serve_parity{%s} = %v, want 0", o, v)
		}
	}
	if v := compareCount(t, reg, EndpointRemixVisibility, "node_not_found", SourceServeParity); v != 1 {
		t.Fatalf("compare{node_not_found,serve-parity} = %v, want 1", v)
	}
	if v := compareCount(t, reg, EndpointRemixVisibility, "match", SourceServeParity); v != 0 {
		t.Fatalf("compare{match,serve-parity} = %v, want 0", v)
	}
}

// A 404 that is not a tRPC NOT_FOUND (a proxy's page, another code) stays upstream_status.
func TestServeParityRemixVisibilityOther404(t *testing.T) {
	for _, body := range []string{`<html>not here</html>`, `{"error":{"json":{"data":{"code":"BAD_REQUEST"}}}}`} {
		node := &nodeStub{status: http.StatusNotFound, body: body}
		reg := visibilityParity(t, node, nil)
		if v := parityOutcome(t, reg, EndpointRemixVisibility, "upstream_status"); v != 1 {
			t.Fatalf("%s: serve_parity{upstream_status} = %v, want 1", body, v)
		}
		if v := parityOutcome(t, reg, EndpointRemixVisibility, "node_not_found"); v != 0 {
			t.Fatalf("%s: serve_parity{node_not_found} = %v, want 0", body, v)
		}
	}
}

// The sampler's budget holds for this route too: a pod near its serve cap skips the replay.
func TestServeParityRemixVisibilityBulkheadSkip(t *testing.T) {
	node := nodeAnswering(visibilityAnswer)
	reg := visibilityParity(t, node, func(s *Server) { s.MaxInFlight = 24; s.inFlight.Store(18) })
	if n := node.callCount(); n != 0 {
		t.Fatalf("replays = %d, want 0", n)
	}
	if v := parityOutcome(t, reg, EndpointRemixVisibility, "skipped_bulkhead"); v != 1 {
		t.Fatalf("serve_parity{skipped_bulkhead} = %v, want 1", v)
	}
}

// The series the ramp reads exist at 0 before any replay: node_not_found and the results a visibility
// replay can count, and not the item-list results it cannot.
func TestServeParityRemixVisibilitySeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, o := range []string{"compared", "node_not_found", "upstream_status", "skipped_bulkhead", "dropped_queue"} {
		if _, ok := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointRemixVisibility, "outcome": o}); !ok {
			t.Errorf("feed_go_serve_parity_total{remix-gallery-visibility,%s} not seeded", o)
		}
	}
	for _, r := range []string{"match", "fields", "bad_request", "node_not_found"} {
		if _, ok := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointRemixVisibility, "result": r, SourceLabel: SourceServeParity}); !ok {
			t.Errorf("compare{remix-gallery-visibility,%s,serve-parity} not seeded", r)
		}
	}
	for _, r := range []string{"order", "membership", "match_empty", "match_cached"} {
		if _, ok := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointRemixVisibility, "result": r, SourceLabel: SourceServeParity}); ok {
			t.Errorf("compare{remix-gallery-visibility,%s,serve-parity} seeded, but a visibility replay cannot count it", r)
		}
	}
	// No other replayed route counts node_not_found: their 404s stay upstream_status.
	for _, e := range []string{EndpointInfinite, EndpointV1Models, EndpointV1ModelVersions, EndpointV1Images} {
		if _, ok := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": e, "outcome": "node_not_found"}); ok {
			t.Errorf("feed_go_serve_parity_total{%s,node_not_found} seeded", e)
		}
	}
}

// Another route's NOT_FOUND to a replay stays upstream_status (node_not_found is the visibility
// route's). An invariant guard of the scope, not regression coverage: it passed before the change too.
func TestServeParityNodeNotFoundOnlyOnRemixVisibility(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _ := paritySrv(reg, served(nil), &nodeStub{status: http.StatusNotFound, body: nodeNotFoundBody})
	w := httptest.NewRecorder()
	// image.getInfinite, not the gallery: as-posts is no longer replayed (its Node implementation is
	// deleted).
	s.ServeInfiniteHTTP(w, parityRequest())
	s.shadows.Wait()
	if v := parityOutcome(t, reg, EndpointInfinite, "upstream_status"); v != 1 {
		t.Fatalf("serve_parity{infinite,upstream_status} = %v, want 1", v)
	}
	if v := parityOutcome(t, reg, EndpointInfinite, "node_not_found"); v != 0 {
		t.Fatalf("serve_parity{infinite,node_not_found} = %v, want 0", v)
	}
}
