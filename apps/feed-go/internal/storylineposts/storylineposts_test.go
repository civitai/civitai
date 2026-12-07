package storylineposts

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

var now = time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)

// raw is a tRPC input as trpc.ParseInput hands it over (numbers as json.Number).
func raw(t *testing.T, s string) map[string]any {
	t.Helper()
	d := json.NewDecoder(strings.NewReader(s))
	d.UseNumber()
	var m map[string]any
	if err := d.Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestParseInput(t *testing.T) {
	lvl := func(n int) *int { return &n }
	ok := []struct {
		in   string
		want Input
	}{
		{`{"postIds":[]}`, Input{PostIDs: []int{}}},
		{`{"postIds":[7,3,7],"browsingLevel":0}`, Input{PostIDs: []int{7, 3, 7}, Level: lvl(0)}},
		{`{"postIds":[2147483647],"browsingLevel":2147483647}`, Input{PostIDs: []int{2147483647}, Level: lvl(2147483647)}},
		// `authed` is the key the site's tRPC client adds to a signed-in browser's input
		// (authedCacheBypassLink): the schema strips it whatever its value, so it is ignored.
		{`{"postIds":[4],"authed":true}`, Input{PostIDs: []int{4}}},
		{`{"postIds":[5],"browsingLevel":3,"authed":false}`, Input{PostIDs: []int{5}, Level: lvl(3)}},
	}
	for _, c := range ok {
		got, err := ParseInput(raw(t, c.in))
		if err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %+v (%v), want %+v", c.in, got, err, c.want)
		}
	}
	over := make([]string, MaxIDs+1)
	for i := range over {
		over[i] = "1"
	}
	for in, reason := range map[string]string{
		`{}`:               "input-invalid",
		`{"postIds":null}`: "input-invalid",
		`{"postIds":[` + strings.Join(over, ",") + `]}`: "input-invalid",
		`{"postIds":[-1]}`:                      "input-invalid",
		`{"postIds":[1e400]}`:                   "input-invalid",
		`{"postIds":[true]}`:                    "input-invalid",
		`{"postIds":[1],"browsingLevel":1.5}`:   "input-invalid",
		`{"postIds":[1],"browsingLevel":true}`:  "input-invalid",
		`{"postIds":[1],"authed":true,"x":1}`:   "input-unknown-key",
		`{"postIds":[1],"direction":"forward"}`: "input-unknown-key",
		`{"postIds":[1],"Authed":true}`:         "input-unknown-key",
		`{"authed":true}`:                       "input-invalid",
		`{"postIds":[1,2147483648]}`:            ReasonID,
		`{"postIds":[2147483648,-1]}`:           "input-invalid",
	} {
		_, err := ParseInput(raw(t, in))
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
	}
	// A hundred ids is the schema's max, accepted.
	if _, err := ParseInput(raw(t, `{"postIds":[`+strings.Join(over[:MaxIDs], ",")+`]}`)); err != nil {
		t.Errorf("%d ids: %v, want accepted", MaxIDs, err)
	}
}

// ReaderLevel against literal levels: PG 1, PG13 2, R 4, X 8, XXX 16, Blocked 32; SFW 3, every selectable
// level 31.
func TestReaderLevel(t *testing.T) {
	lvl := func(n int) *int { return &n }
	for _, c := range []struct {
		name      string
		requested *int
		cap       int
		green     bool
		saved     int
		want      int
		readSaved bool
	}{
		{"absent, no cap: the saved level", nil, 0, false, 12, 12, true},
		{"sent, no cap: as sent", lvl(6), 0, false, 12, 6, false},
		{"sent with Blocked, no cap: Blocked dropped", lvl(33), 0, false, 12, 1, false},
		{"sent 0, no cap: 0", lvl(0), 0, false, 12, 0, false},
		{"absent, capped: the cap", nil, 3, false, 12, 3, false},
		{"sent outside the cap: the cap", lvl(4), 3, false, 12, 3, false},
		{"sent across the cap: its part inside", lvl(6), 3, false, 12, 2, false},
		{"green: held to SFW", lvl(31), 3, true, 12, 3, false},
		{"green without a cap: still SFW", lvl(13), 0, true, 12, 1, false},
	} {
		read := false
		got := ReaderLevel(c.requested, c.cap, c.green, func() int { read = true; return c.saved })
		if got != c.want || read != c.readSaved {
			t.Errorf("%s: %d (saved read %v), want %d (%v)", c.name, got, read, c.want, c.readSaved)
		}
	}
}

