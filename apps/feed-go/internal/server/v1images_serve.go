package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The public serve path of `GET /api/v1/images` (DESIGN.md §13.8), behind ServeV1Images
// (FEED_GO_SERVE_V1_IMAGES, default off): the `/api/v1/models` routes' shape (serveV1Models) for the
// images route. The switch first, then the API request policy (a blocked region or a crawler's user
// agent is handed to the Node app), a serve slot from the one shared pool (MaxInFlight), the request
// budget, and the compute the shadow runs (v1ImagesCompute). An answer is the shadow-compared body
// and the headers PublicEndpoint and the handler set, plus X-Feed-Go-Served: go, or, to a conditional
// request the answer's ETag satisfies, Next's 304 (writeV1Models); every fallback is proxied to
// V1ImagesFallback (FEED_GO_V1_IMAGES_FALLBACK_URL), the route's one upstream (never V1Fallback). No origin check: PublicEndpoint answers any origin
// (CORS `*`, no credentials), and the route has no block-scope middleware.
//
// Signed-out callers only, by default: a request presenting any credential (an Authorization header, a
// `?token=`, a session cookie) is handed back to Node before anything is computed, as the model list
// does. With ServeV1ImagesBearer (FEED_GO_V1_IMAGES_SERVE_BEARER) an API credential is decided instead,
// as getApiAuthSession decides it (computeV1For, auth.Resolver.ImagesCredential; DESIGN.md §13.8.1),
// and the answer is the key's user's. With ServeV1ImagesSession (FEED_GO_V1_IMAGES_SERVE_SESSION) a
// session cookie is read as getServerAuthSession reads it and the answer is that session's (a
// moderator's is still handed back); off, a session cookie is handed back, a key's request included.

// errV1ImagesOff is the `v1-images-off` fallback: the public images route with ServeV1Images off.
var errV1ImagesOff = fallback.New("v1-images-off")

// ServeV1ImagesHTTP is the public `GET /api/v1/images` route. With ServeV1Images off every request is
// the `v1-images-off` fallback: nothing is computed and no serve slot is taken.
func (s *Server) ServeV1ImagesHTTP(w http.ResponseWriter, r *http.Request) {
	withProfileLabels(r.Context(), EndpointV1Images, "serve", func(ctx context.Context) {
		s.serveV1ImagesLabelled(w, r.WithContext(ctx))
	})
}

// serveV1ImagesLabelled is ServeV1ImagesHTTP under the request's profile labels (withProfileLabels).
func (s *Server) serveV1ImagesLabelled(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	endpoint := EndpointV1Images
	ctx, span := s.startSpan(r.Context(), r.Header, "serve", endpoint)
	defer span.End()
	if s.Tracer != nil {
		r = r.WithContext(ctx)
	}
	var (
		c   *computed
		err error
	)
	if !s.ServeV1Images {
		err = errV1ImagesOff
	} else if r, err = s.v1ImagesRequestPolicy(r); err == nil {
		c, err = s.computeServe(r, endpoint, s.v1ImagesCompute(true))
		if err == nil && c.v1Meta != nil {
			// generationDataRequiresLogin: counted only here, where the answer is written, so a probe
			// or a request handed back is never counted twice (chargeV1Meta).
			if err = s.chargeV1Meta(ctx, r, c.v1Meta.user); err != nil {
				c.release()
				c = nil
			}
		}
	}
	if err == nil {
		served := "served"
		if c.trivial {
			served = "served_empty"
		}
		writeV1Models(w, c, notModified(r, c))
		// The serve-side parity sample (off unless ServeParity.V1ImagesUpstream is set) copies what it
		// compares before the release; its replay starts only after the answer is written.
		// Not for a HEAD or POST computed as a GET (v1Method): the replay would repeat its method.
		var replay *parityReplay
		if r.Method == http.MethodGet {
			replay = s.sampleParity(r, endpoint, c, nil)
		}
		c.release()
		setOutcome(span, served)
		s.Metrics.Requests.WithLabelValues(endpoint, "serve", served).Inc()
		tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, "serve", served), time.Since(start).Seconds())
		s.startParity(replay) //nolint:contextcheck // the replay runs after the answer, on the server's background context (Close cancels it): it must outlive the request
		return
	}
	if s.answerRegionBlocked(ctx, span, start, w, endpoint, err) {
		return
	}
	// generationDataRequiresLogin: a fixed answer written for a request marked for the count is counted
	// first, as Node counts it before answering (chargeV1MetaFixed); past the ceiling its 429 replaces it.
	err = s.chargeV1MetaFixed(ctx, r, err)
	if s.answerV1Fixed(ctx, span, start, w, r, endpoint, err) {
		return
	}
	if !s.serveFallback(ctx, span, start, endpoint, err) {
		return
	}
	// An input port's reason with its switch on: handed back all the same (a shape the port leaves).
	if port, on := feed.V1InputPortOf(fallback.Reason(err), s.v1Ports()); on {
		s.countV1ImagesPort(port, V1ImagesPortHandedBack)
	}
	s.handBack(s.V1ImagesFallback, w, r, endpoint, err)
}

