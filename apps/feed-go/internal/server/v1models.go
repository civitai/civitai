package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The public REST model endpoints: shadowed, and served behind ServeV1Models (v1models_serve.go):
// DESIGN.md §16.
const (
	EndpointV1Models   = "v1-models"    // REST GET /api/v1/models
	EndpointV1ModelsID = "v1-models-id" // REST GET /api/v1/models/[id]

	V1ModelsPath = "/api/v1/models"
)

// V1ModelsDeps serves the two model shadows.
type V1ModelsDeps struct {
	Deps *v1models.Deps
	// Users resolves the list's `username` filter (hydrate.Sources).
	Users v1models.UsernameResolver
	// Rules vouches for this build's Training Data rules on a public request (the Node builds'
	// published rule sets); nil vouches for nothing, so a Training Data candidate there falls back.
	Rules *v1models.TrainingDataRules
}

// ShadowV1ModelsHandler is the internal compare endpoint for REST `GET /api/v1/models`.
func (s *Server) ShadowV1ModelsHandler(w http.ResponseWriter, r *http.Request) {
	s.shadowHandler(w, r, EndpointV1Models) //nolint:contextcheck // the sample is compared after the 202 is written, on the server's background context: it must outlive the request
}

// ShadowV1ModelsIDHandler is the internal compare endpoint for REST `GET /api/v1/models/[id]`.
func (s *Server) ShadowV1ModelsIDHandler(w http.ResponseWriter, r *http.Request) {
	s.shadowHandler(w, r, EndpointV1ModelsID) //nolint:contextcheck // the sample is compared after the 202 is written, on the server's background context: it must outlive the request
}

// v1ModelsRoute is compare's dispatch for the two model endpoints: the request rebuild and the compute
// (with the response headers the public route writes, v1ModelsCompute). How the answers are compared
// is CompareSelection's.
func (s *Server) v1ModelsRoute(endpoint string) (
	build func(context.Context, ShadowRequest) (*http.Request, error),
	compute func(context.Context, *http.Request) (*computed, error),
	ok bool,
) {
	switch endpoint {
	case EndpointV1Models, EndpointV1ModelsID:
		return SyntheticV1ModelsRequest, s.v1ModelsCompute(endpoint, false), true
	}
	return nil, nil, false
}

// ClassifyV1ModelID classifies a `[id]` comparison: one model, so no order or membership within it —
// except a not-found answer against Node's 200, which is `membership` (the model itself differs).
func ClassifyV1ModelID(r *shadow.Report, goBody, _ []byte) string {
	if r.Match {
		return "match"
	}
	var probe map[string]json.RawMessage
	if json.Unmarshal(goBody, &probe) == nil {
		if _, notFound := probe["error"]; notFound {
			return "membership"
		}
	}
	return "fields"
}

// SampleCredentialHeader is the header a credentialed `[id]` sample carries in place of its key (the
// Node sampler's FEED_GO_SHADOW_V1_MODELS_CREDENTIALS, src/server/trpc/feed-go-shadow-credential.ts):
// the credential's description (auth.SampleCredential*). Read off a sample only
// (SyntheticV1ModelsRequest moves it onto the rebuilt request's context and off its headers), never
// off a public request's headers.
const SampleCredentialHeader = "x-feed-go-credential" //nolint:gosec // G101: a header name, not a credential

// SyntheticV1ModelsRequest rebuilds the REST request a v1-models sample describes: its path and raw
// query string as Node received them, and the forwarded headers. It is marked as a sample
// (withSampled): its verified-crawler header is the app's own decision. A credential description
// (SampleCredentialHeader) goes on its context, not its headers.
func SyntheticV1ModelsRequest(ctx context.Context, req ShadowRequest) (*http.Request, error) {
	ctx = withSampled(auth.WithRedactedCredentials(ctx))
	if v, ok := req.Headers[SampleCredentialHeader]; ok {
		ctx = auth.WithSampleCredential(ctx, v)
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, V1ModelsPath, nil)
	if err != nil {
		return nil, err
	}
	path := req.Path
	if path == "" {
		path = V1ModelsPath
	}
	r.URL = &url.URL{Path: path, RawQuery: req.Input}
	r.RequestURI = ""
	for k, v := range req.Headers {
		if k == SampleCredentialHeader {
			continue
		}
		r.Header.Set(k, v)
	}
	if h := req.Headers["host"]; h != "" {
		r.Host = h
	}
	return r, nil
}

// v1ModelsHost is the request's Host header as Node reads it (`req.headers.host`: nextPage's origin,
// isRedCapableHost). net/http keeps it in r.Host, except on an absolute-form request line, where
// r.Host is the URL's host and the header is gone: such a request falls back rather than read a host
// Node would not. (A shadow sample is rebuilt in origin form with r.Host the forwarded header.)
func v1ModelsHost(r *http.Request) (string, error) {
	if r.URL != nil && r.URL.Host != "" {
		return "", fallback.New("v1-models-host")
	}
	return r.Host, nil
}

