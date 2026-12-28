package checknotifications

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// CountPath is the one path of the notification service this package calls: countNotifications'
// `POST /notifications/count` (packages/civitai-notifications/src/client.ts). The service's shared
// producer token can write as well as read, so CountClient has no other method and builds no other
// path (TestCountClientCallsOnlyCountPath pins it).
const CountPath = "/notifications/count"

// The count's own attempt bounds, as countConfig sets them for countNotifications: 1.5 s per attempt,
// one retry, and postAttempt's backoff before it (`min(retryBaseMs * 2^attempt, 2000) + random *
// retryBaseMs`, retryBaseMs 200).
const (
	CountAttemptTimeout = 1500 * time.Millisecond
	CountRetries        = 1
	CountRetryBase      = 200 * time.Millisecond
	countBackoffCap     = 2 * time.Second
)

// countIdleConns is the count transport's idle connections per host (MaxIdleConnsPerHost), as
// feed-go's other upstreams keep: the count runs once per page load of every signed-in user, and the
// default of 2 would re-dial under load inside the 1.5 s attempt.
const countIdleConns = 16

// countBodyLimit bounds the answer read here (a user's per-category counts: a few dozen bytes). Past
// it, ReasonCountAnswer.
const countBodyLimit = 1 << 20

// maxSafe is Number.MAX_SAFE_INTEGER: a count or a total past it is not the integer JS holds.
const maxSafe = 1<<53 - 1

// ErrCountFailed is the count's NotificationsClientError after its attempts: a non-2xx answer, a
// transport error, a timed-out attempt or an answer that is not JSON. getUserNotificationCount
// degrades it to no rows.
var ErrCountFailed = errors.New("notifications count failed")

// Row is one NotificationCategoryCount as countNotifications returns it.
type Row struct {
	// Category is the row's `category` (a string; ReasonCountCategory otherwise).
	Category string
	// Count is `Number(c.count)`, a safe non-negative integer (ReasonCountValue otherwise).
	Count int64
	// Floor is `!!c.floor`.
	Floor bool
}

// CountClient calls the notification service's count for one user. Construct it with NewCountClient;
// its endpoint and token are read from the environment at startup and never logged.
type CountClient struct {
	url   string
	token string
	http  *http.Client
	// retryBase is CountRetryBase (tests shorten it).
	retryBase time.Duration
	// jitter is Math.random (tests pin it).
	jitter func() float64
}

// NewCountClient returns the count client for the service at endpoint (NOTIFICATIONS_ENDPOINT) with
// token (NOTIFICATIONS_TOKEN): nil when either is empty or endpoint is not an absolute http(s) URL.
// The error names what is missing, never a value. transport nil is http.DefaultTransport.
//
// Redirects are not followed: a 3xx is ReasonCountRedirect. And the client's transport is wrapped in
// countOnly, which refuses any request that is not a POST to exactly this client's count URL, so no
// request can leave for another path or method, whatever the code above it builds.
func NewCountClient(endpoint, token string, transport http.RoundTripper) (*CountClient, error) {
	if endpoint == "" || token == "" {
		return nil, errors.New("NOTIFICATIONS_ENDPOINT and NOTIFICATIONS_TOKEN must both be set")
	}
	// resolveConfig: `endpoint.replace(/\/$/, '')`, then the path appended.
	base := strings.TrimSuffix(endpoint, "/")
	u, err := url.Parse(base + CountPath)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("NOTIFICATIONS_ENDPOINT is not an absolute http(s) URL")
	}
	if transport == nil {
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.MaxIdleConnsPerHost = countIdleConns
		transport = tr
	}
	return &CountClient{
		url:   u.String(),
		token: token,
		http: &http.Client{
			Transport:     countOnly{url: u.String(), next: transport},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		retryBase: CountRetryBase,
		jitter:    rand.Float64,
	}, nil
}

// errNotCount is countOnly's refusal. It names neither the request's URL nor the configured one.
var errNotCount = errors.New("refused: not the notifications count request")

// countOnly is the count client's transport guard: a request that is not a POST to exactly url is
// refused before it is sent (its body closed, as a RoundTripper must), whatever built it.
type countOnly struct {
	url  string
	next http.RoundTripper
}

func (t countOnly) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method != http.MethodPost || r.URL.String() != t.url {
		if r.Body != nil {
			_ = r.Body.Close()
		}
		return nil, errNotCount
	}
	return t.next.RoundTrip(r)
}

// errRetryable marks an attempt's failure postAttempt calls retryable: a transport error, an
// aborted (timed-out) attempt, a body that is not JSON, a 429 or a 5xx.
type errRetryable struct{ err error }

func (e errRetryable) Error() string { return e.err.Error() }
func (e errRetryable) Unwrap() error { return e.err }

// Count is countNotifications({ userId, unread: true }) as getUserNotificationCount calls it: up to
// 1 + CountRetries attempts of CountAttemptTimeout each, retrying a retryable failure after the
// backoff. It returns the rows, or ErrCountFailed (wrapped) when Node's client would throw a
// NotificationsClientError, or a hand-back (ReasonCountRedirect, ReasonCountAnswer,
// ReasonCountCategory, ReasonCountValue) for an answer Node reads with a TypeError or a coercion
// this port does not model, or ctx's error when the request itself ends first.
func (c *CountClient) Count(ctx context.Context, userID int) ([]Row, error) {
	// JSON.stringify({ userId, unread: true, category: undefined }).
	body := []byte(`{"userId":` + strconv.Itoa(userID) + `,"unread":true}`)
	for attempt := 0; ; attempt++ {
		raw, err := c.attempt(ctx, body)
		if err == nil {
			return parseCount(raw)
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var hb *fallback.Error
		if errors.As(err, &hb) {
			return nil, err
		}
		var re errRetryable
		if !errors.As(err, &re) || attempt >= CountRetries {
			return nil, fmt.Errorf("%w: %w", ErrCountFailed, err)
		}
		backoff := min(c.retryBase*time.Duration(1<<attempt), countBackoffCap) + time.Duration(c.jitter()*float64(c.retryBase))
		t := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			t.Stop()
			return nil, ctx.Err()
		case <-t.C:
		}
	}
}

