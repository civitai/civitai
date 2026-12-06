package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/checknotifications"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureCheckNotifications is the tRPC procedure served on the public route only with
// Server.ServeCheckNotifications (FEED_GO_SERVE_CHECK_NOTIFICATIONS, default off; DESIGN.md §35). It
// has no shadow.
const ProcedureCheckNotifications = "user.checkNotifications"

// EndpointCheckNotifications is its feed_endpoint label.
const EndpointCheckNotifications = "check-notifications"

// MysteryBoxFlag and UserMenuV2Flag are the Flipt keys of the Node app's `mysteryBox` and
// `userMenuV2` feature flags (src/server/services/feature-flags.service.ts).
const (
	MysteryBoxFlag = "mystery-box"
	UserMenuV2Flag = "user-menu-v2"
)

// Hand-back reasons of the route itself (checknotifications.Serve's are its own).
const (
	// ReasonCheckNotificationsSignedOut: a signed-out request. The procedure is protected (Node's 401),
	// and the web client asks for it signed in only.
	ReasonCheckNotificationsSignedOut = "check-notifications-signed-out"
	// ReasonCheckNotificationsMysteryBoxFlagUnknown: the viewer's `mysteryBox` flag could not be read (no
	// Flipt configured, or a failed read). The unopened-box count depends on it.
	ReasonCheckNotificationsMysteryBoxFlagUnknown = "check-notifications-mystery-box-flag-unknown"
	// ReasonCheckNotificationsUserMenuFlagUnknown: the viewer's `userMenuV2` flag could not be read. The
	// unclaimed-prize count depends on it.
	ReasonCheckNotificationsUserMenuFlagUnknown = "check-notifications-user-menu-flag-unknown"
	// ReasonCheckNotificationsRegionHeader: a country header Node reads otherwise than this port: sent
	// more than once (Node joins the values), or not ASCII (Node upper-cases it with the Unicode rules).
	ReasonCheckNotificationsRegionHeader = "check-notifications-region-header"
)

// errCheckNotificationsOff is the `check-notifications-off` fallback: the public route with the switch
// off.
var errCheckNotificationsOff = fallback.New("check-notifications-off")

// ServeCheckNotificationsHTTP is the public route of `user.checkNotifications`. Off (the default),
// every request is the `check-notifications-off` fallback: nothing is computed or read and no serve
// slot is taken, the request is proxied to the Node app as it came. On, it runs the gates every public
// tRPC route runs and then computeCheckNotifications.
func (s *Server) ServeCheckNotificationsHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeCheckNotifications {
		off = errCheckNotificationsOff
	}
	fn := s.computeCheckNotifications
	if s.computeCheckNotificationsFn != nil {
		fn = s.computeCheckNotificationsFn
	}
	s.serve(w, r, EndpointCheckNotifications, ProcedureCheckNotifications, off, fn)
}

