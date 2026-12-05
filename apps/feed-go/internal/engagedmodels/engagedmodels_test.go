package engagedmodels

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// input decodes a tRPC `json` member as trpc.ParseInput does (numbers as json.Number).
func input(t *testing.T, s string) map[string]any {
	t.Helper()
	d := json.NewDecoder(strings.NewReader(s))
	d.UseNumber()
	var m map[string]any
	if err := d.Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

// ParseInput returns the ids as sent, duplicates and order kept, for every int4 a JSON number spells
// (0, negatives and the bounds included: Node binds them and they match nothing); the client's `authed`
// is accepted.
func TestParseInputReadsInt4IDs(t *testing.T) {
	for in, want := range map[string][]int{
		`{"modelIds":[3,1,3]}`:                            {3, 1, 3},
		`{"modelIds":[7],"authed":true}`:                  {7},
		`{"modelIds":[0,-5]}`:                             {0, -5},
		`{"modelIds":[2147483647,-2147483648]}`:           {2147483647, -2147483648},
		`{"modelIds":[1.0,1e2,-0]}`:                       {1, 100, 0},
		`{"modelIds":[1],"authed":false}`:                 {1},
		`{"modelIds":[1],"authed":"anything zod strips"}`: {1},
	} {
		got, err := ParseInput(input(t, in))
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %v, %v; want %v", in, got, err, want)
		}
	}
	ids := make([]string, MaxIDs)
	for i := range ids {
		ids[i] = "1"
	}
	if got, err := ParseInput(input(t, `{"modelIds":[`+strings.Join(ids, ",")+`]}`)); err != nil || len(got) != MaxIDs {
		t.Errorf("%d ids: %d, %v; want them read", MaxIDs, len(got), err)
	}
}

// What the schema refuses is input-invalid; an unknown key input-unknown-key; a number that is not an
// int4 ReasonID.
func TestParseInputHandBacks(t *testing.T) {
	over := make([]string, MaxIDs+1)
	for i := range over {
		over[i] = "1"
	}
	for in, reason := range map[string]string{
		`{}`:                    "input-invalid",
		`{"modelIds":null}`:     "input-invalid",
		`{"modelIds":{}}`:       "input-invalid",
		`{"modelIds":[]}`:       "input-invalid",
		`{"modelIds":[1,null]}`: "input-invalid",
		`{"modelIds":[1,"2"]}`:  "input-invalid",
		`{"modelIds":[` + strings.Join(over, ",") + `]}`: "input-invalid",
		`{"modelIds":[1],"cursor":1}`:                    "input-unknown-key",
		`{"modelIds":[1.5]}`:                             ReasonID,
		`{"modelIds":[1,2147483648]}`:                    ReasonID,
		`{"modelIds":[-2147483649]}`:                     ReasonID,
		`{"modelIds":[1e400]}`:                           "input-invalid",
	} {
		_, err := ParseInput(input(t, in))
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%.60s: reason %q (%v), want %q", in, got, err, reason)
		}
	}
	// A float64 (a decoder without UseNumber) reads as a json.Number does.
	if got, err := ParseInput(map[string]any{"modelIds": []any{float64(4), float64(-2)}}); err != nil || !reflect.DeepEqual(got, []int{4, -2}) {
		t.Errorf("float64 ids: %v, %v", got, err)
	}
}

// The statements are Kysely's, byte for byte: placeholders numbered after the fixed arguments, ", "
// between them, duplicates bound again.
func TestStatements(t *testing.T) {
	sql, args := EngagementSQL(9, []int{4, 4, 6})
	if want := `select "modelId", "type" from "ModelEngagement" where "userId" = $1 and "modelId" in ($2, $3, $4)`; sql != want {
		t.Errorf("engagements:\n got %s\nwant %s", sql, want)
	}
	if !reflect.DeepEqual(args, []any{9, 4, 4, 6}) {
		t.Errorf("engagement args %v", args)
	}
	sql, args = ReviewSQL(9, []int{6, 4})
	if want := `select "ResourceReview"."modelId", "ResourceReview"."modelVersionId" from "ResourceReview" where "ResourceReview"."userId" = $1 and "ResourceReview"."recommended" = $2 and "ResourceReview"."modelId" in ($3, $4)`; sql != want {
		t.Errorf("reviews:\n got %s\nwant %s", sql, want)
	}
	if !reflect.DeepEqual(args, []any{9, true, 6, 4}) {
		t.Errorf("review args %v", args)
	}
}

