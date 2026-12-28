package auth

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/authhub"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// SessionUser is the part of the hydrated session user this procedure reads.
type SessionUser struct {
	ID          int
	Username    string
	IsModerator bool
	Banned      bool
	// Memorialized is `memorialized === true`: the account's holder has died (refusesMemorializedSession).
	Memorialized bool
	// APIKey is set when the viewer came from an API key rather than a session cookie: the app then
	// accepts the request whatever its Origin (createContext's isBearerAuth).
	APIKey bool
	// APIKeyID is the API key's row id when APIKey is set (createContext's `apiKeyId`; 0 when the
	// principal entry holds none that reads as a positive integer): the caller rate limit's bucket.
	APIKeyID int
	// The Flipt targeting properties buildFliptContext reads off the session user (fliptuser.Target):
	// Tier is `tier` (nil when absent or not a string), IsEarlyAdopter and AppBuilderApproved are
	// `isEarlyAdopter` / `appBuilderApproved` (true only when the boolean true), Onboarding is
	// `onboarding` (0 when absent, a string, or not an integer).
	Tier               *string
	IsEarlyAdopter     bool
	AppBuilderApproved bool
	Onboarding         int
	// BrowsingLevel and ShowNsfw are the saved `browsingLevel` (0 when absent or null) and `showNsfw`
	// (true only when the boolean true) getServerBrowsingLevel reads off the session user.
	// BrowsingPrefsUnread is set when either holds a value of another kind (a string, a fraction, a
	// negative level): JavaScript's truthiness of it is not reproduced, so a reader falls back.
	BrowsingLevel       int
	ShowNsfw            bool
	BrowsingPrefsUnread bool

	// raw is the cached session entry, for the bearer checks that read more of it.
	raw map[string]any
}

// FilePreferences is the session user's `filePreferences` as the session entry holds it (the value
// Node's session user carries: packages/civitai-auth SessionUser.filePreferences), and whether the
// entry holds the key at all. Read as is: v1models.FilePreferences decides it.
func (u *SessionUser) FilePreferences() (any, bool) {
	if u == nil || u.raw == nil {
		return nil, false
	}
	v, ok := u.raw["filePreferences"]
	return v, ok
}

// FliptTarget is the user as Node's buildFliptContext reads it, read from the cached session entry
// (fliptuser.TargetFromSession): doubt names the first targeting property whose value is of a type
// Node's session does not carry (the caller must not evaluate then), "" otherwise. A user built
// without an entry (tests) is read from its fields, with no doubt.
func (u *SessionUser) FliptTarget() (t fliptuser.Target, doubt string) {
	if u.raw == nil {
		return fliptuser.Target{
			ID: u.ID, IsModerator: u.IsModerator, Tier: u.Tier, IsEarlyAdopter: u.IsEarlyAdopter,
			AppBuilderApproved: u.AppBuilderApproved, InCreatorProgram: fliptuser.InCreatorProgram(u.Onboarding),
		}, ""
	}
	return fliptuser.TargetFromSession(u.ID, u.raw)
}

// WithoutModerator is u as applySessionScope hands it on when it withholds a moderator's rights
// (src/server/auth/session-scope.ts: `{ ...user, isModerator: false }`): a copy whose IsModerator is
// false and whose session entry reads `isModerator: false` too, so every later reader of it (the
// feed's viewer, FliptTarget's targeting context) sees a plain user. u itself, which the session
// cache and other requests may share, is never changed. nil and a user who is no moderator are
// returned as they are.
func (u *SessionUser) WithoutModerator() *SessionUser {
	if u == nil || !u.IsModerator {
		return u
	}
	out := *u
	out.IsModerator = false
	if u.raw != nil {
		raw := make(map[string]any, len(u.raw))
		for k, v := range u.raw {
			raw[k] = v
		}
		raw["isModerator"] = false
		out.raw = raw
	}
	return &out
}

