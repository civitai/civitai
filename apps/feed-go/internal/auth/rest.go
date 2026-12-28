package auth

// API credentials on the public REST route `GET /api/v1/models/[id]` (FEED_GO_V1_BEARER_AUTH; DESIGN.md
// §16.10): a PublicEndpoint (src/server/utils/endpoint-helpers.ts, which reads no session) behind
// withBlockScope (src/server/middleware/block-scope.middleware.ts), which reads an `Authorization:
// Bearer` value of its own. The list route (`GET /api/v1/models`) reads its credential with
// ListCredential (FEED_GO_V1_MODELS_SERVE_CREDENTIAL; DESIGN.md §16.12), on the public route only.

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// Sample credentials: what the Node sampler sends in place of a key (src/server/trpc/
// feed-go-shadow-credential.ts), so a shadow sample can be resolved here without the key ever leaving
// the Node app. It is read only off a sample's context (WithSampleCredential), never off a header of a
// public request.
const (
	// SampleCredentialNone: the credential gave no bearer (no `Bearer ` value, or an empty one).
	SampleCredentialNone = "none"
	// SampleCredentialProvider: a token holding `:` (a provider download token): no session.
	SampleCredentialProvider = "provider"
	// SampleCredentialService: the orchestrator service token: no session.
	SampleCredentialService = "service"
	// SampleCredentialDotted: a bearer holding `.` (a block JWT, or what may be one).
	SampleCredentialDotted = "dotted"
	// SampleCredentialKeyPrefix precedes generateSecretHash of an ordinary key: the principal cache key.
	SampleCredentialKeyPrefix = "key:"
)

type sampleCredentialKey struct{}

// WithSampleCredential records the sampler's description of a sample's credential on its context: the
// context of the request rebuilt from the sample, which is where DetailCredential reads it (the compute's own context is the comparison's, not the request's).
func WithSampleCredential(ctx context.Context, desc string) context.Context {
	return context.WithValue(ctx, sampleCredentialKey{}, desc)
}

// sampleCredentialOf is the description on the request's own context (WithSampleCredential).
func sampleCredentialOf(req *http.Request) (string, bool) {
	v, ok := req.Context().Value(sampleCredentialKey{}).(string)
	return v, ok
}

// sampleKeyHash is the hash of a `key:` description: 128 lowercase hex digits, the SHA-512 hex
// generateSecretHash writes. Anything else is no description this service reads.
func sampleKeyHash(desc string) (string, bool) {
	h, ok := strings.CutPrefix(desc, SampleCredentialKeyPrefix)
	if !ok || len(h) != 128 {
		return "", false
	}
	for i := 0; i < len(h); i++ {
		if c := h[i]; (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return "", false
		}
	}
	return h, true
}

// DetailCredential decides an `[id]` request's Authorization header as withBlockScope does. nil means
// Node answers the request as PublicEndpoint does for any caller (the anonymous body; the headers
// follow requestCarriesCallerCredentials) with no side effect this service skips; otherwise the
// fallback.
//
// withBlockScope reads a bearer only from a header that starts with `bearer ` in any case
// (`authHeader.slice(7).trim()`); a `?token=` and any other header value are left to PublicEndpoint,
// which reads no session. A bearer that is a block JWT is verified (not ported: any bearer holding `.`
// falls back, `v1-models-block-token`); any other bearer, while the hub-token path is on, is resolved
// with getSessionFromBearerToken, which may write the key's `lastUsedAt` (and reads the primary on a
// key the principal cache does not hold) and then, for a personal or system key, hands the request to
// PublicEndpoint whatever the user. So such a bearer is answered only when its principal-cache entry
// is read here as getSessionFromBearerToken would read it with no write due (readPrincipal; with
// FEED_GO_BEARER_KEY_MISS_FILL a miss is read from the primary and filled first, as the app does; with
// FEED_GO_BEARER_LAST_USED_WRITE a due write is made here, as the app makes it, and answered).
//
// A hub OAuth token (an app block's own client) is the one bearer withBlockScope turns into block
// claims: getSessionFromBearerToken gives it an `oauth` subject only when its ApiKey row has a
// clientId. readPrincipal answers only an entry whose `clientId` is null and whose type is User or
// System (isCacheableApiKey), so every such token, cached or not, falls back
// (`bearer-key-uncacheable`, or the miss); TestDetailCredentialRefusesOAuthTokens holds it.
func (r *Resolver) DetailCredential(ctx context.Context, req *http.Request) error {
	return r.DetailCredentialWith(ctx, req, DetailOptions{})
}

