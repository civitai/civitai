package commentv3

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// rawInput is an input object as trpc.ParseInput returns it (numbers as json.Number).
func rawInput(t *testing.T, s string) map[string]any {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

// getCommentSectionSchema's parse: the default sort, the transport keys stripped; everything the
// schema refuses or this port does not model handed back by name.
func TestParseInput(t *testing.T) {
	for _, c := range []struct {
		in     string
		want   Input
		reason string
	}{
		{`{"entityType":"image","entityId":12}`, Input{Entity: Entity{"image", 12}, Sort: SortOldest}, ""},
		{`{"entityType":"model","entityId":3,"sort":"Most Reactions","cursor":"3_800","hidden":true,"direction":"forward","authed":true}`,
			Input{Entity: Entity{"model", 3}, Sort: SortMostReactions, Cursor: "3_800", Hidden: true}, ""},
		{`{"entityType":"image","entityId":12.0,"sort":"Newest","hidden":false,"cursor":""}`, Input{Entity: Entity{"image", 12}, Sort: SortNewest}, ""},
		{`{"entityType":"image","entityId":2147483647}`, Input{Entity: Entity{"image", 2147483647}, Sort: SortOldest}, ""},
		{`{"entityType":"image","entityId":12,"limit":5}`, Input{}, "input-unknown-key"},
		{`{"entityType":"article","entityId":12}`, Input{}, ReasonEntityOther},
		{`{"entityType":"nope","entityId":12}`, Input{}, ReasonEntityOther},
		{`{"entityType":"image","entityId":2147483648}`, Input{}, ReasonEntityRange},
		{`{"entityId":12}`, Input{}, "input-invalid"},
		{`{"entityType":"image"}`, Input{}, "input-invalid"},
		{`{"entityType":"image","entityId":0}`, Input{}, "input-invalid"},
		{`{"entityType":"image","entityId":1.5}`, Input{}, "input-invalid"},
		{`{"entityType":"image","entityId":"12"}`, Input{}, "input-invalid"},
		{`{"entityType":"image","entityId":12,"sort":"Top"}`, Input{}, "input-invalid"},
		{`{"entityType":"image","entityId":12,"sort":null}`, Input{}, "input-invalid"},
		{`{"entityType":"image","entityId":12,"cursor":null}`, Input{}, "input-invalid"},
		{`{"entityType":"image","entityId":12,"cursor":"` + strings.Repeat("7", 65) + `"}`, Input{}, "input-invalid"},
		{`{"entityType":"image","entityId":12,"cursor":"é_1"}`, Input{}, "input-invalid"},
		{`{"entityType":"image","entityId":12,"hidden":"true"}`, Input{}, "input-invalid"},
	} {
		got, err := ParseInput(rawInput(t, c.in))
		if c.reason != "" {
			if fallback.Reason(err) != c.reason {
				t.Errorf("%s: %v, want the %s hand-back", c.in, err, c.reason)
			}
			continue
		}
		if err != nil || got != c.want {
			t.Errorf("%s: %+v %v, want %+v", c.in, got, err, c.want)
		}
	}
	// The cap is the schema's 64, inclusive.
	if _, err := ParseInput(rawInput(t, `{"entityType":"image","entityId":12,"cursor":"`+strings.Repeat("7", 64)+`"}`)); err != nil {
		t.Errorf("a 64-character cursor: %v", err)
	}
}

// boundExcludedUserIds: hidden, then blocked-by (dropped on the viewer's own content), then blocked,
// each once, the tail cut past 30000 (the viewer's own blocked list goes first).
func TestBoundExcludedUserIDs(t *testing.T) {
	if got := BoundExcludedUserIDs([]int{5, 6}, []int{6, 7}, []int{8, 5}, false); !reflect.DeepEqual(got, []int{5, 6, 7, 8}) {
		t.Errorf("not the owner: %v", got)
	}
	if got := BoundExcludedUserIDs([]int{5, 6}, []int{6, 7}, []int{8, 5}, true); !reflect.DeepEqual(got, []int{5, 6, 8}) {
		t.Errorf("the owner: %v", got)
	}
	if got := BoundExcludedUserIDs(nil, nil, nil, false); got == nil || len(got) != 0 {
		t.Errorf("none: %#v, want an empty list", got)
	}
	big := func(from, n int) []int {
		out := make([]int, n)
		for i := range out {
			out[i] = from + i
		}
		return out
	}
	got := BoundExcludedUserIDs(big(1, 20000), big(100001, 15000), big(200001, 5), false)
	if len(got) != 30000 {
		t.Fatalf("over the cap: %d ids, want 30000", len(got))
	}
	if got[19999] != 20000 || got[20000] != 100001 || got[29999] != 110000 {
		t.Fatalf("over the cap: the hidden list then the blocked-by list, in order; got %d, %d, %d at 19999, 20000, 29999", got[19999], got[20000], got[29999])
	}
	if slices.Contains(got, 200001) || slices.Contains(got, 110001) {
		t.Errorf("over the cap: the tail was kept")
	}
}

// isModelVisibleTo for a viewer who is not a moderator.
func TestModelVisibleTo(t *testing.T) {
	for _, c := range []struct {
		status string
		owner  int
		poi    bool
		viewer int
		want   bool
	}{
		{"Published", 50, false, 1, true},
		{"Published", 50, true, 1, false},
		{"Published", 1, true, 1, true},
		{"Draft", 50, false, 1, false},
		{"Draft", 1, false, 1, true},
		{"Draft", 1, true, 1, true},
		{"Unpublished", 50, false, 1, false},
		{"Published", 0, true, 0, false},
	} {
		if got := ModelVisibleTo(c.status, c.owner, c.poi, c.viewer); got != c.want {
			t.Errorf("%+v: %v", c, got)
		}
	}
}

// The window, with five minutes of clock skew either side, measured at both edges and in the middle.
func TestShowcaseMayBeLive(t *testing.T) {
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	end := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		at   time.Time
		want bool
	}{
		{start.Add(-5*time.Minute - time.Nanosecond), false},
		{start.Add(-5 * time.Minute), true},
		{start.Add(15 * 24 * time.Hour), true},
		{end.Add(5*time.Minute - time.Nanosecond), true},
		{end.Add(5 * time.Minute), false},
		{time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC), false},
	} {
		if got := ShowcaseMayBeLive(c.at); got != c.want {
			t.Errorf("%s: %v, want %v", c.at, got, c.want)
		}
	}
}