// Deleted is JS truthiness of the cached session user's `deletedAt`, which protectedProcedure's
// requireSignedIn reads (a deleted user is UNAUTHORIZED there). known is false for a value whose
// truthiness this package does not read as JS does; absent is (false, true).
func (u *SessionUser) Deleted() (deleted, known bool) {
	if u == nil || u.raw == nil {
		return false, true
	}
	return jsTruthy(u.raw["deletedAt"])
}

// Resolver turns a request into a viewer. It is deliberately narrow: any credential shape it does not
// handle exactly as the main app does (an API key it cannot decide, an uncached session user) is a
// fallback, never a guess. Session cookies are read as getHubSession reads them (readSessionToken in
// packages/civitai-auth/src/cookies.ts), API keys as getSessionFromBearerToken does (bearer.go): see
// Resolve.
type Resolver struct {
	Verifier   *Verifier
	Revocation *Revocation
	// Sessions reads `session:data2:<userId>` on the cache cluster (session-client.ts).
	Sessions *hydrate.PackedReader
	// CookieNames gives the session cookie names to look for on a request to a host, in the order the
	// main app reads them (e.g. `__Host-civ-token` then `__Secure-civ-token` in host mode): a site's
	// cookie mode picks them. Resolve reads the first one present.
	CookieNames func(host string) []string
	// OnSlot, when set, is told the cookie slot ("host" | "shared", see CookieSlot) of each session it resolves.
	OnSlot func(slot string)
	// SessionReadTimeout bounds the session-cache read (400ms in session-client.ts).
	SessionReadTimeout time.Duration
	// ModerationAccountID is CIVITAI_MODERATION_USER_ID (0 = unset): the shared moderation account,
	// which nobody signs in as. See IsModerationAccount.
	ModerationAccountID int
	// APIKeys resolves API keys (FEED_GO_BEARER_AUTH); nil keeps every API credential a `bearer-token`
	// fallback.
	APIKeys *APIKeys
	// HubFetch is FEED_GO_SESSION_HUB_FETCH (default off): on a session-cache miss for a session cookie,
	// fetch the session user from the auth hub (Hub) as the Node path does, instead of falling back
	// (`session-cache-miss`). A failed fetch still falls back: `session-hub-invalid` where Node would
	// resolve the session as invalid, `session-hub-unavailable` where it would be unavailable
	// (authhub.Reason). An API key's miss is fetched by HubByID instead, under its own switch.
	HubFetch bool
	Hub      *authhub.Client
	// HubByID, when set (FEED_GO_APIKEY_SESSION_HUB_FETCH, default off), reads an API key's user that
	// the session cache does not hold (a miss, or a cleared entry) from the auth hub by user id, as
	// getBearerTokenUser's getSessionUserById does (packages/civitai-auth/src/session-client.ts:217-253),
	// instead of falling back (`session-cache-miss`, `session-cache-cleared`). The hub's "no such user"
	// (authhub.ErrNoUser) is Node's null: the key stands for no session, signed out. Any other failed
	// fetch falls back `session-hub-by-id-unavailable` (Node answers signed out there too, but the
	// session may be fine: the app decides). A sample read never fetches (`session-cache-miss`). nil:
	// every such miss falls back as before.
	HubByID *authhub.ByID
	// OnHubByID, when set, is told each HubByID read's result (HubByIDResults).
	OnHubByID func(result string)
	// ClientSignals, when set (FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL), records the app's API-key client
	// signals for each public request whose personal API key is read here (clientsignal.go). nil:
	// nothing recorded.
	ClientSignals *ClientSignals
	// PersonalKeyAuth, when set (Flipt configured), counts each public request whose personal API key
	// is read here, behind its flag (keytransport.go). nil: nothing counted.
	PersonalKeyAuth *PersonalKeyAuth
}

