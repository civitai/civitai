package server

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"net/http"
	"net/url"
	"runtime/debug"
	"slices"
	"strconv"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/evalcorpus"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The serve-side parity sampler (DESIGN.md §7.2). Once a route serves every request from Go, the
// Node shadow sampler sees none of them, so its comparison goes dark. For a sampled fraction of the
// requests this service SERVED, after the answer is written, the same request is replayed to the
// Node app the route hands back to (the tRPC routes: the fallback upstream; the public model routes:
// the /api/v1 one; site search: the /api/search one), and Node's body is compared with what was
// served, by the same comparator and into the same metric families as a shadow sample, under
// source="serve-parity".

// SourceLabel splits the comparison families (feed_go_shadow_compare_total,
// feed_go_shadow_field_diffs_total, feed_go_shadow_response_total) by where the Node answer came
// from: SourceShadow, a sample Node posted after it served; SourceServeParity, a replay of a request
// this service served.
const (
	SourceLabel       = "source"
	SourceShadow      = "shadow"
	SourceServeParity = "serve-parity"
	// SourceSSRShadow is a shadow sample of a page prefetch (ShadowRequest.Source ShadowSourceSSR),
	// counted in the feed_go_ssr_shadow_* families, never under SourceLabel.
	SourceSSRShadow = "ssr-shadow"
)

// ParityReplayHeader marks a replay. The Node app neither shadow-samples a request carrying it (the
// replay would otherwise be posted back here as a sample) nor writes it as devalue (the comparison
// reads superjson). A client that sends it itself only opts out of both, which changes nothing it reads.
const ParityReplayHeader = "X-Feed-Go-Parity-Replay"

// ParityEndpoints are the routes the sampler replays: the public tRPC routes whose answers the shadow
// comparison describes (no REST route: the Node implementation of each is deleted, below).
//
// Not model.getAll (EndpointModelGetAll): the Node app's implementation of it is deleted (DESIGN.md
// §20.2), so a replay would only reach the app's forwarder back to this service and compare this
// service with itself.
//
// Not image.getImagesAsPostsInfinite (EndpointAsPosts), the `GET /api/v1/models` list
// (EndpointV1Models) or `GET /api/v1/models/[id]` (EndpointV1ModelsID): the Node app's implementation
// of each is deleted, so a replay would only reach the app's forwarder back to this service and
// compare this service with itself. The two model routes' replay code (parityReplaysCredential's list
// classes, parityReplaysQueryToken's `[id]` class) is never reached now; it stays, with the unit ledger
// that drives it (TestParityReplaysCredentialOnIDQueryToken).
//
// Not site search (EndpointSearch) either, for the same reason (DESIGN.md §20.3); a replay would also
// charge the viewer's rate-limit window a second time. Its replay code (the replay, its rate-limit
// refund, the churn check behind FEED_GO_SEARCH_PARITY_FACET_COUNTS) is deleted.
//
// Not the images route (EndpointV1Images) either, for the same reason (DESIGN.md §20.5); its upstream
// (ServeParity.V1ImagesUpstream, FEED_GO_SERVE_PARITY_V1_IMAGES) is therefore never used.
//
// placement.getRemixGalleryVisibility (EndpointRemixVisibility) has no Node shadow at all, so its
// replays are the only evidence that a served answer is Node's; the one that matters most is a host
// Node refuses (the router's host check, NOT_FOUND) that Go served, counted apart as ParityNodeNotFound.
// If its Node implementation is ever deleted, take it out of this list as as-posts, model.getAll, the
// model list, `[id]`, site search, the images route and model-versions were: tRPC answers a procedure it
// does not have with a 404 NOT_FOUND too, which would read as node_not_found.
//
// Not `GET /api/v1/model-versions/[id]` (EndpointV1ModelVersions) either: its Node implementation is
// deleted (DESIGN.md §20.8), so a replay would only reach the app's forwarder back to this service and
// compare this service with itself, and a signed key replay (FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS,
// §37.6) would also have this service bookkeep the key a second time. Its replay code (the
// v1-model-versions class of parityReplaysCredential, keyReplay, signReplay and the signed series) is
// never reached now; it stays, with the unit tests that drive it. A deployment that still names it in
// FEED_GO_SERVE_PARITY_ENDPOINT_RATES is refused at startup (cmd/feed-go/main.go), so that rate pair is
// removed before a release built from this list rolls.
//
// So no REST route is replayed: the /api/v1 upstream (V1Upstream) is never used by a replay now.
var ParityEndpoints = []string{EndpointInfinite, EndpointRemixVisibility}

