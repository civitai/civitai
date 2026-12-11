package main

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
)

// The remix-gallery visibility reads a tier key only with FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER on,
// and then TIER_METADATA_KEY's value as config read it (another key included: placement.CapTiers leaves
// any key but `tier` unread).
func TestRemixVisibilityTierKey(t *testing.T) {
	for _, c := range []struct {
		on   bool
		key  string
		want string
	}{
		{false, "tier", ""},
		{false, "level", ""},
		{true, "tier", "tier"},
		{true, "level", "level"},
		{true, "", ""},
	} {
		cfg := &config.Config{RemixGalleryVisibilityReadTier: c.on, TierMetadataKey: c.key}
		if got := remixVisibilityTierKey(cfg); got != c.want {
			t.Errorf("read tier %v, TIER_METADATA_KEY %q: %q, want %q", c.on, c.key, got, c.want)
		}
	}
}