// computeCheckNotifications answers a `user.checkNotifications` request (checkUserNotificationsHandler
// for the session's user), or returns a fallback.
//
// Served: a signed-in session that is not a moderator, an API key's user or banned (so
// mysteryBoxViewer's and credentialViews' moderator views are off and the owner view on), its
// `mysteryBox` and `userMenuV2` flags read per viewer from Flipt as Node's feature flags read them.
// The procedure takes no input: an absent one and any envelope trpc.ParseInput reads are served alike.
// Handed back by name: `verified-bot`, ReasonCheckNotificationsSignedOut, `check-notifications-banned`,
// `check-notifications-api-key` (the NotificationsRead scope check is not modelled),
// `check-notifications-moderator` (the moderator's box and review views are not modelled),
// ReasonCheckNotificationsMysteryBoxFlagUnknown, ReasonCheckNotificationsUserMenuFlagUnknown,
// ReasonCheckNotificationsRegionHeader, and checknotifications.Serve's. The X-Feed-Go-No-Handback
// header changes none of these.
//
// Cache policy is createContext's: nothing in this procedure's chain changes it, so a session's answer
// carries the private Cache-Control, as Node's does.
func (s *Server) computeCheckNotifications(ctx context.Context, r *http.Request) (*computed, error) {
	d := s.CheckNotifications
	if d == nil || d.Notifications == nil || d.Replica == nil || s.Resolver == nil {
		return nil, fallback.New("check-notifications-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	if _, err := s.parseTRPCInput(r); err != nil && !errors.Is(err, trpc.ErrNoInput) {
		return nil, fallback.Wrap("input-envelope", err)
	}
	if r.Header.Get(verifiedBotHeader) != "" || verifiedCrawler(r) {
		return nil, fallback.New("verified-bot")
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, err
	}
	switch {
	case user == nil:
		return nil, fallback.New(ReasonCheckNotificationsSignedOut)
	case user.Banned:
		return nil, fallback.New("check-notifications-banned")
	case user.APIKey:
		return nil, fallback.New("check-notifications-api-key")
	case user.IsModerator:
		return nil, fallback.New("check-notifications-moderator")
	}
	country, err := checkNotificationsCountry(r)
	if err != nil {
		return nil, err
	}
	mysteryBox, err := s.viewerFlag(ctx, s.MysteryBoxReader, user, ReasonCheckNotificationsMysteryBoxFlagUnknown)
	if err != nil {
		return nil, err
	}
	userMenuV2, err := s.viewerFlag(ctx, s.UserMenuV2Reader, user, ReasonCheckNotificationsUserMenuFlagUnknown)
	if err != nil {
		return nil, err
	}
	v, err := checknotifications.Serve(ctx, d, checknotifications.Request{
		ViewerID:   user.ID,
		MysteryBox: mysteryBox,
		UserMenuV2: userMenuV2,
		Country:    country,
		Levels:     s.checkNotificationsLevels(r),
	})
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// viewerFlag is a Flipt-backed feature flag for a signed-in viewer, read as Node's feature flags read
// it (the user id and buildFliptContext(user), fliptuser). No reader, or a failed read, is reason.
func (s *Server) viewerFlag(ctx context.Context, rd UserFlagReader, user *auth.SessionUser, reason string) (bool, error) {
	if rd == nil {
		return false, fallback.New(reason)
	}
	on, err := rd.Enabled(ctx, strconv.Itoa(user.ID), fliptuser.UserContext(personalHotLeadTarget(user), s.FliptDeploymentID))
	if err != nil {
		return false, fallback.Wrap(reason, err)
	}
	return on, nil
}

// checkNotificationsCountry is getRegion(req).countryCode as mysteryBoxViewer reads it: GB with x-isuk
// true or 1, else cf-ipcountry ("" when absent). A header sent more than once, or a value that is not
// ASCII, is ReasonCheckNotificationsRegionHeader.
func checkNotificationsCountry(r *http.Request) (string, error) {
	for _, h := range []string{"x-isuk", "cf-ipcountry"} {
		vs := r.Header.Values(h)
		if len(vs) > 1 {
			return "", fallback.Newf(ReasonCheckNotificationsRegionHeader, "%s sent %d times", h, len(vs))
		}
		for _, v := range vs {
			for i := 0; i < len(v); i++ {
				if v[i] >= 0x80 {
					return "", fallback.Newf(ReasonCheckNotificationsRegionHeader, "%s not ASCII", h)
				}
			}
		}
	}
	return countryOf(r), nil
}

// checkNotificationsLevels is requestServableLevels(ctx) for a signed-in session that is not a
// moderator: PG for a request with no host, else the domain cap (PG/PG13 where mature content is not
// viewable), or every level where nothing caps it.
func (s *Server) checkNotificationsLevels(r *http.Request) int {
	if r.Host == "" {
		return browsing.PublicLevels
	}
	canViewNsfw := browsing.CanViewNsfw(s.Hosts.ColorOf(r.Host), regionMatches(s.RegionRules, r), false)
	if cap := browsing.DomainCap(true, canViewNsfw); cap != 0 {
		return cap
	}
	return browsing.AllLevels
}
