package modelfeed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// Go does not port getModelsRaw's downloadable filter: a request carrying it must fall back rather
// than be answered unfiltered.
func TestDownloadableFallsBack(t *testing.T) {
	for _, raw := range []string{`{"json":{"downloadable":true}}`, `{"json":{"downloadable":"true"}}`} {
		if _, err := parseWith(t, raw, Ports{}); fallback.Reason(err) != "input-downloadable" {
			t.Errorf("%s: %v (%q), want input-downloadable", raw, err, fallback.Reason(err))
		}
	}
	// Positive control: false filters nothing, so it is parsed.
	if _, err := parseWith(t, `{"json":{"downloadable":false}}`, Ports{}); err != nil {
		t.Fatalf("downloadable false: %v", err)
	}
}