// Outcomes of feed_go_serve_parity_total. Every sampled served request ends in exactly one.
const (
	ParityCompared          = "compared"           // Node answered 200 with a tRPC result; compared (the result is in feed_go_shadow_compare_total)
	ParityDroppedQueue      = "dropped_queue"      // every replay slot was busy
	ParitySkippedBulkhead   = "skipped_bulkhead"   // the pod's serve slots were near full
	ParitySkippedCredential = "skipped_credential" // the request carried an API credential
	ParitySkippedClosing    = "skipped_closing"    // shutting down
	ParityUpstreamError     = "upstream_error"     // the Node app could not be reached, or broke the connection
	ParityUpstreamStatus    = "upstream_status"    // the Node app answered a status other than 200 (on v1-models-id and v1-model-versions, other than 200 or 404)
	ParityTimeout           = "timeout"            // the replay ran past its deadline
	ParityBadBody           = "bad_body"           // Node's body was not a tRPC result (a REST route: not JSON) or over maxParityBody, or a devalue answer would not re-encode as superjson
	// ParityNodeNotFound: on placement.getRemixGalleryVisibility only, Node answered the replay with its
	// NOT_FOUND (a 404 whose body is a tRPC error with data.code NOT_FOUND) where Go served an answer: a
	// host Node's router check refuses. A mismatch, counted here and as the comparison result of the same
	// name (feed_go_shadow_compare_total{source="serve-parity"}), never as upstream_status. Every other
	// route's 404 stays upstream_status.
	ParityNodeNotFound = "node_not_found"
	// ParitySkippedTrainingDataOmitted: the answer left every Training Data file out on a rules drift
	// (computed trainingDataOmitted, FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT). It differs from Node's
	// by design while Node lists one of those files, so it is never replayed nor counted as a match or
	// a mismatch. Reachable where parityOutcomeReachable says.
	ParitySkippedTrainingDataOmitted = "skipped_training_data_omitted"
)

// ServeParityOutcomes is every outcome, seeded at 0 per ParityEndpoints.
var ServeParityOutcomes = []string{ParityCompared, ParityDroppedQueue, ParitySkippedBulkhead, ParitySkippedCredential,
	ParitySkippedClosing, ParityUpstreamError, ParityUpstreamStatus, ParityTimeout, ParityBadBody, ParityNodeNotFound,
	ParitySkippedTrainingDataOmitted}

// parityOutcomeReachable reports whether a replay of endpoint can end in outcome: node_not_found on
// remix-gallery-visibility only, skipped_training_data_omitted on the model list and model-versions only
// (neither is replayed now, so it is seeded on no route).
func parityOutcomeReachable(endpoint, outcome string) bool {
	switch outcome {
	case ParityNodeNotFound:
		return endpoint == EndpointRemixVisibility
	case ParitySkippedTrainingDataOmitted:
		return endpoint == EndpointV1Models || endpoint == EndpointV1ModelVersions
	}
	return true
}

// parityResults are the comparison results a replay can count (a served answer is never a fallback,
// so never unsupported, deadline or go_error); the seeded series, where parityResultReachable.
var parityResults = []string{"match", "match_empty", "match_cached", "fields", "order", "membership", "bad_request", ParityNodeNotFound}

// parityResultReachable reports whether a replay of endpoint can count result: match_cached only on
// the single-model route (the one with a cached answer, served_cached); order not there (one model:
// ClassifyV1ModelID has none); match_empty where a served answer can be trivial (emptyReachable), and
// on the single-model route, whose trivial answer is the not-found body it serves as Node's 404
// (not_found) and replays like any other answer.
func parityResultReachable(endpoint, result string) bool {
	if endpoint == EndpointRemixVisibility {
		// One object, no item list: a differing body is `fields` (shadow.Classify finds no items).
		switch result {
		case "order", "membership", "match_empty", "match_cached":
			return false
		}
	}
	switch result {
	case ParityNodeNotFound:
		return parityOutcomeReachable(endpoint, ParityNodeNotFound)
	case "match_cached":
		return cachedEndpoint(endpoint)
	case "order":
		return !singleObjectEndpoint(endpoint)
	case "match_empty":
		return emptyReachable(endpoint, "serve") || singleObjectEndpoint(endpoint)
	}
	return true
}

// singleObjectEndpoint: a REST route answering one object (ClassifyV1ModelID, no order) whose
// trivial answer is its not-found body, served as Node's 404 and replayed like any other answer.
func singleObjectEndpoint(endpoint string) bool {
	return endpoint == EndpointV1ModelsID || endpoint == EndpointV1ModelVersions
}

// DefaultServeParityTimeout bounds one replay, the Node app's answer and the comparison included.
const DefaultServeParityTimeout = 10 * time.Second

// DefaultServeParityWorkers is the replay slots per pod (Queue's capacity in production).
const DefaultServeParityWorkers = 4

// maxParityBody bounds Node's body held for one replay, as maxShadowBody bounds a sample.
const maxParityBody = maxShadowBody

