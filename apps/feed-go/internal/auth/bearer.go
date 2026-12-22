package auth

// API-key (bearer) credentials, resolved as the main app resolves them for the tRPC procedures this
// service serves: readRequestBearerToken (src/server/auth/request-bearer-token.ts), then
// getSessionFromBearerToken and getBearerTokenUser (src/server/auth/bearer-token.ts), then
// createContext / enforceTokenScope (src/server/createContext.ts,
// src/server/services/oauth/enforce-token-scope.ts). DESIGN.md §4.2 has the rule table.
//
// Only what this service can decide with the main app's own data, at the same freshness, is decided
// here: a key served from the app's own short-lived Redis copy of its ApiKey row (the principal
// cache, src/server/auth/api-key-principal-cache.ts), whose user is in the shared session cache, and
// that the app would answer with the same viewer a cookie session gets. A key the cache does not hold
// is read from the primary database and cached exactly as the app does it only with
// FEED_GO_BEARER_KEY_MISS_FILL (APIKeys.Primary; otherwise `bearer-key-cache-miss`), and then decided
// as a hit. The hourly lastUsedAt write the app makes for such a key (cached or just filled) is made
// here too, as the app makes it, only with FEED_GO_BEARER_LAST_USED_WRITE (APIKeys.LastUsed; otherwise
// `bearer-last-used`). Every other case — a system account's write key (the app reads the primary), a
// scoped or non-personal key (the app withholds owner and moderator views, which the ported feeds do
// not model) — is a fallback.

