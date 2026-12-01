package heapdump

import (
	"bytes"
	"io"
	"log/slog"
	"runtime"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

var (
	lagKeep [][]byte
	lagSink []byte
)

// inUseNow is the in-use bytes of the heap profile the runtime has PUBLISHED right now (the data
// pprof.Lookup("heap") writes), unscaled: allocations of at least MemProfileRate bytes are always
// sampled, so the 1 MiB blocks below are counted at their size.
func inUseNow() uint64 {
	n, _ := runtime.MemProfile(nil, true)
	r := make([]runtime.MemProfileRecord, n+64)
	n, _ = runtime.MemProfile(r, true)
	var t int64
	for _, x := range r[:n] {
		t += x.InUseBytes()
	}
	return uint64(t)
}

// The profile a dump keeps must hold the live heap that triggered it. The heap profile is published
// one GC cycle behind /gc/heap/live:bytes (the runtime flushes a cycle's profile at the NEXT mark
// termination; only runtime.GC flushes at once), so a capture taken on the sample that first reads
// the spike shows the previous cycle's heap: about half of the trigger's while the heap is growing.
// Real runtime, no injection: retain 64 MiB, let ordinary garbage trigger the GCs (a forced one
// would publish at once and hide the lag), and read what the published profile held at the moment
// of the capture. The trigger can be a GC that ran partway through the retention (its live heap is
// then below the full spike), so the bar is the trigger's own live heap above the baseline.
func TestDumpHoldsTheSpikeThatTriggeredIt(t *testing.T) {
	prev := runtime.MemProfileRate
	runtime.MemProfileRate = 4096
	t.Cleanup(func() { runtime.MemProfileRate = prev; lagKeep, lagSink = nil, nil })

	runtime.GC() // a published baseline
	const spike = 64 << 20
	baseline := ReadLiveHeap()
	threshold := baseline + spike/2
	for range spike >> 20 {
		lagKeep = append(lagKeep, make([]byte, 1<<20))
	}

	d := New(threshold, slog.New(slog.NewTextHandler(io.Discard, nil)), NewMetrics(prometheus.NewRegistry()))
	var atCapture uint64
	d.Capture = func(name string, w *bytes.Buffer) error {
		if name == "heap" {
			atCapture = inUseNow()
		}
		return captureProfile(name, w)
	}
	took := false
	for i := 0; i < 20000 && !took; i++ {
		lagSink = make([]byte, 256<<10) // garbage: drives the ordinary GCs
		took = d.Check()
	}
	if !took {
		t.Fatal("no dump after the live heap crossed the threshold")
	}
	// 9/10: the raw in-use sum misses unsampled small objects; the lagged profile is far below it.
	live := d.Latest().LiveBytes
	if want := (live - baseline) / 10 * 9; atCapture < want {
		t.Fatalf("the dumped profile held %d MiB in use, want at least %d MiB: the triggering live heap %d MiB over the %d MiB baseline",
			atCapture>>20, want>>20, live>>20, baseline>>20)
	}
}
