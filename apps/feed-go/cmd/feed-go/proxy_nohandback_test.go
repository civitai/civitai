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
