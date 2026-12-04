package server

import (
	"net/http"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/heapdump"
)

// The heap-threshold dump (FEED_GO_HEAP_DUMP) is mounted on the internal listener only when
// Server.HeapDump is set, and never on the public one, whatever routes that mounts.
func TestHeapDumpOnlyOnInternalMuxWhenSet(t *testing.T) {
	heapPaths := []string{heapdump.Path, heapdump.GoroutinePath}
	off := InternalMux(muxServer(), okHandler(), true)
	for _, p := range heapPaths {
		if code := statusOf(off, p); code != http.StatusNotFound {
			t.Errorf("internal %s with the dump off: %d, want 404", p, code)
		}
	}
	teapot := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	for _, eval := range []bool{false, true} {
		s := muxServer()
		s.HeapDump = teapot
		s.EvalMode = eval // eval mode mounts every public route
		internal := InternalMux(s, okHandler(), false)
		for _, p := range heapPaths {
			if code := statusOf(internal, p); code != http.StatusTeapot {
				t.Errorf("eval=%v internal %s with the dump on: %d, want the dump handler's 418", eval, p, code)
			}
		}
		public := PublicMux(s)
		for _, p := range heapPaths {
			if code := statusOf(public, p); code != http.StatusNotFound {
				t.Errorf("eval=%v public %s with the dump on: %d, want 404", eval, p, code)
			}
		}
	}
}
