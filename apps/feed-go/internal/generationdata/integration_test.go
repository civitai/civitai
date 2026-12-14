//go:build integration

package generationdata

// The generation fields statement (FieldsSQL), the visibility statement's row (commentv3.ImageVisible)
// and the model faces statement (FacesSQL) against a real Postgres: Node's statement text binds the id as
// the app's pools do, the driver scans what the statements carry (the jsonb meta as Postgres prints it,
// the json aggregates, the enums, the citext names), the tools come back ordered by priority with a null
// last, and the meta reads in JS order. Ids live in 5_320_000..5_320_999.

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

func TestIntegrationFieldsVisibilityAndFaces(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "ImageTool" WHERE "imageId" BETWEEN 5320000 AND 5320999;
		DELETE FROM "ImageTechnique" WHERE "imageId" BETWEEN 5320000 AND 5320999;
		DELETE FROM "Tool" WHERE id BETWEEN 5320000 AND 5320999;
		DELETE FROM "Technique" WHERE id BETWEEN 5320000 AND 5320999;
		DELETE FROM "Image" WHERE id BETWEEN 5320000 AND 5320999;
		DELETE FROM "Post" WHERE id BETWEEN 5320000 AND 5320999;
		DELETE FROM "Model" WHERE id BETWEEN 5320000 AND 5320999;
		INSERT INTO "Post" (id, "userId", "publishedAt", availability) VALUES
		  (5320701, 5320801, '2021-02-01 00:00:00', 'Public');
		INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "postId", ingestion, type, meta, "generationProcess", "hideMeta") VALUES
		  (5320901, 'integ-gd-901', 5320801, 2, 5320701, 'Scanned', 'image',
		   '{"prompt": "p", "steps": 20, "10": "x", "2": "y", "cfgScale": 7.0, "ControlNet 0": "canny"}', 'txt2imgHiRes', false),
		  (5320902, 'integ-gd-902', 5320801, 1, 5320701, 'Scanned', 'video', NULL, NULL, true);
		INSERT INTO "Tool" (id, name, icon, domain, priority) VALUES
		  (5320011, 'Krita', NULL, 'krita.example', NULL),
		  (5320012, 'Photoshop', 'ps.png', NULL, 2),
		  (5320013, 'Gimp', 'gimp.png', 'gimp.example', 1);
		INSERT INTO "ImageTool" ("imageId", "toolId", notes) VALUES
		  (5320901, 5320011, NULL), (5320901, 5320012, 'final pass'), (5320901, 5320013, NULL);
		INSERT INTO "Technique" (id, name) VALUES (5320021, 'Inpainting');
		INSERT INTO "ImageTechnique" ("imageId", "techniqueId", notes) VALUES (5320901, 5320021, 'hands');
		INSERT INTO "Model" (id, "userId", name, "sfwName", type, nsfw, "nsfwLevel", "sfwCoverImageId", meta) VALUES
		  (5320031, 5320801, 'Glow', 'Glow .com', 'LORA', false, 1, NULL, '{}'),
		  (5320032, 5320801, 'Spicy', 'Smooth', 'Checkpoint', true, 5, 5320999, '{"comFaceRemoved": false}'),
		  (5320033, 5320801, 'Plain', NULL, 'Checkpoint', false, 1, NULL, '{}');
	`)
	ctx := integtest.Ctx(t)

	row, err := commentv3.ImageVisible(ctx, pool, 5320901, 5320801, true)
	if err != nil {
		t.Fatal(err)
	}
	if row == nil || row.UserID != 5320801 || row.NsfwLevel != 2 || row.PostID == nil || *row.PostID != 5320701 ||
		row.Ingestion != "Scanned" || row.BlockedFor != nil {
		t.Fatalf("visibility row %+v", row)
	}

	f, err := readFields(ctx, pool, 5320901)
	if err != nil {
		t.Fatal(err)
	}
	if f == nil || f.hideMeta || f.typ != "image" || f.generationProcess == nil || *f.generationProcess != "txt2imgHiRes" {
		t.Fatalf("fields %+v", f)
	}
	if got := plain(t, f.tools); got != `[{"notes":null,"tool":{"id":5320013,"name":"Gimp","icon":"gimp.png","domain":"gimp.example","priority":1}},{"notes":"final pass","tool":{"id":5320012,"name":"Photoshop","icon":"ps.png","domain":null,"priority":2}},{"notes":null,"tool":{"id":5320011,"name":"Krita","icon":null,"domain":"krita.example","priority":null}}]` {
		t.Errorf("tools %s", got)
	}
	m, err := readMeta(f, false, false)
	if err != nil {
		t.Fatal(err)
	}
	if got := plain(t, m.value); got != `{"2":"y","10":"x","prompt":"p","cfgScale":7,"steps":20,"ControlNet 0":"canny"}` {
		t.Errorf("meta %s", got)
	}
	out, err := answer(5320901, f, m, nil)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"type":"image","onSite":false,"process":"txt2img + Hi-Res + ControlNet","meta":{"2":"y","10":"x","prompt":"p","cfgScale":7,"steps":20,"ControlNet 0":"canny"},"resources":[],` +
		`"tools":[{"id":5320013,"name":"Gimp","icon":"gimp.png","domain":"gimp.example","priority":1,"notes":null},{"id":5320012,"name":"Photoshop","icon":"ps.png","domain":null,"priority":2,"notes":"final pass"},{"id":5320011,"name":"Krita","icon":null,"domain":"krita.example","priority":null,"notes":null}],` +
		`"techniques":[{"id":5320021,"name":"Inpainting","notes":"hands"}],"canRemix":true,"remixOfIds":[]}`
	if got := plain(t, out); got != want {
		t.Errorf("answer\n got %s\nwant %s", got, want)
	}

	// No meta, no links: the aggregates are [] and the meta NULL.
	f2, err := readFields(ctx, pool, 5320902)
	if err != nil {
		t.Fatal(err)
	}
	if f2 == nil || !f2.hideMeta || f2.meta != nil || f2.typ != "video" || f2.generationProcess != nil || len(f2.tools) != 0 || len(f2.techniques) != 0 {
		t.Fatalf("fields %+v", f2)
	}
	if f3, err := readFields(ctx, pool, 5320998); err != nil || f3 != nil {
		t.Errorf("a missing image: %+v, %v; want no row", f3, err)
	}

	// The faces: a model with a .com name and a complete mature face renamed for a viewer shown the SFW
	// face on .com; a model with neither keeps its name (the statement does not return it).
	res := []resource{
		{modelID: int64(5320031), modelIDNum: 5320031, modelName: "Glow", modelType: "LORA"},
		{modelID: int64(5320032), modelIDNum: 5320032, modelName: "Spicy", modelType: "Checkpoint"},
		{modelID: int64(5320033), modelIDNum: 5320033, modelName: "Plain", modelType: "Checkpoint"},
		{modelID: int64(5320031), modelIDNum: 5320031, modelName: "Glow", modelType: "LORA"},
	}
	named, err := servedNames(ctx, pool, res, Request{ShowSfwFace: func() (bool, error) { return true, nil }})
	if err != nil {
		t.Fatal(err)
	}
	names := make([]any, 0, len(named))
	for _, r := range named {
		names = append(names, r.modelName)
	}
	if got := plain(t, names); got != `["Glow .com","Smooth","Plain","Glow .com"]` {
		t.Errorf("served names %s", got)
	}
}

