package server

import (
	"context"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
)

// MusicFlag is the `music` feature flag's Flipt key (src/server/services/feature-flags.service.ts).
const MusicFlag = "music"

// canSeeSongs is the Node app's canSeeSongs (src/server/services/song-visibility-sql.ts): a
// moderator, or a viewer the `music` flag is on for; a nil user is evaluated as Node's `anonymous`
// entity, without a host. When Flipt cannot answer, Node falls back to the flag's static availability
// (moderators only), so a nil reader or a failed read is off here too.
func (s *Server) canSeeSongs(ctx context.Context, user *auth.SessionUser, isModerator bool) bool {
	if isModerator {
		return true
	}
	if s.Music == nil {
		return false
	}
	entity, evalCtx := fliptuser.AnonymousEntityID, fliptuser.AnonymousContext(s.FliptDeploymentID)
	if user != nil {
		entity, evalCtx = strconv.Itoa(user.ID), fliptuser.UserContext(personalHotLeadTarget(user), s.FliptDeploymentID)
	}
	on, err := s.Music.Enabled(ctx, entity, evalCtx)
	return err == nil && on
}
