package v1models

import (
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
)

// ListViewer is the signed-in viewer a public `GET /api/v1/models` request is answered for
// (FEED_GO_V1_MODELS_SERVE_SIGNED_IN; DESIGN.md §16.14): the user searchViewer hands runModelSearch for
// a session or a full-scope personal key. The server decides who gets here: never a moderator, never a
// query naming one of the caller's own lists, never a banned user (each handed back first).
//
// What the viewer changes on Node's list, and so here (every other read is the signed-out one):
//
//   - getModelsRaw's `disablePoi`, `disableMinor` and `excludedTagIds` clauses admit the viewer's own
//     models (`OR mm."userId" = <viewer>`, RawQuery); the transform still drops an excluded-tag model,
//     the viewer's own included, as Node's does;
//   - getShowcaseImageFilter passes the viewer's own images (versionParts.showsImage);
//   - the metric privacy of the viewer's own models is bypassed (isOwner), and their owner is never a
//     membership candidate;
//   - runModelSearch picks each version's primary file with the viewer's file preferences
//     (FilePreferences).
//
// enforceBlockedBrowsingTagsForModels' own-scope (a `username` filter naming the viewer) is ported only
// with Config.ServeOwnUsername (FEED_GO_V1_MODELS_SERVE_OWN_USERNAME): the addons' excluded tags are
// then left out of the input (withVersionsInput.ownScoped), as applyAddonExclusions leaves them out.
// Off, ServeList hands it back (`v1-models-signed-in-own-username`); on, a viewer whose username is not
// ASCII is compared as JS lowercases it (ownUsername).
type ListViewer struct {
	// ID is the user id (never 0).
	ID int
	// Username is the session's username, for the own-scope check.
	Username string
	// FilePreferences is the merged file preferences (FilePreferences); nil for the defaults.
	FilePreferences map[string]string
	// NoOwnerView is set for a scoped key's own list (the route's `ownerView` false,
	// isSessionOrFullUserKey): the user lists as the viewer, but not as the owner of their POI and
	// taken-down models, nor of their minor-flagged ones (getModelsRaw's moderationOwnerId).
	NoOwnerView bool
}

// FilePreferences is runModelSearch's `{ ...defaultFilePreferences.metadata, ...user?.filePreferences }`
// over the session user's `filePreferences` (raw, present as the session entry holds it), restricted
// to the keys getPrimaryFile scores (preferenceWeight): absent or null is the defaults; an object
// overrides each scored key it holds with a string. ok is false for a value whose spread this service
// does not reproduce exactly: anything but an object, or an object holding a scored key whose value is
// not a string (JS then compares that value with `===`, which a file's string metadata never equals,
// while a null in the file's metadata would). Keys getPrimaryFile does not score change nothing.
func FilePreferences(raw any, present bool) (map[string]string, bool) {
	if !present || raw == nil {
		return nil, true
	}
	m, isMap := raw.(map[string]any)
	if !isMap {
		return nil, false
	}
	var out map[string]string
	for _, w := range preferenceWeights {
		v, has := m[w.key]
		if !has {
			continue
		}
		s, isString := v.(string)
		if !isString {
			return nil, false
		}
		if s == defaultFilePreferences[w.key] {
			continue
		}
		if out == nil {
			out = make(map[string]string, len(defaultFilePreferences))
			for k, d := range defaultFilePreferences {
				out[k] = d
			}
		}
		out[w.key] = s
	}
	return out, true
}

// errSignedInOwnUsername is the hand-back of a signed-in list request whose `username` filter may name
// the viewer: enforceBlockedBrowsingTagsForModels then skips the addon tag exclusions
// (isViewerUsername), which is not ported.
func errSignedInOwnUsername() error { return fallback.New("v1-models-signed-in-own-username") }

// ownUsername is isViewerUsername(viewer, username) exactly (src/utils/is-viewer.ts: the viewer's username
// with JS toLowerCase, compared with the list's postgresSlugify'd filter, which is ASCII and lowercase):
// applyAddonExclusions (src/server/services/blocked-browsing-tags.service.ts) then leaves the addons'
// excluded tags out of the input (isOwnScoped). JS toLowerCase maps a non-ASCII character to ASCII only for
// U+212A KELVIN SIGN (to "k"); U+0130 lowercases to "i" plus a combining dot, never ASCII, and every other
// non-ASCII character stays non-ASCII (measured over every code point, audit round 1 on #11188). So any other
// non-ASCII character can never equal the ASCII filter: not the viewer's own username.
func ownUsername(v *ListViewer, username string) bool {
	if v == nil || username == "" || v.Username == "" {
		return false
	}
	lower, ok := jsLowerToASCII(v.Username)
	return ok && lower == username
}

// jsLowerToASCII is JS toLowerCase for a string that can lower to ASCII: A-Z folded, U+212A to "k", other
// ASCII kept; ok is false when any other non-ASCII character is present (its lowercase is not ASCII).
func jsLowerToASCII(s string) (string, bool) {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r == '\u212A':
			b.WriteByte('k')
		case r >= 'A' && r <= 'Z':
			b.WriteRune(r + ('a' - 'A'))
		case r < 0x80:
			b.WriteRune(r)
		default:
			return "", false
		}
	}
	return b.String(), true
}

// ownScoped is isViewerUsername(viewer, username) for the list's `username` filter (postgresSlugify'd:
// ASCII, lowercase), or a viewer whose username is not ASCII (JS's toLowerCase of it is not always
// Go's), which is then treated as possibly the viewer's. "" names nobody.
func ownScoped(v *ListViewer, username string) bool {
	if v == nil || username == "" {
		return false
	}
	if !feed.IsASCII(v.Username) {
		return true
	}
	return v.Username != "" && strings.ToLower(v.Username) == username
}
