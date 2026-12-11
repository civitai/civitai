package flipt

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

// Variant evaluates a variant flag for the global entity with no context, as Node's
// getFliptVariantDetailSync(flag) asks (entity id 'global', `{}`): the matched variant's key, or ""
// when the evaluation matched no variant (Node's `match: false`, whose variantKey it reads as null).
// Anything but a 200 whose body carries a boolean `match` is an error; an unknown flag (Flipt answers
// it 404) is ErrFlagNotFound.
func (c *Client) Variant(ctx context.Context, flag string) (string, error) {
	var out struct {
		Match      *bool  `json:"match"`
		VariantKey string `json:"variantKey"`
	}
	if err := c.evaluate(ctx, c.base+"/evaluate/v1/variant", flag, GlobalEntityID, nil, &out); err != nil {
		return "", err
	}
	if out.Match == nil {
		return "", fmt.Errorf("flipt: %s: no match field", flag)
	}
	if !*out.Match {
		return "", nil
	}
	return out.VariantKey, nil
}

// VariantSwitch is one global variant flag, read in the background so a request never waits on
// Flipt: Switch's rules for a variant. Value is "" until the first read succeeds; a flag Flipt does
// not know reads ""; after a good read a failed one keeps the last good value for up to MaxStale, past
// which it reads "" (OnStale is told once per outage).
type VariantSwitch struct {
	read  func(ctx context.Context) (string, error)
	value atomic.Value // string
	// OnError, when set, sees every failed read.
	OnError func(err error)
	// OnStale, when set, is called once each time the last good value is dropped for being older
	// than MaxStale.
	OnStale func(age time.Duration)
	// MaxStale is how long the last good value outlives failed reads (0: DefaultMaxStale).
	MaxStale time.Duration
	// Now is the clock (nil: time.Now).
	Now func() time.Time

	mu     sync.Mutex
	lastOK time.Time
	stale  bool
}

// NewVariantSwitch is a switch over read (Client.Variant of one flag, in production).
func NewVariantSwitch(read func(ctx context.Context) (string, error)) *VariantSwitch {
	return &VariantSwitch{read: read}
}

// Value is the current variant key ("" for none; see Refresh). Nil-safe.
func (s *VariantSwitch) Value() string {
	if s == nil {
		return ""
	}
	v, _ := s.value.Load().(string)
	return v
}

// Refresh reads the flag once (Switch.Refresh's rules).
func (s *VariantSwitch) Refresh(ctx context.Context) {
	v, err := s.read(ctx)
	now := time.Now()
	if s.Now != nil {
		now = s.Now()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err == nil || errors.Is(err, ErrFlagNotFound) {
		if err != nil {
			v = ""
		}
		s.lastOK, s.stale = now, false
		s.value.Store(v)
		if err != nil && s.OnError != nil {
			s.OnError(err)
		}
		return
	}
	if s.OnError != nil {
		s.OnError(err)
	}
	if s.lastOK.IsZero() {
		s.value.Store("")
		return
	}
	maxStale := s.MaxStale
	if maxStale <= 0 {
		maxStale = DefaultMaxStale
	}
	if age := now.Sub(s.lastOK); age > maxStale {
		s.value.Store("")
		if !s.stale {
			s.stale = true
			if s.OnStale != nil {
				s.OnStale(age)
			}
		}
	}
}

// Run reads the flag now and then on every tick until ctx ends.
func (s *VariantSwitch) Run(ctx context.Context, ticks <-chan time.Time) {
	s.Refresh(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticks:
			s.Refresh(ctx)
		}
	}
}

// Start runs the switch every RefreshInterval in its own goroutine until ctx ends.
func (s *VariantSwitch) Start(ctx context.Context) {
	t := time.NewTicker(RefreshInterval)
	go func() {
		defer t.Stop()
		s.Run(ctx, t.C)
	}()
}
