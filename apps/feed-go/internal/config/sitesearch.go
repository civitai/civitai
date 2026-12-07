package config

import (
	"errors"
	"os"
	"strings"
)

// SiteSearch is the `POST /api/search/[...path]` port's settings (DESIGN.md §18.3), read apart from
// Config so the endpoint's knobs live in one place.
type SiteSearch struct {
	// Serve is FEED_GO_SERVE_SEARCH (default off): compute `/api/search/*` on the public listener. Off,
	// every request there is the `search-off` fallback, proxied to FallbackURL as it came.
	Serve bool
	// FallbackURL is FEED_GO_SEARCH_FALLBACK_URL: the Node app that answers `/api/search` today. Every
	// fallback of the public route is proxied to it; unset, the route is not mounted. Never defaulted to
	// another route's upstream.
	FallbackURL string
	// Host is NEXT_PUBLIC_SEARCH_HOST and APIKey SEARCH_TOKEN_API_KEY, else SEARCH_API_KEY (`??`: an
	// unset SEARCH_TOKEN_API_KEY, not an empty one, reads the second): the backend and key postToSearch
	// uses. Only the public route calls the backend (the shadow reshapes the response Node recorded).
	Host   string
	APIKey string
	// APIKeyNext is APIKey's value once the backend's master key is rotated: SEARCH_TOKEN_API_KEY_NEXT
	// when APIKey is SEARCH_TOKEN_API_KEY, else SEARCH_API_KEY_NEXT. Set, the client uses whichever of
	// the two the backend accepts (sitesearch.Client.SetNextAPIKey). Unset = APIKey only.
	APIKeyNext string
	// FastDecode (FEED_GO_SEARCH_FAST_DECODE), AcceptBrotli (FEED_GO_SEARCH_ACCEPT_BR) and HTTP1
	// (FEED_GO_SEARCH_HTTP1) are the backend call's transport switches (sitesearch.ClientOptions), each
	// default off.
	FastDecode   bool
	AcceptBrotli bool
	HTTP1        bool
	// LeanPassthrough is FEED_GO_SEARCH_LEAN_PASSTHROUGH (default off): read the Node app's
	// `site-search-passthrough` flag, and while it is on answer a request Node passes through as Node
	// does (sitesearch.Compute). Off, the flag is not read.
	LeanPassthrough bool
	// ParityFacetCounts is FEED_GO_SEARCH_PARITY_FACET_COUNTS (default off): a serve-side parity
	// replay whose hits are the same, in the same order, and whose every difference is a churnable count
	// over the matched set is result `facet_counts` instead of `membership` when every index the request
	// read moved between the served call and Node's answer (server.ServeParity.SearchFacetCounts,
	// server.SearchDeps.IndexStamps).
	ParityFacetCounts bool
	// MetadataAPIKey is FEED_GO_SEARCH_METADATA_API_KEY: the key the churn check above reads each
	// index's metadata with (`GET /indexes/<uid>`; the backend's indexes.get action), on the same Host.
	// Unset or blank, the check reads with APIKey, the key the search calls use. Nothing else reads it.
	MetadataAPIKey string
	// MetadataAPIKeyNext is FEED_GO_SEARCH_METADATA_API_KEY_NEXT: MetadataAPIKey's value once the
	// backend's master key is rotated, used as APIKeyNext is. Unset = MetadataAPIKey only.
	MetadataAPIKeyNext string
	// ServeProfanity is FEED_GO_SEARCH_SERVE_PROFANITY (default off): on the SFW site, a search the
	// profanity check refuses (verdict profane) is answered here with the Node app's 422 refusal,
	// after the rate limit counted it as Node does, instead of handed back (`search-profanity`). An
	// unproven verdict is handed back either way.
	ServeProfanity bool
	// ProfanityUnicode is FEED_GO_SEARCH_PROFANITY_UNICODE (default off): the SFW site's profanity
	// check decides text past ASCII too (profanity.Checker.Unicode: obscenity's confusables, UTF-16
	// indexing, JavaScript's trim and toLowerCase), instead of calling every such query unproven
	// (`text`). What it cannot prove stays unproven under its own reason. Read by the shadow and the
	// public route alike.
	ProfanityUnicode bool
	// AnswerMethod is FEED_GO_SEARCH_ANSWER_METHOD (default off): a public request whose method is not
	// POST is answered here as the Node route's wrapper answers it (MixedAuthEndpoint: the CORS
	// preflight's 200 to OPTIONS, the 405 to any other method) instead of handed back (`method`). A
	// request Next could answer otherwise (a body its parser reads first, a path that is not this
	// route's, a conditional request not decided as Next decides it) is handed back under its own
	// reason.
	AnswerMethod bool
	// AnswerRegionBlocked is FEED_GO_SEARCH_ANSWER_REGION_BLOCKED (default off): a public request from a
	// blocked region that the route's wrapper passes to the handler unchanged (server.searchRegionDecided)
	// gets the handler's 451 here, with the wrapper's headers; off, it is the `region-blocked` hand-back.
	AnswerRegionBlocked bool
	// AnswerMethodEscapedPath is FEED_GO_SEARCH_ANSWER_METHOD_ESCAPED_PATH (default off): with
	// AnswerMethod, a non-POST request to an escaped path Next still routes to the route is answered
	// as the wrapper answers it; off, it is the `search-method-path` hand-back.
	AnswerMethodEscapedPath bool
	// ServeCredential is FEED_GO_SEARCH_SERVE_CREDENTIAL (default off): a public request carrying an API
	// key in its Authorization header is decided as the Node route's wrapper decides it (the key's
	// session, server.searchCredential) instead of handed back (`bearer-token`); with
	// AnswerRegionBlocked, a blocked region's request with such a key gets the handler's 451 with the
	// wrapper's credentialed headers. Inert without FEED_GO_BEARER_AUTH (no key is resolved). A
	// `?token=` stays handed back.
	ServeCredential bool
	// AnswerInvalid is FEED_GO_SEARCH_ANSWER_INVALID (default off): a public POST whose body the route's
	// schema certainly refuses (400 invalid_search_request), to a path the route's catch-all receives
	// but does not answer (404 not_found), or naming an index the route does not search (403
	// index_not_accessible) gets Node's status and code here, with this service's message, after the
	// rate limit and the profanity refusal as Node orders them; off, it is the `search-input-invalid`,
	// `search-path` or `search-index` hand-back.
	AnswerInvalid bool
	// AnswerUpstreamRejection is FEED_GO_SEARCH_ANSWER_UPSTREAM_REJECTION (default off): a search the
	// backend rejects with a 4xx (but 401 and 403) gets that status and the backend's error object, as
	// Node passes it through; off, it is the `search-upstream-status` hand-back.
	AnswerUpstreamRejection bool
	// AnswerRateLimited is FEED_GO_SEARCH_ANSWER_RATE_LIMITED (default off): a public request past the
	// route's rate limit gets Node's 429 with its Retry-After here, the request counted as Node counts
	// it; off, it is the `search-rate-limited` hand-back (refunded, for Node to count and answer).
	AnswerRateLimited bool
	// AnswerBodyParser is FEED_GO_SEARCH_ANSWER_BODY_PARSER (default off): a public POST whose body
	// Next's API body parser refuses before the route runs gets that answer here: its 413 past the 1 MB
	// limit, its 400 to a JSON body JSON.parse cannot read (`Body exceeded 1mb limit`, `Invalid JSON`,
	// as text with next.config's headers alone); off, the `search-body-size` and `search-input`
	// hand-backs.
	AnswerBodyParser bool
	// StripUnknownKeys is FEED_GO_SEARCH_STRIP_UNKNOWN_KEYS (default off): a body key outside the route's
	// schema is dropped unread, as zod strips it, instead of the `input-unknown-key` hand-back.
	StripUnknownKeys bool
	// AnswerBanned is FEED_GO_SEARCH_ANSWER_BANNED (default off): a banned session's request gets the
	// wrapper's 403 here (getApiAuthSession's refusal), instead of the `search-banned` hand-back.
	AnswerBanned bool
	// AnswerUnknownKey is FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY (default off): a public request whose API key
	// the primary has no ApiKey row for (FEED_GO_BEARER_KEY_MISS_FILL's read found none: an unknown,
	// deleted or expired key) is searched signed out with the credentialed headers, as Node answers it
	// (getSessionFromBearerToken returns null and MixedAuthEndpoint's headers are a header read), instead
	// of handed back (`bearer-key-unknown`); with AnswerRegionBlocked, a blocked region's such request
	// gets the handler's 451 with those headers (DESIGN.md §16.15, §18.7). Needs FEED_GO_BEARER_AUTH and
	// FEED_GO_SEARCH_SERVE_CREDENTIAL (ValidateUnknownKey); inert without FEED_GO_BEARER_KEY_MISS_FILL
	// (no miss is read, so none is ever unknown). The env name's FEED_GO_SEARCH_ prefix ties it to the
	// site-search route alone.
	AnswerUnknownKey bool
}