// ServeParity configures the sampler. A nil *ServeParity or a Rate of 0 is off; so is a route whose
// upstream is nil (Upstream for the tRPC routes, V1Upstream for the model routes, V1ImagesUpstream for
// the images route).
type ServeParity struct {
	// Rate is FEED_GO_SERVE_PARITY_SAMPLE_RATE: the fraction of served requests replayed (0 = off).
	Rate float64
	// Rates are FEED_GO_SERVE_PARITY_ENDPOINT_RATES: per-endpoint overrides of Rate (rateFor). An
	// endpoint named here is replayed at its own rate, 0 included; every other one at Rate.
	Rates map[string]float64
	// Upstream answers the replay: the fallback proxy to the Node app (FEED_GO_FALLBACK_URL), with
	// its own error accounting (a replay's failure is not a fallback's).
	Upstream http.Handler
	// V1Upstream answers the replay of a public model route (`/api/v1/models`, `/api/v1/models/[id]`):
	// its own proxy to the Node app those routes hand back to (FEED_GO_V1_FALLBACK_URL). nil: those
	// routes are not replayed.
	V1Upstream http.Handler
	// V1ImagesUpstream answers the replay of the public images route (`/api/v1/images`): its own proxy
	// to the Node app that route hands back to (FEED_GO_V1_IMAGES_FALLBACK_URL), set only with
	// FEED_GO_SERVE_PARITY_V1_IMAGES. nil: the route is not replayed. Its API-key answers are replayed
	// too, as are the list's answered keys and `[id]`'s `?token=` answers (parityReplaysCredential).
	V1ImagesUpstream http.Handler
	// Queue holds one slot per replay in flight (DefaultServeParityWorkers); a full queue drops the
	// replay (dropped_queue). Never waited on.
	Queue chan struct{}
	// Timeout bounds one replay (0 = DefaultServeParityTimeout).
	Timeout time.Duration
	// Random picks the sample (nil = math/rand/v2's Float64).
	Random func() float64
	// V1ModelVersionsKeys is FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS (default off): a served
	// `GET /api/v1/model-versions/[id]` answer to an API-key request (an Authorization line or a
	// `?token=`) is replayed with that credential instead of skipped_credential, signed so the Node app
	// does not bookkeep the copy as a request of its own (KeyReplaySecret, signReplay; DESIGN.md §37.6).
	// Needs KeyReplaySecret. Never reached while the route is not in ParityEndpoints (on).
	V1ModelVersionsKeys bool
	// KeyReplaySecret is the key of the replay's proof (signReplay; config.ParityReplaySecret:
	// FEED_GO_PARITY_REPLAY_SECRET, else AUTH_INTERNAL_TOKEN, both held by the Node app too). Only its MAC
	// is ever sent; "" signs nothing, and then no key request is replayed.
	KeyReplaySecret string
	// Now is the signing clock (nil = time.Now).
	Now func() time.Time
}

func (p *ServeParity) now() time.Time {
	if p.Now != nil {
		return p.Now()
	}
	return time.Now()
}

// ParityReplayAuthHeader carries a signed key replay's proof (the Node app's
// src/server/auth/feed-go-parity-replay-auth.ts): `v2.<unix seconds>.<hex HMAC-SHA256>`. Only this
// service's own replay sets it (replayProof, the fallback proxy's Rewrite); a client's is removed from
// every request this service forwards to the Node app.
const ParityReplayAuthHeader = "X-Feed-Go-Parity-Replay-Auth"

// ReplayProofMaxSkew is how far either side of the Node app's clock a proof's time may be (the app's
// REPLAY_AUTH_MAX_SKEW_SECONDS). The proof is made immediately before the replay is sent and checked when
// the app receives it: the window only has to cover the clock difference between two NTP-synchronised
// pods and one in-cluster hop, both well under a second.
const ReplayProofMaxSkew = 5 * time.Second

// signReplay is the proof of a key replay sent at now: HMAC-SHA256 under secret of
// "feed-go-parity-replay:v2\n<seconds>\n<METHOD>\n<Host>\n<request URI>\n<hex SHA-256 of the
// Authorization value>", over exactly what the Node app reads (req.method, the Host header, req.url, the
// Authorization header, "" when absent; a `?token=` is in the request URI). So a proof stands for one
// request: another key, host, path, query or method does not verify. If anything in between rewrote
// one of them the proof would not verify either, and the replay would be bookkept as any request (the
// fail-safe direction).
func signReplay(secret string, now time.Time, method, host, requestURI, authorization string) string {
	cred := sha256.Sum256([]byte(authorization))
	mac := hmac.New(sha256.New, []byte(secret))
	sec := strconv.FormatInt(now.Unix(), 10)
	_, _ = mac.Write([]byte("feed-go-parity-replay:v2\n" + sec + "\n" + method + "\n" + host + "\n" + requestURI + "\n" +
		hex.EncodeToString(cred[:])))
	return "v2." + sec + "." + hex.EncodeToString(mac.Sum(nil))
}

