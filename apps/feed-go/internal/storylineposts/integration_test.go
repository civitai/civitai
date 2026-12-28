//go:build integration

package storylineposts

// The statements (the four Kysely chapter reads and the participation statement) against a real
// Postgres, through Serve: that the driver binds the ids (the participation statement's int[] value
// included) and scans what the statements carry (the timestamp(3) columns, the nullable post id and
// moderator rating), and every participation clause. Ids live in 4_128_000..4_128_999.

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The fixture, the viewer 4128900, at now:
//
//	storyline 4128501 by 4128901, chapter 1 visible (post 4128201); chapter 4128102 on post 4128202
//	  -> shown;
//	storyline 4128502 by 4128903, chapter 1 unpublished; the viewer an accepted collaborator ->
//	  participating, chapter 4128112 on post 4128212 shown;
//	storyline 4128503 by 4128904, chapter 1 unpublished; the viewer invited (not accepted) but the
//	  author of a chapter (4128123, post 4128223) -> participating, chapter 4128122 on post 4128222 shown;
//	storyline 4128504 by 4128905, chapter 1 unpublished; the viewer invited only, their chapter removed
//	  -> not participating, chapter 4128132 on post 4128232 hidden;
//	storyline 4128505 by 4128906 (banned), chapter 1 visible -> hidden (post 4128242);
//	post 4128299 is no chapter.
func TestIntegrationServe(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "StorylineCollaborator" WHERE "storylineId" BETWEEN 4128000 AND 4128999;
		DELETE FROM "StorylineChapter" WHERE id BETWEEN 4128000 AND 4128999;
		DELETE FROM "Storyline" WHERE id BETWEEN 4128000 AND 4128999;
		DELETE FROM "Post" WHERE id BETWEEN 4128000 AND 4128999;
		DELETE FROM "User" WHERE id BETWEEN 4128000 AND 4128999;
		INSERT INTO "User" (id, "bannedAt") VALUES
		  (4128900, NULL), (4128901, NULL), (4128902, NULL), (4128903, NULL), (4128904, NULL),
		  (4128905, NULL), (4128906, '2026-11-01 00:00:00');
		INSERT INTO "Post" (id, "userId", "publishedAt", "nsfwLevel", "tosViolation") VALUES
		  (4128201, 4128901, '2026-11-01 00:00:00', 1, false),
		  (4128202, 4128902, '2026-11-02 00:00:00', 1, false),
		  (4128211, 4128903, NULL, 1, false),
		  (4128212, 4128902, '2026-11-02 00:00:00', 2, false),
		  (4128221, 4128904, NULL, 1, false),
		  (4128222, 4128902, '2026-11-02 00:00:00', 1, false),
		  (4128223, 4128900, '2026-11-02 00:00:00', 1, false),
		  (4128231, 4128905, NULL, 1, false),
		  (4128232, 4128902, '2026-11-02 00:00:00', 1, false),
		  (4128233, 4128900, '2026-11-02 00:00:00', 1, false),
		  (4128241, 4128906, '2026-11-01 00:00:00', 1, false),
		  (4128242, 4128902, '2026-11-02 00:00:00', 1, false),
		  (4128299, 4128902, '2026-11-02 00:00:00', 1, false);
		INSERT INTO "Storyline" (id, "userId", title, "maxNsfwLevel", "nsfwLevel", "moderatorNsfwLevel") VALUES
		  (4128501, 4128901, 'Visible', 16, 1, NULL),
		  (4128502, 4128903, 'Joined', 16, 1, 1),
		  (4128503, 4128904, 'Wrote a chapter', 16, 1, NULL),
		  (4128504, 4128905, 'Invited only', 16, 1, NULL),
		  (4128505, 4128906, 'Owner banned', 16, 1, NULL);
		INSERT INTO "StorylineChapter" (id, "storylineId", "postId", "userId", depth, "removedAt") VALUES
		  (4128101, 4128501, 4128201, 4128901, 0, NULL),
		  (4128102, 4128501, 4128202, 4128902, 1, NULL),
		  (4128111, 4128502, 4128211, 4128903, 0, NULL),
		  (4128112, 4128502, 4128212, 4128902, 1, NULL),
		  (4128121, 4128503, 4128221, 4128904, 0, NULL),
		  (4128122, 4128503, 4128222, 4128902, 1, NULL),
		  (4128123, 4128503, 4128223, 4128900, 2, NULL),
		  (4128131, 4128504, 4128231, 4128905, 0, NULL),
		  (4128132, 4128504, 4128232, 4128902, 1, NULL),
		  (4128133, 4128504, 4128233, 4128900, 2, '2026-11-20 00:00:00'),
		  (4128141, 4128505, 4128241, 4128906, 0, NULL),
		  (4128142, 4128505, 4128242, 4128902, 1, NULL);
		INSERT INTO "StorylineCollaborator" ("storylineId", "userId", "acceptedAt") VALUES
		  (4128502, 4128900, '2026-11-03 00:00:00'),
		  (4128503, 4128900, NULL),
		  (4128504, 4128900, NULL);
	`)
	ctx := integtest.Ctx(t)
	d := &Deps{Replica: pool, Hidden: &prefs{}}
	got, err := Serve(ctx, d, Request{
		PostIDs:  []int{4128242, 4128202, 4128212, 4128222, 4128232, 4128299},
		Level:    31,
		ViewerID: 4128900,
		Now:      now,
	})
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.SerializeBuffer(got)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"json":{` +
		`"4128202":{"chapterId":4128102,"depth":1,"storylineId":4128501,"title":"Visible"},` +
		`"4128212":{"chapterId":4128112,"depth":1,"storylineId":4128502,"title":"Joined"},` +
		`"4128222":{"chapterId":4128122,"depth":1,"storylineId":4128503,"title":"Wrote a chapter"}}}`
	if string(b.Bytes()) != want {
		t.Errorf("answer\n got %s\nwant %s", b.Bytes(), want)
	}

	// The chapter read alone: the removed chapter's timestamp and the moderator rating scanned.
	chapters, err := readChapters(ctx, pool, []int{4128233, 4128212})
	if err != nil {
		t.Fatal(err)
	}
	byID := map[int]chapter{}
	for _, c := range chapters {
		byID[c.id] = c
	}
	if c := byID[4128133]; !c.removed || c.storyline == nil || c.storyline.root == nil || c.storyline.root.post == nil ||
		c.storyline.root.post.publishedAt != nil {
		t.Errorf("chapter 4128133 %+v: want removed, its storyline's chapter 1 an unpublished post", c)
	}
	if c := byID[4128112]; c.storyline == nil || c.storyline.moderatorNsfwLevel == nil || *c.storyline.moderatorNsfwLevel != 1 {
		t.Errorf("chapter 4128112 %+v: want its storyline's moderator rating 1", c)
	}
}