// DetailOptions are the `[id]` route's credential switches (DetailCredentialWith).
type DetailOptions struct {
	// InnerSpace is FEED_GO_V1_MODELS_ID_SERVE_BEARER_SPACE: a bearer holding an ASCII space or tab
	// between other characters (`Bearer abc def`, `Bearer Bearer abc`) is read on as any other bearer
	// (its hash looked up as getSessionFromBearerToken looks it up) instead of handed back
	// (`bearer-malformed`). No key or token the app issues holds whitespace, so the lookup finds no
	// row: with the key-miss fill and FEED_GO_V1_ANSWER_UNKNOWN_KEY it is the unknown key Node hands to
	// PublicEndpoint (counted in feed_go_v1_unknown_key_total), and without them the miss.
	InnerSpace bool
	// Latin1 is FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1: a bearer holding a byte above 0x7f is read as
	// withBlockScope reads it (latin1Bearer) instead of handed back (`bearer-malformed`): Node reads the
	// header as latin-1, JS-trims it (which strips a leading or trailing 0xa0, NBSP) and hashes what is
	// left as UTF-8. What is left may be a real key (`Bearer k-full\xa0`), decided as any bearer; a key
	// still holding such a byte is no key the app issues, so its lookup finds no row: with the key-miss
	// fill and FEED_GO_V1_ANSWER_UNKNOWN_KEY it is the unknown key Node hands to PublicEndpoint. A control
	// byte (below 0x20 but tab, or 0x7f) left inside the bearer is still `bearer-malformed`.
	Latin1 bool
	// OAuthKey is FEED_GO_V1_MODELS_ID_SERVE_OAUTH_KEY: a principal-cache miss whose primary row the app
	// never caches (an OAuth client's key, an `Access` token) is read from that row (readPrincipalWith)
	// instead of handed back (`bearer-key-uncacheable`), and decided as withBlockScope decides it
	// (detailOAuthKey). It needs FEED_GO_BEARER_KEY_MISS_FILL (APIKeys.Primary).
	OAuthKey bool
}

// The `[id]` hand-backs of an OAuth client's key (DetailOptions.OAuthKey), the cases withBlockScope may
// turn into block claims or its 401, which the app still decides:
//
//   - `v1-models-block-oauth-dev`: a dev-tunnel client (`appdev-…`): resolveDevTunnelHubClaims may mint
//     claims;
//   - `v1-models-block-oauth-app`: the client has an AppBlock row (any status): approved block claims,
//     an owner's dev tunnel over an owned block, or a suspended app's 401;
//   - `v1-models-block-oauth-read`: the AppBlock read failed, or the primary is not configured.

// DevTunnelClientPrefix is DEV_TUNNEL_CLIENT_PREFIX (packages/civitai-auth/src/self-only-client.ts):
// the OAuth client a never-submitted app borrows in its author's dev tunnel.
const DevTunnelClientPrefix = "appdev-"

// sqlAppBlockForClient reads whether any AppBlock row names the OAuth client (`app_blocks.app_id`, the
// leading column of app_blocks_app_block_uniq), whatever its status or owner.
const sqlAppBlockForClient = `SELECT 1 FROM "app_blocks" WHERE "app_id" = $1 LIMIT 1`

// detailOAuthKey decides an uncacheable key (apiKey.uncacheable) on `[id]` as withBlockScope's
// resolveHubTokenClaims decides it: only a key whose subject is `oauth` (a clientId) can become block
// claims or its 401, and only through an AppBlock row naming that client (the approved block, the
// owner's dev tunnel over an owned block, the suspended app) or a dev-tunnel client id. Every other
// such key, an `Access` token with no client included, comes back null, and withBlockScope hands the
// request to PublicEndpoint: nil, the anonymous body. A client with an AppBlock row, a dev-tunnel
// client and a failed read are handed back. The read is broader than the app's (any status, any
// owner), so it can only hand back more than the app would turn into claims, never less.
func (k *APIKeys) detailOAuthKey(ctx context.Context, apiKey *cachedAPIKey) error {
	if !apiKey.oauthClient() {
		return nil
	}
	if strings.HasPrefix(apiKey.clientID, DevTunnelClientPrefix) {
		return fallback.New("v1-models-block-oauth-dev")
	}
	if k.Primary == nil {
		return fallback.New("v1-models-block-oauth-read")
	}
	timeout := k.ReadTimeout
	if timeout <= 0 {
		timeout = 400 * time.Millisecond
	}
	rctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	rows, err := k.Primary.Query(rctx, sqlAppBlockForClient, apiKey.clientID)
	if err != nil {
		return fallback.Wrap("v1-models-block-oauth-read", err)
	}
	defer rows.Close()
	found := rows.Next()
	if err := rows.Err(); err != nil {
		return fallback.Wrap("v1-models-block-oauth-read", err)
	}
	if found {
		return fallback.New("v1-models-block-oauth-app")
	}
	return nil
}

