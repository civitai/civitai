package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// parserServer is searchServer with the three switches as given.
func parserServer(t *testing.T, parser, strip, banned bool) (*Server, *recordingUpstream, *fakeRate, *bodyRecorder, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	s, up, rate, node := searchServer(t, reg, true)
	s.SearchAnswerBodyParser, s.SearchStripUnknownKeys, s.SearchAnswerBanned = parser, strip, banned
	return s, up, rate, node, reg
}

func searchServe(s *Server, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	return w
}

// Each switch is off unless set; off, each request is handed back under its reason, as before.
func TestSearchParserBannedSwitchesDefaultOff(t *testing.T) {
	sc := config.LoadSiteSearch()
	if sc.AnswerBodyParser || sc.StripUnknownKeys || sc.AnswerBanned {
		t.Fatalf("a switch is on by default: %+v", sc)
	}
	banned, _ := auth.SessionUserFrom(8, map[string]any{"id": int64(8), "bannedAt": "2026-01-01"})
	for _, c := range []struct {
		name, body, reason string
		user               *auth.SessionUser
	}{
		{"past the limit", strings.Repeat(" ", 1<<20+1), "search-body-size", nil},
		{"invalid JSON", `{"q":`, "search-input", nil},
		{"an unknown key", `{"q":"t","vector":[1]}`, "input-unknown-key", nil},
		{"a banned session", searchToolsBody, "search-banned", banned},
	} {
		s, _, rate, node, reg := parserServer(t, false, false, false)
		r := searchRequest(searchToolsPath, c.body, nil)
		if c.user != nil {
			r = r.WithContext(auth.WithResolved(r.Context(), c.user, nil))
		}
		searchServe(s, r)
		if node.calls != 1 || fallbackCount(t, reg, c.reason) != 1 || rate.charged() != 0 {
			t.Errorf("%s: proxied %d %s %v charged %d; want handed back once", c.name, node.calls, c.reason, fallbackCount(t, reg, c.reason), rate.charged())
		}
	}
}

// wantParserAnswer is Next's body-parser refusal: the status, the text body with no Content-Type,
// next.config's headers and none of the wrapper's or the handler's, no ETag.
func wantParserAnswer(t *testing.T, name string, w *httptest.ResponseRecorder, node *bodyRecorder, status int, body string) {
	t.Helper()
	if w.Code != status || w.Body.String() != body || node.calls != 0 {
		t.Errorf("%s: code %d body %q proxied %d; want %d %q, nothing proxied", name, w.Code, w.Body.String(), node.calls, status, body)
		return
	}
	if v := w.Header().Values("Content-Type"); len(v) != 0 {
		t.Errorf("%s: Content-Type %q, want none", name, v)
	}
	for _, h := range []string{"Vary", "Access-Control-Allow-Origin", "Cache-Control", "ETag"} {
		if v := w.Header().Get(h); v != "" {
			t.Errorf("%s: %s %q, want none (the wrapper never ran)", name, h, v)
		}
	}
	for _, x := range v1models.ConfigHeaders() {
		if got := w.Header().Get(x.Name); got != x.Value {
			t.Errorf("%s: %s %q, want next.config's %q", name, x.Name, got, x.Value)
		}
	}
	if w.Header().Get(ServedByHeader) != ServedByGo {
		t.Errorf("%s: not marked served by go", name)
	}
}

