package v1models

import (
	"context"
	"errors"
	"os"
	"regexp"
	"runtime"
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
	"needsReview", "blockedFor", "tosViolation", "modelRestricted", "minor", "visible", "modelMinor"}

func descImageRow(id int, key, ingestion string) map[string]any {
	return map[string]any{"entityId": int64(descModel), "entityType": "Model", "id": int64(id), "url": key,
		"userId": int64(descOwner), "ingestion": ingestion, "nsfwLevel": int64(1), "needsReview": nil,
		"blockedFor": nil, "tosViolation": false, "modelRestricted": nil, "minor": false, "visible": true}
}

// allLevels is every browsing level, PG through XXX.
const allLevels = 1 | 2 | 4 | 8 | 16

// descDeps answers the description statement with a scanned image (keptKey) and a pending one
// (pendingKey), and counts the statements.
func descDeps(raw bool) (*Deps, *int) {
	return descDepsRows(raw, descImageRow(1, keptKey, "Scanned"), descImageRow(2, pendingKey, "Pending"))
}

// descDepsRows answers the description statement with rows, and counts the statements.
func descDepsRows(raw bool, rows ...map[string]any) (*Deps, *int) {
	n := 0
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ImageConnection" ic`, Rows: func(args []any) (*testkit.Rows, error) {
		n++
		return toRows(descImageColumns, rows), nil
	}}}}
	return &Deps{DB: db, DescriptionMediaRaw: func() bool { return raw }}, &n
}

// served is item's description after the filter, read at browsingLevel.
func served(t *testing.T, d *Deps, item *rawItem, browsingLevel int) string {
	t.Helper()
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0, browsingLevel); err != nil {
		t.Fatal(err)
	}
	if item.face == modelface.Com {
		return *item.row.SfwDescription
	}
	return *item.row.Description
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
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0, allLevels); err != nil {
		t.Fatal(err)
	}
	if got := *item.row.Description; got != want {
		t.Fatalf("served\n got %s\nwant %s", got, want)
	}
	if *n != 1 {
		t.Fatalf("statements = %d, want 1", *n)
	}
}

// A linked row a previous owner still holds is withheld; the same row once a transfer has moved it
// to the model's owner is served.
func TestDescriptionPreviousOwnersRow(t *testing.T) {
	text := `<img src="` + cdn(keptKey) + `" />`
	previous := descImageRow(1, keptKey, "Scanned")
	previous["userId"] = int64(descOwner + 1)
	d, _ := descDepsRows(false, previous)
	if got := served(t, d, descItem(text), allLevels); got != "" {
		t.Fatalf("previous owner's row served: %q", got)
	}
	d, _ = descDepsRows(false, descImageRow(1, keptKey, "Scanned"))
	if got := served(t, d, descItem(text), allLevels); got != text {
		t.Fatalf("moved row: served %q, want %q", got, text)
	}
}

func TestDescriptionRawFlag(t *testing.T) {
	text := `<img src="` + cdn(pendingKey) + `" />`
	d, n := descDeps(true)
	item := descItem(text)
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0, allLevels); err != nil {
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
		if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0, allLevels); err != nil {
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
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0, allLevels); err != nil {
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
		if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0, allLevels); err != nil {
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
	err := d.filterDescriptions(context.Background(), []*rawItem{descItem(`<img src="` + cdn(keptKey) + `" />`)}, descOwner, allLevels)
	if !errors.Is(err, errDescriptionOwner) {
		t.Fatalf("err = %v, want the owner hand-back", err)
	}
}

// The .com face filters sfwDescription against ModelSfw links.
func TestDescriptionFaces(t *testing.T) {
	sfw := `<img src="` + cdn(keptKey) + `" />`
	d, _ := descDeps(false)
	item := &rawItem{row: ModelRow{ID: descModel, UserID: descOwner, SfwDescription: &sfw}, face: modelface.Com}
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0, allLevels); err != nil {
		t.Fatal(err)
	}
	// keptKey is linked as Model, not ModelSfw: not linked to the .com face.
	if *item.row.SfwDescription != "" {
		t.Fatalf(".com face served %q", *item.row.SfwDescription)
	}
}

const (
	matureKey = "00000000-0000-4000-8000-0000000000a4"
	sharedKey = "00000000-0000-4000-8000-0000000000a5"
)

func withLevel(row map[string]any, level int) map[string]any {
	row["nsfwLevel"], row["modelRestricted"] = int64(level), false
	return row
}