// DetailCredentialWith is DetailCredential with the switches opts turns on.
func (r *Resolver) DetailCredentialWith(ctx context.Context, req *http.Request, opts DetailOptions) error {
	if desc, ok := sampleCredentialOf(req); ok && r.APIKeys != nil {
		switch desc {
		case SampleCredentialNone, SampleCredentialProvider, SampleCredentialService:
			return nil
		case SampleCredentialDotted:
			return fallback.New("v1-models-block-token")
		}
		hash, ok := sampleKeyHash(desc)
		if !ok {
			return fallback.New("bearer-sample-credential")
		}
		_, err := r.APIKeys.readPrincipal(withSampleRead(ctx), hash, r.APIKeys.now())
		return err
	}
	if r.APIKeys == nil || credentialsRedacted(ctx) {
		if len(req.Header.Values("Authorization")) > 0 {
			return fallback.New("bearer-token")
		}
		return nil
	}
	values := req.Header.Values("Authorization")
	if len(values) > 1 {
		// Node keeps the first and discards the rest; a proxy in between may not. Not decided here.
		return fallback.New("bearer-multiple-headers")
	}
	if len(values) == 0 {
		return nil
	}
	token, isBearer, err := blockBearer(values[0], opts.Latin1)
	if err != nil || !isBearer || token == "" {
		return err
	}
	if strings.Contains(token, ".") {
		return fallback.New("v1-models-block-token")
	}
	k := r.APIKeys
	if strings.TrimSpace(k.Secret) == "" {
		return fallback.New("bearer-unconfigured")
	}
	// blockBearer let through printable ASCII and tab only (with Latin1, also a byte above 0x7f, as
	// UTF-8), and trimmed both ends: what fails plainToken here is a space or tab inside the token, which
	// InnerSpace reads on as Node does, or such a byte, which Latin1 reads on.
	if inner, high := tokenShape(token); (inner && !opts.InnerSpace) || (high && !opts.Latin1) {
		return fallback.New("bearer-malformed")
	}
	// getSessionFromBearerToken answers these without a lookup.
	if strings.Contains(token, ":") || k.isOrchestratorServiceToken(token) {
		return nil
	}
	ctx = r.withSignalClient(ctx, req)
	apiKey, err := k.readPrincipalWith(ctx, SecretHash(token, k.Secret), k.now(), opts.OAuthKey)
	if err != nil {
		return err
	}
	if apiKey.uncacheable {
		// Read only because OAuthKey asked for it.
		return k.detailOAuthKey(ctx, apiKey)
	}
	// withBlockScope's getSessionFromBearerToken reads the key's user; this route does not need it.
	r.noteKey(ctx, apiKey, false, nil, nil)
	return nil
}

// tokenShape reports what plainToken refuses in a trimmed bearer: an ASCII space or tab inside it
// (inner), and a character above 0x7f (high: a latin-1 byte, which latin1Bearer re-encoded as UTF-8).
func tokenShape(token string) (inner, high bool) {
	for i := 0; i < len(token); i++ {
		switch c := token[i]; {
		case c == ' ' || c == '\t':
			inner = true
		case c > 0x7e:
			high = true
		}
	}
	return inner, high
}

