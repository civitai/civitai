package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
)

// infiniteViewer is image.getInfinite's viewer (FEED_GO_INFINITE_SERVE_CREDENTIAL). Skeleton: the
// resolver's answer, unchanged.
func (s *Server) infiniteViewer(ctx context.Context, r *http.Request) (user *auth.SessionUser, keyUser bool, err error) {
	user, err = s.Resolver.Resolve(ctx, r)
	return user, false, err
}