func TestLevelAllowed(t *testing.T) {
	for _, c := range []struct {
		post, ceiling int
		want          bool
	}{
		{0, 16, false},  // unrated
		{1, 1, true},    // at the ceiling
		{2, 1, false},   // above it
		{5, 4, true},    // R and PG: judged by R
		{9, 4, false},   // X and PG: judged by X
		{33, 16, false}, // Blocked and PG: Blocked is above every ceiling
		{64, 16, false}, // no rating bit
		{16, 16, true},
	} {
		if got := levelAllowed(c.post, c.ceiling); got != c.want {
			t.Errorf("levelAllowed(%d, %d) = %v, want %v", c.post, c.ceiling, got, c.want)
		}
	}
}

func TestRaiseLevel(t *testing.T) {
	for _, c := range []struct{ level, floor, want int }{
		{0, 4, 0},   // unrated stays unrated
		{5, 0, 5},   // no floor
		{1, 4, 4},   // nothing at or above R: R
		{5, 4, 4},   // PG and R: R
		{12, 2, 12}, // R and X above PG13: both
		{3, 2, 2},   // PG and PG13 at PG13: PG13
	} {
		if got := raiseLevel(c.level, c.floor); got != c.want {
			t.Errorf("raiseLevel(%d, %d) = %d, want %d", c.level, c.floor, got, c.want)
		}
	}
}