// The key classes of a credentialed list request (ListCredential), the class label of
// feed_go_v1_models_list_key_total: bounded, and never the key.
const (
	// ListKeyFull: a principal-cache hit for a full-scope personal key, handed back: Node searches as
	// its user. ListCredential always; ListCredentialViewer when the key's user could not be read here
	// (its own reason: `session-cache-miss`, `bearer-system-account`, ...).
	ListKeyFull = "full"
	// ListKeyFullViewer (ListCredentialViewer only): a full-scope personal key whose user was read, a
	// viewer the route decides on (FEED_GO_V1_MODELS_SERVE_SIGNED_IN: served as that viewer, or handed
	// back under a narrower `v1-models-signed-in-*` reason).
	ListKeyFullViewer = "full-viewer"
	// ListKeyFullNoSession (ListCredentialViewer only): a full-scope personal key that stands for no
	// session (getBearerTokenUser: a banned or memorialized user, the moderation account): answered
	// signed out, as a scoped key is.
	ListKeyFullNoSession = "full-no-session"
	// ListKeyScoped: a principal-cache hit for any other key (answered signed out, unless the query
	// names one of the caller's own lists).
	ListKeyScoped = "scoped"
	// ListKeyMiss: the principal cache holds no entry for the key (Node reads the primary), and with
	// FEED_GO_BEARER_KEY_MISS_FILL the primary read found no row or failed.
	ListKeyMiss = "miss"
	// ListKeyOther: everything else: no bearer at all, a provider or service token, a malformed or
	// repeated credential, and a cached entry Node would not answer from the cache (revoked, expiring,
	// uncacheable, a lastUsedAt write due, a shape not read here).
	ListKeyOther = "other"
	// ListKeyUncacheable (ListOptions.Uncacheable only): a key whose ApiKey row exists but which the app
	// never caches (an OAuth client's key, an `Access` token), read from the primary as the app reads it
	// on every request, with no write due: answered signed out, unless the query names an own list.
	// With the option off the same key is ListKeyOther (`bearer-key-uncacheable`).
	ListKeyUncacheable = "uncacheable"
)

// ListKeyClasses are the classes ListCredential reports, in the order the counter is seeded.
var ListKeyClasses = []string{ListKeyFull, ListKeyScoped, ListKeyMiss, ListKeyOther, ListKeyFullViewer, ListKeyFullNoSession, ListKeyUncacheable}

// ListOptions are the public list's credential switches (ListCredentialWith).
type ListOptions struct {
	// SignedIn is FEED_GO_V1_MODELS_SERVE_SIGNED_IN: ListCredentialViewer's reading of a full-scope
	// personal key.
	SignedIn bool
	// Uncacheable is FEED_GO_V1_MODELS_SERVE_OAUTH_KEY: a principal-cache miss whose primary row the app
	// never caches (an OAuth client's key, an `Access` token) is decided from that row
	// (readPrincipalWith), class ListKeyUncacheable, instead of `bearer-key-uncacheable`. It needs
	// FEED_GO_BEARER_KEY_MISS_FILL (APIKeys.Primary): without the primary read every such key is still
	// the miss.
	Uncacheable bool
	// ScopedUser is FEED_GO_V1_MODELS_SERVE_OWN_LIST on a query naming an own list: a ListKeyScoped key
	// is also read as getSessionFromBearerToken and getBearerTokenUser read it (ListKey.ScopedUser,
	// ListKey.Scope), for the route's own-list decision. Off, a scoped key reads nothing past its
	// principal, as before.
	ScopedUser bool
	// NoSessionToken is FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER: a token getSessionFromBearerToken answers
	// with no session without a lookup (a per-provider download token holding `:`, the orchestrator
	// service token) is decided as signed out (class ListKeyOther, nil error) instead of handed back
	// (`v1-models-key-provider`, `v1-models-key-service`). resolveSession reads no cookie once there is
	// a bearer, so the request is Node's signed-out one.
	NoSessionToken bool
	// MalformedKey is FEED_GO_V1_MODELS_ANSWER_MALFORMED_KEY: an Authorization bearer holding a tab or a
	// byte above 0x7e (the only bytes outside printable ASCII an HTTP header value delivers here) is
	// decided as the key no ApiKey row matches (class ListKeyMiss, UnknownKey), instead of
	// `bearer-malformed`, when it is still malformed after JS's trim (jsTrimLatin1): Node hashed
	// `key.trim()` and read the principal cache and the primary like any key; an API key is generated
	// printable ASCII, so no row holds that hash, and getSessionFromBearerToken answered no session. A
	// tab or NBSP only AROUND a well-formed key is trimmed there, so that key authenticates: still
	// `bearer-malformed`, handed back. A `?token=` is not decided so (the query is echoed in
	// metadata.nextPage).
	MalformedKey bool
}

