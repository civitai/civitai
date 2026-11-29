package main

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
)

// The lean passthrough follows the Node app's `site-search-passthrough` flag, read from Flipt under the
// Node app's key. Without FEED_GO_SEARCH_LEAN_PASSTHROUGH (default off), or without FLIPT_URL, nothing
// is read and there is no switch: every answer is checked in full.
func TestSearchPassthroughSwitch(t *testing.T) {
	fsrv, setFlag, asked := fliptServer(t)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	cfg := loadConfig(t, map[string]string{"FLIPT_URL": fsrv.URL, "FLIPT_FETCHER_SECRET": "flipt-tok"})
	if sw, err := searchPassthroughSwitch(ctx, cfg, config.SiteSearch{}, log); sw != nil || err != nil {
		t.Fatalf("switch off: %v, %v; want none", sw, err)
	}
	noFlipt := loadConfig(t, map[string]string{"FLIPT_URL": "", "FLIPT_FETCHER_SECRET": "flipt-tok"})
	if sw, err := searchPassthroughSwitch(ctx, noFlipt, config.SiteSearch{LeanPassthrough: true}, log); sw != nil || err != nil {
		t.Fatalf("no FLIPT_URL: %v, %v; want none", sw, err)
	}
	if n := len(asked()); n != 0 {
		t.Fatalf("Flipt asked %d times, want none", n)
	}

	sw, err := searchPassthroughSwitch(ctx, cfg, config.SiteSearch{LeanPassthrough: true}, log)
	if sw == nil || err != nil {
		t.Fatalf("switch %v, %v; want one", sw, err)
	}
	for _, v := range []bool{true, false, true} {
		setFlag(v)
		sw.Refresh(ctx)
		if got := sw.On(); got != v {
			t.Fatalf("flag %v: On %v", v, got)
		}
	}
	if got := asked(); len(got) == 0 || got[len(got)-1] != "/evaluate/v1/boolean site-search-passthrough global civitai-app Bearer flipt-tok" {
		t.Fatalf("Flipt asked %v, want the flag site-search-passthrough for the global entity", got)
	}
}
