package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODELS_ID_ANSWER_ID: `/api/v1/models/{id}` answers a segment its schema refuses with
// the handler's 400, written before the handler's own `private, no-store`, so under PublicEndpoint's
// Cache-Control. Status, Cache-Control, ETag, Vary and body are civitai.com's (2026-12-01, `curl -D -
// /api/v1/models/<segment>`). Off, each is handed back as `v1-models-id`. Red before the change: all
// were handed back.
func TestV1ModelsIDAnswerInvalid(t *testing.T) {
	public := "public, s-maxage=300, stale-while-revalidate=150"
	json := "application/json; charset=utf-8"
	cases := []struct{ seg, etag, body string }{
		{"abc", `"rnq9qz48sw1x"`, `{"error":"✖ Invalid input: expected number, received NaN\n  → at id"}`},
		{"0", `"cdt1590sp41o"`, `{"error":"✖ Too small: expected number to be >0\n  → at id"}`},
		{"1.5", `"z3lhmtqzic1x"`, `{"error":"✖ Invalid input: expected int, received number\n  → at id"}`},
		{"2147483648", `"anpge1e8d61w"`, `{"error":"✖ Too big: expected number to be <=2147483647\n  → at id"}`},
		{"99999999999999999999", `"mqfcbfjwcf3l"`, `{"error":"✖ Too big: expected int to be <=9007199254740991\n  → at id\n✖ Too big: expected number to be <=2147483647\n  → at id"}`},
	}
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1Server(t, reg, true)
		s.computeV1ModelsFn = nil
		s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{Config: v1models.Config{BaseURL: "https://s.example", AnswerID: on}}}
		for _, c := range cases {
			w := httptest.NewRecorder()
			s.ServeV1ModelsIDHTTP(w, methodRequest(http.MethodGet, "/api/v1/models/"+c.seg, nil, nil))
			if on {
				checkAnswer(t, c.seg, w, 400, restHeaders(map[string]string{"cache-control": public, "etag": c.etag, "content-type": json}), c.body)
			}
		}
		n := float64(len(cases))
		if on && (up.count() != 0 || fixedCount(t, reg, EndpointV1ModelsID) != n) {
			t.Errorf("on: proxied=%d fixed=%v, want 0 and %v", up.count(), fixedCount(t, reg, EndpointV1ModelsID), n)
		}
		if !on && (up.count() != len(cases) || routeFallbacks(t, reg, EndpointV1ModelsID, "v1-models-id") != n) {
			t.Errorf("off: proxied=%d, want %d under v1-models-id", up.count(), len(cases))
		}
	}
}

// FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING reaches every reader of the list query: with it on, an `etag`
// whose value holds a lone `%` is read as MixedAuthEndpoint reads it (a non-empty etag:
// `v1-models-etag`) rather than as no etag at all, which would serve a request Node may answer with
// X-Expires. Off, that query is read as before (no etag) and computed (the port then refuses it).
func TestV1ModelsQueryEncodingEtagReader(t *testing.T) {
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, computes := serveV1Server(t, reg, true)
		s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{Config: v1models.Config{BaseURL: "https://s.example", ServeQueryEncoding: on}}}
		s.ServeV1ModelsHTTP(httptest.NewRecorder(), methodRequest(http.MethodGet, "/api/v1/models?etag=%zz", nil, nil))
		if on && (*computes != 0 || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Models, "v1-models-etag") != 1) {
			t.Errorf("on: computes=%d proxied=%d, want 0 and one v1-models-etag fallback", *computes, up.count())
		}
		if !on && *computes != 1 {
			t.Errorf("off: computes=%d, want 1 (no etag read)", *computes)
		}
	}
}