func TestStoryOutsideLevel(t *testing.T) {
	r := func(level int) *root { return &root{post: &post{nsfwLevel: level}} }
	four := 4
	for _, c := range []struct {
		name  string
		s     storyline
		level int
		want  bool
	}{
		{"chapter 1 inside", storyline{root: r(1), maxNsfwLevel: 16, nsfwLevel: 1}, 3, false},
		{"chapter 1 outside", storyline{root: r(8), maxNsfwLevel: 16, nsfwLevel: 1}, 3, true},
		{"chapter 1 Blocked: the ceiling", storyline{root: r(32), maxNsfwLevel: 4, nsfwLevel: 1}, 3, true},
		{"chapter 1 unrated: the ceiling", storyline{root: r(0), maxNsfwLevel: 2, nsfwLevel: 1}, 3, false},
		{"no chapter 1: the ceiling", storyline{maxNsfwLevel: 8, nsfwLevel: 1}, 3, true},
		{"title rating raises it", storyline{root: r(1), maxNsfwLevel: 16, nsfwLevel: 4}, 3, true},
		{"moderator rating over the title's", storyline{root: r(1), maxNsfwLevel: 16, nsfwLevel: 1, moderatorNsfwLevel: &four}, 3, true},
		{"level 0 reads nothing", storyline{root: r(1), maxNsfwLevel: 16, nsfwLevel: 1}, 0, true},
	} {
		if got := storyOutsideLevel(&c.s, c.level); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

func TestRootHidden(t *testing.T) {
	before, after := now.Add(-time.Hour), now.Add(time.Hour)
	at := now
	p := func(f func(*post)) *post {
		x := &post{nsfwLevel: 1, publishedAt: &before}
		f(x)
		return x
	}
	same := func(*post) {}
	for _, c := range []struct {
		name string
		r    *root
		want bool
	}{
		{"no chapter 1", nil, false},
		{"visible", &root{post: p(same)}, false},
		{"post gone", &root{}, true},
		{"removed", &root{removed: true, post: p(same)}, true},
		{"post taken down", &root{post: p(func(x *post) { x.tosViolation = true })}, true},
		{"author banned", &root{post: p(func(x *post) { x.banned = true })}, true},
		{"author deleted", &root{post: p(func(x *post) { x.deleted = true })}, true},
		{"Blocked", &root{post: p(func(x *post) { x.nsfwLevel = 32 })}, true},
		{"unpublished", &root{post: p(func(x *post) { x.publishedAt = nil })}, true},
		{"published exactly now", &root{post: p(func(x *post) { x.publishedAt = &at })}, true},
		{"published later", &root{post: p(func(x *post) { x.publishedAt = &after })}, true},
		{"unrated", &root{post: p(func(x *post) { x.nsfwLevel = 0 })}, true},
	} {
		if got := rootHidden(c.r, now); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// The statements' text and arguments, literal (Kysely's and Prisma.sql's; the golden fixtures hold the
// same text as Node sends it).
func TestStatementText(t *testing.T) {
	sql, args := ChaptersSQL([]int{9, 4, 9})
	if want := `select "StorylineChapter"."id", "StorylineChapter"."postId", "StorylineChapter"."depth", "StorylineChapter"."removedAt", "StorylineChapter"."storylineId" from "StorylineChapter" where "StorylineChapter"."postId" in ($1, $2, $3)`; sql != want {
		t.Errorf("chapters:\n got %s\nwant %s", sql, want)
	}
	if !reflect.DeepEqual(args, []any{9, 4, 9}) {
		t.Errorf("chapters args %v", args)
	}
	sql, args = RootsSQL([]int{5, 6})
	if want := `select "StorylineChapter"."id", "StorylineChapter"."postId", "StorylineChapter"."removedAt", "StorylineChapter"."storylineId" from "StorylineChapter" where "StorylineChapter"."depth" = $1 and "StorylineChapter"."storylineId" in ($2, $3)`; sql != want {
		t.Errorf("roots:\n got %s\nwant %s", sql, want)
	}
	if !reflect.DeepEqual(args, []any{0, 5, 6}) {
		t.Errorf("roots args %v", args)
	}
	sql, _ = StorylinesSQL([]int{5})
	if !strings.HasSuffix(sql, `from "Storyline" inner join "User" on "User"."id" = "Storyline"."userId" where "Storyline"."id" in ($1)`) {
		t.Errorf("storylines: %s", sql)
	}
	sql, _ = PostsSQL([]int{5, 7})
	if !strings.HasSuffix(sql, `from "Post" inner join "User" on "User"."id" = "Post"."userId" where "Post"."id" in ($1, $2)`) {
		t.Errorf("posts: %s", sql)
	}
	_, args = ParticipatingSQL([]int{11, 12}, 7001)
	if !reflect.DeepEqual(args, []any{[]int32{11, 12}, 7001, 7001}) {
		t.Errorf("participating args %v", args)
	}
}

// world is a replica: per table, rows in the column order each statement selects.
type world struct {
	chapters   [][]any // id, postId, depth, removedAt, storylineId
	storylines [][]any // id, title, userId, maxNsfwLevel, minorByScan, tosViolation, nsfwLevel, moderatorNsfwLevel, ownerBannedAt, ownerDeletedAt
	roots      [][]any // id, postId, removedAt, storylineId
	posts      [][]any // id, nsfwLevel, userId, tosViolation, publishedAt, authorBannedAt, authorDeletedAt
	joined     []int   // the storylines the participation statement answers
}

// db is the replica over w, recording each statement's name in sent. readChapters sends the storylines
// and roots statements concurrently, so the record is locked.
func (w world) db(sent *[]string) *testkit.DB {
	var mu sync.Mutex
	rows := func(name string, cols []string, data [][]any) testkit.Route {
		return testkit.Route{SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
			mu.Lock()
			*sent = append(*sent, name)
			mu.Unlock()
			r := testkit.NewRows(cols)
			r.Data = data
			return r, nil
		}}
	}
	ch := rows("chapters", []string{"id", "postId", "depth", "removedAt", "storylineId"}, w.chapters)
	ch.Match = `"StorylineChapter"."postId" in`
	st := rows("storylines", []string{"id", "title", "userId", "maxNsfwLevel", "minorByScan", "tosViolation", "nsfwLevel", "moderatorNsfwLevel", "ownerBannedAt", "ownerDeletedAt"}, w.storylines)
	st.Match = `from "Storyline" inner join`
	rt := rows("roots", []string{"id", "postId", "removedAt", "storylineId"}, w.roots)
	rt.Match = `"StorylineChapter"."depth" = $1`
	po := rows("posts", []string{"id", "nsfwLevel", "userId", "tosViolation", "publishedAt", "authorBannedAt", "authorDeletedAt"}, w.posts)
	po.Match = `from "Post" inner join`
	joined := make([][]any, len(w.joined))
	for i, id := range w.joined {
		joined[i] = []any{id}
	}
	pa := rows("participating", []string{"storylineId"}, joined)
	pa.Match = `unnest($1::int[])`
	return &testkit.DB{Routes: []testkit.Route{ch, st, rt, po, pa}}
}

// prefs is a HiddenPrefs answering lists, counting its reads.
type prefs struct {
	hidden, blockedBy, blocked []int
	miss                       bool
	err                        error
	reads                      int
}

func (p *prefs) Lists(context.Context, int) ([]int, []int, []int, bool, error) {
	p.reads++
	return p.hidden, p.blockedBy, p.blocked, !p.miss, p.err
}

const viewer = 7001

var published = now.Add(-24 * time.Hour)

// story is a storyline row owned by owner, every level allowed, title t.
func story(id, owner int, t string) []any {
	return []any{id, t, owner, 16, false, false, 1, nil, nil, nil}
}

// pg is a published, rated post row.
func pg(id, author int) []any { return []any{id, 1, author, false, published, nil, nil} }

// serve is Serve over w and p for the viewer, every level read, as superjson; the statements sent.
func serve(t *testing.T, w world, p *prefs, postIDs []int) (string, []string, error) {
	t.Helper()
	var sent []string
	d := &Deps{Replica: w.db(&sent)}
	if p != nil {
		d.Hidden = p
	}
	v, err := Serve(context.Background(), d, Request{PostIDs: postIDs, Level: 31, ViewerID: viewer, Now: now})
	if err != nil {
		return "", sent, err
	}
	b, err := superjson.Serialize(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b), sent, nil
}

// No ids is `{}` with nothing read; ids that are no chapter are one statement and `{}`, the hash unread.
func TestServeNoChapters(t *testing.T) {
	p := &prefs{}
	got, sent, err := serve(t, world{}, p, nil)
	if err != nil || got != `{"json":{}}` || len(sent) != 0 || p.reads != 0 {
		t.Errorf("no ids: %s %v (%v), %d hash reads; want {} and nothing read", got, sent, err, p.reads)
	}
	got, sent, err = serve(t, world{}, p, []int{5, 6})
	if err != nil || got != `{"json":{}}` || !reflect.DeepEqual(sent, []string{"chapters"}) || p.reads != 0 {
		t.Errorf("no chapter: %s %v (%v), %d hash reads; want {} after the chapters statement alone", got, sent, err, p.reads)
	}
}

// The hash is read only when a chapter's answer depends on it: one with its post, not removed, in a
// storyline the viewer does not own. A chapter in the viewer's own storyline, a removed one and one
// without its post read nothing; the hash's lists are then never consulted (a miss is not handed back).
func TestServeReadsHiddenPrefsOnlyWhenNeeded(t *testing.T) {
	base := world{
		storylines: [][]any{story(1, viewer, "Own"), story(2, 9002, "Theirs")},
		roots:      [][]any{{100, 100, nil, 1}, {200, 200, nil, 2}},
		posts:      [][]any{pg(10, 9010), pg(20, 9020), pg(100, viewer), pg(200, 9002)},
	}
	for _, c := range []struct {
		name     string
		chapters [][]any
		reads    int
		want     string
	}{
		{"own storyline", [][]any{{11, 10, 1, nil, 1}}, 0, `{"json":{"10":{"chapterId":11,"depth":1,"storylineId":1,"title":"Own"}}}`},
		{"removed chapter", [][]any{{21, 20, 1, published, 2}}, 0, `{"json":{}}`},
		{"post gone", [][]any{{22, 99, 1, nil, 2}}, 0, `{"json":{}}`},
		{"another's storyline", [][]any{{21, 20, 1, nil, 2}}, 1, ``},
	} {
		w := base
		w.chapters = c.chapters
		p := &prefs{miss: true}
		got, _, err := serve(t, w, p, []int{10, 20, 99})
		if p.reads != c.reads {
			t.Errorf("%s: %d hash reads, want %d", c.name, p.reads, c.reads)
		}
		if c.reads > 0 {
			if fallback.Reason(err) != ReasonHiddenPrefsMiss {
				t.Errorf("%s: %v, want %s", c.name, err, ReasonHiddenPrefsMiss)
			}
			continue
		}
		if err != nil || got != c.want {
			t.Errorf("%s: %s (%v), want %s", c.name, got, err, c.want)
		}
	}
}

// The excluded users: the hidden list uncapped, the two block lists held to MAX_EXCLUDED_USER_IDS
// distinct ids (more is handed back), a block either way hiding the owner's storylines.
func TestServeExcludedUsers(t *testing.T) {
	w := world{
		chapters:   [][]any{{11, 10, 1, nil, 1}, {21, 20, 1, nil, 2}, {31, 30, 1, nil, 3}, {41, 40, 1, nil, 4}},
		storylines: [][]any{story(1, 9001, "One"), story(2, 9002, "Two"), story(3, 9003, "Three"), story(4, 9004, "Four")},
		roots:      [][]any{{100, 100, nil, 1}, {200, 200, nil, 2}, {300, 300, nil, 3}, {400, 400, nil, 4}},
		posts:      [][]any{pg(10, 1), pg(20, 1), pg(30, 1), pg(40, 1), pg(100, 9001), pg(200, 9002), pg(300, 9003), pg(400, 9004)},
	}
	ids := []int{10, 20, 30, 40}
	got, _, err := serve(t, w, &prefs{hidden: []int{9001}, blockedBy: []int{9002}, blocked: []int{9003}}, ids)
	if want := `{"json":{"40":{"chapterId":41,"depth":1,"storylineId":4,"title":"Four"}}}`; err != nil || got != want {
		t.Errorf("hidden, blocked by, blocked: %s (%v), want %s", got, err, want)
	}
	many := func(n, from int) []int {
		out := make([]int, n)
		for i := range out {
			out[i] = from + i
		}
		return out
	}
	// 30 000 distinct blocked ids across the two lists (one in both): served; the hidden list's size is
	// not capped.
	_, _, err = serve(t, w, &prefs{hidden: many(40000, 100000), blockedBy: many(15000, 200000), blocked: many(15001, 214999)}, ids)
	if err != nil {
		t.Errorf("30000 distinct blocked ids: %v, want served", err)
	}
	_, _, err = serve(t, w, &prefs{blockedBy: many(15001, 200000), blocked: many(15000, 300000)}, ids)
	if fallback.Reason(err) != ReasonExcludedCap {
		t.Errorf("30001 distinct blocked ids: %v, want %s", err, ReasonExcludedCap)
	}
	_, _, err = serve(t, w, &prefs{err: errors.New("cache down")}, ids)
	if fallback.Reason(err) != ReasonHiddenPrefsFailed {
		t.Errorf("failed read: %v, want %s", err, ReasonHiddenPrefsFailed)
	}
	_, _, err = serve(t, w, nil, ids)
	if fallback.Reason(err) != ReasonHiddenPrefsMiss {
		t.Errorf("no reader: %v, want %s", err, ReasonHiddenPrefsMiss)
	}
}

// A storyline whose owner is banned, or deleted, is hidden on that alone (chapter 1 by someone else,
// visible; the owner neither blocked nor hidden); the control beside it is shown.
func TestServeOwnerBannedOrDeleted(t *testing.T) {
	banned := story(2, 9002, "Owner banned")
	banned[8] = published
	deleted := story(3, 9003, "Owner deleted")
	deleted[9] = published
	w := world{
		chapters:   [][]any{{11, 10, 1, nil, 1}, {21, 20, 1, nil, 2}, {31, 30, 1, nil, 3}},
		storylines: [][]any{story(1, 9001, "Control"), banned, deleted},
		roots:      [][]any{{100, 100, nil, 1}, {200, 200, nil, 2}, {300, 300, nil, 3}},
		posts:      [][]any{pg(10, 1), pg(20, 1), pg(30, 1), pg(100, 9100), pg(200, 9100), pg(300, 9100)},
	}
	got, sent, err := serve(t, w, &prefs{}, []int{10, 20, 30})
	if want := `{"json":{"10":{"chapterId":11,"depth":1,"storylineId":1,"title":"Control"}}}`; err != nil || got != want {
		t.Errorf("%s (%v), want %s", got, err, want)
	}
	for _, name := range sent {
		if name == "participating" {
			t.Errorf("participation statement sent; every chapter 1 is visible")
		}
	}
}

// The participation statement names, once each in chapter order, the storylines the viewer does not own
// whose chapter 1 hides them, and only when there is one; its answer is what lets a hidden one through.
func TestServeParticipating(t *testing.T) {
	unpublished := []any{900, 1, 9900, false, nil, nil, nil}
	w := world{
		chapters: [][]any{{11, 10, 1, nil, 1}, {21, 20, 1, nil, 2}, {12, 12, 2, nil, 1}, {31, 30, 1, nil, 3}},
		storylines: [][]any{story(1, 9001, "Hidden start, joined"), story(2, 9002, "Hidden start"),
			story(3, viewer, "Own hidden start")},
		roots:  [][]any{{100, 900, nil, 1}, {200, 900, nil, 2}, {300, 900, nil, 3}},
		posts:  [][]any{pg(10, 1), pg(12, 1), pg(20, 1), pg(30, 1), unpublished},
		joined: []int{1},
	}
	var sent []string
	var gotArgs []any
	db := w.db(&sent)
	db.Routes[4].SQLRows = func(sql string, args []any) (*testkit.Rows, error) {
		gotArgs = args
		r := testkit.NewRows([]string{"storylineId"})
		r.Data = [][]any{{1}}
		return r, nil
	}
	v, err := Serve(context.Background(), &Deps{Replica: db, Hidden: &prefs{}}, Request{PostIDs: []int{10, 12, 20, 30}, Level: 31, ViewerID: viewer, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	if want := []any{[]int32{1, 2}, viewer, viewer}; !reflect.DeepEqual(gotArgs, want) {
		t.Errorf("participation args %v, want %v", gotArgs, want)
	}
	b, _ := superjson.Serialize(v)
	if want := `{"json":{"10":{"chapterId":11,"depth":1,"storylineId":1,"title":"Hidden start, joined"},"12":{"chapterId":12,"depth":2,"storylineId":1,"title":"Hidden start, joined"},"30":{"chapterId":31,"depth":1,"storylineId":3,"title":"Own hidden start"}}}`; string(b) != want {
		t.Errorf("answer\n got %s\nwant %s", b, want)
	}
	// Every chapter 1 visible: no participation statement.
	w.posts[4] = pg(900, 9900)
	sent = nil
	if _, err := Serve(context.Background(), &Deps{Replica: w.db(&sent), Hidden: &prefs{}}, Request{PostIDs: []int{10}, Level: 31, ViewerID: viewer, Now: now}); err != nil {
		t.Fatal(err)
	}
	if want := []string{"chapters", "storylines", "roots", "posts"}; !sameSet(sent, want) {
		t.Errorf("statements %v, want %v", sent, want)
	}
}

func sameSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	m := map[string]int{}
	for _, x := range a {
		m[x]++
	}
	for _, x := range b {
		m[x]--
	}
	for _, n := range m {
		if n != 0 {
			return false
		}
	}
	return true
}

// A title superjson writes otherwise is handed back; a failed statement is an error, not a fallback.
func TestServeValueAndErrors(t *testing.T) {
	w := world{
		chapters:   [][]any{{11, 10, 1, nil, 1}},
		storylines: [][]any{story(1, viewer, "Line break")},
		roots:      [][]any{{100, 100, nil, 1}},
		posts:      [][]any{pg(10, 1), pg(100, viewer)},
	}
	if _, _, err := serve(t, w, &prefs{}, []int{10}); fallback.Reason(err) != ReasonValue {
		t.Errorf("U+2028 title: %v, want %s", err, ReasonValue)
	}
	d := &Deps{Replica: &testkit.DB{Routes: []testkit.Route{{Rows: func([]any) (*testkit.Rows, error) {
		return nil, errors.New("replica down")
	}}}}, Hidden: &prefs{}}
	_, err := Serve(context.Background(), d, Request{PostIDs: []int{10}, Level: 31, ViewerID: viewer, Now: now})
	if err == nil || fallback.Reason(err) != "" {
		t.Errorf("failed statement: %v (reason %q), want a plain error", err, fallback.Reason(err))
	}
}

// A chapter whose storyline is gone between statements is left out; a storyline's chapters share one
// root read; the posts statement names each post once, chapters' first, then chapter 1s'.
func TestReadChaptersAssembly(t *testing.T) {
	w := world{
		chapters:   [][]any{{11, 10, 1, nil, 1}, {21, 20, 1, nil, 2}, {12, 12, 2, nil, 1}, {31, nil, 1, nil, 1}},
		storylines: [][]any{story(1, 9001, "One")},
		roots:      [][]any{{100, 100, nil, 1}, {200, 10, nil, 2}},
		posts:      [][]any{pg(10, 1), pg(12, 1), pg(100, 9001)},
	}
	var postArgs, rootArgs []any
	var sent []string
	db := w.db(&sent)
	inner := db.Routes[3].SQLRows
	db.Routes[3].SQLRows = func(sql string, args []any) (*testkit.Rows, error) { postArgs = args; return inner(sql, args) }
	innerRoots := db.Routes[2].SQLRows
	db.Routes[2].SQLRows = func(sql string, args []any) (*testkit.Rows, error) { rootArgs = args; return innerRoots(sql, args) }
	chapters, err := readChapters(context.Background(), db, []int{10, 20, 12})
	if err != nil {
		t.Fatal(err)
	}
	if want := []any{0, 1, 2}; !reflect.DeepEqual(rootArgs, want) {
		t.Errorf("roots args %v, want %v", rootArgs, want)
	}
	if want := []any{10, 20, 12, 100}; !reflect.DeepEqual(postArgs, want) {
		t.Errorf("posts args %v, want %v", postArgs, want)
	}
	if len(chapters) != 3 || chapters[0].id != 11 || chapters[1].id != 12 || chapters[2].id != 31 {
		t.Fatalf("chapters %+v; want 11, 12, 31 (21's storyline gone)", chapters)
	}
	if chapters[0].storyline.root == nil || chapters[0].storyline.root.post == nil || chapters[0].storyline.root.post.id != 100 {
		t.Errorf("storyline 1's chapter 1 %+v, want post 100", chapters[0].storyline.root)
	}
	if chapters[2].post != nil || chapters[2].postID != nil {
		t.Errorf("chapter 31 (no post) %+v", chapters[2])
	}
}
