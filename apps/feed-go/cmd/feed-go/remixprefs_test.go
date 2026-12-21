package main

import (
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	dto "github.com/prometheus/client_model/go"

	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/server"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// A remix-gallery route's fill is nil with its switch off; on, it is the hidden-preferences route's own
// dependencies (the same cache, replica, primary and write-back client, never copies of them) with the
// fill on whatever FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS reads, its outcomes counted under the route's
// endpoint and not the hidden-preferences route's; the base is left as it was.
func TestRemixPrefsFill(t *testing.T) {
	m := server.NewMetrics(prometheus.NewRegistry())
	cache, writer := testkit.NewRedis(), testkit.NewRedis()
	replica, primary := &testkit.DB{}, &testkit.DB{}
	base := &hiddenprefs.Deps{Cache: cache, Prefix: "p:", FillMisses: false, Replica: replica, Primary: primary,
		WriteBack: true, Writer: writer, Observe: m.ObserveHiddenPrefsFill, ObserveFillLatency: m.ObserveHiddenPrefsFillLatency}
	if d := remixPrefsFill(false, base, m, server.EndpointRemixCards); d != nil {
		t.Fatalf("off: %+v, want nil", d)
	}
	d := remixPrefsFill(true, base, m, server.EndpointRemixCards)
	if d == nil || d == base {
		t.Fatal("on: want a route copy")
	}
	if !d.FillMisses || d.Cache != cache || d.Prefix != "p:" || d.Replica != replica || d.Primary != primary || !d.WriteBack || d.Writer != writer {
		t.Errorf("on: %+v, want the base's dependencies with the fill on", d)
	}
	if base.FillMisses {
		t.Error("the base's fill switch changed")
	}
	d.Observe(hiddenprefs.FieldBlockedUsers, hiddenprefs.FillWrittenBack)
	if got := counter(t, m.HiddenPrefsFill, server.EndpointRemixCards, hiddenprefs.FieldBlockedUsers, hiddenprefs.FillWrittenBack); got != 1 {
		t.Errorf("remix-gallery-cards written_back %v, want 1", got)
	}
	if got := counter(t, m.HiddenPrefsFill, server.EndpointHiddenPrefs, hiddenprefs.FieldBlockedUsers, hiddenprefs.FillWrittenBack); got != 0 {
		t.Errorf("hidden-prefs written_back %v, want 0 (counted under the remix route)", got)
	}
	v := remixPrefsFill(true, base, m, server.EndpointRemixVisibility)
	v.Observe(hiddenprefs.FieldBlockedByUsers, hiddenprefs.FillFilled)
	if got := counter(t, m.HiddenPrefsFill, server.EndpointRemixVisibility, hiddenprefs.FieldBlockedByUsers, hiddenprefs.FillFilled); got != 1 {
		t.Errorf("remix-gallery-visibility filled %v, want 1", got)
	}
}

func counter(t *testing.T, vec *prometheus.CounterVec, labels ...string) float64 {
	t.Helper()
	var out dto.Metric
	if err := vec.WithLabelValues(labels...).Write(&out); err != nil {
		t.Fatal(err)
	}
	return out.GetCounter().GetValue()
}
