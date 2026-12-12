package flipt

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

// Variant asks /evaluate/v1/variant exactly as Boolean asks its endpoint (the global entity, an empty
// context, the default namespace, the environment and token headers), and reads Node's
// getFliptVariantDetailSync answer: the variant key when matched, "" when not; a 404 is
// ErrFlagNotFound, a body without `match` an error.
func TestVariant(t *testing.T) {
	answers := map[string]string{
		"matched":   `{"match":true,"variantKey":"shadow","reason":"MATCH_EVALUATION_REASON"}`,
		"unmatched": `{"match":false,"variantKey":"","reason":"DEFAULT_EVALUATION_REASON"}`,
		"shapeless": `{"variantKey":"enforce"}`,
	}
	var seen []map[string]any
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		seen = append(seen, body)
		paths = append(paths, r.URL.Path+" "+r.Header.Get("X-Flipt-Environment")+" "+r.Header.Get("Authorization"))
		a, ok := answers[body["flagKey"].(string)]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(a))
	}))
	t.Cleanup(srv.Close)
	c, err := New(Config{URL: srv.URL + "/", ClientToken: "tok", Environment: "env-x"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if v, err := c.Variant(ctx, "matched"); err != nil || v != "shadow" {
		t.Fatalf("matched: %q %v, want shadow", v, err)
	}
	if v, err := c.Variant(ctx, "unmatched"); err != nil || v != "" {
		t.Fatalf("unmatched: %q %v, want empty", v, err)
	}
	if _, err := c.Variant(ctx, "shapeless"); err == nil {
		t.Fatal("a body without match read as an answer")
	}
	if _, err := c.Variant(ctx, "missing"); !errors.Is(err, ErrFlagNotFound) {
		t.Fatalf("missing: %v, want ErrFlagNotFound", err)
	}
	if paths[0] != "/evaluate/v1/variant env-x Bearer tok" {
		t.Fatalf("request %q", paths[0])
	}
	b, _ := json.Marshal(seen[0])
	if string(b) != `{"context":{},"entityId":"global","flagKey":"matched","namespaceKey":"default"}` {
		t.Fatalf("body %s", b)
	}
}

// VariantSwitch follows Switch's rules: "" before a good read; the value read; a flag Flipt does not
// know reads ""; a failed read keeps the last good value until MaxStale, then "".
func TestVariantSwitch(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	var v string
	var err error
	s := NewVariantSwitch(func(context.Context) (string, error) { return v, err })
	s.Now = func() time.Time { return now }
	s.MaxStale = time.Minute
	ctx := context.Background()
	err = errors.New("down")
	s.Refresh(ctx)
	if s.Value() != "" {
		t.Fatalf("never read: %q", s.Value())
	}
	v, err = "enforce", nil
	s.Refresh(ctx)
	if s.Value() != "enforce" {
		t.Fatalf("read: %q", s.Value())
	}
	err = errors.New("down")
	now = now.Add(time.Minute)
	s.Refresh(ctx)
	if s.Value() != "enforce" {
		t.Fatalf("within MaxStale: %q, want the last good value", s.Value())
	}
	now = now.Add(time.Second)
	s.Refresh(ctx)
	if s.Value() != "" {
		t.Fatalf("past MaxStale: %q, want empty", s.Value())
	}
	v, err = "shadow", nil
	s.Refresh(ctx)
	err = ErrFlagNotFound
	s.Refresh(ctx)
	if s.Value() != "" {
		t.Fatalf("unknown flag: %q, want empty", s.Value())
	}
	var nilSwitch *VariantSwitch
	if nilSwitch.Value() != "" {
		t.Fatal("nil switch")
	}
}

// Refresh reports every failed read to OnError (an unknown flag included, which still reads ""), and
// tells OnStale once per outage when the last good value is dropped, with the default MaxStale and
// the wall clock when neither is set.
func TestVariantSwitchReportsErrorsAndStaleness(t *testing.T) {
	var v string
	var err error
	s := NewVariantSwitch(func(context.Context) (string, error) { return v, err })
	var errs []error
	var stale []time.Duration
	s.OnError = func(e error) { errs = append(errs, e) }
	s.OnStale = func(age time.Duration) { stale = append(stale, age) }
	ctx := context.Background()

	err = ErrFlagNotFound
	s.Refresh(ctx) // the wall clock (Now nil): a known answer, ""
	if s.Value() != "" || len(errs) != 1 || !errors.Is(errs[0], ErrFlagNotFound) {
		t.Fatalf("unknown flag: %q, errors %v", s.Value(), errs)
	}

	now := time.Unix(1_800_000_000, 0)
	s.Now = func() time.Time { return now }
	v, err = "shadow", nil
	s.Refresh(ctx)
	err = errors.New("down")
	now = now.Add(DefaultMaxStale) // MaxStale unset: the default, not yet past it
	s.Refresh(ctx)
	if s.Value() != "shadow" || len(stale) != 0 {
		t.Fatalf("at DefaultMaxStale: %q, stale %v; want the last good value", s.Value(), stale)
	}
	now = now.Add(time.Second)
	s.Refresh(ctx)
	now = now.Add(time.Second)
	s.Refresh(ctx)
	if s.Value() != "" || len(stale) != 1 || stale[0] != DefaultMaxStale+time.Second {
		t.Fatalf("past DefaultMaxStale: %q, stale %v; want empty and one report of %v", s.Value(), stale, DefaultMaxStale+time.Second)
	}
	if len(errs) != 4 {
		t.Fatalf("%d errors reported, want 4", len(errs))
	}
}

// Run reads once at start and once per tick, until its context ends; Start runs it on its own
// goroutine (its first read lands without a tick).
func TestVariantSwitchRunAndStart(t *testing.T) {
	var mu sync.Mutex
	reads, answer := 0, "shadow"
	read := func(context.Context) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		reads++
		return answer, nil
	}
	count := func() int {
		mu.Lock()
		defer mu.Unlock()
		return reads
	}
	waitFor := func(n int) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for count() < n {
			if time.Now().After(deadline) {
				t.Fatalf("%d reads, want %d", count(), n)
			}
			time.Sleep(time.Millisecond)
		}
	}

	s := NewVariantSwitch(read)
	ticks := make(chan time.Time)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx, ticks); close(done) }()
	waitFor(1)
	mu.Lock()
	answer = "enforce"
	mu.Unlock()
	ticks <- time.Now()
	ticks <- time.Now() // the first tick's read is taken once the next is accepted
	waitFor(3)
	if s.Value() != "enforce" {
		t.Fatalf("after a tick: %q, want enforce", s.Value())
	}
	cancel()
	<-done
	if count() != 3 {
		t.Fatalf("%d reads, want 3 (one at start, one per tick)", count())
	}

	started := NewVariantSwitch(read)
	sctx, scancel := context.WithCancel(context.Background())
	defer scancel()
	started.Start(sctx)
	waitFor(4)
	deadline := time.Now().Add(5 * time.Second)
	for started.Value() != "enforce" {
		if time.Now().After(deadline) {
			t.Fatalf("Start: %q, want enforce", started.Value())
		}
		time.Sleep(time.Millisecond)
	}
}

