package commentv3

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// testdata/golden/comment-section-route, as this package reads it: Serve over each case's recorded
// statements and cache entries, its answer against the real handler's (internal/server's golden test
// takes the same cases through the public route, both wire formats).

type routeCase struct {
	Name   string `json:"name"`
	Input  string `json:"input"`
	Viewer struct {
		ID int `json:"id"`
	} `json:"viewer"`
	Music bool `json:"music"`
	// EntityOwner is a post case's Post.userId in the post database (null: no such post).
	EntityOwner *int `json:"entityOwner"`
	Prefs       struct {
		Hidden    []int `json:"hidden"`
		BlockedBy []int `json:"blockedBy"`
		Blocked   []int `json:"blocked"`
	} `json:"prefs"`
	Error   string        `json:"error"`
	Queries []goldenQuery `json:"queries"`
	Prisma  []struct {
		Call string `json:"call"`
		Args struct {
			Where  map[string]any  `json:"where"`
			Select map[string]bool `json:"select"`
		} `json:"args"`
		Result map[string]any `json:"result"`
	} `json:"prisma"`
	Redis struct {
		Packed map[string]struct {
			Packed string `json:"packed"`
		} `json:"packed"`
	} `json:"redis"`
	SuperjsonBody string `json:"superjsonBody"`
}

func loadRouteCases(t *testing.T) ([]string, []routeCase) {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/golden/comment-section-route/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Statements []string    `json:"statements"`
		Cases      []routeCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) < 12 {
		t.Fatalf("%d cases, want at least 12", len(f.Cases))
	}
	return f.Statements, f.Cases
}

// routeReplay answers the case's statements from Node's rows (text whitespace aside, parameters
// exactly) and the model read from the recorded Prisma call, each once.
type routeReplay struct {
	statements []string
	c          routeCase
	mu         sync.Mutex
	used       []int
	model      int
	// post and article count the post and article visibility reads answered.
	post, article int
}

// entityRead answers Go's post or article visibility read (Prisma in Node) from the case's recorded
// call: the post read with the post's owner when Node's findFirst found it, the article read with the
// row Node's findUnique returned. ok false: the statement is neither.
func entityRead(norm string, args []any, c routeCase) (rows *testkit.Rows, ok bool, err error) {
	switch norm {
	case normalizeSQL(PostVisibleSQL):
		for _, p := range c.Prisma {
			if p.Call != "post.findFirst" {
				continue
			}
			if want, _ := json.Marshal([]any{p.Args.Where["id"], c.Viewer.ID}); string(want) != string(mustJSON(args)) {
				return nil, true, fmt.Errorf("post read %s, want %s", mustJSON(args), want)
			}
			rows := testkit.NewRows([]string{"userId"})
			if p.Result != nil {
				if c.EntityOwner == nil {
					return nil, true, errors.New("Node found a post the seed does not hold")
				}
				rows.Data = append(rows.Data, []any{int64(*c.EntityOwner)})
			}
			return rows, true, nil
		}
		return nil, true, errors.New("a post read Node did not make")
	case normalizeSQL(ArticleVisibleSQL):
		for _, p := range c.Prisma {
			if p.Call != "article.findUnique" || !p.Args.Select["status"] {
				continue
			}
			if want, _ := json.Marshal([]any{p.Args.Where["id"]}); string(want) != string(mustJSON(args)) {
				return nil, true, fmt.Errorf("article read %s, want %s", mustJSON(args), want)
			}
			rows := testkit.NewRows([]string{"userId", "status", "availability"})
			if p.Result != nil {
				rows.Data = append(rows.Data, []any{p.Result["userId"], p.Result["status"], p.Result["availability"]})
			}
			return rows, true, nil
		}
		return nil, true, errors.New("an article read Node did not make")
	}
	return nil, false, nil
}

func mustJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

func (d *routeReplay) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	params, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	norm := normalizeSQL(sql)
	if norm == normalizeSQL(ModelVisibleSQL) {
		for _, p := range d.c.Prisma {
			if p.Call != "model.findUnique" || !p.Args.Select["status"] {
				continue
			}
			d.model++
			if want, _ := json.Marshal([]any{p.Args.Where["id"]}); string(want) != string(params) {
				return nil, fmt.Errorf("model read %s, want %s", params, want)
			}
			rows := testkit.NewRows([]string{"status", "userId", "poi"})
			if p.Result != nil {
				rows.Data = append(rows.Data, []any{p.Result["status"], p.Result["userId"], p.Result["poi"]})
			}
			return rows, nil
		}
		return nil, errors.New("a model read Node did not make")
	}
	if rows, ok, err := entityRead(norm, args, d.c); ok {
		if err == nil && norm == normalizeSQL(PostVisibleSQL) {
			d.post++
		} else if err == nil {
			d.article++
		}
		return rows, err
	}
	for i, q := range d.c.Queries {
		if d.used[i] > 0 || normalizeSQL(d.statements[q.Statement]) != norm {
			continue
		}
		want, err := json.Marshal(q.Parameters)
		if err != nil {
			return nil, err
		}
		if string(want) != string(params) {
			continue
		}
		d.used[i]++
		return testkit.NewRows(q.Columns, q.Rows...), nil
	}
	return nil, fmt.Errorf("a statement Node did not send: %s %s", norm, params)
}