// ListKey is ListCredentialKey's reading of a list request's API credential.
type ListKey struct {
	// Class is the key class (ListKeyClasses).
	Class string
	// User is a full-scope personal key's user (ListOptions.SignedIn, class ListKeyFullViewer).
	User *SessionUser
	// ScopedUser and Scope are a scoped key's session user and its token scope bits (ListOptions.
	// ScopedUser, class ListKeyScoped). ScopedUser is nil when the key stands for no session: a
	// client-credentials or runner token (getSessionFromBearerToken refuses it), a banned or
	// memorialized user, the moderation account (getBearerTokenUser). Its moderator flag is the
	// session's: withModeratorRightsFor withholds it from such a key, which the route applies.
	ScopedUser *SessionUser
	Scope      int64
	// ScopedRead reports whether ScopedUser and Scope were read.
	ScopedRead bool
}

// ListCredential decides the API credential of a public `GET /api/v1/models` request (one carrying
// an Authorization header or a `?token=` value) as MixedAuthEndpoint reads it, and reports its key
// class. nil means Node answers the request with the signed-out body (searchViewer gives the search
// no viewer); every other answer is a fallback.
//
// MixedAuthEndpoint calls getApiAuthSession({ whenBanned: 'refuse', scope: MODEL_VIEW_SCOPE }).
// resolveSession reads the credential with readRequestBearerToken (listBearer) and, when there is one,
// takes its session from getSessionFromBearerToken alone: the cookies are not read. The handler then
// hands runModelSearch searchViewer's viewer, which is undefined for every credential other than a
// session or a full-scope personal key, unless the viewer kept moderator rights (only the system
// user, id -1, on its own read-only keys: withholdsModerator) or the query names the caller's own
// `hidden`, `followed` or `favorites` list (the route hands those back after this read:
// ListOwnListKeys). So:
//
//   - a full-scope personal key: `v1-models-key-full` (its search runs as the user; served only by
//     ListCredentialViewer's caller, FEED_GO_V1_MODELS_SERVE_SIGNED_IN);
//   - any other key the principal cache holds with no write due (readPrincipal): nil. That is a scoped
//     or System key, a client-credentials or runner key (getSessionFromBearerToken refuses it: no
//     session), a banned or memorialized user's key (getBearerTokenUser: no session; a bearer session
//     never reaches getApiAuthSession's banned 403), and one short of MODEL_VIEW_SCOPE (signed out under
//     REST_SCOPE_ENFORCE=enforce, the user as a non-full credential otherwise: the same body). The
//     system user's keys never get here: readPrincipal refuses a userId below 1;
//   - a key the principal cache does not hold, a due lastUsedAt write, and every other readPrincipal
//     refusal: its own reason (`bearer-key-cache-miss`, `bearer-last-used`, ...);
//   - a token holding `:` (`v1-models-key-provider`) and the orchestrator service token
//     (`v1-models-key-service`): no session in Node either, but handed back;
//   - no bearer (`v1-models-key-none`): Node resolves the cookies, not read here;
//   - several Authorization lines (`bearer-multiple-headers`), a token holding a byte outside
//     printable ASCII or a space (`bearer-malformed`), no NEXTAUTH_SECRET (`bearer-unconfigured`).
//
// A `?token=` equal to the webhook token is no bearer to Node (resolveSession then reads the cookies),
// and this service does not hold that secret. It needs none: a principal-cache hit proves the value is
// an API key, and for a key that is not full-scope Node's answer is the signed-out body either way; a
// miss falls back. Nothing is logged, and nothing written but a miss's principal-cache fill with
// FEED_GO_BEARER_KEY_MISS_FILL (readPrincipal; a filled key is then classed as a hit) and a due
// lastUsedAt with FEED_GO_BEARER_LAST_USED_WRITE (as getSessionFromBearerToken writes it).
func (r *Resolver) ListCredential(ctx context.Context, req *http.Request) (class string, err error) {
	class, _, err = r.ListCredentialWith(ctx, req, ListOptions{})
	return class, err
}

// ListCredentialViewer is ListCredential for FEED_GO_V1_MODELS_SERVE_SIGNED_IN: a full-scope personal
// key is not handed back `v1-models-key-full` but read as getBearerTokenUser reads its user (keyUser,
// the session cookie path's session entry): (ListKeyFullViewer, the user, nil) for a user, whom the
// route then decides on; (ListKeyFullNoSession, nil, nil) for a key that stands for no session (a
// banned or memorialized user, the moderation account: Node's body is the signed-out one); (ListKeyFull,
// nil, err) when the user is not read here (`session-cache-miss`, `bearer-system-account`, ...). The
// principal is read exactly once, as ListCredential reads it: the lastUsedAt write behaviour is
// ListCredential's. Every other key is decided as ListCredential decides it, with a nil user.
func (r *Resolver) ListCredentialViewer(ctx context.Context, req *http.Request) (class string, viewer *SessionUser, err error) {
	return r.ListCredentialWith(ctx, req, ListOptions{SignedIn: true})
}

