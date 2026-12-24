package auth

// API credentials on the public REST route `GET /api/v1/images` (FEED_GO_V1_IMAGES_BEARER_AUTH and
// FEED_GO_V1_IMAGES_SERVE_BEARER; DESIGN.md §13.8.1). The handler (src/pages/api/v1/images/index.ts) is
// a PublicEndpoint that reads the session itself with getApiAuthSession({ whenBanned: 'anonymous',
// scope: { anyOf: [MediaRead, AIServicesRead] } }): resolveSession reads the API credential first
// (readRequestBearerToken), and when there is one its answer is the request's, signed out included;
// the cookies are not read. runImageSearch then reads the content with credentialViews: a full-scope
// personal key gets a cookie session's views (the owner's, and a moderator's for a moderator); any
// other key gets neither, while its user's id still reaches the feed query (`currentUserId`) and
// getAllImages (`userId`).
//
// Unlike the tRPC routes (resolveBearer), a scoped key is answered here, with ImagesViewer.Full false.
// Every case whose answer this service cannot reproduce from the principal cache falls back. A
// `?token=` with no Authorization header is read only with FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN
// (ImagesOptions.QueryToken, imagesQueryToken); off, it is `bearer-query-token`.

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// Token scope bits the images route asks a credential for (packages/civitai-auth/src/token-scope.ts).
const (
	// ScopeMediaRead is TokenScope.MediaRead.
	ScopeMediaRead int64 = 1 << 5
	// ScopeAIServicesRead is TokenScope.AIServicesRead.
	ScopeAIServicesRead int64 = 1 << 14
)

// ImagesViewer is the images route's reading of a request's API credential.
type ImagesViewer struct {
	// User is the session user the credential stands for (SessionUser.APIKey set); nil = signed out
	// (getSessionFromBearerToken returned no session, so the route answers as for anyone). Unless Full,
	// it is never a moderator: applySessionScope withholds the flag from any other key
	// (SessionUser.WithoutModerator, a copy; the cached user is unchanged).
	User *SessionUser
	// Full reports credentialViews' `isSessionOrFullUserKey`: a full-scope personal key, which reads
	// content as the user's cookie session does (asOwner, and asModerator for a moderator). False:
	// neither view, though the user's id still reaches the feed query.
	Full bool
	// ShortOfScope reports a key whose principal was read and which holds neither MediaRead nor
	// AIServicesRead (nor is a full-scope personal key): the key ImagesOptions.KeyScope decides. Set
	// whatever the outcome, a fallback's included, so the route can count the decision.
	ShortOfScope bool
	// Uncacheable reports a key whose ApiKey row the app never caches (an OAuth client's key, an
	// `Access` token), read from the primary with ImagesOptions.Uncacheable. Set whatever the outcome.
	Uncacheable bool
}

// The classes of a `?token=` read by ImagesCredentialWith with ImagesOptions.QueryToken, the class
// label of feed_go_v1_images_query_token_total: bounded, and never the key.
const (
	// ImagesQueryTokenFull: a principal-cache hit for a full-scope personal key, decided as the same key
	// in the Authorization header is (answered as its user, or handed back under that path's reason).
	ImagesQueryTokenFull = "full"
	// ImagesQueryTokenScoped: a principal-cache hit for any other key, decided as the header key is.
	ImagesQueryTokenScoped = "scoped"
	// ImagesQueryTokenMiss: no principal-cache entry for the value and no ApiKey row behind it (or the
	// cache or primary read failed, or the fill bulkhead is full): it may be the webhook token, so it is
	// handed back `v1-images-query-token-miss`.
	ImagesQueryTokenMiss = "miss"
	// ImagesQueryTokenSignedOut: a token holding `:` or the orchestrator service token, which
	// getSessionFromBearerToken answers with no session and no lookup: answered signed out.
	ImagesQueryTokenSignedOut = "signed-out"
	// ImagesQueryTokenOther: everything else: several `token` values, a value the two query readings
	// disagree on, a value outside plain printable ASCII, no NEXTAUTH_SECRET, and a cached entry the app
	// would not answer from the cache (revoked, expiring, uncacheable, a lastUsedAt write due).
	ImagesQueryTokenOther = "other"
)

