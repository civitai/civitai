package feed

import (
	"encoding/json"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// heldMetadata is an image's metadata column as Postgres returns jsonb: canonical key order, ", "
// and ": " separators. Every server-owned key family is present, among two ordinary keys.
const heldMetadata = `{"width": 512, "ruleId": 7, "height": 768, "ruleReason": "matched rule", ` +
	`"judgeRating": 3, "feedbackCapture": "fc_1", "blockPublishedAppId": "app_1", ` +
	`"accountDeletionPriorIngestion": "Scanned"}`

// The three fields of a held image as each viewer reads them on the wire (getAllImagesUncaptured
// after #11009): a moderator the raw values, anyone else (the owner, another user, a signed-out
// viewer) `needsReview` as only "review", the metadata without its server-owned keys, and no block
// reason they cannot act on. The image is user 5's. A non-moderator is never listed a "moderated"
// image (the list query's blockedMediaListConditions); its null here is defence in depth.
func TestBuildImageHeldFieldsByViewer(t *testing.T) {
	csam, moderated := "csam", "moderated"
	r := RawImage{ID: 1, UserID: 5, NsfwLevel: 1, Type: "image", NeedsReview: &csam, BlockedFor: &moderated,
		Metadata: json.RawMessage(heldMetadata)}
	redacted := `{"metadata":{"width":512,"height":768},"blockedFor":null,"needsReview":"review"}`
	for _, c := range []struct {
		name   string
		viewer Viewer
		want   string
	}{
		{"owner", Viewer{ID: 5}, redacted},
		{"other user", Viewer{ID: 9}, redacted},
		{"signed out", Viewer{}, redacted},
		{"moderator", Viewer{ID: 9, IsModerator: true},
			`{"metadata":` + heldMetadata + `,"blockedFor":"moderated","needsReview":"csam"}`},
		{"moderator owner", Viewer{ID: 5, IsModerator: true},
			`{"metadata":` + heldMetadata + `,"blockedFor":"moderated","needsReview":"csam"}`},
	} {
		img := buildImage(r, &Hydrated{}, c.viewer)
		if got := heldFields(t, img.Wire); got != c.want {
			t.Errorf("%s:\n got  %s\n want %s", c.name, got, c.want)
		}
	}
}

// An appeal, which the owner filed, is the one review reason a non-moderator reads, and AiNotVerified
// (which the owner clears by adding metadata) the one block reason; no review hold, block or metadata
// stay null.
func TestBuildImageAppealAndAbsentFields(t *testing.T) {
	appeal, aiNotVerified := "appeal", "AiNotVerified"
	for _, c := range []struct {
		name string
		r    RawImage
		want string
	}{
		{"appeal", RawImage{ID: 1, UserID: 5, NeedsReview: &appeal, Metadata: json.RawMessage(`{"width": 1}`)},
			`{"metadata":{"width": 1},"blockedFor":null,"needsReview":"appeal"}`},
		{"owner-actionable block", RawImage{ID: 1, UserID: 5, BlockedFor: &aiNotVerified, Metadata: json.RawMessage(`{"ruleId": 1}`)},
			`{"metadata":{},"blockedFor":"AiNotVerified","needsReview":null}`},
		{"no hold, no metadata", RawImage{ID: 1, UserID: 5},
			`{"metadata":null,"blockedFor":null,"needsReview":null}`},
	} {
		if got := heldFields(t, buildImage(c.r, &Hydrated{}, Viewer{ID: 5}).Wire); got != c.want {
			t.Errorf("%s:\n got  %s\n want %s", c.name, got, c.want)
		}
	}
}

// heldFields is the wire's metadata, blockedFor and needsReview, serialized as one object in that order.
func heldFields(t *testing.T, wire superjson.Object) string {
	t.Helper()
	sub := make(superjson.Object, 0, 3)
	for _, k := range []string{"metadata", "blockedFor", "needsReview"} {
		v, ok := wire.Get(k)
		if !ok {
			t.Fatalf("wire has no %q", k)
		}
		sub = append(sub, superjson.Field{Key: k, Val: v})
	}
	b, err := superjson.Plain(sub)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
