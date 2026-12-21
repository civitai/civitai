//go:build integration

package commentv3

// The section visibility reads (visibility.go) against a real Postgres holding
// testdata/integration/schema.sql: Node's image statement runs (its casts, its jsonb report-listed
// rule, the tables it names), binds the arguments it is sent, and admits and refuses the rows its
// clauses say; the model read scans the ModelStatus enum. Ids live in 4_102_000..4_102_999.

import (
	"context"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

func TestIntegrationSectionVisibility(t *testing.T) {
	pool := integtest.Postgres(t)
	const viewer, owner = 4102001, 4102002
	integtest.Exec(t, pool, `
		DELETE FROM "CsamReport" WHERE id BETWEEN 4102000 AND 4102999;
		DELETE FROM "Article" WHERE id BETWEEN 4102000 AND 4102999;
		DELETE FROM "Model" WHERE id BETWEEN 4102000 AND 4102999;
		DELETE FROM "Image" WHERE id BETWEEN 4102000 AND 4102999;
		DELETE FROM "Post" WHERE id BETWEEN 4102000 AND 4102999;
		INSERT INTO "Post" (id, "userId", "publishedAt", availability) VALUES
		  (4102401, 4102002, '2021-02-01 00:00:00', 'Public'),
		  (4102402, 4102002, NULL, 'Public'),
		  (4102403, 4102002, '2021-02-01 00:00:00', 'Private');
		INSERT INTO "Post" (id, "userId", "publishedAt", availability, "nsfwLevel", "tosViolation") VALUES
		  (4102404, 4102002, '2021-02-01 00:00:00', 'Private', 4, true),
		  (4102405, 4102002, '2021-02-01 00:00:00', 'Public', 4, false),
		  (4102406, 4102002, '2021-02-01 00:00:00', 'Private', 4, false),
		  (4102407, 4102002, '2021-02-01 00:00:00', 'Public', 4, true);
		INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "postId", ingestion, type, "needsReview") VALUES
		  (4102101, 'integ-cv3-101', 4102002, 1, 4102401, 'Scanned', 'image', NULL),
		  (4102102, 'integ-cv3-102', 4102002, 1, 4102402, 'Scanned', 'image', NULL),
		  (4102103, 'integ-cv3-103', 4102002, 1, 4102401, 'Scanned', 'audio', NULL),
		  (4102104, 'integ-cv3-104', 4102002, 32, 4102401, 'Scanned', 'image', NULL),
		  (4102105, 'integ-cv3-105', 4102002, 1, 4102401, 'Scanned', 'image', NULL),
		  (4102106, 'integ-cv3-106', 4102002, 1, NULL, 'Scanned', 'image', NULL),
		  (4102107, 'integ-cv3-107', 4102001, 1, 4102401, 'Scanned', 'image', 'minor'),
		  (4102108, 'integ-cv3-108', 4102002, 1, 4102403, 'Scanned', 'image', NULL),
		  (4102109, 'integ-cv3-109', 4102002, 1, NULL, 'Scanned', 'image', NULL);
		INSERT INTO "CsamReport" (id, images) VALUES (4102901, '[{"id": 4102105}]');
		INSERT INTO "Article" (id, "coverId", "publishedAt", ingestion, "userId", status) VALUES
		  (4102801, 4102106, '2021-02-01 00:00:00', 'Scanned', 4102002, 'Published');
		INSERT INTO "Article" (id, "userId", status, availability) VALUES
		  (4102802, 4102002, 'Draft', 'Public'),
		  (4102803, 4102002, 'Published', 'Private');
		INSERT INTO "Model" (id, "userId", status, poi) VALUES
		  (4102201, 4102002, 'Published', false),
		  (4102202, 4102002, 'Draft', false),
		  (4102203, 4102002, 'Published', true);
	`)
	ctx := context.Background()
	for _, c := range []struct {
		name   string
		entity Entity
		viewer int
		music  bool
		owner  int    // the owner the read returns when visible
		reason string // "" = visible
	}{
		{"published image", Entity{"image", 4102101}, viewer, true, owner, ""},
		{"published image, songs off", Entity{"image", 4102101}, viewer, false, owner, ""},
		{"unpublished post", Entity{"image", 4102102}, viewer, true, 0, ReasonImageNotVisible},
		{"unpublished post, its owner", Entity{"image", 4102102}, owner, true, owner, ""},
		{"a song, songs on", Entity{"image", 4102103}, viewer, true, owner, ""},
		{"a song, songs off", Entity{"image", 4102103}, viewer, false, 0, ReasonImageNotVisible},
		{"a song, songs off, its owner", Entity{"image", 4102103}, owner, false, owner, ""},
		{"a Blocked level", Entity{"image", 4102104}, viewer, true, 0, ReasonImageNotVisible},
		{"report-listed", Entity{"image", 4102105}, viewer, true, 0, ReasonImageNotVisible},
		{"a published article's cover", Entity{"image", 4102106}, viewer, true, owner, ""},
		{"a postless image, no article", Entity{"image", 4102109}, viewer, true, 0, ReasonImageNotVisible},
		{"held for review, the owner", Entity{"image", 4102107}, viewer, true, viewer, ""},
		{"held for review, someone else", Entity{"image", 4102107}, owner, true, 0, ReasonImageNotVisible},
		{"a Private post", Entity{"image", 4102108}, viewer, true, 0, ReasonImageNotVisible},
		{"no such image", Entity{"image", 4102999}, viewer, true, 0, ReasonImageNotVisible},
		{"published model", Entity{"model", 4102201}, viewer, true, owner, ""},
		{"draft model", Entity{"model", 4102202}, viewer, true, 0, ReasonModelNotVisible},
		{"draft model, its owner", Entity{"model", 4102202}, owner, true, owner, ""},
		{"poi model", Entity{"model", 4102203}, viewer, true, 0, ReasonModelNotVisible},
		{"poi model, its owner", Entity{"model", 4102203}, owner, true, owner, ""},
		{"no such model", Entity{"model", 4102999}, viewer, true, 0, ReasonModelNotVisible},
		// The post and article reads on the production column types (the post rule's every branch is
		// TestIntegrationPostVisibleIsNodes, over the golden's own rows).
		{"rated published post", Entity{"post", 4102405}, viewer, true, owner, ""},
		{"rated published post, Private and removed", Entity{"post", 4102404}, viewer, true, 0, ReasonPostNotVisible},
		{"rated published post, Private and removed, its owner", Entity{"post", 4102404}, owner, true, owner, ""},
		{"rated published post, Private", Entity{"post", 4102406}, viewer, true, 0, ReasonPostNotVisible},
		{"rated published post, Private, its owner", Entity{"post", 4102406}, owner, true, owner, ""},
		{"rated published post, removed", Entity{"post", 4102407}, viewer, true, 0, ReasonPostNotVisible},
		{"rated published post, removed, its owner", Entity{"post", 4102407}, owner, true, owner, ""},
		{"unrated published post", Entity{"post", 4102401}, viewer, true, 0, ReasonPostNotVisible},
		{"unrated published post, its owner", Entity{"post", 4102401}, owner, true, owner, ""},
		{"unpublished post", Entity{"post", 4102402}, viewer, true, 0, ReasonPostNotVisible},
		{"no such post", Entity{"post", 4102999}, viewer, true, 0, ReasonPostNotVisible},
		{"published article", Entity{"article", 4102801}, viewer, true, owner, ""},
		{"draft article", Entity{"article", 4102802}, viewer, true, 0, ReasonArticleNotVisible},
		{"draft article, its owner", Entity{"article", 4102802}, owner, true, owner, ""},
		{"Private article", Entity{"article", 4102803}, viewer, true, 0, ReasonArticleNotVisible},
		{"Private article, its owner", Entity{"article", 4102803}, owner, true, owner, ""},
		{"no such article", Entity{"article", 4102999}, viewer, true, 0, ReasonArticleNotVisible},
	} {
		got, err := assertReadable(ctx, pool, Request{Input: Input{Entity: c.entity}, ViewerID: c.viewer, Music: c.music})
		if c.reason != "" {
			if fallback.Reason(err) != c.reason {
				t.Errorf("%s: owner %d, %v; want the %s hand-back", c.name, got, err, c.reason)
			}
			continue
		}
		if err != nil || got != c.owner {
			t.Errorf("%s: owner %d, %v; want visible, owner %d", c.name, got, err, c.owner)
		}
	}
}
