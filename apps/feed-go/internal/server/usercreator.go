package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/usercreator"
)

// ProcedureUserCreator is the tRPC procedure served on the public route only with
// Server.ServeUserCreator (FEED_GO_SERVE_USER_CREATOR, default off; DESIGN.md §26). It has no shadow.
const ProcedureUserCreator = "user.getCreator"

// EndpointUserCreator is its feed_endpoint label.
const EndpointUserCreator = "user-creator"

// Hand-back reasons of the route itself (the input's and usercreator.Serve's are theirs).
const (
	// ReasonUserCreatorSignedOut: a signed-out request. Node's answer is edge-cached and the web client
	// sends signed-out browsers to /api/trpc; this port answers sessions only.
	ReasonUserCreatorSignedOut = "user-creator-signed-out"
	// ReasonUserCreatorModerator: a moderator sees `excludeFromLeaderboards` and `excludeFromEventPoints`
	// as they are (the handler masks them for everyone else).
	ReasonUserCreatorModerator = "user-creator-moderator"
)

// errUserCreatorOff is the `user-creator-off` fallback: the public route with the switch off.
var errUserCreatorOff = fallback.New("user-creator-off")

// ServeUserCreatorHTTP is the public route of `user.getCreator`. Off (the default), every request is
// the `user-creator-off` fallback: nothing is computed or read and no serve slot is taken, the request
// is proxied to the Node app as it came. On, it runs the gates every public tRPC route runs and then
// computeUserCreator.
func (s *Server) ServeUserCreatorHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeUserCreator {
		off = errUserCreatorOff
	}
	fn := s.computeUserCreator
	if s.computeUserCreatorFn != nil {
		fn = s.computeUserCreatorFn
	}
	s.serve(w, r, EndpointUserCreator, ProcedureUserCreator, off, fn)
}

// computeUserCreator is computeUserCreatorFor on the public route.
func (s *Server) computeUserCreator(ctx context.Context, r *http.Request) (*computed, error) {
	return s.computeUserCreatorFor(ctx, r, false)
}

// computeUserCreatorFor answers a `user.getCreator` request (getUserCreatorHandler), or returns a
// fallback. ssr is the SSR serve endpoint's request (a page's in-process prefetch, DESIGN.md §26.5):
// there a signed-out caller and a verified crawler are served too, because the answer for any viewer
// who is not a moderator is the same entry with the same mask (the handler has no owner or viewer
// branch but the moderator's), and the in-process call has no edge cache to keep it.
//
// Served: an id lookup by a signed-in session that is not a moderator, an API key's user or banned,
// from the creator-card cache entry (usercreator.Serve), its miss read from the replica and written
// back with FEED_GO_USER_CREATOR_SERVE_CACHE_MISS, and a username lookup read from the replica with
// FEED_GO_USER_CREATOR_SERVE_USERNAME. Handed back by name: `verified-bot`, `user-creator-signed-out`,
// `user-creator-banned`, `user-creator-api-key`, `user-creator-moderator`, and
// usercreator.ParseLookup's and usercreator.Serve's (a username with its switch off, a missing or
// unported id, the showcase window, every state of the entry but a hit or a filled miss, a creator
// not found). The X-Feed-Go-No-Handback header changes none of these.
//
// The answer carries the private Cache-Control, not edgeCacheIt's public TTL: edgeCacheIt files a
// cacheable answer's URL under its `user-creator-<id>` tags in Redis (recordTaggedUrl) so a profile
// write can purge it from the edge, and this service writes no such record, so an answer it let the
// edge keep could not be purged (DESIGN.md §26.4). Uncacheable, it is written as devalue for a web
// client that reads it.
func (s *Server) computeUserCreatorFor(ctx context.Context, r *http.Request, ssr bool) (*computed, error) {
	if s.UserCreator == nil || s.UserCreator.Cache == nil || s.Resolver == nil {
		return nil, fallback.New("user-creator-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	req, err := usercreator.ParseLookup(raw, s.UserCreator.ServeUsername)
	if err != nil {
		return nil, err
	}
	if !ssr && (r.Header.Get(verifiedBotHeader) != "" || verifiedCrawler(r)) {
		return nil, fallback.New("verified-bot")
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, err
	}
	switch {
	case user == nil && ssr:
		// Signed out on a page: served (see the doc above).
	case user == nil:
		return nil, fallback.New(ReasonUserCreatorSignedOut)
	case user.Banned:
		return nil, fallback.New("user-creator-banned")
	case user.APIKey:
		return nil, fallback.New("user-creator-api-key")
	case user.IsModerator:
		return nil, fallback.New(ReasonUserCreatorModerator)
	}
	req.ShowcaseMayBeLive = commentv3.ShowcaseMayBeLive(clock.Now())
	v, err := usercreator.Serve(ctx, s.UserCreator, req)
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// privateHandBackEndpoints are the endpoints whose hand-backs are written with the private Cache-Control
// and no Cache-Tag, whatever the Node app answered (handBack).
//
// user.getCreator: Node's edgeCacheIt answers it with a public TTL and files the URL it SAW under the
// `user-creator-<id>` tags, so a profile write can purge it. A request reaches this service only on the
// Go transport's /api/trpc-go/user.getCreator, which the ingress rewrites to /api/trpc/ before it arrives
// and which the edge caches as its own entry; so Node files the /api/trpc/ URL, the edge keeps the
// /api/trpc-go/ one, and the purge never reaches it. Kept private, no hand-back can be served stale after
// a profile write (DESIGN.md §26.4). The body is Node's, unchanged.
var privateHandBackEndpoints = map[string]bool{EndpointUserCreator: true}

// privateCacheWriter replaces the proxied answer's Cache-Control with the private one and drops its
// Cache-Tag, before the headers are written.
type privateCacheWriter struct {
	http.ResponseWriter
	wrote bool
}

func (p *privateCacheWriter) WriteHeader(code int) {
	if !p.wrote {
		p.wrote = true
		h := p.Header()
		h.Set("Cache-Control", apipolicy.PrivateCacheControl())
		h.Del("Cache-Tag")
	}
	p.ResponseWriter.WriteHeader(code)
}

func (p *privateCacheWriter) Write(b []byte) (int, error) {
	if !p.wrote {
		p.WriteHeader(http.StatusOK)
	}
	return p.ResponseWriter.Write(b)
}

// Unwrap lets http.ResponseController reach the underlying writer (the proxy flushes through it).
func (p *privateCacheWriter) Unwrap() http.ResponseWriter { return p.ResponseWriter }
