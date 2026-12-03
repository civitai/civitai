package flipt

import (
	"context"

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