import (
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/redis/go-redis/v9"
	"golang.org/x/sync/singleflight"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// APIKeyPrincipalKey is REDIS_KEYS.CACHES.API_KEY_PRINCIPAL (packages/civitai-redis/src/client.ts): the
// principal cache's key prefix, `${prefix}:${hash}`, on the cache cluster.
const APIKeyPrincipalKey = "packed:caches:api-key-principal" //nolint:gosec // G101: a Redis key prefix, not a credential

// APIKeyPrincipalTTL is API_KEY_PRINCIPAL_TTL_SECONDS: a filled entry expires this long after its
// lookup began (absolute, PXAT), or at the key's own expiresAt if sooner (cacheApiKey).
const APIKeyPrincipalTTL = 30 * time.Second

// APIKeyPrincipalCache is the principal cache's `cache` label on feed_go_cache_miss_total (a miss this
// service read from the primary: computed, or error) and feed_go_cache_writes_total (its fill).
const APIKeyPrincipalCache = "api-key-principal" //nolint:gosec // G101: a metric label value, not a credential

// DefaultKeyFillTimeout bounds a principal-cache miss's primary read and entry write together. Past it
// the request falls back (`bearer-key-miss-failed`).
const DefaultKeyFillTimeout = time.Second

// DefaultMaxKeyFills is how many principal-cache fills one process runs at once (APIKeys.MaxFills 0):
// fills share the small primary pool with the write-back caches' miss reads, so a burst of cold keys
// must not take all of it. A miss past it is not read and falls back (`bearer-key-cache-miss`), as it
// does with the switch off; a request joining a fill already running for its key takes no slot.
const DefaultMaxKeyFills = 2

// LastUsedDebounce is API_KEY_LAST_USED_DEBOUNCE_SECONDS: claimLastUsedWrite writes `lastUsedAt` when the
// cached value is null or older than this, and its claim marker lives this long.
const LastUsedDebounce = time.Hour

// APIKeyLastUsedKey is REDIS_KEYS.CACHES.API_KEY_LAST_USED (packages/civitai-redis/src/client.ts): the
// claim marker's key prefix, `${prefix}:${apiKeyId}`, on the cache cluster, holding the string `1`.
const APIKeyLastUsedKey = "caches:api-key-last-used" //nolint:gosec // G101: a Redis key prefix, not a credential

// DefaultLastUsedTimeout bounds one lastUsedAt write: a write past it is abandoned, counted failed, and
// its claim released, as the app releases a failed one.
const DefaultLastUsedTimeout = 3 * time.Second

// MaxLastUsedInFlight bounds the lastUsedAt writes one process runs at once. A due write past it is not
// claimed and the request falls back (`bearer-last-used-busy`), so a stalled primary cannot pile up
// goroutines; the app then makes the write.
const MaxLastUsedInFlight = 32

// The results of a due lastUsedAt write (feed_go_bearer_last_used_total's `result`): written (the row
// updated), failed (the update failed or matched no row; the claim was released), nx_lost (another
// request, here or in the app, holds the hour's claim: no write, as in the app), busy
// (MaxLastUsedInFlight reached: handed back unclaimed).
const (
	LastUsedWritten = "written"
	LastUsedFailed  = "failed"
	LastUsedNXLost  = "nx_lost"
	LastUsedBusy    = "busy"
)

// LastUsedResults lists every result, for seeding the counter.
var LastUsedResults = []string{LastUsedWritten, LastUsedFailed, LastUsedNXLost, LastUsedBusy}

// PrincipalKeyHashField is the principal-cache entry's member beside `apiKey` that names the key the
// entry was written for: its SecretHash (the lowercase hex the entry's own cache key ends in), packed
// as a string. An entry is used only for the key it names.
const PrincipalKeyHashField = "keyHash"

// The results of the entry's key-hash check (feed_go_bearer_key_hash_total's `result`): mismatch (the
// entry names another key: handed back, `bearer-key-hash-mismatch`), missing_accepted (the entry names
// no key, written by a build that does not write the field: used, as before), missing_refused (the same,
// with RequireKeyHash: handed back, `bearer-key-hash-missing`). An entry naming its own key is not
// counted.
const (
	KeyHashMismatch        = "mismatch"
	KeyHashMissingAccepted = "missing_accepted"
	KeyHashMissingRefused  = "missing_refused"
)

// KeyHashResults lists every result, for seeding the counter.
var KeyHashResults = []string{KeyHashMismatch, KeyHashMissingAccepted, KeyHashMissingRefused}

// Execer runs one statement: a *pgxpool.Pool.
type Execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// sqlTouchLastUsed is getSessionFromBearerToken's write, `dbWrite.apiKey.update({ where: { id }, data:
// { lastUsedAt: now } })`, on the primary. A missing row is Prisma's P2025, a failed write.
const sqlTouchLastUsed = `UPDATE "ApiKey" SET "lastUsedAt" = $1 WHERE "id" = $2`

// BearerClockMargin is how far from a time boundary the app's decision must be for this service to
// take it: a key whose expiry, or whose `lastUsedAt` debounce, ends within this margin of now falls
// back, because the app's pod reads its own clock.
const BearerClockMargin = 5 * time.Second

// Token scope bits (packages/civitai-auth/src/token-scope.ts).
const (
	// ScopeFull is TokenScope.Full, bits 0..24.
	ScopeFull int64 = 1<<25 - 1
	// ScopeReadOnly is TokenScopePresets.ReadOnly: UserRead, ModelsRead, MediaRead, ArticlesRead,
	// BountiesRead, BuzzRead, CollectionsRead, AIServicesRead, NotificationsRead, VaultRead.
	ScopeReadOnly int64 = 1<<0 | 1<<2 | 1<<5 | 1<<8 | 1<<11 | 1<<16 | 1<<17 | 1<<14 | 1<<21 | 1<<23
	// ScopeClientCredentialsOnly is CLIENT_CREDENTIALS_ONLY_SCOPES: AppStoreCatalogWrite | DownloadLink.
	ScopeClientCredentialsOnly int64 = 1<<28 | 1<<30
	// ScopeRunnerOnly is RUNNER_ONLY_SCOPES: RunnerMint.
	ScopeRunnerOnly int64 = 1 << 33
	// ScopeDelegateOnly is DELEGATE_ONLY_SCOPES: BlockDelegate.
	ScopeDelegateOnly int64 = 1 << 35
	// ScopeSessionExchangeOnly is SESSION_EXCHANGE_ONLY_SCOPES: ModerationImageRating. Node's
	// getSessionFromBearerToken refuses it unconditionally (no mint opts in).
	ScopeSessionExchangeOnly int64 = 1 << 34
	// scopeMintOnly: the bits whose token Node resolves only at a mint that opts in, or never as a
	// bearer session (SESSION_EXCHANGE_ONLY_SCOPES); here, nowhere.
	scopeMintOnly = ScopeClientCredentialsOnly | ScopeRunnerOnly | ScopeDelegateOnly | ScopeSessionExchangeOnly
)

// ApiKeyType values (packages/civitai-db-schema/src/enums.ts) this service tells apart.
const (
	apiKeyTypeUser   = "User"
	apiKeyTypeSystem = "System"
	// apiKeyTypeAccess is an OAuth access token: never cached, read from the primary on every request.
	apiKeyTypeAccess = "Access"
)

// APIKeys resolves API keys. A nil *APIKeys on the Resolver (FEED_GO_BEARER_AUTH off) keeps every
// API credential a `bearer-token` fallback.
type APIKeys struct {
	// Cache reads the principal cache on the cache cluster (Redis and Prefix as for the session cache).
	Cache *hydrate.PackedReader
	// Secret is NEXTAUTH_SECRET, the salt of generateSecretHash. Blank: every key falls back
	// (`bearer-unconfigured`), as the app could not hash it either.
	Secret string
	// OrchestratorToken is ORCHESTRATOR_SERVICE_TOKEN: the app answers it as an unknown key without a
	// lookup (isOrchestratorServiceToken). Blank is unset, as isConfiguredSecret reads it.
	OrchestratorToken string
	// LastUsed, when set (FEED_GO_BEARER_LAST_USED_WRITE), makes the hourly lastUsedAt write
	// getSessionFromBearerToken makes for a key whose cached lastUsedAt is null or over an hour old
	// (claimLastUsedWrite's Redis claim, then the row update, fire and forget) and answers, as the app
	// answers whether or not the write lands. nil: such a request falls back (`bearer-last-used`).
	LastUsed Execer
	// OnLastUsed counts each due write by result (LastUsedResults; nil: not counted).
	OnLastUsed func(result string)
	// lastUsedInFlight counts the writes running (MaxLastUsedInFlight); lastUsedWrites waits for them.
	lastUsedInFlight atomic.Int32
	lastUsedWrites   sync.WaitGroup
	// RequireKeyHash (FEED_GO_BEARER_KEY_HASH_REQUIRED) hands back an entry that names no key
	// (`bearer-key-hash-missing`) instead of using it. An entry naming another key is handed back either
	// way (`bearer-key-hash-mismatch`).
	RequireKeyHash bool
	// OnKeyHash counts the key-hash check by result (KeyHashResults; nil: not counted).
	OnKeyHash func(result string)
	// ReadTimeout bounds the principal-cache read (0 = 400ms); past it the request falls back.
	ReadTimeout time.Duration
	// Now is the clock key expiry is read at (nil = clock.Now: eval mode's frozen instant, else the wall
	// clock).
	Now func() time.Time

	// Primary, when set (FEED_GO_BEARER_KEY_MISS_FILL), answers a principal-cache miss as
	// getSessionFromBearerToken does: the ApiKey row read from the primary database (Node's dbWrite,
	// never the replica: a key created or revoked moments ago must read as the app reads it), cached
	// with cacheApiKey's TTL, encoding and SET NX, then decided as a hit. nil: every miss falls back
	// (`bearer-key-cache-miss`).
	Primary hydrate.Querier
	// MaxFills bounds the fills running at once (0 = DefaultMaxKeyFills;
	// FEED_GO_BEARER_KEY_MISS_FILL_CONCURRENCY).
	MaxFills int
	// Observe counts a miss read from the primary (feed_go_cache_miss_total: APIKeyPrincipalCache,
	// computed | error); ObserveWrite its fill (feed_go_cache_writes_total: written | nx_lost | error).
	// nil: not counted.
	Observe, ObserveWrite func(cache, result string, n int)

	// fills shares one primary read per key hash among the requests that miss it at once;
	// fillsInFlight counts the reads running (MaxFills).
	fills         singleflight.Group
	fillsInFlight atomic.Int32
}

func (k *APIKeys) now() time.Time {
	if k.Now != nil {
		return k.Now()
	}
	return clock.Now()
}

type sampleReadKey struct{}

// withSampleRead marks the context of a shadow or probe sample's credential (a description the Node
// sampler sent, never the key): its principal-cache entry is read, never filled from the primary,
// so a sample adds no database read and no cache write to the request Node already answered.
func withSampleRead(ctx context.Context) context.Context {
	return context.WithValue(ctx, sampleReadKey{}, true)
}

func sampleRead(ctx context.Context) bool {
	v, _ := ctx.Value(sampleReadKey{}).(bool)
	return v
}

type redactedKey struct{}

// WithRedactedCredentials marks a request context whose API credential was replaced by a placeholder
// (a shadow or probe sample: the Node sampler sends `authorization: present`, never the key). On such a
// request any API credential is the `bearer-token` fallback, as before this service resolved keys.
func WithRedactedCredentials(ctx context.Context) context.Context {
	return context.WithValue(ctx, redactedKey{}, true)
}

func credentialsRedacted(ctx context.Context) bool {
	v, _ := ctx.Value(redactedKey{}).(bool)
	return v
}

type resolvedKey struct{}

type resolved struct {
	user *SessionUser
	err  error
}

// WithResolved records Resolve's answer for a request on ctx, so a later Resolve with a context
// derived from it returns the same answer without reading the stores again.
func WithResolved(ctx context.Context, u *SessionUser, err error) context.Context {
	return context.WithValue(ctx, resolvedKey{}, &resolved{user: u, err: err})
}

type observerKey struct{}

type gateKey struct{}

// ResolveGate sees every Resolve's answer on a context carrying it (WithResolveGate), before the
// observer and the caller, and may replace it: the tRPC caller rate limit counts the viewer it names
// there and, over a limit, turns it into a fallback. Called from the resolving goroutine, so
// concurrently when a computation resolves on several: it must be safe for that.
type ResolveGate func(ctx context.Context, u *SessionUser, err error) (*SessionUser, error)

// WithResolveGate has every Resolve with a context derived from ctx pass its answer through g.
func WithResolveGate(ctx context.Context, g ResolveGate) context.Context {
	return context.WithValue(ctx, gateKey{}, g)
}

// WithResolveObserver has every Resolve with a context derived from ctx call f with its answer (the
// user, or nil, and the error), after resolving and before returning; the eval capture reads the
// viewer a computation resolved through it, at no extra store read. f is called from the resolving
// goroutine, so concurrently when a computation resolves on several: it must be safe for that.
func WithResolveObserver(ctx context.Context, f func(*SessionUser, error)) context.Context {
	return context.WithValue(ctx, observerKey{}, f)
}

// HasAPICredential reports whether the request carries an API credential: a non-empty Authorization
// header, or a `?token=` value (hasQueryToken).
func HasAPICredential(req *http.Request) bool {
	return req.Header.Get("Authorization") != "" || hasQueryToken(req)
}

// hasQueryToken is the one rule for "the request has a `?token=`", for both FEED_GO_BEARER_AUTH
// settings: the first `token` value as URLSearchParams.get reads it (firstQueryValue) is non-empty,
// or Go's own query parser finds one. The two can disagree (Go drops a pair with an invalid escape or
// a `;`, and then may read a later value), so either one seeing a token counts: the looser reading
// only ever turns a request into a fallback.
func hasQueryToken(req *http.Request) bool {
	return HasQueryTokenRaw(req.URL.RawQuery)
}

// HasQueryTokenRaw is hasQueryToken over a raw query string: the FIRST `token` value is non-empty,
// read as URLSearchParams.get reads it (firstQueryValue) or as Go's parser does. It is
// readRequestBearerToken's reading (`?token=&token=k` is no credential there: the app resolves the
// cookies).
func HasQueryTokenRaw(raw string) bool {
	if v, _ := firstQueryValue(raw, "token"); v != "" {
		return true
	}
	q, _ := url.ParseQuery(raw)
	return q.Get("token") != ""
}

// AnyQueryToken is requestCarriesQueryToken (src/server/utils/request-query-token.ts), the endpoint
// wrappers' credential test: ANY `token` value is non-empty, read as URLSearchParams reads the pairs
// (split on `&` only, an invalid escape kept as written: firstQueryValue's reading) or as Go's parser
// does (which drops a pair with an invalid escape or a `;`). It reports every request HasQueryTokenRaw
// does, and also one whose first value is empty and a later one is not (`?token=&token=k`).
func AnyQueryToken(raw string) bool {
	for _, pair := range strings.Split(raw, "&") {
		k, v, _ := strings.Cut(pair, "=")
		if lenientUnescape(k) == "token" && lenientUnescape(v) != "" {
			return true
		}
	}
	q, _ := url.ParseQuery(raw)
	for _, v := range q["token"] {
		if v != "" {
			return true
		}
	}
	return false
}

// CarriesBearer reports whether the app would resolve the request's session from an API credential
// rather than from its cookies (readRequestBearerToken returns a non-empty token). When it cannot be
// told (a query token, several Authorization headers), it reports true, so the caller resolves and
// meets the fallback. Only serve() calls it, on public requests (never a redacted synthetic one).
func CarriesBearer(req *http.Request) bool {
	_, present, err := bearerToken(req)
	return present || err != nil
}

// bearerToken is readRequestBearerToken: the token is the second space-separated part of the
// Authorization header, whatever the scheme (`header.split(' ')[1]`). A header that is set but has no
// second part (or an empty one) gives no token, and then the `token` query key is NOT read: the app
// returns from the header branch and resolves the cookies. With no header, the first `token` query
// value is the token unless it is the webhook token, which this service cannot know: a fallback
// (hasQueryToken).
func bearerToken(req *http.Request) (token string, present bool, err error) {
	values := req.Header.Values("Authorization")
	if len(values) > 1 {
		// Node keeps the first and discards the rest; a proxy in between may not. Not decided here.
		return "", false, fallback.New("bearer-multiple-headers")
	}
	if len(values) == 1 && values[0] != "" {
		parts := strings.Split(values[0], " ")
		if len(parts) < 2 || parts[1] == "" {
			return "", false, nil
		}
		return parts[1], true, nil
	}
	if hasQueryToken(req) {
		return "", false, fallback.New("bearer-query-token")
	}
	return "", false, nil
}

// firstQueryValue is URLSearchParams.get(name): pairs split on `&` only, `+` read as a space, and a
// percent-escape decoded only where it is valid (an invalid one is kept as written, where Go's own
// query parser would drop the whole pair).
func firstQueryValue(raw, name string) (string, bool) { //nolint:unparam // URLSearchParams.get(name); every caller reads `token` today
	for _, pair := range strings.Split(raw, "&") {
		if pair == "" {
			continue
		}
		k, v, _ := strings.Cut(pair, "=")
		if lenientUnescape(k) == name {
			return lenientUnescape(v), true
		}
	}
	return "", false
}

func lenientUnescape(s string) string {
	if !strings.ContainsAny(s, "%+") {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '+':
			b.WriteByte(' ')
		case c == '%' && i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2]):
			b.WriteByte(unhex(s[i+1])<<4 | unhex(s[i+2]))
			i += 2
		default:
			b.WriteByte(c)
		}
	}
	return b.String()
}

