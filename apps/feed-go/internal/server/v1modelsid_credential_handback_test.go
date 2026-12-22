package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/prometheus/client_golang/prometheus"
)

// `/api/v1/models/[id]` with its route in FEED_GO_HANDBACK_OFF: the Node app still owns the
// credential decision there (withBlockScope verifies a block token, its approval and scope; the app
// then forwards the anonymous request), so a fallback this service ends in only because of the
// request's credential is handed back to the app, not answered with the hand-back-off 503. Every other
// fallback on the route, the same reasons on any other route, and any request carrying
// NoHandbackHeader (the app's own forward, which carries no credential) still get the 503.

// The credential reasons the `[id]` route can end in, as a literal.
var idCredentialReasonsWant = []string{
	"v1-models-block-token",
	"bearer-token",
	"bearer-multiple-headers",
	"bearer-malformed",
	"bearer-unconfigured",
	"bearer-key-cache-miss",
	"bearer-key-unknown",
	"bearer-key-miss-failed",
	"bearer-key-revoked",
	"bearer-key-hash-mismatch",
	"bearer-key-hash-missing",
	"bearer-key-expiry",
	"bearer-key-uncacheable",
	"bearer-key-cache-shape",
	"bearer-last-used",
	"bearer-last-used-busy",
	"v1-models-block-oauth-dev",
	"v1-models-block-oauth-app",
	"v1-models-block-oauth-read",
}

// A block JWT on a public `[id]` request (FEED_GO_V1_BEARER_AUTH on): the route ends in
// `v1-models-block-token`, and with the route in FEED_GO_HANDBACK_OFF the request is still proxied to
// the Node app, whose withBlockScope decides the token.
func TestHandBackOffStillHandsBackABlockTokenOnModelID(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, computes := serveV1Server(t, reg, true)
	s.Resolver, _ = v1BearerResolver(t)
	s.V1BearerAuth = true
	s.HandBackOff = map[string]bool{EndpointV1ModelsID: true}
	r := v1Request("/api/v1/models/42", map[string]string{"Authorization": "Bearer a.b.c"})
	w := httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, r)
	if n := v1Count(t, reg, EndpointV1ModelsID, "feed_go_fallback_total", map[string]string{"reason": "v1-models-block-token"}); n != 1 {
		t.Fatalf("v1-models-block-token = %v, want 1 (the precondition)", n)
	}
	if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 || w.Header().Get(ServedByHeader) != ServedByNode {
		t.Fatalf("code=%d proxied=%d computes=%d served=%q, want handed back to the Node app (418, 1, 0, node)",
			w.Code, up.count(), *computes, w.Header().Get(ServedByHeader))
	}
	// The same request carrying NoHandbackHeader is the 503: the app's own forward never carries a
	// credential, so a header-carrying request with one is a client's, and gets nothing new.
	r = v1Request("/api/v1/models/42", map[string]string{"Authorization": "Bearer a.b.c", NoHandbackHeader: "1"})
	w = httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable || up.count() != 1 || w.Header().Get(HandbackReasonHeader) != "v1-models-block-token" {
		t.Fatalf("with %s: code=%d proxied=%d reason=%q, want the 503 and no further proxy",
			NoHandbackHeader, w.Code, up.count(), w.Header().Get(HandbackReasonHeader))
	}
}

// Each credential reason on `[id]` is handed back with the route in FEED_GO_HANDBACK_OFF; with
// NoHandbackHeader it is the 503. Controls: a reason that is not a credential's on `[id]`, and the same
// credential reasons on another route, are the 503. Each reason is its own subtest, so every failing
// reason is reported, not only the first.
func TestHandBackOffHandsBackModelIDCredentialReasons(t *testing.T) {
	id := handBackCase{http.MethodGet, V1ModelsPath + "/42", EndpointV1ModelsID, "", false}
	for _, reason := range idCredentialReasonsWant {
		t.Run(reason, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up := handBackServer(reg)
			s.HandBackOff = map[string]bool{EndpointV1ModelsID: true, EndpointV1Images: true}
			w := httptest.NewRecorder()
			s.handBack(s.V1Fallback, w, handBackRequest(id, nil), EndpointV1ModelsID, fallback.New(reason))
			if w.Code != http.StatusTeapot || up.n.Load() != 1 {
				t.Errorf("%s on [id]: code %d proxied %d, want handed back (418, 1)", reason, w.Code, up.n.Load())
			}
			c := id
			c.reason = reason
			w = httptest.NewRecorder()
			s.handBack(s.V1Fallback, w, handBackRequest(id, map[string]string{NoHandbackHeader: "1"}), EndpointV1ModelsID, fallback.New(reason))
			checkHandBackOff503(t, reason+" with "+NoHandbackHeader, c, w, up.n.Load()-1)
			// Scope control: the same reason on another route in FEED_GO_HANDBACK_OFF is the 503.
			img := handBackCase{http.MethodGet, V1ImagesPath + "?limit=2", EndpointV1Images, reason, false}
			w = httptest.NewRecorder()
			s.handBack(s.V1ImagesFallback, w, handBackRequest(img, nil), EndpointV1Images, fallback.New(reason))
			checkHandBackOff503(t, reason+" on v1-images", img, w, up.n.Load()-1)
		})
	}
	// Control: a fallback on `[id]` that is not a credential's is the 503 (an Origin reason included,
	// on a request carrying no credential).
	for _, reason := range []string{"v1-models-off", "v1-models-not-found", "v1-models-origin-list", "v1-models-origin-session", "v1-models-origin-unparsed", "v1-models-id"} {
		t.Run("uncredentialed "+reason, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up := handBackServer(reg)
			s.HandBackOff = map[string]bool{EndpointV1ModelsID: true}
			c := id
			c.reason = reason
			w := httptest.NewRecorder()
			s.handBack(s.V1Fallback, w, handBackRequest(c, nil), EndpointV1ModelsID, fallback.New(reason))
			checkHandBackOff503(t, reason+" on [id]", c, w, up.n.Load())
		})
	}
}

