package server

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// A route the Node app keeps under a public route's prefix (nodeKeptPath: `/api/search/token`,
// `/api/v1/models/com-face`) is handed back to the app with its route in FEED_GO_HANDBACK_OFF, because
// the app still answers it itself. Before the exemption it was the hand-back-off 503, which would have
// broken the browser's search token once site search's Node implementation was deleted.

// tokenTargets are spellings of the token route the app answers (directly, or with Next's trailing
// slash redirect).
var tokenTargets = []string{
	"/api/search/token",
	"/api/search/token/",
	"/api/search/tok%65n",
}

func TestHandBackOffStillHandsBackTheSearchTokenRoute(t *testing.T) {
	for _, serving := range []bool{false, true} {
		for _, method := range []string{http.MethodGet, http.MethodPost} {
			if serving && method == http.MethodPost {
				// Serving, a POST reaches the compute, which needs a search client; the GET case
				// covers the serving path (FEED_GO_SEARCH_ANSWER_METHOD's `search-method-path`).
				continue
			}
			for _, target := range tokenTargets {
				reg := prometheus.NewRegistry()
				s, up := handBackServer(reg)
				s.ServeSearch, s.SearchAnswerMethod = serving, serving
				s.HandBackOff = map[string]bool{EndpointSearch: true}
				mux := PublicMux(s)
				c := handBackCase{method, target, EndpointSearch, "", false}
				w := httptest.NewRecorder()
				mux.ServeHTTP(w, handBackRequest(c, nil))
				if w.Code != http.StatusTeapot || up.n.Load() != 1 || w.Header().Get(ServedByHeader) != ServedByNode {
					t.Fatalf("serving=%v %s %s: code %d proxied %d served=%q, want handed back to the Node app (418, 1, node)",
						serving, method, target, w.Code, up.n.Load(), w.Header().Get(ServedByHeader))
				}
			}
		}
	}
}

// The control: with the same switch, the search route's own requests and a path that only looks like
// the token route are the 503, never proxied.
func TestHandBackOffAnswersTheRestOfTheSearchPrefix(t *testing.T) {
	cases := []handBackCase{
		{http.MethodPost, SearchPath + "/indexes/tools_v2/search", EndpointSearch, "search-off", false},
		{http.MethodGet, SearchPath + "/tokens", EndpointSearch, "search-off", false},
		// Next routes another case to the catch-all, whose forwarder sends it back with the header.
		{http.MethodGet, SearchPath + "/TOKEN", EndpointSearch, "search-off", false},
		{http.MethodGet, SearchPath + "/token/x", EndpointSearch, "search-off", false},
		{http.MethodGet, SearchPath + "/indexes/token", EndpointSearch, "search-off", false},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, up := handBackServer(reg)
		s.HandBackOff = map[string]bool{EndpointSearch: true}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, handBackRequest(c, nil))
		checkHandBackOff503(t, c.method+" "+c.target, c, w, up.n.Load())
	}
}

// NoHandbackHeader still turns the token route's hand-back into the 503: the app's forwarder never
// sends it there, so the header is the client's own and decides only its own request.
func TestNoHandbackHeaderStillWinsOnTheSearchTokenRoute(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up := handBackServer(reg)
	c := handBackCase{http.MethodGet, "/api/search/token", EndpointSearch, "search-off", false}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, handBackRequest(c, map[string]string{NoHandbackHeader: "1"}))
	checkHandBackOff503(t, "token with the header", c, w, up.n.Load())
}

// /api/v1/models/[id]'s kept route: com-face is handed back with v1-models-id in FEED_GO_HANDBACK_OFF;
// a model id on the same switch is the 503.
func TestHandBackOffStillHandsBackTheComFaceRoute(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		for _, target := range []string{V1ModelsPath + "/com-face", V1ModelsPath + "/com-face/"} {
			reg := prometheus.NewRegistry()
			s, up := handBackServer(reg)
			s.HandBackOff = map[string]bool{EndpointV1ModelsID: true}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, handBackRequest(handBackCase{method, target, EndpointV1ModelsID, "", false}, nil))
			if w.Code != http.StatusTeapot || up.n.Load() != 1 || w.Header().Get(ServedByHeader) != ServedByNode {
				t.Fatalf("%s %s: code %d proxied %d served=%q, want handed back to the Node app (418, 1, node)",
					method, target, w.Code, up.n.Load(), w.Header().Get(ServedByHeader))
			}
		}
	}
	reg := prometheus.NewRegistry()
	s, up := handBackServer(reg)
	s.HandBackOff = map[string]bool{EndpointV1ModelsID: true}
	c := handBackCase{http.MethodGet, V1ModelsPath + "/42", EndpointV1ModelsID, "v1-models-off", false}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, handBackRequest(c, nil))
	checkHandBackOff503(t, "a model id", c, w, up.n.Load())
}

// nodeKeptPath, by literal value: exactly the two kept routes, as Next matches them.
func TestNodeKeptPath(t *testing.T) {
	cases := []struct {
		endpoint, path string
		want           bool
	}{
		{EndpointSearch, "/api/search/token", true},
		{EndpointSearch, "/api/search/token/", true},
		{EndpointSearch, "/api/search/Token", false},
		{EndpointSearch, "/api/search/tokens", false},
		{EndpointSearch, "/api/search/token/x", false},
		{EndpointSearch, "/api/search/indexes/token", false},
		{EndpointSearch, "/api/search/multi-search", false},
		{EndpointSearch, "/api/searchtoken", false},
		{EndpointSearch, "/api/v1/models/com-face", false},
		{EndpointV1ModelsID, "/api/v1/models/com-face", true},
		{EndpointV1ModelsID, "/api/v1/models/com-face/", true},
		{EndpointV1ModelsID, "/api/v1/models/42", false},
		{EndpointV1ModelsID, "/api/search/token", false},
		{EndpointV1Models, "/api/v1/models/com-face", false},
		{EndpointAsPosts, "/api/search/token", false},
	}
	for _, c := range cases {
		if got := nodeKeptPath(c.endpoint, &url.URL{Path: c.path}); got != c.want {
			t.Errorf("nodeKeptPath(%s, %s) = %v, want %v", c.endpoint, c.path, got, c.want)
		}
	}
	if nodeKeptPath(EndpointSearch, nil) {
		t.Error("nodeKeptPath(site-search, nil) = true, want false")
	}
}
