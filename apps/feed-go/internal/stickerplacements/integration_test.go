//go:build integration

package stickerplacements

// The three statements (ListingSQL, CosmeticsSQL, ImagesSQL) against a real Postgres: every predicate
// of the listing (surface, target type, the image ids, approved for everyone and pending for its two
// parties only), its order, and that the driver binds the ids and the viewer and scans what the
// statements carry (the jsonb `data` as Postgres writes it, the timestamp(3) `createdAt`, the int4
// flags and levels). Ids live in 4_130_000..4_130_999.

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The fixture, for viewer 4130901:
//
//	image 4130101 (rated R, 4): placement 4130201 approved, SFW-only sticker 4130301 -> kept off (not
//	  listed, not counted); placement 4130202 approved, unflagged sticker 4130302 -> listed, counted;
//	  4130203 pending, placed by the viewer -> listed (theirs), not counted; 4130204 pending by someone
//	  else on someone else's image -> left out; 4130205 rejected -> left out.
//	image 4130102 (PG, 1): 4130206 approved, SFW-only 4130301 -> shown; 4130207 pending on the
//	  viewer's image -> listed; 4130208 approved on the remixGallery surface -> left out; 4130209
//	  approved but targeting a post -> left out.
//	image 4130103: not asked for; 4130210 approved there -> left out.
func TestIntegrationServe(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Placement" WHERE id BETWEEN 4130000 AND 4130999;
		DELETE FROM "Cosmetic" WHERE id BETWEEN 4130000 AND 4130999;
		DELETE FROM "Image" WHERE id BETWEEN 4130000 AND 4130999;
		INSERT INTO "Image" (id, url, "userId", "nsfwLevel") VALUES
		  (4130101, 'u1', 4130801, 4), (4130102, 'u2', 4130901, 1), (4130103, 'u3', 4130801, 1);
		INSERT INTO "Cosmetic" (id, name, type, source, data, flags) VALUES
		  (4130301, 'sfw', 'Sticker', 'Purchase', '{}', 1), (4130302, 'any', 'Sticker', 'Purchase', '{}', 0);
		INSERT INTO "Placement" (id, surface, "targetType", "targetId", status, "placerId", "ownerId", amount, free, data, "createdAt") VALUES
		  (4130201, 'sticker', 'image', 4130101, 'approved', 4130801, 4130802, 100, false,
		   '{"x": 0.5, "y": 0.5, "scale": 0.2, "rotation": 0, "cosmeticId": 4130301}', '2026-12-01 10:00:01'),
		  (4130202, 'sticker', 'image', 4130101, 'approved', 4130801, 4130802, 200, false,
		   '{"x": 0.25, "y": 0.75, "scale": 0.1, "comment": "hi", "rotation": 5, "cosmeticId": 4130302}', '2026-12-01 10:00:02.5'),
		  (4130203, 'sticker', 'image', 4130101, 'pending', 4130901, 4130802, 0, true,
		   '{"x": 0.1, "y": 0.1, "scale": 0.1, "rotation": 0, "cosmeticId": 4130302}', '2026-12-01 10:00:03'),
		  (4130204, 'sticker', 'image', 4130101, 'pending', 4130801, 4130802, 100, false,
		   '{"x": 0.1, "y": 0.1, "scale": 0.1, "rotation": 0, "cosmeticId": 4130302}', '2026-12-01 10:00:04'),
		  (4130205, 'sticker', 'image', 4130101, 'rejected', 4130901, 4130802, 100, false,
		   '{"x": 0.1, "y": 0.1, "scale": 0.1, "rotation": 0, "cosmeticId": 4130302}', '2026-12-01 10:00:05'),
		  (4130206, 'sticker', 'image', 4130102, 'approved', 4130801, 4130901, 100, false,
		   '{"x": 0.1, "y": 0.1, "scale": 0.1, "rotation": 0, "cosmeticId": 4130301}', '2026-12-01 10:00:00'),
		  (4130207, 'sticker', 'image', 4130102, 'pending', 4130801, 4130901, 100, false,
		   '{"x": 0.1, "y": 0.1, "scale": 0.1, "rotation": 0, "cosmeticId": 4130302}', '2026-12-01 10:00:06'),
		  (4130208, 'remixGallery', 'image', 4130102, 'approved', 4130801, 4130901, 100, false,
		   '{"x": 0.1, "y": 0.1, "scale": 0.1, "rotation": 0, "cosmeticId": 4130302}', '2026-12-01 10:00:07'),
		  (4130209, 'sticker', 'post', 4130102, 'approved', 4130801, 4130901, 100, false,
		   '{"x": 0.1, "y": 0.1, "scale": 0.1, "rotation": 0, "cosmeticId": 4130302}', '2026-12-01 10:00:08'),
		  (4130210, 'sticker', 'image', 4130103, 'approved', 4130801, 4130802, 100, false,
		   '{"x": 0.1, "y": 0.1, "scale": 0.1, "rotation": 0, "cosmeticId": 4130302}', '2026-12-01 10:00:09');
	`)
	ctx := integtest.Ctx(t)

	// Through Serve with an empty cache: both cosmetics looked up, the R image read for the SFW-only
	// sticker, the rows in createdAt order.
	got, err := Serve(ctx, &Deps{Cache: &hydrate.PackedReader{}, Replica: pool}, []int{4130102, 4130101}, 4130901)
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.SerializeBuffer(got)
	if err != nil {
		t.Fatal(err)
	}
	const wantBody = `{"json":{"placements":[` +
		`{"id":4130206,"imageId":4130102,"placerId":4130801,"ownerId":4130901,"status":"approved","amount":100,"free":false,"placedAt":"2026-12-01T10:00:00.000Z","data":{"x":0.1,"y":0.1,"scale":0.1,"rotation":0,"cosmeticId":4130301,"flip":false,"opacity":1,"comment":null,"commentHidden":null},"isPending":false,"hasComment":false},` +
		`{"id":4130202,"imageId":4130101,"placerId":4130801,"ownerId":4130802,"status":"approved","amount":200,"free":false,"placedAt":"2026-12-01T10:00:02.500Z","data":{"x":0.25,"y":0.75,"scale":0.1,"comment":null,"rotation":5,"cosmeticId":4130302,"flip":false,"opacity":1,"commentHidden":null},"isPending":false,"hasComment":true},` +
		`{"id":4130203,"imageId":4130101,"placerId":4130901,"ownerId":4130802,"status":"pending","amount":0,"free":true,"placedAt":"2026-12-01T10:00:03.000Z","data":{"x":0.1,"y":0.1,"scale":0.1,"rotation":0,"cosmeticId":4130302,"flip":false,"opacity":1,"comment":null,"commentHidden":null},"isPending":true,"hasComment":false},` +
		`{"id":4130207,"imageId":4130102,"placerId":4130801,"ownerId":4130901,"status":"pending","amount":100,"free":false,"placedAt":"2026-12-01T10:00:06.000Z","data":{"x":0.1,"y":0.1,"scale":0.1,"rotation":0,"cosmeticId":4130302,"flip":false,"opacity":1,"comment":null,"commentHidden":null},"isPending":true,"hasComment":false}` +
		`],"counts":{"4130101":1,"4130102":1}}`
	if body := string(b.Bytes()); len(body) < len(wantBody) || body[:len(wantBody)] != wantBody {
		t.Errorf("answer\n got %s\nwant it to start %s", body, wantBody)
	}
}