func isHex(c byte) bool {
	return ('0' <= c && c <= '9') || ('a' <= c && c <= 'f') || ('A' <= c && c <= 'F')
}

func unhex(c byte) byte {
	switch {
	case '0' <= c && c <= '9':
		return c - '0'
	case 'a' <= c && c <= 'f':
		return c - 'a' + 10
	default:
		return c - 'A' + 10
	}
}

// SecretHash is generateSecretHash (packages/civitai-auth/src/secret-hash.ts): the hex SHA-512 of the
// key followed by the secret, the ApiKey row's `key` column.
func SecretHash(key, secret string) string {
	sum := sha512.Sum512([]byte(key + secret))
	return hex.EncodeToString(sum[:])
}

// isOrchestratorServiceToken compares fixed-length digests, as the app does.
func (k *APIKeys) isOrchestratorServiceToken(v string) bool {
	if strings.TrimSpace(k.OrchestratorToken) == "" {
		return false
	}
	a, b := sha256.Sum256([]byte(v)), sha256.Sum256([]byte(k.OrchestratorToken))
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}

// plainToken reports whether every byte of the key is printable ASCII other than space. Node reads a
// header as latin-1 and trims Unicode whitespace before hashing the key as UTF-8, so a key with any
// other byte could hash differently here: such a key falls back.
func plainToken(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

// cachedAPIKey is the principal cache entry's `apiKey` (CachedApiKey), as far as this service reads it.
type cachedAPIKey struct {
	// id is the row's `id` (0 when the entry holds none that reads as a positive integer).
	id     int
	userID int
	scope  int64
	typ    string
	// uncacheable marks a row the app never caches (isCacheableApiKey false: an OAuth client's key, an
	// `Access` token), read from the primary for this request (readPrincipalWith's allowUncacheable).
	// Such a key is never isFullScopeUserKey: its subject is `oauth` when it has a clientId, and an
	// `Access` token is no `User` key.
	uncacheable bool
	// clientID is an uncacheable row's `clientId` when it is a non-empty string (getSessionFromBearerToken's
	// `if (apiKey.clientId)`: the key's subject is then `oauth`, keyed on that client); "" for every other
	// key. Read only from a row the app never caches (readPrincipalWith's allowUncacheable).
	clientID string
}

// oauthClient reports whether the key's subject is `oauth` (getSessionFromBearerToken: a truthy
// clientId), which only an uncacheable row can be.
func (k *cachedAPIKey) oauthClient() bool {
	return k != nil && k.clientID != ""
}

// resolveBearer is getSessionFromBearerToken for an API key, followed by the parts of createContext and
// enforceTokenScope that decide the viewer. (nil, nil) is signed out: the app's session is null, and
// its cookies are not read. With uncacheable (ResolveOptions.Uncacheable) a key the app never caches is
// read from its primary row (readPrincipalWith) and handed back as a scoped key marked Uncacheable.
func (r *Resolver) resolveBearer(ctx context.Context, key string, uncacheable bool) (*SessionUser, error) {
	k := r.APIKeys
	if strings.TrimSpace(k.Secret) == "" {
		return nil, fallback.New("bearer-unconfigured")
	}
	if !plainToken(key) {
		return nil, fallback.New("bearer-malformed")
	}
	// A per-provider download token (`<provider>:<secret>`) never stands for a session.
	if strings.Contains(key, ":") {
		return nil, nil
	}
	if k.isOrchestratorServiceToken(key) {
		return nil, nil
	}
	now := k.now()
	hash := SecretHash(key, k.Secret)
	apiKey, err := k.readPrincipalWith(ctx, hash, now, uncacheable)
	if err != nil {
		return nil, err
	}
	// Unlike the Node app, nothing here opts in to a client-credentials, runner or delegate token; a
	// session-exchange token is refused by both.
	if apiKey.scope&scopeMintOnly != 0 {
		return nil, nil
	}
	u, err := r.keyUser(ctx, apiKey)
	r.noteKey(ctx, apiKey, true, u, err)
	if err != nil || u == nil {
		return nil, withKeyHash(err, hash)
	}
	// The one credential with a cookie session's views (isFullScopeUserKey): a full-scope personal key
	// not issued to an OAuth client (the cache holds no OAuth key). Any other key changes the moderator
	// and owner views (withModeratorRightsFor, credentialViews) and is held to each procedure's scope:
	// handed back, carrying the key for a procedure that decides it (ScopedKeyOf).
	if !apiKey.fullUserKey() {
		return nil, withKeyHash(scopedKeyError{error: fallback.New("bearer-scoped-key"), key: ScopedKey{User: u, Scope: apiKey.scope, Uncacheable: apiKey.uncacheable, OAuthClient: apiKey.oauthClient(), ClientID: apiKey.clientID}}, hash)
	}
	return u, nil
}

// fullUserKey is isFullScopeUserKey for a cached key: a personal (`User`) key holding exactly
// TokenScope.Full, whose subject is `apiKey`. A cached key is never an OAuth client's (readPrincipal
// refuses a clientId), so its subject is always `apiKey`; a row the app never caches (k.uncacheable)
// is an OAuth client's key (subject `oauth`) or an `Access` token, never this.
func (k *cachedAPIKey) fullUserKey() bool {
	return !k.uncacheable && k.typ == apiKeyTypeUser && k.scope == ScopeFull
}

// keyUser is getBearerTokenUser for a cached key: the session user the key stands for, marked as an API
// key's (SessionUser.APIKey), or nil (signed out) for a banned or memorialized user or the moderation
// account. A system account with moderator access holding a write scope falls back
// (`bearer-system-account`): the app reads its access from the primary database.
func (r *Resolver) keyUser(ctx context.Context, apiKey *cachedAPIKey) (*SessionUser, error) {
	u, err := r.user(ctx, apiKey.userID)
	if err != nil || u == nil {
		// nil: the hub has no session user for the id (Resolver.HubByID), getSessionUserById's null.
		return nil, err
	}
	// getBearerTokenUser: a banned or memorialized user, or the moderation account, has no bearer session.
	banned, ok := jsTruthy(u.raw["bannedAt"])
	if !ok {
		return nil, fallback.New("bearer-user-shape")
	}
	memorialized, ok := jsTruthy(u.raw["memorialized"])
	if !ok {
		return nil, fallback.New("bearer-user-shape")
	}
	if banned || memorialized {
		return nil, nil
	}
	if IsModerationAccount(u.ID, u.Username, r.ModerationAccountID) {
		return nil, nil
	}
	if apiKey.scope&^ScopeReadOnly != 0 {
		// A system account with moderator access and a write key: the app reads its access from the
		// primary database.
		if sys, ok := systemAccountMeta(u.raw["meta"]); sys || !ok {
			return nil, fallback.New("bearer-system-account")
		}
	}
	out := *u
	out.APIKey = true
	out.APIKeyID = apiKey.id
	return &out, nil
}

// readPrincipal is readCachedApiKey plus the checks getSessionFromBearerToken makes on a cache hit
// before the user is read. A miss is read from the primary and cached as the app does it when
// k.Primary is set (fillPrincipal), outside a sample; anything else the app would answer from the
// primary database is a fallback.
func (k *APIKeys) readPrincipal(ctx context.Context, hash string, now time.Time) (*cachedAPIKey, error) {
	return k.readPrincipalWith(ctx, hash, now, false)
}

// readPrincipalWith is readPrincipal. With allowUncacheable (the public list's
// FEED_GO_V1_MODELS_SERVE_OAUTH_KEY only: ListOptions.Uncacheable), a miss whose primary row the app
// never caches (isCacheableApiKey false: an OAuth client's key, an `Access` token) is decided from that
// row as getSessionFromBearerToken decides it, instead of `bearer-key-uncacheable`: the app reads the
// primary for such a key on every request (its cache read misses, as the cache never holds one) and
// caches nothing, and nothing is cached here either. The row is decided exactly as a cached entry
// (decidePrincipal: expiry, scope, the due lastUsedAt write) and marked cachedAPIKey.uncacheable, so
// it is never a full-scope personal key. A cached entry outside the cacheable set is still
// `bearer-key-uncacheable` (the app never writes one, and reads one as a miss it does not fill).
//
// Every refusal carries the key's hash prefix (withKeyHash) for the fallback log line.
func (k *APIKeys) readPrincipalWith(ctx context.Context, hash string, now time.Time, allowUncacheable bool) (*cachedAPIKey, error) {
	apiKey, err := k.readPrincipalUnmarked(ctx, hash, now, allowUncacheable)
	return apiKey, withKeyHash(err, hash)
}

// readPrincipalUnmarked is readPrincipalWith without the hash mark.
//
// Every API-key lookup goes through here, so the failed-key throttle's lookup half is here too
// (keythrottle.go): a request whose source is throttled (enforce) is refused before its key is read
// (lookupGate), and a miss read from the primary that finds no row is noted as a failure (noteKeyMiss).
func (k *APIKeys) readPrincipalUnmarked(ctx context.Context, hash string, now time.Time, allowUncacheable bool) (*cachedAPIKey, error) {
	if err := lookupGate(ctx); err != nil {
		return nil, err
	}
	if k.Cache == nil || k.Cache.Redis == nil {
		return nil, fallback.New("bearer-unconfigured")
	}
	// startLookup: the wall clock BEFORE the cache read, which a filled entry's absolute expiry counts
	// from (the tombstone argument of api-key-principal-cache.ts needs it no later than that).
	started := time.Now()
	timeout := k.ReadTimeout
	if timeout <= 0 {
		timeout = 400 * time.Millisecond
	}
	rctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	b, err := k.Cache.Redis.Get(rctx, k.principalKey(hash)).Bytes()
	if errors.Is(err, redis.Nil) {
		// Not cached: an unknown key, or one the app has not read in the last 30 s.
		if k.Primary == nil || sampleRead(ctx) {
			return nil, fallback.New("bearer-key-cache-miss")
		}
		f, err := k.fillPrincipal(ctx, hash, now, started)
		if err != nil {
			if UnknownKey(err) {
				noteKeyMiss(ctx)
			}
			return nil, err
		}
		if f.uncacheable {
			if !allowUncacheable {
				return nil, fallback.New("bearer-key-uncacheable")
			}
			if f.b == nil {
				return nil, fallback.New("bearer-key-cache-shape")
			}
		}
		// Decided as a hit, with ctx: a filled key whose lastUsedAt is due makes the app's write too
		// (getSessionFromBearerToken writes it after cacheApiKey, or with no cache write for a row the app
		// never caches).
		return k.decidePrincipal(ctx, f.b, hash, now, f.uncacheable)
	}
	if err != nil || len(b) == 0 {
		// A read error: the app reads the primary without filling (`fill: false`). Not filled here.
		return nil, fallback.Wrap("bearer-key-cache-miss", err)
	}
	return k.decidePrincipal(ctx, b, hash, now, false)
}

func (k *APIKeys) principalKey(hash string) string {
	return k.Cache.Prefix + APIKeyPrincipalKey + ":" + hash
}

// decidePrincipal is readPrincipal's decision on an entry's bytes: the cached one, or the one a miss
// just filled (so a filled key is decided exactly as the same entry read from the cache, the due
// lastUsedAt write included). uncacheableRow is set only for the packed row of a primary read the app
// never caches (readPrincipalWith's allowUncacheable): its clientId may be set and its type may be
// `Access` (sqlAPIKeyByHash's allow-list); every other check is the cached entry's. hash is the key's
// SecretHash, which the entry must name (checkKeyHash) after the tombstone check.
func (k *APIKeys) decidePrincipal(ctx context.Context, b []byte, hash string, now time.Time, uncacheableRow bool) (*cachedAPIKey, error) {
	v, err := hydrate.Unpack(b)
	if err != nil {
		return nil, fallback.Wrap("bearer-key-cache-miss", err)
	}
	entry, ok := v.(map[string]any)
	if !ok {
		return nil, fallback.New("bearer-key-cache-shape")
	}
	raw, ok := entry["apiKey"]
	if !ok || raw == nil {
		// A revocation tombstone (`{revoked: true}`): the app reads the primary.
		return nil, fallback.New("bearer-key-revoked")
	}
	if err := k.checkKeyHash(entry, hash); err != nil {
		return nil, err
	}
	row, ok := raw.(map[string]any)
	if !ok {
		return nil, fallback.New("bearer-key-cache-shape")
	}
	// isCacheableApiKey: `clientId === null` (absent is undefined, not null) and a User or System key.
	clientID, has := row["clientId"]
	typ, _ := row["type"].(string)
	if uncacheableRow {
		// A row the app reads from the primary on every request: the findFirst's type allow-list.
		if !has || (typ != apiKeyTypeUser && typ != apiKeyTypeSystem && typ != apiKeyTypeAccess) {
			return nil, fallback.New("bearer-key-cache-shape")
		}
	} else if !has || clientID != nil || (typ != apiKeyTypeUser && typ != apiKeyTypeSystem) {
		return nil, fallback.New("bearer-key-uncacheable")
	}
	// isLive: `expiresAt === null` or not before now (absent reads as an invalid date: not live).
	exp, has := row["expiresAt"]
	if !has {
		return nil, fallback.New("bearer-key-expiry")
	}
	if exp != nil {
		t, ok := exp.(time.Time)
		if !ok {
			return nil, fallback.New("bearer-key-cache-shape")
		}
		if t.Before(now.Add(BearerClockMargin)) {
			return nil, fallback.New("bearer-key-expiry")
		}
	}
	scope, ok := apiKeyScope(row)
	if !ok {
		return nil, fallback.New("bearer-key-cache-shape")
	}
	userID, ok := hydrate.Int(row["userId"])
	if !ok || userID <= 0 {
		return nil, fallback.New("bearer-key-cache-shape")
	}
	out := &cachedAPIKey{userID: userID, scope: scope, typ: typ, uncacheable: uncacheableRow}
	if uncacheableRow && clientID != nil {
		// sqlAPIKeyByHash reads `clientId` as text: anything else is not a row this service read.
		c, ok := clientID.(string)
		if !ok {
			return nil, fallback.New("bearer-key-cache-shape")
		}
		out.clientID = c
	}
	if id, ok := hydrate.Int(row["id"]); ok && id > 0 {
		out.id = id
	}
	if scope&scopeMintOnly != 0 {
		return out, nil // refused before the lastUsedAt write
	}
	// claimLastUsedWrite: no write while the cached lastUsedAt is within the hour; otherwise the app
	// claims the hour and writes the row. Without k.LastUsed (or on a sample) this service writes
	// nothing, and falls back from 5 s before the hour on (BearerClockMargin), since the app's pod reads
	// its own clock. With it, the app's rule is applied as written: on either side of the hour the
	// answer is the same, and the claim (shared with the app) keeps one write per key per hour.
	last, has := row["lastUsedAt"]
	t, isTime := last.(time.Time)
	if k.LastUsed == nil || sampleRead(ctx) {
		if !has || !isTime || now.Sub(t) > LastUsedDebounce-BearerClockMargin {
			return nil, fallback.New("bearer-last-used")
		}
		return out, nil
	}
	if last != nil && !isTime {
		return nil, fallback.New("bearer-last-used") // a value `new Date()` may read: not read here
	}
	if isTime && now.Sub(t) <= LastUsedDebounce {
		return out, nil
	}
	id, ok := hydrate.Int(row["id"])
	if !ok || id <= 0 {
		return nil, fallback.New("bearer-key-cache-shape")
	}
	if err := k.touchLastUsed(ctx, id, now); err != nil {
		return nil, err
	}
	return out, nil
}

// checkKeyHash decides an entry by the key it names (PrincipalKeyHashField). Naming another key, or
// holding anything but a string there, it is never used: handed back (`bearer-key-hash-mismatch`) for
// the app to read the primary, and nothing is filled or overwritten here. Naming no key (absent or
// null), it is used as before unless RequireKeyHash is set (`bearer-key-hash-missing`). Neither the
// entry's value nor hash is logged or counted, only the result.
func (k *APIKeys) checkKeyHash(entry map[string]any, hash string) error {
	v, has := entry[PrincipalKeyHashField]
	if !has || v == nil {
		if k.RequireKeyHash {
			k.countKeyHash(KeyHashMissingRefused)
			return fallback.New("bearer-key-hash-missing")
		}
		k.countKeyHash(KeyHashMissingAccepted)
		return nil
	}
	if s, ok := v.(string); !ok || s != hash {
		k.countKeyHash(KeyHashMismatch)
		return fallback.New("bearer-key-hash-mismatch")
	}
	return nil
}

func (k *APIKeys) countKeyHash(result string) {
	if k.OnKeyHash != nil {
		k.OnKeyHash(result)
	}
}

func (k *APIKeys) lastUsedKey(id int) string {
	return k.Cache.Prefix + APIKeyLastUsedKey + ":" + strconv.Itoa(id)
}

// touchLastUsed is claimLastUsedWrite and the write that follows it: SET NX EX 3600 of the key's claim
// marker (a Redis error counts as claimed, the app's fallback to the row's own lastUsedAt), and when
// claimed, the row update in the background, fire and forget, under DefaultLastUsedTimeout and
// detached from the request; a failed update (or none matched) releases the claim
// (releaseLastUsedWrite), so the next request retries. The request is answered either way, as the app answers it. Only a full
// process (MaxLastUsedInFlight writes running) falls back, before claiming.
func (k *APIKeys) touchLastUsed(ctx context.Context, id int, now time.Time) error {
	if k.lastUsedInFlight.Add(1) > MaxLastUsedInFlight {
		k.lastUsedInFlight.Add(-1)
		k.countLastUsed(LastUsedBusy)
		return fallback.New("bearer-last-used-busy")
	}
	timeout := k.ReadTimeout
	if timeout <= 0 {
		timeout = 400 * time.Millisecond
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	var claim *redis.BoolCmd
	_, _ = k.Cache.Redis.Pipelined(cctx, func(p redis.Pipeliner) error {
		claim = p.SetNX(cctx, k.lastUsedKey(id), "1", LastUsedDebounce)
		return nil
	})
	cancel()
	if claim.Err() == nil && !claim.Val() || errors.Is(claim.Err(), redis.Nil) {
		k.lastUsedInFlight.Add(-1)
		k.countLastUsed(LastUsedNXLost)
		return nil
	}
	at := now.UTC().Truncate(time.Millisecond) // `new Date()`: a JS Date, milliseconds
	wctx := context.WithoutCancel(ctx)
	k.lastUsedWrites.Add(1)
	go func() {
		defer k.lastUsedWrites.Done()
		defer k.lastUsedInFlight.Add(-1)
		ctx, cancel := context.WithTimeout(wctx, DefaultLastUsedTimeout)
		defer cancel()
		tag, err := k.LastUsed.Exec(ctx, sqlTouchLastUsed, at, id)
		if err == nil && tag.RowsAffected() > 0 {
			k.countLastUsed(LastUsedWritten)
			return
		}
		k.countLastUsed(LastUsedFailed)
		rctx, rcancel := context.WithTimeout(wctx, time.Second)
		defer rcancel()
		_, _ = k.Cache.Redis.Pipelined(rctx, func(p redis.Pipeliner) error {
			p.Del(rctx, k.lastUsedKey(id))
			return nil
		})
	}()
	return nil
}

func (k *APIKeys) countLastUsed(result string) {
	if k.OnLastUsed != nil {
		k.OnLastUsed(result)
	}
}

// WaitLastUsed waits for the lastUsedAt writes started so far (a draining shutdown; tests).
func (k *APIKeys) WaitLastUsed() {
	k.lastUsedWrites.Wait()
}

// sqlAPIKeyByHash is getSessionFromBearerToken's miss read (src/server/auth/bearer-token.ts):
// `dbWrite.apiKey.findFirst({ where: { key, type: { in: [System, User, Access] }, OR: [{ expiresAt:
// { gte: now } }, { expiresAt: null }] }, select: { id, userId, tokenScope, tokenScopeWide,
// lastUsedAt, buzzLimit, clientId, type, expiresAt } })`, on the primary. `key` is unique, so the
// first row is the only one. The jsonb and the enum are read as text, as Prisma hands them over.
const sqlAPIKeyByHash = `SELECT "id", "userId", "tokenScope", "tokenScopeWide", "lastUsedAt", "buzzLimit"::text AS "buzzLimit", "clientId", "type"::text AS "type", "expiresAt" FROM "ApiKey" WHERE "key" = $1 AND "type" IN ('System', 'User', 'Access') AND ("expiresAt" >= $2 OR "expiresAt" IS NULL) LIMIT 1` //nolint:gosec // G101: a SQL statement, not a credential

// apiKeyRow is the ApiKey row sqlAPIKeyByHash reads.
type apiKeyRow struct {
	id, userID          int
	tokenScope          int64
	tokenScopeWide      *int64
	lastUsedAt          *time.Time
	buzzLimit, clientID *string
	typ                 string
	expiresAt           *time.Time
}

// cacheable is isCacheableApiKey: no OAuth client and a User or System key.
func (r *apiKeyRow) cacheable() bool {
	return r.clientID == nil && (r.typ == apiKeyTypeUser || r.typ == apiKeyTypeSystem)
}

// entry is the principal-cache entry cacheApiKey writes for the row, `{ apiKey }`, packed as the app's
// `redis.packed.set` packs it (msgpackr `pack`): the members in the select's order, tokenScopeWide as a
// number (`Number(row.tokenScopeWide)`, or null), the dates as Dates, buzzLimit as the parsed json; and
// beside it the key's hash (PrincipalKeyHashField), `{ apiKey, keyHash }`.
func (r *apiKeyRow) entry(hash string) ([]byte, error) {
	var wide, last, buzz, client, exp any
	if r.tokenScopeWide != nil {
		wide = *r.tokenScopeWide
	}
	if r.lastUsedAt != nil {
		last = *r.lastUsedAt
	}
	if r.buzzLimit != nil {
		v, err := jspack.FromJSON(*r.buzzLimit)
		if err != nil {
			return nil, err
		}
		buzz = v
	}
	if r.clientID != nil {
		client = *r.clientID
	}
	if r.expiresAt != nil {
		exp = *r.expiresAt
	}
	return jspack.Pack(jspack.O("apiKey", jspack.O(
		"id", r.id,
		"userId", r.userID,
		"tokenScope", r.tokenScope,
		"tokenScopeWide", wide,
		"lastUsedAt", last,
		"buzzLimit", buzz,
		"clientId", client,
		"type", r.typ,
		"expiresAt", exp,
	), PrincipalKeyHashField, hash)), nil
}

// fillPrincipal answers a principal-cache miss as getSessionFromBearerToken does: the row read from
// the primary (sqlAPIKeyByHash, at now), cached by cacheApiKey when isCacheableApiKey holds, and the
// entry returned for readPrincipal to decide as a hit. Concurrent misses of one key share one read and
// one write (singleflight), run detached from the first caller's cancellation under
// DefaultKeyFillTimeout. With MaxFills fills already running, a new one reads nothing and falls back
// (`bearer-key-cache-miss`, uncounted: nothing was read).
//
//   - no row (an unknown key, an expired one, a type outside the allow-list): `bearer-key-unknown`,
//     marked so UnknownKey reads it. The app answers no session and caches nothing; nothing is cached
//     here either. Each route decides what that answer is: the public v1 routes answer it signed out
//     with FEED_GO_V1_ANSWER_UNKNOWN_KEY (server.answerUnknownKey), every other caller hands it back;
//   - a row the app does not cache (an OAuth client's key, an `Access` token): nothing written, and the
//     row returned packed as the entry would be, marked uncacheable (b nil when it does not pack), for
//     readPrincipalWith to hand back `bearer-key-uncacheable` or decide it (allowUncacheable);
//   - a failed read: `bearer-key-miss-failed`, nothing written.
func (k *APIKeys) fillPrincipal(ctx context.Context, hash string, now, started time.Time) (filledPrincipal, error) {
	// Revoke window: a request joining a read already running gets that read's row, which may be the
	// row as it stood before a revoke that committed after the read began, where a read of its own
	// would have found none. It can join only while its cache read still missed, i.e. before the
	// revoke's tombstone lands, so the window is bounded by the revoke call's commit-to-tombstone time
	// and by the 1 s read bound (DefaultKeyFillTimeout); the tombstone refuses this fill's SET NX and
	// answers every request after it.
	v, err, _ := k.fills.Do(hash, func() (any, error) {
		limit := k.MaxFills
		if limit <= 0 {
			limit = DefaultMaxKeyFills
		}
		if k.fillsInFlight.Add(1) > int32(limit) { //nolint:gosec // G115: a small configured count
			k.fillsInFlight.Add(-1)
			return nil, fallback.New("bearer-key-cache-miss")
		}
		defer k.fillsInFlight.Add(-1)
		fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), DefaultKeyFillTimeout)
		defer cancel()
		row, err := k.readKeyRow(fctx, hash, now)
		if err != nil {
			k.observe(k.Observe, "error")
			return nil, fallback.Wrap("bearer-key-miss-failed", err)
		}
		k.observe(k.Observe, "computed")
		if row == nil {
			return nil, unknownKeyError{fallback.New("bearer-key-unknown")}
		}
		if !row.cacheable() {
			// cacheApiKey writes nothing for it. Packed only so the request is decided as a cached entry is.
			b, err := row.entry(hash)
			if err != nil {
				b = nil
			}
			return filledPrincipal{b: b, uncacheable: true}, nil
		}
		b, err := row.entry(hash)
		if err != nil {
			return nil, fallback.Wrap("bearer-key-cache-shape", err)
		}
		k.writePrincipal(fctx, hash, b, row, started)
		return filledPrincipal{b: b}, nil
	})
	if err != nil {
		return filledPrincipal{}, err
	}
	return v.(filledPrincipal), nil
}

