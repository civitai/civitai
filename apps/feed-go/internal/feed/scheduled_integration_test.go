//go:build integration

package feed

import (
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// `scheduled` on getAllImages' published clause, against a real Postgres: the owner view keeps the
// viewer's own posts scheduled for later (`p."publishedAt" > now()`), never another creator's, never a
// draft (a NULL publish time), and signed out it changes nothing.
//
//	2112001 post 2112501 (user 2112901) published in the past
//	2112002 post 2112502 (user 2112901) scheduled (publishedAt in the year 2999)
//	2112003 post 2112503 (user 2112902) scheduled
//	2112004 post 2112504 (user 2112901) draft (publishedAt NULL)
func TestIntegrationScheduledOwnerCarveOut(t *testing.T) {
	pool := integtest.Postgres(t)
	const clean = `
		DELETE FROM "Image" WHERE id BETWEEN 2112000 AND 2112999;
		DELETE FROM "Post" WHERE id BETWEEN 2112000 AND 2112999;`
	integtest.Exec(t, pool, clean+`
		INSERT INTO "Post" (id, "userId", "publishedAt", availability) VALUES
		  (2112501, 2112901, '2021-02-01 00:00:00', 'Public'),
		  (2112502, 2112901, '2999-01-01 00:00:00', 'Public'),
		  (2112503, 2112902, '2999-01-01 00:00:00', 'Public'),
		  (2112504, 2112901, NULL, 'Public');
		INSERT INTO "Image" (id, url, "userId", type, "nsfwLevel", "postId", ingestion) VALUES
		  (2112001, 'u1', 2112901, 'image', 1, 2112501, 'Scanned'),
		  (2112002, 'u2', 2112901, 'image', 1, 2112502, 'Scanned'),
		  (2112003, 'u3', 2112902, 'image', 1, 2112503, 'Scanned'),
		  (2112004, 'u4', 2112901, 'image', 1, 2112504, 'Scanned');`)
	t.Cleanup(func() { integtest.Exec(t, pool, clean) })

	all := ImagesQuery{IDs: []int{2112001, 2112002, 2112003, 2112004}, Limit: 20, BrowsingLevel: browsing.AllLevels}
	for _, c := range []struct {
		name      string
		viewer    int
		scheduled bool
		want      []int
	}{
		{"owner, scheduled", 2112901, true, []int{2112002, 2112001}},
		{"owner, not scheduled", 2112901, false, []int{2112001}},
		{"another creator, scheduled", 2112902, true, []int{2112003, 2112001}},
		{"signed out, scheduled", 0, true, []int{2112001}},
	} {
		q := all
		q.ViewerID, q.Scheduled = c.viewer, c.scheduled
		if got := integIDs(integRun(t, pool, q)); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s = %v, want %v", c.name, got, c.want)
		}
	}
}
