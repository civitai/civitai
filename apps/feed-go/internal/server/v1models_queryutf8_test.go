package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODELS_SERVE_QUERY_UTF8 reaches the server's own readers of the list query, not only the
// port (v1ListDecoding): with it on, an `etag` whose escaped bytes are not UTF-8 is read as
// MixedAuthEndpoint reads it (U+FFFD, a non-empty etag: `v1-models-etag`). Off (the encoding switch alone), the etag reader cannot read the query (no etag), so the request
// goes on to the compute, which hands it back as before. A wiring guard: it landed with the switch,
// and passes with the decoder stubbed too (it pins that the readers see the switch, not the decoding).
func TestV1ModelsQueryUTF8Readers(t *testing.T) {
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, computes := serveV1Server(t, reg, true)
		s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{Config: v1models.Config{
			BaseURL: "https://s.example", ServeQueryEncoding: true, ServeQueryUTF8: on,
		}}}
		s.ServeV1ModelsHTTP(httptest.NewRecorder(), methodRequest(http.MethodGet, "/api/v1/models?etag=%E2%82", nil, nil))
		if on && (*computes != 0 || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Models, "v1-models-etag") != 1) {
			t.Errorf("on: computes=%d proxied=%d, want 0 and one v1-models-etag fallback", *computes, up.count())
		}
		if !on && (*computes != 1 || routeFallbacks(t, reg, EndpointV1Models, "v1-models-etag") != 0) {
			t.Errorf("off: computes=%d, want 1 (no etag read)", *computes)
		}
		if got := s.v1ListDecoding(); got != (v1models.QueryDecoding{Lenient: true, UTF8: on}) {
			t.Errorf("on=%v: decoding %+v", on, got)
		}
	}
}
