package entitycollaborators

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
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

// ParseInput reads every int4 a JSON number spells, for every entity type, with or without `authed`.
func TestParseInput(t *testing.T) {
	for in, want := range map[string]Input{
		`{"entityId":501,"entityType":"Post"}`:                       {501, "Post"},
		`{"entityId":501,"entityType":"Post","authed":true}`:         {501, "Post"},
		`{"entityId":0,"entityType":"Image"}`:                        {0, "Image"},
		`{"entityId":-3,"entityType":"Storyline"}`:                   {-3, "Storyline"},
		`{"entityId":2147483647,"entityType":"Model3D"}`:             {2147483647, "Model3D"},
		`{"entityId":-2147483648,"entityType":"ChatMessage"}`:        {-2147483648, "ChatMessage"},
		`{"entityId":1e2,"entityType":"Article"}`:                    {100, "Article"},
		`{"entityId":7.0,"entityType":"Post","authed":"zod strips"}`: {7, "Post"},
	} {
		got, err := ParseInput(input(t, in))
		if err != nil || got != want {
			t.Errorf("%s: %v, %v; want %v", in, got, err, want)
		}
	}
	// A float64 (not a json.Number) is read too.
	if got, err := ParseInput(map[string]any{"entityId": float64(9), "entityType": "Post"}); err != nil || got != (Input{9, "Post"}) {
		t.Errorf("float64: %v, %v", got, err)
	}
	if len(EntityTypes) != 17 {
		t.Errorf("%d entity types, want EntityType's 17", len(EntityTypes))
	}
}

func TestParseInputRefuses(t *testing.T) {
	for in, reason := range map[string]string{
		`{}`:                                            "input-invalid",
		`{"entityType":"Post"}`:                         "input-invalid",
		`{"entityId":1}`:                                "input-invalid",
		`{"entityId":"1","entityType":"Post"}`:          "input-invalid",
		`{"entityId":null,"entityType":"Post"}`:         "input-invalid",
		`{"entityId":1,"entityType":"post"}`:            "input-invalid",
		`{"entityId":1,"entityType":7}`:                 "input-invalid",
		`{"entityId":1,"entityType":"Post","x":1}`:      "input-unknown-key",
		`{"entityId":1.5,"entityType":"Post"}`:          ReasonID,
		`{"entityId":2147483648,"entityType":"Post"}`:   ReasonID,
		`{"entityId":-2147483649,"entityType":"Image"}`: ReasonID,
		`{"entityId":1e400,"entityType":"Post"}`:        "input-invalid",
	} {
		if _, err := ParseInput(input(t, in)); fallback.Reason(err) != reason {
			t.Errorf("%s: %v, want %s", in, err, reason)
		}
	}
}

type sent struct {
	sql  string
	args []any
}

func db(rows *testkit.Rows, err error, log *[]sent) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		*log = append(*log, sent{sql, args})
		return rows, err
	}}}}
}

var cols = []string{"postUserId", "collaboratorUserId", "entityId", "entityType", "status"}

// A post: Node's statement, once, with the literal and the id; no row and a row with no collaborator
// are both `[]`. Any other type: `[]` with no statement.
func TestServe(t *testing.T) {
	want := `select "Post"."userId" as "postUserId", "EntityCollaborator"."userId" as "collaboratorUserId", "EntityCollaborator"."entityId", "EntityCollaborator"."entityType", "EntityCollaborator"."status" from "Post" left join "EntityCollaborator" on "EntityCollaborator"."entityId" = "Post"."id" and "EntityCollaborator"."entityType" = $1 where "Post"."id" = $2`
	for name, rows := range map[string]*testkit.Rows{
		"no post":         testkit.NewRows(cols),
		"no collaborator": testkit.NewRows(cols, []any{int64(7), nil, nil, nil, nil}),
	} {
		var log []sent
		got, err := Serve(context.Background(), db(rows, nil, &log), Input{501, "Post"})
		if err != nil || got == nil || len(got) != 0 {
			t.Errorf("%s: %v, %v; want []", name, got, err)
		}
		if !reflect.DeepEqual(log, []sent{{want, []any{"Post", 501}}}) {
			t.Errorf("%s: sent %v", name, log)
		}
	}
	for _, typ := range []string{"Image", "Model", "Article", "Storyline", "Comment"} {
		var log []sent
		got, err := Serve(context.Background(), db(nil, errors.New("never"), &log), Input{1, typ})
		if err != nil || got == nil || len(got) != 0 || len(log) != 0 {
			t.Errorf("%s: %v, %v, %d statements; want [] with none", typ, got, err, len(log))
		}
	}
}

// Collaborator rows (whatever their status) are handed back; a failed statement or scan is the read
// hand-back. Control: the same post with no collaborator row is answered.
func TestServeHandsBack(t *testing.T) {
	for name, c := range map[string]struct {
		rows   *testkit.Rows
		err    error
		reason string
	}{
		"approved":  {testkit.NewRows(cols, []any{int64(7), int64(8), int64(501), "Post", "Approved"}), nil, ReasonPresent},
		"pending":   {testkit.NewRows(cols, []any{int64(7), int64(8), int64(501), "Post", "Pending"}), nil, ReasonPresent},
		"rejected":  {testkit.NewRows(cols, []any{int64(7), int64(8), int64(501), "Post", "Rejected"}), nil, ReasonPresent},
		"two":       {testkit.NewRows(cols, []any{int64(7), int64(8), int64(501), "Post", "Approved"}, []any{int64(7), int64(9), int64(501), "Post", "Pending"}), nil, ReasonPresent},
		"query":     {nil, errors.New("replica down"), ReasonRead},
		"bad scan":  {testkit.NewRows(cols, []any{"x", nil, nil, nil, nil}), nil, ReasonRead},
		"bad width": {testkit.NewRows(cols[:2], []any{int64(7), nil}), nil, ReasonRead},
	} {
		var log []sent
		got, err := Serve(context.Background(), db(c.rows, c.err, &log), Input{501, "Post"})
		if fallback.Reason(err) != c.reason || got != nil {
			t.Errorf("%s: %v, %v; want %s", name, got, err, c.reason)
		}
	}
	var log []sent
	if got, err := Serve(context.Background(), db(testkit.NewRows(cols, []any{int64(7), nil, nil, nil, nil}), nil, &log), Input{501, "Post"}); err != nil || len(got) != 0 {
		t.Errorf("control: %v, %v", got, err)
	}
}
