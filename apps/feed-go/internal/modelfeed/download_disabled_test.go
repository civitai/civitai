package modelfeed

import (
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// `downloadDisabled` (DESIGN.md §15.2.30) has no switch: Node no longer answers model.getAll, so a
// hand-back would be a 503.
func TestDownloadDisabledParse(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"json":{"downloadDisabled":true}}`:  true,
		`{"json":{"downloadDisabled":false}}`: false,
		`{"json":{}}`:                         false,
	} {
		in, err := parseWith(t, raw, Ports{})
		if err != nil || in.DownloadDisabled != want {
			t.Errorf("%s: %+v, %v; want %v", raw, in, err, want)
		}
	}
	for _, raw := range []string{`{"json":{"downloadDisabled":null}}`, `{"json":{"downloadDisabled":"true"}}`, `{"json":{"downloadDisabled":1}}`} {
		_, err := parseWith(t, raw, Ports{})
		if fallback.Reason(err) != "input-invalid" || refusedKey(err) != "Invalid input: downloadDisabled" {
			t.Errorf("%s: %v (%q), want the schema's refusal", raw, err, fallback.Reason(err))
		}
	}
}

const (
	downloadDisabledHead   = `EXISTS (SELECT 1 FROM "ModelVersion" ddmv WHERE ddmv."modelId" = m.id AND ddmv.status = 'Published'::"ModelStatus" AND ddmv."usageControl" != 'Download'::"ModelUsageControl"`
	downloadDisabledPublic = downloadDisabledHead + ` AND ddmv.availability = 'Public'::"Availability")`
	downloadDisabledPlain  = downloadDisabledHead + `)`
)

// The filter adds exactly its clause, for a moderator only, and binds nothing.
func TestBuildDownloadDisabled(t *testing.T) {
	for _, c := range []struct {
		name             string
		mod, hidePrivate bool
		clause           string // "" = the statement is unchanged
	}{
		{"moderator, private models hidden", true, true, downloadDisabledPublic},
		{"moderator, private models shown", true, false, downloadDisabledPlain},
		{"signed-in non-moderator", false, true, ""},
	} {
		base := PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, ViewerID: 3, IsModerator: c.mod,
			HidePrivate: c.hidePrivate, Downloadable: true, FeaturedModelIDs: []int{7, 8}}
		plain := build(t, base)
		q := base
		q.DownloadDisabled = true
		got := build(t, q)
		if !reflect.DeepEqual(got.Args, plain.Args) {
			t.Errorf("%s: args %v, want the plain query's %v", c.name, got.Args, plain.Args)
		}
		gotText, plainText := norm(got.Text), norm(plain.Text)
		if c.clause == "" {
			if gotText != plainText {
				t.Errorf("%s: statement changed:\n%s\nwant\n%s", c.name, gotText, plainText)
			}
			continue
		}
		inserted := c.clause + ` AND `
		if strings.Count(gotText, inserted) != 1 || strings.Replace(gotText, inserted, "", 1) != plainText {
			t.Errorf("%s: want %q added once and nothing else:\n%s\nplain\n%s", c.name, inserted, gotText, plainText)
		}
	}
}

func TestServeDownloadDisabledReachesQuery(t *testing.T) {
	for _, c := range []struct {
		name   string
		viewer *Viewer
		want   int
	}{
		{"moderator", &Viewer{ID: 3, IsModerator: true}, 1},
		{"signed in", &Viewer{ID: 3}, 0},
		{"signed out", nil, 0},
	} {
		e := newEnv([]testRow{})
		in := baseInput()
		in.DownloadDisabled = true
		if _, err := serve(t, e, in, c.viewer); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if len(e.queries) != 1 {
			t.Fatalf("%s: %d page queries, want 1", c.name, len(e.queries))
		}
		if got := strings.Count(norm(e.queries[0]), downloadDisabledPublic); got != c.want {
			t.Errorf("%s: clause %d times, want %d:\n%s", c.name, got, c.want, norm(e.queries[0]))
		}
	}
}

// Node's getModelsRaw, which other procedures still run, holds the same clause behind the same gate.
func TestDownloadDisabledNodeSourcePinned(t *testing.T) {
	b, err := os.ReadFile("../../../../src/server/services/model.service.ts")
	if err != nil {
		t.Fatal(err)
	}
	const want = "if (downloadDisabled && isModerator) { AND.push( Prisma.sql`EXISTS (" +
		` SELECT 1 FROM "ModelVersion" ddmv WHERE ddmv."modelId" = m.id AND ddmv.status = 'Published'::"ModelStatus" AND ddmv."usageControl" != 'Download'::"ModelUsageControl" ` +
		"${ hidePrivateModels || publicVersionsOnly ? Prisma.sql`AND ddmv.availability = 'Public'::\"Availability\"` : Prisma.empty } )` ); }"
	if !strings.Contains(wsRun.ReplaceAllString(string(b), " "), want) {
		t.Errorf("getModelsRaw no longer has\n%s", want)
	}
}