// ImagesQueryTokenClasses are the classes ImagesCredentialWith reports, in the order the counter is
// seeded.
var ImagesQueryTokenClasses = []string{ImagesQueryTokenFull, ImagesQueryTokenScoped, ImagesQueryTokenMiss, ImagesQueryTokenSignedOut, ImagesQueryTokenOther}

// ImagesOptions are the images route's credential switches.
type ImagesOptions struct {
	// QueryToken is FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN: a `?token=` with no Authorization header is
	// read (imagesQueryToken) instead of falling back `bearer-query-token`.
	QueryToken bool
	// KeyScope is FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE: "" hands a key short of the route's scope back
	// (`v1-images-key-scope`); otherwise it is the app's REST_SCOPE_ENFORCE (`off`, `report` or
	// `enforce`), and such a key is decided as applySessionScope decides it under that value
	// (imagesKey).
	KeyScope string
	// Uncacheable is FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY: a principal-cache miss whose primary row the app
	// never caches (an OAuth client's key, an `Access` token) is decided from that row
	// (readPrincipalWith) as any key that is not a full-scope personal key, instead of
	// `bearer-key-uncacheable`. It needs the miss fill (APIKeys.Primary).
	Uncacheable bool
}

// HeaderKeyNone reports whether req's credential is an Authorization header with no token part: one
// non-empty line whose second space-separated part (`header.split(' ')[1]`) is missing or empty.
// readRequestBearerToken then returns no token, the `?token=` is not read (the header is truthy), and
// resolveSession reads the cookies: the request is decided as one with no API credential. Several
// lines are not this case (`bearer-multiple-headers`).
func HeaderKeyNone(req *http.Request) bool {
	values := req.Header.Values("Authorization")
	if len(values) != 1 || values[0] == "" {
		return false
	}
	parts := strings.Split(values[0], " ")
	return len(parts) < 2 || parts[1] == ""
}

// ImagesCredential decides the API credential of a `GET /api/v1/images` request (one that carries an
// Authorization header or a `token` query value) as getApiAuthSession does. A non-nil error is always
// a fallback. It is ImagesCredentialWith with every switch off: a `?token=` is `bearer-query-token`.
func (r *Resolver) ImagesCredential(ctx context.Context, req *http.Request) (ImagesViewer, error) {
	kv, _, err := r.ImagesCredentialWith(ctx, req, ImagesOptions{})
	return kv, err
}

// ImagesCredentialWith is ImagesCredential under opts. class is "" unless opts.QueryToken read the
// request's `?token=` (imagesQueryToken), then one of ImagesQueryTokenClasses.
//
// A non-nil error is always a fallback.
//
// On a shadow sample the key is never sent: the Node sampler sends its description
// (src/server/trpc/feed-go-shadow-credential.ts apiCredentialDescriptor, carried on the context by
// WithSampleCredential), read here as the key itself would be:
//
//   - `provider` / `service`: a download token or the orchestrator service token, which stands for no
//     session: signed out;
//   - `none`: the header has no token part (`header.split(' ')[1]` is empty), so the app resolves the
//     cookies instead: `v1-images-key-none` (not ported);
//   - `key:<hash>`: the principal cache entry for that hash (imagesKey);
//   - anything else: `bearer-sample-credential`.
//
// On a public request the credential is read as readRequestBearerToken reads it (bearerToken): several
// Authorization lines fall back (`bearer-multiple-headers`), a `?token=` too (`bearer-query-token`: the
// app compares it with the webhook token, a secret this service does not hold), and a header with no
// token part is `v1-images-key-none`. A token holding `:` or the orchestrator service token is signed
// out, as getSessionFromBearerToken answers both without a lookup. With opts.QueryToken a `?token=`
// with no Authorization header is read instead (imagesQueryToken).
func (r *Resolver) ImagesCredentialWith(ctx context.Context, req *http.Request, opts ImagesOptions) (kv ImagesViewer, class string, err error) {
	if r == nil || r.APIKeys == nil {
		return ImagesViewer{}, "", fallback.New("bearer-token")
	}
	if desc, ok := sampleCredentialOf(req); ok {
		switch desc {
		case SampleCredentialProvider, SampleCredentialService:
			return ImagesViewer{}, "", nil
		case SampleCredentialNone:
			return ImagesViewer{}, "", fallback.New("v1-images-key-none")
		}
		hash, ok := sampleKeyHash(desc)
		if !ok {
			return ImagesViewer{}, "", fallback.New("bearer-sample-credential")
		}
		kv, _, err = r.imagesKey(withSampleRead(ctx), hash, opts)
		return kv, "", err
	}
	if credentialsRedacted(ctx) {
		// A sample with no description (a sampler that predates it): the key was not sent.
		return ImagesViewer{}, "", fallback.New("bearer-token")
	}
	ctx = r.withSignalClient(ctx, req)
	if opts.QueryToken && NoAuthorization(req) && AnyQueryToken(req.URL.RawQuery) {
		return r.imagesQueryToken(ctx, req, opts)
	}
	key, present, err := bearerToken(req)
	if err != nil {
		return ImagesViewer{}, "", err
	}
	if !present {
		return ImagesViewer{}, "", fallback.New("v1-images-key-none")
	}
	k := r.APIKeys
	if strings.TrimSpace(k.Secret) == "" {
		return ImagesViewer{}, "", fallback.New("bearer-unconfigured")
	}
	if !plainToken(key) {
		return ImagesViewer{}, "", fallback.New("bearer-malformed")
	}
	if strings.Contains(key, ":") || k.isOrchestratorServiceToken(key) {
		return ImagesViewer{}, "", nil
	}
	kv, _, err = r.imagesKey(ctx, SecretHash(key, k.Secret), opts)
	return kv, "", err
}

