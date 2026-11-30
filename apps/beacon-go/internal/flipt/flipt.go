// Package flipt reads the Flipt values beacon-go needs. The background one is the `feed-events-sample-rate` variant
// (FEED_EVENTS_SAMPLE_RATE_FLAG, src/server/services/feed-events.service.ts), which decides which
// browser sessions the feed events recorder keeps. Node reads it with getFliptVariantDetailSync(flag)
// for the global entity and no context, and turns it into a rate with parseSampleRate when it
// matched (no match: 0).
//
// It asks the Flipt server to evaluate (POST /evaluate/v1/variant) with the URL, client token and
// environment the Node app's client uses (FLIPT_URL, FLIPT_FETCHER_SECRET, FLIPT_ENVIRONMENT), the
// way apps/feed-go/internal/flipt reads its boolean switches. The server's evaluator is not the
// in-process engine Node runs; for a global entity with no context the two agree on a variant flag
// whose rules match every entity, which is how this dial is used (one variant whose key is the rate).
// A segment rule on it would not be parity-checked here. What a failed read does is Rate's choice:
// this service never guesses a rate, it falls back to Node (beacon.ReasonTrackFeedSampleRate).
//
// The per-viewer one is a boolean flag evaluated for one entity id and context (Client.Boolean, POST
// /evaluate/v1/boolean), behind a fliptuser.UserFlag cache: the `personal-hot-lead` cohort of a
// signed-in feed row (beacon.Engine.FeedHotLead).
package flipt

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// DefaultEnvironment is FLIPT_ENVIRONMENT's default (packages/civitai-flipt/src/env.ts).
const DefaultEnvironment = "civitai-app"

// GlobalEntityID is the entity id Node's client evaluates with when the caller names none.
const GlobalEntityID = "global"

// ErrFlagNotFound is Flipt answering that the flag does not exist: an HTTP 404 whose body is Flipt's
// own not-found error naming the flag. Any other 404 (a wrong path, environment or proxy route) is a
// plain HTTP error. Rate treats both as no reading.
var ErrFlagNotFound = errors.New("flag not found")

// Config is where Flipt is.
type Config struct {
	URL         string // FLIPT_URL
	ClientToken string // FLIPT_FETCHER_SECRET, sent as a bearer token
	Environment string // FLIPT_ENVIRONMENT ("" is DefaultEnvironment)
	// Timeout bounds one evaluation (0: 5 s).
	Timeout time.Duration
	HTTP    *http.Client // nil: a dedicated client
}

// Client evaluates flags. Safe for concurrent use.
type Client struct {
	endpoint string // the variant evaluation
	boolean  string // the boolean evaluation
	token    string
	env      string
	timeout  time.Duration
	http     *http.Client
}