// filledPrincipal is fillPrincipal's answer: the row packed as the principal-cache entry, and whether
// the app caches such a row at all (uncacheable: written nowhere).
type filledPrincipal struct {
	b           []byte
	uncacheable bool
}

// unknownKeyError marks fillPrincipal's no-row answer: the primary read ran, as getSessionFromBearerToken
// runs it, and found no ApiKey row, so the app's getSessionFromBearerToken returns null for the key. The
// fallback it wraps is unchanged (fallback.Reason, SafeDetail and Error() read through it), so a caller
// that does not ask UnknownKey sees exactly the fallback it saw before the mark existed.
type unknownKeyError struct{ error }

func (e unknownKeyError) Unwrap() error { return e.error }

// UnknownKey reports whether err is (or wraps) the no-row answer of a principal-cache miss filled from
// the primary (FEED_GO_BEARER_KEY_MISS_FILL): a key the app resolves to no session. Never true for a
// miss that was not read (`bearer-key-cache-miss`: no primary, a sample, a full fill bulkhead), a read
// that failed (`bearer-key-miss-failed`), a revocation tombstone (`bearer-key-revoked`: the app re-reads
// the primary, which this service does not) or any other refusal. A caller that re-wraps the error with
// fallback.Wrap drops the mark, and the request is then handed back as before.
func UnknownKey(err error) bool {
	var u unknownKeyError
	return errors.As(err, &u)
}