// NoAuthorization reports whether readRequestBearerToken skips the header branch: no Authorization
// line, or one empty line (`req.headers.authorization` is falsy). Several lines are not this case:
// bearerToken hands them back (`bearer-multiple-headers`).
func NoAuthorization(req *http.Request) bool {
	values := req.Header.Values("Authorization")
	return len(values) == 0 || (len(values) == 1 && values[0] == "")
}

// imagesQueryToken decides a `?token=` on a request with no Authorization header
// (FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN). readRequestBearerToken takes the first `token` value
// (`new URL(req.url).searchParams.get('token')`) as the bearer unless it is a webhook token
// (matchWebhookToken: WEBHOOK_TOKEN or WEBHOOK_TOKEN_PREVIOUS), which then is no bearer at all and
// resolveSession reads the cookies. This service holds neither webhook token, and needs neither for a
// principal-cache hit: the cache holds entries only for ApiKey rows, so a hit proves the value is an
// API key Node hands to getSessionFromBearerToken, and from there it is decided exactly as the same key
// in the Authorization header (imagesKey: the same principal read, lastUsedAt write and user read; the
// cookies are not read either way). So:
//
//   - a hit: the header key's answer, classed by the key (ImagesQueryTokenFull / ImagesQueryTokenScoped);
//   - a miss is read from the primary and filled exactly as the header key's miss is
//     (FEED_GO_BEARER_KEY_MISS_FILL), then decided as a hit. A webhook token has no ApiKey row, so its
//     fill finds none and writes nothing; that, a failed read and a full fill bulkhead are handed back
//     `v1-images-query-token-miss` (ImagesQueryTokenMiss), and Node, which never looks a webhook token
//     up, answers it. The no-row case keeps UnknownKey's mark, so the route can answer it signed out
//     (FEED_GO_V1_ANSWER_UNKNOWN_KEY) when no session cookie could make a webhook token's answer differ;
//   - a token holding `:` or the orchestrator service token: signed out with no lookup, as the header
//     (ImagesQueryTokenSignedOut). Were it a webhook token, Node would read the cookies instead; the
//     route hands back such an answer when the request names a session cookie
//     (`v1-images-query-token-cookie`, server side), and with none the cookie read finds nobody: the
//     same signed-out body;
//   - several `token` pairs, an empty one included (`v1-images-query-token-multiple`): Node takes the
//     first, but which one is first is left to every proxy in between;
//   - a value URLSearchParams and Go's parser read differently, e.g. an invalid percent-escape that
//     URLSearchParams keeps as written and Go drops (`v1-images-query-token-escape`);
//   - a value holding a byte outside printable ASCII or a space, `+` included
//     (`v1-images-query-token-malformed`): it could hash differently here;
//   - no NEXTAUTH_SECRET: `bearer-unconfigured`. Each of the last four is ImagesQueryTokenOther, as is a
//     cached entry readPrincipal refuses (`bearer-key-revoked`, `bearer-last-used`, ...).
func (r *Resolver) imagesQueryToken(ctx context.Context, req *http.Request, opts ImagesOptions) (ImagesViewer, string, error) {
	raw := req.URL.RawQuery
	// A raw `#` in the query: Node's `new URL(req.url)` ends the query there (the rest is the fragment),
	// while Go keeps it in RawQuery, so the two read different `token` values. Not decided here.
	if strings.Contains(raw, "#") {
		return ImagesViewer{}, ImagesQueryTokenOther, fallback.New("v1-images-query-token-escape")
	}
	var node []string // the `token` values as URLSearchParams reads the pairs
	for _, pair := range strings.Split(raw, "&") {
		if pair == "" {
			continue
		}
		k, v, _ := strings.Cut(pair, "=")
		if lenientUnescape(k) == "token" {
			if hasInvalidEscape(k) || hasInvalidEscape(v) {
				return ImagesViewer{}, ImagesQueryTokenOther, fallback.New("v1-images-query-token-escape")
			}
			node = append(node, lenientUnescape(v))
		}
	}
	q, _ := url.ParseQuery(raw)
	goValues := q["token"]
	if len(node) > 1 || len(goValues) > 1 {
		return ImagesViewer{}, ImagesQueryTokenOther, fallback.New("v1-images-query-token-multiple")
	}
	if len(node) != 1 || len(goValues) != 1 || node[0] != goValues[0] {
		return ImagesViewer{}, ImagesQueryTokenOther, fallback.New("v1-images-query-token-escape")
	}
	key := node[0]
	k := r.APIKeys
	if strings.TrimSpace(k.Secret) == "" {
		return ImagesViewer{}, ImagesQueryTokenOther, fallback.New("bearer-unconfigured")
	}
	if key == "" || !plainToken(key) {
		return ImagesViewer{}, ImagesQueryTokenOther, fallback.New("v1-images-query-token-malformed")
	}
	if strings.Contains(key, ":") || k.isOrchestratorServiceToken(key) {
		return ImagesViewer{}, ImagesQueryTokenSignedOut, nil
	}
	kv, class, err := r.imagesKey(ctx, SecretHash(key, k.Secret), opts)
	if class == "" {
		switch fallback.Reason(err) {
		case "bearer-key-cache-miss", "bearer-key-unknown", "bearer-key-miss-failed":
			miss := fallback.New("v1-images-query-token-miss")
			if UnknownKey(err) {
				// The same hand-back, marked: with FEED_GO_V1_ANSWER_UNKNOWN_KEY the route answers a value
				// with no ApiKey row signed out unless the request names a session cookie.
				miss = unknownKeyError{miss}
			}
			return ImagesViewer{}, ImagesQueryTokenMiss, miss
		}
		return kv, ImagesQueryTokenOther, err
	}
	return kv, class, err
}