// ListCredentialWith is ListCredential (opts.SignedIn false) and ListCredentialViewer (opts.SignedIn
// true), with opts.Uncacheable deciding a key the app never caches from its primary row.
//
// Such a key (getSessionFromBearerToken, src/server/auth/bearer-token.ts: the principal cache never
// holds it, so the app reads the ApiKey row from the primary on every request and caches nothing; the
// OauthConsent row it reads after is the spend limit alone) is never isFullScopeUserKey (an OAuth
// client's key has an `oauth` subject; an `Access` token is no `User` key), so searchViewer gives the
// search no viewer: withModeratorRightsFor withholds a moderator's rights from it (withholdsModerator
// keeps them only for the system user's read-only `apiKey` subject, and readPrincipal refuses that
// user). Node's
// body is the signed-out one, whatever its user, as for a scoped key: class ListKeyUncacheable, nil.
func (r *Resolver) ListCredentialWith(ctx context.Context, req *http.Request, opts ListOptions) (class string, viewer *SessionUser, err error) {
	opts.ScopedUser = false
	k, err := r.ListCredentialKey(ctx, req, opts)
	return k.Class, k.User, err
}

// ListCredentialKey is ListCredentialWith returning the whole reading (ListKey): with
// opts.ScopedUser, a scoped key's session user and scope too, read once the principal is (the
// principal is still read exactly once). A failed user read (`session-cache-miss`,
// `bearer-system-account`, ...) is returned as the error, with the class.
func (r *Resolver) ListCredentialKey(ctx context.Context, req *http.Request, opts ListOptions) (ListKey, error) {
	ctx = r.withSignalClient(ctx, req)
	class, apiKey, err := r.listPrincipal(ctx, req, opts.Uncacheable, opts.NoSessionToken, opts.MalformedKey)
	if err != nil {
		return ListKey{Class: class}, err
	}
	if class == ListKeyScoped {
		if !opts.ScopedUser {
			// getSessionFromBearerToken reads the key's user; the signed-out body does not need it.
			r.noteKey(ctx, apiKey, false, nil, nil)
			return ListKey{Class: class}, nil
		}
		k := ListKey{Class: class, Scope: apiKey.scope, ScopedRead: true}
		if apiKey.scope&scopeMintOnly != 0 {
			return k, nil
		}
		u, err := r.keyUser(ctx, apiKey)
		r.noteKey(ctx, apiKey, true, u, err)
		if err != nil {
			return ListKey{Class: class}, err
		}
		k.ScopedUser = u
		return k, nil
	}
	if class != ListKeyFull {
		return ListKey{Class: class}, nil
	}
	if !opts.SignedIn {
		// Handed back: the app resolves the key, and records it, itself.
		return ListKey{Class: ListKeyFull}, fallback.New("v1-models-key-full")
	}
	u, err := r.keyUser(ctx, apiKey)
	r.noteKey(ctx, apiKey, true, u, err)
	switch {
	case err != nil:
		return ListKey{Class: ListKeyFull}, err
	case u == nil:
		return ListKey{Class: ListKeyFullNoSession}, nil
	}
	return ListKey{Class: ListKeyFullViewer, User: u}, nil
}