// keyHashError carries, on a refusal of one API key, the first 8 hex characters of that key's hash
// (SecretHash: the hash the principal cache and the primary are read by), for the fallback log line
// (KeyHash8), so a hand-back can be told apart per key without logging the key. Never the key, never
// the whole hash. Error(), fallback.Reason, SafeDetail, UnknownKey and ScopedKeyOf read through it.
type keyHashError struct {
	error
	hash8 string
}

func (e keyHashError) Unwrap() error { return e.error }

// keyHashLen is how much of the hash keyHashError keeps.
const keyHashLen = 8

// withKeyHash marks err (nil stays nil) with hash's first keyHashLen characters, once.
func withKeyHash(err error, hash string) error {
	if err == nil || len(hash) < keyHashLen || KeyHash8(err) != "" {
		return err
	}
	return keyHashError{error: err, hash8: hash[:keyHashLen]}
}

// KeyHash8 is the first 8 hex characters of the hash (SecretHash) of the API key err refused, for the
// fallback log line (`key_hash8`); "" when err carries none (a refusal made before any key was read,
// or not about a key). Never the key, never the whole hash.
func KeyHash8(err error) string {
	var e keyHashError
	if errors.As(err, &e) {
		return e.hash8
	}
	return ""
}

// readKeyRow runs sqlAPIKeyByHash on the primary: nil, nil when no row matches. now is the app's
// `new Date()`: a JS Date, so milliseconds, in UTC.
func (k *APIKeys) readKeyRow(ctx context.Context, hash string, now time.Time) (*apiKeyRow, error) {
	rows, err := k.Primary.Query(ctx, sqlAPIKeyByHash, hash, now.UTC().Truncate(time.Millisecond))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, rows.Err()
	}
	var r apiKeyRow
	if err := rows.Scan(&r.id, &r.userID, &r.tokenScope, &r.tokenScopeWide, &r.lastUsedAt, &r.buzzLimit, &r.clientID,
		&r.typ, &r.expiresAt); err != nil {
		return nil, err
	}
	return &r, rows.Err()
}