// v1ModelsAnswer encodes an answer as `res.json` writes it.
func v1ModelsAnswer(ans *v1models.Answer) (*computed, error) {
	buf, err := superjson.PlainBuffer(ans.Body)
	if err != nil {
		return nil, err
	}
	return &computed{payload: buf.Bytes(), buf: buf, trivial: ans.Trivial, notFound: ans.NotFound, absent: ans.NotFound && ans.Absent, notFoundWhy: ans.NotFoundWhy,
		trainingDataOmitted: ans.TrainingDataOmitted}, nil
}

// sampledRequest reports whether r was rebuilt from a Node sample (withSampled): `[id]` then reads the
// origin cache as a sample does.
func sampledRequest(r *http.Request) bool {
	return isSampled(r.Context())
}

// trainingDataVouch picks what vouches for the Training Data rules: a sample's header, or on a
// public request (where that header would be the client's and is never read) the rule set the
// Node app published (DESIGN.md §16.8).
func (s *Server) trainingDataVouch(r *http.Request) (string, *v1models.TrainingDataRules) {
	if sampledRequest(r) {
		return r.Header.Get(v1models.TrainingDataSQLHeader), nil
	}
	if s.V1Models == nil {
		return "", nil
	}
	return "", s.V1Models.Rules
}

func (s *Server) regionRestricted(r *http.Request) bool {
	return regionMatches(s.RegionRules, r)
}