type replayProofKey struct{}

// WithReplayProof marks ctx as carrying this service's own key-replay proof (its replay, and tests).
func WithReplayProof(ctx context.Context, proof string) context.Context {
	return context.WithValue(ctx, replayProofKey{}, proof)
}

// ReplayProof is the proof a request's context carries ("" for every request but this service's own
// signed replay). The fallback proxy sets ParityReplayAuthHeader to it, and removes the header
// otherwise, so a client's own header never reaches the Node app through this service.
func ReplayProof(ctx context.Context) string {
	p, _ := ctx.Value(replayProofKey{}).(string)
	return p
}

// keyReplay reports whether a served answer to an API-key request on endpoint is replayed signed, with
// its credential (V1ModelVersionsKeys, model versions only). Only for a request carrying an
// Authorization line or a `?token=`: a session cookie is no API credential, and its answers are
// replayed as every cookie answer is.
func (p *ServeParity) keyReplay(endpoint string, r *http.Request) bool {
	return p != nil && p.V1ModelVersionsKeys && p.KeyReplaySecret != "" && endpoint == EndpointV1ModelVersions &&
		(len(r.Header.Values("Authorization")) > 0 || auth.AnyQueryToken(r.URL.RawQuery))
}

// upstream is the Node app a replay of endpoint goes to: the one the route hands its fallbacks to
// (V1Upstream for the public model routes, whose hand-backs go to V1Fallback; V1ImagesUpstream for
// the images route; Upstream for the tRPC ones,
// Fallback), never another, so a replay reaches no app the request would not have reached as a
// hand-back. nil for any other endpoint.
func (p *ServeParity) upstream(endpoint string) http.Handler {
	switch endpoint {
	case EndpointV1Models, EndpointV1ModelsID, EndpointV1ModelVersions:
		return p.V1Upstream
	case EndpointV1Images:
		return p.V1ImagesUpstream
	case EndpointInfinite, EndpointRemixVisibility:
		return p.Upstream
	}
	return nil
}

// rateFor is endpoint's replay rate: its own (Rates), else Rate.
func (p *ServeParity) rateFor(endpoint string) float64 {
	if r, ok := p.Rates[endpoint]; ok {
		return r
	}
	return p.Rate
}

// on reports whether endpoint's served answers are sampled.
func (p *ServeParity) on(endpoint string) bool {
	return p != nil && p.rateFor(endpoint) > 0 && isParityEndpoint(endpoint) && p.upstream(endpoint) != nil
}

// draw is the sample decision for one served answer of endpoint: true for a fraction rateFor of them.
func (p *ServeParity) draw(endpoint string) bool {
	random := p.Random
	if random == nil {
		random = rand.Float64
	}
	return random() < p.rateFor(endpoint)
}

func (p *ServeParity) timeout() time.Duration {
	if p.Timeout > 0 {
		return p.Timeout
	}
	return DefaultServeParityTimeout
}

// parityQueueLen is the replays in flight (0 with the sampler off).
func (s *Server) parityQueueLen() int {
	if s.Parity == nil {
		return 0
	}
	return len(s.Parity.Queue)
}

// seedServeParity: every outcome, and every comparison result a replay can count, per replayed
// endpoint, reads 0 rather than an absent series.
func (m *Metrics) seedServeParity() {
	for _, o := range ServeParityOutcomes {
		// The signed key replays: model versions only (ServeParity.keyReplay); never skipped_credential.
		if slices.Contains(ParityEndpoints, EndpointV1ModelVersions) && o != ParitySkippedCredential &&
			parityOutcomeReachable(EndpointV1ModelVersions, o) {
			m.ServeParitySigned.WithLabelValues(EndpointV1ModelVersions, o)
		}
	}
	for _, e := range ParityEndpoints {
		for _, o := range ServeParityOutcomes {
			if parityOutcomeReachable(e, o) {
				m.ServeParity.WithLabelValues(e, o)
			}
		}
		for _, r := range parityResults {
			if parityResultReachable(e, r) {
				m.ParityResults.WithLabelValues(e, r)
			}
		}
		for _, r := range []string{"match", "mismatch", "uncompared"} {
			m.ParityResponse.WithLabelValues(e, r)
		}
	}
	// No site-search churn-check series (feed_go_search_parity_index_reads_total,
	// feed_go_search_parity_churn_total): site search is not replayed (ParityEndpoints).
}

