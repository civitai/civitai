// Package authhub is the auth hub's session-identity read, ported from fetchIdentity and the miss leg
// of resolveSessionUser in packages/civitai-auth/src/session-client.ts: on a session-cache miss, the
// app asks the hub for the session user with the session token as a Bearer.
//
// One copy per Go module: apps/feed-go/internal/authhub is the original, apps/beacon-go/internal/authhub
// a byte-identical copy (each service is its own module and image build context, so neither can import
// the other). parity_test.go in each module fails when the two differ; change both together. The package
// imports the standard library only, so the copy compiles unchanged in either module.
package authhub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// DefaultTimeout is IDENTITY_FETCH_TIMEOUT_MS (session-client.ts:351): the bound of one identity fetch,
// response body included.
const DefaultTimeout = 1500 * time.Millisecond

// maxBody bounds the identity response read. A session user is a few KiB; a larger body is malformed.
const maxBody = 1 << 20

// Reasons a fetch did not produce a user, named as Node's SessionResolution reasons
// (session-client.ts:27-29), which getHubSession (src/server/auth/session-client.ts:64-68) answers
// with a signed-out session either way.
const (
	// ReasonInvalid: Node resolves the session as `invalid` — the token's issuer is not a configured
	// hub origin (session-client.ts:172,181), the hub answered 401 or 404 (:366), or its body was JSON
	// null (:187).
	ReasonInvalid = "invalid"
	// ReasonUnavailable: Node resolves the session as `unavailable` (:188-193) — a timeout, a transport
	// error, another non-2xx status (:367), or a body that is not JSON (:368). Here also a JSON value
	// that is not an object, which Node would hand on as the user.
	ReasonUnavailable = "unavailable"
)

// ErrInvalid wraps every ReasonInvalid failure.
var ErrInvalid = errors.New("authhub: no session user")

// StatusError is a hub answer with a status other than 2xx. HTTPStatus is the status (an error class
// reader's interface, e.g. feed-go's fallback.Class).
type StatusError struct{ Status int }

func (e *StatusError) Error() string { return fmt.Sprintf("authhub: hub status %d", e.Status) }

// HTTPStatus returns the hub's status.
func (e *StatusError) HTTPStatus() int { return e.Status }

// Reason is the reason a non-nil error from Identity is counted under: ReasonInvalid when it wraps
// ErrInvalid, else ReasonUnavailable. "" for nil.
func Reason(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrInvalid):
		return ReasonInvalid
	}
	return ReasonUnavailable
}

// Client fetches session users from the hub. The zero value is not usable: Issuer or JWKSURI must name
// the trusted hub origin.
type Client struct {
	// Issuer and JWKSURI are AUTH_JWT_ISSUER and AUTH_JWKS_URI: a token's `iss` is fetched from only when
	// its origin is one of theirs (trustedHubBase, session-client.ts:326-346).
	Issuer  string
	JWKSURI string
	// InternalURL is AUTH_HUB_INTERNAL_URL: when set, the fetch goes to this base instead of the token's
	// issuer, which is still checked first (session-client.ts:179).
	InternalURL string
	// HTTP is the client the fetch uses (nil: a default client; the deadline is Timeout's).
	HTTP *http.Client
	// Timeout bounds one fetch (0: DefaultTimeout).
	Timeout time.Duration

	mu       sync.Mutex
	inflight map[int]*call
	// joined counts callers that waited on another caller's fetch (tests read it).
	joined atomic.Int64
}

type call struct {
	done chan struct{}
	user map[string]any
	err  error
}

