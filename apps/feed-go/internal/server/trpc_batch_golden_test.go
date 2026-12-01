package server

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
)

// This file uses only what exists before FEED_GO_TRPC_SERVE_SINGLE_BATCH, so it also compiles at the
// commit before it: there the switch cannot be set (setBoolField reports false), the batch is handed
// back, and TestSingleBatchGoldenAnswered is red by behaviour rather than by a compile error.

// setBoolField sets the bool field name of s by reflection, reporting whether s has one.
func setBoolField(s *Server, name string, on bool) bool {
	f := reflect.ValueOf(s).Elem().FieldByName(name)
	if !f.IsValid() || f.Kind() != reflect.Bool || !f.CanSet() {
		return false
	}
	f.SetBool(on)
	return true
}

// goldenBatchRequest is a model-getall fixture's request on the public route as a batch of one call
// (method GET: the inputs object in the query; POST: in a JSON body), or unbatched (batch false), from
// the fixture's host with that host as its Origin, with the fixture's headers (its session cookie).
func goldenBatchRequest(env *goldenEnv, fx *goldenFixture, method string, batch bool) *http.Request {
	inputs := `{"0":` + fx.Request.Input + `}`
	target := "/api/trpc/model.getAll?input=" + url.QueryEscape(fx.Request.Input)
	var body *strings.Reader
	switch {
	case !batch:
	case method == http.MethodPost:
		target = "/api/trpc/model.getAll?batch=1"
		body = strings.NewReader(inputs)
	default:
		target = "/api/trpc/model.getAll?batch=1&input=" + url.QueryEscape(inputs)
	}
	var r *http.Request
	if body != nil {
		r = httptest.NewRequestWithContext(context.Background(), method, target, body)
		r.Header.Set("Content-Type", "application/json")
	} else {
		r = httptest.NewRequestWithContext(context.Background(), method, target, nil)
	}
	for k, v := range env.headers {
		if k == "host" {
			r.Host = v
			continue
		}
		r.Header.Set(k, v)
	}
	r.Header.Set("Origin", "https://"+r.Host)
	return r
}

// With FEED_GO_TRPC_SERVE_SINGLE_BATCH on, a model-getall fixture's request sent as a batch of one call
// is computed by the real computation (the fixture's caches and Postgres, the session resolved from its
// cookie) and answered as the app answers a batch: status 200, Content-Type application/json, Vary,
// the private Cache-Control even signed out (createContext: `!req.query?.batch`), and the body the
// batch envelope `[{"result":{"data":` … `}}]` around a page equal to the app's own answer (the
// fixture's envelope). The page bytes are the unbatched answer's (whose Cache-Control is the public one
// signed out). Nothing is handed back. Red before the switch: the batch was handed back.
func TestSingleBatchGoldenAnswered(t *testing.T) {
	for _, c := range []struct {
		fixture, method string
	}{
		{"highest-rated-signed-out.json", http.MethodGet},
		{"followed-signed-in.json", http.MethodGet},
		{"highest-rated-signed-out.json", http.MethodPost},
	} {
		name := c.method + " " + c.fixture
		fx := goldenLoad(t, filepath.Join(goldenDir, "model-getall", c.fixture))
		env := goldenSetupModels(t, fx)
		s := env.server
		up := &proxyRecorder{}
		s.Metrics, s.Log, s.Fallback, s.ServeModelGetAll = NewMetrics(prometheus.NewRegistry()), quietLog(), up, true
		s.AllowedOrigins = map[string]bool{env.headers["host"]: true}
		if !setBoolField(s, "TRPCServeSingleBatch", true) {
			t.Log("Server has no TRPCServeSingleBatch field: the switch is not set")
		}

		w := httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, goldenBatchRequest(env, fx, c.method, true))
		if w.Code != http.StatusOK || up.calls != 0 {
			t.Errorf("%s: code=%d proxied=%d, want 200 answered here", name, w.Code, up.calls)
			continue
		}
		want := map[string]string{"content-type": "application/json", "cache-control": privateCC, "vary": "trpc-accept, accept"}
		if got := responseHeaders(w.Header()); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: headers %v, want %v", name, got, want)
		}
		body := w.Body.Bytes()
		const head, tail = `[{"result":{"data":`, `}}]`
		if !bytes.HasPrefix(body, []byte(head)) || !bytes.HasSuffix(body, []byte(tail)) {
			t.Errorf("%s: body %.80q… is not one batch result", name, body)
			continue
		}
		page := body[len(head) : len(body)-len(tail)]
		rep, err := shadow.Compare(page, fx.Expect.Envelope)
		if err != nil {
			t.Fatalf("%s: compare: %v", name, err)
		}
		goldenReport(t, rep, page)

		// The same request unbatched, on a fresh environment: the same page bytes.
		uenv := goldenSetupModels(t, fx)
		us := uenv.server
		us.Metrics, us.Log, us.Fallback, us.ServeModelGetAll = NewMetrics(prometheus.NewRegistry()), quietLog(), &proxyRecorder{}, true
		us.AllowedOrigins = map[string]bool{uenv.headers["host"]: true}
		uw := httptest.NewRecorder()
		us.ServeModelGetAllHTTP(uw, goldenBatchRequest(uenv, fx, http.MethodGet, false))
		if want := `{"result":{"data":` + string(page) + `}}`; uw.Code != http.StatusOK || uw.Body.String() != want {
			t.Errorf("%s: the unbatched answer (code %d) does not carry the batch's page bytes", name, uw.Code)
		}
		wantCC := privateCC
		if fx.Request.Session == nil {
			wantCC = "public, max-age=60, s-maxage=60, stale-while-revalidate=30"
		}
		if got := uw.Header().Get("Cache-Control"); got != wantCC {
			t.Errorf("%s: unbatched Cache-Control %q, want %q", name, got, wantCC)
		}
	}
}