// parityReplay is what a replay needs, taken from the served request before the handler returns: the
// request is rebuilt from it, never read after.
type parityReplay struct {
	endpoint string
	method   string
	url      url.URL
	host     string
	remote   string
	header   http.Header
	// crawler and crawlerDecided are the verified-crawler decision trpcRequestPolicy made
	// (crawlerDecision): the capture records the request as the app's policy leaves it (policyHeader).
	// The replay itself sends header as it came, so Node decides it again.
	crawler        string
	crawlerDecided bool
	// goBody is the served answer's superjson envelope; nil when it was written as devalue, and then
	// value is encoded as superjson in the background (the comparison reads superjson, as the shadow
	// compute writes it).
	goBody  []byte
	value   any
	ttl     *trpc.CacheTTL
	trivial bool
	cached  bool
	// headers are a REST route's served response headers (computed.headers), for the REST header
	// comparison; nil on the tRPC routes.
	headers []v1models.Header
	// viewer is the served request's viewer, for the eval capture (viewerKnown false: none observed,
	// or the capture is off; viewerErr then the resolve's error, if one was observed).
	// callerLimit is the served request's caller-limit state (nil: not counted here), whose count the
	// replay takes back (callerRequest.replayed): the app counts the replay itself.
	callerLimit *callerRequest
	// signed: a key replay (ServeParity.keyReplay), sent with its proof (signReplay).
	signed      bool
	viewer      evalcorpus.Viewer
	viewerKnown bool
	viewerErr   error
}

// sampleParity decides, for an answer serve has just written, whether it is replayed, and takes the
// replay's copy of the request and the answer (and of the viewer the compute resolved, observed by
// viewer: nil with the eval capture off). Call it before c is released. Returns nil when not sampled
// (every skip after the sample decision is counted).
func (s *Server) sampleParity(r *http.Request, endpoint string, c *computed, viewer *viewerObs) *parityReplay {
	if !s.Parity.on(endpoint) || !s.Parity.draw(endpoint) {
		return nil
	}
	return s.sampledParity(r, endpoint, c, viewer)
}

// sampledParity is sampleParity once the answer is drawn for the sample: the skips after the draw,
// each counted, and the replay's copy.
func (s *Server) sampledParity(r *http.Request, endpoint string, c *computed, viewer *viewerObs) *parityReplay {
	// An answer without its Training Data files (a rules drift) is not Node's by design: never compared.
	signed := s.Parity.keyReplay(endpoint, r)
	if c.trainingDataOmitted {
		s.countParity(endpoint, signed, ParitySkippedTrainingDataOmitted)
		return nil
	}
	// A credential Node treats as its own viewer (an API key, a `?token=`) is never replayed: the
	// replay would present it again, and its answer can depend on the key's scopes. The images route's
	// API-key answers, the list's answered keys and `[id]`'s `?token=` answers are the exceptions
	// (parityReplaysCredential).
	if parityCredential(r) && !parityReplaysCredential(endpoint, r, c) && !signed {
		s.Metrics.ServeParity.WithLabelValues(endpoint, ParitySkippedCredential).Inc()
		return nil
	}
	// A pod whose serve slots are near full has no room for the extra comparison work.
	if limit := s.maxInFlight(); s.inFlight.Load()*4 >= limit*3 {
		s.countParity(endpoint, signed, ParitySkippedBulkhead)
		return nil
	}
	rep := &parityReplay{
		endpoint: endpoint,
		method:   r.Method,
		url:      *r.URL,
		host:     r.Host,
		remote:   r.RemoteAddr,
		header:   r.Header.Clone(),
		ttl:      c.ttl,
		trivial:  c.trivial,
		cached:   c.cached,
		headers:  slices.Clone(c.headers),
		// The served call's caller-limit count, taken back when the replay is sent.
		callerLimit: callerRequestOf(r.Context()),
		signed:      signed,
	}
	if r.URL.User != nil {
		u := *r.URL.User
		rep.url.User = &u
	}
	rep.crawler, rep.crawlerDecided = crawlerDecision(r.Context())
	if u, seen, err := viewer.get(); seen {
		rep.viewer, rep.viewerKnown, rep.viewerErr = evalViewer(u, rep.crawler != ""), err == nil, err
	}
	if c.devalue {
		rep.value = c.value
	} else {
		rep.goBody = bytes.Clone(c.payload)
	}
	return rep
}

