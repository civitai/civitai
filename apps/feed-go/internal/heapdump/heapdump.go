// Package heapdump takes one heap profile when the live heap crosses a threshold (FEED_GO_HEAP_DUMP,
// default off; DESIGN.md §10.2). A transient live-heap spike lasts about a minute and a profile
// pulled by hand afterwards shows the baseline; this captures the profile of the GC cycle that
// marked the spike, so the stacks that held the memory are in it.
//
// A Dumper samples `/gc/heap/live:bytes` (runtime/metrics: the live heap the last completed GC
// marked, the series go_gc_heap_live_bytes exports) and `/gc/cycles/total:gc-cycles` every
// Interval; reading them does not stop the world. When the live heap is above Threshold and no dump
// was triggered in the last MinGap, the dump is armed on that GC cycle. The heap profile is
// published one cycle behind that metric (the runtime flushes cycle N's profile at cycle N+1's mark
// termination; measured on go1.26: a capture on the triggering sample held the heap from BEFORE the
// spike, one taken after the next cycle held exactly the triggering live heap), so while armed the
// Dumper polls every PendingPoll and captures as soon as the cycle count moves on. If no GC
// completes within PendingMax it forces one (runtime.GC publishes at once), so an idle process still
// gets its profile, of the heap at that moment. It then writes the heap profile (pprof "heap",
// gzipped proto) and the goroutine profile (debug=0, gzipped proto), keeps them in memory as the
// latest dump (Handler serves it on the internal listener), and emits one log line (Log) carrying
// the heap profile in base64 when it fits LogPayloadMax.
package heapdump

import (
	"bytes"
	"context"
	"encoding/base64"
	"log/slog"
	"net/http"
	"runtime"
	"runtime/metrics"
	"runtime/pprof"
	"strconv"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

// Paths on the internal listener: the latest dump's heap profile and its goroutine profile. Both
// answer 404 until a dump was taken.
const (
	Path          = "/debug/heapdump/latest"
	GoroutinePath = "/debug/heapdump/latest/goroutine"
)

// Defaults: the sampling interval, the poll interval and the longest wait while a dump is armed,
// the minimum gap between two dumps, and the largest base64 payload a log line carries (common log
// pipelines cut a line near 256 KiB; this leaves headroom for the line's other fields).
const (
	DefaultInterval      = time.Second
	DefaultPendingPoll   = 10 * time.Millisecond
	DefaultPendingMax    = time.Minute
	DefaultMinGap        = time.Hour
	DefaultLogPayloadMax = 192 << 10
)

// The Results label values of feed_go_heap_dumps_total.
const (
	ResultTaken              = "taken"
	ResultSkippedRateLimited = "skipped_rate_limited"
	ResultError              = "error"
)

// Metrics are the dumper's series. NewMetrics registers them only when the switch is on, so an off
// pod exports none.
type Metrics struct {
	// Dumps counts by result: taken; skipped_rate_limited, once per crossing of the threshold inside
	// MinGap of the last trigger (not once per sample); error, a heap profile that could not be
	// written.
	Dumps *prometheus.CounterVec
	// LastLiveBytes is the live heap the last taken dump was triggered at (0 before the first).
	LastLiveBytes prometheus.Gauge
}

// NewMetrics registers the series on reg, every result label pre-initialised at 0.
func NewMetrics(reg prometheus.Registerer) *Metrics {
	m := &Metrics{
		Dumps: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_heap_dumps_total",
			Help: "Heap-threshold profile dumps (FEED_GO_HEAP_DUMP) by result: taken, skipped_rate_limited (a threshold crossing inside the minimum gap), error.",
		}, []string{"result"}),
		LastLiveBytes: prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "feed_go_heap_dump_last_live_bytes",
			Help: "Live heap (bytes, /gc/heap/live) the last taken heap-threshold dump was triggered at; 0 before the first.",
		}),
	}
	reg.MustRegister(m.Dumps, m.LastLiveBytes)
	for _, r := range []string{ResultTaken, ResultSkippedRateLimited, ResultError} {
		m.Dumps.WithLabelValues(r)
	}
	return m
}

// Dump is one capture.
type Dump struct {
	At        time.Time // when the live heap was read above the threshold (the trigger)
	LiveBytes uint64    // that live heap
	GCCycle   uint64    // the GC cycle that marked it
	// CycleLag is how many GC cycles completed after GCCycle before the one whose flush the capture
	// read: 0, the profile is GCCycle's own heap; more, a later (possibly post-spike) heap.
	CycleLag  uint64
	ForcedGC  bool   // no GC completed within PendingMax: one was forced, the profile is that moment's heap
	Heap      []byte // pprof heap profile, gzipped proto
	Goroutine []byte // pprof goroutine profile (debug=0), gzipped proto; nil if it failed
}

