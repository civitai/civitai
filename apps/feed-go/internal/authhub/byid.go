package authhub

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ErrNoUser wraps every by-id answer that says the hub has no session user for the id: a 404 (the
// user is unknown or deleted, a system workload account, or the moderation account:
// getOrProduceSessionUser's null, apps/auth/src/routes/api/auth/identity/+server.ts:39-40), or a JSON
// null body.
var ErrNoUser = errors.New("authhub: the hub has no session user for this id")

// ErrUnconfigured is returned without a request when ByID has no Base or no Token.
var ErrUnconfigured = errors.New("authhub: by-id identity read not configured")

// ByID reads a session user from the hub by user id, as getSessionUserById does
// (packages/civitai-auth/src/session-client.ts:217-253) on a shared-cache miss for a path that has a
// user id but no session token (an API key): GET `{base}/api/auth/identity?userId=<id>` with the
// service secret AUTH_INTERNAL_TOKEN as a Bearer, bounded like hubFetch (hub.ts, 1500 ms). The hub
// answers from its shared-cache entry or produces it (and writes the cache), so the user is the one
// the app reads.
//
// Node turns every failure into a null user (no session). Here only ErrNoUser is that answer; any
// other failure (a 401 for a refused secret, another non-2xx status, a timeout, a transport error, a
// body that is not a JSON object) is returned as is, for the caller to hand back.
type ByID struct {
	// Base is hubFetchBase (hub.ts): AUTH_HUB_INTERNAL_URL when set, else AUTH_JWT_ISSUER. Trailing
	// slashes are stripped.
	Base string
	// Token is AUTH_INTERNAL_TOKEN, the service secret the hub's isInternalRequest compares.
	Token string
	// HTTP is the client the fetch uses (nil: a default client that follows no redirect).
	HTTP *http.Client
	// Timeout bounds one fetch (0: DefaultTimeout).
	Timeout time.Duration

	mu       sync.Mutex
	inflight map[int]*call
	// joined counts callers that waited on another caller's fetch (tests read it).
	joined atomic.Int64
}

// Identity returns the session user for userID. Concurrent calls for one userID share one fetch, as
// getSessionUserById's per-pod single-flight (inflightById) does; a caller whose ctx ends first stops
// waiting, the fetch itself is bounded by Timeout alone. The returned map is shared by those callers
// and must not be modified.
func (b *ByID) Identity(ctx context.Context, userID int) (map[string]any, error) {
	base := strings.TrimRight(b.Base, "/")
	if base == "" || b.Token == "" {
		return nil, ErrUnconfigured
	}
	b.mu.Lock()
	cl, joined := b.inflight[userID]
	if !joined {
		if b.inflight == nil {
			b.inflight = map[int]*call{}
		}
		cl = &call{done: make(chan struct{})}
		b.inflight[userID] = cl
	}
	b.mu.Unlock()
	if joined {
		b.joined.Add(1)
	} else {
		fetchCtx := context.WithoutCancel(ctx)
		go func() {
			cl.user, cl.err = b.fetch(fetchCtx, base, userID)
			b.mu.Lock()
			delete(b.inflight, userID)
			b.mu.Unlock()
			close(cl.done)
		}()
	}
	select {
	case <-cl.done:
		return cl.user, cl.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (b *ByID) fetch(ctx context.Context, base string, userID int) (map[string]any, error) {
	target := base + "/api/auth/identity?userId=" + strconv.Itoa(userID)
	u, err := get(ctx, b.HTTP, b.Timeout, target, b.Token)
	if err == nil {
		return u, nil
	}
	var se *StatusError
	switch {
	case errors.As(err, &se):
		if se.Status == http.StatusNotFound {
			return nil, fmt.Errorf("%w: %w", ErrNoUser, err)
		}
		// A 401 is the hub refusing the service secret, not an answer about the user.
		return nil, err
	case errors.Is(err, ErrInvalid):
		// A JSON null body (get's only other ErrInvalid).
		return nil, fmt.Errorf("%w: %w", ErrNoUser, err)
	}
	return nil, err
}
