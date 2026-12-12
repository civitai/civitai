package main

import (
	"log/slog"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/server"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// What run() hands the resolver for the API-key client signals: the cache cluster under its key
// prefix, the app's thresholds, and both counters (every series seeded at 0), only with
// FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL on, a threshold set, outside eval mode and with the wall clock,
// and a resolver that reads API keys; otherwise nothing.
func TestWireClientSignals(t *testing.T) {
	on := &config.Config{BearerAuth: true, RecordAPIKeyClientSignal: true, APIKeyClientAccountsThreshold: 4, APIKeyRejectedClientThreshold: 7,
		APIKeyClientAccountsWindow: 10 * time.Minute}
	noThreshold := &config.Config{BearerAuth: true, RecordAPIKeyClientSignal: true}
	evalOn := *on
	evalOn.Eval.Mode = true
	frozen := *on
	frozen.Eval.Now = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	cache := testkit.NewRedis()
	log := slog.New(slog.DiscardHandler)
	for _, c := range []struct {
		name string
		cfg  *config.Config
		r    *auth.Resolver
	}{
		{"switch off", &config.Config{BearerAuth: true, APIKeyClientAccountsThreshold: 4}, &auth.Resolver{APIKeys: &auth.APIKeys{}}},
		{"no threshold", noThreshold, &auth.Resolver{APIKeys: &auth.APIKeys{}}},
		{"eval mode", &evalOn, &auth.Resolver{APIKeys: &auth.APIKeys{}}},
		{"a frozen clock", &frozen, &auth.Resolver{APIKeys: &auth.APIKeys{}}},
		{"no API keys", on, &auth.Resolver{}},
	} {
		reg := prometheus.NewRegistry()
		if wireClientSignals(c.cfg, c.r, cache, "ns:", server.NewMetrics(reg), log) || c.r.ClientSignals != nil {
			t.Errorf("%s: wired, want nothing", c.name)
		}
		if got := lastUsedCounter(t, reg, "feed_go_api_key_client_signal_total", map[string]string{"result": "recorded"}); got != -1 {
			t.Errorf("%s: seeded (%v), want no series", c.name, got)
		}
	}

	reg := prometheus.NewRegistry()
	r := &auth.Resolver{APIKeys: &auth.APIKeys{}}
	if !wireClientSignals(on, r, cache, "ns:", server.NewMetrics(reg), log) || r.ClientSignals == nil {
		t.Fatal("on: not wired")
	}
	s := r.ClientSignals
	if s.Redis != cache || s.Prefix != "ns:" || s.AccountsThreshold != 4 || s.RejectedThreshold != 7 || s.AccountsWindow != 10*time.Minute ||
		s.Log != log || s.Observe == nil || s.Report == nil {
		t.Fatalf("on: %+v, want the cache cluster under ns:, thresholds 4 and 7, a 10m accounts window, the log and both counters", s)
	}
	for _, res := range auth.ClientSignalResults {
		if got := lastUsedCounter(t, reg, "feed_go_api_key_client_signal_total", map[string]string{"result": res}); got != 0 {
			t.Errorf("%s seeded %v, want 0", res, got)
		}
	}
	for _, sig := range auth.ClientSignalReports {
		if got := lastUsedCounter(t, reg, "feed_go_api_key_client_signal_reports_total", map[string]string{"signal": sig}); got != 0 {
			t.Errorf("%s seeded %v, want 0", sig, got)
		}
	}
	s.Observe(auth.ClientSignalRecorded)
	s.Report(auth.ClientSignalMultiAccount)
	if got := lastUsedCounter(t, reg, "feed_go_api_key_client_signal_total", map[string]string{"result": "recorded"}); got != 1 {
		t.Fatalf("recorded %v after one, want 1", got)
	}
	if got := lastUsedCounter(t, reg, "feed_go_api_key_client_signal_reports_total", map[string]string{"signal": "multi_account"}); got != 1 {
		t.Fatalf("multi_account %v after one, want 1", got)
	}
}