// The results of a HubByID read (feed_go_apikey_session_hub_total's `result`): a user the hub
// answered, the hub's "no such user" (signed out), or any other failure (handed back).
const (
	HubByIDUser        = "user"
	HubByIDNoUser      = "no_user"
	HubByIDUnavailable = "unavailable"
)

// HubByIDResults lists every result, for seeding the counter.
var HubByIDResults = []string{HubByIDUser, HubByIDNoUser, HubByIDUnavailable}

// ModerationAccountUsername is MODERATION_ACCOUNT_USERNAME (packages/civitai-auth).
const ModerationAccountUsername = "CivitaiModeration"

// IsModerationAccount is isModerationAccountUser (packages/civitai-auth/src/moderation-account.ts):
// true for the shared moderation account, by its configured id (when configuredID > 0) or by its
// username in any casing, so a missing id still refuses it. The app's getHubSession refuses a session
// for that account (refuseModerationAccountSession): signed out.
func IsModerationAccount(id int, username string, configuredID int) bool {
	if configuredID > 0 && id == configuredID {
		return true
	}
	return strings.EqualFold(username, ModerationAccountUsername)
}

// Resolve returns the viewer, or nil when signed out. A non-nil error is always a fallback.
//
// An API credential is read first, as resolveSession does: when the request carries one
// (readRequestBearerToken), its answer is the request's, signed out included, and the cookies are never
// read. See resolveBearer.
//
// Otherwise the session token is the value of the first name in CookieNames(req.Host) that the request
// carries with a non-empty value, as readSessionToken does: presence alone picks the cookie, its
// validity is never consulted. When that token does not verify, is revoked, or names the moderation
// account, the request is signed out; the other slot's cookie is not tried, as getHubSession does not
// try it.
func (r *Resolver) Resolve(ctx context.Context, req *http.Request) (*SessionUser, error) {
	return r.ResolveWith(ctx, req, ResolveOptions{})
}

// ResolveOptions widens what Resolve decides for one caller.
type ResolveOptions struct {
	// Uncacheable is FEED_GO_SEARCH_SERVE_OAUTH_KEY (site search only): a principal-cache miss whose
	// primary row the app never caches (an OAuth client's key, an `Access` token) is read from that row
	// as getSessionFromBearerToken reads it on every request (readPrincipalWith), instead of
	// `bearer-key-uncacheable`. Such a key is never a full-scope personal key, so it comes back as the
	// `bearer-scoped-key` hand-back carrying the key with ScopedKey.Uncacheable set, for the caller to
	// decide. It needs the miss fill (APIKeys.Primary); without it the miss is `bearer-key-cache-miss`.
	Uncacheable bool
}

// ResolveWith is Resolve with opts.
func (r *Resolver) ResolveWith(ctx context.Context, req *http.Request, opts ResolveOptions) (*SessionUser, error) {
	u, err := r.resolve(r.withSignalClient(ctx, req), req, opts)
	if g, ok := ctx.Value(gateKey{}).(ResolveGate); ok {
		u, err = g(ctx, u, err)
	}
	if f, ok := ctx.Value(observerKey{}).(func(*SessionUser, error)); ok {
		f(u, err)
	}
	return u, err
}

