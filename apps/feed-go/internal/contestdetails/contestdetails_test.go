package contestdetails

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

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

// ParseInput reads every int4 a JSON number spells, with or without `authed`.
func TestParseInput(t *testing.T) {
	for in, want := range map[string]Input{
		`{"id":9101}`:                         {9101},
		`{"id":9101,"authed":true}`:           {9101},
		`{"id":0}`:                            {0},
		`{"id":-5}`:                           {-5},
		`{"id":2147483647}`:                   {2147483647},
		`{"id":-2147483648}`:                  {-2147483648},
		`{"id":1e2}`:                          {100},
		`{"id":7.0,"authed":"zod strips it"}`: {7},
	} {
		got, err := ParseInput(input(t, in))
		if err != nil || got != want {
			t.Errorf("%s: %v, %v; want %v", in, got, err, want)
		}
	}
	// A float64 (not a json.Number) is read too.
	if got, err := ParseInput(map[string]any{"id": float64(9)}); err != nil || got != (Input{9}) {
		t.Errorf("float64: %v, %v", got, err)
	}
}

func TestParseInputRefuses(t *testing.T) {
	for in, reason := range map[string]string{
		`{}`:                   "input-invalid",
		`{"id":"1"}`:           "input-invalid",
		`{"id":null}`:          "input-invalid",
		`{"id":[1]}`:           "input-invalid",
		`{"id":true}`:          "input-invalid",
		`{"id":1e400}`:         "input-invalid",
		`{"id":1,"x":1}`:       "input-unknown-key",
		`{"id":1.5}`:           ReasonID,
		`{"id":2147483648}`:    ReasonID,
		`{"id":-2147483649}`:   ReasonID,
		`{"authed":true}`:      "input-invalid",
		`{"ids":[1],"id":1}`:   "input-unknown-key",
		`{"id":1,"limit":"x"}`: "input-unknown-key",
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

// No row: Node's statement, once, with the id, answered `{ collectionItems: [], post: null }`.
func TestServe(t *testing.T) {
	var log []sent
	got, err := Serve(context.Background(), db(testkit.NewRows([]string{"id"}), nil, &log), Input{9101})
	want := superjson.Object{{Key: "collectionItems", Val: []any{}}, {Key: "post", Val: nil}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("%v, %v; want %v", got, err, want)
	}
	if !reflect.DeepEqual(log, []sent{{SQL, []any{9101}}}) {
		t.Errorf("sent %v", log)
	}
	// The statement is the one Node's contestCollectionItemsStatement renders: one placeholder, the image
	// id, and the Contest mode.
	if strings.Count(SQL, "$") != 1 || !strings.Contains(SQL, `WHERE ci."imageId" IN ($1)`) || !strings.Contains(SQL, `AND c.mode = 'Contest'`) {
		t.Errorf("SQL is not Node's statement:\n%s", SQL)
	}
}

// Any row is handed back, whatever it holds; a failed statement or iteration is the read hand-back.
func TestServeHandsBack(t *testing.T) {
	for name, c := range map[string]struct {
		rows   *testkit.Rows
		err    error
		reason string
	}{
		"one entry":   {testkit.NewRows([]string{"id"}, []any{int64(31)}), nil, ReasonPresent},
		"two entries": {testkit.NewRows([]string{"id"}, []any{int64(31)}, []any{int64(32)}), nil, ReasonPresent},
		"query":       {nil, errors.New("replica down"), ReasonRead},
	} {
		var log []sent
		got, err := Serve(context.Background(), db(c.rows, c.err, &log), Input{9102})
		if fallback.Reason(err) != c.reason || got != nil {
			t.Errorf("%s: %v, %v; want %s", name, got, err, c.reason)
		}
	}
}

func TestServeIterationError(t *testing.T) {
	r := testkit.NewRows([]string{"id"})
	r.Close() // closed with no error: no row
	var log []sent
	if got, err := Serve(context.Background(), db(r, nil, &log), Input{1}); err != nil || got == nil {
		t.Errorf("closed rows: %v, %v; want the empty answer", got, err)
	}
}

// Empty is the answer's two keys, in Node's order.
func TestEmpty(t *testing.T) {
	e := Empty()
	if len(e) != 2 || e[0].Key != "collectionItems" || e[1].Key != "post" || e[1].Val != nil {
		t.Errorf("Empty() = %v", e)
	}
	if len(Reasons) != 3 {
		t.Errorf("Reasons = %v", Reasons)
	}
}