func nodeRepoFile(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", filepath.FromSlash(rel))) //nolint:gosec // G304: a fixed path in this repo
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	return string(b)
}

// SHOWCASE_EVENT's dates are still the two this port mirrors: read from the source, so a moved date
// or a new showcase event fails here rather than serving a live window's hats as null.
func TestShowcaseWindowMirrorsNode(t *testing.T) {
	src := nodeRepoFile(t, "src/shared/constants/showcase-hat.constants.ts")
	m := regexp.MustCompile(`(?s)export const SHOWCASE_EVENT = \{\s*name: (\w+),\s*startDate: (\w+),\s*endDate: (\w+),\s*\} as const;`).FindStringSubmatch(src)
	if m == nil {
		t.Fatal("showcase-hat.constants.ts: SHOWCASE_EVENT is no longer `{ name, startDate, endDate }` of three constants: mirror it by hand and extend this test")
	}
	if m[1] != "BIRTHDAY_2026_EVENT" || m[2] != "BIRTHDAY_2026_STARTS_AT" || m[3] != "BIRTHDAY_2026_ENDS_AT" {
		t.Fatalf("SHOWCASE_EVENT is %v: another event; mirror its dates", m[1:])
	}
	dates := map[string]time.Time{}
	for _, d := range regexp.MustCompile(`(?m)^export const (\w+) = new Date\('([^']+)'\);`).FindAllStringSubmatch(nodeRepoFile(t, "src/shared/constants/birthday2026.constants.ts"), -1) {
		v, err := time.Parse(time.RFC3339Nano, d[2])
		if err != nil {
			t.Fatal(err)
		}
		dates[d[1]] = v
	}
	// And outside the window Node reads no hat at all: getShowcaseHatsForUsers returns `{}` first.
	reader := strings.Join(strings.Fields(nodeRepoFile(t, "src/server/events/showcase-hat.ts")), " ")
	if !strings.Contains(reader, "if (!ids.length || !isShowcaseLive(now)) return {};") {
		t.Error("showcase-hat.ts: getShowcaseHatsForUsers no longer answers {} outside isShowcaseLive: showcaseHat is not null there; port it")
	}
	if !dates[m[2]].Equal(showcaseStart) || !dates[m[3]].Equal(showcaseEnd) {
		t.Errorf("Node's window [%s, %s), mirrored [%s, %s)", dates[m[2]], dates[m[3]], showcaseStart, showcaseEnd)
	}
}

