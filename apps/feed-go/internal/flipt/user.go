package flipt

import (
	"context"
	"sync"

	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
)

// NewUserFlag is a fliptuser.UserFlag over c for flag: the Flipt server's boolean evaluation of flag
// (Client.BooleanFor) for each entity id and context, cached per viewer. The targeting itself (the
// entity id and context Node's isFlipt is called with) is package fliptuser, shared with beacon-go.
func NewUserFlag(c *Client, flag string) *fliptuser.UserFlag {
	return fliptuser.NewUserFlag(func(ctx context.Context, entityID string, evalCtx map[string]string) (bool, error) {
		return c.BooleanFor(ctx, flag, entityID, evalCtx)
	})
}

// UserFlags is NewUserFlag for any number of flags, one fliptuser.UserFlag per flag made on first use
// (each with its own per-viewer cache and backoff). The caller bounds the flag set: home blocks ask
// only for the Flipt keys of the FeatureFlagKey table (homeblock.fliptKeys).
type UserFlags struct {
	c     *Client
	mu    sync.Mutex
	flags map[string]*fliptuser.UserFlag
}

// NewUserFlags is a UserFlags over c.
func NewUserFlags(c *Client) *UserFlags {
	return &UserFlags{c: c, flags: map[string]*fliptuser.UserFlag{}}
}

// Enabled is flag's UserFlag.Enabled for entityID and evalCtx.
func (u *UserFlags) Enabled(ctx context.Context, flag, entityID string, evalCtx map[string]string) (bool, error) {
	u.mu.Lock()
	f, ok := u.flags[flag]
	if !ok {
		f = NewUserFlag(u.c, flag)
		u.flags[flag] = f
	}
	u.mu.Unlock()
	return f.Enabled(ctx, entityID, evalCtx)
}
