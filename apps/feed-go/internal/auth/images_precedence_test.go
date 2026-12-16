package auth

import (
	"testing"
)

// Credential precedence on `GET /api/v1/images` when a request carries BOTH an Authorization header
// and a `?token=` value, pinned to Node's reading. readRequestBearerToken
// (src/server/auth/request-bearer-token.ts) is:
//
//	if (req.headers.authorization) return req.headers.authorization.split(' ')[1];
//	if (req.url) { ... return url.searchParams.get('token') || undefined; }
//
// so a non-empty Authorization header decides alone and the `token` query is never read, whatever
// either holds: a valid header key wins over a valid token; an unknown, provider or service key in the
// header is that key's answer (getSessionFromBearerToken's null: signed out, and resolveSession reads no
// cookie once it has a token); a header with no token part (`Bearer`, `Bearer `, a one-word value)
// gives undefined, and resolveSession then reads the cookies, NOT the token. Only an empty header line
// (falsy) lets the token be read. Every expectation below is that reading written out as a literal
// (fixture: k-full is user 51's full-scope personal key, k-read user 52's ReadOnly key, k-unknown has
// no principal-cache entry), never a value read off the Go code. Each row runs with
// FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN off and on: the switch must not change which credential wins.
// `reads` is the principal-cache reads: 1 = the header key alone was looked up, 0 = nothing was, so a
// token read as well would show as one more.
func TestImagesCredentialHeaderAndQueryTokenPrecedenceIsNodes(t *testing.T) {
	const images = "/api/v1/images?limit=2"
	cookie := [2]string{"Cookie", "__Secure-civ-token=t"}
	type arm struct {
		want  imagesWant
		class string // the query-token class; "" = the token was not read
		reads int32
	}
	// both is a row whose outcome is the same with the switch off and on.
	both := func(w imagesWant, reads int32) [2]arm { return [2]arm{{w, "", reads}, {w, "", reads}} }
	cases := []struct {
		name    string
		target  string
		headers [][2]string
		arms    [2]arm // [0] switch off, [1] switch on
	}{
		// Both valid, different users: the header's user.
		{"header full key (51), token ReadOnly key (52): the header's user", images + "&token=k-read", [][2]string{authz("Bearer k-full")}, both(imagesWant{id: 51, full: true}, 1)},
		{"header ReadOnly key (52), token full key (51): the header's user", images + "&token=k-full", [][2]string{authz("Bearer k-read")}, both(imagesWant{id: 52}, 1)},
		{"any scheme: the header's second part still wins", images + "&token=k-full", [][2]string{authz("Token k-read")}, both(imagesWant{id: 52}, 1)},
		// Header valid, token invalid or odd: the header's user.
		{"header valid, token unknown", images + "&token=k-unknown", [][2]string{authz("Bearer k-full")}, both(imagesWant{id: 51, full: true}, 1)},
		{"header valid, token a provider token", images + "&token=github%3Ax", [][2]string{authz("Bearer k-full")}, both(imagesWant{id: 51, full: true}, 1)},
		{"header valid, token empty", images + "&token=", [][2]string{authz("Bearer k-full")}, both(imagesWant{id: 51, full: true}, 1)},
		{"header valid, token malformed", images + "&token=k+full", [][2]string{authz("Bearer k-full")}, both(imagesWant{id: 51, full: true}, 1)},
		{"header valid, several token values", images + "&token=k-read&token=k-unknown", [][2]string{authz("Bearer k-full")}, both(imagesWant{id: 51, full: true}, 1)},
		{"header valid, token valid and a session cookie: the header's user", images + "&token=k-read", [][2]string{authz("Bearer k-full"), cookie}, both(imagesWant{id: 51, full: true}, 1)},
		// Header invalid, token valid: the header's answer, never the token's user.
		{"header unknown key, token valid: the header key's miss, not 51", images + "&token=k-full", [][2]string{authz("Bearer k-unknown")}, both(imagesWant{reason: "bearer-key-cache-miss"}, 1)},
		{"header provider token, token valid: signed out, the token never looked up", images + "&token=k-full", [][2]string{authz("Bearer github:x")}, both(imagesWant{}, 0)},
		{"header service token, token valid: signed out, the token never looked up", images + "&token=k-full", [][2]string{authz("Bearer orch-service-token")}, both(imagesWant{}, 0)},
		{"header provider token, token valid, a session cookie: still signed out here", images + "&token=k-full", [][2]string{authz("Bearer github:x"), cookie}, both(imagesWant{}, 0)},
		{"header key with a tab, token valid: the header's hand-back", images + "&token=k-full", [][2]string{authz("Bearer k-fu\tll")}, both(imagesWant{reason: "bearer-malformed"}, 0)},
		// Header with no token part, token valid: Node reads the cookies, never the token.
		{"`Bearer`, token valid: no API credential, the token not read", images + "&token=k-full", [][2]string{authz("Bearer")}, both(imagesWant{reason: "v1-images-key-none"}, 0)},
		{"`Bearer ` (empty token part), token valid", images + "&token=k-full", [][2]string{authz("Bearer ")}, both(imagesWant{reason: "v1-images-key-none"}, 0)},
		{"`Bearer  k-read` (empty second part), token valid", images + "&token=k-full", [][2]string{authz("Bearer  k-read")}, both(imagesWant{reason: "v1-images-key-none"}, 0)},
		{"a one-word header, token valid", images + "&token=k-full", [][2]string{authz("k-read")}, both(imagesWant{reason: "v1-images-key-none"}, 0)},
		// An empty header line is falsy to Node: the token IS the credential (read only with the switch).
		{"an empty Authorization line, token valid: the token's user", images + "&token=k-full", [][2]string{authz("")}, [2]arm{{imagesWant{reason: "bearer-query-token"}, "", 0}, {imagesWant{id: 51, full: true}, ImagesQueryTokenFull, 1}}},
		// Not decided here either way.
		{"two Authorization lines and a token", images + "&token=k-full", [][2]string{authz("Bearer k-read"), authz("Bearer k-full")}, both(imagesWant{reason: "bearer-multiple-headers"}, 0)},
	}
	for _, tc := range cases {
		for i, opts := range []ImagesOptions{{}, {QueryToken: true}} {
			a := tc.arms[i]
			t.Run(tc.name+"/"+[]string{"switch off", "switch on"}[i], func(t *testing.T) {
				f, reads := restFixture(t)
				checkImagesWith(t, f.r, opts, tc.target, tc.headers, a.want, a.class)
				if n := reads.Load(); n != a.reads {
					t.Fatalf("principal reads = %d, want %d", n, a.reads)
				}
			})
		}
	}
}
