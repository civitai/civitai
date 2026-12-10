package v1models

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/modelface"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// Synthetic uuids and ids only.
const (
	descOwner   = 501
	descModel   = 77
	keptKey     = "00000000-0000-4000-8000-0000000000a1"
	pendingKey  = "00000000-0000-4000-8000-0000000000a2"
	unlinkedKey = "00000000-0000-4000-8000-0000000000a3"
)

func cdn(key string) string {
	return "https://image.civitai.com/acct_1/" + key + "/width=450/" + key + ".jpeg"
}

var descImageColumns = []string{"entityId", "entityType", "id", "url", "userId", "ingestion", "nsfwLevel",
	"needsReview", "blockedFor", "tosViolation", "modelRestricted", "minor", "visible"}

func descImageRow(id int, key, ingestion string) map[string]any {
	return map[string]any{"entityId": int64(descModel), "entityType": "Model", "id": int64(id), "url": key,
		"userId": int64(descOwner), "ingestion": ingestion, "nsfwLevel": int64(1), "needsReview": nil,
		"blockedFor": nil, "tosViolation": false, "modelRestricted": nil, "minor": false, "visible": true}
}

// descDeps answers the description statement with a scanned image (keptKey) and a pending one
// (pendingKey), and counts the statements.
func descDeps(raw bool) (*Deps, *int) {
	n := 0
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ImageConnection" ic`, Rows: func(args []any) (*testkit.Rows, error) {
		n++
		return toRows(descImageColumns, []map[string]any{
			descImageRow(1, keptKey, "Scanned"), descImageRow(2, pendingKey, "Pending"),
		}), nil
	}}}}
	return &Deps{DB: db, DescriptionMediaRaw: func() bool { return raw }}, &n
}

func descItem(text string) *rawItem {
	return &rawItem{row: ModelRow{ID: descModel, UserID: descOwner, Description: &text}}
}

func TestDescriptionReaderFilter(t *testing.T) {
	text := `<p>a</p><img src="` + cdn(keptKey) + `" /><img src="` + cdn(pendingKey) + `" />` +
		`<img src="` + cdn(unlinkedKey) + `" /><img src="https://elsewhere.example.test/x.png" />` +
		`<edge-media url="` + pendingKey + `"></edge-media>` +
		`<a href="` + cdn(unlinkedKey) + `" rel="nofollow">see</a><a href="https://elsewhere.example.test/` + unlinkedKey + `">ext</a>`
	want := `<p>a</p><img src="` + cdn(keptKey) + `" />` +
		`<a rel="nofollow">see</a><a href="https://elsewhere.example.test/` + unlinkedKey + `">ext</a>`
	d, n := descDeps(false)
	item := descItem(text)
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0); err != nil {
		t.Fatal(err)
	}
	if got := *item.row.Description; got != want {
		t.Fatalf("served\n got %s\nwant %s", got, want)
	}
	if *n != 1 {
		t.Fatalf("statements = %d, want 1", *n)
	}
}

func TestDescriptionRawFlag(t *testing.T) {
	text := `<img src="` + cdn(pendingKey) + `" />`
	d, n := descDeps(true)
	item := descItem(text)
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0); err != nil {
		t.Fatal(err)
	}
	if *item.row.Description != text || *n != 0 {
		t.Fatalf("raw flag on: served %q after %d statements", *item.row.Description, *n)
	}
}

// The cost guard: text that names no media sends no statement.
func TestDescriptionPrecheckSkips(t *testing.T) {
	for _, text := range []string{
		`<p>Plain words</p>`,
		`<p><a href="https://civitai.com/models/123/some-model">model page</a></p>`,
	} {
		d, n := descDeps(false)
		item := descItem(text)
		if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0); err != nil {
			t.Fatal(err)
		}
		if *n != 0 || *item.row.Description != text {
			t.Fatalf("%q: %d statements, served %q", text, *n, *item.row.Description)
		}
	}
}

// An entity-encoded key still reaches the filter.
func TestDescriptionEncodedLink(t *testing.T) {
	encoded := strings.ReplaceAll(pendingKey, "-", "&#45;")
	text := `<a href="https://image.civitai.com/acct_1/` + encoded + `/x.jpeg">x</a>`
	d, n := descDeps(false)
	item := descItem(text)
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0); err != nil {
		t.Fatal(err)
	}
	if *n != 1 || *item.row.Description != `<a>x</a>` {
		t.Fatalf("%d statements, served %q", *n, *item.row.Description)
	}
}

// Keys decodedForms reads (each escape on its own, tab/CR/LF dropped) reach the filter too.
func TestDescriptionDecodedLink(t *testing.T) {
	for _, key := range []string{
		strings.ReplaceAll(pendingKey, "-", "%2D"),
		pendingKey[:8] + "\n" + pendingKey[8:],
	} {
		text := `<p>100%</p><a href="https://image.civitai.com/acct_1/` + key + `/x.jpeg">x</a>`
		d, n := descDeps(false)
		item := descItem(text)
		if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0); err != nil {
			t.Fatal(err)
		}
		if *n != 1 || *item.row.Description != `<p>100%</p><a>x</a>` {
			t.Fatalf("%q: %d statements, served %q", key, *n, *item.row.Description)
		}
	}
}

// The owner's own listed model is handed back to Node, which serves the owner's view.
func TestDescriptionOwnerHandedBack(t *testing.T) {
	d, _ := descDeps(false)
	err := d.filterDescriptions(context.Background(), []*rawItem{descItem(`<img src="` + cdn(keptKey) + `" />`)}, descOwner)
	if !errors.Is(err, errDescriptionOwner) {
		t.Fatalf("err = %v, want the owner hand-back", err)
	}
}

// The .com face filters sfwDescription against ModelSfw links; the neutral face serves none.
func TestDescriptionFaces(t *testing.T) {
	sfw := `<img src="` + cdn(keptKey) + `" />`
	d, _ := descDeps(false)
	item := &rawItem{row: ModelRow{ID: descModel, UserID: descOwner, SfwDescription: &sfw}, face: modelface.Com}
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0); err != nil {
		t.Fatal(err)
	}
	// keptKey is linked as Model, not ModelSfw: not linked to the .com face.
	if *item.row.SfwDescription != "" {
		t.Fatalf(".com face served %q", *item.row.SfwDescription)
	}
}
