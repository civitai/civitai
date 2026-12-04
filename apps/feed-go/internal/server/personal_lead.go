package server

import (
	"context"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
)

// PersonalHotLeadFlag is the Node app's FLIPT_FEATURE_FLAGS.PERSONAL_HOT_LEAD: on for a viewer, page 1
// of their default Hot model feed leads with models picked for them (getPersonalLeadIdsForFeed),
// ported behind ServePersonalLeadPage1 (modelfeed personal_lead_page1.go).
const PersonalHotLeadFlag = "personal-hot-lead"

// The personal Hot lead's fallbacks (DESIGN.md §15.2.3): each page falls back while its switch is off.
const (
	// ReasonPersonalHotLead is a viewer the flag is on for, on page 1 of a feed Node leads (it carries
	// the lead) while FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1 is off, and on every later page while
	// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR is off (later pages drop the cached lead's ids).
	ReasonPersonalHotLead = modelfeed.ReasonPersonalHotLead
	// ReasonPersonalHotLeadUnknown is the same page when the flag could not be read (no Flipt
	// configured, unreachable, an error, a key Flipt does not know): never served without the lead.
	ReasonPersonalHotLeadUnknown = "model-getall-personal-hot-lead-unknown"
)

// UserFlagReader answers a per-viewer boolean flag (fliptuser.UserFlag).
type UserFlagReader interface {
	Enabled(ctx context.Context, entityID string, evalCtx map[string]string) (bool, error)
}

// personalHotLead is the personal Hot lead's gate on model.getAll: nil to serve, else the fallback.
// The flag is read only for a signed-in viewer (a banned one has none, as Node's ctx.user) that is a
// session or a full-scope personal key (never a modelfeed.Viewer.KeyUser) on any page
// of a feed Node leads (modelfeed.Input.PersonalHotLeadEligible), with the entity id and context Node's
// isFlipt is called with (the user id, buildFliptContext(user)). It fails closed: a flag it cannot
// read falls back, so a viewer in the cohort is never served a page that differs from Node's.
//
// The flag on: page 1 falls back unless ServePersonalLeadPage1 is on; then req is marked
// (PersonalLeadFirstPage) and modelfeed.Serve leads the page with the viewer's lead, as Node's page 1
// does. A later page (a cursor) falls back unless ServePersonalLeadCursor is on; then req is marked
// (PersonalLeadCursor) and modelfeed.Serve answers it with the viewer's cached lead excluded.
func (s *Server) personalHotLead(ctx context.Context, req *modelfeed.Request, user *auth.SessionUser) error {
	if req.Viewer == nil || user == nil || req.Input == nil || !req.Input.PersonalHotLeadEligible() {
		return nil
	}
	if req.Viewer.KeyUser {
		// getPersonalLeadIdsForFeed: `!isSessionOrFullUserKey(ctx)` returns [] before the flag is read,
		// so an API key that is not a full-scope personal key gets plain Hot on every page.
		return nil
	}
	if s.PersonalHotLead == nil {
		return fallback.New(ReasonPersonalHotLeadUnknown)
	}
	on, err := s.PersonalHotLead.Enabled(ctx, strconv.Itoa(user.ID), fliptuser.UserContext(personalHotLeadTarget(user), s.FliptDeploymentID))
	if err != nil {
		return fallback.Wrap(ReasonPersonalHotLeadUnknown, err)
	}
	if !on {
		return nil
	}
	if s.ServePersonalLeadCursor && req.Input.Cursor != "" {
		req.PersonalLeadCursor = true
		return nil
	}
	if s.ServePersonalLeadPage1 && req.Input.Cursor == "" {
		req.PersonalLeadFirstPage = true
		return nil
	}
	return fallback.New(ReasonPersonalHotLead)
}

// personalHotLeadTarget is the session user as buildFliptContext reads it (package fliptuser, shared
// with beacon-go). isInCreatorProgram is Flags.hasFlag(onboarding, CreatorProgram)
// (fliptuser.InCreatorProgram: JS's int32 bitwise result, so a value outside int32 is never a member).
// Pinned against the Node builder's vectors (fliptuser/vectors.json) by TestPersonalHotLeadTargetNodeVectors.
func personalHotLeadTarget(u *auth.SessionUser) fliptuser.Target {
	return fliptuser.Target{
		ID: u.ID, IsModerator: u.IsModerator, Tier: u.Tier, IsEarlyAdopter: u.IsEarlyAdopter,
		AppBuilderApproved: u.AppBuilderApproved,
		InCreatorProgram:   fliptuser.InCreatorProgram(u.Onboarding),
	}
}