// parityReplaysCredential reports whether a served answer to a credentialed request is replayed with
// its credential: on the images route only, for an answer computed for the key's user (the api-key and
// api-key-scoped classes: ServeV1ImagesBearer). A credential that stands for no session (a download or
// service token, a client-credentials key: api-key-anon) is never re-sent: its answer is anyone's,
// which the signed-out replays already compare. That route's answer is the key's user's, which is exactly what the
// replay compares, and the replay goes only to the Node app the request would have been handed back
// to, which reads the key from the principal cache as the served compute did (a served key had no
// lastUsedAt write due). The list route's answers to an API key are replayed too
// (V1ModelsViewerAPIKeySignedOut, V1ModelsServeCredential): served as the signed-out body because
// the key is not a full-scope personal key, which the replay holds to Node's own reading of the same
// key, so a key Node starts searching as its user reads as a body difference rather than nothing. So
// are its answers to a full-scope personal key computed for the key's user (V1ModelsViewerFullKey,
// V1ListSignedIn): the replay is Node's search as that same user, which the answer is held to. (A
// session cookie is no API credential: a signed-in session's answer is replayed with the request's
// own cookies, like every cookie answer.) `[id]`'s answers to a `?token=` with no Authorization line are replayed too (parityReplaysQueryToken).
// On the images route the same two classes cover a `?token=` key FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN
// answered (only a principal-cache hit is answered for its user): the replay's URL is the request's own
// (rep.url), its `?token=` included, so Node reads the same value through readRequestBearerToken, and a
// body or header that differs is a mismatch like any other replay's.
// Every other credentialed answer is still skipped_credential.
func parityReplaysCredential(endpoint string, r *http.Request, c *computed) bool {
	if c == nil {
		return false
	}
	if endpoint == EndpointV1Models {
		return c.viewerClass == V1ModelsViewerAPIKeySignedOut || c.viewerClass == V1ModelsViewerFullKey ||
			c.viewerClass == V1ModelsViewerScopedKeyOwnList
	}
	if endpoint == EndpointV1ModelsID {
		return parityReplaysQueryToken(r, c)
	}
	if endpoint != EndpointV1Images {
		return false
	}
	switch c.viewerClass {
	case V1ViewerAPIKey, V1ImagesViewerAPIKeyScoped:
		return true
	}
	return false
}

// parityReplaysQueryToken reports whether an `[id]` answer is replayed with the request's `?token=`:
// one computed with the credential decided (V1BearerAuth: v1DetailCredential; viewer class api-key) for
// a request with no Authorization line, an empty one included, and a non-empty `token` query value
// (auth.AnyQueryToken, as PublicEndpoint's requestCarriesCallerCredentials reads it). Node's `[id]`
// (src/pages/api/v1/models/[id].ts) is a PublicEndpoint behind withBlockScope: PublicEndpoint resolves
// no session, and withBlockScope reads only the Authorization header, so the token reaches no lookup
// and no write there; it changes only the credentialed Vary and Cache-Control, which the replay compares
// as the headers. The body is the anonymous one, read from the `id` path parameter only (its 400 and
// 404 bodies name the id, never the token). So the replay, which goes only to the Node app the request
// would have been handed back to, compares that body and those headers. An Authorization line keeps the
// answer skipped_credential: withBlockScope reads it, and may resolve it.
func parityReplaysQueryToken(r *http.Request, c *computed) bool {
	if r == nil || c.viewerClass != V1ViewerAPIKey {
		return false
	}
	return len(r.Header.Values("Authorization")) == 0 && auth.AnyQueryToken(r.URL.RawQuery)
}

func isParityEndpoint(endpoint string) bool {
	return slices.Contains(ParityEndpoints, endpoint)
}

// parityCredential reports whether r carries an API credential, read as loosely as any route reads
// one: auth.HasAPICredential (the tRPC routes), or any Authorization line, an empty one included, or
// any non-empty `token` query value (auth.AnyQueryToken: the model routes' reading,
// v1ModelsPreflight). The looser reading only ever skips a replay.
func parityCredential(r *http.Request) bool {
	return auth.HasAPICredential(r) || len(r.Header.Values("Authorization")) > 0 || auth.AnyQueryToken(r.URL.RawQuery)
}

// parityCaptured reports whether a compared replay of endpoint is also written to the eval capture
// (T2, DESIGN.md §19.6): the tRPC routes only. The model routes' replays are compared, not captured.
func parityCaptured(endpoint string) bool {
	return isParityEndpoint(endpoint) && !isRESTEndpoint(endpoint)
}

// startParity runs rep in the background, bounded by the replay queue (full: dropped_queue) and
// registered with the shutdown wait (Close cancels it and waits). Never blocks, never touches the
// served response.
func (s *Server) startParity(rep *parityReplay) {
	if rep == nil {
		return
	}
	s.shadowMu.Lock()
	if s.closing {
		s.shadowMu.Unlock()
		s.countParity(rep.endpoint, rep.signed, ParitySkippedClosing)
		return
	}
	select {
	case s.Parity.Queue <- struct{}{}:
	default:
		s.shadowMu.Unlock()
		s.countParity(rep.endpoint, rep.signed, ParityDroppedQueue)
		return
	}
	s.shadows.Add(1)
	s.shadowMu.Unlock()
	// A replay in flight overlaps any shadow phase (endPhase attributes no CPU across it).
	s.shadowStarts.Add(1)
	go func() { //nolint:contextcheck // runs after the served answer, on the server's background context (Close cancels it)
		defer s.shadows.Done()
		defer func() { <-s.Parity.Queue }()
		defer func() {
			if v := recover(); v != nil {
				s.panicked("serve-parity", v, debug.Stack())
			}
		}()
		ctx, cancel := context.WithTimeout(s.background(), s.Parity.timeout())
		defer cancel()
		s.countParity(rep.endpoint, rep.signed, s.replay(ctx, rep))
	}()
}