// Dumper watches the live heap. Construct with New; Check is the one step Run repeats, exported so
// tests drive it with an injected clock and heap reader.
type Dumper struct {
	Threshold     uint64 // bytes
	Interval      time.Duration
	PendingPoll   time.Duration // Run's interval while a dump is armed
	PendingMax    time.Duration // the longest an armed dump waits for a GC before forcing one
	MinGap        time.Duration
	LogPayloadMax int // bytes of base64; a larger payload is left to the endpoint

	Now func() time.Time
	// Sample reads the live heap and the completed GC cycle count (ReadHeap in production).
	Sample func() (live, cycles uint64)
	// ForceGC runs a GC that publishes the heap profile at once (runtime.GC in production).
	ForceGC func()
	// Capture writes the named profile (gzipped proto) to w; pprof.Lookup in production.
	Capture func(name string, w *bytes.Buffer) error

	Log     *slog.Logger
	Metrics *Metrics

	// Run's goroutine alone writes these; Handler reads last under mu.
	mu     sync.Mutex
	last   *Dump
	lastAt time.Time // the last trigger (armed; then taken or error); zero: none
	above  bool      // the previous sample was above Threshold
	armed  *Dump     // the trigger waiting for the next GC cycle; nil: none
}

// New is a Dumper with the production clock, heap reader and profiles, and the defaults.
func New(thresholdBytes uint64, log *slog.Logger, m *Metrics) *Dumper {
	return &Dumper{
		Threshold:     thresholdBytes,
		Interval:      DefaultInterval,
		PendingPoll:   DefaultPendingPoll,
		PendingMax:    DefaultPendingMax,
		MinGap:        DefaultMinGap,
		LogPayloadMax: DefaultLogPayloadMax,
		Now:           time.Now,
		Sample:        ReadHeap,
		ForceGC:       runtime.GC,
		Capture:       captureProfile,
		Log:           log,
		Metrics:       m,
	}
}

// Start is the switch: off, it returns nil and starts nothing (no goroutine, no series). On, it
// registers the metrics on reg, starts Run until ctx ends, and returns the Dumper.
func Start(ctx context.Context, on bool, thresholdBytes uint64, reg prometheus.Registerer, log *slog.Logger) *Dumper {
	if !on {
		return nil
	}
	d := New(thresholdBytes, log, NewMetrics(reg))
	go d.Run(ctx)
	return d
}

const (
	liveHeapMetric = "/gc/heap/live:bytes"
	gcCyclesMetric = "/gc/cycles/total:gc-cycles"
)

// ReadHeap is runtime/metrics' `/gc/heap/live:bytes` and `/gc/cycles/total:gc-cycles`, read together
// (each 0 if this runtime does not export it).
func ReadHeap() (live, cycles uint64) {
	s := []metrics.Sample{{Name: liveHeapMetric}, {Name: gcCyclesMetric}}
	metrics.Read(s)
	u := func(v metrics.Value) uint64 {
		if v.Kind() != metrics.KindUint64 {
			return 0
		}
		return v.Uint64()
	}
	return u(s[0].Value), u(s[1].Value)
}

// ReadLiveHeap is ReadHeap's live heap.
func ReadLiveHeap() uint64 {
	live, _ := ReadHeap()
	return live
}

func captureProfile(name string, w *bytes.Buffer) error {
	p := pprof.Lookup(name)
	if p == nil {
		return errNoProfile(name)
	}
	return p.WriteTo(w, 0)
}

type errNoProfile string

func (e errNoProfile) Error() string { return "no pprof profile " + strconv.Quote(string(e)) }

// Run calls Check every Interval (every PendingPoll while a dump is armed) until ctx ends.
func (d *Dumper) Run(ctx context.Context) {
	t := time.NewTimer(d.Interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			d.Check()
			next := d.Interval
			if d.Armed() {
				next = d.PendingPoll
			}
			t.Reset(next)
		}
	}
}

// Armed reports whether a dump is waiting for the next GC cycle. Run's goroutine only.
func (d *Dumper) Armed() bool { return d.armed != nil }