// LoadSiteSearch reads the SiteSearch settings from the environment.
func LoadSiteSearch() SiteSearch {
	key, ok := os.LookupEnv("SEARCH_TOKEN_API_KEY")
	keyNext := os.Getenv("SEARCH_TOKEN_API_KEY_NEXT")
	if !ok {
		key = os.Getenv("SEARCH_API_KEY")
		keyNext = os.Getenv("SEARCH_API_KEY_NEXT")
	}
	return SiteSearch{
		Serve:       boolEnv("FEED_GO_SERVE_SEARCH", false),
		FallbackURL: strings.TrimSpace(os.Getenv("FEED_GO_SEARCH_FALLBACK_URL")),
		Host:        strings.TrimSpace(os.Getenv("NEXT_PUBLIC_SEARCH_HOST")),
		APIKey:      key,
		APIKeyNext:  keyNext,

		FastDecode:      boolEnv("FEED_GO_SEARCH_FAST_DECODE", false),
		AcceptBrotli:    boolEnv("FEED_GO_SEARCH_ACCEPT_BR", false),
		HTTP1:           boolEnv("FEED_GO_SEARCH_HTTP1", false),
		LeanPassthrough: boolEnv("FEED_GO_SEARCH_LEAN_PASSTHROUGH", false),

		ParityFacetCounts:       boolEnv("FEED_GO_SEARCH_PARITY_FACET_COUNTS", false),
		ServeProfanity:          boolEnv("FEED_GO_SEARCH_SERVE_PROFANITY", false),
		ProfanityUnicode:        boolEnv("FEED_GO_SEARCH_PROFANITY_UNICODE", false),
		AnswerMethod:            boolEnv("FEED_GO_SEARCH_ANSWER_METHOD", false),
		AnswerRegionBlocked:     boolEnv("FEED_GO_SEARCH_ANSWER_REGION_BLOCKED", false),
		AnswerMethodEscapedPath: boolEnv("FEED_GO_SEARCH_ANSWER_METHOD_ESCAPED_PATH", false),
		ServeCredential:         boolEnv("FEED_GO_SEARCH_SERVE_CREDENTIAL", false),
		AnswerInvalid:           boolEnv("FEED_GO_SEARCH_ANSWER_INVALID", false),
		AnswerUpstreamRejection: boolEnv("FEED_GO_SEARCH_ANSWER_UPSTREAM_REJECTION", false),
		AnswerRateLimited:       boolEnv("FEED_GO_SEARCH_ANSWER_RATE_LIMITED", false),
		AnswerBodyParser:        boolEnv("FEED_GO_SEARCH_ANSWER_BODY_PARSER", false),
		StripUnknownKeys:        boolEnv("FEED_GO_SEARCH_STRIP_UNKNOWN_KEYS", false),
		AnswerBanned:            boolEnv("FEED_GO_SEARCH_ANSWER_BANNED", false),
		AnswerUnknownKey:        boolEnv("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY", false),
		MetadataAPIKey:          strings.TrimSpace(os.Getenv("FEED_GO_SEARCH_METADATA_API_KEY")),
		MetadataAPIKeyNext:      strings.TrimSpace(os.Getenv("FEED_GO_SEARCH_METADATA_API_KEY_NEXT")),
	}
}

