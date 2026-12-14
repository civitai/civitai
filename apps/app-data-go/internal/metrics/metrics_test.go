package metrics

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
	dto "github.com/prometheus/client_model/go"

	"github.com/civitai/civitai/apps/app-data-go/internal/exchange"
	"github.com/civitai/civitai/apps/app-data-go/internal/registration"
)

func newMetrics(t *testing.T) (*Metrics, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	return New(reg, func() (int, int, int, int) { return 0, 0, 0, 0 }), reg
}

// THE SHARED-REFUSAL LABEL SET IS BOUNDED: every registered reason exists at zero from the start, and
// a reason outside the set (a slug, a collection, a new code nobody registered) is counted as `other`,
// never as a new series.
func TestSharedRefusalReasonsAreBounded(t *testing.T) {
	m, reg := newMetrics(t)
	series := func() int { return testutil.CollectAndCount(m.SharedRefusals, "app_data_shared_refusals_total") }
	if n := series(); n != len(SharedRefusalReasons) {
		t.Fatalf("%d series at start, want the %d registered", n, len(SharedRefusalReasons))
	}
	seen := map[string]bool{}
	for _, r := range SharedRefusalReasons {
		if seen[r] {
			t.Fatalf("reason %s registered twice", r)
		}
		seen[r] = true
	}
	m.ObserveSharedRefusal("not_resolved")
	m.ObserveSharedRefusal("not_resolved")
	m.ObserveSharedRefusal("signed_out_busy")
	for _, junk := range []string{"todo-app", "notes", "", "capacity "} {
		m.ObserveSharedRefusal(junk)
	}
	if n := series(); n != len(SharedRefusalReasons) {
		t.Fatalf("🔴 %d series after unregistered reasons, want %d: the label set grew", n, len(SharedRefusalReasons))
	}
	for r, want := range map[string]float64{"not_resolved": 2, "signed_out_busy": 1, "other": 4, "capacity": 0} {
		if n := testutil.ToFloat64(m.SharedRefusals.WithLabelValues(r)); n != want {
			t.Errorf("%s: %v, want %v", r, n, want)
		}
	}
	if _, err := reg.Gather(); err != nil {
		t.Fatal(err)
	}
}

// THE STREAM-OPEN STAGES ARE BOUNDED: each stage's series exists at zero from the start, an observed
// stage lands in its own series, and a stage outside the set is dropped, never a new series.
func TestStreamOpenStagesAreBounded(t *testing.T) {
	m, _ := newMetrics(t)
	if n := testutil.CollectAndCount(m.StreamOpen, "app_data_stream_open_seconds"); n != 4 {
		t.Fatalf("%d series at start, want the 4 stages", n)
	}
	m.ObserveStreamOpen("snapshot", 9*time.Second)
	m.ObserveStreamOpen("total", 12*time.Second)
	m.ObserveStreamOpen("todo-app", time.Second)
	if n := testutil.CollectAndCount(m.StreamOpen, "app_data_stream_open_seconds"); n != 4 {
		t.Fatalf("🔴 %d series after an unregistered stage, want 4", n)
	}
	for stage, sum := range map[string]float64{"exchange": 0, "subscribe": 0, "snapshot": 9, "total": 12} {
		h := &dto.Metric{}
		if err := m.StreamOpen.WithLabelValues(stage).(prometheus.Metric).Write(h); err != nil {
			t.Fatal(err)
		}
		if got := h.GetHistogram().GetSampleSum(); got != sum {
			t.Errorf("%s: sum %v, want %v", stage, got, sum)
		}
	}
}

// THE BLOCK-EXCHANGE LOG SAYS WHAT THE READ DOES NEXT: with APP_DATA_WRITES off it falls back to REST;
// on, a read has no REST fallback (cut over, or shared) and is refused, so the line must not say REST.
// The counted-only outcomes stay unlogged in both modes.
func TestTheBlockExchangeLogNamesWhatTheReadDoes(t *testing.T) {
	for _, c := range []struct {
		writes    bool
		msg, read string
	}{
		{false, "block token not exchanged; the read falls back to REST", "rest"},
		{true, "block token not exchanged; the read is refused (no REST fallback with APP_DATA_WRITES on)", "refused"},
	} {
		m, _ := newMetrics(t)
		var buf bytes.Buffer
		observe := m.ObserveBlockExchange(slog.New(slog.NewJSONHandler(&buf, nil)), c.writes)
		observe(exchange.BlockRefused, "invalid_grant")
		observe(exchange.BlockIssued, "none")
		observe(exchange.BlockUnverifiable, "none")
		observe(exchange.BlockRefused, exchange.LocalRefusalCode)
		lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
		if len(lines) != 1 {
			t.Fatalf("writes=%v: %d lines logged, want 1: %s", c.writes, len(lines), buf.String())
		}
		var got struct{ Msg, Outcome, Error, Read string }
		if err := json.Unmarshal([]byte(lines[0]), &got); err != nil {
			t.Fatal(err)
		}
		if got.Msg != c.msg || got.Read != c.read || got.Outcome != exchange.BlockRefused || got.Error != "invalid_grant" {
			t.Errorf("writes=%v: logged %+v, want %q read=%s", c.writes, got, c.msg, c.read)
		}
		if c.writes && (strings.Contains(got.Msg, "falls back") || strings.Contains(got.Msg, "goes to REST")) {
			t.Errorf("🔴 writes on, the log still says the read falls back to REST: %q", got.Msg)
		}
		if n := testutil.ToFloat64(m.BlockExchanges.WithLabelValues(exchange.BlockRefused, "invalid_grant")); n != 1 {
			t.Errorf("writes=%v: refused counted %v", c.writes, n)
		}
	}
}

// THE REGISTRATION OUTCOMES ARE BOUNDED: each exists at zero from the start, each observed one lands in
// its own series, and one outside the set is dropped.
func TestRegistrationOutcomesAreBounded(t *testing.T) {
	m, _ := newMetrics(t)
	series := func() int { return testutil.CollectAndCount(m.Registrations, "app_data_registration_total") }
	if n := series(); n != 9 || len(registration.Outcomes) != 9 {
		t.Fatalf("%d series at start (%d outcomes); want 9", n, len(registration.Outcomes))
	}
	m.ObserveRegistration(registration.OutcomeRenewed)
	m.ObserveRegistration(registration.OutcomeRenewed)
	m.ObserveRegistration(registration.OutcomeConflict)
	m.ObserveRegistration("urn:apps.civitai.com:service/app-data@1")
	if n := series(); n != 9 {
		t.Fatalf("🔴 %d series after an unknown outcome: the label set grew", n)
	}
	for o, want := range map[string]float64{"renewed": 2, "conflict": 1, "registered": 0} {
		if n := testutil.ToFloat64(m.Registrations.WithLabelValues(o)); n != want {
			t.Errorf("%s: %v, want %v", o, n, want)
		}
	}
}
