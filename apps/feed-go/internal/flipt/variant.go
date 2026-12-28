package flipt

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

// VariantDetail is one variant evaluation as Node's getFliptVariantDetailSync answers it: whether a
// rule matched, and the matched variant's key and attachment (both "" when Match is false, or when
// the variant has none).
type VariantDetail struct {
	Match      bool
	Key        string
	Attachment string
}

// VariantDetail evaluates a variant flag for the global entity with no context, as Node's
// getFliptVariantDetailSync(flag) asks (entity id 'global', `{}`). Anything but a 200 whose body
// carries a boolean `match` is an error; an unknown flag (Flipt answers it 404) is ErrFlagNotFound.
func (c *Client) VariantDetail(ctx context.Context, flag string) (VariantDetail, error) {
	var out struct {
		Match             *bool  `json:"match"`
		VariantKey        string `json:"variantKey"`
		VariantAttachment string `json:"variantAttachment"`
	}
	if err := c.evaluate(ctx, c.base+"/evaluate/v1/variant", flag, GlobalEntityID, nil, &out); err != nil {
		return VariantDetail{}, err
	}
	if out.Match == nil {
		return VariantDetail{}, fmt.Errorf("flipt: %s: no match field", flag)
	}
	if !*out.Match {
		return VariantDetail{}, nil
	}
	return VariantDetail{Match: true, Key: out.VariantKey, Attachment: out.VariantAttachment}, nil
}

// Variant is VariantDetail's key: the matched variant's key, or "" when the evaluation matched no
// variant (Node's `match: false`, whose variantKey it reads as null).
func (c *Client) Variant(ctx context.Context, flag string) (string, error) {
	d, err := c.VariantDetail(ctx, flag)
	if err != nil {
		return "", err
	}
	return d.Key, nil
}

// VariantSwitch is one global variant flag, read in the background so a request never waits on
// Flipt: Switch's rules for a variant. Value is "" until the first read succeeds; a flag Flipt does
// not know reads ""; after a good read a failed one keeps the last good value for up to MaxStale, past
// which it reads "" (OnStale is told once per outage). Detail also says whether the value is KNOWN, so
// a caller can tell "no variant matched" from "the flag could not be read".
type VariantSwitch struct {
	read  func(ctx context.Context) (VariantDetail, error)
	state atomic.Value // variantState: the detail and whether it is known, swapped together
	// OnError, when set, sees every failed read.
	OnError func(err error)
	// OnStale, when set, is called once each time the last good value is dropped for being older
	// than MaxStale.
	OnStale func(age time.Duration)
	// MaxStale is how long the last good value outlives failed reads (0: DefaultMaxStale).
	MaxStale time.Duration
	// KeepLastGood keeps the last good value through failed reads however old it is (MaxStale and
	// OnStale unused), as Node's client keeps its last snapshot: Detail is unknown only before the first
	// good read.
	KeepLastGood bool
	// Now is the clock (nil: time.Now).
	Now func() time.Time

	mu     sync.Mutex
	lastOK time.Time
	stale  bool
}

// NewVariantSwitch is a switch over read (Client.Variant of one flag, in production): a non-empty key
// is a match.
func NewVariantSwitch(read func(ctx context.Context) (string, error)) *VariantSwitch {
	return &VariantSwitch{read: func(ctx context.Context) (VariantDetail, error) {
		v, err := read(ctx)
		return VariantDetail{Match: v != "", Key: v}, err
	}}
}

// NewVariantDetailSwitch is a switch over read (Client.VariantDetail of one flag, in production).
func NewVariantDetailSwitch(read func(ctx context.Context) (VariantDetail, error)) *VariantSwitch {
	return &VariantSwitch{read: read}
}

// Value is the current variant key ("" for none; see Refresh). Nil-safe.
func (s *VariantSwitch) Value() string {
	d, _ := s.Detail()
	return d.Key
}

// Detail is the current evaluation and whether it is known: known once a read has succeeded (or Flipt
// answered the flag does not exist, a known no-match), and until the last good read is dropped as stale
// (past MaxStale; never with KeepLastGood). Unknown is the zero detail. Nil-safe: unknown.
func (s *VariantSwitch) Detail() (VariantDetail, bool) {
	if s == nil {
		return VariantDetail{}, false
	}
	st, _ := s.state.Load().(variantState)
	return st.detail, st.known
}

// variantState is what Detail answers, stored as one value so a reader never sees a detail with
// another read's known.
type variantState struct {
	detail VariantDetail
	known  bool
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
			v = VariantDetail{}
		}
		if !v.Match {
			v = VariantDetail{}
		}
		s.lastOK, s.stale = now, false
		s.state.Store(variantState{detail: v, known: true})
		if err != nil && s.OnError != nil {
			s.OnError(err)
		}
		return
	}
	if s.OnError != nil {
		s.OnError(err)
	}
	if s.lastOK.IsZero() {
		s.state.Store(variantState{})
		return
	}
	if s.KeepLastGood {
		return
	}
	maxStale := s.MaxStale
	if maxStale <= 0 {
		maxStale = DefaultMaxStale
	}
	if age := now.Sub(s.lastOK); age > maxStale {
		s.state.Store(variantState{})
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