// Identity returns the session user for userID: GET `{base}/api/auth/identity` with
// `Authorization: Bearer <token>` (fetchIdentity, session-client.ts:356-369), where base is InternalURL
// when set, else iss, trailing slashes stripped. iss must have the origin of Issuer or JWKSURI, else
// nothing is fetched (ErrInvalid).
//
// Concurrent calls for one userID share one fetch, as resolveSessionUser's per-pod single-flight does
// (session-client.ts:168-169,194-195); a caller whose ctx ends first stops waiting, the fetch itself is
// bounded by Timeout alone. The returned map is shared by those callers and must not be modified.
func (c *Client) Identity(ctx context.Context, userID int, iss, token string) (map[string]any, error) {
	base, ok := c.trustedBase(iss)
	if !ok {
		return nil, fmt.Errorf("%w: issuer is not a configured hub origin", ErrInvalid)
	}
	if c.InternalURL != "" {
		base = c.InternalURL
	}
	base = strings.TrimRight(base, "/")

	c.mu.Lock()
	cl, joined := c.inflight[userID]
	if !joined {
		if c.inflight == nil {
			c.inflight = map[int]*call{}
		}
		cl = &call{done: make(chan struct{})}
		c.inflight[userID] = cl
	}
	c.mu.Unlock()
	if joined {
		c.joined.Add(1)
	} else {
		// Detached from the first caller's cancellation, so a caller that gives up does not fail the
		// others sharing the fetch; Timeout still bounds it.
		fetchCtx := context.WithoutCancel(ctx)
		go func() {
			cl.user, cl.err = c.fetch(fetchCtx, base, token)
			c.mu.Lock()
			delete(c.inflight, userID)
			c.mu.Unlock()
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

func (c *Client) fetch(ctx context.Context, base, token string) (map[string]any, error) {
	return get(ctx, c.HTTP, c.Timeout, base+"/api/auth/identity", token)
}

// get is one identity read: GET target with `Authorization: Bearer <bearer>`, bounded by timeout (0:
// DefaultTimeout), its answer read as fetchIdentity reads it. A 401 or 404 wraps ErrInvalid and a
// *StatusError; another non-2xx status is a *StatusError; a JSON null body wraps ErrInvalid.
func get(ctx context.Context, hc *http.Client, timeout time.Duration, target, bearer string) (map[string]any, error) {
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+bearer)
	if hc == nil {
		hc = defaultHTTP
	}
	res, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusNotFound {
		return nil, fmt.Errorf("%w: %w", ErrInvalid, &StatusError{Status: res.StatusCode})
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, &StatusError{Status: res.StatusCode}
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxBody {
		return nil, errors.New("authhub: identity body too large")
	}
	var v any
	if err := json.Unmarshal(body, &v); err != nil {
		return nil, fmt.Errorf("authhub: identity body: %w", err)
	}
	switch u := v.(type) {
	case nil:
		return nil, fmt.Errorf("%w: hub answered null", ErrInvalid)
	case map[string]any:
		return u, nil
	}
	return nil, errors.New("authhub: identity body is not an object")
}

// trustedBase is trustedHubBase: iss, trailing slashes stripped, when its origin is the origin of
// Issuer or JWKSURI.
// defaultHTTP is the client a Client without HTTP uses: it follows no redirect (a 3xx is a non-2xx
// answer, so unavailable) and reads no proxy from the environment, so the session token is sent to the
// trusted base only. Node's fetch drops the authorization header on a cross-origin redirect and uses no
// environment proxy; not following at all is the stricter of the two.
var defaultHTTP = &http.Client{
	Transport: func() *http.Transport {
		t := http.DefaultTransport.(*http.Transport).Clone()
		t.Proxy = nil
		return t
	}(),
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func (c *Client) trustedBase(iss string) (string, bool) {
	o := origin(iss)
	if o == "" {
		return "", false
	}
	for _, v := range []string{c.Issuer, c.JWKSURI} {
		if v != "" && origin(v) == o {
			return strings.TrimRight(iss, "/"), true
		}
	}
	return "", false
}

// origin is the WHATWG URL origin of an absolute http(s) URL (`new URL(s).origin`): scheme and host in
// lower case, the scheme's default port dropped. "" for anything else, which matches nothing.
func origin(s string) string {
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	host, port := strings.ToLower(u.Hostname()), u.Port()
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port == "" || (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		return scheme + "://" + host
	}
	return scheme + "://" + host + ":" + port
}