// routeGolden is the parts of testdata/golden/comment-section-route this package reads.
type routeGolden struct {
	Statements []string `json:"statements"`
	Cases      []struct {
		Name   string `json:"name"`
		Input  string `json:"input"`
		Viewer struct {
			ID int `json:"id"`
		} `json:"viewer"`
		Music   bool          `json:"music"`
		Queries []goldenQuery `json:"queries"`
	} `json:"cases"`
}

// The image visibility statement and its arguments are the ones the real handler sent, for every image
// case (the music flag on and off, two viewers): text whitespace aside, arguments exactly.
func TestImageVisibleStmtIsNodes(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/golden/comment-section-route/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var g routeGolden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	checked := map[bool]int{}
	for _, c := range g.Cases {
		var in struct {
			JSON struct {
				EntityType string `json:"entityType"`
				EntityID   int    `json:"entityId"`
			} `json:"json"`
		}
		if err := json.Unmarshal([]byte(c.Input), &in); err != nil {
			t.Fatal(err)
		}
		if in.JSON.EntityType != "image" {
			continue
		}
		sql, args := imageVisibleStmt(in.JSON.EntityID, c.Viewer.ID, c.Music)
		found := false
		for _, q := range c.Queries {
			text := g.Statements[q.Statement]
			if !strings.Contains(text, `FROM "Image" i`) {
				continue
			}
			found = true
			if normalizeSQL(text) != normalizeSQL(sql) {
				t.Errorf("%s: statement\n got %s\nwant %s", c.Name, normalizeSQL(sql), normalizeSQL(text))
			}
			want, _ := json.Marshal(q.Parameters)
			got, _ := json.Marshal(args)
			if string(got) != string(want) {
				t.Errorf("%s: arguments\n got %s\nwant %s", c.Name, got, want)
			}
		}
		if !found {
			t.Errorf("%s: no image visibility statement recorded", c.Name)
		}
		checked[c.Music]++
	}
	// Positive control: both variants were compared.
	if checked[true] < 2 || checked[false] < 2 {
		t.Fatalf("image cases compared: music on %d, off %d; want at least 2 each", checked[true], checked[false])
	}
}

type fakePrefs struct {
	hidden, blockedBy, blocked []int
	ok                         bool
	err                        error
	asked                      []int
}

func (p *fakePrefs) Lists(_ context.Context, userID int) ([]int, []int, []int, bool, error) {
	p.asked = append(p.asked, userID)
	return p.hidden, p.blockedBy, p.blocked, p.ok, p.err
}

type fakeAuthors struct{ err error }

func (a fakeAuthors) CommentAuthors(context.Context, []int) (map[int]AuthorExtras, error) {
	return map[int]AuthorExtras{}, a.err
}

// failDB fails every statement; Serve must not reach it.
type failDB struct{}

func (failDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("no statement expected")
}