// Validate refuses FEED_GO_SERVE_SEARCH without the route's upstream (FEED_GO_SEARCH_FALLBACK_URL) or
// without the search backend (NEXT_PUBLIC_SEARCH_HOST): the route could then answer nothing it falls
// back on, or nothing at all.
func (c SiteSearch) Validate() error {
	if c.Serve && c.FallbackURL == "" {
		return errors.New("FEED_GO_SERVE_SEARCH is on without FEED_GO_SEARCH_FALLBACK_URL: the public /api/search route needs the Node app that serves it for its fallbacks")
	}
	if c.Serve && c.Host == "" {
		return errors.New("FEED_GO_SERVE_SEARCH is on without NEXT_PUBLIC_SEARCH_HOST: the public /api/search route reads the search backend the Node app reads")
	}
	return nil
}

// ValidateUnknownKey refuses FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY without bearerAuth (FEED_GO_BEARER_AUTH:
// no API key is resolved, so none is ever found to have no row) or without
// FEED_GO_SEARCH_SERVE_CREDENTIAL (the route hands back every API credential as `bearer-token` before
// reading it): either way the setting would claim what it cannot do.
func (c SiteSearch) ValidateUnknownKey(bearerAuth bool) error {
	if !c.AnswerUnknownKey {
		return nil
	}
	switch {
	case !bearerAuth && !c.ServeCredential:
		return errors.New("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY is on without FEED_GO_BEARER_AUTH and FEED_GO_SEARCH_SERVE_CREDENTIAL: site search reads no API key without both")
	case !bearerAuth:
		return errors.New("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY is on without FEED_GO_BEARER_AUTH: site search reads API keys with the key resolver that switch turns on")
	case !c.ServeCredential:
		return errors.New("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY is on without FEED_GO_SEARCH_SERVE_CREDENTIAL: site search hands back every API credential unread without that switch")
	}
	return nil
}
