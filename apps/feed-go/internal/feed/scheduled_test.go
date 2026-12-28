package feed

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

var scheduledOn = GalleryPorts{Scheduled: true}

// Off (the default), a truthy `scheduled` falls back as before the port; a falsy one was, and stays,
// no filter. An invariant guard: base fell back the same way, so it was never red there.
func TestGalleryScheduledPortOffFallsBackAsBefore(t *testing.T) {
	for _, input := range []string{`{"scheduled":true}`, `{"scheduled":"yes"}`, `{"scheduled":1}`} {
		if _, err := ParseGallery(parseObj(t, input), GalleryPorts{}); fallback.Reason(err) != "input-scheduled" {
			t.Errorf("%s off: %v, want input-scheduled", input, err)
		}
		if _, err := Parse(parseObj(t, input)); fallback.Reason(err) != "input-scheduled" {
			t.Errorf("%s via Parse: %v, want input-scheduled", input, err)
		}
	}
	in, err := ParseGallery(parseObj(t, `{"scheduled":false}`), GalleryPorts{})
	if err != nil || in.Scheduled {
		t.Fatalf("scheduled false off: %+v, %v, want no filter", in, err)
	}
}

// On, `scheduled` is z.coerce.boolean(): JavaScript's Boolean(v).
func TestParseGalleryScheduled(t *testing.T) {
	for input, want := range map[string]bool{
		`{"scheduled":true}`:    true,
		`{"scheduled":"false"}`: true,
		`{"scheduled":1}`:       true,
		`{"scheduled":[]}`:      true,
		`{"scheduled":{}}`:      true,
		`{"scheduled":false}`:   false,
		`{"scheduled":0}`:       false,
		`{"scheduled":""}`:      false,
		`{"scheduled":null}`:    false,
		`{}`:                    false,
	} {
		in, err := ParseGallery(parseObj(t, input), scheduledOn)
		if err != nil {
			t.Fatalf("%s: %v", input, err)
		}
		if in.Scheduled != want || in.ViewerScopedGallery() != want {
			t.Errorf("%s: Scheduled %v, ViewerScopedGallery %v, want %v", input, in.Scheduled, in.ViewerScopedGallery(), want)
		}
	}
	// The port lifts only its own key: every other unported key still falls back.
	if _, err := ParseGallery(parseObj(t, `{"scheduled":true,"hidden":true}`), scheduledOn); fallback.Reason(err) != "input-hidden" {
		t.Fatalf("hidden beside scheduled: %v, want input-hidden", err)
	}
	// image.getInfinite is not ported: it still falls back (invariant guard, not regression coverage).
	if _, err := ParseInfinite(parseObj(t, `{"scheduled":true}`)); fallback.Reason(err) != "input-scheduled" {
		t.Fatalf("image.getInfinite: %v, want input-scheduled", err)
	}
}

// getAllImages' published clause: the owner carve-out only with an owner view, outside the pending view.
func TestBuildScheduledPublishedClause(t *testing.T) {
	const carveOut = `(p."publishedAt" < now() OR (p."userId" = $`
	const plain = `(p."publishedAt" < now())`
	base := ImagesQuery{Limit: 10, Sort: SortNewest, BrowsingLevel: 1, Model3DID: 5}

	owner := base
	owner.Scheduled, owner.ViewerID = true, 2112901
	b := owner.Build()
	if !strings.Contains(b.SQL, carveOut) || !strings.Contains(b.SQL, ` AND p."publishedAt" > now()))`) || strings.Contains(b.SQL, plain) {
		t.Fatalf("owner, scheduled: want the carve-out and not the plain clause:\n%s", b.SQL)
	}
	if !hasArg(b.Args, 2112901) {
		t.Fatalf("owner, scheduled: args %v, want the owner 2112901 bound", b.Args)
	}

	for _, c := range []struct {
		name string
		q    func(ImagesQuery) ImagesQuery
	}{
		{"owner, not scheduled", func(q ImagesQuery) ImagesQuery { q.ViewerID = 2112901; return q }},
		{"signed out, scheduled", func(q ImagesQuery) ImagesQuery { q.Scheduled = true; return q }},
	} {
		q := c.q(base)
		sql := q.Build().SQL
		if strings.Contains(sql, carveOut) || !strings.Contains(sql, plain) {
			t.Errorf("%s: want the plain clause only:\n%s", c.name, sql)
		}
	}

	pending := owner
	pending.Pending = true
	if sql := pending.Build().SQL; strings.Contains(sql, carveOut) || strings.Contains(sql, plain) {
		t.Fatalf("pending: want no publish clause at all:\n%s", sql)
	}
}

// recordingDB records each statement and fails it, so Serve stops after its first query.
type recordingDB struct {
	sql  []string
	args [][]any
}

func (r *recordingDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	r.sql, r.args = append(r.sql, sql), append(r.args, args)
	return nil, errors.New("recorded")
}

// The gallery hands `scheduled` to its getAllImages calls: on the Postgres path the page query
// carries the owner carve-out for the signed-in viewer.
func TestServeGalleryScheduledPostgresPage(t *testing.T) {
	in, err := ParseGallery(parseObj(t, `{"model3dId":5,"limit":10,"scheduled":true}`), scheduledOn)
	if err != nil {
		t.Fatal(err)
	}
	db := &recordingDB{}
	d := &Deps{Model3Ds: model3dServed5, DB: db, Config: Config{}, Now: func() time.Time { return time.Unix(0, 0) }}
	if _, err := Serve(context.Background(), d, Request{Input: in, Viewer: &Viewer{ID: 2112901}}); err == nil {
		t.Fatal("want the recording DB's error")
	}
	if len(db.sql) != 1 || !strings.Contains(db.sql[0], `(p."publishedAt" < now() OR (p."userId" = $`) || !hasArg(db.args[0], 2112901) {
		t.Fatalf("page query %v args %v: want the owner carve-out for 2112901", db.sql, db.args)
	}
}

// On the feed path the mapper refuses `scheduled` without a creator scope, which a gallery never has:
// Node answers that page empty (answerWithoutFeed), so no feed call is made and the gallery is empty.
// The control without `scheduled` makes the call.
func TestServeGalleryScheduledFeedPageIsEmpty(t *testing.T) {
	serve := func(input string) (*Result, []string, error) {
		t.Helper()
		feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
		d := &Deps{Model3Ds: model3dServed5, Feed: feed, Config: Config{ImageIndexFeed: true, LazyPostImages: true}, Now: func() time.Time { return time.Unix(0, 0) }}
		in, err := ParseGallery(parseObj(t, input), scheduledOn)
		if err != nil {
			t.Fatalf("%s: parse: %v", input, err)
		}
		res, err := Serve(context.Background(), d, Request{Input: in, Viewer: &Viewer{ID: 2112901}})
		return res, feed.queries, err
	}
	res, queries, err := serve(`{"model3dId":5,"limit":10,"scheduled":true}`)
	if err != nil || res == nil || len(res.Items) != 0 || !res.NextCursor.None() || len(queries) != 0 {
		t.Fatalf("scheduled: result %+v, err %v, feed queries %v; want an empty gallery and no feed call", res, err, queries)
	}
	if _, queries, err := serve(`{"model3dId":5,"limit":10}`); fallback.Reason(err) != "feed-status" || len(queries) != 1 {
		t.Fatalf("control without scheduled: err %v, feed queries %v; want one call (the fake answers 400: feed-status)", err, queries)
	}
}
