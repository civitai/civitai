package heapdump

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
)

const mib = 1 << 20

// rig is a Dumper on an injected clock, heap reader and capture, logging JSON into logs.
type rig struct {
	d        *Dumper
	now      time.Time
	live     uint64
	captures int
	heapBody []byte
	failHeap bool
	logs     bytes.Buffer
}

func newRig(t *testing.T) *rig {
	t.Helper()
	r := &rig{now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC), heapBody: []byte("heap-profile-bytes")}
	d := New(250*mib, slog.New(slog.NewJSONHandler(&r.logs, nil)), NewMetrics(prometheus.NewRegistry()))
	d.Now = func() time.Time { return r.now }
	d.LiveHeap = func() uint64 { return r.live }
	d.Capture = func(name string, w *bytes.Buffer) error {
		r.captures++
		switch name {
		case "heap":
			if r.failHeap {
				return errors.New("boom")
			}
			w.Write(r.heapBody)
		case "goroutine":
			w.WriteString("goroutine-profile-bytes")
		}
		return nil
	}
	r.d = d
	return r
}

func (r *rig) count(result string) float64 {
	return testutil.ToFloat64(r.d.Metrics.Dumps.WithLabelValues(result))
}

func (r *rig) assertCounts(t *testing.T, taken, skipped, errs float64) {
	t.Helper()
	if got := [3]float64{r.count(ResultTaken), r.count(ResultSkippedRateLimited), r.count(ResultError)}; got != [3]float64{taken, skipped, errs} {
		t.Fatalf("taken/skipped_rate_limited/error = %v, want %v", got, [3]float64{taken, skipped, errs})
	}
}