// idCredentialedReasonsWant are the Origin reasons `[id]` decides before the credential, as a literal.
var idCredentialedReasonsWant = []string{"v1-models-origin-session", "v1-models-origin-unparsed", "v1-models-origin-list"}

// An Origin reason on `[id]` (decided before the credential) is handed back when the request carries a
// credential as the app's route reads one (an Authorization header of any value, a non-empty `token`
// value), and is the 503 without one, with NoHandbackHeader, or on another route.
func TestHandBackOffHandsBackModelIDOriginReasonsWithACredential(t *testing.T) {
	credentialed := map[string]struct {
		target  string
		headers map[string]string
	}{
		"block jwt":           {V1ModelsPath + "/42", map[string]string{"Authorization": "Bearer a.b.c"}},
		"api key":             {V1ModelsPath + "/42", map[string]string{"Authorization": "Bearer k"}},
		"empty authorization": {V1ModelsPath + "/42", map[string]string{"Authorization": ""}},
		"query token":         {V1ModelsPath + "/42?token=k", nil},
		"later query token":   {V1ModelsPath + "/42?token=&token=k", nil},
	}
	uncredentialed := []string{V1ModelsPath + "/42", V1ModelsPath + "/42?token=", V1ModelsPath + "/42?tokens=k"}
	for _, reason := range idCredentialedReasonsWant {
		for name, cr := range credentialed {
			t.Run(reason+"/"+name, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				s, up := handBackServer(reg)
				s.HandBackOff = map[string]bool{EndpointV1ModelsID: true, EndpointV1Images: true}
				c := handBackCase{http.MethodGet, cr.target, EndpointV1ModelsID, reason, false}
				w := httptest.NewRecorder()
				s.handBack(s.V1Fallback, w, handBackRequest(c, cr.headers), EndpointV1ModelsID, fallback.New(reason))
				if w.Code != http.StatusTeapot || up.n.Load() != 1 {
					t.Errorf("code %d proxied %d, want handed back (418, 1)", w.Code, up.n.Load())
				}
				h := map[string]string{NoHandbackHeader: "1"}
				for k, v := range cr.headers {
					h[k] = v
				}
				w = httptest.NewRecorder()
				s.handBack(s.V1Fallback, w, handBackRequest(c, h), EndpointV1ModelsID, fallback.New(reason))
				checkHandBackOff503(t, "with "+NoHandbackHeader, c, w, up.n.Load()-1)
				img := handBackCase{http.MethodGet, V1ImagesPath + "?limit=2&token=k", EndpointV1Images, reason, false}
				w = httptest.NewRecorder()
				s.handBack(s.V1ImagesFallback, w, handBackRequest(img, cr.headers), EndpointV1Images, fallback.New(reason))
				checkHandBackOff503(t, "on v1-images", img, w, up.n.Load()-1)
			})
		}
		for _, target := range uncredentialed {
			t.Run(reason+"/no credential "+target, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				s, up := handBackServer(reg)
				s.HandBackOff = map[string]bool{EndpointV1ModelsID: true}
				c := handBackCase{http.MethodGet, target, EndpointV1ModelsID, reason, false}
				w := httptest.NewRecorder()
				s.handBack(s.V1Fallback, w, handBackRequest(c, nil), EndpointV1ModelsID, fallback.New(reason))
				checkHandBackOff503(t, "no credential", c, w, up.n.Load())
			})
		}
	}
}