// superjsonValue is a superjson envelope as a value (numbers as json.Number), without
// meta.referentialEqualities, which this service's writer does not emit.
func superjsonValue(t *testing.T, b []byte) any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v map[string]any
	if err := dec.Decode(&v); err != nil {
		t.Fatal(err)
	}
	if meta, ok := v["meta"].(map[string]any); ok {
		delete(meta, "referentialEqualities")
	}
	return v
}

// Serve's answer is the real handler's, by value, for every served case; every NOT_FOUND is a named
// hand-back, with the shipped lists' filter masking (every seeded comment is clean).
func TestServeGolden(t *testing.T) {
	statements, cases := loadRouteCases(t)
	handBacks := map[string]string{
		"image-not-visible":          ReasonImageNotVisible,
		"image-owner-blocked-viewer": ReasonOwnerBlocked,
		"model-poi-not-owner":        ReasonModelNotVisible,
		"model-draft-not-owner":      ReasonModelNotVisible,
		"model-missing":              ReasonModelNotVisible,
	}
	for name, reason := range goldenEntityHandBacks {
		handBacks[name] = reason
	}
	compared, owners := 0, 0
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			// Every case with the owner's view on: the owner cases are served as Node serves them (the
			// owner-view-off run is TestServeGoldenOwnerViewOff), every other case does not reach it.
			deps, db := goldenDeps(statements, c, true)
			v, err := Serve(context.Background(), deps, goldenRequest(t, c))
			if want, ok := handBacks[c.Name]; ok {
				if fallback.Reason(err) != want {
					t.Fatalf("Node answers %q: %v, want the %s hand-back", c.Error, err, want)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			for i, n := range db.used {
				if n != 1 {
					t.Errorf("Node's statement %d (%.60s…) sent %d times", i, normalizeSQL(statements[c.Queries[i].Statement]), n)
				}
			}
			if goldenOwnerViews[c.Name] {
				owners++
			}
			got, err := superjson.Serialize(v)
			if err != nil {
				t.Fatal(err)
			}
			var body struct {
				Result struct {
					Data json.RawMessage `json:"data"`
				} `json:"result"`
			}
			if err := json.Unmarshal([]byte(c.SuperjsonBody), &body); err != nil {
				t.Fatal(err)
			}
			if g, w := superjsonValue(t, got), superjsonValue(t, body.Result.Data); !reflect.DeepEqual(g, w) {
				t.Fatalf("answer differs\n got %s\nwant %s", got, body.Result.Data)
			}
			compared++
		})
	}
	if compared < 5 {
		t.Fatalf("%d served cases compared by value, want at least 5", compared)
	}
	// Positive control: the post and article cases are in the file and were taken (served or not).
	posts, articles := 0, 0
	for _, c := range cases {
		switch entityTypeOf(t, c) {
		case "post":
			posts++
		case "article":
			articles++
		}
	}
	if posts < 20 || articles < 8 {
		t.Fatalf("%d post and %d article cases, want at least 20 and 8", posts, articles)
	}
	if owners != len(goldenOwnerViews) {
		t.Fatalf("%d owner cases served, want %d", owners, len(goldenOwnerViews))
	}
}

// goldenOwnerViews are the cases whose viewer owns the section's entity (Node serves both).
var goldenOwnerViews = map[string]bool{
	"image-owner-newest-masking-on":   true,
	"model-owner-draft-cursor":        true,
	"post-owner-view":                 true,
	"post-unpublished-owner":          true,
	"post-unrated-owner":              true,
	"post-own-on-poi-model":           true,
	"post-tos-private-unlisted-owner": true,
	"post-tos-owner":                  true,
	"post-private-owner":              true,
	"article-private-owner":           true,
	"article-draft-owner":             true,
}

// goldenEntityHandBacks are the post and article cases Node answers NOT_FOUND, by the reason Serve hands
// each back under.
var goldenEntityHandBacks = map[string]string{
	"post-unpublished-not-owner":        ReasonPostNotVisible,
	"post-unrated-not-owner":            ReasonPostNotVisible,
	"post-scheduled-not-owner":          ReasonPostNotVisible,
	"post-poi-model-not-owner":          ReasonPostNotVisible,
	"post-collection-not-manager":       ReasonPostNotVisible,
	"post-collection-manager-poi-model": ReasonPostNotVisible,
	"post-deleted":                      ReasonPostNotVisible,
	"post-tos-private-unlisted":         ReasonPostNotVisible,
	"post-tos-not-owner":                ReasonPostNotVisible,
	"post-private-not-owner":            ReasonPostNotVisible,
	"post-private-collection-manager":   ReasonPostNotVisible,
	"post-tos-collection-manager":       ReasonPostNotVisible,
	"article-private-not-owner":         ReasonArticleNotVisible,
	"article-draft-not-owner":           ReasonArticleNotVisible,
	"article-unpublished-not-owner":     ReasonArticleNotVisible,
	"article-violation-not-owner":       ReasonArticleNotVisible,
	"article-missing":                   ReasonArticleNotVisible,
}