// FEED_GO_SEARCH_ANSWER_BODY_PARSER: past the 1 MB limit Next's 413, and a JSON body JSON.parse refuses
// Next's 400, before anything else runs (a blocked region's past-the-limit body included): nothing
// charged, no backend call.
func TestServeSearchAnswersBodyParser(t *testing.T) {
	for _, c := range []struct {
		name, path, body, ct string
		status               int
		text                 string
	}{
		{"past the limit", searchToolsPath, `{"q":"` + strings.Repeat("a", 1<<20) + `"}`, "", http.StatusRequestEntityTooLarge, "Body exceeded 1mb limit"},
		{"past the limit, text", searchToolsPath, strings.Repeat("a", 1<<20+1), "text/plain", http.StatusRequestEntityTooLarge, "Body exceeded 1mb limit"},
		{"past the limit, no type", searchToolsPath, strings.Repeat("a", 1<<20+1), "-", http.StatusRequestEntityTooLarge, "Body exceeded 1mb limit"},
		{"truncated JSON", searchToolsPath, `{"q":`, "", http.StatusBadRequest, "Invalid JSON"},
		{"whitespace only", searchToolsPath, "  \n", "", http.StatusBadRequest, "Invalid JSON"},
		{"trailing comma", "/api/search/multi-search", `{"queries":[],}`, "", http.StatusBadRequest, "Invalid JSON"},
		{"a single quote", searchToolsPath, `{'q':'t'}`, "", http.StatusBadRequest, "Invalid JSON"},
		{"on an unrouted path", "/api/search/indexes/tools_v2/other", `{"q"`, "", http.StatusBadRequest, "Invalid JSON"},
	} {
		s, up, rate, node, reg := parserServer(t, true, false, false)
		s.SearchAnswerInvalid = true
		r := searchRequest(c.path, c.body, nil)
		switch c.ct {
		case "-":
			r.Header.Del("Content-Type")
		case "":
		default:
			r.Header.Set("Content-Type", c.ct)
		}
		w := searchServe(s, r)
		wantParserAnswer(t, c.name, w, node, c.status, c.text)
		if len(up.calls) != 0 || rate.charged() != 0 || fixedCount(t, reg, EndpointSearch) != 1 {
			t.Errorf("%s: backend %d charged %d fixed %v; want none, 0, 1", c.name, len(up.calls), rate.charged(), fixedCount(t, reg, EndpointSearch))
		}
	}
}

// What JSON.parse may read otherwise, or Next may not hand the handler, stays handed back: a byte-order
// mark (iconv strips it), invalid UTF-8 (replaced, then perhaps parsed), deep nesting, another charset,
// the token route, an empty body (Next reads `{}`).
func TestServeSearchBodyParserHandedBack(t *testing.T) {
	for _, c := range []struct{ name, path, body, ct, reason string }{
		{"a byte-order mark", searchToolsPath, "\xef\xbb\xbf{\"q\":\"t\"}", "", "search-input"},
		{"invalid UTF-8", searchToolsPath, "{\"q\":\"\xff\"", "", "search-input"},
		{"deep nesting", searchToolsPath, strings.Repeat("[", 1001), "", "search-input"},
		{"another charset", searchToolsPath, strings.Repeat("a", 1<<20+1), "text/plain; charset=latin1", "search-body-size"},
		{"the token route", "/api/search/token", strings.Repeat("a", 1<<20+1), "", "search-body-size"},
		{"an empty body (Next reads {})", searchToolsPath, "", "", "search-input"},
	} {
		s, _, rate, node, reg := parserServer(t, true, false, false)
		r := searchRequest(c.path, c.body, nil)
		if c.ct != "" {
			r.Header.Set("Content-Type", c.ct)
		}
		searchServe(s, r)
		if node.calls != 1 || fallbackCount(t, reg, c.reason) != 1 || rate.charged() != 0 {
			t.Errorf("%s: proxied %d %s %v charged %d; want handed back once", c.name, node.calls, c.reason, fallbackCount(t, reg, c.reason), rate.charged())
		}
	}
}