// The ports counted by feed_go_v1_images_input_port_total besides feed.V1InputPorts: the other methods
// (FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS) and the crawlers (FEED_GO_V1_IMAGES_SERVE_CRAWLERS).
const (
	V1ImagesPortOtherMethods = "other-methods"
	V1ImagesPortCrawlers     = "crawlers"
)

// The outcomes: answered (the input ports: the app's answer written here; other-methods and crawlers:
// decided here and computed, which may still hand back for a reason of its own) or handed-back.
const (
	V1ImagesPortAnswered   = "answered"
	V1ImagesPortHandedBack = "handed-back"
)

// V1ImagesPorts are every port label, in the order the counter is seeded.
func V1ImagesPorts() []string {
	return append(append([]string(nil), feed.V1InputPorts...), V1ImagesPortOtherMethods, V1ImagesPortCrawlers)
}

// countV1ImagesPort counts one outcome of port.
func (s *Server) countV1ImagesPort(port, outcome string) {
	if s.Metrics == nil || s.Metrics.V1ImagesInputPort == nil {
		return
	}
	s.Metrics.V1ImagesInputPort.WithLabelValues(EndpointV1Images, port, outcome).Inc()
}

// v1ImagesRequestPolicy is apiRequestPolicy for the public images route. With V1ImagesServeCrawlers the
// verified-crawler header is decided here as resolveVerifiedBotHeader decides it on an `/api/v1` path
// (crawlerRequestPolicy, the tRPC routes' decision) in place of the `crawler-user-agent` hand-back, and
// a crawler user agent's decision is counted (answered, or handed back `crawler-unreadable`).
func (s *Server) v1ImagesRequestPolicy(r *http.Request) (*http.Request, error) {
	if !s.V1ImagesServeCrawlers {
		return r, s.apiRequestPolicy(r)
	}
	out, err := s.crawlerRequestPolicy(r)
	if !errors.Is(err, errRegionBlocked) && apipolicy.IsCrawlerUserAgent(r.Header.Get("User-Agent")) {
		outcome := V1ImagesPortAnswered
		if err != nil {
			outcome = V1ImagesPortHandedBack
		}
		s.countV1ImagesPort(V1ImagesPortCrawlers, outcome)
	}
	return out, err
}

// v1ImagesCompute is the compute of the images route, the shadow's and the public route's alike
// (serving tells them apart): the request checks of v1ModelsPreflight (not a GET, any API credential;
// with the path's images bearer switch on, v1ImagesBearer, only the method: the port decides the
// credential), then, serving only, those of v1ImagesServeOnly; the port (computeV1, which serving also refuses a
// resolved session: computeV1For); then the body as JSON.stringify writes it (v1models.NodeBody) and
// the headers Node sends with it (v1models.ResponseHeaders with the handler's own no-store above SFW).
// Serving, a body with no known JSON.stringify text falls back (`v1-images-invalid-utf8`); in the
// shadow that body is compared as computed and its headers are not (uncompared).
func (s *Server) v1ImagesCompute(serving bool) func(context.Context, *http.Request) (*computed, error) {
	inner := func(ctx context.Context, r *http.Request) (*computed, error) { return s.computeV1For(ctx, r, serving) }
	if s.computeV1Fn != nil {
		inner = s.computeV1Fn
	}
	return func(ctx context.Context, r *http.Request) (*computed, error) {
		if serving {
			// The method first (v1Method): an answer, a fallback, or r as a GET for what follows.
			var err error
			if r, err = s.v1Method(r, EndpointV1Images); err != nil {
				return nil, err
			}
		}
		if !s.v1ImagesBearer(serving) {
			if err := v1ModelsPreflight(r); err != nil {
				return nil, err
			}
		} else if r.Method != http.MethodGet {
			// With the images bearer switch on, the credential is decided in the port (computeV1For).
			return nil, fallback.New("method")
		}
		if serving {
			if err := v1ImagesServeOnly(r, s.ServeV1ImagesSession); err != nil {
				return nil, err
			}
		}
		c, err := inner(ctx, r)
		if err != nil {
			return nil, err
		}
		body, ok := v1models.NodeBody(c.payload)
		if !ok {
			if serving {
				c.release()
				return nil, fallback.New("v1-images-invalid-utf8")
			}
			return c, nil
		}
		// The query already parsed in the port (so this cannot fail after an answer, but a serve never
		// writes headers it could not compute); its maturity inputs decide the handler's Cache-Control.
		in, err := feed.ParseV1With(r.URL.RawQuery, s.v1Ports())
		if err != nil {
			if serving {
				c.release()
				return nil, err
			}
			return c, nil
		}
		// body is c.payload, or a copy when an escape was rewritten; c.buf still owns the pooled bytes.
		c.payload = body
		c.headers = v1models.ResponseHeaders(v1models.HeaderInput{
			Credentialed:    v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery),
			VerifiedCrawler: verifiedCrawler(r),
			NoStore:         !in.WithinSFW(),
		}, body)
		return c, nil
	}
}