// The reason sets, as literals: `[id]`, image.getInfinite and image.getGenerationData, exactly these
// reasons.
func TestNodeOwnedReasonsLedger(t *testing.T) {
	if len(nodeOwnedReasons) != 3 || !slices.Equal(nodeOwnedReasons[EndpointV1ModelsID], idCredentialReasonsWant) ||
		!slices.Equal(nodeOwnedReasons[EndpointInfinite], []string{"infinite-oauth-audit"}) ||
		!slices.Equal(nodeOwnedReasons[EndpointGenerationData], []string{"generation-data-oauth-audit"}) {
		t.Errorf("nodeOwnedReasons = %v, want %s: %v, %s: [infinite-oauth-audit] and %s: [generation-data-oauth-audit]",
			nodeOwnedReasons, EndpointV1ModelsID, idCredentialReasonsWant, EndpointInfinite, EndpointGenerationData)
	}
	if len(nodeOwnedCredentialedReasons) != 1 || !slices.Equal(nodeOwnedCredentialedReasons[EndpointV1ModelsID], idCredentialedReasonsWant) {
		t.Errorf("nodeOwnedCredentialedReasons = %v, want only %s: %v", nodeOwnedCredentialedReasons, EndpointV1ModelsID, idCredentialedReasonsWant)
	}
}

// credentialReasonsNotOnIDServePath are the credential reasons the scanned sources produce that the
// `[id]` serve path never ends in, each with where it comes from. A reason the scan finds that is
// neither here nor in nodeOwnedReasons fails TestNodeOwnedReasonsCoverTheCredentialSources.
var credentialReasonsNotOnIDServePath = map[string]string{ //nolint:gosec // G101: fallback reason names, not credentials
	"bearer-query-token":       "bearerToken (the tRPC and list session read); DetailCredential never reads a `?token=`",
	"bearer-scoped-key":        "resolveBearer (a session from a key); DetailCredential reads only the principal",
	"bearer-user-shape":        "keyUser (the key's user); DetailCredential reads no user",
	"bearer-system-account":    "keyUser (the key's user); DetailCredential reads no user",
	"bearer-sample-credential": "a parity sample's credential description; `[id]` is never replayed (ParityEndpoints)",
}

// credentialReasonSources are the sources whose credential reasons the scan reads: the auth package
// (DetailCredential and every principal read) and the v1 models route's own files.
var credentialReasonSources = []string{"../auth", "../v1models", "v1models.go", "v1models_serve.go"}

var credentialReasonLiteral = regexp.MustCompile(`fallback\.(?:New|Wrap)\("((?:bearer-|v1-models-block)[a-z0-9-]*)"`)

// Every credential reason (`bearer-*`, `v1-models-block-*`) a scanned source produces is handed back on
// `[id]` (nodeOwnedReasons) or listed, with its source, as not on the `[id]` serve path. A new reason in
// these sources fails here until it is placed; a listed reason the sources no longer produce fails too.
func TestNodeOwnedReasonsCoverTheCredentialSources(t *testing.T) {
	found := map[string]bool{}
	files := 0
	for _, src := range credentialReasonSources {
		paths := []string{src}
		if fi, err := os.Stat(src); err != nil {
			t.Fatalf("stat %s: %v", src, err)
		} else if fi.IsDir() {
			paths, err = filepath.Glob(filepath.Join(src, "*.go"))
			if err != nil {
				t.Fatal(err)
			}
		}
		for _, p := range paths {
			if strings.HasSuffix(p, "_test.go") {
				continue
			}
			b, err := os.ReadFile(p) //nolint:gosec // G304: this module's own Go sources
			if err != nil {
				t.Fatal(err)
			}
			files++
			for _, m := range credentialReasonLiteral.FindAllStringSubmatch(string(b), -1) {
				found[m[1]] = true
			}
		}
	}
	// Positive control: the scan reads the sources and finds the reasons DetailCredential returns.
	if files < 4 || !found["v1-models-block-token"] || !found["bearer-key-miss-failed"] || !found["bearer-multiple-headers"] {
		t.Fatalf("scan read %d files and found %v: the scan reads nothing", files, found)
	}
	owned := nodeOwnedReasons[EndpointV1ModelsID]
	for reason := range found {
		_, excluded := credentialReasonsNotOnIDServePath[reason]
		if slices.Contains(owned, reason) == excluded {
			t.Errorf("%s: in nodeOwnedReasons %v, in the not-on-[id] list %v; want exactly one", reason, slices.Contains(owned, reason), excluded)
		}
	}
	for _, reason := range owned {
		if !found[reason] {
			t.Errorf("nodeOwnedReasons names %s, which no scanned source produces", reason)
		}
	}
	for reason := range credentialReasonsNotOnIDServePath {
		if !found[reason] {
			t.Errorf("the not-on-[id] list names %s, which no scanned source produces", reason)
		}
	}
}
