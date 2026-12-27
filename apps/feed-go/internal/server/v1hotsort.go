package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/flipt"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
)

// ImageHotSortFlag is the Flipt key of the Node app's `imageHotSort` feature
// (src/server/services/feature-flags.service.ts: `availability: []`, fliptKey 'image-hot-sort').
// While it is off for a request, the `/api/v1/images` handler searches a `sort=Hot` as Most Reactions
// (withHotSortGate, src/server/utils/image-hot-sort.ts); nothing else in the answer changes, and
// nextPage still echoes the request's own `sort=Hot` (getNextPage reads req.query).
const ImageHotSortFlag = "image-hot-sort"

// ReasonV1HotSortFlag is the hand-back of a `sort=Hot` request read as Most Reactions
// (feed.V1Ports.HotAsReactions) whose flag evaluation this service cannot make: no reader configured,
// a failed read, or a viewer whose targeting context it does not reproduce (restFlagSubject). Node
// reads the flag itself. A flag known ON is handed back `v1-sort`, as before the port: the Hot order
// is not ported.
const ReasonV1HotSortFlag = "v1-sort-hot-flag"

// restFlagSubject is the Flipt evaluation a REST route's getFeatureFlags({ user: session?.user, req })
// makes for a flag Flipt alone decides (`availability: []` with a fliptKey: hasFeature applies no
// region, domain or env rule to it): the entity is the session user's id, else 'anonymous'; the
// context is buildFliptContext(user, host), the session's targeting properties, or the signed-out
// context, plus `domain` when the host has a color (GenerationDataColor). user is the caller
// getApiAuthSession resolved; a banned one is no user (`whenBanned: 'anonymous'`). full: its
// credential holds the full scope (a cookie session always does).
//
// A moderator on a credential short of the full scope is evaluated as a plain user, `isModerator`
// false: the session getApiAuthSession hands getFeatureFlags is applySessionScope's, which withholds
// the flag (auth.SessionUser.WithoutModerator; auth.Resolver.ImagesCredentialWith already returns such
// a user withheld, so this only restates it for any other caller).
//
// ok is false where this service does not reproduce Node's context: a targeting property of a type
// Node's session does not carry (fliptuser.TargetFromSession's doubt).
func (s *Server) restFlagSubject(r *http.Request, user *auth.SessionUser, full bool) (entity string, evalCtx map[string]string, ok bool) {
	color := GenerationDataColor(r.Host, s.Hosts, s.HostPrimaries)
	if user == nil || user.Banned {
		return fliptuser.AnonymousEntityID, GenerationDataContext(color, s.FliptDeploymentID), true
	}
	if !full {
		user = user.WithoutModerator()
	}
	target, doubt := user.FliptTarget()
	if doubt != "" {
		return "", nil, false
	}
	evalCtx = fliptuser.UserContext(target, s.FliptDeploymentID)
	if color != "" {
		evalCtx["domain"] = color
	}
	return strconv.Itoa(user.ID), evalCtx, true
}

// v1HotAsReactions decides a `sort=Hot` request the parse read as Most Reactions
// (feed.V1Input.HotAsReactions): nil to answer it, else the hand-back. The flag is read as Node's
// handler reads it for this caller (restFlagSubject). Off, or a key Flipt does not have (Node's
// static evaluation of a dark flag is off): answered. On: `v1-sort`, as before the port. Anything
// else: ReasonV1HotSortFlag.
//
// A key Flipt does not have is answered only on the read that learns it: fliptuser.UserFlag caches no
// failure, and a not-found starts its Backoff, during which every uncached read is ErrBackoff and so
// handed back (ReasonV1HotSortFlag). So create the flag in Flipt (off) before turning the switch on;
// until then most such requests are handed back, which is safe, and the reason's volume reads like a
// Flipt outage.
//
// The evaluation is the Flipt server's, cached per viewer for a TTL (fliptuser.UserFlag), not the
// engine Node runs: on a flip, or on a rollout rule the two evaluate differently, a viewer can be
// answered Most Reactions here where Node, reading the flag on, would serve the Hot order. Off here
// while on in Node is that window; on here while off in Node only hands a request back.
func (s *Server) v1HotAsReactions(ctx context.Context, r *http.Request, user *auth.SessionUser, full bool) error {
	if s.ImageHotSort == nil {
		return fallback.New(ReasonV1HotSortFlag)
	}
	entity, evalCtx, ok := s.restFlagSubject(r, user, full)
	if !ok {
		return fallback.New(ReasonV1HotSortFlag)
	}
	on, err := s.ImageHotSort.Enabled(ctx, entity, evalCtx)
	switch {
	case errors.Is(err, flipt.ErrFlagNotFound):
		return nil
	case err != nil:
		return fallback.Wrap(ReasonV1HotSortFlag, err)
	case on:
		return fallback.New("v1-sort")
	}
	return nil
}
