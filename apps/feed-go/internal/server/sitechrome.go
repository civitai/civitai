package server

import (
	"context"
	"errors"
	"net/http"
	"strings"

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
	// ProcedureBugLatest is served only with Server.ServeBugLatest (FEED_GO_SERVE_BUG_LATEST).
	ProcedureBugLatest = "bug.getLatest"
	// ProcedureChatUnreadCount and ProcedureDismissedAnnouncements are the signed-in chrome reads, served
	// only with Server.ServeChatUnreadCount (FEED_GO_SERVE_CHAT_UNREAD_COUNT) and
	// Server.ServeDismissedAnnouncements (FEED_GO_SERVE_DISMISSED_ANNOUNCEMENTS), each default off
	// (DESIGN.md §41). Neither has a shadow.
	ProcedureChatUnreadCount        = "chat.getUnreadCount"
	ProcedureDismissedAnnouncements = "announcement.getDismissedAnnouncements"
)

// EndpointLiveNow and EndpointSiteStatus are their feed_endpoint labels.
const (
	EndpointLiveNow    = "live-now"
	EndpointSiteStatus = "site-status"
	EndpointBugLatest  = "bug-latest"

	EndpointChatUnreadCount        = "chat-unread-count"
	EndpointDismissedAnnouncements = "dismissed-announcements"
)

// The routes' own hand-back reasons (sitechrome's are the package's).
const (
	ReasonLiveNowBanned    = "live-now-banned"
	ReasonLiveNowAPIKey    = "live-now-api-key" //nolint:gosec // G101: a fallback reason, not a credential
	ReasonSiteStatusBanned = "site-status-banned"
	ReasonSiteStatusAPIKey = "site-status-api-key" //nolint:gosec // G101: a fallback reason, not a credential
	ReasonBugLatestBanned  = "bug-latest-banned"
	ReasonBugLatestAPIKey  = "bug-latest-api-key" //nolint:gosec // G101: a fallback reason, not a credential
	// ReasonBugLatestHostPort: a Host with a port. getRequestDomainColor matches the host as sent (port
	// included) and has a localhost fallback this port does not model.
	ReasonBugLatestHostPort = "bug-latest-host-port"

	// The signed-in chrome reads' viewer hand-backs. Both procedures are protectedProcedure: Node answers
	// a signed-out or deleted viewer 401 and a banned one 403, and checks an API key's scope
	// (`UserRead` for getUnreadCount, the default for getDismissedAnnouncements), which this port does
	// not model. Each is handed back, so the app answers it as it always has.
	ReasonChatUnreadCountSignedOut        = "chat-unread-count-signed-out"
	ReasonChatUnreadCountBanned           = "chat-unread-count-banned"
	ReasonChatUnreadCountAPIKey           = "chat-unread-count-api-key" //nolint:gosec // G101: a fallback reason, not a credential
	ReasonChatUnreadCountDeleted          = "chat-unread-count-deleted"
	ReasonDismissedAnnouncementsSignedOut = "dismissed-announcements-signed-out"
	ReasonDismissedAnnouncementsBanned    = "dismissed-announcements-banned"
	ReasonDismissedAnnouncementsAPIKey    = "dismissed-announcements-api-key" //nolint:gosec // G101: a fallback reason, not a credential
	ReasonDismissedAnnouncementsDeleted   = "dismissed-announcements-deleted"
	ReasonDismissedAnnouncementsHostPort  = "dismissed-announcements-host-port"
)

var (
	// errLiveNowOff is the `live-now-off` fallback: the public route with its switch off.
	errLiveNowOff = fallback.New("live-now-off")
	// errSiteStatusOff is the `site-status-off` fallback: the public route with its switch off.
	errSiteStatusOff = fallback.New("site-status-off")
	// errBugLatestOff is the `bug-latest-off` fallback: the public route with its switch off.
	errBugLatestOff = fallback.New("bug-latest-off")
	// errChatUnreadCountOff is the `chat-unread-count-off` fallback: the public route with its switch off.
	errChatUnreadCountOff = fallback.New("chat-unread-count-off")
	// errDismissedAnnouncementsOff is the `dismissed-announcements-off` fallback.
	errDismissedAnnouncementsOff = fallback.New("dismissed-announcements-off")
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

// ServeBugLatestHTTP is the public route of `bug.getLatest`, as ServeLiveNowHTTP is getLiveNow's
// (`bug-latest-off` with its switch off).
func (s *Server) ServeBugLatestHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureBugLatest)
}

// ServeChatUnreadCountHTTP is the public route of `chat.getUnreadCount`, as ServeLiveNowHTTP is
// getLiveNow's (`chat-unread-count-off` with its switch off).
func (s *Server) ServeChatUnreadCountHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureChatUnreadCount)
}