// FEED_GO_SEARCH_STRIP_UNKNOWN_KEYS: a key outside the schema is dropped as zod strips it, at every
// level, never forwarded; a `queries` list on the index route (which the profanity check reads) and a
// schema key this reader does not read stay handed back.
func TestServeSearchStripsUnknownKeys(t *testing.T) {
	for _, c := range []struct{ name, path, body, call string }{
		{"index route", searchToolsPath, `{"vector":[1],"q":"t","showRankingScore":true}`, `"q":"t"`},
		{"multi-search, both levels", "/api/search/multi-search", `{"federation":{},"queries":[{"indexUid":"tools_v2","q":"t","vector":[1]}]}`, `"q":"t"`},
		{"facet route", "/api/search/indexes/tools_v2/facet-search", `{"facetName":"type","vector":[1]}`, `"facetName":"type"`},
	} {
		s, up, _, node, _ := parserServer(t, false, true, false)
		w := searchServe(s, searchRequest(c.path, c.body, nil))
		if w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 {
			t.Errorf("%s: code %d proxied %d backend %d; want served", c.name, w.Code, node.calls, len(up.calls))
			continue
		}
		call := string(up.calls[0].Body)
		if !strings.Contains(call, c.call) || strings.Contains(call, "vector") || strings.Contains(call, "federation") || strings.Contains(call, "showRankingScore") {
			t.Errorf("%s: backend call %s, want %s without the unknown keys", c.name, call, c.call)
		}
	}
	for _, path := range []string{searchToolsPath, "/api/search/indexes/tools_v2/facet-search"} {
		s, _, _, node, reg := parserServer(t, false, true, false)
		searchServe(s, searchRequest(path, `{"facetName":"type","q":"t","queries":[{"q":"x"}]}`, nil))
		if node.calls != 1 || fallbackCount(t, reg, "input-unknown-key") != 1 {
			t.Errorf("%s with a queries list: proxied %d input-unknown-key %v, want handed back", path, node.calls, fallbackCount(t, reg, "input-unknown-key"))
		}
	}
}

// FEED_GO_SEARCH_ANSWER_BANNED: a banned session gets the wrapper's 403 before the handler: its
// credentialed headers and Cache-Control, Next's ETag, nothing charged, no backend call. A conditional
// request Next's fresh may read otherwise stays handed back.
func TestServeSearchAnswersBanned(t *testing.T) {
	banned, _ := auth.SessionUserFrom(8, map[string]any{"id": int64(8), "bannedAt": "2026-01-01"})
	const body = `{"error":"You cannot perform this action because your account has been banned"}`
	for _, c := range []struct{ name, path, req string }{
		{"a search", searchToolsPath, searchToolsBody},
		{"a body the schema refuses", searchToolsPath, `{"hitsPerPage":101}`},
		{"an unrouted path", "/api/search/indexes/tools_v2/other", `{}`},
	} {
		s, up, rate, node, reg := parserServer(t, false, false, true)
		s.SearchAnswerInvalid = true
		r := searchRequest(c.path, c.req, map[string]string{"Cookie": "__Secure-civ-token=x"})
		r = r.WithContext(auth.WithResolved(r.Context(), banned, nil))
		w := searchServe(s, r)
		if w.Code != http.StatusForbidden || w.Body.String() != body || node.calls != 0 {
			t.Errorf("%s: code %d body %s proxied %d; want the 403", c.name, w.Code, w.Body.String(), node.calls)
			continue
		}
		for k, v := range map[string]string{
			"Vary":                         "Authorization, Cookie",
			"Access-Control-Allow-Methods": "POST",
			"Cache-Control":                "max-age=0, private, no-cache",
			"Content-Type":                 "application/json; charset=utf-8",
			"ETag":                         v1models.ETag([]byte(body)),
		} {
			if got := w.Header().Get(k); got != v {
				t.Errorf("%s: %s %q, want %q", c.name, k, got, v)
			}
		}
		if len(up.calls) != 0 || rate.charged() != 0 || fixedCount(t, reg, EndpointSearch) != 1 {
			t.Errorf("%s: backend %d charged %d fixed %v; want none, 0, 1", c.name, len(up.calls), rate.charged(), fixedCount(t, reg, EndpointSearch))
		}
	}
	s, _, _, node, reg := parserServer(t, false, false, true)
	r := searchRequest(searchToolsPath, searchToolsBody, map[string]string{"Cookie": "__Secure-civ-token=x"})
	r.Header.Add("If-None-Match", `"a"`)
	r.Header.Add("If-None-Match", `"b"`)
	r = r.WithContext(auth.WithResolved(r.Context(), banned, nil))
	searchServe(s, r)
	if node.calls != 1 || fallbackCount(t, reg, "search-banned") != 1 {
		t.Errorf("conditional: proxied %d search-banned %v, want handed back", node.calls, fallbackCount(t, reg, "search-banned"))
	}
}

