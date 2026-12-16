package v1models

import (
	"context"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_V1_MODELS_SERVE_TAG_UNICODE: a non-ASCII `tag` is read, and the blocked-name test is JS's
// lowercasing over the cached list, ASCII or not; off, a non-ASCII tag and a non-ASCII blocked list are
// `v1-models-tag` as before. Red before the change: both were the fallback.
func TestTagUnicode(t *testing.T) {
	in, err := ParseListWith("tag=yixuan+%E5%84%80%E7%8E%84", ListPorts{TagUnicode: true})
	if err != nil || in.Tag != "yixuan 儀玄" {
		t.Fatalf("on: %+v %v", in, err)
	}
	if _, err := ParseListWith("tag=yixuan+%E5%84%80%E7%8E%84", ListPorts{}); fallback.Reason(err) != "v1-models-tag" {
		t.Fatalf("off: %v, want v1-models-tag", err)
	}

	r := testkit.NewRedis()
	r.SetString(feed.BlockedTagsKey, []byte(`[{"id":1,"name":"Blocked Thing"},{"id":2,"name":"ÉCOLE"}]`))
	for _, c := range []struct {
		on      bool
		tag     string
		blocked bool
		reason  string
	}{
		{true, "blocked THING", true, ""},
		{true, "École", true, ""},
		{true, "character", false, ""},
		{true, "yixuan 儀玄", false, ""},
		{false, "character", false, "v1-models-tag"},
	} {
		d := &Deps{Config: Config{ServeTagUnicode: c.on}, Blocked: &feed.BlockedTags{Cache: r, TTL: -1}}
		blocked, err := d.tagBlocked(context.Background(), c.tag)
		if fallback.Reason(err) != c.reason || (c.reason == "" && (err != nil || blocked != c.blocked)) {
			t.Errorf("on=%v %q: blocked=%v err=%v, want %v %q", c.on, c.tag, blocked, err, c.blocked, c.reason)
		}
	}
}