// computeV1Models answers a REST `/api/v1/models` request (the MixedAuthEndpoint handler) for a
// signed-out caller, or for the viewer the public route decided (listViewer, V1ListSignedIn); any
// other session or API credential falls back, whatever V1BearerAuth says.
func (s *Server) computeV1Models(ctx context.Context, r *http.Request) (*computed, error) {
	if s.V1Models == nil || s.V1Models.Deps == nil {
		return nil, fallback.New("v1-models-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	// Parsed before the session: Node answers a 400/401/429 without it.
	if _, err := s.V1Models.Deps.ParseListOwn(r.URL.RawQuery, !sampledRequest(r), listOwnList(ctx)); err != nil {
		return nil, err
	}
	// With V1ListSignedIn the public route already decided the viewer (v1ListSession for a session
	// cookie, v1ListCredential for a full-scope key): the search runs as that user. With
	// V1ModelsServeCredential the public route already decided the API credential as one Node
	// searches for signed out (v1ListCredential): its session comes from the key alone, the cookies are
	// not read. Otherwise an API credential falls back (DESIGN.md §4.2).
	viewer := listViewer(ctx)
	if viewer == nil && !listSignedOut(ctx) {
		if auth.HasAPICredential(r) {
			return nil, fallback.New("bearer-token")
		}
		user, err := s.Resolver.Resolve(ctx, r)
		if err != nil {
			return nil, err
		}
		if user != nil {
			// The viewer reaches the query (own-content carve-outs), the file preference and the metric
			// privacy: answered only as a viewer v1ListSession decided (V1ListSignedIn).
			return nil, fallback.New("v1-models-session")
		}
	}
	host, err := v1ModelsHost(r)
	if err != nil {
		return nil, err
	}
	sqlHash, rules := s.trainingDataVouch(r)
	ans, err := v1models.ServeList(ctx, s.V1Models.Deps, s.V1Models.Users, v1models.ListRequest{
		Query: r.URL.RawQuery, Path: r.URL.Path, Host: host, RegionRestricted: s.regionRestricted(r),
		RedHost:         s.Hosts.BoardColorOf(r.Host, s.HostPrimaries) == "red",
		TrainingDataSQL: sqlHash, Rules: rules, Serving: !sampledRequest(r), Viewer: viewer,
		OwnList: listOwnList(ctx), HandBackOff: s.handBackOff(r, EndpointV1Models),
	})
	s.countOwnUsername(ans, err)
	if err != nil {
		return nil, err
	}
	return v1ModelsAnswer(ans)
}

// The outcomes of feed_go_v1_models_list_own_username_total (countOwnUsername).
const (
	// V1ModelsOwnUsernameAnswered: FEED_GO_V1_MODELS_SERVE_OWN_USERNAME on, answered for the viewer.
	V1ModelsOwnUsernameAnswered = "answered"
	// V1ModelsOwnUsernameOff: the switch off: handed back `v1-models-signed-in-own-username`.
	V1ModelsOwnUsernameOff = "off"
)

// V1ModelsOwnUsernameOutcomes are countOwnUsername's outcomes, in the order the counter is seeded.
var V1ModelsOwnUsernameOutcomes = []string{V1ModelsOwnUsernameAnswered, V1ModelsOwnUsernameOff}

// countOwnUsername counts a list answer (or hand-back) for a viewer whose `username` filter may name
// themselves: ServeList marks the answer (Answer.OwnUsername) or hands it back under one of its two
// own-username reason. Every other request is not counted.
func (s *Server) countOwnUsername(ans *v1models.Answer, err error) {
	outcome := ""
	switch {
	case err == nil && ans != nil && ans.OwnUsername:
		outcome = V1ModelsOwnUsernameAnswered
	case fallback.Reason(err) == "v1-models-signed-in-own-username":
		outcome = V1ModelsOwnUsernameOff
	}
	if outcome != "" && s.Metrics != nil && s.Metrics.V1ModelsListOwnUsername != nil {
		s.Metrics.V1ModelsListOwnUsername.WithLabelValues(EndpointV1Models, outcome).Inc()
	}
}

// computeV1ModelsID answers a REST `/api/v1/models/[id]` request (the PublicEndpoint handler: no
// session is read, so a cookie changes nothing). An Authorization header falls back (the block-scope
// middleware reads it) unless v1DetailCredential already decided it (V1BearerAuth).
func (s *Server) computeV1ModelsID(ctx context.Context, r *http.Request) (*computed, error) {
	if s.V1Models == nil || s.V1Models.Deps == nil {
		return nil, fallback.New("v1-models-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	// With V1BearerAuth the credential was decided before this (auth.Resolver.DetailCredential).
	if !credentialDecided(ctx) && r.Header.Get("authorization") != "" {
		return nil, fallback.New("bearer-token")
	}
	id, ok := strings.CutPrefix(r.URL.Path, V1ModelsPath+"/")
	if !ok || strings.Contains(id, "/") {
		return nil, fallback.New("v1-models-path")
	}
	if nodeKeptPath(EndpointV1ModelsID, r.URL) {
		// The app's own route beside `[id]` (`com-face`): never `[id]`'s answer, whatever reads the segment.
		return nil, fallback.New("v1-models-path")
	}
	host, err := v1ModelsHost(r)
	if err != nil {
		return nil, err
	}
	sqlHash, rules := s.trainingDataVouch(r)
	ans, err := v1models.ServeDetail(ctx, s.V1Models.Deps, v1models.DetailRequest{
		ID: id, RegionRestricted: s.regionRestricted(r), Serving: !sampledRequest(r), Host: host,
		TrainingDataSQL: sqlHash, Rules: rules, HandBackOff: s.handBackOff(r, EndpointV1ModelsID),
	})
	if err != nil {
		return nil, err
	}
	return v1ModelsAnswer(ans)
}

// V1ViewerAPIKey is the viewer class (feed_go_shadow_compare_viewer_total) of an `[id]` sample that
// carried an API credential and was computed (V1BearerAuth).
const V1ViewerAPIKey = "api-key"

// V1ModelsViewerAPIKeySignedOut is the viewer class of a public list answer to an API key Node
// searches for signed out (v1ListCredential): the one class of a list answer the serve-side parity
// sampler replays with its credential (parityReplaysCredential).
const V1ModelsViewerAPIKeySignedOut = "api-key-signed-out" //nolint:gosec // G101: a metric label value, not a credential

// V1ModelsViewerFullKey is the viewer class of a public list answer to a full-scope personal key
// answered for the key's user (V1ListSignedIn, v1ListCredential): replayed with its credential by the
// serve-side parity sampler too (parityReplaysCredential), so Node's search as that user is what the
// answer is held to.
const V1ModelsViewerFullKey = "full-key-user"

// V1ModelsViewerScopedKeyOwnList is the viewer class of a public list answer to a scoped key's own list
// answered for the key's user (V1ModelsServeOwnList, scopedOwnList): replayed with its credential by
// the serve-side parity sampler too (parityReplaysCredential).
const V1ModelsViewerScopedKeyOwnList = "scoped-key-own-list"

type credentialDecidedKey struct{}

// credentialDecided reports whether v1DetailCredential already decided the `[id]` request's
// credential: the port then answers it as for any caller.
func credentialDecided(ctx context.Context) bool {
	v, _ := ctx.Value(credentialDecidedKey{}).(bool)
	return v
}

// v1DetailCredential decides an `[id]` request's credential as the Node route does (V1BearerAuth;
// auth.Resolver.DetailCredential): nil when Node answers it with the body it gives any caller, else
// the fallback. The returned context marks the decision for the port; apiKey reports whether the
// request carried an API credential (an Authorization header of any value, or a `?token=`), for the
// viewer class. The list never comes here: its credential is v1ListCredential's (public route only).
// A bearer with no ApiKey row is answered as any caller with FEED_GO_V1_ANSWER_UNKNOWN_KEY
// (answerUnknownKey): resolveHubTokenClaims' null hands it to PublicEndpoint.
func (s *Server) v1DetailCredential(ctx context.Context, r *http.Request) (context.Context, bool, error) {
	apiKey := len(r.Header.Values("Authorization")) > 0 || auth.AnyQueryToken(r.URL.RawQuery)
	if s.Resolver == nil {
		if apiKey {
			return ctx, apiKey, fallback.New("bearer-token")
		}
		return ctx, apiKey, fallback.New("v1-models-unconfigured")
	}
	if err := s.answerUnknownKey(EndpointV1ModelsID, r, s.Resolver.DetailCredentialWith(ctx, r, auth.DetailOptions{
		InnerSpace: s.V1ModelsIDServeBearerSpace, Latin1: s.V1ModelsIDServeBearerLatin1, OAuthKey: s.V1ModelsIDServeOAuthKey,
	})); err != nil {
		return ctx, apiKey, err
	}
	return context.WithValue(ctx, credentialDecidedKey{}, true), apiKey, nil
}

// The classes of feed_go_v1_models_list_session_total (v1ListSession): what a public list request's
// session cookie resolved to. Bounded, and never the user.
const (
	// V1ModelsListSessionUnresolved: nobody (Resolve's nil): answered signed out.
	V1ModelsListSessionUnresolved = "unresolved"
	// V1ModelsListSessionResolved: a user who is not banned, with V1ListSignedIn off: handed back
	// (`v1-models-session`).
	V1ModelsListSessionResolved = "resolved"
	// V1ModelsListSessionBanned: a banned user: handed back (`v1-models-session-banned`).
	V1ModelsListSessionBanned = "banned"
	// V1ModelsListSessionError: the resolve fell back (its own reason): handed back.
	V1ModelsListSessionError = "error"
	// V1ModelsListSessionSignedIn: a user who is not banned, with V1ListSignedIn on: answered as that
	// viewer, or handed back under a `v1-models-signed-in-*` reason (signedInViewer).
	V1ModelsListSessionSignedIn = "signed-in"
)

// V1ModelsListSessionClasses are v1ListSession's classes, in the order the counter is seeded.
var V1ModelsListSessionClasses = []string{V1ModelsListSessionUnresolved, V1ModelsListSessionResolved, V1ModelsListSessionBanned, V1ModelsListSessionError, V1ModelsListSessionSignedIn}

// v1ListSession decides a public list request's session cookie (V1ListAnonSessions; DESIGN.md
// §16.13) as MixedAuthEndpoint does, and counts what it resolved to
// (feed_go_v1_models_list_session_total). Called only for a request that names a session cookie and
// carries no API credential (carriesListCredential), so Resolve reads the cookie as
// getServerAuthSession reads it (resolveSession: no bearer, so the hub cookie). nil, with the returned
// context holding the resolution (auth.WithResolved: the port's own Resolve reads it, not the cookie
// again), means the request is answered here: signed out when the cookie resolved to nobody
// (getApiAuthSession returns null and the handler searches with no viewer), or, with V1ListSignedIn,
// for the resolved user as the viewer (signedInViewer, DESIGN.md §16.14; the context carries it,
// listViewer). Otherwise a user falls back `v1-models-session` (V1ListSignedIn off) or under
// signedInViewer's reason, a banned user `v1-models-session-banned` (getApiAuthSession's whenBanned
// 'refuse': Node answers 403), and a failed resolve under its own reason.
func (s *Server) v1ListSession(ctx context.Context, r *http.Request) (context.Context, error) {
	var (
		user *auth.SessionUser
		err  error
	)
	if s.Resolver == nil {
		err = fallback.New("v1-models-unconfigured")
	} else {
		user, err = s.Resolver.Resolve(ctx, r)
	}
	class := V1ModelsListSessionUnresolved
	var viewer *v1models.ListViewer
	own := false
	switch {
	case err != nil:
		class = V1ModelsListSessionError
	case user != nil && user.Banned:
		class = V1ModelsListSessionBanned
		err = fallback.New("v1-models-session-banned")
	case user != nil && s.V1ListSignedIn:
		class = V1ModelsListSessionSignedIn
		viewer, own, err = s.signedInViewer(ctx, r, user, "v1-models-signed-in-own-list", OwnListCallerSession)
	case user != nil:
		class = V1ModelsListSessionResolved
		err = fallback.New("v1-models-session")
	}
	s.Metrics.V1ModelsListSession.WithLabelValues(EndpointV1Models, class).Inc()
	if err != nil {
		return ctx, err
	}
	if viewer != nil {
		return withOwnList(withListViewer(auth.WithResolved(ctx, user, nil), viewer), own), nil
	}
	return auth.WithResolved(ctx, nil, nil), nil
}

// signedInViewer decides whether a resolved, non-banned list caller (a session's user, or a full-scope
// personal key's) is answered here as the viewer (V1ListSignedIn; DESIGN.md §16.14), and builds that
// viewer. Everything this service does not answer exactly as Node does is handed back, each under its
// own narrower reason:
//
//   - a moderator (`v1-models-signed-in-moderator`): searchViewer keeps moderator rights for a session
//     or a full-scope key, and a moderator's search reads statuses, Private models, unrated models and
//     the addons' bypass, none of which is ported;
//   - a query naming one of the caller's own lists, `hidden`, `followed` or `favorites`, whatever its
//     value (ownListReason: `v1-models-signed-in-own-list` for a session, `v1-models-key-own-list` for
//     a key, as v1ListCredential names it), with V1ModelsServeOwnList off. On, such a query is answered
//     (own true: the port reads the lists for the viewer, v1models.ListRequest.OwnList): a session
//     holds no token scope and a full-scope key every bit, so requestHoldsScope passes both whatever
//     REST_SCOPE_ENFORCE says, and searchViewer keeps either as the viewer;
//   - file preferences not read exactly (`v1-models-signed-in-file-preferences`,
//     v1models.FilePreferences): runModelSearch picks each primary file with them.
//
// A `username` filter that may name the viewer is ServeList's own hand-back
// (`v1-models-signed-in-own-username`), once the query is parsed.
func (s *Server) signedInViewer(ctx context.Context, r *http.Request, u *auth.SessionUser, ownListReason, caller string) (*v1models.ListViewer, bool, error) {
	if u.IsModerator {
		return nil, false, fallback.New("v1-models-signed-in-moderator")
	}
	own, err := s.namesOwnList(r)
	if err != nil {
		return nil, false, err
	}
	if own {
		if !s.V1ModelsServeOwnList {
			return nil, false, fallback.New(ownListReason)
		}
		noteOwnList(ctx, caller)
	}
	v, err := listViewerFor(u)
	return v, own, err
}

// listViewerFor is the ListViewer of a user the route answers as the viewer: file preferences not read
// exactly are `v1-models-signed-in-file-preferences` (runModelSearch picks each primary file with them).
func listViewerFor(u *auth.SessionUser) (*v1models.ListViewer, error) {
	prefs, ok := v1models.FilePreferences(u.FilePreferences())
	if !ok {
		return nil, fallback.New("v1-models-signed-in-file-preferences")
	}
	return &v1models.ListViewer{ID: u.ID, Username: u.Username, FilePreferences: prefs}, nil
}

// namesOwnList reports whether the list query names one of the caller's own lists (auth.ListOwnListKeys:
// `favorites`, `hidden`, `followed`), whatever its value: searchViewer keeps the caller as the viewer
// for any of them, and the handler's 401 depends on the caller. A query that does not parse is
// `v1-models-query-encoding`.
func (s *Server) namesOwnList(r *http.Request) (bool, error) {
	params, err := v1models.ParseSearch(r.URL.RawQuery, s.v1ListDecoding())
	if err != nil {
		return false, err
	}
	for _, p := range params {
		if slices.Contains(auth.ListOwnListKeys, p.Key) {
			return true, nil
		}
	}
	return false, nil
}

type listViewerKey struct{}

// withListViewer records the viewer v1ListSession or v1ListCredential decided the list request is
// answered for (V1ListSignedIn).
func withListViewer(ctx context.Context, v *v1models.ListViewer) context.Context {
	return context.WithValue(ctx, listViewerKey{}, v)
}

// listViewer is the viewer withListViewer recorded; nil when none was (a signed-out answer, or the
// shadow, where neither decision runs).
func listViewer(ctx context.Context) *v1models.ListViewer {
	v, _ := ctx.Value(listViewerKey{}).(*v1models.ListViewer)
	return v
}

type listSignedOutKey struct{}

// listSignedOut reports whether v1ListCredential decided the list request's API credential as one
// Node searches for signed out: the port then answers it with no viewer, without reading a session.
// Only that function sets it, and only on the public route (V1ModelsServeCredential).
func listSignedOut(ctx context.Context) bool {
	v, _ := ctx.Value(listSignedOutKey{}).(bool)
	return v
}

// carriesListCredential is the list's credential test, as v1ModelsPreflight reads it: an
// Authorization line of any value, an empty one included, or any non-empty `token` query value
// (auth.AnyQueryToken).
func carriesListCredential(r *http.Request) bool {
	return len(r.Header.Values("Authorization")) > 0 || auth.AnyQueryToken(r.URL.RawQuery)
}

// v1ListCredential decides a public list request's API credential (V1ModelsServeCredential;
// auth.Resolver.ListCredential; DESIGN.md §16.12), counting its key class
// (feed_go_v1_models_list_key_total). nil, with the returned context marked (listSignedOut), means
// Node answers it with the signed-out body; otherwise the fallback. A key that Node would search as
// signed out still falls back when the query names one of the caller's own lists
// (auth.ListOwnListKeys: `v1-models-key-own-list`), whose viewer is the key's user.
//
// With V1ListSignedIn the key is read with auth.Resolver.ListCredentialViewer (the principal read
// once, its lastUsedAt behaviour unchanged): a full-scope personal key whose user is read is answered
// for that user as the viewer when signedInViewer allows it (the returned context carries it,
// listViewer; an own list is `v1-models-key-own-list` here too), and one that stands for no session
// (a banned or memorialized user) with the signed-out body, as Node answers it.
//
// With FEED_GO_V1_ANSWER_UNKNOWN_KEY a key with no ApiKey row (still counted class miss) is decided as
// signed out too (answerUnknownKey): getApiAuthSession returns null for it.
func (s *Server) v1ListCredential(ctx context.Context, r *http.Request) (context.Context, error) {
	var (
		class string
		user  *auth.SessionUser
		err   error
	)
	// With V1ModelsServeOAuthKey a key the app never caches (an OAuth client's key, an `Access` token)
	// is read from the primary as the app reads it, and decided as signed out (class uncacheable)
	// instead of `bearer-key-uncacheable`; an own list is still handed back below.
	// With V1ModelsServeOwnList a scoped key on a query naming an own list is also read for its user
	// and scope (auth.ListOptions.ScopedUser), the principal still once; otherwise nothing past it.
	ownNamed, ownErr := s.namesOwnList(r)
	scopedOwn := s.V1ModelsServeOwnList && ownErr == nil && ownNamed
	key, err := s.Resolver.ListCredentialKey(ctx, r, auth.ListOptions{SignedIn: s.V1ListSignedIn, Uncacheable: s.V1ModelsServeOAuthKey,
		ScopedUser: scopedOwn, NoSessionToken: s.V1ModelsServeKeyProvider, MalformedKey: s.V1ModelsAnswerMalformedKey})
	class, user = key.Class, key.User
	s.Metrics.V1ModelsListKey.WithLabelValues(EndpointV1Models, class).Inc()
	// A key with no ApiKey row (class miss): signed out with FEED_GO_V1_ANSWER_UNKNOWN_KEY, then decided
	// below as any signed-out key (an own list still handed back).
	if err = s.answerUnknownKey(EndpointV1Models, r, err); err != nil {
		return ctx, err
	}
	if user != nil {
		viewer, own, err := s.signedInViewer(ctx, r, user, "v1-models-key-own-list", OwnListCallerFullKey)
		if err != nil {
			return ctx, err
		}
		return withOwnList(withListViewer(ctx, viewer), own), nil
	}
	own, err := s.namesOwnList(r)
	if err != nil {
		return ctx, err
	}
	if own && key.ScopedRead {
		return s.scopedOwnList(ctx, r, key)
	}
	if own && s.V1ModelsAnswerKeyOwnListNoSession && noSessionKeyClass(key.Class) {
		return s.noSessionOwnList(ctx, r)
	}
	if own {
		return ctx, fallback.New("v1-models-key-own-list")
	}
	return context.WithValue(ctx, listSignedOutKey{}, true), nil
}

// The callers an own list is decided for (feed_go_v1_models_own_list_total's caller label).
const (
	OwnListCallerSession   = "session"
	OwnListCallerFullKey   = "full-key"
	OwnListCallerScopedKey = "scoped-key"
)

// OwnListCallers are the own-list callers, in the order the counter is seeded.
var OwnListCallers = []string{OwnListCallerSession, OwnListCallerFullKey, OwnListCallerScopedKey}

// The outcomes of a public list request naming an own list with V1ModelsServeOwnList on
// (feed_go_v1_models_own_list_total's outcome label).
const (
	// OwnListAnswered: answered here (200, or a 304 to it).
	OwnListAnswered = "answered"
	// OwnListUnauthorized: answered here with Node's 401 (nodeanswer.V1ModelsOwnListUnauthorized).
	OwnListUnauthorized = "unauthorized"
	// OwnListFixed: answered here with another fixed answer (a schema 400, the paging 429).
	OwnListFixed = "fixed"
	// OwnListFavoritesMissing: a favorites request whose bookmark collections Node would create first:
	// handed back (v1models.ErrFavoritesMissing).
	OwnListFavoritesMissing = "favorites-missing"
	// OwnListHandedBack: handed back under any other reason.
	OwnListHandedBack = "handed-back"
)

// OwnListOutcomes are the own-list outcomes, in the order the counter is seeded.
var OwnListOutcomes = []string{OwnListAnswered, OwnListUnauthorized, OwnListFixed, OwnListFavoritesMissing, OwnListHandedBack}

// The `reason` label of feed_go_v1_models_own_list_total: "" on every outcome but handed-back; on
// handed-back the request's fallback reason (fallback.Reason) when OwnListHandBackReasons holds it,
// OwnListReasonError for an error that is no fallback (feed_go_fallback_total's `error`), and
// OwnListReasonOther for any other reason, so the label stays bounded.
const (
	OwnListReasonError = "error"
	OwnListReasonOther = "other"
)

// ownListStoreReasons are the list route's hand-back reasons past the request alone (the own lists'
// reads, the signed-in viewer, the caches and stores the list compute reads, its configuration), the
// part of OwnListHandBackReasons that RequestFallbackReasons does not hold.
var ownListStoreReasons = []string{
	// The own lists (v1models.readOwnLists, scopedOwnList, ParseList). favorites-missing is its own
	// outcome and never reaches handed-back.
	"v1-models-own-list-favorites-gone", "v1-models-own-list-favorites-multiple",
	"v1-models-own-list-favorites-permission", "v1-models-own-list-favorites-query-page",
	"v1-models-own-list-favorites-recently-added", "v1-models-own-list-input",
	"v1-models-own-list-signed-out", "v1-models-own-list-unconfigured",
	// The signed-in viewer (signedInViewer, listViewerFor, ServeList's own username).
	"v1-models-signed-in-file-preferences", "v1-models-signed-in-own-username",
	// The list compute: the search, its configuration, the username and tag lookups, the caches.
	"v1-models-query-search-failed", "v1-models-unconfigured", "v1-models-unconfigured-urls",
	"v1-models-username-miss", "v1-models-username-miss-query", "v1-models-tag",
	"v1-models-data-miss", "v1-models-data-read-failed", "v1-models-tags-miss", "v1-models-tags-read-failed",
	"v1-models-tag-name-miss", "v1-models-tag-name-read-failed", "v1-models-tag-name-stale",
	"v1-models-files-miss", "v1-models-files-read-failed", "v1-models-files-stale",
	"v1-models-showcase-miss", "v1-models-showcase-miss-failed", "v1-models-showcase-stale",
	// Audit round 1 on #11277: reached after the caller is recorded (an own list beside
	// availability=Private, a curated version showcase on a listed model).
	"v1-models-availability-own-list", "v1-models-curated-showcase",
	"v1-models-membership-miss", "v1-models-membership-read-failed", "v1-models-filename",
	"v1-models-training-data", "v1-models-training-data-drift", "v1-models-training-data-unread",
	"v1-models-held-level-unset", "v1-models-lag-flag-failed", "v1-models-gallery-unconfigured",
	"v1-models-invalid-utf8", "v1-models-description-owner",
	"blocked-tags-miss", "blocked-tags-read-failed", "blocked-tags-stale", "blocked-tags-unconfigured",
	"gallery-settings-miss", "gallery-settings-miss-failed", "gallery-settings-read-failed", "gallery-settings-stale",
	"statement-timeout", "bulkhead",
}

// OwnListHandBackReasons is the closed `reason` set of an own list's handed-back outcome, sorted: the
// list route's request-determined fallbacks (RequestFallbackReasons[EndpointV1Models]), the reasons every
// compute can end in (computeFallbackReasons), ownListStoreReasons, OwnListReasonError and
// OwnListReasonOther. feed_go_v1_models_own_list_total is seeded with each, per caller.
func OwnListHandBackReasons() []string {
	return sortedUnion(RequestFallbackReasons()[EndpointV1Models], computeFallbackReasons, ownListStoreReasons,
		[]string{OwnListReasonError, OwnListReasonOther})
}

// ownListHandBackReasonSet is OwnListHandBackReasons as a set (built once).
var ownListHandBackReasonSet = func() map[string]bool {
	m := map[string]bool{}
	for _, r := range OwnListHandBackReasons() {
		m[r] = true
	}
	return m
}()

// ownListReason is the `reason` label of an own list handed back with err.
func ownListReason(err error) string {
	r := fallback.Reason(err)
	switch {
	case r == "":
		return OwnListReasonError
	case ownListHandBackReasonSet[r]:
		return r
	}
	return OwnListReasonOther
}

// ownListObs records the caller of a public list request naming an own list, once the route decided it
// (noteOwnList); serveV1ModelsLabelled counts it under the request's outcome.
type ownListObs struct{ caller string }

type ownListObsKey struct{}

// noteOwnList records caller on the request's observation, when there is one.
func noteOwnList(ctx context.Context, caller string) {
	if o, _ := ctx.Value(ownListObsKey{}).(*ownListObs); o != nil {
		o.caller = caller
	}
}

type ownListKey struct{}

// withOwnList marks the list request as one whose caller may read its own lists (own true).
func withOwnList(ctx context.Context, own bool) context.Context {
	if !own {
		return ctx
	}
	return context.WithValue(ctx, ownListKey{}, true)
}

// listOwnList reports whether withOwnList marked the request: the port then reads `favorites`, `hidden`
// and `followed` (v1models.ListRequest.OwnList).
func listOwnList(ctx context.Context) bool {
	v, _ := ctx.Value(ownListKey{}).(bool)
	return v
}

// ownListQuery reads the query's own-list keys as the handler does: authed, `favorites` or `hidden`
// named (authedOnlyOptions: `Object.keys(req.query)`, whatever the value); truthy, any of the three
// read true by its booleanString (searchViewer's `ownList`). A value the schema rejects is not decided
// here (`v1-models-own-list-input`).
func (s *Server) ownListQuery(r *http.Request) (authed, truthy bool, err error) {
	params, err := v1models.ParseSearch(r.URL.RawQuery, s.v1ListDecoding())
	if err != nil {
		return false, false, err
	}
	for _, p := range params {
		if !slices.Contains(auth.ListOwnListKeys, p.Key) {
			continue
		}
		if p.Key != "followed" {
			authed = true
		}
		b, err := v1models.OwnListValue(p.Values)
		if err != nil {
			return false, false, err
		}
		truthy = truthy || b
	}
	return authed, truthy, nil
}

// scopedOwnList decides a scoped key's request naming an own list (V1ModelsServeOwnList; DESIGN.md
// §16.16) as the Node route does:
//
//  1. MixedAuthEndpoint's getApiAuthSession(MODEL_VIEW_SCOPE): the key's session is its user
//     (key.ScopedUser; none for a key that stands for no session), and under REST_SCOPE_ENFORCE=enforce
//     none for a key holding neither ModelsRead nor AIServicesRead (applySessionScope);
//  2. the handler's authedOnlyOptions check (index.ts:71-77): `favorites` or `hidden` named with no
//     session, or under enforce without CollectionsRead (requestHoldsScope), is the 401
//     (`v1-models-own-list-key-no-session`, `v1-models-own-list-key-scope`; answered as
//     nodeanswer.V1ModelsOwnListUnauthorized). Off and report never refuse a held session;
//  3. searchViewer: the user, moderator rights withheld (withModeratorRightsFor: a scoped key keeps
//     none; the system account never reaches here), when an own list reads true and `availability` is
//     not Private (an unported key, handed back by the port); otherwise signed out.
//
// `followed` alone with no session is Node's signed-out search with hidePrivateModels off: not ported
// (`v1-models-own-list-signed-out`).
func (s *Server) scopedOwnList(ctx context.Context, r *http.Request, key auth.ListKey) (context.Context, error) {
	noteOwnList(ctx, OwnListCallerScopedKey)
	authed, truthy, err := s.ownListQuery(r)
	if err != nil {
		return ctx, err
	}
	enforce := s.RestScopeEnforce == "enforce"
	user := key.ScopedUser
	if user != nil && enforce && key.Scope&(auth.ScopeModelsRead|auth.ScopeAIServicesRead) == 0 {
		user = nil
	}
	if authed && user == nil {
		return ctx, ownListUnauthorized("v1-models-own-list-key-no-session")
	}
	if authed && enforce && key.Scope&auth.ScopeCollectionsRead == 0 {
		return ctx, ownListUnauthorized("v1-models-own-list-key-scope")
	}
	if user == nil {
		return ctx, fallback.New("v1-models-own-list-signed-out")
	}
	if !truthy {
		// searchViewer's undefined: the signed-out search, the own-list keys read false.
		return withOwnList(context.WithValue(ctx, listSignedOutKey{}, true), true), nil
	}
	viewer, err := listViewerFor(user)
	if err != nil {
		return ctx, err
	}
	// The route's `ownerView`: a scoped key is no full user credential (isSessionOrFullUserKey).
	viewer.NoOwnerView = true
	return withScopedOwnList(withOwnList(withListViewer(ctx, viewer), true)), nil
}

// noSessionKeyClass reports whether a list credential of class, decided here with no user
// (v1ListCredential's signed-out path), stands for no session in Node too: getApiAuthSession gives the
// handler no user for a key with no ApiKey row (ListKeyMiss, decided signed out with
// FEED_GO_V1_ANSWER_UNKNOWN_KEY), a full-scope key whose user stands for no session (ListKeyFullNoSession:
// banned, memorialized, the moderation account) and a token answered without a lookup (ListKeyOther,
// FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER). A scoped key and an OAuth client's key (ListKeyUncacheable)
// stand for a user, whose scope decides the 401: not decided here.
func noSessionKeyClass(class string) bool {
	switch class {
	case auth.ListKeyMiss, auth.ListKeyFullNoSession, auth.ListKeyOther:
		return true
	}
	return false
}

// noSessionOwnList decides a list request naming an own list whose credential stands for no session
// (V1ModelsAnswerKeyOwnListNoSession, noSessionKeyClass) as the handler does with no user
// (src/pages/api/v1/models/index.ts:74-80): `favorites` or `hidden` named, whatever its value, is the
// authedOnlyOptions 401 (`v1-models-own-list-key-no-session`); `followed` alone is no authedOnlyOption,
// so the signed-out search (no own-list mark: the port reads `followed` only with
// FEED_GO_V1_MODELS_SERVE_FOLLOWED_SIGNED_OUT, else `v1-models-followed`). A value the schema rejects is
// not decided here (`v1-models-own-list-input`), as on the scoped path.
func (s *Server) noSessionOwnList(ctx context.Context, r *http.Request) (context.Context, error) {
	authed, _, err := s.ownListQuery(r)
	if err != nil {
		return ctx, err
	}
	if authed {
		return ctx, ownListUnauthorized("v1-models-own-list-key-no-session")
	}
	return context.WithValue(ctx, listSignedOutKey{}, true), nil
}

// ownListUnauthorized is the handler's authedOnlyOptions 401 to a key, under its own reason.
func ownListUnauthorized(reason string) error {
	return nodeanswer.Wrap(fallback.New(reason), nodeanswer.Answer{
		Kind: nodeanswer.V1ModelsOwnListUnauthorized, Status: http.StatusUnauthorized, Body: []byte(nodeanswer.UnauthorizedBody),
	})
}

type scopedOwnListKey struct{}

// withScopedOwnList marks a list answered for a scoped key's user (scopedOwnList): its viewer class is
// V1ModelsViewerScopedKeyOwnList.
func withScopedOwnList(ctx context.Context) context.Context {
	return context.WithValue(ctx, scopedOwnListKey{}, true)
}

func scopedOwnListAnswer(ctx context.Context) bool {
	v, _ := ctx.Value(scopedOwnListKey{}).(bool)
	return v
}