// countParity counts one replay's outcome (feed_go_serve_parity_total), and a signed key replay's in
// its own series too (feed_go_serve_parity_signed_total).
func (s *Server) countParity(endpoint string, signed bool, outcome string) {
	s.Metrics.ServeParity.WithLabelValues(endpoint, outcome).Inc()
	if signed {
		s.Metrics.ServeParitySigned.WithLabelValues(endpoint, outcome).Inc()
	}
}

// replay sends rep to the Node app and compares its answer; it returns the outcome.
func (s *Server) replay(ctx context.Context, rep *parityReplay) string {
	// The served request's own target, sent only to the fixed upstream (the fallback proxy rewrites
	// scheme and host to FEED_GO_FALLBACK_URL), never to a host the request names.
	proof := ""
	if rep.signed {
		u := rep.url
		proof = signReplay(s.Parity.KeyReplaySecret, s.Parity.now(), rep.method, rep.host, u.RequestURI(), rep.header.Get("Authorization"))
		ctx = WithReplayProof(ctx, proof)
	}
	req, err := http.NewRequestWithContext(ctx, rep.method, rep.url.String(), nil) //nolint:gosec // G704: see above; the upstream is fixed
	if err != nil {
		return ParityBadBody
	}
	u := rep.url
	req.URL = &u
	req.Host = rep.host
	req.RemoteAddr = rep.remote
	req.Header = rep.header
	// The body's length is the request's own (NewRequestWithContext), never a copied header line.
	req.Header.Del("Content-Length")
	req.Header.Del("Transfer-Encoding")
	// The transport negotiates (and decodes) its own compression: the comparison reads a plain body.
	req.Header.Del("Accept-Encoding")
	// The client's trace context is not the replay's: kept, Node's span of a background replay would
	// join the user's trace (the proxy injects nothing over it from this span-less context).
	for _, h := range replayStrippedTraceHeaders {
		req.Header.Del(h)
	}
	sel := CompareSelection(rep.endpoint)
	if sel.REST {
		// Node answers a conditional request its ETag satisfies with a bodiless 304: the replay asks
		// for the body, which is what Go computed whether it wrote a 200 or a 304.
		req.Header.Del("If-None-Match")
		req.Header.Del("If-Modified-Since")
	}
	req.Header.Set(ParityReplayHeader, "1")
	// A proof only this service can make, and only for a key replay: never carried over from the
	// client's own request, whatever it sent.
	req.Header.Del(ParityReplayAuthHeader)
	if proof != "" {
		req.Header.Set(ParityReplayAuthHeader, proof)
	}
	// The app counts the replay against the caller rate limit: this service's count of the served call
	// is taken back first (one count per call, and no 429 to an admitted call's replay).
	rep.callerLimit.replayed(ctx)
	rec := &replayRecorder{header: http.Header{}}
	status := s.serveReplay(rec, s.Parity.upstream(rep.endpoint), req)
	switch {
	case s.isClosing():
		// Shutdown cancelled it (Close cancels the background context): a rollout, not a slow Node.
		return ParitySkippedClosing
	case ctx.Err() != nil:
		return ParityTimeout
	case status != "":
		return status
	case rec.status == http.StatusNotFound && parityOutcomeReachable(rep.endpoint, ParityNodeNotFound) && !rec.over && nodeNotFound(rec.body.Bytes()):
		// Go served an answer; Node refuses the same request as missing (on remix-gallery-visibility, a
		// host its router's check refuses). Its own mismatch, readable apart from any other status.
		s.Metrics.ParityResults.WithLabelValues(rep.endpoint, ParityNodeNotFound).Inc()
		return ParityNodeNotFound
	case rec.status != http.StatusOK && (!singleObjectEndpoint(rep.endpoint) || rec.status != http.StatusNotFound):
		// `[id]`'s and a model version's 404 is an answer (its not-found body), compared like a 200.
		if rec.status == http.StatusBadGateway && rec.body.Len() == 0 {
			// The proxy's own answer to a Node app it could not reach (fallbackProxy's ErrorHandler).
			return ParityUpstreamError
		}
		return ParityUpstreamStatus
	case rec.over:
		return ParityBadBody
	}
	sink := compareSink{source: SourceServeParity, results: s.Metrics.ParityResults, diffs: s.Metrics.ParityDiffs, response: s.Metrics.ParityResponse}
	// Node's headers picked from the list a sampler of the endpoint picks (the REST list on the model
	// routes), and compared over it.
	nodeHeaders := PickResponseHeaders(rec.header, sel.HeaderNames(sel.HeaderSet()))
	if sel.REST {
		// A model route answers plain JSON (res.json), compared as its shadow sample is.
		node := rec.body.Bytes()
		if !json.Valid(node) {
			return ParityBadBody
		}
		c := &computed{payload: rep.goBody, trivial: rep.trivial, cached: rep.cached, headers: rep.headers}
		s.compareAnswer(ctx, sel, sink, c, node, nodeHeaders, sel.HeaderSet(), nil)
		return ParityCompared
	}
	var env struct {
		Result *struct {
			Data json.RawMessage `json:"data"`
		} `json:"result"`
	}
	if err := json.Unmarshal(rec.body.Bytes(), &env); err != nil || env.Result == nil || len(env.Result.Data) == 0 {
		return ParityBadBody
	}
	goBody := rep.goBody
	if goBody == nil {
		buf, err := superjson.SerializeBuffer(rep.value)
		if err != nil {
			return ParityBadBody
		}
		defer buf.Release()
		goBody = buf.Bytes()
	}
	c := &computed{payload: goBody, ttl: rep.ttl, trivial: rep.trivial, cached: rep.cached}
	out := s.compareAnswer(ctx, sel, sink, c, env.Result.Data, nodeHeaders, sel.HeaderSet(), nil)
	s.captureParity(rep, env.Result.Data, nodeHeaders, out)
	return ParityCompared
}

