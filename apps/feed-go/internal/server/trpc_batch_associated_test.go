package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// assocBatchTarget is the batch of placement.getSpace and model.getAssociatedResourcesCardData, each
// with its input, as the browser's Go-transport batch link writes it.
func assocBatchTarget() string {
	return "/api/trpc/" + ProcedurePlacementSpace + "," + ProcedureAssociated + "?batch=1&input=" +
		url.QueryEscape(`{"0":`+batchSpaceInput+`,"1":`+assocInput+`}`)
}

// assocBatchDB answers the source model and its (empty) association list, as
// TestAssociatedSignedInGate's: every other statement fails the case.
func assocBatchDB() *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "Model" WHERE "id" = $1`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"poi", "userId"}, []any{false, 1001}), nil
		}},
		{Match: `FROM "ModelAssociations"`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"toModelId", "toArticleId"}), nil
		}},
	}}
}

// assocBatchServer is batchTestServer (placement.getSpace answering its fixture envelope, the batch
// switch on) with the real model.getAssociatedResourcesCardData compute over db and its two switches as
// given.
func assocBatchServer(t *testing.T, db *testkit.DB, serve, signedIn bool) (*Server, *prometheus.Registry, *urlProxy) {
	t.Helper()
	f := loadBatchFixture(t)
	s, reg, up, _ := batchTestServer(true, f.Superjson.Envelopes)
	s.Resolver = &auth.Resolver{}
	s.Associated = &modelfeed.AssocDeps{Deps: &modelfeed.Deps{DB: db}, Promotions: feed.PromotionsOff}
	s.ServeAssociated, s.ServeAssociatedSignedIn = serve, signedIn
	return s, reg, up
}

func withViewer(r *http.Request, user *auth.SessionUser) *http.Request {
	return r.WithContext(auth.WithResolved(r.Context(), user, nil))
}

// A batch call of model.getAssociatedResourcesCardData is its own public route's call: computed by the
// route's compute, marked as the public route's (so the signed-in gate applies to it), on its own path
// with its input as the only query pair, and written as the same call's unbatched answer, framed in the
// batch beside the other call's.
func TestTRPCBatchAssociatedIsItsOwnRoute(t *testing.T) {
	f := loadBatchFixture(t)
	const payload = `{"json":[{"id":5001,"resourceType":"model"}]}`
	var mu sync.Mutex
	var seen []seenCall
	var marked []bool
	s, reg, up, _ := batchTestServer(true, f.Superjson.Envelopes)
	s.ServeAssociated = true
	s.computeAssociatedFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		mu.Lock()
		seen = append(seen, seenCall{r.URL.Path, r.URL.RawQuery})
		m, _ := ctx.Value(assocServeKey{}).(bool)
		marked = append(marked, m)
		mu.Unlock()
		return &computed{payload: []byte(payload)}, nil
	}

	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGet(assocBatchTarget(), nil))
	unbatched := `{"result":{"data":` + payload + `}}`
	want := "[" + f.Superjson.Unbatched[0] + "," + unbatched + "]"
	if w.Code != http.StatusOK || w.Body.String() != want || len(up.got()) != 0 {
		t.Fatalf("batch: %d %s proxied %v; want 200 %s and nothing proxied", w.Code, w.Body.String(), up.got(), want)
	}
	wantSeen := seenCall{"/api/trpc/" + ProcedureAssociated, url.Values{"input": {assocInput}}.Encode()}
	if len(seen) != 1 || seen[0] != wantSeen || !marked[0] {
		t.Fatalf("computed as %+v marked %v; want one call %+v marked as the public route's", seen, marked, wantSeen)
	}
	if n := nodeCount(t, reg, "feed_go_requests_total", map[string]string{EndpointLabel: EndpointAssociated, "mode": "serve", "outcome": "served"}); n != 1 {
		t.Errorf("%s served %v, want 1", EndpointAssociated, n)
	}

	// Parity: the same call on its own route, unbatched, answers the batch's element.
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+ProcedureAssociated+"?input="+url.QueryEscape(assocInput), nil)
	r.Header.Set("Origin", "https://site.example")
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if body, _ := io.ReadAll(w.Body); w.Code != http.StatusOK || string(body) != unbatched || len(seen) != 2 || !marked[1] {
		t.Fatalf("unbatched: %d %s (marked %v); want 200 %s", w.Code, body, marked, unbatched)
	}

	// A batch of one on the route's own path is that batch (countTRPCEntry): a one-element array.
	one := "/api/trpc/" + ProcedureAssociated + "?batch=1&input=" + url.QueryEscape(`{"0":`+assocInput+`}`)
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGet(one, nil))
	if w.Code != http.StatusOK || w.Body.String() != "["+unbatched+"]" || len(up.got()) != 0 || len(seen) != 3 || seen[2] != wantSeen || !marked[2] {
		t.Fatalf("batch of one: %d %s proxied %v computed %+v", w.Code, w.Body.String(), up.got(), seen)
	}
}

// The batch serves model.getAssociatedResourcesCardData under exactly the switches and signed-in gate of
// its own route (the real compute): FEED_GO_SERVE_ASSOCIATED off is the `model-associated-off` hand-back
// of the WHOLE batch, nothing read; a session with FEED_GO_SERVE_ASSOCIATED_SIGNED_IN off is the
// `model-associated-signed-in` hand-back, nothing read; a signed-out call with the base switch, and a
// session with both, are served, each element the same call's unbatched answer.
func TestTRPCBatchAssociatedSwitchesAndGate(t *testing.T) {
	f := loadBatchFixture(t)
	for _, c := range []struct {
		name            string
		serve, signedIn bool
		user            *auth.SessionUser
		reason          string // "" = served
	}{
		{"off, signed out", false, false, nil, "model-associated-off"},
		{"off, session, signed-in switch on", false, true, &auth.SessionUser{ID: 1003}, "model-associated-off"},
		{"base switch only, session", true, false, &auth.SessionUser{ID: 1003}, ReasonAssociatedSignedIn},
		{"base switch only, banned session", true, false, &auth.SessionUser{ID: 1003, Banned: true}, ReasonAssociatedSignedIn},
		{"base switch only, signed out", true, false, nil, ""},
		{"both switches, session", true, true, &auth.SessionUser{ID: 1003}, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			db := assocBatchDB()
			s, reg, up := assocBatchServer(t, db, c.serve, c.signedIn)
			target := assocBatchTarget()
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, withViewer(batchGet(target, nil), c.user))
			if c.reason != "" {
				if w.Code != http.StatusTeapot || len(up.got()) != 1 || up.got()[0] != target {
					t.Fatalf("code %d proxied %v, want 418 and the batch as it came", w.Code, up.got())
				}
				if len(db.Calls) != 0 {
					t.Errorf("a handed-back call read the database: %v", db.Calls)
				}
				if n := partialCallsMetric(t, reg, EndpointAssociated, c.reason); n != 1 {
					t.Errorf("partial call {%s, %s} = %v, want 1", EndpointAssociated, c.reason, n)
				}
				if batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchPartial) != 1 || batchMetric(t, reg, TRPCBatchServed, "") != 0 {
					t.Errorf("batch metrics: partial %v served %v", batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchPartial), batchMetric(t, reg, TRPCBatchServed, ""))
				}
				return
			}
			if w.Code != http.StatusOK || len(up.got()) != 0 {
				t.Fatalf("code %d proxied %v, want served here (reasons %v)", w.Code, up.got(), endpointFallbackReasons(t, reg, EndpointAssociated))
			}
			// The same call unbatched, on a server set up the same way.
			us, _, uup := assocBatchServer(t, assocBatchDB(), c.serve, c.signedIn)
			r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+ProcedureAssociated+"?input="+url.QueryEscape(assocInput), nil)
			r.Header.Set("Origin", "https://site.example")
			uw := httptest.NewRecorder()
			PublicMux(us).ServeHTTP(uw, withViewer(r, c.user))
			if uw.Code != http.StatusOK || len(uup.got()) != 0 {
				t.Fatalf("unbatched: code %d proxied %v", uw.Code, uup.got())
			}
			if want := "[" + f.Superjson.Unbatched[0] + "," + uw.Body.String() + "]"; w.Body.String() != want {
				t.Fatalf("batch %s, want %s", w.Body.String(), want)
			}
		})
	}
}
