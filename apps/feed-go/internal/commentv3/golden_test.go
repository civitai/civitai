package commentv3

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// testdata/golden/comment-section (gen-comment-section.mjs, recomputed by
// src/server/__tests__/feed-go-comment-section.test.ts): per case, every statement Node's read
// service sent (SQL, parameters, the rows PGlite returned) and its answer.

const goldenDir = "../../testdata/golden/comment-section"

type goldenQuery struct {
	Statement  int               `json:"statement"`
	Parameters []json.RawMessage `json:"parameters"`
	Columns    []string          `json:"columns"`
	Rows       [][]any           `json:"rows"`
}

type goldenViewer struct {
	UserID          *int  `json:"userId"`
	IsModerator     bool  `json:"isModerator"`
	ExcludedUserIDs []int `json:"excludedUserIds"`
}

type goldenOptions struct {
	Sort             string `json:"sort"`
	Cursor           string `json:"cursor"`
	Budget           int    `json:"budget"`
	RepliesPerRoot   int    `json:"repliesPerRoot"`
	RepliesPerParent int    `json:"repliesPerParent"`
	ReplyDepth       int    `json:"replyDepth"`
	Hidden           string `json:"hidden"`
}

type goldenCase struct {
	Name   string `json:"name"`
	Call   string `json:"call"`
	Entity struct {
		Type string `json:"entityType"`
		ID   int    `json:"entityId"`
	} `json:"entity"`
	Viewer  *goldenViewer   `json:"viewer"`
	Options *goldenOptions  `json:"options"`
	Queries []goldenQuery   `json:"queries"`
	Result  json.RawMessage `json:"result"`
	Error   string          `json:"error"`
}

type goldenFile struct {
	Statements []string     `json:"statements"`
	Cases      []goldenCase `json:"cases"`
}

func loadGolden(t *testing.T) goldenFile {
	t.Helper()
	raw, err := os.ReadFile(goldenDir + "/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var f goldenFile
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	// Positive control: the file holds the cases this test is written against.
	if len(f.Cases) < 30 || len(f.Statements) < 20 {
		t.Fatalf("golden holds %d cases and %d statements, want >= 30 and >= 20", len(f.Cases), len(f.Statements))
	}
	return f
}

func (c goldenCase) entity() Entity { return Entity{Type: c.Entity.Type, ID: c.Entity.ID} }

func (c goldenCase) viewer() Viewer {
	v := Viewer{IsModerator: c.Viewer.IsModerator, ExcludedUserIDs: c.Viewer.ExcludedUserIDs}
	if c.Viewer.UserID != nil {
		v.UserID = *c.Viewer.UserID
	}
	return v
}

func (c goldenCase) options() SectionOptions {
	o := c.Options
	return SectionOptions{Sort: Sort(o.Sort), Cursor: o.Cursor, Budget: o.Budget, RepliesPerRoot: o.RepliesPerRoot,
		RepliesPerParent: o.RepliesPerParent, ReplyDepth: o.ReplyDepth, Hidden: Hidden(o.Hidden)}
}

// run runs the case's call on db and returns its answer as JSON, or the error.
func (c goldenCase) run(ctx context.Context, t *testing.T, db Querier) ([]byte, error) {
	switch c.Call {
	case "section":
		page, err := GetSection(ctx, db, c.entity(), c.viewer(), c.options(), shippedMask(t))
		if err != nil {
			return nil, err
		}
		return json.Marshal(page)
	case "count":
		n, err := CountSection(ctx, db, c.entity(), c.viewer())
		if err != nil {
			return nil, err
		}
		return json.Marshal(n)
	case "lock":
		l, err := SectionLock(ctx, db, c.entity())
		if err != nil {
			return nil, err
		}
		return json.Marshal(l)
	}
	return nil, fmt.Errorf("unknown call %q", c.Call)
}

// sameJSON compares two JSON texts as values (key order aside).
func sameJSON(t *testing.T, got, want []byte) bool {
	t.Helper()
	var g, w any
	if err := json.Unmarshal(got, &g); err != nil {
		t.Fatalf("got: %v", err)
	}
	if err := json.Unmarshal(want, &w); err != nil {
		t.Fatalf("want: %v", err)
	}
	return reflect.DeepEqual(g, w)
}

// checkAnswer holds one case's answer to the golden: Node's error is a hand-back here.
func checkAnswer(t *testing.T, c goldenCase, got []byte, err error) {
	t.Helper()
	if c.Error != "" {
		if c.Error != "bad cursor" {
			t.Fatalf("golden error %q has no mapping", c.Error)
		}
		if reason, ok := IsHandBack(err); !ok || reason != ReasonCursor {
			t.Fatalf("Node answers %q: want a %s hand-back, got %v (answer %s)", c.Error, ReasonCursor, err, got)
		}
		return
	}
	if err != nil {
		t.Fatalf("error: %v", err)
	}
	if !sameJSON(t, got, c.Result) {
		t.Fatalf("answer differs\n got: %s\nwant: %s", got, c.Result)
	}
}

// replayDB answers each statement with the rows Node got for it, matched by text (whitespace
// aside) and parameters. A statement Node did not send fails; Used counts the matches.
type replayDB struct {
	t          *testing.T
	statements []string
	queries    []goldenQuery

	mu   sync.Mutex
	used []int
}

func newReplayDB(t *testing.T, f goldenFile, c goldenCase) *replayDB {
	return &replayDB{t: t, statements: f.Statements, queries: c.Queries, used: make([]int, len(c.Queries))}
}

func (d *replayDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	params, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	norm := normalizeSQL(sql)
	d.mu.Lock()
	defer d.mu.Unlock()
	for i, q := range d.queries {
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

func TestGoldenStatementsAndAnswers(t *testing.T) {
	f := loadGolden(t)
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			db := newReplayDB(t, f, c)
			got, err := c.run(context.Background(), t, db)
			checkAnswer(t, c, got, err)
			for i, n := range db.used {
				if n != 1 {
					t.Errorf("Node sent statement %d of the case (%.80s…) and Go %d times", i, normalizeSQL(f.Statements[c.Queries[i].Statement]), n)
				}
			}
		})
	}
}

// shippedMask is the masking filter with no moderator rows: the shipped lists.
func shippedMask(t *testing.T) *profanity.Filter {
	t.Helper()
	d, err := profanity.Shipped()
	if err != nil {
		t.Fatal(err)
	}
	f, err := profanity.Build(d, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	return f
}