// writePrincipal is cacheApiKey's write: SET NX (a standing revocation tombstone refuses it) with an
// absolute expiry (PXAT) of the lookup's start plus APIKeyPrincipalTTL, or the key's expiresAt if
// sooner; nothing when that is already past. Best effort, as in the app: a failed write is counted,
// and the request is still decided from the row.
func (k *APIKeys) writePrincipal(ctx context.Context, hash string, b []byte, row *apiKeyRow, started time.Time) {
	expireAt := started.Add(APIKeyPrincipalTTL)
	if row.expiresAt != nil && row.expiresAt.Before(expireAt) {
		expireAt = *row.expiresAt
	}
	if !expireAt.After(time.Now()) {
		return
	}
	var cmd *redis.StatusCmd
	_, _ = k.Cache.Redis.Pipelined(ctx, func(p redis.Pipeliner) error {
		cmd = p.SetArgs(ctx, k.principalKey(hash), b, redis.SetArgs{Mode: "NX", ExpireAt: expireAt})
		return nil
	})
	result := hydrate.WriteWritten
	switch err := cmd.Err(); {
	case errors.Is(err, redis.Nil):
		result = hydrate.WriteNXLost
	case err != nil:
		result = hydrate.WriteError
	}
	k.observe(k.ObserveWrite, result)
}