func TestDefaults(t *testing.T) {
	d := New(1, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	if d.Interval != time.Second || d.MinGap != time.Hour || d.LogPayloadMax != 196608 || d.Threshold != 1 {
		t.Fatalf("defaults: interval %v, gap %v, payload cap %d, threshold %d", d.Interval, d.MinGap, d.LogPayloadMax, d.Threshold)
	}
}

func TestBelowOrAtThresholdNoDump(t *testing.T) {
	r := newRig(t)
	for _, live := range []uint64{0, 40 * mib, 250 * mib} { // 250 MiB is the threshold itself: not above
		r.live = live
		if r.d.Check() {
			t.Fatalf("live %d: dumped at or below the threshold", live)
		}
	}
	if r.captures != 0 || r.d.Latest() != nil || r.logs.Len() != 0 {
		t.Fatalf("captures %d, latest %v, logs %q: want none", r.captures, r.d.Latest(), r.logs.String())
	}
	r.assertCounts(t, 0, 0, 0)
}

func TestCrossedDumpsOnce(t *testing.T) {
	r := newRig(t)
	r.live = 250*mib + 1
	if !r.d.Check() {
		t.Fatal("above the threshold: no dump")
	}
	r.assertCounts(t, 1, 0, 0)
	got := r.d.Latest()
	if got == nil || string(got.Heap) != "heap-profile-bytes" || string(got.Goroutine) != "goroutine-profile-bytes" ||
		!got.At.Equal(r.now) || got.LiveBytes != 250*mib+1 {
		t.Fatalf("latest dump %+v", got)
	}
	if g := testutil.ToFloat64(r.d.Metrics.LastLiveBytes); g != 250*mib+1 {
		t.Fatalf("last live gauge %v, want %d", g, 250*mib+1)
	}
	if n := strings.Count(r.logs.String(), "\n"); n != 1 {
		t.Fatalf("%d log lines, want 1: %s", n, r.logs.String())
	}
}

func TestRateLimitedWithinGapThenDumpsAfter(t *testing.T) {
	r := newRig(t)
	first := r.now
	r.live = 300 * mib
	r.d.Check()
	// Still above on the next samples: no new dump, and no skip counted (it is the same crossing).
	r.now = first.Add(time.Minute)
	if r.d.Check() {
		t.Fatal("dumped twice inside one crossing")
	}
	r.assertCounts(t, 1, 0, 0)
	// Falls back, crosses again just inside the hour: skipped, counted once for the crossing.
	r.live = 50 * mib
	r.d.Check()
	r.live = 320 * mib
	r.now = first.Add(time.Hour - time.Second)
	if r.d.Check() {
		t.Fatal("dumped inside the minimum gap")
	}
	r.now = first.Add(time.Hour - time.Millisecond)
	r.d.Check()
	r.assertCounts(t, 1, 1, 0)
	if r.captures != 2 { // heap + goroutine of the first dump only
		t.Fatalf("captures %d, want 2", r.captures)
	}
	// An hour after the first dump: a second one, replacing the latest.
	r.now = first.Add(time.Hour)
	r.heapBody = []byte("second-heap")
	if !r.d.Check() {
		t.Fatal("no dump an hour after the first")
	}
	r.assertCounts(t, 2, 1, 0)
	if got := r.d.Latest(); string(got.Heap) != "second-heap" || got.LiveBytes != 320*mib {
		t.Fatalf("latest after the second dump: %+v", got)
	}
}

func TestSustainedAboveDumpsAgainAfterGap(t *testing.T) {
	r := newRig(t)
	first := r.now
	r.live = 400 * mib
	r.d.Check()
	r.now = first.Add(30 * time.Minute)
	r.d.Check()
	r.now = first.Add(61 * time.Minute)
	if !r.d.Check() {
		t.Fatal("a heap that stays above for over an hour gets no second dump")
	}
	r.assertCounts(t, 2, 0, 0)
}

func TestCaptureErrorCountedAndNotRetriedInsideGap(t *testing.T) {
	r := newRig(t)
	r.failHeap = true
	r.live = 300 * mib
	if r.d.Check() {
		t.Fatal("a failed capture reported a dump")
	}
	r.assertCounts(t, 0, 0, 1)
	if r.d.Latest() != nil {
		t.Fatal("a failed capture left a latest dump")
	}
	r.now = r.now.Add(time.Minute)
	r.d.Check()
	if r.captures != 1 {
		t.Fatalf("captures %d: a failed capture was retried inside the gap", r.captures)
	}
}

func logLine(t *testing.T, r *rig) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(r.logs.Bytes(), &m); err != nil {
		t.Fatalf("log line %q: %v", r.logs.String(), err)
	}
	return m
}

func TestLogLineCarriesPayloadUnderCap(t *testing.T) {
	r := newRig(t)
	r.heapBody = bytes.Repeat([]byte{0xab}, 30) // base64: 40 bytes
	r.d.LogPayloadMax = 40                      // exactly fits
	r.live = 300 * mib
	r.d.Check()
	m := logLine(t, r)
	b, err := base64.StdEncoding.DecodeString(m["heap_profile_b64"].(string))
	if err != nil || !bytes.Equal(b, r.heapBody) {
		t.Fatalf("payload %v (%v), want the heap profile", m["heap_profile_b64"], err)
	}
	if m["msg"] != "heap dump taken" || m["live_heap_bytes"] != float64(300*mib) || m["threshold_bytes"] != float64(250*mib) ||
		m["heap_profile_bytes"] != float64(30) || m["at"] != "2026-01-02T03:04:05Z" || m["endpoint"] != "/debug/heapdump/latest" {
		t.Fatalf("log line fields: %v", m)
	}
}