// ServeDismissedAnnouncementsHTTP is the public route of `announcement.getDismissedAnnouncements`
// (`dismissed-announcements-off` with its switch off).
func (s *Server) ServeDismissedAnnouncementsHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureDismissedAnnouncements)
}

// computeLiveNow answers a `system.getLiveNow` request (sitechrome.LiveNow), or returns a fallback.
func (s *Server) computeLiveNow(ctx context.Context, r *http.Request) (*computed, error) {
	if _, err := s.siteChromeGates(ctx, r, s.siteChromeConfigured(), ReasonLiveNowBanned, ReasonLiveNowAPIKey); err != nil {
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
	if _, err := s.siteChromeGates(ctx, r, s.siteChromeConfigured(), ReasonSiteStatusBanned, ReasonSiteStatusAPIKey); err != nil {
		return nil, err
	}
	v, err := sitechrome.SiteStatus(ctx, s.SiteChrome, clock.Now().UnixMilli())
	if err != nil {
		return nil, err
	}
	return s.siteChromeAnswer(ctx, r, v)
}

// computeBugLatest answers a `bug.getLatest` request (sitechrome.LatestBug for the request's domain
// color at this instant), or returns a fallback.
//
// The input (`getBugsInput.pick({ domain }).default({})`) is read as zod reads it: keys outside the
// schema (`authed`) are stripped, and `domain`, when sent, must be one of DomainColor's values (else
// Node's 400: `input-invalid`, handed back) and is then overwritten by applyRequestDomainColor with
// getRequestDomainColor(req): the walked color of the request's Host (browsing.HostColors.ColorOf), or
// none. A Host with a port is ReasonBugLatestHostPort.
func (s *Server) computeBugLatest(ctx context.Context, r *http.Request) (*computed, error) {
	configured := s.BugLatest != nil && s.BugLatest.Replica != nil
	in, err := s.siteChromeGates(ctx, r, configured, ReasonBugLatestBanned, ReasonBugLatestAPIKey)
	if err != nil {
		return nil, err
	}
	if d, ok := in["domain"]; ok {
		switch d {
		case "red", "green", "blue", "all":
		default:
			return nil, fallback.New("input-invalid")
		}
	}
	if strings.Contains(r.Host, ":") {
		return nil, fallback.New(ReasonBugLatestHostPort)
	}
	v, err := sitechrome.LatestBug(ctx, s.BugLatest, s.Hosts.ColorOf(r.Host), clock.Now())
	if err != nil {
		return nil, err
	}
	return s.siteChromeAnswer(ctx, r, v)
}

// siteChromeConfigured: the cache-key routes have their store.
func (s *Server) siteChromeConfigured() bool {
	return s.SiteChrome != nil && s.SiteChrome.Redis != nil
}

// siteChromeGates are the checks the chrome routes make before reading anything; it returns the
// decoded input (nil when absent).
//
// Served: a GET from a signed-out visitor or a signed-in session that is not banned or an API key's
// user. The procedures read no viewer, so everyone served gets the same answer. Neither takes an input
// (no `.input()`, so the app never parses one): an absent `input` and any envelope trpc.ParseInput
// reads (the web client sends `{"json":{}}`, or `{"json":{"authed":true}}` from a signed-in browser;
// system.getLiveNow, system.getSiteStatus and bug.getLatest are in SHARED_EDGE_CACHE_PROCEDURES, so a
// signed-in browser sends `{"json":{}}` for them) are served alike; anything else is
// `input-envelope`, which the app answers. Handed back by name: `verified-bot` (the verified-crawler
// header while this service does not serve crawlers), banned (a banned session's context is not
// modelled), an API key (the procedures' `Full` scope check is not modelled). The
// X-Feed-Go-No-Handback header changes none of these.
func (s *Server) siteChromeGates(ctx context.Context, r *http.Request, configured bool, banned, apiKey string) (map[string]any, error) {
	if !configured || s.Resolver == nil {
		return nil, fallback.New("site-chrome-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	in, err := s.parseTRPCInput(r)
	if err != nil && !errors.Is(err, trpc.ErrNoInput) {
		return nil, fallback.Wrap("input-envelope", err)
	}
	if err := s.verifiedBotFallback(r); err != nil {
		return nil, err
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, err
	}
	return in, siteChromeViewer(user, banned, apiKey)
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

// viewerChromeReasons are one signed-in chrome route's viewer hand-back reasons.
type viewerChromeReasons struct{ signedOut, banned, apiKey, deleted string }

// viewerChromeGates are the checks the signed-in chrome routes make before reading anything; they
// return the decoded input (nil when absent) and the viewer.
//
// Served: a GET from a signed-in session that is not banned, deleted or an API key's user, a moderator
// included (neither procedure reads a moderator differently). An absent `input` and any envelope
// trpc.ParseInput reads are decoded; anything else is `input-envelope`, which the app answers. Handed
// back by name: `verified-bot`, and every viewer protectedProcedure refuses or this port does not model
// (reasons). The X-Feed-Go-No-Handback header changes none of these.
func (s *Server) viewerChromeGates(ctx context.Context, r *http.Request, reasons viewerChromeReasons) (map[string]any, *auth.SessionUser, error) {
	if s.ViewerChrome == nil || s.Resolver == nil {
		return nil, nil, fallback.New("viewer-chrome-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, nil, fallback.New("method")
	}
	in, err := s.parseTRPCInput(r)
	if err != nil && !errors.Is(err, trpc.ErrNoInput) {
		return nil, nil, fallback.Wrap("input-envelope", err)
	}
	if r.Header.Get(verifiedBotHeader) != "" || verifiedCrawler(r) {
		return nil, nil, fallback.New("verified-bot")
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, nil, err
	}
	switch {
	case user == nil:
		return nil, nil, fallback.New(reasons.signedOut)
	case user.Banned:
		return nil, nil, fallback.New(reasons.banned)
	case user.APIKey:
		return nil, nil, fallback.New(reasons.apiKey)
	}
	// requireSignedIn: a cached user with a truthy `deletedAt` is UNAUTHORIZED; one this package does not
	// read as JS does is handed back too.
	if deleted, known := user.Deleted(); deleted || !known {
		return nil, nil, fallback.New(reasons.deleted)
	}
	return in, user, nil
}

// viewerChromeAnswer encodes v under createContext's cache policy: nothing in either procedure's chain
// changes it, so a session's answer carries the private Cache-Control, as Node's does.
func viewerChromeAnswer(ctx context.Context, v any) (*computed, error) {
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// computeChatUnreadCount answers a `chat.getUnreadCount` request (sitechrome.ChatUnreadCount for the
// session's user), or returns a fallback. The procedure has no `.input()`, so an input is never read.
func (s *Server) computeChatUnreadCount(ctx context.Context, r *http.Request) (*computed, error) {
	_, user, err := s.viewerChromeGates(ctx, r, viewerChromeReasons{
		ReasonChatUnreadCountSignedOut, ReasonChatUnreadCountBanned, ReasonChatUnreadCountAPIKey, ReasonChatUnreadCountDeleted,
	})
	if err != nil {
		return nil, err
	}
	v, err := sitechrome.ChatUnreadCount(ctx, s.ViewerChrome, user.ID)
	if err != nil {
		return nil, err
	}
	return viewerChromeAnswer(ctx, v)
}

// computeDismissedAnnouncements answers an `announcement.getDismissedAnnouncements` request
// (sitechrome.DismissedAnnouncements for the session's user, the request's domain color, at this
// instant), or returns a fallback.
//
// The input (`getDismissedAnnouncementsSchema.default({})`) is read as zod reads it, as bug.getLatest's
// is: keys outside the schema (`authed`) are stripped, and `domain`, when sent, must be one of
// DomainColor's values (else Node's 400: `input-invalid`, handed back). applyRequestDomainColor then
// overwrites it with getRequestDomainColor(req): the walked color of the request's Host
// (browsing.HostColors.ColorOf), or none, which reads every live dismissal whatever its domain. A Host
// with a port is ReasonDismissedAnnouncementsHostPort.
func (s *Server) computeDismissedAnnouncements(ctx context.Context, r *http.Request) (*computed, error) {
	in, user, err := s.viewerChromeGates(ctx, r, viewerChromeReasons{
		ReasonDismissedAnnouncementsSignedOut, ReasonDismissedAnnouncementsBanned, ReasonDismissedAnnouncementsAPIKey, ReasonDismissedAnnouncementsDeleted,
	})
	if err != nil {
		return nil, err
	}
	if d, ok := in["domain"]; ok {
		switch d {
		case "red", "green", "blue", "all":
		default:
			return nil, fallback.New("input-invalid")
		}
	}
	if strings.Contains(r.Host, ":") {
		return nil, fallback.New(ReasonDismissedAnnouncementsHostPort)
	}
	v, err := sitechrome.DismissedAnnouncements(ctx, s.ViewerChrome, user.ID, s.Hosts.ColorOf(r.Host), clock.Now())
	if err != nil {
		return nil, err
	}
	return viewerChromeAnswer(ctx, v)
}