func (k *APIKeys) observe(f func(cache, result string, n int), result string) {
	if f != nil {
		f(APIKeyPrincipalCache, result, 1)
	}
}

// apiKeyScope is readApiKeyScope: `BigInt(tokenScopeWide ?? tokenScope)`. A value BigInt would refuse
// (a fraction, a non-number) is not read.
func apiKeyScope(row map[string]any) (int64, bool) {
	v, ok := row["tokenScopeWide"]
	if !ok || v == nil {
		v = row["tokenScope"]
	}
	switch n := v.(type) {
	case int64:
		return n, n >= 0
	case uint64:
		return int64(n), n <= math.MaxInt64 //nolint:gosec // G115: bounded on the same line
	case int:
		return int64(n), n >= 0
	case int32:
		return int64(n), n >= 0
	case int16:
		return int64(n), n >= 0
	case int8:
		return int64(n), n >= 0
	case uint32:
		return int64(n), true
	case uint16:
		return int64(n), true
	case uint8:
		return int64(n), true
	case float64:
		if n >= 0 && n <= 1<<53 && n == math.Trunc(n) {
			return int64(n), true
		}
	}
	return 0, false
}

// jsTruthy is JavaScript truthiness for a decoded cache value; ok is false for a type it does not know.
func jsTruthy(v any) (truthy, ok bool) {
	switch t := v.(type) {
	case nil:
		return false, true
	case bool:
		return t, true
	case string:
		return t != "", true
	case int64:
		return t != 0, true
	case uint64:
		return t != 0, true
	case int:
		return t != 0, true
	case int32:
		return t != 0, true
	case int16:
		return t != 0, true
	case int8:
		return t != 0, true
	case uint32:
		return t != 0, true
	case uint16:
		return t != 0, true
	case uint8:
		return t != 0, true
	case float64:
		return t != 0 && !math.IsNaN(t), true
	case float32:
		return t != 0 && !math.IsNaN(float64(t)), true
	case time.Time, map[string]any, []any, []byte:
		return true, true
	}
	return false, false
}

// systemAccountMeta is isSystemAccountMeta (packages/civitai-auth/src/system-account.ts):
// `!!parseMeta(meta)?.systemAccount`, where a string is JSON-parsed (invalid JSON is no meta) and only a
// non-null object is read. ok is false when a value's truthiness is not known.
func systemAccountMeta(meta any) (sys, ok bool) {
	if s, isString := meta.(string); isString {
		var parsed any
		if json.Unmarshal([]byte(s), &parsed) != nil {
			return false, true
		}
		meta = parsed
	}
	m, isMap := meta.(map[string]any)
	if !isMap {
		// null, a number, a boolean, an array (whose `systemAccount` is undefined): no marker.
		return false, true
	}
	return jsTruthy(m["systemAccount"])
}
