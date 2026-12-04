package main

import (
	"context"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/chread"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

type nopClickHouse struct{}

func (nopClickHouse) Query(context.Context, string, []chread.Setting) ([]map[string]any, error) {
	return nil, nil
}

// attachMetricsFullWait hands the miss computation the full wait's gate (FEED_GO_METRICS_FULL_WAIT_MAX
// slots, outcomes to observe) only with FEED_GO_AS_POSTS_METRICS_FULL_WAIT on and a ClickHouse reader
// attached; otherwise there is no gate and the switch changes nothing.
//
// Fails on the pre-change code (no such function); on a gate attached with the switch off or with no
// reader; on the configured slot count or the observer dropped.
func TestAttachMetricsFullWait(t *testing.T) {
	var seen []string
	observe := func(o string) { seen = append(seen, o) }
	on := &config.Config{AsPostsMetricsFullWait: true, MetricsFullWaitMax: 6}

	c := &hydrate.MissCompute{ClickHouse: nopClickHouse{}}
	attachMetricsFullWait(on, c, observe)
	if c.MetricsFullWait == nil || c.MetricsFullWait.Max() != 6 {
		t.Fatalf("switch on with a reader: gate %+v, want 6 slots", c.MetricsFullWait)
	}
	c.MetricsFullWait.Observe("filled")
	if len(seen) != 1 || seen[0] != "filled" {
		t.Fatalf("observer: %v, want [filled]", seen)
	}

	for name, tc := range map[string]struct {
		cfg *config.Config
		c   *hydrate.MissCompute
	}{
		"switch off": {&config.Config{MetricsFullWaitMax: 6}, &hydrate.MissCompute{ClickHouse: nopClickHouse{}}},
		"no reader":  {on, &hydrate.MissCompute{}},
	} {
		attachMetricsFullWait(tc.cfg, tc.c, observe)
		if tc.c.MetricsFullWait != nil {
			t.Errorf("%s: a gate was attached", name)
		}
	}
	attachMetricsFullWait(on, nil, observe) // no miss computation: nothing to attach, no panic
}
