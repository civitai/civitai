package server

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
)

// The production shape of `search-method-path`: a client GETs a media file name with spaces and
// parentheses under the route. Go keeps such a path escaped (url.URL.RawPath), which searchRouted
// refuses; Next decodes each catch-all segment and routes it, so the wrapper answers its 405 there.
const escapedMediaPath = "/api/search/20250929_0337_New%20Video_simple_compose_01k6agr8ctey29mze208t29w38%20(1).mp4"

func TestServeSearchAnswerMethodEscapedPath(t *testing.T) {
	if config.LoadSiteSearch().AnswerMethodEscapedPath || (&Server{}).SearchAnswerMethodEscapedPath {
		t.Fatal("FEED_GO_SEARCH_ANSWER_METHOD_ESCAPED_PATH is on by default")
	}
	// Control: the fixture path really is one Go keeps escaped.
	if u, _ := url.ParseRequestURI(escapedMediaPath); u.RawPath == "" {
		t.Fatalf("fixture %s parses without RawPath: it would not exercise the escaped branch", escapedMediaPath)
	}
	cases := []struct {
		name, method, target string
		status               int
		want                 map[string]string
		body                 string
	}{
		{"GET an escaped media name", http.MethodGet, escapedMediaPath, 405, searchNotAllowed, methodNotAllowedBody},
		{"HEAD an escaped media name", http.MethodHead, escapedMediaPath, 405, searchNotAllowed, methodNotAllowedBody},
		{"OPTIONS an escaped media name", http.MethodOptions, escapedMediaPath, 200, searchPreflight, ""},
		{"GET multibyte UTF-8", http.MethodGet, "/api/search/a%E2%94%80b%20(2).mp4", 405, searchNotAllowed, methodNotAllowedBody},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, up, _, node := searchServer(t, reg, true)
		s.SearchAnswerMethod, s.SearchAnswerMethodEscapedPath = true, true
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, searchMethodRequest(c.method, c.target, nil))
		if c.method != http.MethodHead {
			checkAnswer(t, c.name, w, c.status, c.want, c.body)
		} else if w.Code != c.status || w.Header().Get("ETag") != methodNotAllowedETag {
			t.Errorf("%s: code %d etag %q, want %d %s", c.name, w.Code, w.Header().Get("ETag"), c.status, methodNotAllowedETag)
		}
		if node.calls != 0 || len(up.calls) != 0 || fallbackCount(t, reg, "search-method-path") != 0 {
			t.Errorf("%s: proxied %d, backend %d, search-method-path %v; want none", c.name, node.calls, len(up.calls), fallbackCount(t, reg, "search-method-path"))
		}
	}

	// Off (the method switch on, this one off), the escaped path is the search-method-path hand-back,
	// as before.
	reg := prometheus.NewRegistry()
	s, _, _, node := searchServer(t, reg, true)
	s.SearchAnswerMethod = true
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchMethodRequest(http.MethodGet, escapedMediaPath, nil))
	if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, "search-method-path") != 1 {
		t.Fatalf("off: code %d proxied %d search-method-path %v, want handed back once", w.Code, node.calls, fallbackCount(t, reg, "search-method-path"))
	}
}

// An escaped path Next may not route to the handler, or decodes differently, is still handed back.
func TestSearchRoutedEscaped(t *testing.T) {
	for raw, want := range map[string]bool{
		escapedMediaPath:                     true,
		"/api/search/a%E2%94%80b%20(2).mp4":  true,
		"/api/search/indexes/x%20(1)/search": true,
		"/api/search/a%E2%20(1).mp4":         false, // a lone lead byte: decodeURIComponent throws (Next's 400)
		"/api/search/a%2Fb%20(1).mp4":        false, // an escaped slash
		"/api/search/%2E%2E/x%20(1)":         false, // a decoded `..`
		"/api/search/x%20(1)/":               false, // a trailing slash: Next's redirect
		"/api/search/%74%6F%6B%65%6E":        false, // decodes to the sibling `token` route
	} {
		u, err := url.ParseRequestURI(raw)
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if got := searchRoutedEscaped(u); got != want {
			t.Errorf("%s (RawPath %q): %v, want %v", raw, u.RawPath, got, want)
		}
	}
}