// replica answers the engagement statement with eng and the review statement with rev (or revErr).
func replica(eng, rev [][]any, revErr error) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{
		{Match: `from "ModelEngagement"`, Rows: func(args []any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"modelId", "type"}, eng...), nil
		}},
		{Match: `from "ResourceReview"`, Rows: func(args []any) (*testkit.Rows, error) {
			if revErr != nil {
				return nil, revErr
			}
			return testkit.NewRows([]string{"modelId", "modelVersionId"}, rev...), nil
		}},
	}}
}

// Serve keys the engagements by type in first-seen order, each list in row order, then Recommended
// (always present, in row order, a model met twice listed twice).
func TestServeShapesTheAnswer(t *testing.T) {
	db := replica(
		[][]any{{12, "Notify"}, {11, "Favorite"}, {13, "Notify"}, {14, "Hide"}, {15, "Mute"}},
		[][]any{{13, 131}, {11, 111}, {13, 132}}, nil)
	got, err := Serve(context.Background(), &Deps{Replica: db}, 7, []int{11, 12, 13, 14, 15})
	if err != nil {
		t.Fatal(err)
	}
	want := superjson.Object{
		{Key: "Notify", Val: []any{12.0, 13.0}},
		{Key: "Favorite", Val: []any{11.0}},
		{Key: "Hide", Val: []any{14.0}},
		{Key: "Mute", Val: []any{15.0}},
		{Key: "Recommended", Val: []any{13.0, 11.0, 13.0}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("answer\n got %#v\nwant %#v", got, want)
	}
	if len(db.Calls) != 2 {
		t.Errorf("%d statements, want 2", len(db.Calls))
	}

	db = replica(nil, nil, nil)
	got, err = Serve(context.Background(), &Deps{Replica: db}, 7, []int{1})
	if err != nil || !reflect.DeepEqual(got, superjson.Object{{Key: "Recommended", Val: []any{}}}) {
		t.Errorf("no rows: %#v, %v; want Recommended alone, empty", got, err)
	}
	b, err := superjson.SerializeBuffer(got)
	if err != nil || string(b.Bytes()) != `{"json":{"Recommended":[]}}` {
		t.Errorf("no rows written %s, %v", b.Bytes(), err)
	}
}

// A type outside the enum is ReasonType; either statement failing is an error, never a partial answer.
func TestServeHandBacksAndErrors(t *testing.T) {
	for _, typ := range []string{"Recommended", "__proto__", "1", "favorite", ""} {
		db := replica([][]any{{1, "Favorite"}, {2, typ}}, nil, nil)
		_, err := Serve(context.Background(), &Deps{Replica: db}, 7, []int{1, 2})
		if fallback.Reason(err) != ReasonType {
			t.Errorf("type %q: %v, want %s", typ, err, ReasonType)
		}
	}
	boom := errors.New("replica down")
	db := replica([][]any{{1, "Favorite"}}, nil, boom)
	if got, err := Serve(context.Background(), &Deps{Replica: db}, 7, []int{1}); !errors.Is(err, boom) || got != nil {
		t.Errorf("reviews failing: %v, %v; want the error and no answer", got, err)
	}
	db = &testkit.DB{Routes: []testkit.Route{{Match: `from "ResourceReview"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows([]string{"modelId", "modelVersionId"}), nil
	}}}}
	if got, err := Serve(context.Background(), &Deps{Replica: db}, 7, []int{1}); err == nil || got != nil {
		t.Errorf("engagements failing: %v, %v; want an error and no answer", got, err)
	}
}

// The enum is ModelEngagementType's four values, no more.
func TestTypes(t *testing.T) {
	if len(Types) != 4 || !Types["Favorite"] || !Types["Hide"] || !Types["Mute"] || !Types["Notify"] {
		t.Errorf("Types %v", Types)
	}
}

// Unprepared sends each statement unnamed: pgx's QueryExecModeExec first, then the statement's own
// arguments in order, so no id count's text is kept in the per-connection statement cache.
func TestUnpreparedRunsEachStatementUnnamed(t *testing.T) {
	var got [][]any
	db := &testkit.DB{Routes: []testkit.Route{{Match: "", Rows: func(args []any) (*testkit.Rows, error) {
		got = append(got, args)
		return testkit.NewRows([]string{"modelId", "type"}), nil
	}}}}
	rows, err := Unprepared(db).Query(context.Background(), "select 1", 9, true, 4)
	if err != nil {
		t.Fatal(err)
	}
	rows.Close()
	want := [][]any{{pgx.QueryExecModeExec, 9, true, 4}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("args %v, want %v", got, want)
	}
}