// A reader gets no image rated outside its browsing level, on either face; one within it is served.
func TestDescriptionRatingCap(t *testing.T) {
	text := `<img src="` + cdn(keptKey) + `" /><img src="` + cdn(matureKey) + `" />`
	rows := func(entityType string) []map[string]any {
		pg, r := descImageRow(1, keptKey, "Scanned"), withLevel(descImageRow(2, matureKey, "Scanned"), 4)
		pg["entityType"], r["entityType"] = entityType, entityType
		return []map[string]any{pg, r}
	}
	pgOnly := `<img src="` + cdn(keptKey) + `" />`
	for _, c := range []struct {
		name  string
		face  modelface.Face
		level int
		want  string
	}{
		{"own face at .com's level", modelface.Own, 1 | 2, pgOnly},
		{"own face at every level", modelface.Own, allLevels, text},
		{".com face at every level", modelface.Com, allLevels, pgOnly},
	} {
		entityType := "Model"
		if c.face == modelface.Com {
			entityType = "ModelSfw"
		}
		d, _ := descDepsRows(false, rows(entityType)...)
		body := text
		item := &rawItem{row: ModelRow{ID: descModel, UserID: descOwner, Description: &body}, face: c.face}
		if c.face == modelface.Com {
			sfw := text
			item.row.SfwDescription = &sfw
		}
		if got := served(t, d, item, c.level); got != c.want {
			t.Errorf("%s: served\n got %s\nwant %s", c.name, got, c.want)
		}
	}
}

// Media inside an element Go reads as raw text (Node reads it as markup, and a save keeps an iframe's
// children) goes through the filter; a kept image there stays.
func TestDescriptionRawTextElements(t *testing.T) {
	for _, tag := range []string{"iframe", "noembed", "noframes", "noscript", "textarea", "xmp"} {
		text := `<p>a</p><` + tag + `><img src="` + cdn(pendingKey) + `" /><img src="` + cdn(keptKey) + `" /></` + tag + `><p>b</p>`
		want := `<p>a</p><` + tag + `><img src="` + cdn(keptKey) + `" /></` + tag + `><p>b</p>`
		d, _ := descDeps(false)
		if got := served(t, d, descItem(text), allLevels); got != want {
			t.Errorf("%s: served\n got %s\nwant %s", tag, got, want)
		}
	}
	d, _ := descDeps(false)
	text := `<plaintext><img src="` + cdn(pendingKey) + `" /><a href="` + cdn(unlinkedKey) + `">x</a>`
	if got := served(t, d, descItem(text), allLevels); got != `<plaintext><a>x</a>` {
		t.Errorf("plaintext: served %s", got)
	}
}

// A reader is served text either side of a withheld image escaped, as Node serves it, not joined
// into markup the stored text did not have.
func TestDescriptionTextAroundWithheldImage(t *testing.T) {
	img := `<img src="` + cdn(pendingKey) + `" />`
	text := `<p><` + img + `script>alert(1)<` + img + `/script></p>`
	d, _ := descDeps(false)
	if got, want := served(t, d, descItem(text), allLevels), `<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>`; got != want {
		t.Errorf("served\n got %s\nwant %s", got, want)
	}
}

// A uuid one linked row keeps and another withholds is withheld.
func TestDescriptionSharedKeyWithheld(t *testing.T) {
	d, _ := descDepsRows(false, descImageRow(1, sharedKey, "Scanned"), descImageRow(2, sharedKey, "Pending"))
	text := `<img src="` + cdn(sharedKey) + `" /><a href="` + cdn(sharedKey) + `">x</a>`
	if got := served(t, d, descItem(text), allLevels); got != `<a>x</a>` {
		t.Fatalf("served %s", got)
	}
}

// A withheld row whose url is not a uuid is matched by substring, as Node's bodyMediaMatcher does.
func TestDescriptionLegacyURLWithheld(t *testing.T) {
	legacy := "https://legacy.example.test/images/old-picture.png"
	d, _ := descDepsRows(false, descImageRow(1, keptKey, "Scanned"), descImageRow(2, legacy, "Pending"))
	// The kept image passes the precheck, which (as Node's) looks for media and uuids only.
	keptImg := `<img src="` + cdn(keptKey) + `" />`
	text := keptImg + `<a href="` + legacy + `">old</a><a href="https://legacy.example.test/other.png">other</a>`
	want := keptImg + `<a>old</a><a href="https://legacy.example.test/other.png">other</a>`
	if got := served(t, d, descItem(text), allLevels); got != want {
		t.Fatalf("served\n got %s\nwant %s", got, want)
	}
}

// A link to an unlinked image on any host Node reads as site media loses its href.
func TestDescriptionSiteHostLinks(t *testing.T) {
	for _, host := range []string{"s3.wasabisys.com", "civitai-prod.s3.amazonaws.com", "images.example.test", "cdn.civitai.red"} {
		text := `<a href="https://` + host + `/acct_1/` + unlinkedKey + `/x.jpeg">x</a>`
		d, _ := descDeps(false)
		d.Config.ImageLocation = "https://images.example.test"
		if got := served(t, d, descItem(text), allLevels); got != `<a>x</a>` {
			t.Errorf("%s: served %s", host, got)
		}
	}
}