func TestLogLineOmitsPayloadOverCap(t *testing.T) {
	r := newRig(t)
	r.heapBody = bytes.Repeat([]byte{0xab}, 30) // base64: 40 bytes
	r.d.LogPayloadMax = 39
	r.live = 300 * mib
	r.d.Check()
	m := logLine(t, r)
	if _, ok := m["heap_profile_b64"]; ok {
		t.Fatalf("payload over the cap was logged: %v", m)
	}
	if _, ok := m["heap_profile_b64_omitted"]; !ok || m["heap_profile_bytes"] != float64(30) {
		t.Fatalf("over the cap: want the omission note and the size: %v", m)
	}
	// The real cap bounds the whole line: a profile far over it leaves a short line.
	r2 := newRig(t)
	r2.heapBody = bytes.Repeat([]byte{1}, 1<<20)
	r2.live = 300 * mib
	r2.d.Check()
	if n := r2.logs.Len(); n > 2048 {
		t.Fatalf("a 1 MiB profile over the default cap made a %d-byte log line", n)
	}
}

func TestHandler(t *testing.T) {
	r := newRig(t)
	h := r.d.Handler()
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodGet, path, nil))
		return w
	}
	for _, p := range []string{Path, GoroutinePath} {
		if w := get(p); w.Code != http.StatusNotFound {
			t.Fatalf("%s before any dump: %d, want 404", p, w.Code)
		}
	}
	r.live = 300 * mib
	r.d.Check()
	w := get(Path)
	if w.Code != http.StatusOK || w.Body.String() != "heap-profile-bytes" ||
		w.Header().Get("X-Heap-Dump-Live-Bytes") != "314572800" || w.Header().Get("X-Heap-Dump-At") != "2026-01-02T03:04:05Z" {
		t.Fatalf("%s: %d %q %v", Path, w.Code, w.Body.String(), w.Header())
	}
	if w := get(GoroutinePath); w.Code != http.StatusOK || w.Body.String() != "goroutine-profile-bytes" {
		t.Fatalf("%s: %d %q", GoroutinePath, w.Code, w.Body.String())
	}
}

func TestStartOffStartsNothing(t *testing.T) {
	reg := prometheus.NewRegistry()
	if d := Start(context.Background(), false, 1, reg, slog.New(slog.NewTextHandler(io.Discard, nil))); d != nil {
		t.Fatal("switch off returned a dumper")
	}
	if mfs, err := reg.Gather(); err != nil || len(mfs) != 0 {
		t.Fatalf("switch off registered %d families (%v)", len(mfs), err)
	}
}

func TestStartOnPreinitialisesSeries(t *testing.T) {
	reg := prometheus.NewRegistry()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// A threshold no heap reaches: the goroutine runs but never dumps.
	d := Start(ctx, true, 1<<62, reg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if d == nil {
		t.Fatal("switch on returned no dumper")
	}
	if n := testutil.CollectAndCount(d.Metrics.Dumps, "feed_go_heap_dumps_total"); n != 3 {
		t.Fatalf("feed_go_heap_dumps_total: %d series, want 3 pre-initialised", n)
	}
	if n := testutil.CollectAndCount(d.Metrics.LastLiveBytes, "feed_go_heap_dump_last_live_bytes"); n != 1 {
		t.Fatalf("feed_go_heap_dump_last_live_bytes: %d series, want 1", n)
	}
}

// The production reader and capture: a live heap is read, and the profiles are gzipped protos.
func TestProductionReaderAndCapture(t *testing.T) {
	runtime.GC() // the series is 0 until a GC completes
	if ReadLiveHeap() == 0 {
		t.Fatal("ReadLiveHeap read 0: /gc/heap/live:bytes not read")
	}
	d := New(0, slog.New(slog.NewTextHandler(io.Discard, nil)), NewMetrics(prometheus.NewRegistry()))
	if !d.Check() {
		t.Fatal("threshold 0: no dump")
	}
	got := d.Latest()
	for name, b := range map[string][]byte{"heap": got.Heap, "goroutine": got.Goroutine} {
		if len(b) < 2 || b[0] != 0x1f || b[1] != 0x8b {
			t.Fatalf("%s profile is not gzip (%d bytes)", name, len(b))
		}
	}
	var buf bytes.Buffer
	if err := captureProfile("no-such-profile", &buf); err == nil {
		t.Fatal("an unknown profile captured")
	}
}