// resolve is ResolveWith without the observer (WithResolveObserver).
func (r *Resolver) resolve(ctx context.Context, req *http.Request, opts ResolveOptions) (*SessionUser, error) {
	if m, ok := ctx.Value(resolvedKey{}).(*resolved); ok {
		return m.user, m.err
	}
	if r.APIKeys == nil || credentialsRedacted(ctx) {
		if HasAPICredential(req) {
			return nil, fallback.New("bearer-token")
		}
	} else {
		key, present, err := bearerToken(req)
		if err != nil {
			return nil, err
		}
		if present {
			return r.resolveBearer(ctx, key, opts.Uncacheable)
		}
	}
	// Several Cookie header lines are joined with "; ", as Node's http server joins them (and Next's
	// cookie parser joins an array), so a cookie on a later line is seen.
	cookie := strings.Join(req.Header.Values("Cookie"), "; ")
	var token, tokenCookie string
	var names []string
	if r.CookieNames != nil {
		names = r.CookieNames(req.Host)
	}
	for _, name := range names {
		if t := TokenFromCookieHeader(cookie, name); t != "" {
			token, tokenCookie = t, name
			break
		}
	}
	if token == "" {
		return nil, nil
	}
	claims, err := r.Verifier.Verify(ctx, token)
	if err != nil {
		return nil, nil // not a valid session: signed out, as getHubSession treats it
	}
	// session-verifier.ts isRevoked: the moderation account's token is revoked by its sub alone.
	if IsModerationAccount(claims.UserID(), "", r.ModerationAccountID) {
		return nil, nil
	}
	var readFailed bool
	if r.Revocation != nil {
		var revoked bool
		if revoked, readFailed = r.Revocation.Check(ctx, claims); revoked {
			return nil, nil
		}
	}
	u, err := r.sessionUser(ctx, claims, token)
	if err != nil {
		return nil, err
	}
	// getHubSession: refused by the resolved user's id or username.
	if IsModerationAccount(u.ID, u.Username, r.ModerationAccountID) {
		return nil, nil
	}
	// refusesMemorializedSession: a moderator's impersonation of a memorialized account still resolves.
	if u.Memorialized && claims.ImpersonatedBy == nil {
		return nil, nil
	}
	// Mirrors createSessionClient's confirmElevatedRevocation; the Node path decides.
	if readFailed && (u.IsModerator || claims.ImpersonatedBy != nil) {
		return nil, fallback.New("revocation-unconfirmed")
	}
	// getHubSession: an impersonation carries the user's view, never a moderator's (@civitai/auth
	// withoutModeratorPowers). After the check above, which judges the unstripped user as Node's
	// resolveSessionUser does.
	if claims.ImpersonatedBy != nil {
		u.IsModerator = false
	}
	if r.OnSlot != nil {
		r.OnSlot(CookieSlot(tokenCookie))
	}
	return u, nil
}

// user is the session user an API key's userId stands for: getSessionUserById. (nil, nil) is the
// hub's "no such user" (HubByID only): no session.
func (r *Resolver) user(ctx context.Context, id int) (*SessionUser, error) {
	m, ok := r.cachedSession(ctx, id)
	if ok {
		u, err := SessionUserFrom(id, m)
		// readCachedUser reads a cleared entry as a miss, which getSessionUserById fetches.
		if fallback.Reason(err) != "session-cache-cleared" || r.HubByID == nil || sampleRead(ctx) {
			return u, err
		}
	} else if r.HubByID == nil || sampleRead(ctx) {
		return nil, fallback.New("session-cache-miss")
	}
	m, err := r.HubByID.Identity(ctx, id)
	switch {
	case errors.Is(err, authhub.ErrNoUser):
		r.observeHubByID(HubByIDNoUser)
		return nil, nil
	case err != nil:
		r.observeHubByID(HubByIDUnavailable)
		return nil, fallback.Wrap("session-hub-by-id-unavailable", err)
	}
	r.observeHubByID(HubByIDUser)
	// The hub's user is read as a cached one, so its id must still be the key's user's.
	return SessionUserFrom(id, m)
}

func (r *Resolver) observeHubByID(result string) {
	if r.OnHubByID != nil {
		r.OnHubByID(result)
	}
}

