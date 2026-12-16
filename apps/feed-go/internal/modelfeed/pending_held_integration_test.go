//go:build integration

package modelfeed

// getImagesForModelVersion's `pending` read with the review-hold rule civitai#11443 gave it
// (FEED_GO_GETALL_SERVE_PENDING_HELD; src/server/services/image.service.ts,
// src/server/common/image-visibility.ts) against a real Postgres. Ids live in 3_106_000..3_106_999
// (this package's range, integration_test.go).

import (
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The fixture, every image Scanned at level 1 on a published post:
//
//	model 3106001 (owner 3106901), version 3106101, post 3106301 by the owner:
//	  3106201 index 0 needsReview minor; 3106202 index 1 needsReview csam; 3106203 index 2 clean
//	model 3106002 (userId -1, so another user's post counts), version 3106102, post 3106302 by 3106902:
//	  3106205 index 0 needsReview minor; 3106206 index 1 needsReview csam; 3106207 index 2 clean;
//	  3106208 index 3 needsReview csam, uploaded by the moderator 3106903
//
// 3106903 is a moderator.
func TestIntegrationPendingHeldImages(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Image" WHERE id BETWEEN 3106000 AND 3106999;
		DELETE FROM "Post" WHERE id BETWEEN 3106000 AND 3106999;
		DELETE FROM "ModelVersion" WHERE id BETWEEN 3106000 AND 3106999;
		DELETE FROM "Model" WHERE id BETWEEN 3106000 AND 3106999;
		INSERT INTO "Model" (id, "userId") VALUES (3106001, 3106901), (3106002, -1);
		INSERT INTO "ModelVersion" (id, "modelId") VALUES (3106101, 3106001), (3106102, 3106002);
		INSERT INTO "Post" (id, "userId", "modelVersionId", "publishedAt") VALUES
		  (3106301, 3106901, 3106101, '2021-02-01 00:00:00'),
		  (3106302, 3106902, 3106102, '2021-02-01 00:00:00');
		INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "postId", index, ingestion, "needsReview") VALUES
		  (3106201, 'integ-ph1', 3106901, 1, 3106301, 0, 'Scanned', 'minor'),
		  (3106202, 'integ-ph2', 3106901, 1, 3106301, 1, 'Scanned', 'csam'),
		  (3106203, 'integ-ph3', 3106901, 1, 3106301, 2, 'Scanned', NULL),
		  (3106205, 'integ-ph5', 3106902, 1, 3106302, 0, 'Scanned', 'minor'),
		  (3106206, 'integ-ph6', 3106902, 1, 3106302, 1, 'Scanned', 'csam'),
		  (3106207, 'integ-ph7', 3106902, 1, 3106302, 2, 'Scanned', NULL),
		  (3106208, 'integ-ph8', 3106903, 1, 3106302, 3, 'Scanned', 'csam');`)
	versions := []int{3106101, 3106102}
	const owner, moderator = 3106901, 3106903
	for _, c := range []struct {
		name string
		q    pendingImageQuery
		want map[int][]int // version -> its images, in order
	}{
		// Positive control: signed out reads only the clean images.
		{"signed out", pendingImageQuery{VersionIDs: versions, Level: 1, Held: true},
			map[int][]int{3106101: {3106203}, 3106102: {3106207}}},
		// Without the rule (the answer this port corrects): the owner's held images are missing.
		{"owner, rule off", pendingImageQuery{VersionIDs: versions, ViewerID: owner, Level: 1, OwnerSeesHeld: true},
			map[int][]int{3106101: {3106203}, 3106102: {3106207}}},
		// The owner on a session sees their own minor hold but not their own csam hold; another user's
		// stay held.
		{"owner on a session", pendingImageQuery{VersionIDs: versions, ViewerID: owner, Level: 1, Held: true, OwnerSeesHeld: true},
			map[int][]int{3106101: {3106201, 3106203}, 3106102: {3106207}}},
		// A key user gets no owner exception.
		{"owner on a scoped key", pendingImageQuery{VersionIDs: versions, ViewerID: owner, Level: 1, Held: true},
			map[int][]int{3106101: {3106203}, 3106102: {3106207}}},
		// Without the rule a moderator's read keeps every hold, csam included.
		{"moderator, rule off", pendingImageQuery{VersionIDs: versions, ViewerID: moderator, IsModerator: true, Level: 1, OwnerSeesHeld: true},
			map[int][]int{3106101: {3106201, 3106202, 3106203}, 3106102: {3106205, 3106206, 3106207, 3106208}}},
		// A moderator on a session: minor holds shown, csam ones not, their own csam-held image (3106208)
		// included: the owner exception never covers a csam hold.
		{"moderator on a session", pendingImageQuery{VersionIDs: versions, ViewerID: moderator, IsModerator: true, Level: 1, Held: true, OwnerSeesHeld: true},
			map[int][]int{3106101: {3106201, 3106203}, 3106102: {3106205, 3106207}}},
		// Without the owner's view (asModerator false, no owner): every owner-hidden hold stays, their own
		// included.
		{"moderator without the owner's view", pendingImageQuery{VersionIDs: versions, ViewerID: moderator, IsModerator: true, Level: 1, Held: true},
			map[int][]int{3106101: {3106203}, 3106102: {3106207}}},
	} {
		got, err := pendingImages(integtest.Ctx(t), &Deps{DB: pool}, c.q, false)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		ids := map[int][]int{}
		for v, list := range got {
			for _, img := range list {
				id, _ := hydrate.Int(recField(img, "id"))
				ids[v] = append(ids[v], id)
			}
		}
		if !reflect.DeepEqual(ids, c.want) {
			t.Errorf("%s: %v, want %v", c.name, ids, c.want)
		}
	}
}