// VariantDetail reads the matched variant's key and attachment; no match reads neither, whatever the
// body carries.
func TestVariantDetail(t *testing.T) {
	answers := map[string]string{
		"attached":  `{"match":true,"variantKey":"enforce","variantAttachment":"{\"limits\":{}}"}`,
		"unmatched": `{"match":false,"variantKey":"log","variantAttachment":"{\"x\":1}"}`,
		"shapeless": `{"variantKey":"enforce"}`,
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		a, ok := answers[body["flagKey"].(string)]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(a))
	}))
	t.Cleanup(srv.Close)
	c, err := New(Config{URL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if d, err := c.VariantDetail(ctx, "attached"); err != nil || d != (VariantDetail{Match: true, Key: "enforce", Attachment: `{"limits":{}}`}) {
		t.Fatalf("attached: %+v %v", d, err)
	}
	if d, err := c.VariantDetail(ctx, "unmatched"); err != nil || d != (VariantDetail{}) {
		t.Fatalf("unmatched: %+v %v, want the zero detail", d, err)
	}
	if _, err := c.VariantDetail(ctx, "shapeless"); err == nil {
		t.Fatal("a body without match read as an answer")
	}
	if _, err := c.VariantDetail(ctx, "missing"); !errors.Is(err, ErrFlagNotFound) {
		t.Fatalf("missing: %v", err)
	}
}

// Detail is known only after a good read (or Flipt saying the flag does not exist, a known no-match)
// and within MaxStale: never read and stale are unknown, which a caller can tell from a known no-match.
func TestVariantDetailSwitchKnown(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	var d VariantDetail
	var err error
	s := NewVariantDetailSwitch(func(context.Context) (VariantDetail, error) { return d, err })
	s.Now = func() time.Time { return now }
	s.MaxStale = time.Minute
	ctx := context.Background()
	if _, known := s.Detail(); known {
		t.Fatal("never refreshed: known")
	}
	err = errors.New("down")
	s.Refresh(ctx)
	if _, known := s.Detail(); known {
		t.Fatal("never read: known")
	}
	d, err = VariantDetail{Match: true, Key: "enforce", Attachment: "{}"}, nil
	s.Refresh(ctx)
	if got, known := s.Detail(); !known || got != d || s.Value() != "enforce" {
		t.Fatalf("read: %+v %v", got, known)
	}
	err = errors.New("down")
	now = now.Add(time.Minute)
	s.Refresh(ctx)
	if got, known := s.Detail(); !known || got != d {
		t.Fatalf("within MaxStale: %+v %v, want the last good read", got, known)
	}
	now = now.Add(time.Second)
	s.Refresh(ctx)
	if got, known := s.Detail(); known || got != (VariantDetail{}) {
		t.Fatalf("past MaxStale: %+v %v, want unknown", got, known)
	}
	err = ErrFlagNotFound
	s.Refresh(ctx)
	if got, known := s.Detail(); !known || got != (VariantDetail{}) {
		t.Fatalf("unknown flag: %+v %v, want a known no-match", got, known)
	}
	d, err = VariantDetail{Match: false, Key: "ignored", Attachment: "x"}, nil
	s.Refresh(ctx)
	if got, known := s.Detail(); !known || got != (VariantDetail{}) {
		t.Fatalf("no match: %+v %v, want the known zero detail", got, known)
	}
	var nilSwitch *VariantSwitch
	if _, known := nilSwitch.Detail(); known {
		t.Fatal("nil switch: known")
	}
}

// KeepLastGood: a failed read never drops the last good value, however old, and never reports
// staleness; before the first good read the detail is unknown.
func TestVariantSwitchKeepLastGood(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	var d VariantDetail
	err := errors.New("down")
	s := NewVariantDetailSwitch(func(context.Context) (VariantDetail, error) { return d, err })
	s.KeepLastGood = true
	s.MaxStale = time.Minute
	s.Now = func() time.Time { return now }
	stale := 0
	s.OnStale = func(time.Duration) { stale++ }
	ctx := context.Background()
	s.Refresh(ctx)
	if _, known := s.Detail(); known {
		t.Fatal("never read: known")
	}
	d, err = VariantDetail{Match: true, Key: "enforce"}, nil
	s.Refresh(ctx)
	err = errors.New("down")
	now = now.Add(24 * time.Hour)
	s.Refresh(ctx)
	if got, known := s.Detail(); !known || got.Key != "enforce" || stale != 0 {
		t.Fatalf("a day of failed reads: %+v %v (stale %d), want the last good value kept", got, known, stale)
	}
}
