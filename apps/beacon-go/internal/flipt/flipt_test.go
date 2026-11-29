package flipt

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

// The request is the one Node's client would have the server evaluate: the global entity, no
// context, the default namespace, the environment header and the bearer token.
func TestVariantRequestAndAnswers(t *testing.T) {
	var got struct {
		path, env, auth, ctype string
		body                   map[string]any
	}
	status, answer := 200, `{"match":true,"variantKey":"0.25","reason":"MATCH_EVALUATION_REASON"}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.path, got.env, got.auth, got.ctype = r.URL.Path, r.Header.Get("X-Flipt-Environment"), r.Header.Get("Authorization"), r.Header.Get("Content-Type")
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got.body)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	defer srv.Close()
	c, err := New(Config{URL: srv.URL + "/", ClientToken: "tok"})
	if err != nil {
		t.Fatal(err)
	}
	match, key, err := c.Variant(context.Background(), "feed-events-sample-rate")
	if err != nil || !match || key != "0.25" {
		t.Fatalf("match %v key %q err %v", match, key, err)
	}
	if got.path != "/evaluate/v1/variant" || got.env != "civitai-app" || got.auth != "Bearer tok" || got.ctype != "application/json" {
		t.Fatalf("request %+v", got)
	}
	want := map[string]any{"namespaceKey": "default", "flagKey": "feed-events-sample-rate", "entityId": "global", "context": map[string]any{}}
	if b1, b2 := mustJSON(got.body), mustJSON(want); b1 != b2 {
		t.Fatalf("body %s, want %s", b1, b2)
	}

	answer = `{"match":false,"variantKey":""}`
	if match, _, err := c.Variant(context.Background(), "f"); err != nil || match {
		t.Fatalf("no match: %v %v", match, err)
	}
	for _, c2 := range []struct {
		status int
		body   string
		notFnd bool
	}{
		{404, `{}`, false},
		{404, `404 page not found`, false},
		{404, `{"code":5,"message":"flag \"default/other\" not found","details":[]}`, false},
		{404, `{"code":5,"message":"flag \"default/f\" not found","details":[]}`, true},
		{404, `{"message":"flag \"f\" not found"}`, true},
		{500, `{}`, false},
		{200, `{"variantKey":"0.1"}`, false},
		{200, `not json`, false},
	} {
		status, answer = c2.status, c2.body
		_, _, err := c.Variant(context.Background(), "f")
		if err == nil || errors.Is(err, ErrFlagNotFound) != c2.notFnd {
			t.Fatalf("status %d body %q: err %v", c2.status, c2.body, err)
		}
	}
	// No token, a named environment.
	c, _ = New(Config{URL: srv.URL, Environment: "staging"})
	status, answer = 200, `{"match":true,"variantKey":"1"}`
	if _, _, err := c.Variant(context.Background(), "f"); err != nil || got.auth != "" || got.env != "staging" {
		t.Fatalf("auth %q env %q err %v", got.auth, got.env, err)
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestNewRejectsABadURL(t *testing.T) {
	for _, u := range []string{"", "flipt:8080", "ftp://x", "http://", "://"} {
		if _, err := New(Config{URL: u}); err == nil {
			t.Errorf("%q accepted", u)
		}
	}
}

func TestVariantTransportError(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close()
	c, _ := New(Config{URL: srv.URL, Timeout: time.Second})
	if _, _, err := c.Variant(context.Background(), "f"); err == nil {
		t.Fatal("a closed server answered")
	}
}

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

// No reading before the first success; a success sets the value (no match is 0); a failure keeps the
// last reading for MaxAge and then there is none.
func TestRate(t *testing.T) {
	var match bool
	var key string
	var err error
	reads, errs := 0, 0
	r := NewRate(func(context.Context) (bool, string, error) { reads++; return match, key, err },
		func(k string) float64 { v, _ := strconv.ParseFloat(k, 64); return v })
	ck := &clock{t: time.Unix(1000, 0)}
	r.Now, r.MaxAge = ck.now, time.Minute
	r.OnError = func(error) { errs++ }

	if _, ok := r.Value(); ok {
		t.Fatal("a reading before any read")
	}
	err = errors.New("down")
	r.Refresh(context.Background())
	if _, ok := r.Value(); ok || errs != 1 {
		t.Fatalf("a failed first read gave a reading (errors %d)", errs)
	}
	match, key, err = true, "0.5", nil
	r.Refresh(context.Background())
	if v, ok := r.Value(); !ok || v != 0.5 {
		t.Fatalf("after a match: %v %v", v, ok)
	}
	err = errors.New("down")
	ck.t = ck.t.Add(time.Minute)
	r.Refresh(context.Background())
	if v, ok := r.Value(); !ok || v != 0.5 {
		t.Fatalf("a failure within MaxAge dropped the reading: %v %v", v, ok)
	}
	ck.t = ck.t.Add(time.Second)
	if _, ok := r.Value(); ok {
		t.Fatal("a reading older than MaxAge is still current")
	}
	// Past DecreaseHold, so the 0.5 no longer counts.
	ck.t = ck.t.Add(2 * time.Minute)
	match, key, err = false, "0.5", nil
	r.Refresh(context.Background())
	if v, ok := r.Value(); !ok || v != 0 {
		t.Fatalf("no match: %v %v", v, ok)
	}
	if reads != 4 {
		t.Fatalf("%d reads", reads)
	}
	var nilRate *Rate
	if _, ok := nilRate.Value(); ok {
		t.Fatal("a nil Rate has a reading")
	}
	// The default MaxAge applies when none is set.
	r.MaxAge = 0
	ck.t = ck.t.Add(DefaultMaxAge)
	if _, ok := r.Value(); !ok {
		t.Fatal("a reading exactly DefaultMaxAge old dropped")
	}
	ck.t = ck.t.Add(time.Nanosecond)
	if _, ok := r.Value(); ok {
		t.Fatal("a reading past DefaultMaxAge is current")
	}
}

// Run reads once at start and once per tick, until its context ends.
func TestRateRun(t *testing.T) {
	reads := make(chan struct{}, 4)
	r := NewRate(func(context.Context) (bool, string, error) { reads <- struct{}{}; return true, "0.1", nil },
		func(string) float64 { return 0.1 })
	ctx, cancel := context.WithCancel(context.Background())
	ticks := make(chan time.Time)
	done := make(chan struct{})
	go func() { r.Run(ctx, ticks); close(done) }()
	<-reads
	ticks <- time.Now()
	<-reads
	cancel()
	<-done
	if v, ok := r.Value(); !ok || v != 0.1 {
		t.Fatalf("%v %v", v, ok)
	}
	// Start reads at once in the background.
	r2 := NewRate(func(context.Context) (bool, string, error) { reads <- struct{}{}; return false, "", nil },
		func(string) float64 { return 1 })
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	r2.Start(ctx2)
	select {
	case <-reads:
	case <-time.After(5 * time.Second):
		t.Fatal("Start did not read")
	}
}

// A 404 is no reading whatever its body, Flipt's own not-found error for this flag included: before
// any success there is none, and after one the last success lapses at MaxAge as with any failure
// (the 404s are not readings that keep it current, and not a reading of 0).
func TestRateNotFoundIsNoReading(t *testing.T) {
	for _, body := range []string{`{}`, `404 page not found`, `{"code":5,"message":"flag \"default/feed-events-sample-rate\" not found","details":[]}`} {
		status, answer := 404, body
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
			_, _ = io.WriteString(w, answer)
		}))
		c, err := New(Config{URL: srv.URL})
		if err != nil {
			t.Fatal(err)
		}
		errs := 0
		r := NewRate(func(ctx context.Context) (bool, string, error) { return c.Variant(ctx, "feed-events-sample-rate") },
			func(k string) float64 { v, _ := strconv.ParseFloat(k, 64); return v })
		ck := &clock{t: time.Unix(5000, 0)}
		r.Now, r.OnError = ck.now, func(error) { errs++ }
		r.Refresh(context.Background())
		if v, ok := r.Value(); ok || errs != 1 {
			t.Fatalf("%q: a first-read 404 gave %v %v (errors %d)", body, v, ok, errs)
		}
		status, answer = 200, `{"match":true,"variantKey":"0.4"}`
		r.Refresh(context.Background())
		status, answer = 404, body
		ck.t = ck.t.Add(30 * time.Second)
		r.Refresh(context.Background())
		ck.t = ck.t.Add(30 * time.Second)
		r.Refresh(context.Background())
		if v, ok := r.Value(); !ok || v != 0.4 {
			t.Fatalf("%q: the 0.4 within MaxAge: %v %v", body, v, ok)
		}
		ck.t = ck.t.Add(time.Nanosecond)
		if v, ok := r.Value(); ok {
			t.Fatalf("%q: 404s kept a reading current past MaxAge: %v", body, v)
		}
		srv.Close()
	}
}

// The rate is the highest reading of the last DecreaseHold (2 min): a decrease 0.1 -> 0, refreshed
// every 15 s, still reads 0.1 until the 0.1 is exactly 2 min old and 0 just after; an increase
// 0 -> 0.1 reads 0.1 at once.
func TestRateDecreaseHold(t *testing.T) {
	key := "0.1"
	r := NewRate(func(context.Context) (bool, string, error) { return true, key, nil },
		func(k string) float64 { v, _ := strconv.ParseFloat(k, 64); return v })
	t0 := time.Unix(10000, 0)
	ck := &clock{t: t0}
	r.Now = ck.now
	r.Refresh(context.Background())
	if v, ok := r.Value(); !ok || v != 0.1 {
		t.Fatalf("start: %v %v", v, ok)
	}
	key = "0"
	for s := 15; s <= 120; s += 15 {
		ck.t = t0.Add(time.Duration(s) * time.Second)
		r.Refresh(context.Background())
		if v, ok := r.Value(); !ok || v != 0.1 {
			t.Fatalf("%d s after the 0.1: %v %v, want 0.1", s, v, ok)
		}
	}
	ck.t = t0.Add(2*time.Minute + time.Nanosecond)
	if v, ok := r.Value(); !ok || v != 0 {
		t.Fatalf("past the hold: %v %v, want 0", v, ok)
	}
	ck.t = t0.Add(135 * time.Second)
	r.Refresh(context.Background())
	if v, ok := r.Value(); !ok || v != 0 {
		t.Fatalf("decreased: %v %v, want 0", v, ok)
	}
	// 15 s … 135 s: the 0.1 read at 0 s is 135 s old and forgotten.
	if n := len(r.readings); n != 9 {
		t.Fatalf("%d readings kept, want the 9 of the last 2 min", n)
	}
	key = "0.1"
	ck.t = t0.Add(150 * time.Second)
	r.Refresh(context.Background())
	if v, ok := r.Value(); !ok || v != 0.1 {
		t.Fatalf("increase: %v %v, want 0.1 at once", v, ok)
	}
}

// With a MaxAge longer than DecreaseHold the latest reading still counts after DecreaseHold.
func TestRateLatestOutlivesHold(t *testing.T) {
	r := NewRate(func(context.Context) (bool, string, error) { return true, "0.2", nil },
		func(k string) float64 { v, _ := strconv.ParseFloat(k, 64); return v })
	t0 := time.Unix(20000, 0)
	ck := &clock{t: t0}
	r.Now, r.MaxAge = ck.now, 5*time.Minute
	r.Refresh(context.Background())
	ck.t = t0.Add(3 * time.Minute)
	if v, ok := r.Value(); !ok || v != 0.2 {
		t.Fatalf("%v %v, want 0.2", v, ok)
	}
}

// Bounds spans the readings Value weighs: equal while the dial is still, the old and the new value
// for DecreaseHold after a change either way, and no reading before the first success or past MaxAge.
func TestRateBounds(t *testing.T) {
	key := "0.25"
	r := NewRate(func(context.Context) (bool, string, error) { return true, key, nil },
		func(k string) float64 { v, _ := strconv.ParseFloat(k, 64); return v })
	t0 := time.Unix(30000, 0)
	ck := &clock{t: t0}
	r.Now, r.MaxAge = ck.now, 10*time.Minute
	if lo, hi, ok := r.Bounds(); ok || lo != 0 || hi != 0 {
		t.Fatalf("before any read: %v %v %v", lo, hi, ok)
	}
	refresh := func(at time.Duration, k string) {
		key, ck.t = k, t0.Add(at)
		r.Refresh(context.Background())
	}
	check := func(at time.Duration, wantLo, wantHi float64) {
		t.Helper()
		ck.t = t0.Add(at)
		lo, hi, ok := r.Bounds()
		if !ok || lo != wantLo || hi != wantHi {
			t.Fatalf("at %v: %v %v %v, want %v %v", at, lo, hi, ok, wantLo, wantHi)
		}
		if v, _ := r.Value(); v != hi {
			t.Fatalf("at %v: Value %v, Bounds hi %v", at, v, hi)
		}
	}
	refresh(0, "0.25")
	check(0, 0.25, 0.25)
	// An increase: the old reading stays the floor for DecreaseHold.
	refresh(15*time.Second, "0.75")
	check(15*time.Second, 0.25, 0.75)
	check(2*time.Minute, 0.25, 0.75)
	check(2*time.Minute+time.Nanosecond, 0.75, 0.75)
	// A decrease: the old reading stays the ceiling.
	refresh(150*time.Second, "0.75")
	refresh(165*time.Second, "0.5")
	check(165*time.Second, 0.5, 0.75)
	check(270*time.Second, 0.5, 0.75)
	check(270*time.Second+time.Nanosecond, 0.5, 0.5)
	// Past MaxAge of the latest reading: none.
	ck.t = t0.Add(165*time.Second + 10*time.Minute + time.Nanosecond)
	if lo, hi, ok := r.Bounds(); ok {
		t.Fatalf("past MaxAge: %v %v", lo, hi)
	}
	var nilRate *Rate
	if _, _, ok := nilRate.Bounds(); ok {
		t.Fatal("nil rate has a reading")
	}
}
