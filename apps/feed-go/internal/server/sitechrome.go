package server

import (
	"context"
	"errors"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/sitechrome"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureLiveNow and ProcedureSiteStatus are the page-chrome procedures served on their public routes
// only with Server.ServeLiveNow (FEED_GO_SERVE_LIVE_NOW) and Server.ServeSiteStatus
// (FEED_GO_SERVE_SITE_STATUS), each default off (DESIGN.md §39). Neither has a shadow.
const (
	ProcedureLiveNow    = "system.getLiveNow"
	ProcedureSiteStatus = "system.getSiteStatus"
)

// EndpointLiveNow and EndpointSiteStatus are their feed_endpoint labels.
const (
	EndpointLiveNow    = "live-now"
	EndpointSiteStatus = "site-status"
)

// The routes' own hand-back reasons (sitechrome's are the package's).
const (
	ReasonLiveNowBanned    = "live-now-banned"
	ReasonLiveNowAPIKey    = "live-now-api-key" //nolint:gosec // G101: a fallback reason, not a credential
	ReasonSiteStatusBanned = "site-status-banned"
	ReasonSiteStatusAPIKey = "site-status-api-key" //nolint:gosec // G101: a fallback reason, not a credential
)

var (
	// errLiveNowOff is the `live-now-off` fallback: the public route with its switch off.
	errLiveNowOff = fallback.New("live-now-off")
	// errSiteStatusOff is the `site-status-off` fallback: the public route with its switch off.
	errSiteStatusOff = fallback.New("site-status-off")
)

// ServeLiveNowHTTP is the public route of `system.getLiveNow`. Off (the default), every request is the
// `live-now-off` fallback: nothing is read and no serve slot is taken, the request is proxied to the
// Node app as it came. On, it runs the gates every public tRPC route runs and then computeLiveNow.
func (s *Server) ServeLiveNowHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureLiveNow)
}

// ServeSiteStatusHTTP is the public route of `system.getSiteStatus`, as ServeLiveNowHTTP is
// getLiveNow's (`site-status-off` with its switch off).
func (s *Server) ServeSiteStatusHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureSiteStatus)
}

// computeLiveNow answers a `system.getLiveNow` request (sitechrome.LiveNow), or returns a fallback.
func (s *Server) computeLiveNow(ctx context.Context, r *http.Request) (*computed, error) {
	if err := s.siteChromeGates(ctx, r, ReasonLiveNowBanned, ReasonLiveNowAPIKey); err != nil {
		return nil, err
	}
	v, err := sitechrome.LiveNow(ctx, s.SiteChrome)
	if err != nil {
		return nil, err
	}
	return s.siteChromeAnswer(ctx, r, v)
}

// computeSiteStatus answers a `system.getSiteStatus` request (sitechrome.SiteStatus at this request's
// instant), or returns a fallback.
func (s *Server) computeSiteStatus(ctx context.Context, r *http.Request) (*computed, error) {
	if err := s.siteChromeGates(ctx, r, ReasonSiteStatusBanned, ReasonSiteStatusAPIKey); err != nil {
		return nil, err
	}
	v, err := sitechrome.SiteStatus(ctx, s.SiteChrome, clock.Now().UnixMilli())
	if err != nil {
		return nil, err
	}
	return s.siteChromeAnswer(ctx, r, v)
}

// siteChromeGates are the checks both chrome routes make before reading anything.
//
// Served: a GET from a signed-out visitor or a signed-in session that is not banned or an API key's
// user. The procedures read no viewer, so everyone served gets the same answer. Neither takes an input
// (no `.input()`, so the app never parses one): an absent `input` and any envelope trpc.ParseInput
// reads (the web client sends `{"json":{}}`, or `{"json":{"authed":true}}` from a signed-in browser)
// are served alike; anything else is `input-envelope`, which the app answers. Handed back by name:
// `verified-bot` (the verified-crawler header while this service does not serve crawlers), banned
// (a banned session's context is not modelled), an API key (the procedures' `Full` scope check is
// not modelled). The X-Feed-Go-No-Handback header changes none of these.
func (s *Server) siteChromeGates(ctx context.Context, r *http.Request, banned, apiKey string) error {
	if s.SiteChrome == nil || s.SiteChrome.Redis == nil || s.Resolver == nil {
		return fallback.New("site-chrome-unconfigured")
	}
	if r.Method != http.MethodGet {
		return fallback.New("method")
	}
	if _, err := s.parseTRPCInput(r); err != nil && !errors.Is(err, trpc.ErrNoInput) {
		return fallback.Wrap("input-envelope", err)
	}
	if err := s.verifiedBotFallback(r); err != nil {
		return err
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return err
	}
	return siteChromeViewer(user, banned, apiKey)
}

// siteChromeViewer hands back the viewers siteChromeGates does not serve.
func siteChromeViewer(user *auth.SessionUser, banned, apiKey string) error {
	switch {
	case user == nil:
		return nil
	case user.Banned:
		return fallback.New(banned)
	case user.APIKey:
		return fallback.New(apiKey)
	}
	return nil
}

// siteChromeAnswer encodes v under the procedures' cache policy: edgeCacheIt({ ttl: CacheTTL.xs })
// (60 s) gives every answer that is not a batch's and not a verified crawler's the public 60/60/30 TTL,
// signed in or not (createContext's canCache is always true and nothing upstream sets skip); a
// verified crawler's answer gets edgeCacheIt's reqTTL 0, so the private default. An edge-cached answer
// is pinned to superjson (trpc.DevalueWrite).
func (s *Server) siteChromeAnswer(ctx context.Context, r *http.Request, v any) (*computed, error) {
	out := &computed{value: v}
	if !s.servesCrawler(r) {
		out.ttl = &trpc.SignedOutTTL
	}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
