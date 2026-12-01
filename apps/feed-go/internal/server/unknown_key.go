package server

import (
	"net/http"
)

// An API key with no ApiKey row on the public v1 routes (FEED_GO_V1_ANSWER_UNKNOWN_KEY; DESIGN.md
// §16.15). A principal-cache miss filled from the primary (FEED_GO_BEARER_KEY_MISS_FILL) that finds no
// row (auth.UnknownKey) is a key getSessionFromBearerToken resolves to null: an unknown key, a revoked
// (deleted) one, an expired one. Node then answers each of the three routes with the signed-out body and
// the credentialed headers, never a 401:
//
//   - `GET /api/v1/images` (PublicEndpoint; the handler's getApiAuthSession): resolveSession takes the
//     bearer's null and reads no cookie, so the search has no viewer;
//   - `GET /api/v1/models` (MixedAuthEndpoint's getApiAuthSession): the same null, so the handler gets
//     no user;
//   - `GET /api/v1/models/[id]` (withBlockScope over PublicEndpoint): resolveHubTokenClaims' null hands
//     the request to PublicEndpoint, which reads no session at all.
//
// PublicEndpoint and MixedAuthEndpoint pick the headers from requestCarriesCallerCredentials, a header
// read that does not care whether the key resolved. So the answer is the one every route already gives a
// key it decides as signed out, and this service answers it on that path.
//
// One case is not decided: a `?token=` with no Authorization header (images and the list) that has no
// row may be the webhook token, which readRequestBearerToken drops, so Node reads the cookies instead.
// With no session cookie that read finds nobody (the signed-out body again); with one, it may find a
// user, so the request is handed back (`v1-unknown-key-cookie`). The list never gets here with a session
// cookie (v1ModelsServeOnly hands it back first), so on the list this check is defence only.

// The outcomes of feed_go_v1_unknown_key_total: what became of a public v1 request whose API key the
// primary has no row for. Bounded, and never the key.
const (
	// V1UnknownKeySignedOut: decided as signed out (the switch on); the request then goes on as any key
	// the route decides as signed out (the list's own-list hand-back included).
	V1UnknownKeySignedOut = "signed-out"
	// V1UnknownKeyCookie: a `?token=` that may be the webhook token, sent with a session cookie: handed
	// back `v1-unknown-key-cookie` (the switch on).
	V1UnknownKeyCookie = "cookie"
	// V1UnknownKeyOff: the switch off: handed back under the reason it always had.
	V1UnknownKeyOff = "off"
)

// V1UnknownKeyOutcomes are the outcomes, in the order the counter is seeded.
var V1UnknownKeyOutcomes = []string{V1UnknownKeySignedOut, V1UnknownKeyCookie, V1UnknownKeyOff}

// answerUnknownKey decides err, a public v1 route's credential fallback, for FEED_GO_V1_ANSWER_UNKNOWN_KEY:
// nil when err is an API key with no ApiKey row (auth.UnknownKey) that the route answers signed out;
// otherwise the error to hand back (err itself, or `v1-unknown-key-cookie`). Every unknown key is counted
// once (feed_go_v1_unknown_key_total); any other err is returned untouched and not counted.
//
// The key came from the `?token=` value exactly when readRequestBearerToken skips the header
// (auth.NoAuthorization: no Authorization line, or one empty line); `[id]` never reads a `?token=`, so
// an unknown key there always came from the header.
func (s *Server) answerUnknownKey(_ string, _ *http.Request, err error) error {
	// PROBE: the pre-change behaviour (every unknown key handed back, nothing counted), so CI shows
	// which new tests are red without the change. Replaced by the real decision in the next commit.
	return err
}