// attempt is one postAttempt: the parsed JSON answer of a 2xx, or the failure.
func (c *CountClient) attempt(ctx context.Context, body []byte) (any, error) {
	actx, cancel := context.WithTimeout(ctx, CountAttemptTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(actx, http.MethodPost, c.url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("authorization", "Bearer "+c.token)
	res, err := c.http.Do(req)
	if errors.Is(err, errNotCount) {
		// Only a code defect builds such a request; hand it back without the URL (url.Error's text
		// carries it).
		return nil, fallback.New(ReasonCountRefused)
	}
	if err != nil {
		return nil, errRetryable{err}
	}
	defer func() { _ = res.Body.Close() }()
	switch {
	case res.StatusCode >= 300 && res.StatusCode < 400:
		// fetch follows it (redirect: 'follow'); this client calls no other path.
		return nil, fallback.Newf(ReasonCountRedirect, "status %d", res.StatusCode)
	case res.StatusCode < 200 || res.StatusCode >= 300:
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, countBodyLimit))
		err := fmt.Errorf("notifications request failed (%d)", res.StatusCode)
		if res.StatusCode == http.StatusTooManyRequests || res.StatusCode >= 500 {
			return nil, errRetryable{err}
		}
		return nil, err
	}
	text, err := io.ReadAll(io.LimitReader(res.Body, countBodyLimit+1))
	if err != nil {
		return nil, errRetryable{err}
	}
	if len(text) > countBodyLimit {
		return nil, fallback.Newf(ReasonCountAnswer, "an answer past %d bytes", countBodyLimit)
	}
	if len(text) == 0 {
		// `text ? JSON.parse(text) : undefined`, then `undefined.map`: a TypeError, a 500.
		return nil, fallback.New(ReasonCountAnswer)
	}
	dec := json.NewDecoder(bytes.NewReader(text))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, errRetryable{err}
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		// JSON.parse refuses trailing content (a SyntaxError, retryable).
		return nil, errRetryable{errors.New("trailing content after the JSON answer")}
	}
	return v, nil
}

// parseCount is countNotifications' map over the answer: `{ category: c.category, count:
// Number(c.count), ...(c.floor ? { floor: true } : {}) }` per element. Handed back: an answer that is
// not an array, or an element that is not an object (a TypeError in the map or in
// summarizeUnreadCounts: ReasonCountAnswer); a category this port does not key as Node does
// (ReasonCountCategory); a count that is not a safe non-negative integer or a decimal string of one
// (ReasonCountValue).
func parseCount(v any) ([]Row, error) {
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.Newf(ReasonCountAnswer, "%T", v)
	}
	rows := make([]Row, 0, len(list))
	for _, e := range list {
		obj, ok := e.(map[string]any)
		if !ok {
			return nil, fallback.Newf(ReasonCountAnswer, "an element %T", e)
		}
		cat, ok := obj["category"].(string)
		if !ok || !categoryKeyable(cat) {
			return nil, fallback.Newf(ReasonCountCategory, "%q", obj["category"])
		}
		n, ok := countValue(obj["count"])
		if !ok {
			return nil, fallback.Newf(ReasonCountValue, "%v", obj["count"])
		}
		rows = append(rows, Row{Category: cat, Count: n, Floor: truthy(obj["floor"])})
	}
	return rows, nil
}

// categoryKeyable reports whether summarizeUnreadCounts keys cat as this port does: printable ASCII
// (String.prototype.toLowerCase agrees with an ASCII fold there), lower-cased not `all` (Node would
// overwrite the total), not `__proto__` (the assignment is dropped) and not an array index (JS orders
// those keys first).
func categoryKeyable(cat string) bool {
	if cat == "" {
		return true
	}
	for i := 0; i < len(cat); i++ {
		if cat[i] < 0x20 || cat[i] > 0x7e {
			return false
		}
	}
	k := strings.ToLower(cat)
	if k == "all" || k == "__proto__" {
		return false
	}
	return !isArrayIndex(k)
}

// isArrayIndex is ECMAScript's array index: a canonical decimal integer below 2^32 - 1.
func isArrayIndex(k string) bool {
	if k == "" || (len(k) > 1 && k[0] == '0') {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < '0' || k[i] > '9' {
			return false
		}
	}
	n, err := strconv.ParseUint(k, 10, 64)
	return err == nil && n < 1<<32-1
}

// countValue is `Number(c.count)` for the values this port reads: a JSON number that is a safe
// non-negative integer (not -0), or a string of ASCII digits naming one (pg's COUNT as text).
func countValue(v any) (int64, bool) {
	switch t := v.(type) {
	case json.Number:
		s := string(t)
		if strings.HasPrefix(s, "-") {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		if err != nil || f != math.Trunc(f) || f > maxSafe {
			return 0, false
		}
		return int64(f), true
	case string:
		if t == "" {
			return 0, false
		}
		for i := 0; i < len(t); i++ {
			if t[i] < '0' || t[i] > '9' {
				return 0, false
			}
		}
		n, err := strconv.ParseUint(t, 10, 64)
		if err != nil || n > maxSafe {
			return 0, false
		}
		return int64(n), true
	}
	return 0, false
}

// truthy is JS truthiness of a decoded JSON value.
func truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		return err != nil || (f != 0 && !math.IsNaN(f))
	}
	return true
}