// hasInvalidEscape reports whether s holds a `%` not followed by two hex digits, which URLSearchParams
// keeps as written and Go's query parser refuses.
func hasInvalidEscape(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && (i+2 >= len(s) || !isHex(s[i+1]) || !isHex(s[i+2])) {
			return true
		}
	}
	return false
}

// imagesKey resolves the key whose generateSecretHash is hash: getSessionFromBearerToken on a
// principal-cache hit with no write due (readPrincipal: a miss, a revocation, an OAuth client's key,
// an expired or expiring key and a due lastUsedAt write all fall back, the write unless
// FEED_GO_BEARER_LAST_USED_WRITE makes it here), getBearerTokenUser (keyUser),
// then applySessionScope and credentialViews:
//
//   - a client-credentials or runner token: signed out (getSessionFromBearerToken refuses it);
//   - a full-scope personal key: the user, Full;
//   - any other key holding MediaRead or AIServicesRead: the user, not Full, a moderator's flag
//     withheld (SessionUser.WithoutModerator): applySessionScope withholds it in every
//     REST_SCOPE_ENFORCE mode (withholdsModerator keeps it only for the system user's read-only `apiKey`
//     keys, and readPrincipal refuses that user), so the session reads as a plain user's;
//   - any other key: `v1-images-key-scope`, unless opts.KeyScope names the app's REST_SCOPE_ENFORCE
//     (imagesKeyScope): applySessionScope(scope: {anyOf: [MediaRead, AIServicesRead]}) then returns
//     no session under `enforce` (signed out, whatever the user: getApiAuthSession's `insufficient`
//     defaults to 'anonymous', so no 403), and the session as resolved under `off` and `report` (the
//     user, neither view, a moderator's flag withheld as the scoped moderator's is). `report` also
//     logs a rest-scope-decision event to Axiom, which this service does not write.
//
// With opts.Uncacheable a key the app never caches (an OAuth client's key, an `Access` token) is read
// from the primary as getSessionFromBearerToken reads it (readPrincipalWith) and is never a full-scope
// personal key (isFullScopeUserKey wants an `apiKey` subject and a `User` type), so it is decided as
// any other key above.
//
// class is the key's class once readPrincipal answered (ImagesQueryTokenFull for a full-scope personal
// key, ImagesQueryTokenScoped for any other), whatever follows; "" when readPrincipal refused it.
func (r *Resolver) imagesKey(ctx context.Context, hash string, opts ImagesOptions) (kv ImagesViewer, class string, err error) {
	k := r.APIKeys
	apiKey, err := k.readPrincipalWith(ctx, hash, k.now(), opts.Uncacheable)
	if err != nil {
		return ImagesViewer{}, "", err
	}
	class = ImagesQueryTokenScoped
	if apiKey.fullUserKey() {
		class = ImagesQueryTokenFull
	}
	// What the route counts, carried on every return below, a fallback's included.
	marks := ImagesViewer{Uncacheable: apiKey.uncacheable}
	if apiKey.scope&scopeMintOnly != 0 {
		// getSessionFromBearerToken's own refusal, before any scope is applied: no session.
		return marks, class, nil
	}
	marks.ShortOfScope = !apiKey.fullUserKey() && apiKey.scope&(ScopeMediaRead|ScopeAIServicesRead) == 0
	if marks.ShortOfScope && opts.KeyScope == "enforce" {
		// applySessionScope under `enforce`: no session for a key short of the scope, whoever its
		// user is (a banned or memorialized user, or one getBearerTokenUser drops, is no session
		// either), so the user is not read. getSessionFromBearerToken read it before the scope was
		// applied, and the app recorded the key then.
		r.noteKey(ctx, apiKey, false, nil, nil)
		return marks, class, nil
	}
	u, err := r.keyUser(ctx, apiKey)
	r.noteKey(ctx, apiKey, true, u, err)
	if err != nil || u == nil {
		return marks, class, err
	}
	if apiKey.fullUserKey() {
		return ImagesViewer{User: u, Full: true}, class, nil
	}
	// Not a full-scope personal key: applySessionScope withholds a moderator's flag (see above).
	u = u.WithoutModerator()
	if marks.ShortOfScope {
		return imagesKeyScope(u, marks, opts.KeyScope, class)
	}
	marks.User = u
	return marks, class, nil
}

// imagesKeyScope decides a key short of the route's scope whose user u was read, under the app's
// REST_SCOPE_ENFORCE (enforce: imagesKey answered it already): "" (FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE
// off) hands it back `v1-images-key-scope`; `off` and `report` pass the session as resolved, so the
// key's user reads with neither view, as a scoped key's does (credentialViews). u comes with a
// moderator's flag already withheld (imagesKey), as applySessionScope withholds it in every mode.
func imagesKeyScope(u *SessionUser, marks ImagesViewer, enforcement, class string) (ImagesViewer, string, error) {
	switch enforcement {
	case "off", "report":
	default:
		return marks, class, fallback.New("v1-images-key-scope")
	}
	marks.User = u
	return marks, class, nil
}
