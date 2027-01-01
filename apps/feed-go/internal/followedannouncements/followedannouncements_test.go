package followedannouncements

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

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

// ParseInput serves every input the schema accepts with no cursor: none, the client's `{ limit }` with
// or without `authed`, the bounds, any DomainColor.
func TestParseInput(t *testing.T) {
	if err := ParseInput(nil); err != nil {
		t.Errorf("no input: %v", err)
	}
	for _, in := range []string{
		`{}`,
		`{"limit":20}`,
		`{"limit":20,"authed":true}`,
		`{"limit":1}`,
		`{"limit":50}`,
		`{"limit":5e1}`,
		`{"limit":20.0}`,
		`{"domain":"red"}`,
		`{"domain":"green","limit":3}`,
		`{"domain":"blue"}`,
		`{"domain":"all"}`,
		`{"authed":"zod strips it"}`,
	} {
		if err := ParseInput(input(t, in)); err != nil {
			t.Errorf("%s: %v", in, err)
		}
	}
	if err := ParseInput(map[string]any{"limit": float64(10)}); err != nil {
		t.Errorf("float64 limit: %v", err)
	}
}

func TestParseInputRefuses(t *testing.T) {
	for in, reason := range map[string]string{
		`{"limit":0}`:                  "input-invalid",
		`{"limit":51}`:                 "input-invalid",
		`{"limit":-1}`:                 "input-invalid",
		`{"limit":"20"}`:               "input-invalid",
		`{"limit":null}`:               "input-invalid",
		`{"limit":1e400}`:              "input-invalid",
		`{"limit":2.5}`:                ReasonLimit,
		`{"limit":49.9}`:               ReasonLimit,
		`{"cursor":120}`:               ReasonCursor,
		`{"cursor":0,"limit":20}`:      ReasonCursor,
		`{"cursor":null}`:              "input-invalid",
		`{"cursor":"120"}`:             "input-invalid",
		`{"domain":"purple"}`:          "input-invalid",
		`{"domain":"Red"}`:             "input-invalid",
		`{"domain":null}`:              "input-invalid",
		`{"domain":1}`:                 "input-invalid",
		`{"limit":20,"x":1}`:           "input-unknown-key",
		`{"limit":20,"userId":7001}`:   "input-unknown-key",
		`{"cursor":120,"Limit":20}`:    "input-unknown-key",
		`{"limit":20,"domain":"red "}`: "input-invalid",
	} {
		if err := ParseInput(input(t, in)); fallback.Reason(err) != reason {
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

var now = time.Date(2026, 12, 26, 15, 0, 0, 0, time.FixedZone("x", 3600))

// No live followed announcement: the statement once, the viewer and the instant (in UTC), plus
// `[all, color]` and its domain condition when the request has a color; answered Empty.
func TestServe(t *testing.T) {
	want := superjson.Object{{Key: "items", Val: []any{}}, {Key: "nextCursor", Val: superjson.Undefined{}}}
	for _, c := range []struct {
		domain string
		sql    string
		args   []any
	}{
		{"", SQL, []any{7001, now.UTC()}},
		{"green", DomainSQL, []any{7001, now.UTC(), []string{"all", "green"}}},
		{"red", DomainSQL, []any{7001, now.UTC(), []string{"all", "red"}}},
	} {
		var log []sent
		got, err := Serve(context.Background(), db(testkit.NewRows([]string{"exists"}, []any{false}), nil, &log), 7001, c.domain, now)
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%q: %v, %v; want %v", c.domain, got, err, want)
		}
		if !reflect.DeepEqual(log, []sent{{c.sql, c.args}}) {
			t.Errorf("%q: sent %v", c.domain, log)
		}
		if loc := log[0].args[1].(time.Time).Location(); loc != time.UTC {
			t.Errorf("%q: instant in %v, want UTC", c.domain, loc)
		}
	}
	// DomainSQL is SQL with the one domain condition added inside the exists.
	if DomainSQL != strings.TrimSuffix(SQL, ")")+` and "Announcement"."domain"::text[] && $3::text[])` {
		t.Errorf("DomainSQL is not SQL plus the domain condition:\n%s", DomainSQL)
	}
}

// Each condition of followedAnnouncementsWhere the statement reads is in it (the Node golden test pins
// the where itself): the follow edge from the viewer, not profile-only, enabled, the live window on one
// instant.
func TestSQLConditions(t *testing.T) {
	for _, c := range []string{
		`inner join "UserEngagement" on "UserEngagement"."targetUserId" = "Announcement"."userId"`,
		`"UserEngagement"."userId" = $1`,
		`"UserEngagement"."type" = 'Follow'`,
		`"Announcement"."profileOnly" = false`,
		`"Announcement"."disabled" = false`,
		`("Announcement"."startsAt" <= $2 or "Announcement"."startsAt" is null)`,
		`("Announcement"."endsAt" >= $2 or "Announcement"."endsAt" is null)`,
	} {
		if strings.Count(SQL, c) != 1 {
			t.Errorf("SQL does not hold %s once", c)
		}
	}
	if !strings.HasPrefix(SQL, "select exists (") {
		t.Errorf("SQL is not one exists: %s", SQL)
	}
}

// A live followed announcement is handed back; a failed statement, a row that is not one boolean, or
// no row at all is the read hand-back.
func TestServeHandsBack(t *testing.T) {
	for name, c := range map[string]struct {
		rows   *testkit.Rows
		err    error
		reason string
	}{
		"present":  {testkit.NewRows([]string{"exists"}, []any{true}), nil, ReasonPresent},
		"query":    {nil, errors.New("replica down"), ReasonRead},
		"no row":   {testkit.NewRows([]string{"exists"}), nil, ReasonRead},
		"bad scan": {testkit.NewRows([]string{"exists"}, []any{"x"}), nil, ReasonRead},
	} {
		var log []sent
		got, err := Serve(context.Background(), db(c.rows, c.err, &log), 7001, "", now)
		if fallback.Reason(err) != c.reason || got != nil {
			t.Errorf("%s: %v, %v; want %s", name, got, err, c.reason)
		}
	}
	// Control: the same request with the false row is answered.
	var log []sent
	if got, err := Serve(context.Background(), db(testkit.NewRows([]string{"exists"}, []any{false}), nil, &log), 7001, "", now); err != nil || got == nil {
		t.Errorf("control: %v, %v", got, err)
	}
	if len(Reasons) != 4 {
		t.Errorf("Reasons = %v", Reasons)
	}
}