// v1ImagesBearer reports whether the images route decides an API credential on this path instead of
// falling back `bearer-token`: the public route with ServeV1ImagesBearer, the shadow with
// V1ImagesBearerAuth.
func (s *Server) v1ImagesBearer(serving bool) bool {
	if serving {
		return s.ServeV1ImagesBearer
	}
	return s.V1ImagesBearerAuth
}

// v1ImagesCredential is auth.Resolver.ImagesCredentialWith on this path. Serving with
// ServeV1ImagesQueryToken (FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN), a `?token=` with no Authorization
// header is read (auth.ImagesOptions.QueryToken) and its class counted
// (feed_go_v1_images_query_token_total), served or handed back alike. One answer is handed back here:
// a token that stands for no session (a `:` token, the orchestrator service token: class signed-out)
// on a request naming a session cookie (`v1-images-query-token-cookie`). Were that value a webhook
// token, Node would read the cookies instead of answering signed out; a hit cannot be one (it is an API
// key), so a key's request with a cookie is decided as the header key's is. The shadow (serving false)
// is unchanged: the Node sampler never samples a `?token=` request. Serving, a key with no ApiKey row
// (header or `?token=`) is answered signed out with FEED_GO_V1_ANSWER_UNKNOWN_KEY (answerUnknownKey).
func (s *Server) v1ImagesCredential(ctx context.Context, r *http.Request, serving bool) (auth.ImagesViewer, error) {
	opts := auth.ImagesOptions{QueryToken: serving && s.ServeV1ImagesQueryToken}
	if serving {
		opts.KeyScope, opts.Uncacheable = s.v1ImagesKeyOptions()
	}
	kv, class, err := s.Resolver.ImagesCredentialWith(ctx, r, opts)
	if class != "" && s.Metrics != nil {
		s.Metrics.V1ImagesQueryToken.WithLabelValues(EndpointV1Images, class).Inc()
	}
	if serving {
		// FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE / _OAUTH_KEY: each decision counted, answered or handed back.
		if opts.KeyScope != "" && kv.ShortOfScope {
			s.countV1ImagesKeyPort(V1ImagesKeyPortScope, err)
		}
		if opts.Uncacheable && kv.Uncacheable {
			s.countV1ImagesKeyPort(V1ImagesKeyPortOAuth, err)
		}
	}
	if err == nil && class == auth.ImagesQueryTokenSignedOut && v1models.HasSessionCookie(r.Header) {
		return auth.ImagesViewer{}, fallback.New("v1-images-query-token-cookie")
	}
	if serving && auth.UnknownKey(err) {
		// A key with no ApiKey row, in the header or (class miss) the `?token=`: signed out with
		// FEED_GO_V1_ANSWER_UNKNOWN_KEY (a `?token=` with a session cookie excepted). The shadow never
		// fills a miss, so it never sees one.
		return auth.ImagesViewer{}, s.answerUnknownKey(EndpointV1Images, r, err)
	}
	return kv, err
}