// managesPostCollection's statement (ManagesPostCollectionSQL, through collectionManager) against a real
// Postgres: true only for a contributor holding MANAGE on the collection of a post that belongs to the
// image's owner; a VIEW-only contributor, another owner's post and a post with no collection are false.
func TestIntegrationCollectionManager(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "CollectionContributor" WHERE "collectionId" BETWEEN 5320000 AND 5320999;
		DELETE FROM "Post" WHERE id BETWEEN 5320710 AND 5320719;
		DELETE FROM "Collection" WHERE id BETWEEN 5320000 AND 5320999;
		INSERT INTO "Collection" (id, "userId") VALUES (5320401, 5320821);
		INSERT INTO "Post" (id, "userId", "collectionId") VALUES
		  (5320711, 5320801, 5320401), (5320712, 5320802, 5320401), (5320713, 5320801, NULL);
		INSERT INTO "CollectionContributor" ("userId", "collectionId", permissions) VALUES
		  (5320811, 5320401, ARRAY['ADD', 'MANAGE']::"CollectionContributorPermission"[]),
		  (5320812, 5320401, ARRAY['VIEW', 'ADD']::"CollectionContributorPermission"[]);
	`)
	ctx := integtest.Ctx(t)
	post := func(id int) *int { return &id }
	for _, c := range []struct {
		name          string
		postID, owner int
		viewer        int
		want          bool
	}{
		{"a manager of the owner's post's collection", 5320711, 5320801, 5320811, true},
		{"a VIEW and ADD contributor", 5320711, 5320801, 5320812, false},
		{"a manager, the post another owner's", 5320712, 5320801, 5320811, false},
		{"a manager, the post in no collection", 5320713, 5320801, 5320811, false},
		{"no contributor row", 5320711, 5320801, 5320813, false},
	} {
		got, err := collectionManager(ctx, pool, &commentv3.ImageVisibleRow{UserID: c.owner, PostID: post(c.postID)}, Request{ViewerID: c.viewer})
		if err != nil || got != c.want {
			t.Errorf("%s: %v, %v; want %v", c.name, got, err, c.want)
		}
	}
}
