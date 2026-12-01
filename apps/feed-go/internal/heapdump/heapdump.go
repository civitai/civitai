// Package heapdump takes one heap profile when the live heap crosses a threshold (FEED_GO_HEAP_DUMP,
// default off; DESIGN.md §10.2). A transient live-heap spike lasts about a minute and a profile
// pulled by hand afterwards shows the baseline; this captures the profile while the spike is the
// most recent garbage collection, so the stacks that held the memory are in it.
//
// A Dumper samples `/gc/heap/live:bytes` (runtime/metrics: the live heap the last completed GC
// marked, the series go_gc_heap_live_bytes exports; reading it does not stop the world) every
// Interval. When the sample is above Threshold and no dump was taken in the last MinGap, it writes
// the heap profile (pprof "heap", gzipped proto) and the goroutine profile (debug=0, gzipped proto),
// keeps them in memory as the latest dump (Handler serves it on the internal listener), and emits
// one log line (Log) carrying the heap profile in base64 when it fits LogPayloadMax.
//
// The heap profile's in-use figures are as of a recent completed GC (runtime/pprof: up to two
// cycles old), which is why the sampling interval is short and no GC is forced before the capture:
// forcing one would record the heap after the spike's request ended.
package heapdump

import (
	"bytes"
	"context"
	"encoding/base64"
	"log/slog"
	"net/http"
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

// Defaults: the sampling interval, the minimum gap between two dumps, and the largest base64
// payload a log line carries (common log pipelines cut a line near 256 KiB; this leaves headroom
// for the line's other fields).
const (
	DefaultInterval      = time.Second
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
	// MinGap of the last dump (not once per sample); error, a profile that could not be written.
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
	At        time.Time
	LiveBytes uint64
	Heap      []byte // pprof heap profile, gzipped proto
	Goroutine []byte // pprof goroutine profile (debug=0), gzipped proto; nil if it failed
}

// Dumper watches the live heap. Construct with New; Check is the one step Run repeats, exported so
// tests drive it with an injected clock and heap reader.
type Dumper struct {
	Threshold     uint64 // bytes
	Interval      time.Duration
	MinGap        time.Duration
	LogPayloadMax int // bytes of base64; a larger payload is left to the endpoint

	Now      func() time.Time
	LiveHeap func() uint64
	// Capture writes the named profile (gzipped proto) to w; pprof.Lookup in production.
	Capture func(name string, w *bytes.Buffer) error

	Log     *slog.Logger
	Metrics *Metrics

	// Run's goroutine alone writes these; Handler reads last under mu.
	mu     sync.Mutex
	last   *Dump
	lastAt time.Time // the last dump attempt (taken or error); zero: none
	above  bool      // the previous sample was above Threshold
}

// New is a Dumper with the production clock, heap reader and profiles, and the defaults.
func New(thresholdBytes uint64, log *slog.Logger, m *Metrics) *Dumper {
	return &Dumper{
		Threshold:     thresholdBytes,
		Interval:      DefaultInterval,
		MinGap:        DefaultMinGap,
		LogPayloadMax: DefaultLogPayloadMax,
		Now:           time.Now,
		LiveHeap:      ReadLiveHeap,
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

const liveHeapMetric = "/gc/heap/live:bytes"

// ReadLiveHeap is runtime/metrics' `/gc/heap/live:bytes` (0 if this runtime does not export it).
func ReadLiveHeap() uint64 {
	s := []metrics.Sample{{Name: liveHeapMetric}}
	metrics.Read(s)
	if s[0].Value.Kind() != metrics.KindUint64 {
		return 0
	}
	return s[0].Value.Uint64()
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

// Run calls Check every Interval until ctx ends.
func (d *Dumper) Run(ctx context.Context) {
	t := time.NewTicker(d.Interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			d.Check()
		}
	}
}

// Check samples the live heap once and dumps when it is above Threshold and the last attempt is at
// least MinGap old. It reports whether it took a dump. An attempt that fails also starts the gap,
// so a broken capture is not retried every Interval.
func (d *Dumper) Check() bool {
	live := d.LiveHeap()
	if live <= d.Threshold {
		d.above = false
		return false
	}
	crossing := !d.above
	d.above = true
	now := d.Now()
	if !d.lastAt.IsZero() && now.Sub(d.lastAt) < d.MinGap {
		if crossing {
			d.Metrics.Dumps.WithLabelValues(ResultSkippedRateLimited).Inc()
		}
		return false
	}
	d.lastAt = now
	var heap, gr bytes.Buffer
	if err := d.Capture("heap", &heap); err != nil {
		d.Metrics.Dumps.WithLabelValues(ResultError).Inc()
		d.Log.Error("heap dump failed", "live_heap_bytes", live, "threshold_bytes", d.Threshold, "err", err)
		return false
	}
	dump := &Dump{At: now, LiveBytes: live, Heap: heap.Bytes()}
	if err := d.Capture("goroutine", &gr); err == nil {
		dump.Goroutine = gr.Bytes()
	}
	d.mu.Lock()
	d.last = dump
	d.mu.Unlock()
	d.Metrics.Dumps.WithLabelValues(ResultTaken).Inc()
	d.Metrics.LastLiveBytes.Set(float64(live))
	d.logDump(dump)
	return true
}

// logDump is the one line a dump emits: when, how big the heap was, the threshold, the profiles'
// sizes, and the heap profile in base64 when that fits LogPayloadMax (else where to fetch it).
func (d *Dumper) logDump(dump *Dump) {
	attrs := []any{
		"at", dump.At.UTC().Format(time.RFC3339Nano),
		"live_heap_bytes", dump.LiveBytes,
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
		var body []byte
		if dump != nil {
			body = dump.Heap
			if r.URL.Path == GoroutinePath {
				body = dump.Goroutine
			}
		}
		if body == nil {
			http.Error(w, "no heap dump taken yet", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Heap-Dump-At", dump.At.UTC().Format(time.RFC3339Nano))
		w.Header().Set("X-Heap-Dump-Live-Bytes", strconv.FormatUint(dump.LiveBytes, 10))
		_, _ = w.Write(body)
	})
}