// The ports of FEED_GO_V1_IMAGES_SERVE_KEY_NONE, _KEY_SCOPE and _OAUTH_KEY, the port label of
// feed_go_v1_images_key_port_total.
const (
	V1ImagesKeyPortNone  = "key-none"
	V1ImagesKeyPortScope = "key-scope"
	V1ImagesKeyPortOAuth = "oauth-key"
)

// V1ImagesKeyPorts are the port labels, in the order the counter is seeded.
var V1ImagesKeyPorts = []string{V1ImagesKeyPortNone, V1ImagesKeyPortScope, V1ImagesKeyPortOAuth}

// The outcomes of a key port's decision: decided (the credential step answered: the request goes on
// to the page, which may still hand back for a reason of its own) or handed-back (the credential step
// fell back, under its own reason).
const (
	V1ImagesKeyPortDecided    = "decided"
	V1ImagesKeyPortHandedBack = "handed-back"
)

// countV1ImagesKeyPort counts one decision of port: decided when err is nil, else handed-back.
func (s *Server) countV1ImagesKeyPort(port string, err error) {
	if s.Metrics == nil || s.Metrics.V1ImagesKeyPort == nil {
		return
	}
	outcome := V1ImagesKeyPortDecided
	if err != nil {
		outcome = V1ImagesKeyPortHandedBack
	}
	s.Metrics.V1ImagesKeyPort.WithLabelValues(EndpointV1Images, port, outcome).Inc()
}

// v1ImagesKeyOptions are the public route's key switches as auth.ImagesOptions reads them: the app's
// REST_SCOPE_ENFORCE with ServeV1ImagesKeyScope on (else "": a key short of the scope is handed back),
// and ServeV1ImagesOAuthKey.
func (s *Server) v1ImagesKeyOptions() (keyScope string, uncacheable bool) {
	if s.ServeV1ImagesKeyScope {
		keyScope = s.RestScopeEnforce
	}
	return keyScope, s.ServeV1ImagesOAuthKey
}

// v1ImagesKeyNone reports whether the public route reads r, an Authorization header with no token
// part (auth.HeaderKeyNone), as resolveSession does: as a request with no API credential, whose
// cookies decide the session (ServeV1ImagesKeyNone). Off, such a request is `v1-images-key-none`.
func (s *Server) v1ImagesKeyNone(r *http.Request, serving bool) bool {
	return serving && s.ServeV1ImagesKeyNone && auth.HeaderKeyNone(r)
}

// v1APICredential reports whether an images request carries an API credential, read as loosely as
// v1ModelsPreflight reads one: any Authorization line (an empty one included) or any non-empty `token`
// query value (auth.AnyQueryToken). PublicEndpoint's own test (requestCarriesCallerCredentials) is no
// looser, and the looser reading only ever sends a request to ImagesCredential, which falls back on
// whatever it cannot read.
func v1APICredential(r *http.Request) bool {
	return len(r.Header.Values("Authorization")) > 0 || auth.AnyQueryToken(r.URL.RawQuery)
}

// v1Ports are the images route's port switches (none without the port's dependencies).
func (s *Server) v1Ports() feed.V1Ports {
	if s.V1 == nil {
		return feed.V1Ports{}
	}
	return s.V1.Ports
}

// v1ImagesServeOnly falls back, on the public route only, on a request whose answer or headers depend
// on something this service does not serve, before anything is computed:
//
//   - a conditional request whose headers fresh reads are not each one ASCII line
//     (`v1-images-conditional`, v1models.ConditionalUnsupported); every other conditional request is
//     computed and answered 304 or 200 as Next's fresh decides (notModified);
//   - a cookie under a session cookie name, valid or not (`v1-images-session-cookie`), unless session
//     (ServeV1ImagesSession): the route then serves signed-out callers only. With session the cookie is
//     read by the port (computeV1For), and the answer carries PublicEndpoint's credentialed arm
//     (`private`, `Vary: Authorization, Cookie`), which the cookie selects whether or not it resolves.
//
// In the shadow these do not drop a sample: the sampler forwards no conditional header, and a sample
// with a session cookie is computed for the viewer and compared, its headers too.
func v1ImagesServeOnly(r *http.Request, session bool) error {
	if v1models.ConditionalUnsupported(r.Header) {
		return fallback.New("v1-images-conditional")
	}
	if !session && v1models.HasSessionCookie(r.Header) {
		return fallback.New("v1-images-session-cookie")
	}
	return nil
}
