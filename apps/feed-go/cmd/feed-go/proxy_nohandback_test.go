package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/server"
)

// The fallback proxy never forwards server.NoHandbackHeader to the Node app (a request carrying it is
// never handed back anyway; this pins the proxy on its own). Control: a header beside it passes.
func TestFallbackProxyDropsTheNoHandbackHeader(t *testing.T) {
	seen := make(chan http.Header, 1)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Clone()
		w.WriteHeader(http.StatusNoContent)
	}))
	defer backend.Close()
	target, err := url.Parse(backend.URL)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "http://green.example.test/api/v1/images?limit=2", nil)
	req.Header.Set(server.NoHandbackHeader, "1")
	req.Header.Set("X-Control", "kept")
	fallbackProxy(target, fallbackIdleTimeout, nil, nil).ServeHTTP(httptest.NewRecorder(), req)
	got := <-seen
	if v, ok := got[server.NoHandbackHeader]; ok {
		t.Fatalf("%s forwarded upstream: %q", server.NoHandbackHeader, v)
	}
	if got.Get("X-Control") != "kept" {
		t.Fatalf("control header not forwarded: %v", got)
	}
}

// Every request the fallback proxy hands back to the Node app carries the hand-back marker, so the
// app can tell a hand-back from a caller that reached it directly (its `via` label on
// image.getInfinite). The name is a wire contract with the app (FEED_GO_HANDED_BACK_HEADER in
// src/server/prom/trpc-procedure-via.ts), so it is a literal here. A client's own value is replaced.
func TestFallbackProxyMarksTheHandBack(t *testing.T) {
	seen := make(chan http.Header, 1)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Clone()
		w.WriteHeader(http.StatusNoContent)
	}))
	defer backend.Close()
	target, err := url.Parse(backend.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, inbound := range []string{"", "spoofed"} {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "http://green.example.test/api/trpc/image.getInfinite?input=%7B%7D", nil)
		if inbound != "" {
			req.Header.Set("X-Feed-Go-Handed-Back", inbound)
		}
		fallbackProxy(target, fallbackIdleTimeout, nil, nil).ServeHTTP(httptest.NewRecorder(), req)
		got := <-seen
		if v := got.Values("X-Feed-Go-Handed-Back"); len(v) != 1 || v[0] != "1" {
			t.Fatalf("inbound %q: X-Feed-Go-Handed-Back upstream = %q, want exactly [\"1\"]", inbound, v)
		}
	}
}