// Check samples once. Armed, it captures as soon as a GC cycle completed after the trigger's (or,
// after PendingMax with none, forces one and captures). Otherwise, when the live heap is above
// Threshold and the last trigger is at least MinGap old, it arms a dump on the current cycle; that
// trigger starts the gap whatever the capture's outcome, so a broken capture is not retried every
// Interval. It reports whether it took a dump.
func (d *Dumper) Check() bool {
	live, cycles := d.Sample()
	now := d.Now()
	took := false
	if a := d.armed; a != nil {
		forced := false
		if cycles <= a.GCCycle && now.Sub(a.At) >= d.PendingMax {
			d.ForceGC()
			_, cycles = d.Sample()
			forced = true
		}
		if cycles > a.GCCycle || forced {
			d.armed = nil
			a.ForcedGC = forced
			if cycles > a.GCCycle {
				a.CycleLag = cycles - a.GCCycle - 1
			}
			took = d.capture(a)
		}
	}
	if live <= d.Threshold {
		d.above = false
		return took
	}
	crossing := !d.above
	d.above = true
	if d.armed != nil || took {
		return took
	}
	if !d.lastAt.IsZero() && now.Sub(d.lastAt) < d.MinGap {
		if crossing {
			d.Metrics.Dumps.WithLabelValues(ResultSkippedRateLimited).Inc()
		}
		return false
	}
	d.lastAt = now
	d.armed = &Dump{At: now, LiveBytes: live, GCCycle: cycles}
	return false
}

// capture writes the profiles for the armed trigger a, publishes it as the latest dump, counts it
// and logs it. It reports whether the heap profile was written.
func (d *Dumper) capture(a *Dump) bool {
	var heap, gr bytes.Buffer
	if err := d.Capture("heap", &heap); err != nil {
		d.Metrics.Dumps.WithLabelValues(ResultError).Inc()
		d.Log.Error("heap dump failed", "live_heap_bytes", a.LiveBytes, "threshold_bytes", d.Threshold, "err", err)
		return false
	}
	a.Heap = heap.Bytes()
	if err := d.Capture("goroutine", &gr); err != nil {
		d.Log.Warn("heap dump: goroutine profile failed; the heap profile is kept", "err", err)
	} else {
		a.Goroutine = gr.Bytes()
	}
	d.mu.Lock()
	d.last = a
	d.mu.Unlock()
	d.Metrics.Dumps.WithLabelValues(ResultTaken).Inc()
	d.Metrics.LastLiveBytes.Set(float64(a.LiveBytes))
	d.logDump(a)
	return true
}

// logDump is the one line a dump emits: when, how big the heap was, the threshold, the profiles'
// sizes, and the heap profile in base64 when that fits LogPayloadMax (else where to fetch it).
func (d *Dumper) logDump(dump *Dump) {
	attrs := []any{
		"at", dump.At.UTC().Format(time.RFC3339Nano),
		"live_heap_bytes", dump.LiveBytes,
		"gc_cycle", dump.GCCycle,
		"profile_gc_cycle_lag", dump.CycleLag,
		"forced_gc", dump.ForcedGC,
		"threshold_bytes", d.Threshold,
		"heap_profile_bytes", len(dump.Heap),
		"goroutine_profile_bytes", len(dump.Goroutine),
		"endpoint", Path,
	}
	if base64.StdEncoding.EncodedLen(len(dump.Heap)) <= d.LogPayloadMax {
		attrs = append(attrs, "heap_profile_b64", base64.StdEncoding.EncodeToString(dump.Heap))
	} else {
		attrs = append(attrs, "heap_profile_b64_omitted", "over the log payload cap of "+strconv.Itoa(d.LogPayloadMax)+" bytes; fetch it from the endpoint")
	}
	d.Log.Warn("heap dump taken", attrs...)
}

// Latest is the last dump taken, nil before the first.
func (d *Dumper) Latest() *Dump {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.last
}

// Handler serves the latest dump: Path the heap profile, GoroutinePath the goroutine profile, each
// as application/octet-stream with the dump's time and live heap in headers; 404 before the first
// dump (or when the goroutine profile could not be written).
func (d *Dumper) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dump := d.Latest()
		if dump == nil {
			http.Error(w, "no heap dump taken yet", http.StatusNotFound)
			return
		}
		body := dump.Heap
		if r.URL.Path == GoroutinePath {
			if body = dump.Goroutine; body == nil {
				http.Error(w, "the latest heap dump has no goroutine profile (its capture failed)", http.StatusNotFound)
				return
			}
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Heap-Dump-At", dump.At.UTC().Format(time.RFC3339Nano))
		w.Header().Set("X-Heap-Dump-Live-Bytes", strconv.FormatUint(dump.LiveBytes, 10))
		_, _ = w.Write(body)
	})
}
