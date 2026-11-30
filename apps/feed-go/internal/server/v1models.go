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
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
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
// (withSampled): its verified-crawler header is the app's own decision, and `[id]` reads the origin
// cache as a sample does (v1models.NodeBuiltWindow). A credential description (SampleCredentialHeader)
// goes on its context, not its headers.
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
	return &computed{payload: buf.Bytes(), buf: buf, trivial: ans.Trivial, cached: ans.Cached, notFound: ans.NotFound, absent: ans.NotFound && ans.Absent}, nil
}

// sampledRequest reports whether r was rebuilt from a Node sample (withSampled): `[id]` then reads the
// origin cache as a sample does.
func sampledRequest(r *http.Request) bool {
	return isSampled(r.Context())
}

// trainingDataVouch picks what vouches for the Training Data rules: a sample's header, or on a
// public request (where that header would be the client's and is never read) the rule sets the
// Node builds now answering published (DESIGN.md §16.8).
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
// signed-out caller; a session or an API credential falls back, whatever V1BearerAuth says.
func (s *Server) computeV1Models(ctx context.Context, r *http.Request) (*computed, error) {
	if s.V1Models == nil || s.V1Models.Deps == nil {
		return nil, fallback.New("v1-models-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	// Parsed before the session: Node answers a 400/401/429 without it.
	if _, err := s.V1Models.Deps.ParseList(r.URL.RawQuery, !sampledRequest(r)); err != nil {
		return nil, err
	}
	// With V1ModelsServeCredential the public route already decided the API credential as one Node
	// searches for signed out (v1ListCredential): its session comes from the key alone, the cookies are
	// not read. Otherwise an API credential falls back (DESIGN.md §4.2).
	if !listSignedOut(ctx) {
		if auth.HasAPICredential(r) {
			return nil, fallback.New("bearer-token")
		}
		user, err := s.Resolver.Resolve(ctx, r)
		if err != nil {
			return nil, err
		}
		if user != nil {
			// The viewer reaches the query (own-content carve-outs), the file preference and the metric
			// privacy: not ported.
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
		TrainingDataSQL: sqlHash, Rules: rules, Serving: !sampledRequest(r),
	})
	if err != nil {
		return nil, err
	}
	return v1ModelsAnswer(ans)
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
	host, err := v1ModelsHost(r)
	if err != nil {
		return nil, err
	}
	sqlHash, rules := s.trainingDataVouch(r)
	ans, err := v1models.ServeDetail(ctx, s.V1Models.Deps, v1models.DetailRequest{
		ID: id, RegionRestricted: s.regionRestricted(r), Serving: !sampledRequest(r), Host: host,
		TrainingDataSQL: sqlHash, Rules: rules,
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
func (s *Server) v1DetailCredential(ctx context.Context, r *http.Request) (context.Context, bool, error) {
	apiKey := len(r.Header.Values("Authorization")) > 0 || auth.AnyQueryToken(r.URL.RawQuery)
	if s.Resolver == nil {
		if apiKey {
			return ctx, apiKey, fallback.New("bearer-token")
		}
		return ctx, apiKey, fallback.New("v1-models-unconfigured")
	}
	if err := s.Resolver.DetailCredential(ctx, r); err != nil {
		return ctx, apiKey, err
	}
	return context.WithValue(ctx, credentialDecidedKey{}, true), apiKey, nil
}

// The classes of feed_go_v1_models_list_session_total (v1ListSession): what a public list request's
// session cookie resolved to. Bounded, and never the user.
const (
	// V1ModelsListSessionUnresolved: nobody (Resolve's nil): answered signed out.
	V1ModelsListSessionUnresolved = "unresolved"
	// V1ModelsListSessionResolved: a user who is not banned: handed back (`v1-models-session`).
	V1ModelsListSessionResolved = "resolved"
	// V1ModelsListSessionBanned: a banned user: handed back (`v1-models-session-banned`).
	V1ModelsListSessionBanned = "banned"
	// V1ModelsListSessionError: the resolve fell back (its own reason): handed back.
	V1ModelsListSessionError = "error"
)

// V1ModelsListSessionClasses are v1ListSession's classes, in the order the counter is seeded.
var V1ModelsListSessionClasses = []string{V1ModelsListSessionUnresolved, V1ModelsListSessionResolved, V1ModelsListSessionBanned, V1ModelsListSessionError}

// v1ListSession decides a public list request's session cookie (V1ListAnonSessions; DESIGN.md
// §16.13) as MixedAuthEndpoint does, and counts what it resolved to
// (feed_go_v1_models_list_session_total). Called only for a request that names a session cookie and
// carries no API credential (carriesListCredential), so Resolve reads the cookie as
// getServerAuthSession reads it (resolveSession: no bearer, so the hub cookie). nil, with the returned
// context holding the signed-out resolution (auth.WithResolved: the port's own Resolve reads it, not the
// cookie again), means Node answers the request with the signed-out body: getApiAuthSession returns
// null and the handler searches with no viewer. A user falls back `v1-models-session` (the viewer
// reaches the search: not ported), a banned user `v1-models-session-banned` (getApiAuthSession's
// whenBanned 'refuse': Node answers 403), and a failed resolve under its own reason.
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
	switch {
	case err != nil:
		class = V1ModelsListSessionError
	case user != nil && user.Banned:
		class = V1ModelsListSessionBanned
		err = fallback.New("v1-models-session-banned")
	case user != nil:
		class = V1ModelsListSessionResolved
		err = fallback.New("v1-models-session")
	}
	s.Metrics.V1ModelsListSession.WithLabelValues(EndpointV1Models, class).Inc()
	if err != nil {
		return ctx, err
	}
	return auth.WithResolved(ctx, nil, nil), nil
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
func (s *Server) v1ListCredential(ctx context.Context, r *http.Request) (context.Context, error) {
	class, err := s.Resolver.ListCredential(ctx, r)
	s.Metrics.V1ModelsListKey.WithLabelValues(EndpointV1Models, class).Inc()
	if err != nil {
		return ctx, err
	}
	params, err := feed.ParseSearch(r.URL.RawQuery)
	if err != nil {
		return ctx, fallback.New("v1-models-query-encoding")
	}
	for _, p := range params {
		if slices.Contains(auth.ListOwnListKeys, p.Key) {
			return ctx, fallback.New("v1-models-key-own-list")
		}
	}
	return context.WithValue(ctx, listSignedOutKey{}, true), nil
}