// The site host lists are Node's: CIVITAI_IMAGE_HOSTS and isValidCivitaiImageUrl's allowedHosts.
func TestSiteHostsAreNodes(t *testing.T) {
	for _, c := range []struct {
		file, pattern string
		got           []string
	}{
		{"../../../../src/server/schema/blocks/civitai-image-url.ts", `CIVITAI_IMAGE_HOSTS = \[([^\]]*)\]`, civitaiImageHosts},
		{"../../../../src/utils/article-helpers.ts", `const allowedHosts = \[([^\]]*)\]`, validImageURLHosts},
	} {
		src, err := os.ReadFile(c.file)
		if err != nil {
			t.Fatal(err)
		}
		m := regexp.MustCompile(c.pattern).FindSubmatch(src)
		if m == nil {
			t.Fatalf("%s: no host list", c.file)
		}
		var node []string
		for _, q := range regexp.MustCompile(`'([^']+)'`).FindAllSubmatch(m[1], -1) {
			node = append(node, string(q[1]))
		}
		if strings.Join(node, ",") != strings.Join(c.got, ",") {
			t.Errorf("%s: Node %v, Go %v", c.file, node, c.got)
		}
	}
}

// Deep raw-text nesting is filtered within a bounded cost, and media below the depth cap is withheld.
func TestDescriptionRawTextDeepNesting(t *testing.T) {
	const depth = 5000
	text := strings.Repeat("<iframe>", depth) + `<img src="` + cdn(pendingKey) + `" />` + strings.Repeat("</iframe>", depth)
	d, _ := descDeps(false)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	got := served(t, d, descItem(text), allLevels)
	runtime.ReadMemStats(&after)
	if strings.Contains(got, pendingKey) {
		t.Errorf("withheld image served at depth %d", depth)
	}
	if alloc := after.TotalAlloc - before.TotalAlloc; alloc > uint64(64*len(text)) {
		t.Errorf("allocated %d bytes for a %d-byte description", alloc, len(text))
	}
}

// A self-closed raw-text element still reads its following text as raw text: that text is filtered.
func TestDescriptionSelfClosedRawTextElement(t *testing.T) {
	for _, tag := range []string{"iframe", "xmp", "plaintext"} {
		text := `<` + tag + `/><img src="` + cdn(pendingKey) + `" /><img src="` + cdn(keptKey) + `" />`
		want := `<` + tag + `><img src="` + cdn(keptKey) + `" />`
		d, _ := descDeps(false)
		if got := served(t, d, descItem(text), allLevels); got != want {
			t.Errorf("%s: served\n got %s\nwant %s", tag, got, want)
		}
	}
}

// A non-ASCII or punycode host is treated as a site host, so a link naming an unlinked image there
// loses its href (Node's URL parser maps a fullwidth host to ASCII).
func TestDescriptionNonASCIIHostLinks(t *testing.T) {
	for _, host := range []string{"ｉｍａｇｅ.ｃｉｖｉｔａｉ.ｃｏｍ", "xn--image-xyz.example.test"} {
		text := `<a href="https://` + host + `/acct_1/` + unlinkedKey + `/x.jpeg">x</a>`
		d, _ := descDeps(false)
		if got := served(t, d, descItem(text), allLevels); got != `<a>x</a>` {
			t.Errorf("%s: served %s", host, got)
		}
	}
	d, _ := descDeps(false)
	plain := `<a href="https://example.test/acct_1/` + unlinkedKey + `/x.jpeg">x</a>`
	if got := served(t, d, descItem(plain), allLevels); got != plain {
		t.Errorf("off-site ASCII host: served %s", got)
	}
}

// A minor model's flag counts as its description images' own: its mature image is withheld from a
// mature reader, its PG image and a non-minor model's mature image are served.
func TestDescriptionMinorModel(t *testing.T) {
	for _, c := range []struct {
		name       string
		modelMinor bool
		nsfwLevel  int64
		shown      bool
	}{
		{"minor model, R image", true, 4, false},
		{"non-minor model, R image", false, 4, true},
		{"minor model, PG image", true, 1, true},
	} {
		row := descImageRow(1, keptKey, "Scanned")
		row["nsfwLevel"], row["modelMinor"], row["modelRestricted"] = c.nsfwLevel, c.modelMinor, false
		d, _ := descDepsRows(false, row)
		got := served(t, d, descItem(`<img src="`+cdn(keptKey)+`" />`), allLevels)
		if strings.Contains(got, keptKey) != c.shown {
			t.Errorf("%s: served %q", c.name, got)
		}
	}
}
