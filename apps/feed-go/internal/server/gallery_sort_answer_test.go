package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The gallery's unmapped-sort refusal is written as the app's tRPC 400 with the switch on, and handed
// back with it off.
func TestServeHTTPGallerySortAnswer(t *testing.T) {
	refused := nodeanswer.Wrap(fallback.New("feed-sort:Random"), nodeanswer.Answer{Kind: nodeanswer.GallerySort,
		Status: http.StatusBadRequest, TRPCCode: "BAD_REQUEST", TRPCMessage: `Sort "Random" is not supported`})
	for _, on := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		fb := &proxyRecorder{}
		s := serveServer(reg, func(context.Context, *http.Request) (*computed, error) { return nil, refused }, fb)
		s.Deps = &feed.Deps{Config: feed.Config{Gallery: feed.GalleryPorts{UnmappedSorts: on}}}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, publicRequest())
		if !on {
			if fb.calls != 1 {
				t.Fatalf("off: code %d proxied %d, want handed back", w.Code, fb.calls)
			}
			continue
		}
		body := w.Body.String()
		if w.Code != http.StatusBadRequest || fb.calls != 0 || !strings.Contains(body, `Sort \"Random\" is not supported`) || !strings.Contains(body, `"BAD_REQUEST"`) {
			t.Fatalf("on: code %d proxied %d body %s; want the 400 BAD_REQUEST envelope with the app's message", w.Code, fb.calls, body)
		}
	}
}