// nodeNotFound reports whether body is a tRPC error whose code is NOT_FOUND, as the Node app writes
// one unbatched query's error to a replay (superjson: `{"error":{"json":{…,"data":{"code":"NOT_FOUND"}}}}`).
func nodeNotFound(body []byte) bool {
	var env struct {
		Error *struct {
			JSON *struct {
				Data *struct {
					Code string `json:"code"`
				} `json:"data"`
			} `json:"json"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &env) != nil || env.Error == nil || env.Error.JSON == nil || env.Error.JSON.Data == nil {
		return false
	}
	return env.Error.JSON.Data.Code == "NOT_FOUND"
}

// replayStrippedTraceHeaders are the W3C trace-context and baggage headers a replay never forwards.
var replayStrippedTraceHeaders = []string{"Traceparent", "Tracestate", "Baggage"}

// isClosing: Close has begun.
func (s *Server) isClosing() bool {
	s.shadowMu.Lock()
	defer s.shadowMu.Unlock()
	return s.closing
}

// serveReplay runs upstream for req, turning ReverseProxy's mid-body abort (a panic with
// http.ErrAbortHandler) into an outcome. "" = it returned normally.
func (s *Server) serveReplay(rec *replayRecorder, upstream http.Handler, req *http.Request) (outcome string) {
	defer func() {
		if v := recover(); v != nil {
			if err, ok := v.(error); ok && errors.Is(err, http.ErrAbortHandler) {
				outcome = ParityUpstreamError
				return
			}
			panic(v)
		}
	}()
	upstream.ServeHTTP(rec, req)
	return ""
}

// pickResponseHeaders is what the Node sampler sends as a sample's responseHeaders
// (pickShadowResponseHeaders): shadow.ComparedHeaders only, lowercased, each value cut at 1024
// characters, Set-Cookie as the literal `present`.
func pickResponseHeaders(h http.Header) map[string]string {
	return PickResponseHeaders(h, shadow.ComparedHeaders)
}

// maxComparedHeaderValue is the Node sampler's cut on a mirrored header value.
const maxComparedHeaderValue = 1024

// replayRecorder is the ResponseWriter a replay's upstream writes into: the status, the headers, and
// at most maxParityBody bytes of body (past it, the rest is discarded and over set, never an error the
// proxy would log).
type replayRecorder struct {
	header http.Header
	status int
	body   bytes.Buffer
	over   bool
}

func (r *replayRecorder) Header() http.Header { return r.header }

// Flush is a no-op: the proxy flushes a streamed answer as it copies it, and nothing reads this one
// before it ends.
func (r *replayRecorder) Flush() {}

func (r *replayRecorder) WriteHeader(code int) {
	if r.status == 0 && code >= 200 {
		r.status = code
	}
}

func (r *replayRecorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	if r.over || r.body.Len()+len(b) > maxParityBody {
		r.over = true
		return len(b), nil
	}
	return r.body.Write(b)
}