// sessionUser is user for a session cookie's token: resolveSessionUser
// (packages/civitai-auth/src/session-client.ts:159-196) fetches a miss (or a failed read) from the hub.
func (r *Resolver) sessionUser(ctx context.Context, claims *Claims, token string) (*SessionUser, error) {
	id := claims.UserID()
	if m, ok := r.cachedSession(ctx, id); ok {
		return SessionUserFrom(id, m)
	}
	if !r.HubFetch || r.Hub == nil {
		return nil, fallback.New("session-cache-miss")
	}
	m, err := r.Hub.Identity(ctx, id, claims.Iss, token)
	if err != nil {
		if authhub.Reason(err) == authhub.ReasonInvalid {
			return nil, fallback.Wrap("session-hub-invalid", err)
		}
		return nil, fallback.Wrap("session-hub-unavailable", err)
	}
	// The hub's user is read as a cached one, so its id must still be the token's.
	return SessionUserFrom(id, m)
}

// cachedSession reads `session:data2:<id>` within SessionReadTimeout; false on a miss, a NotFound entry
// or a failed read.
func (r *Resolver) cachedSession(ctx context.Context, id int) (map[string]any, bool) {
	timeout := r.SessionReadTimeout
	if timeout == 0 {
		timeout = 400 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	got := r.Sessions.Get(ctx, "session:data2", []int{id}, 0)
	e, ok := got[id]
	if !ok || e.NotFound {
		return nil, false
	}
	return e.Value, true
}

// SessionUserFrom reads a cached session user. An entry carrying `clearedAt` is a cleared session the
// Node path ignores (and refetches): a fallback here.
func SessionUserFrom(id int, m map[string]any) (*SessionUser, error) {
	if _, cleared := m["clearedAt"]; cleared {
		return nil, fallback.New("session-cache-cleared")
	}
	if v, ok := m["id"]; ok {
		if n, ok := hydrate.Int(v); !ok || n != id {
			// Never serve one user's session data as another's.
			return nil, fallback.Newf("session-id-mismatch", "%s", strconv.Itoa(id))
		}
	}
	u := &SessionUser{ID: id, raw: m}
	u.Username, _ = m["username"].(string)
	u.IsModerator, _ = m["isModerator"].(bool)
	if t, ok := m["tier"].(string); ok {
		u.Tier = &t
	}
	u.IsEarlyAdopter, _ = m["isEarlyAdopter"].(bool)
	u.AppBuilderApproved, _ = m["appBuilderApproved"].(bool)
	// A number only: hydrate.Int also reads a numeric string, which Node's bitwise test never matches.
	if v, ok := m["onboarding"]; ok {
		if _, isStr := v.(string); !isStr {
			u.Onboarding, _ = hydrate.Int(v)
		}
	}
	if b, ok := m["bannedAt"]; ok && b != nil {
		u.Banned = true
	}
	u.Memorialized, _ = m["memorialized"].(bool)
	readBrowsingPrefs(u, m)
	return u, nil
}

// readBrowsingPrefs fills the saved browsing level and showNsfw: a number (not a numeric string) that
// is a non-negative integer for the level, a boolean for showNsfw; absent or nil reads as unset.
func readBrowsingPrefs(u *SessionUser, m map[string]any) {
	if v, ok := m["browsingLevel"]; ok && v != nil {
		n, isInt := hydrate.Int(v)
		if _, isStr := v.(string); isStr || !isInt || n < 0 {
			u.BrowsingPrefsUnread = true
		} else {
			u.BrowsingLevel = n
		}
	}
	if v, ok := m["showNsfw"]; ok && v != nil {
		b, isBool := v.(bool)
		if !isBool {
			u.BrowsingPrefsUnread = true
		} else {
			u.ShowNsfw = b
		}
	}
}

// FixedCookieNames is a CookieNames that gives the same names for every host.
func FixedCookieNames(names ...string) func(string) []string {
	return func(string) []string { return names }
}

// CookieSlot is the slot a session cookie name belongs to: "host" for the host-only `__Host-` name, else
// "shared". Without the secure prefixes (dev) both slots share one name, which counts as "shared".
func CookieSlot(name string) string {
	if strings.HasPrefix(name, "__Host-") {
		return "host"
	}
	return "shared"
}