// imageDB answers the image visibility read with owner's row (none when owner is 0), and the page's
// reads with nothing (an empty section).
func imageDB(owner int) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "Image" i`, Rows: func([]any) (*testkit.Rows, error) {
			rows := testkit.NewRows([]string{"id", "userId"})
			if owner != 0 {
				rows.Data = append(rows.Data, []any{int64(12), int64(owner)})
			}
			return rows, nil
		}},
		{Match: `ct.locked`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"topic", "comment"}, []any{nil, false}), nil
		}},
		{Match: `FROM "CommentV3" c`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"id"}), nil
		}},
	}}
}

// Every hand-back Serve answers with, each reached with a case no earlier check refuses.
func TestServeHandBacks(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	image := Input{Entity: Entity{"image", 12}, Sort: SortOldest}
	for _, c := range []struct {
		name   string
		deps   Deps
		req    Request
		reason string
	}{
		{"another entity type", Deps{Replica: failDB{}, Prefs: &fakePrefs{ok: true}},
			Request{Input: Input{Entity: Entity{"article", 1}}, ViewerID: 1, Now: now}, ReasonEntityOther},
		{"inside the showcase window", Deps{Replica: failDB{}, Prefs: &fakePrefs{ok: true}},
			Request{Input: image, ViewerID: 1, Now: showcaseStart.Add(time.Hour)}, ReasonShowcaseWindow},
		{"the image is not visible", Deps{Replica: imageDB(0), Prefs: &fakePrefs{ok: true}, Authors: fakeAuthors{}},
			Request{Input: image, ViewerID: 1, Now: now}, ReasonImageNotVisible},
		{"the owner blocked the viewer", Deps{Replica: imageDB(70), Prefs: &fakePrefs{ok: true, blockedBy: []int{70}}, Authors: fakeAuthors{}},
			Request{Input: image, ViewerID: 1, Now: now}, ReasonOwnerBlocked},
		{"a prefs miss", Deps{Replica: imageDB(50), Prefs: &fakePrefs{}, Authors: fakeAuthors{}},
			Request{Input: image, ViewerID: 1, Now: now}, ReasonPrefsMiss},
		{"a prefs read error", Deps{Replica: imageDB(50), Prefs: &fakePrefs{err: errors.New("down")}, Authors: fakeAuthors{}},
			Request{Input: image, ViewerID: 1, Now: now}, ReasonPrefsUnread},
		{"a cursor the port does not read", Deps{Replica: imageDB(50), Prefs: &fakePrefs{ok: true}, Authors: fakeAuthors{}},
			Request{Input: Input{Entity: Entity{"image", 12}, Sort: SortOldest, Cursor: "garbage"}, ViewerID: 1, Now: now}, ReasonCursor},
	} {
		_, err := Serve(context.Background(), &c.deps, c.req)
		if fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v, want the %s hand-back", c.name, err, c.reason)
		}
	}
	// The viewer's own image is the owner's view: handed back with ServeOwnerView off, even with a
	// blocked-by entry naming themselves (which is no block); answered with it on.
	if _, err := Serve(context.Background(), &Deps{Replica: imageDB(1), Prefs: &fakePrefs{ok: true, blockedBy: []int{1}}, Authors: fakeAuthors{}},
		Request{Input: image, ViewerID: 1, Now: now}); fallback.Reason(err) != ReasonOwnerView {
		t.Errorf("the viewer's own image: %v, want the %s hand-back", err, ReasonOwnerView)
	}
	if _, err := Serve(context.Background(), &Deps{Replica: imageDB(1), Prefs: &fakePrefs{ok: true, blockedBy: []int{1}}, Authors: fakeAuthors{}, ServeOwnerView: true},
		Request{Input: image, ViewerID: 1, Now: now}); err != nil {
		t.Errorf("the viewer's own image with ServeOwnerView: %v, want it answered", err)
	}
	// Someone else's image with an empty section reads, with no counts.
	v, err := Serve(context.Background(), &Deps{Replica: imageDB(50), Prefs: &fakePrefs{ok: true}, Authors: fakeAuthors{}},
		Request{Input: image, ViewerID: 1, Now: now})
	if err != nil {
		t.Fatalf("an empty section: %v", err)
	}
	if got, _ := v.Get("counts"); got != (superjson.Undefined{}) {
		t.Errorf("an image section's counts: %v, want undefined", got)
	}
}