// entityTypeOf is the case input's entityType.
func entityTypeOf(t *testing.T, c routeCase) string {
	t.Helper()
	var in struct {
		JSON struct {
			EntityType string `json:"entityType"`
		} `json:"json"`
	}
	if err := json.Unmarshal([]byte(c.Input), &in); err != nil {
		t.Fatal(err)
	}
	return in.JSON.EntityType
}

// goldenDeps are Deps over the case's recorded statements and cache entries.
func goldenDeps(statements []string, c routeCase, ownerView bool) (*Deps, *routeReplay) {
	rdb := testkit.NewRedis()
	for k, v := range c.Redis.Packed {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			panic(err)
		}
		rdb.SetString(k, b)
	}
	db := &routeReplay{statements: statements, c: c, used: make([]int, len(c.Queries))}
	return &Deps{
		Replica:        db,
		Prefs:          &fakePrefs{hidden: c.Prefs.Hidden, blockedBy: c.Prefs.BlockedBy, blocked: c.Prefs.Blocked, ok: true},
		Authors:        HydrateAuthors{Sources: &hydrate.Sources{Packed: &hydrate.PackedReader{Redis: rdb}, Replica: db}},
		ServeOwnerView: ownerView,
		ServePost:      true,
		ServeArticle:   true,
	}, db
}

// goldenRequest is the case's request (its input parsed, its viewer and music flag, outside every
// showcase window).
func goldenRequest(t *testing.T, c routeCase) Request {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader([]byte(c.Input)))
	dec.UseNumber()
	var env struct {
		JSON map[string]any `json:"json"`
	}
	if err := dec.Decode(&env); err != nil {
		t.Fatal(err)
	}
	in, err := ParseInput(env.JSON, (&Deps{ServePost: true, ServeArticle: true}).Serves)
	if err != nil {
		t.Fatal(err)
	}
	return Request{Input: in, ViewerID: c.Viewer.ID, Music: c.Music, Mask: shippedMask(t), Now: time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)}
}

// With the owner's view off (the default), each owner case is the ReasonOwnerView hand-back, after the
// visibility read and the viewer's lists and nothing else; every other case is answered as with it on.
func TestServeGoldenOwnerViewOff(t *testing.T) {
	statements, cases := loadRouteCases(t)
	seen := 0
	for _, c := range cases {
		if !goldenOwnerViews[c.Name] {
			continue
		}
		seen++
		t.Run(c.Name, func(t *testing.T) {
			deps, _ := goldenDeps(statements, c, false)
			if _, err := Serve(context.Background(), deps, goldenRequest(t, c)); fallback.Reason(err) != ReasonOwnerView {
				t.Fatalf("got %v, want the %s hand-back", err, ReasonOwnerView)
			}
		})
	}
	if seen != len(goldenOwnerViews) {
		t.Fatalf("%d owner cases in the golden, want %d", seen, len(goldenOwnerViews))
	}
}

// With their switch off (the default), every post and article case is the ReasonEntityOther hand-back
// before anything is read, both at the input and in Serve; image and model cases are unaffected.
func TestServeGoldenEntitySwitchesOff(t *testing.T) {
	statements, cases := loadRouteCases(t)
	seen := map[string]int{}
	for _, c := range cases {
		typ := entityTypeOf(t, c)
		if typ != "post" && typ != "article" {
			continue
		}
		seen[typ]++
		t.Run(c.Name, func(t *testing.T) {
			deps, db := goldenDeps(statements, c, true)
			// Only the other switch on: each is its own.
			deps.ServePost, deps.ServeArticle = typ == "article", typ == "post"
			dec := json.NewDecoder(bytes.NewReader([]byte(c.Input)))
			dec.UseNumber()
			var env struct {
				JSON map[string]any `json:"json"`
			}
			if err := dec.Decode(&env); err != nil {
				t.Fatal(err)
			}
			if _, err := ParseInput(env.JSON, deps.Serves); fallback.Reason(err) != ReasonEntityOther {
				t.Fatalf("ParseInput: %v, want the %s hand-back", err, ReasonEntityOther)
			}
			req := goldenRequest(t, c)
			if _, err := Serve(context.Background(), deps, req); fallback.Reason(err) != ReasonEntityOther {
				t.Fatalf("Serve: %v, want the %s hand-back", err, ReasonEntityOther)
			}
			if db.post+db.article+db.model != 0 || slices.ContainsFunc(db.used, func(n int) bool { return n > 0 }) {
				t.Errorf("read the replica with the switch off")
			}
		})
	}
	if seen["post"] < 20 || seen["article"] < 8 {
		t.Fatalf("%v cases, want at least 20 post and 8 article", seen)
	}
}
