package checknotifications

import (
	"context"
	"errors"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// CountPath is the one path of the notification service this package calls: countNotifications'
// `POST /notifications/count` (packages/civitai-notifications/src/client.ts). The service's shared
// producer token can write as well as read, so CountClient has no other method and builds no other
// path (TestCountClientCallsOnlyCountPath pins it).
const CountPath = "/notifications/count"

// The count's own attempt bounds, as countConfig sets them for countNotifications: 1.5 s per attempt,
// one retry, and postAttempt's backoff before it.
const (
	CountAttemptTimeout = 1500 * time.Millisecond
	CountRetries        = 1
	CountRetryBase      = 200 * time.Millisecond
)

// countBodyLimit bounds the answer read here.
const countBodyLimit = 1 << 20

// maxSafe is Number.MAX_SAFE_INTEGER.
const maxSafe = 1<<53 - 1

// ErrCountFailed is the count's NotificationsClientError after its attempts.
var ErrCountFailed = errors.New("notifications count failed")

// errNotPorted: the port is stubbed in this commit (its tests fail on their assertions).
var errNotPorted = errors.New("user.checkNotifications is not ported yet")

// Row is one NotificationCategoryCount as countNotifications returns it.
type Row struct {
	Category string
	Count    int64
	Floor    bool
}

// CountClient calls the notification service's count for one user.
type CountClient struct {
	url       string
	token     string
	http      *http.Client
	retryBase time.Duration
	jitter    func() float64
}

// NewCountClient returns the count client for the service at endpoint with token: nil when either is
// empty or endpoint is not an absolute http(s) URL. The error names what is missing, never a value.
func NewCountClient(endpoint, token string, transport http.RoundTripper) (*CountClient, error) {
	if endpoint == "" || token == "" {
		return nil, errors.New("NOTIFICATIONS_ENDPOINT and NOTIFICATIONS_TOKEN must both be set")
	}
	base := strings.TrimSuffix(endpoint, "/")
	u, err := url.Parse(base + CountPath)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("NOTIFICATIONS_ENDPOINT is not an absolute http(s) URL")
	}
	if transport == nil {
		transport = http.DefaultTransport
	}
	return &CountClient{
		url:       u.String(),
		token:     token,
		http:      &http.Client{Transport: transport},
		retryBase: CountRetryBase,
		jitter:    rand.Float64,
	}, nil
}

// Count is countNotifications({ userId, unread: true }). Stubbed.
func (c *CountClient) Count(context.Context, int) ([]Row, error) {
	return nil, errNotPorted
}

// parseCount is countNotifications' map over the answer. Stubbed.
func parseCount(any) ([]Row, error) {
	return nil, errNotPorted
}