// listPrincipal is ListCredential up to the principal read: the class with a nil error for a key
// decided as signed out (ListKeyScoped, or ListKeyUncacheable with uncacheable) or a full-scope
// personal key (ListKeyFull) or a scoped key (ListKeyScoped), each with its entry; otherwise the class
// and the fallback.
func (r *Resolver) listPrincipal(ctx context.Context, req *http.Request, uncacheable, noSessionToken, malformedKey bool) (class string, apiKey *cachedAPIKey, err error) {
	if r == nil || r.APIKeys == nil || credentialsRedacted(ctx) {
		return ListKeyOther, nil, fallback.New("bearer-token")
	}
	key, fromHeader, err := listToken(req)
	if err != nil {
		return ListKeyOther, nil, err
	}
	k := r.APIKeys
	if strings.TrimSpace(k.Secret) == "" {
		return ListKeyOther, nil, fallback.New("bearer-unconfigured")
	}
	if !plainToken(key) {
		// ListOptions.MalformedKey: getSessionFromBearerToken hashes `key.trim()`, so only a key still
		// malformed once JS-trimmed (jsTrimLatin1) matches no ApiKey row. A tab or NBSP around a
		// well-formed key is trimmed away there and the key authenticates: handed back here.
		if trimmed := jsTrimLatin1(key); malformedKey && fromHeader && headerDeliveredToken(key) && !plainToken(trimmed) {
			return ListKeyMiss, nil, unknownKeyError{fallback.New("bearer-malformed")}
		}
		return ListKeyOther, nil, fallback.New("bearer-malformed")
	}
	// getSessionFromBearerToken answers these two without a lookup: no session.
	if strings.Contains(key, ":") {
		if noSessionToken {
			return ListKeyOther, nil, nil
		}
		return ListKeyOther, nil, fallback.New("v1-models-key-provider")
	}
	if k.isOrchestratorServiceToken(key) {
		if noSessionToken {
			return ListKeyOther, nil, nil
		}
		return ListKeyOther, nil, fallback.New("v1-models-key-service")
	}
	apiKey, err = k.readPrincipalWith(ctx, SecretHash(key, k.Secret), k.now(), uncacheable)
	if err != nil {
		switch fallback.Reason(err) {
		case "bearer-key-cache-miss", "bearer-key-unknown", "bearer-key-miss-failed":
			return ListKeyMiss, nil, err
		}
		return ListKeyOther, nil, err
	}
	if apiKey.uncacheable {
		return ListKeyUncacheable, nil, nil
	}
	if apiKey.fullUserKey() {
		return ListKeyFull, apiKey, nil
	}
	return ListKeyScoped, apiKey, nil
}

// Token scope bits the list's own-list decision reads (packages/civitai-auth/src/token-scope.ts).
const (
	// ScopeModelsRead is TokenScope.ModelsRead (MODEL_VIEW_SCOPE's first bit; AIServicesRead the other).
	ScopeModelsRead int64 = 1 << 2
	// ScopeCollectionsRead is TokenScope.CollectionsRead (the handler's own-list check).
	ScopeCollectionsRead int64 = 1 << 17
)

// ListOwnListKeys are the list query keys that read the caller's own lists (authedOnlyOptions'
// `favorites` and `hidden`, and `followed`): searchViewer keeps the key's user as the viewer for any
// of them, and the handler's 401 for `favorites` / `hidden` depends on the user and the key's
// CollectionsRead scope. A credentialed request naming one, whatever its value, is handed back unless
// FEED_GO_V1_MODELS_SERVE_OWN_LIST answers it (the route's scopedOwnList).
var ListOwnListKeys = []string{"favorites", "hidden", "followed"}

// jsTrimLatin1 is String.prototype.trim over a header value's bytes as Node reads them (latin-1, one
// character per byte): of that range JS trims tab, LF, VT, FF, CR, space and NBSP (0xa0) from both
// ends (0x85 is no JS whitespace). A multi-byte UTF-8 NBSP (0xc2 0xa0) loses only its 0xa0 there, as
// here.
func jsTrimLatin1(s string) string {
	isJSSpace := func(c byte) bool {
		return c == '\t' || c == '\n' || c == '\v' || c == '\f' || c == '\r' || c == ' ' || c == 0xa0
	}
	start, end := 0, len(s)
	for start < end && isJSSpace(s[start]) {
		start++
	}
	for end > start && isJSSpace(s[end-1]) {
		end--
	}
	return s[start:end]
}

// headerDeliveredToken reports whether a bearer read from the Authorization header holds only bytes a
// header value delivers to a handler: printable ASCII, tab, and bytes above 0x7e (obs-text). Any other
// control byte or DEL is refused by the HTTP parser before a handler runs, in Node as here; such a token
// is not decided by ListOptions.MalformedKey.
func headerDeliveredToken(token string) bool {
	for i := 0; i < len(token); i++ {
		if c := token[i]; c != '\t' && (c < 0x21 || c == 0x7f) {
			return false
		}
	}
	return true
}

// ListKeyNone reports whether readRequestBearerToken reads no token from a list request that carries
// an Authorization header or a `?token=` (listBearer's `v1-models-key-none`): a header with no token
// part, or no header and an empty first `token` value. resolveSession then reads the cookies.
func ListKeyNone(req *http.Request) bool {
	_, err := listBearer(req)
	return fallback.Reason(err) == "v1-models-key-none"
}

