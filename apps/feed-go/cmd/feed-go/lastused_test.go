package main

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/server"
)

type nopWriter struct{}

func (nopWriter) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

// What run() hands the key resolver for the lastUsedAt write: the writer and its counter (each result
// seeded at 0) only with FEED_GO_BEARER_LAST_USED_WRITE on, outside eval mode, and with both a resolver
// and a writer; otherwise nothing, so a due write falls back. Fails if the switch or eval mode is
// ignored, or the counter is not wired or seeded.
func TestWireLastUsed(t *testing.T) {
	on := &config.Config{BearerAuth: true, BearerLastUsedWrite: true}
	evalOn := &config.Config{BearerAuth: true, BearerLastUsedWrite: true}
	evalOn.Eval.Mode = true
	frozen := &config.Config{BearerAuth: true, BearerLastUsedWrite: true}
	frozen.Eval.Now = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		name string
		cfg  *config.Config
		k    *auth.APIKeys
		w    auth.Execer
	}{
		{"switch off", &config.Config{BearerAuth: true}, &auth.APIKeys{}, nopWriter{}},
		{"eval mode", evalOn, &auth.APIKeys{}, nopWriter{}},
		{"a frozen clock", frozen, &auth.APIKeys{}, nopWriter{}},
		{"no resolver", on, nil, nopWriter{}},
		{"no writer", on, &auth.APIKeys{}, nil},
	} {
		reg := prometheus.NewRegistry()
		if wireLastUsed(c.cfg, c.k, c.w, server.NewMetrics(reg)) || (c.k != nil && (c.k.LastUsed != nil || c.k.OnLastUsed != nil)) {
			t.Errorf("%s: wired, want nothing", c.name)
		}
		if got := lastUsedCounter(t, reg, "feed_go_bearer_last_used_total", map[string]string{"result": "written"}); got != -1 {
			t.Errorf("%s: seeded (%v), want no series", c.name, got)
		}
	}
	if lastUsedOn(evalOn) || lastUsedOn(frozen) || !lastUsedOn(on) {
		t.Fatal("lastUsedOn must hold exactly with the switch on, outside eval mode and with the wall clock")
	}

	reg := prometheus.NewRegistry()
	k := &auth.APIKeys{}
	if !wireLastUsed(on, k, nopWriter{}, server.NewMetrics(reg)) || k.LastUsed == nil || k.OnLastUsed == nil {
		t.Fatalf("on: %+v, want the writer and its counter", k)
	}
	for _, r := range auth.LastUsedResults {
		if got := lastUsedCounter(t, reg, "feed_go_bearer_last_used_total", map[string]string{"result": r}); got != 0 {
			t.Errorf("%s seeded %v, want 0", r, got)
		}
	}
	k.OnLastUsed(auth.LastUsedWritten)
	if got := lastUsedCounter(t, reg, "feed_go_bearer_last_used_total", map[string]string{"result": "written"}); got != 1 {
		t.Fatalf("written %v after one write, want 1", got)
	}
}

// lastUsedCounter is the value of the counter series of family name whose labels include want (-1: none).
func lastUsedCounter(t *testing.T, reg *prometheus.Registry, name string, want map[string]string) float64 {
	t.Helper()
	families, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range families {
		if mf.GetName() != name {
			continue
		}
	series:
		for _, s := range mf.GetMetric() {
			l := map[string]string{}
			for _, p := range s.GetLabel() {
				l[p.GetName()] = p.GetValue()
			}
			for k, v := range want {
				if l[k] != v {
					continue series
				}
			}
			return s.GetCounter().GetValue()
		}
	}
	return -1
}
