package sitechrome

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// sentStatement is one statement a fake replica was sent.
type sentStatement struct {
	sql  string
	args []any
}

// viewerDB answers the n-th statement with answers[n] (nil: no rows) and records what it was sent.
type viewerDB struct {
	answers []func() (pgx.Rows, error)
	sent    []sentStatement
}

func (d *viewerDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	i := len(d.sent)
	d.sent = append(d.sent, sentStatement{sql, args})
	if i >= len(d.answers) || d.answers[i] == nil {
		return testkit.NewRows([]string{"x"}), nil
	}
	return d.answers[i]()
}

func rowsOf(cols []string, data ...[]any) func() (pgx.Rows, error) {
	return func() (pgx.Rows, error) { return testkit.NewRows(cols, data...), nil }
}

// errRows are rows whose iteration ends in err (pgx reports a failed read after the last row there).
type errRows struct {
	*testkit.Rows
	err error
}

func (r errRows) Err() error { return r.err }

var chatCols = []string{"chatId", "cnt"}

// The inbox statement's rows, then the Requests statement's, each in the replica's order; the viewer is
// every `userId` argument and the cap is the Requests statement's first. The values are literals, not
// read off the constants under test.
func TestChatUnreadCount(t *testing.T) {
	db := &viewerDB{answers: []func() (pgx.Rows, error){
		rowsOf(chatCols, []any{int32(40), int32(2)}, []any{int32(3), int32(11)}),
		rowsOf(chatCols, []any{int32(41), int32(99)}),
	}}
	got, err := ChatUnreadCount(context.Background(), db, 7001)
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.Serialize(got)
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"json":[{"chatId":40,"cnt":2},{"chatId":3,"cnt":11},{"chatId":41,"cnt":99}]}`; string(b) != want {
		t.Errorf("answer %s, want %s", b, want)
	}
	if len(db.sent) != 2 {
		t.Fatalf("%d statements, want 2", len(db.sent))
	}
	if !strings.Contains(db.sent[0].sql, `memb."filteredAt" is null`) || !strings.Contains(db.sent[1].sql, `memb."filteredAt" is not null`) {
		t.Errorf("statements out of order: the inbox (filteredAt is null) must go first")
	}
	if want := []any{7001, 7001}; !reflect.DeepEqual(db.sent[0].args, want) {
		t.Errorf("inbox args %v, want %v", db.sent[0].args, want)
	}
	if want := []any{99, 7001, 7001, 7001, 7001, 7001, 7001}; !reflect.DeepEqual(db.sent[1].args, want) {
		t.Errorf("requests args %v, want %v", db.sent[1].args, want)
	}
}

// No unread conversation is the empty array, never null.
func TestChatUnreadCountNone(t *testing.T) {
	got, err := ChatUnreadCount(context.Background(), &viewerDB{answers: []func() (pgx.Rows, error){rowsOf(chatCols), rowsOf(chatCols)}}, 1)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := superjson.Serialize(got); string(b) != `{"json":[]}` {
		t.Errorf("answer %s, want []", b)
	}
}

// A failure anywhere in either statement is the package's read reason (Node's 500), never a partial
// answer.
func TestChatUnreadCountFailures(t *testing.T) {
	boom := errors.New("replica down")
	fail := func() (pgx.Rows, error) { return nil, boom }
	badScan := rowsOf(chatCols, []any{nil, int32(1)})
	lateErr := func() (pgx.Rows, error) {
		return errRows{testkit.NewRows(chatCols, []any{int32(1), int32(1)}), boom}, nil
	}
	ok := rowsOf(chatCols, []any{int32(1), int32(1)})
	for name, answers := range map[string][]func() (pgx.Rows, error){
		"inbox fails":         {fail},
		"requests fail":       {ok, fail},
		"inbox scan fails":    {badScan},
		"requests scan fails": {ok, badScan},
		"inbox rows.Err":      {lateErr},
		"requests rows.Err":   {ok, lateErr},
	} {
		got, err := ChatUnreadCount(context.Background(), &viewerDB{answers: answers}, 7)
		if reason(err) != ReasonChatUnreadRead || got != nil {
			t.Errorf("%s: %v, %v; want the %s hand-back", name, got, err, ReasonChatUnreadRead)
		}
	}
}

// No domain color is NO domain filter (the statement without the overlap clause, four arguments); a
// color is the overlap with [all, color] as the fifth. The instant goes out in UTC.
func TestDismissedAnnouncements(t *testing.T) {
	now := time.Date(2026, 12, 23, 16, 0, 0, 0, time.FixedZone("x", 3600)) // 15:00 UTC
	idCols := []string{"announcementId"}
	for _, c := range []struct {
		domain   string
		wantArgs []any
		overlap  bool
	}{
		{"", []any{7001, false, time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC), time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)}, false},
		{"blue", []any{7001, false, time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC), time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC), []string{"all", "blue"}}, true},
	} {
		db := &viewerDB{answers: []func() (pgx.Rows, error){rowsOf(idCols, []any{int32(17)}, []any{int32(3)})}}
		got, err := DismissedAnnouncements(context.Background(), db, 7001, c.domain, now)
		if err != nil {
			t.Fatal(err)
		}
		if b, _ := superjson.Serialize(got); string(b) != `{"json":[17,3]}` {
			t.Errorf("%q: answer %s, want [17,3] in the replica's order", c.domain, b)
		}
		if len(db.sent) != 1 {
			t.Fatalf("%q: %d statements, want 1", c.domain, len(db.sent))
		}
		if has := strings.Contains(db.sent[0].sql, `"domain"::text[] && $5::text[]`); has != c.overlap {
			t.Errorf("%q: overlap clause %v, want %v", c.domain, has, c.overlap)
		}
		if !reflect.DeepEqual(db.sent[0].args, c.wantArgs) {
			t.Errorf("%q: args %v, want %v", c.domain, db.sent[0].args, c.wantArgs)
		}
	}
	empty, err := DismissedAnnouncements(context.Background(), &viewerDB{answers: []func() (pgx.Rows, error){rowsOf(idCols)}}, 1, "", now)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := superjson.Serialize(empty); string(b) != `{"json":[]}` {
		t.Errorf("no dismissal: %s, want []", b)
	}
}

func TestDismissedAnnouncementsFailures(t *testing.T) {
	boom := errors.New("replica down")
	idCols := []string{"announcementId"}
	for name, answer := range map[string]func() (pgx.Rows, error){
		"statement fails": func() (pgx.Rows, error) { return nil, boom },
		"scan fails":      rowsOf(idCols, []any{nil}),
		"rows.Err": func() (pgx.Rows, error) {
			return errRows{testkit.NewRows(idCols, []any{int32(1)}), boom}, nil
		},
	} {
		got, err := DismissedAnnouncements(context.Background(), &viewerDB{answers: []func() (pgx.Rows, error){answer}}, 1, "red", time.Now())
		if reason(err) != ReasonDismissedAnnouncementsRead || got != nil {
			t.Errorf("%s: %v, %v; want the %s hand-back", name, got, err, ReasonDismissedAnnouncementsRead)
		}
	}
}
