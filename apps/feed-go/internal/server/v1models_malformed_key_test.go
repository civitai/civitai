package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_V1_MODELS_ANSWER_MALFORMED_KEY (Server.V1ModelsAnswerMalformedKey): an Authorization bearer
// holding a tab or a non-ASCII byte is the key no ApiKey row matches. The deleted handler
// (src/pages/api/v1/models/index.ts before civitai#11218) hashed it like any key and
// getSessionFromBearerToken found no row: no session, so the signed-out body, and for `favorites` /
// `hidden` the authedOnlyOptions 401. Here it is decided as the unknown key it is
// (FEED_GO_V1_ANSWER_UNKNOWN_KEY, then FEED_GO_V1_MODELS_ANSWER_KEY_OWN_LIST_NO_SESSION for an own
// list). Only a key still malformed once JS-trimmed: Node hashed `key.trim()`, so a tab or NBSP around
// a well-formed key authenticated there and stays the `bearer-malformed` hand-back here. Off, or with
// the unknown-key answer off, it is the `bearer-malformed` hand-back it was; a `?token=` is never
// decided so. Red at the base: `bearer-malformed` in every row.
func TestServeV1ModelsListMalformedKey(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	cases := []struct {
		name, target, authz string
		on, unknownKey      bool
		code                int
		body, reason        string
	}{
		{"non-ASCII byte, on", list, "Bearer k-r\xe9ad", true, true, http.StatusOK, `{"items":[{"id":1}],"metadata":{}}`, ""},
		{"a tab inside, on", list, "Bearer k-r\tad", true, true, http.StatusOK, `{"items":[{"id":1}],"metadata":{}}`, ""},
		{"hidden, on: the 401", list + "&hidden=true", "Bearer k-r\xe9ad", true, true, http.StatusUnauthorized, nodeanswer.UnauthorizedBody, ""},
		{"favorites, on: the 401", list + "&favorites=true", "Bearer k-r\xe9ad", true, true, http.StatusUnauthorized, nodeanswer.UnauthorizedBody, ""},
		// getSessionFromBearerToken hashes key.trim(): a tab or NBSP around a well-formed key is trimmed
		// away and the key authenticates in Node, so it is never answered signed out here.
		{"leading tab around a valid-shaped key, on", list, "Bearer \tk-read", true, true, http.StatusTeapot, "", "bearer-malformed"},
		{"trailing tab around a valid-shaped key, on", list, "Bearer k-read\t", true, true, http.StatusTeapot, "", "bearer-malformed"},
		{"leading 0xa0 around a valid-shaped key, on", list, "Bearer \xa0k-read", true, true, http.StatusTeapot, "", "bearer-malformed"},
		{"trailing 0xa0 around a valid-shaped key, on", list, "Bearer k-read\xa0", true, true, http.StatusTeapot, "", "bearer-malformed"},
		{"0xa0 around a malformed key, on: still a miss", list, "Bearer \xa0k-r\xe9ad\t", true, true, http.StatusOK, `{"items":[{"id":1}],"metadata":{}}`, ""},
		{"a UTF-8 NBSP after a valid-shaped key, on: 0xc2 stays", list, "Bearer k-read\xc2\xa0", true, true, http.StatusOK, `{"items":[{"id":1}],"metadata":{}}`, ""},
		{"off", list, "Bearer k-r\xe9ad", false, true, http.StatusTeapot, "", "bearer-malformed"},
		{"on, the unknown-key answer off", list, "Bearer k-r\xe9ad", true, false, http.StatusTeapot, "", "bearer-malformed"},
		{"a ?token=, on", list + "&token=k-r%E9ad", "", true, true, http.StatusTeapot, "", "bearer-malformed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes, _, signedOut := bearerCookieServer(t, reg, true)
			s.V1AnswerUnknownKey = tc.unknownKey
			s.V1ModelsAnswerMalformedKey = tc.on
			s.V1ModelsAnswerKeyOwnListNoSession = true
			h := map[string]string{}
			if tc.authz != "" {
				h["Authorization"] = tc.authz
			}
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, v1Request(tc.target, h))
			if w.Code != tc.code {
				t.Fatalf("code %d, want %d (body %q)", w.Code, tc.code, w.Body)
			}
			if tc.reason != "" {
				if up.count() != 1 || *computes != 0 {
					t.Fatalf("proxied %d computes %d, want handed back", up.count(), *computes)
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
					t.Fatalf("%s = %v, want 1", tc.reason, n)
				}
				return
			}
			if up.count() != 0 || w.Body.String() != tc.body {
				t.Fatalf("proxied %d body %q, want answered %q", up.count(), w.Body, tc.body)
			}
			if tc.code == http.StatusOK && (len(*signedOut) != 1 || !(*signedOut)[0]) {
				t.Fatalf("signed out %v, want the signed-out compute", *signedOut)
			}
			if n := listKeyCount(t, reg, auth.ListKeyMiss); n != 1 {
				t.Fatalf("class miss = %v, want 1", n)
			}
		})
	}
}
