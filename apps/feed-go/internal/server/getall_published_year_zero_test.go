package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"regexp"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"go.opentelemetry.io/otel/trace"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// getAllYearZeroBody is the envelope the app writes for model.getAll's 500: getModelsFeed's
// throwDbError over the pg error, which errorFormatter's getClientSafeError replaces with
// GENERIC_SERVER_ERROR_MESSAGE and a fresh 12-hex errorRef (src/server/trpc/client-safe-error.ts),
// carried in the message and as `data.errorRef`, after the default shape's data keys.
var getAllYearZeroBody = regexp.MustCompile(`^\{"error":\{"json":\{"message":"An unexpected error occurred \(ref: ([0-9a-f]{12})\)",` +
	`"code":-32603,"data":\{"code":"INTERNAL_SERVER_ERROR","httpStatus":500,"path":"model\.getAll","errorRef":"([0-9a-f]{12})"\}\}\}\}$`)

// A published range in year 0 is, in the app, Postgres' 22008 on the page query's first bound
// (pgDbRead binds the Date as its toISOString, `0000-…`), a 500 INTERNAL_SERVER_ERROR the app's
// errorFormatter makes client-safe. model.getAll writes it here with the published-range port on (the
// only state the answer is marked in), counted fixed_answer, nothing proxied. Red before the change:
// the request was the `input-published-range` hand-back.
func TestGetAllPublishedBoundRefusedAnswer(t *testing.T) {
	yearZero := nodeanswer.Wrap(fallback.NewfSafe("input-published-range", "bound-refused", "a published bound Postgres refuses as Node binds it"),
		nodeanswer.Answer{Kind: "getall-published-bound-refused", Status: http.StatusInternalServerError,
			TRPCCode: "INTERNAL_SERVER_ERROR", TRPCMessage: `date/time field value out of range: "0000-01-01T00:00:00.000Z"`})
	refs := map[string]bool{}
	for i := range 2 {
		reg := prometheus.NewRegistry()
		up := &proxyRecorder{}
		s := malformedServer(reg, true, up)
		s.Models = &modelfeed.Deps{Config: modelfeed.Config{Ports: modelfeed.Ports{PublishedRange: true}}}
		s.computeModelsFn = func(context.Context, *http.Request) (*computed, error) { return nil, yearZero }
		r := methodRequest(http.MethodGet, getAllTarget(`{"json":{"publishedFrom":"0000-01-01","publishedTo":"0000-01-10"}}`), nil,
			map[string]string{"Origin": "https://site.example"})
		w := httptest.NewRecorder()
		getAllRoute.serve(s, w, r)
		if w.Code != http.StatusInternalServerError || up.calls != 0 {
			t.Fatalf("write %d: code %d proxied %d, want 500 written here (reason %q)", i, w.Code, up.calls, w.Header().Get(HandbackReasonHeader))
		}
		if got := responseHeaders(w.Header()); len(got) != len(fixedTRPCHeaders) {
			t.Errorf("write %d: headers %v, want %v", i, got, fixedTRPCHeaders)
		} else {
			for k, v := range fixedTRPCHeaders {
				if got[k] != v {
					t.Errorf("write %d: header %s = %q, want %q", i, k, got[k], v)
				}
			}
		}
		if w.Header().Get(ServedByHeader) != ServedByGo {
			t.Errorf("write %d: not marked served by go", i)
		}
		m := getAllYearZeroBody.FindStringSubmatch(w.Body.String())
		if m == nil || m[1] != m[2] {
			t.Fatalf("write %d: body %s, want the client-safe 500 with one errorRef", i, w.Body.String())
		}
		refs[m[1]] = true
		if routeCount(t, reg, "feed_go_requests_total", EndpointModelGetAll, "outcome", OutcomeFixedAnswer) != 1 {
			t.Errorf("write %d: not counted fixed_answer", i)
		}
	}
	// Each answer has its own ref, as each of the app's does.
	if len(refs) != 2 {
		t.Errorf("errorRefs %v, want two distinct", refs)
	}
	// Only on model.getAll, and only with the port on.
	s := &Server{Metrics: NewMetrics(prometheus.NewRegistry()), Models: &modelfeed.Deps{}}
	if s.fixedAnswerOn("getall-published-bound-refused") {
		t.Error("answered with the published-range port off")
	}
	s.Models.Config.Ports.PublishedRange = true
	if !s.fixedAnswerOn("getall-published-bound-refused") {
		t.Error("not answered with the published-range port on")
	}
	if s.answerTRPCFixed(context.Background(), trace.SpanFromContext(context.Background()), time.Now(), httptest.NewRecorder(), EndpointInfinite, ProcedureInfinite, false, yearZero) {
		t.Error("written on image.getInfinite")
	}
}
