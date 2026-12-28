package server

import (
	"sort"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// The remix-gallery routes' hidden-preferences fill series are seeded at 0 from startup (a rate over a
// series that appears only on its first increment misses that increment): exactly the fields each route
// fills, every outcome, and both latency outcomes. Pinned as literals, not read from remixPrefsFillFields.
func TestRemixPrefsFillMetricsSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	var fill, latency []string
	for _, mf := range mfs {
		for _, m := range mf.GetMetric() {
			l := map[string]string{}
			for _, lp := range m.GetLabel() {
				l[lp.GetName()] = lp.GetValue()
			}
			if !strings.HasPrefix(l["feed_endpoint"], "remix-gallery-") {
				continue
			}
			switch mf.GetName() {
			case "feed_go_hidden_prefs_fill_total":
				if m.GetCounter().GetValue() != 0 {
					t.Errorf("%v seeded at %v, want 0", l, m.GetCounter().GetValue())
				}
				fill = append(fill, l["feed_endpoint"]+" "+l["field"]+" "+l["outcome"])
			case "feed_go_hidden_prefs_fill_seconds":
				latency = append(latency, l["feed_endpoint"]+" "+l["outcome"])
			}
		}
	}
	var want []string
	outcomes := []string{"filled", "failed", "written_back", "writeback_skipped", "writeback_failed"}
	for ep, fields := range map[string][]string{
		"remix-gallery-cards":      {"hidden-users-5", "blocked-by-users-2", "blocked-users-2"},
		"remix-gallery-visibility": {"blocked-by-users-2"},
	} {
		for _, f := range fields {
			for _, o := range outcomes {
				want = append(want, ep+" "+f+" "+o)
			}
		}
	}
	sort.Strings(fill)
	sort.Strings(want)
	if strings.Join(fill, "\n") != strings.Join(want, "\n") {
		t.Errorf("fill series:\n%s\nwant:\n%s", strings.Join(fill, "\n"), strings.Join(want, "\n"))
	}
	sort.Strings(latency)
	if got, w := strings.Join(latency, ","), "remix-gallery-cards failed,remix-gallery-cards filled,remix-gallery-visibility failed,remix-gallery-visibility filled"; got != w {
		t.Errorf("latency series %s, want %s", got, w)
	}
}
