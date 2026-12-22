package hydrate

import (
	"os"
	"regexp"
	"slices"
	"testing"
)

// The populate writes its hash with DEL then HSET, so a metric type missing from imageMetricTypes is
// erased from metrics:Image:<id> on every feed-go refresh, not just left stale.
func TestImageMetricTypesMatchNode(t *testing.T) {
	src, err := os.ReadFile("../../../../event-engine-common/types/metric-types.ts")
	if err != nil {
		t.Fatalf("read event-engine-common (is the submodule checked out?): %v", err)
	}
	list := regexp.MustCompile(`(?m)^\s*Image:\s*\[([^\]]*)\]`).FindSubmatch(src)
	if list == nil {
		t.Fatal("event-engine-common/types/metric-types.ts no longer declares ENTITY_METRIC_TYPES.Image as a one-line list")
	}
	matches := regexp.MustCompile(`'([^']+)'`).FindAllSubmatch(list[1], -1)
	node := make([]string, 0, len(matches))
	for _, m := range matches {
		node = append(node, string(m[1]))
	}
	if !slices.Equal(imageMetricTypes, node) {
		t.Errorf("imageMetricTypes = %q, want ENTITY_METRIC_TYPES.Image = %q", imageMetricTypes, node)
	}
}
