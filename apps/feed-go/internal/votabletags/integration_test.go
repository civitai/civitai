//go:build integration

package votabletags

// The lookup (LookupSQL) and the votes (VotesSQL) against a real Postgres: Node's statement text binds
// the id as the app's pools do, the rows come back in the order the answer keeps (score desc, then
// tagId), and the driver scans what the statements carry (the TagType and TagSource enums, the citext
// name, numeric scores, bigint counts, a timestamp(3)). Ids live in 4_310_000..4_310_999.

import (
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

func TestIntegrationLookupAndVotes(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "ImageTag" WHERE "imageId" BETWEEN 4310000 AND 4310999;
		DELETE FROM "TagsOnImageVote" WHERE "imageId" BETWEEN 4310000 AND 4310999;
		DELETE FROM "Image" WHERE id BETWEEN 4310000 AND 4310999;
		DELETE FROM "Post" WHERE id BETWEEN 4310000 AND 4310999;
		INSERT INTO "Post" (id, "userId", "publishedAt", availability) VALUES
		  (4310701, 4310801, '2021-02-01 00:00:00', 'Public');
		INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "postId", ingestion, type, "needsReview") VALUES
		  (4310901, 'integ-vt-901', 4310801, 1, 4310701, 'Scanned', 'image', NULL);
		INSERT INTO "ImageTag" ("imageId", "tagId", "tagName", "tagType", score, "upVotes", "downVotes",
		  "tagNsfwLevel", automated, "needsReview", concrete, "lastUpvote", source) VALUES
		  (4310901, 4310011, 'Woman', 'Label', 2.5, 3, 1, 1, true, false, true, NULL, 'Rekognition'),
		  (4310901, 4310012, 'portrait', 'UserGenerated', 9, 0, 0, 1, true, false, true, '2026-12-01 08:30:15.250', 'WD14'),
		  (4310901, 4310010, 'nudity', 'Moderation', 2.5, 0, 0, 4, true, true, true, NULL, 'Rekognition'),
		  (4310902, 4310013, 'other', 'Label', 50, 0, 0, 1, true, false, true, NULL, 'User');
		INSERT INTO "TagsOnImageVote" ("imageId", "tagId", "userId", vote) VALUES
		  (4310901, 4310012, 4310801, 1), (4310901, 4310011, 4310802, -1);
	`)
	ctx := integtest.Ctx(t)

	got, err := lookup(ctx, pool, 4310901)
	if err != nil {
		t.Fatal(err)
	}
	// The records as one list value (the writer takes []any, not []superjson.Object).
	records := make([]any, len(got))
	for i, o := range got {
		records[i] = o
	}
	b, err := superjson.SerializeBuffer(records)
	if err != nil {
		t.Fatal(err)
	}
	const wantRows = `{"json":[` +
		`{"tagId":4310012,"tagName":"portrait","tagType":"UserGenerated","score":9,"upVotes":0,"downVotes":0,"tagNsfwLevel":1,"automated":true,"needsReview":false,"concrete":true,"lastUpvote":"2026-12-01T08:30:15.250Z","source":"WD14"},` +
		`{"tagId":4310010,"tagName":"nudity","tagType":"Moderation","score":2.5,"upVotes":0,"downVotes":0,"tagNsfwLevel":4,"automated":true,"needsReview":true,"concrete":true,"lastUpvote":null,"source":"Rekognition"},` +
		`{"tagId":4310011,"tagName":"Woman","tagType":"Label","score":2.5,"upVotes":3,"downVotes":1,"tagNsfwLevel":1,"automated":true,"needsReview":false,"concrete":true,"lastUpvote":null,"source":"Rekognition"}` +
		`],"meta":{"values":{"0.lastUpvote":["Date"]},"v":1}}`
	if string(b.Bytes()) != wantRows {
		t.Errorf("lookup\n got %s\nwant %s", b.Bytes(), wantRows)
	}

	votes, err := readVotes(ctx, pool, 4310901, 4310801)
	if err != nil {
		t.Fatal(err)
	}
	if len(votes) != 1 || votes[0] != (vote{tagID: 4310012, vote: 1}) {
		t.Errorf("votes %+v, want the viewer's one upvote on 4310012", votes)
	}

	// Through Serve with an empty cache (a miss, looked up) and the image's visibility statement run
	// here too (the viewer's own published image; their blocked-by list is never needed): the WD14 tag
	// keeps the Moderation tag and drops `Woman` (alwaysIncludeTags is case-sensitive); the viewer's
	// upvote is merged.
	d := &Deps{Cache: &hydrate.PackedReader{}, Replica: pool, Prefs: &stubPrefs{}}
	out, err := Serve(ctx, d, Request{ImageID: 4310901, ViewerID: 4310801, Music: true, Now: time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)})
	if err != nil {
		t.Fatal(err)
	}
	if b, err = superjson.SerializeBuffer(out); err != nil {
		t.Fatal(err)
	}
	const wantAnswer = `{"json":[` +
		`{"score":9,"upVotes":0,"downVotes":0,"automated":true,"needsReview":false,"concrete":true,"lastUpvote":"2026-12-01T08:30:15.250Z","id":4310012,"type":"UserGenerated","nsfwLevel":1,"name":"portrait","vote":1},` +
		`{"score":2.5,"upVotes":0,"downVotes":0,"automated":true,"needsReview":true,"concrete":true,"lastUpvote":null,"id":4310010,"type":"Moderation","nsfwLevel":4,"name":"nudity"}` +
		`],"meta":{"values":{"0.lastUpvote":["Date"]},"v":1}}`
	if string(b.Bytes()) != wantAnswer {
		t.Errorf("answer\n got %s\nwant %s", b.Bytes(), wantAnswer)
	}
}
