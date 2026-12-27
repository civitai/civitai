package server

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/contestdetails"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/followedannouncements"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureFollowedAnnouncements and ProcedureContestDetails are served on their public routes only with
// Server.ServeFollowedAnnouncements (FEED_GO_SERVE_FOLLOWED_ANNOUNCEMENTS) and Server.ServeContestDetails
// (FEED_GO_SERVE_CONTEST_DETAILS), each default off (DESIGN.md §44). Each answers only its empty case and
// hands every other request back. Neither has a shadow.
const (
	ProcedureFollowedAnnouncements = "announcement.getFollowedAnnouncements"
	ProcedureContestDetails        = "image.getContestCollectionDetails"
)

// EndpointFollowedAnnouncements and EndpointContestDetails are their feed_endpoint labels.
const (
	EndpointFollowedAnnouncements = "followed-announcements"
	EndpointContestDetails        = "contest-details"
)

// CreatorAnnouncementsFlag is the Flipt key of the Node app's `creatorAnnouncements` feature
// (feature-flags.service.ts), which isFlagProtected checks on announcement.getFollowedAnnouncements.
const CreatorAnnouncementsFlag = "creator-announcements"

// The routes' own hand-back reasons (the packages' are theirs).
const (
	// announcement.getFollowedAnnouncements is protectedProcedure behind isFlagProtected
	// ('creatorAnnouncements'): Node answers a signed-out or deleted viewer 401, a banned one 403 and one
	// whose flag is off 403, and checks an API key's scope, which this port does not model. A moderator
	// has the flag by availability and a moderator's cover view; not modelled either. Each is handed back.
	ReasonFollowedAnnouncementsSignedOut   = "followed-announcements-signed-out"
	ReasonFollowedAnnouncementsBanned      = "followed-announcements-banned"
	ReasonFollowedAnnouncementsAPIKey      = "followed-announcements-api-key" //nolint:gosec // G101: a fallback reason, not a credential
	ReasonFollowedAnnouncementsDeleted     = "followed-announcements-deleted"
	ReasonFollowedAnnouncementsModerator   = "followed-announcements-moderator"
	ReasonFollowedAnnouncementsFlagOff     = "followed-announcements-flag-off"
	ReasonFollowedAnnouncementsFlagUnknown = "followed-announcements-flag-unknown"
	// ReasonFollowedAnnouncementsHostPort: a Host with a port. getRequestDomainColor matches the host as
	// sent (port included) and has a localhost fallback this port does not model.
	ReasonFollowedAnnouncementsHostPort = "followed-announcements-host-port"

	// image.getContestCollectionDetails is publicProcedure: a signed-out answer is the one createContext
	// edge-caches, which this route never writes, and the web client sends the procedure to the Go
	// transport only from a signed-in browser, so a signed-out call is handed back. A banned session's
	// context and an API key's scope check (`MediaRead`) are not modelled either.
	ReasonContestDetailsSignedOut = "contest-details-signed-out"
	ReasonContestDetailsBanned    = "contest-details-banned"
	ReasonContestDetailsAPIKey    = "contest-details-api-key" //nolint:gosec // G101: a fallback reason, not a credential
)

var (
	// errFollowedAnnouncementsOff is the `followed-announcements-off` fallback: the public route with its
	// switch off.
	errFollowedAnnouncementsOff = fallback.New("followed-announcements-off")
	// errContestDetailsOff is the `contest-details-off` fallback: the public route with its switch off.
	errContestDetailsOff = fallback.New("contest-details-off")
)

// ServeFollowedAnnouncementsHTTP is the public route of `announcement.getFollowedAnnouncements`. Off (the
// default), every request is the `followed-announcements-off` fallback: nothing is computed or read and
// no serve slot is taken, the request is proxied to the Node app as it came.
func (s *Server) ServeFollowedAnnouncementsHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureFollowedAnnouncements)
}

// ServeContestDetailsHTTP is the public route of `image.getContestCollectionDetails`
// (`contest-details-off` with its switch off).
func (s *Server) ServeContestDetailsHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureContestDetails)
}

