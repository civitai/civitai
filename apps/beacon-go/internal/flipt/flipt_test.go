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

// Boolean sends the entity id and the context as given (Node's isFlipt(flag, entityId, context)) to
// /evaluate/v1/boolean; a nil context is `{}`. Anything but a 200 with a boolean `enabled` is an
// error, Flipt's not-found error for this flag ErrFlagNotFound.
func TestBooleanRequestAndAnswers(t *testing.T) {
	var got struct {
		path, env, auth string
		body            map[string]any
	}
	status, answer := 200, `{"enabled":true,"flagKey":"personal-hot-lead","reason":"MATCH_EVALUATION_REASON"}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.path, got.env, got.auth = r.URL.Path, r.Header.Get("X-Flipt-Environment"), r.Header.Get("Authorization")
		b, _ := io.ReadAll(r.Body)
		got.body = nil
		_ = json.Unmarshal(b, &got.body)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	defer srv.Close()
	c, err := New(Config{URL: srv.URL, ClientToken: "tok-2", Environment: "env-y"})
	if err != nil {
		t.Fatal(err)
	}
	on, err := c.Boolean(context.Background(), "personal-hot-lead", "4101", map[string]string{"userId": "4101", "isModerator": "true"})
	if err != nil || !on {
		t.Fatalf("Boolean = %v, %v; want true", on, err)
	}
	want := map[string]any{"namespaceKey": "default", "flagKey": "personal-hot-lead", "entityId": "4101",
		"context": map[string]any{"userId": "4101", "isModerator": "true"}}
	if got.path != "/evaluate/v1/boolean" || got.env != "env-y" || got.auth != "Bearer tok-2" || mustJSON(got.body) != mustJSON(want) {
		t.Fatalf("request %+v, want body %s", got, mustJSON(want))
	}
	answer = `{"enabled":false}`
	if on, err := c.Boolean(context.Background(), "personal-hot-lead", "4102", nil); err != nil || on {
		t.Fatalf("off: %v, %v", on, err)
	}
	if mustJSON(got.body["context"]) != `{}` {
		t.Fatalf("nil context sent as %s, want {}", mustJSON(got.body["context"]))
	}
	for _, c2 := range []struct {
		status int
		body   string
		notFnd bool
	}{
		{404, `{"code":5,"message":"flag \"default/personal-hot-lead\" not found","details":[]}`, true},
		{404, `404 page not found`, false},
		{500, `{}`, false},
		{200, `{"flagKey":"personal-hot-lead"}`, false},
		{200, `{"enabled":"true"}`, false},
		{200, `not json`, false},
	} {
		status, answer = c2.status, c2.body
		on, err := c.Boolean(context.Background(), "personal-hot-lead", "4101", nil)
		if err == nil || on || errors.Is(err, ErrFlagNotFound) != c2.notFnd {
			t.Fatalf("status %d body %q: %v, %v", c2.status, c2.body, on, err)
		}
	}
}

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

// No reading before the first success; a success sets the value (no match is 0); a failure keeps the
// last reading for MaxAge and then there is none. Within Warmup of a run's first success the band is
// every rate (0..1), past it the reading itself.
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
	bounds := func(at int64, wantLo, wantHi float64, wantOK bool) {
		t.Helper()
		ck.t = time.Unix(at, 0)
		if lo, hi, ok := r.Bounds(); lo != wantLo || hi != wantHi || ok != wantOK {
			t.Fatalf("at %d: %v %v %v, want %v %v %v", at, lo, hi, ok, wantLo, wantHi, wantOK)
		}
	}

	bounds(1000, 0, 0, false)
	err = errors.New("down")
	r.Refresh(context.Background())
	bounds(1000, 0, 0, false)
	if errs != 1 {
		t.Fatalf("errors %d", errs)
	}
	// 1000 s: the first success, so warming until 1120 s.
	match, key, err = true, "0.5", nil
	r.Refresh(context.Background())
	bounds(1000, 0, 1, true)
	// Refreshed every 15 s through 1060 s, then failing.
	for at := int64(1015); at <= 1060; at += 15 {
		ck.t = time.Unix(at, 0)
		r.Refresh(context.Background())
	}
	err = errors.New("down")
	ck.t = time.Unix(1075, 0)
	r.Refresh(context.Background())
	bounds(1075, 0, 1, true)
	// Warm at 1120 s (the run is 2 min old); the 1060 s reading lapses just after (MaxAge, 1 min).
	bounds(1119, 0, 1, true)
	bounds(1120, 0.5, 0.5, true)
	bounds(1121, 0, 0, false)
	// A success after the lapse starts a new run: warming again from 1200 s until 1320 s.
	match, key, err = false, "0.5", nil
	ck.t = time.Unix(1200, 0)
	r.Refresh(context.Background())
	bounds(1200, 0, 1, true)
	for at := int64(1215); at <= 1305; at += 15 {
		ck.t = time.Unix(at, 0)
		r.Refresh(context.Background())
	}
	bounds(1319, 0, 1, true)
	bounds(1320, 0, 0, true)
	if reads != 15 {
		t.Fatalf("%d reads", reads)
	}
	var nilRate *Rate
	if _, _, ok := nilRate.Bounds(); ok {
		t.Fatal("a nil Rate has a reading")
	}
	// The default MaxAge applies when none is set.
	r.MaxAge = 0
	ck.t = time.Unix(1305, 0).Add(DefaultMaxAge)
	if _, _, ok := r.Bounds(); !ok {
		t.Fatal("a reading exactly DefaultMaxAge old dropped")
	}
	ck.t = ck.t.Add(time.Nanosecond)
	if _, _, ok := r.Bounds(); ok {
		t.Fatal("a reading past DefaultMaxAge is current")
	}
}

// Warmup: a pod that starts reading the dial cannot know what Node holds until it has held readings
// for DecreaseHold, so the band is every rate until then, at the boundary exactly; then the readings'
// own band. A gap in the readings longer than MaxAge or than DecreaseHold starts the warm-up again;
// one of MaxAge exactly does not.
func TestRateWarmup(t *testing.T) {
	key := "0.25"
	r := NewRate(func(context.Context) (bool, string, error) { return true, key, nil },
		func(k string) float64 { v, _ := strconv.ParseFloat(k, 64); return v })
	t0 := time.Unix(40000, 0)
	ck := &clock{t: t0}
	r.Now = ck.now
	refresh := func(at time.Duration) {
		ck.t = t0.Add(at)
		r.Refresh(context.Background())
	}
	check := func(at time.Duration, wantLo, wantHi float64) {
		t.Helper()
		ck.t = t0.Add(at)
		if lo, hi, ok := r.Bounds(); !ok || lo != wantLo || hi != wantHi {
			t.Fatalf("at %v: %v %v %v, want %v %v", at, lo, hi, ok, wantLo, wantHi)
		}
	}
	for s := 0; s <= 105; s += 15 {
		refresh(time.Duration(s) * time.Second)
		check(time.Duration(s)*time.Second, 0, 1)
	}
	check(2*time.Minute-time.Nanosecond, 0, 1)
	check(2*time.Minute, 0.25, 0.25)
	refresh(2 * time.Minute)
	check(2*time.Minute, 0.25, 0.25)
	// A gap of MaxAge (1 min) exactly: the same run.
	refresh(3 * time.Minute)
	check(3*time.Minute, 0.25, 0.25)
	// A gap past MaxAge: warming again from 241 s until 361 s.
	refresh(4*time.Minute + time.Second)
	check(4*time.Minute+time.Second, 0, 1)
	for s := 255; s <= 360; s += 15 {
		refresh(time.Duration(s) * time.Second)
	}
	check(361*time.Second-time.Nanosecond, 0, 1)
	check(361*time.Second, 0.25, 0.25)

	// With a MaxAge past DecreaseHold a gap of 121 s keeps the reading current, but the readings a
	// change in the gap would need are forgotten: warming again. A gap of 2 min exactly does not.
	r2 := NewRate(func(context.Context) (bool, string, error) { return true, "0.5", nil },
		func(k string) float64 { v, _ := strconv.ParseFloat(k, 64); return v })
	ck2 := &clock{t: t0}
	r2.Now, r2.MaxAge = ck2.now, 10*time.Minute
	at := func(d time.Duration) {
		ck2.t = t0.Add(d)
	}
	r2.Refresh(context.Background())
	at(2 * time.Minute)
	r2.Refresh(context.Background())
	if lo, hi, ok := r2.Bounds(); !ok || lo != 0.5 || hi != 0.5 {
		t.Fatalf("after a 2 min gap: %v %v %v, want 0.5 0.5", lo, hi, ok)
	}
	at(4*time.Minute + time.Second)
	r2.Refresh(context.Background())
	if lo, hi, ok := r2.Bounds(); !ok || lo != 0 || hi != 1 {
		t.Fatalf("after a 121 s gap: %v %v %v, want 0 1", lo, hi, ok)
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
	// Read twice within the warm-up: a reading, the band every rate.
	if lo, hi, ok := r.Bounds(); !ok || lo != 0 || hi != 1 {
		t.Fatalf("%v %v %v", lo, hi, ok)
	}
	if n := len(r.readings); n != 2 || r.readings[1].value != 0.1 {
		t.Fatalf("readings %+v", r.readings)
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
		if lo, hi, ok := r.Bounds(); ok || errs != 1 {
			t.Fatalf("%q: a first-read 404 gave %v %v %v (errors %d)", body, lo, hi, ok, errs)
		}
		status, answer = 200, `{"match":true,"variantKey":"0.4"}`
		r.Refresh(context.Background())
		status, answer = 404, body
		ck.t = ck.t.Add(30 * time.Second)
		r.Refresh(context.Background())
		ck.t = ck.t.Add(30 * time.Second)
		r.Refresh(context.Background())
		if _, _, ok := r.Bounds(); !ok || len(r.readings) != 1 || r.readings[0].value != 0.4 {
			t.Fatalf("%q: the 0.4 within MaxAge: %v %+v", body, ok, r.readings)
		}
		ck.t = ck.t.Add(time.Nanosecond)
		if lo, hi, ok := r.Bounds(); ok {
			t.Fatalf("%q: 404s kept a reading current past MaxAge: %v %v", body, lo, hi)
		}
		srv.Close()
	}
}

// warm refreshes r every 15 s from t0-Warmup to t0-15s (its clock ck), so the run is Warmup old at
// t0: from t0 on Bounds is the readings' own band.
func warm(r *Rate, ck *clock, t0 time.Time) {
	for at := t0.Add(-Warmup); at.Before(t0); at = at.Add(15 * time.Second) {
		ck.t = at
		r.Refresh(context.Background())
	}
}

// hi is the highest reading of the last DecreaseHold (2 min): a decrease 0.1 -> 0, refreshed every
// 15 s, still reads 0.1 until the 0.1 is exactly 2 min old and 0 just after; an increase 0 -> 0.1
// reads 0.1 at once. (Past the warm-up: the 0.1 was read for Warmup before t0.)
func TestRateDecreaseHold(t *testing.T) {
	key := "0.1"
	r := NewRate(func(context.Context) (bool, string, error) { return true, key, nil },
		func(k string) float64 { v, _ := strconv.ParseFloat(k, 64); return v })
	t0 := time.Unix(10000, 0)
	ck := &clock{t: t0}
	r.Now = ck.now
	warm(r, ck, t0)
	hi := func() (float64, bool) { _, h, ok := r.Bounds(); return h, ok }
	ck.t = t0
	r.Refresh(context.Background())
	if v, ok := hi(); !ok || v != 0.1 {
		t.Fatalf("start: %v %v", v, ok)
	}
	key = "0"
	for s := 15; s <= 120; s += 15 {
		ck.t = t0.Add(time.Duration(s) * time.Second)
		r.Refresh(context.Background())
		if v, ok := hi(); !ok || v != 0.1 {
			t.Fatalf("%d s after the 0.1: %v %v, want 0.1", s, v, ok)
		}
	}
	ck.t = t0.Add(2*time.Minute + time.Nanosecond)
	if v, ok := hi(); !ok || v != 0 {
		t.Fatalf("past the hold: %v %v, want 0", v, ok)
	}
	ck.t = t0.Add(135 * time.Second)
	r.Refresh(context.Background())
	if v, ok := hi(); !ok || v != 0 {
		t.Fatalf("decreased: %v %v, want 0", v, ok)
	}
	// 15 s … 135 s: the 0.1 read at 0 s is 135 s old and forgotten.
	if n := len(r.readings); n != 9 {
		t.Fatalf("%d readings kept, want the 9 of the last 2 min", n)
	}
	key = "0.1"
	ck.t = t0.Add(150 * time.Second)
	r.Refresh(context.Background())
	if v, ok := hi(); !ok || v != 0.1 {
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
	if lo, hi, ok := r.Bounds(); !ok || lo != 0.2 || hi != 0.2 {
		t.Fatalf("%v %v %v, want 0.2 0.2", lo, hi, ok)
	}
}

// Bounds spans the readings it weighs (past the warm-up): equal while the dial is still, the old and
// the new value for DecreaseHold after a change either way, and no reading before the first success
// or past MaxAge.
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
	warm(r, ck, t0)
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
	}
	refresh(0, "0.25")
	check(0, 0.25, 0.25)
	// An increase: the old reading stays the floor for DecreaseHold.
	refresh(15*time.Second, "0.75")
	check(15*time.Second, 0.25, 0.75)
	// Readings keep arriving (a gap longer than DecreaseHold would start a new warm-up run).
	refresh(75*time.Second, "0.75")
	check(2*time.Minute, 0.25, 0.75)
	check(2*time.Minute+time.Nanosecond, 0.75, 0.75)
	// A decrease: the old reading stays the ceiling.
	refresh(135*time.Second, "0.75")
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