// ListHeaderBearer reports whether readRequestBearerToken reads the list request's token from its
// Authorization header (listToken's fromHeader): one header line, not empty, whose second
// space-separated part (`header.split(' ')[1]`, whatever the scheme) is not empty. resolveSession then
// takes the session from getSessionFromBearerToken alone and never reads the cookies, so a session
// cookie beside such a header changes nothing Node answers. Every other shape is false: no header, or
// an empty one (the `?token=` is read then, and a webhook token there is no bearer, so the cookies are
// read), a header with no token part (the cookies are read), and several lines (not decided here:
// listBearer's `bearer-multiple-headers`).
func ListHeaderBearer(req *http.Request) bool {
	_, fromHeader, err := listToken(req)
	return err == nil && fromHeader
}

// listBearer is readRequestBearerToken for the list: the Authorization header when it is set and not
// empty (its second space-separated part, `header.split(' ')[1]`, whatever the scheme; a header with
// no second part, or an empty one, gives no token and the query is NOT read), else the first `token`
// query value as URLSearchParams.get reads it (firstQueryValue). An empty one, or none, is no bearer:
// `v1-models-key-none`.
func listBearer(req *http.Request) (string, error) {
	token, _, err := listToken(req)
	return token, err
}

// listToken is listBearer, also reporting whether the token came from the Authorization header
// (fromHeader) rather than the `?token=` query: the one reading both listBearer and ListHeaderBearer
// derive from, so the served shapes cannot drift from the parsed token.
func listToken(req *http.Request) (token string, fromHeader bool, err error) {
	values := req.Header.Values("Authorization")
	if len(values) > 1 {
		// Node keeps the first and discards the rest; a proxy in between may not. Not decided here.
		return "", false, fallback.New("bearer-multiple-headers")
	}
	if len(values) == 1 && values[0] != "" {
		parts := strings.Split(values[0], " ")
		if len(parts) < 2 || parts[1] == "" {
			return "", false, fallback.New("v1-models-key-none")
		}
		return parts[1], true, nil
	}
	if v, _ := firstQueryValue(req.URL.RawQuery, "token"); v != "" {
		return v, false, nil
	}
	return "", false, fallback.New("v1-models-key-none")
}

// blockBearer is withBlockScope's bearer: the header lowercased starts with `bearer `, and the bearer
// is the rest, JS-trimmed. Node reads a header as latin-1 and JS's trim also strips non-ASCII space,
// so a rest holding a byte outside printable ASCII and tab is malformed here. A header that does not
// start with `bearer ` (in ASCII; no latin-1 letter lowercases to one of its letters) is no bearer.
//
// With latin1 (DetailOptions.Latin1) the rest is read as Node reads it instead (latin1Bearer).
func blockBearer(h string, latin1 bool) (token string, isBearer bool, err error) {
	const prefix = "bearer "
	if len(h) < len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) || !isASCII(h[:len(prefix)]) {
		return "", false, nil
	}
	rest := h[len(prefix):]
	if latin1 {
		token, err := latin1Bearer(rest)
		return token, true, err
	}
	for i := 0; i < len(rest); i++ {
		if c := rest[i]; c != '\t' && (c < 0x20 || c > 0x7e) {
			return "", true, fallback.New("bearer-malformed")
		}
	}
	return strings.Trim(rest, " \t"), true, nil
}

// latin1Bearer is withBlockScope's `authHeader.slice(7).trim()` over the bytes after `bearer `: Node's
// http parser decodes a header value as latin-1 (one character per byte), and String.prototype.trim
// strips, of the latin-1 range, tab, LF, VT, FF, CR, space and NBSP (0xa0) from both ends; 0x85 is not
// JS whitespace. The trimmed characters are returned UTF-8 encoded, as generateSecretHash hashes them
// (`createHash('sha512').update(key + secret)`, in effect). A control character left (below 0x20 but tab,
// or 0x7f) is `bearer-malformed`: not decided here.
func latin1Bearer(rest string) (string, error) {
	isJSSpace := func(c byte) bool {
		return c == '\t' || c == '\n' || c == '\v' || c == '\f' || c == '\r' || c == ' ' || c == 0xa0
	}
	start, end := 0, len(rest)
	for start < end && isJSSpace(rest[start]) {
		start++
	}
	for end > start && isJSSpace(rest[end-1]) {
		end--
	}
	var b strings.Builder
	for i := start; i < end; i++ {
		c := rest[i]
		if (c < 0x20 && c != '\t') || c == 0x7f {
			return "", fallback.New("bearer-malformed")
		}
		b.WriteRune(rune(c))
	}
	return b.String(), nil
}

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}