// computeFollowedAnnouncements answers an `announcement.getFollowedAnnouncements` request
// (followedannouncements.Serve for the session's user, the request's domain color, at this instant), or
// returns a fallback.
//
// Served: a GET from a signed-in session that is not banned, deleted, a moderator or an API key's user,
// whose `creatorAnnouncements` flag is on (read per viewer from Flipt as Node's feature flags read it),
// and who follows no author with a live, feedable announcement: `{ items: [], nextCursor: undefined }`.
// The input is read as the schema reads it (followedannouncements.ParseInput; an absent one is the
// schema's default); applyRequestDomainColor's color is the walked color of the request's Host
// (browsing.HostColors.ColorOf), or none. Handed back by name: `verified-bot`, the route's reasons
// above and the package's. The X-Feed-Go-No-Handback header changes none of these.
//
// Cache policy is createContext's: nothing in the procedure's chain changes it, so a session's answer
// carries the private Cache-Control, as Node's does.
func (s *Server) computeFollowedAnnouncements(ctx context.Context, r *http.Request) (*computed, error) {
	if s.FollowedAnnouncements == nil || s.Resolver == nil {
		return nil, fallback.New("followed-announcements-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil && !errors.Is(err, trpc.ErrNoInput) {
		return nil, fallback.Wrap("input-envelope", err)
	}
	if err := followedannouncements.ParseInput(raw); err != nil {
		return nil, err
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
		return nil, fallback.New(ReasonFollowedAnnouncementsSignedOut)
	case user.Banned:
		return nil, fallback.New(ReasonFollowedAnnouncementsBanned)
	case user.APIKey:
		return nil, fallback.New(ReasonFollowedAnnouncementsAPIKey)
	case user.IsModerator:
		return nil, fallback.New(ReasonFollowedAnnouncementsModerator)
	}
	// requireSignedIn: a cached user with a truthy `deletedAt` is UNAUTHORIZED; one this package does not
	// read as JS does is handed back too.
	if deleted, known := user.Deleted(); deleted || !known {
		return nil, fallback.New(ReasonFollowedAnnouncementsDeleted)
	}
	on, err := s.viewerFlag(ctx, s.CreatorAnnouncementsReader, user, ReasonFollowedAnnouncementsFlagUnknown)
	if err != nil {
		return nil, err
	}
	if !on {
		return nil, fallback.New(ReasonFollowedAnnouncementsFlagOff)
	}
	if strings.Contains(r.Host, ":") {
		return nil, fallback.New(ReasonFollowedAnnouncementsHostPort)
	}
	v, err := followedannouncements.Serve(ctx, s.FollowedAnnouncements, user.ID, s.Hosts.ColorOf(r.Host), clock.Now())
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// computeContestDetails answers an `image.getContestCollectionDetails` request (contestdetails.Serve),
// or returns a fallback.
//
// Served: a GET from a signed-in session that is not banned or an API key's user, a moderator included
// (no branch of Node's handler answers an image with no contest entry differently for one), for an image
// with no contest entry: `{ collectionItems: [], post: null }`. The input is getByIdSchema's
// (contestdetails.ParseInput). Handed back by name: `verified-bot`, the three viewer reasons above,
// contestdetails.ParseInput's and contestdetails.Serve's. The X-Feed-Go-No-Handback header changes none
// of these.
//
// Cache policy is createContext's for a session (the procedure has no edgeCacheIt): the private
// Cache-Control, always.
func (s *Server) computeContestDetails(ctx context.Context, r *http.Request) (*computed, error) {
	if s.ContestDetails == nil || s.Resolver == nil {
		return nil, fallback.New("contest-details-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		if errors.Is(err, trpc.ErrNoInput) {
			return nil, fallback.New("input-invalid")
		}
		return nil, fallback.Wrap("input-envelope", err)
	}
	in, err := contestdetails.ParseInput(raw)
	if err != nil {
		return nil, err
	}
	if r.Header.Get(verifiedBotHeader) != "" || verifiedCrawler(r) {
		return nil, fallback.New("verified-bot")
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, err
	}
	if err := signedInReadViewer(user, signedInReadReasons{
		ReasonContestDetailsSignedOut, ReasonContestDetailsBanned, ReasonContestDetailsAPIKey,
	}); err != nil {
		return nil, err
	}
	v, err := contestdetails.Serve(ctx, s.ContestDetails, in)
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