// New validates cfg: the URL must be absolute http(s).
func New(cfg Config) (*Client, error) {
	u, err := url.Parse(cfg.URL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		// Not wrapped: url.Parse's error repeats the URL.
		return nil, errors.New("flipt url: want an absolute http(s) URL")
	}
	env := cfg.Environment
	if env == "" {
		env = DefaultEnvironment
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	hc := cfg.HTTP
	if hc == nil {
		hc = &http.Client{Transport: http.DefaultTransport.(*http.Transport).Clone()}
	}
	base := strings.TrimRight(cfg.URL, "/")
	return &Client{endpoint: base + "/evaluate/v1/variant", boolean: base + "/evaluate/v1/boolean", token: cfg.ClientToken, env: env, timeout: timeout, http: hc}, nil
}

// variantRequest is the body of either evaluation (variant and boolean take the same one).
type variantRequest struct {
	NamespaceKey string            `json:"namespaceKey"`
	FlagKey      string            `json:"flagKey"`
	EntityID     string            `json:"entityId"`
	Context      map[string]string `json:"context"`
}

// Variant evaluates flag for the global entity with no context: whether a rule matched, and the
// variant key it picked. Anything but a 200 whose body carries a boolean `match` is an error; a 404
// whose body is Flipt's not-found error for this flag is ErrFlagNotFound.
func (c *Client) Variant(ctx context.Context, flag string) (match bool, variantKey string, err error) {
	var out struct {
		Match      *bool  `json:"match"`
		VariantKey string `json:"variantKey"`
	}
	if err := c.evaluate(ctx, c.endpoint, flag, GlobalEntityID, nil, &out); err != nil {
		return false, "", err
	}
	if out.Match == nil {
		return false, "", fmt.Errorf("flipt: %s: no match field", flag)
	}
	return *out.Match, out.VariantKey, nil
}

// Boolean evaluates a boolean flag for entityID with evalCtx (nil: an empty context), as Node's
// isFlipt(flag, entityId, context) asks: whether it is enabled. Anything but a 200 whose body carries
// a boolean `enabled` is an error; a 404 whose body is Flipt's not-found error for this flag is
// ErrFlagNotFound. One request per call: fliptuser.UserFlag caches the answers.
func (c *Client) Boolean(ctx context.Context, flag, entityID string, evalCtx map[string]string) (bool, error) {
	var out struct {
		Enabled *bool `json:"enabled"`
	}
	if err := c.evaluate(ctx, c.boolean, flag, entityID, evalCtx, &out); err != nil {
		return false, err
	}
	if out.Enabled == nil {
		return false, fmt.Errorf("flipt: %s: no enabled field", flag)
	}
	return *out.Enabled, nil
}

// evaluate POSTs one evaluation request to endpoint and decodes a 200's body into out.
func (c *Client) evaluate(ctx context.Context, endpoint, flag, entityID string, evalCtx map[string]string, out any) error {
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	if evalCtx == nil {
		evalCtx = map[string]string{}
	}
	body, err := json.Marshal(variantRequest{NamespaceKey: "default", FlagKey: flag, EntityID: entityID, Context: evalCtx})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Flipt-Environment", c.env)
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return fmt.Errorf("flipt: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusNotFound && flagNotFound(resp.Body, flag) {
		return fmt.Errorf("flipt: %s: %w", flag, ErrFlagNotFound)
	}
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
		return fmt.Errorf("flipt: %s: http %d", flag, resp.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(out); err != nil {
		return fmt.Errorf("flipt: %s: %w", flag, err)
	}
	return nil
}

// flagNotFound reads a 404's body: whether it is Flipt's error for a missing flag, a JSON object whose
// `message` says the flag, quoted by key (`flag "default/<key>" not found`, or without the namespace),
// was not found. Classification only: Rate treats every 404 as no reading.
func flagNotFound(body io.Reader, flag string) bool {
	var out struct {
		Message string `json:"message"`
	}
	b, _ := io.ReadAll(io.LimitReader(body, 4<<10))
	if json.Unmarshal(b, &out) != nil {
		return false
	}
	named := strings.Contains(out.Message, `/`+flag+`"`) || strings.Contains(out.Message, `"`+flag+`"`)
	return named && strings.Contains(out.Message, "not found")
}

// RefreshInterval is the recorder's CONFIG_TTL_MS: how long Node reuses one reading of the dial.
const RefreshInterval = 15 * time.Second

// DefaultMaxAge is how long a reading stays current while every refresh fails. Past it there is no
// reading, and every batch with a feed event falls back to Node.
const DefaultMaxAge = time.Minute

// DecreaseHold is how long a reading keeps counting after it was read: Bounds' hi is the highest
// reading of the last DecreaseHold, so an increase of the rate takes effect at the next refresh and a
// decrease only once every higher reading is DecreaseHold old. Node sees a change later than this service does
// (its snapshot of the flags is polled every 60 s, it caches the evaluation, and the recorder reuses
// a reading for 15 s: about 75 s or more), and a session Go treats as unsampled while Node still
// records it is a feedEvents row nobody writes. Holding the higher rate only sends more batches to
// Node, which writes them either way. 2 min covers Node's lag with margin.
const DecreaseHold = 2 * time.Minute

// Warmup is how long a run of readings must last before Bounds trusts it: DecreaseHold, the time a
// change this service never saw can take to reach Node (see Bounds).
const Warmup = DecreaseHold

// Rate is one variant flag read in the background and turned into a value by Parse, so a request
// never waits on Flipt. Bounds reports no reading until the first read succeeds, and again once the
// last success is older than MaxAge; otherwise it is the band of rates Node may be holding: the
// lowest and the highest reading of the last DecreaseHold, or every rate (0..1) while this service
// has not yet held readings for DecreaseHold (Warmup).
type Rate struct {
	read  func(ctx context.Context) (match bool, variantKey string, err error)
	parse func(variantKey string) float64
	// MaxAge is how long a reading outlives failed refreshes (0: DefaultMaxAge).
	MaxAge time.Duration
	// OnError, when set, sees every failed read.
	OnError func(err error)
	// Now is the clock (nil: time.Now).
	Now func() time.Time

	mu sync.Mutex
	// readings are the successful reads of the last DecreaseHold, oldest first (empty: none).
	readings []reading
	// since is when the current run of readings began: the first success, or the first one after a
	// gap that broke the run (see Refresh).
	since time.Time
}

type reading struct {
	value float64
	at    time.Time
}

// NewRate reads with read (Client.Variant of one flag, in production) and turns a matched variant key
// into the value with parse; no match is 0. A failed read is no reading, ErrFlagNotFound included:
// Node reads a missing flag as 0, but a 0 here makes every session unsampled and Go then answers every
// feed batch, so a 404 this service misreads (a wrong environment or route) would lose Node's sampled
// rows; with no reading those batches go to Node instead.
func NewRate(read func(ctx context.Context) (bool, string, error), parse func(string) float64) *Rate {
	return &Rate{read: read, parse: parse}
}

// Bounds is the lowest and the highest of the readings it weighs (the latest, whatever its age, and
// every other of the last DecreaseHold), and whether there is a current reading. While the dial is
// still the two are equal. Across a change they span it, for DecreaseHold after this service saw it:
// Node, which sees it later, holds one of the two meanwhile, so a session hashing under lo is
// recorded by Node either way and one at or above hi by neither.
//
// That band only covers changes this service saw. Until it has held readings for DecreaseHold (since
// its first reading, or since a gap broke the run), a change made just before it started reading may
// still be on its way to Node, so the band is every rate: lo 0 (no session is kept) and hi 1 (every
// session is). Every session is then between the two, and every batch with a feed event is Node's
// to decide, whether it would write a row or write none.
func (r *Rate) Bounds() (lo, hi float64, ok bool) {
	if r == nil {
		return 0, 0, false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	if len(r.readings) == 0 || now.Sub(r.readings[len(r.readings)-1].at) > r.maxAge() {
		return 0, 0, false
	}
	if now.Sub(r.since) < Warmup {
		return 0, 1, true
	}
	lo = r.readings[len(r.readings)-1].value
	hi = lo
	for _, rd := range r.readings {
		if now.Sub(rd.at) <= DecreaseHold {
			lo, hi = min(lo, rd.value), max(hi, rd.value)
		}
	}
	return lo, hi, true
}

// Refresh reads the flag once. A success adds a reading (and forgets the ones older than
// DecreaseHold); any failure, ErrFlagNotFound included, adds none, so the last success stays current
// until it is MaxAge old. A success starts a new run (Warmup again) when it is the first, or when the
// one before it is older than MaxAge (the reading had lapsed) or than DecreaseHold (the readings that
// would span a change made in the gap are forgotten).
func (r *Rate) Refresh(ctx context.Context) {
	match, key, err := r.read(ctx)
	if err != nil {
		if r.OnError != nil {
			r.OnError(err)
		}
		return
	}
	v := 0.0
	if match {
		v = r.parse(key)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	if n := len(r.readings); n == 0 || now.Sub(r.readings[n-1].at) > min(r.maxAge(), DecreaseHold) {
		r.since = now
	}
	keep := r.readings[:0]
	for _, rd := range r.readings {
		if now.Sub(rd.at) <= DecreaseHold {
			keep = append(keep, rd)
		}
	}
	keep = append(keep, reading{value: v, at: now})
	r.readings = keep
}

func (r *Rate) maxAge() time.Duration {
	if r.MaxAge > 0 {
		return r.MaxAge
	}
	return DefaultMaxAge
}

func (r *Rate) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

// Run refreshes now and then on every tick until ctx ends.
func (r *Rate) Run(ctx context.Context, ticks <-chan time.Time) {
	r.Refresh(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticks:
			r.Refresh(ctx)
		}
	}
}

// Start runs the refresh every RefreshInterval in its own goroutine until ctx ends.
func (r *Rate) Start(ctx context.Context) {
	t := time.NewTicker(RefreshInterval)
	go func() {
		defer t.Stop()
		r.Run(ctx, t.C)
	}()
}