// nextContentType reads the header as Next's parseBody does with the content-type package: a header
// the package refuses is `text/plain`.
func TestNextContentType(t *testing.T) {
	for _, c := range []struct {
		header []string
		mt, cs string
		hasCS  bool
		ok     bool
	}{
		{nil, "text/plain", "", false, true},
		{[]string{""}, "text/plain", "", false, true},
		{[]string{"application/json"}, "application/json", "", false, true},
		{[]string{"application/json; charset=utf-8"}, "application/json", "utf-8", true, true},
		{[]string{"application/json;charset=UTF-8"}, "application/json", "UTF-8", true, true},
		{[]string{"Application/JSON ; Charset = \"utf-8\""}, "application/json", "utf-8", true, true},
		{[]string{`text/plain; a="x\"y"; charset=latin1`}, "text/plain", "latin1", true, true},
		{[]string{"application/json;"}, "text/plain", "", false, true},
		{[]string{"application/json; charset=utf-8;"}, "text/plain", "", false, true},
		{[]string{"application/json;; charset=utf-8"}, "text/plain", "", false, true},
		{[]string{"application/json; charset"}, "text/plain", "", false, true},
		{[]string{"json"}, "text/plain", "", false, true},
		{[]string{"application/json", "text/plain"}, "", "", false, false},
		{[]string{"application/json; a=\xe9"}, "", "", false, false},
	} {
		h := http.Header{}
		for _, v := range c.header {
			h.Add("Content-Type", v)
		}
		mt, params, ok := nextContentType(h)
		cs, hasCS := params["charset"]
		if mt != c.mt || ok != c.ok || cs != c.cs || hasCS != c.hasCS {
			t.Errorf("%q: %q %v (charset %q %v), want %q %v (charset %q %v)", c.header, mt, ok, cs, hasCS, c.mt, c.ok, c.cs, c.hasCS)
		}
	}
}

// A Content-Type the content-type package refuses (a trailing `;`) is `text/plain` to Next: the body is
// a string, never JSON.parse'd. On an unrouted path that is route()'s 404, not the parser's 400; on a
// routed path the search-content-type hand-back.
func TestServeSearchTrailingSemicolonContentType(t *testing.T) {
	s, _, rate, node, _ := parserServer(t, true, false, false)
	s.SearchAnswerInvalid = true
	r := searchRequest("/api/search/indexes/tools_v2/other", `{"q":`, map[string]string{"Content-Type": "application/json;"})
	w := searchServe(s, r)
	if w.Code != http.StatusNotFound || node.calls != 0 || rate.count("site-search:rate-limit:ip:192.0.2.7") != 1 {
		t.Errorf("unrouted: code %d proxied %d window %d, want route()'s 404 after the limit", w.Code, node.calls, rate.count("site-search:rate-limit:ip:192.0.2.7"))
	}
	s, _, _, node, reg := parserServer(t, true, false, false)
	searchServe(s, searchRequest(searchToolsPath, searchToolsBody, map[string]string{"Content-Type": "application/json; charset=utf-8;"}))
	if node.calls != 1 || fallbackCount(t, reg, "search-content-type") != 1 {
		t.Errorf("routed: proxied %d search-content-type %v, want handed back", node.calls, fallbackCount(t, reg, "search-content-type"))
	}
}
