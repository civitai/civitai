//go:build integration

package modelfeed

// Shape 5 (PageQuery.BuildMultiBaseMerge) against a real Postgres. Ids live in 3_140_000..3_140_999,
// on base models no other test writes (MergeA, MergeB, MergeC).

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// integSeedMerge resets the shape-5 fixture. Slices (baseModel hotScore):
//
//	3140001 MergeA 100, MergeB 90     emitted once, at MergeA
//	3140002 MergeA 95
//	3140003 MergeB 97, MergeC 97      a tie: emitted once, at MergeB (the lower baseModel)
//	3140004 MergeA 99 minor, MergeB 50  owner 3140904: others see it at MergeB, the owner at MergeA
//	3140005 MergeC 80                 the Model row is minor (the slice is not): the owner's only
//	3140006 MergeA 93 poi             hidden by the poi switch
//	3140013 MergeB 85                 the Model row is level 4: hidden at level 1
//	3140007..3140012                  70 MergeA, 60 MergeB, 55 MergeC, 40 MergeA, 30 MergeB, 20 MergeC
//
// ModelMetric's whole-model hotScore runs the other way (id order), so today's shape orders them
// differently.
func integSeedMerge(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	const clear = `
		DELETE FROM "Model" WHERE id BETWEEN 3140000 AND 3140999;
		DELETE FROM "ModelMetric" WHERE "modelId" BETWEEN 3140000 AND 3140999;
		DELETE FROM "ModelBaseModelMetric" WHERE "modelId" BETWEEN 3140000 AND 3140999;`
	// Removed after the test: the unfiltered page tests of this package read every ModelMetric row.
	t.Cleanup(func() { integtest.Exec(t, pool, clear) })
	integtest.Exec(t, pool, clear+`
		INSERT INTO "Model" (id, "userId", name, type, "nsfwLevel", status, "createdAt", meta, availability, "allowCommercialUse", minor)
		SELECT id, CASE WHEN id IN (3140004, 3140005) THEN 3140904 ELSE 3140901 END, 'Merge ' || id, 'Checkpoint',
		  CASE WHEN id = 3140013 THEN 4 ELSE 1 END, 'Published', '2026-06-01', '{}', 'Public', '{Sell}', id = 3140005
		FROM generate_series(3140001, 3140013) id;
		INSERT INTO "ModelMetric" ("modelId", "userId", "thumbsUpCount", "downloadCount", "nsfwLevel", status, availability, "lastVersionAt", "hotScore")
		SELECT "id", "userId", 5, 5, "nsfwLevel", 'Published', 'Public', '2026-06-10', 3141000 - id FROM "Model" WHERE id BETWEEN 3140001 AND 3140013;
		INSERT INTO "ModelBaseModelMetric" ("modelId", "baseModel", "thumbsUpCount", "downloadCount", status, availability, "nsfwLevel", poi, minor, "hotScore") VALUES
		  (3140001, 'MergeA', 3, 3, 'Published', 'Public', 1, false, false, 100),
		  (3140001, 'MergeB', 4, 4, 'Published', 'Public', 1, false, false, 90),
		  (3140002, 'MergeA', 1, 1, 'Published', 'Public', 1, false, false, 95),
		  (3140003, 'MergeB', 1, 1, 'Published', 'Public', 1, false, false, 97),
		  (3140003, 'MergeC', 1, 1, 'Published', 'Public', 1, false, false, 97),
		  (3140004, 'MergeA', 1, 1, 'Published', 'Public', 1, false, true, 99),
		  (3140004, 'MergeB', 1, 1, 'Published', 'Public', 1, false, false, 50),
		  (3140005, 'MergeC', 1, 1, 'Published', 'Public', 1, false, false, 80),
		  (3140006, 'MergeA', 1, 1, 'Published', 'Public', 1, true, false, 93),
		  (3140013, 'MergeB', 1, 1, 'Published', 'Public', 1, false, false, 85),
		  (3140007, 'MergeA', 1, 1, 'Published', 'Public', 1, false, false, 70),
		  (3140008, 'MergeB', 1, 1, 'Published', 'Public', 1, false, false, 60),
		  (3140009, 'MergeC', 1, 1, 'Published', 'Public', 1, false, false, 55),
		  (3140010, 'MergeA', 1, 1, 'Published', 'Public', 1, false, false, 40),
		  (3140011, 'MergeB', 1, 1, 'Published', 'Public', 1, false, false, 30),
		  (3140012, 'MergeC', 1, 1, 'Published', 'Public', 1, false, false, 20);
	`)
}

func mergeQuery(viewer int, bases ...string) PageQuery {
	return PageQuery{Take: 3, Sort: SortHot, BrowsingLevel: 1, ViewerID: viewer, DisablePoi: true, DisableMinor: true, BaseModels: bases}
}

func integMergePage(t *testing.T, pool *pgxpool.Pool, q PageQuery, edit func(string) string) []modelRow {
	t.Helper()
	legs := q.mergeLegs()
	if legs == nil {
		t.Fatalf("shape 5 refused %+v", q)
	}
	stmt, err := q.BuildMultiBaseMerge(legs)
	if err != nil {
		t.Fatalf("BuildMultiBaseMerge: %v", err)
	}
	text := stmt.Text
	if edit != nil {
		text = edit(text)
	}
	rows, err := pool.Query(integtest.Ctx(t), text, stmt.Args...)
	if err != nil {
		t.Fatalf("query: %v\n%s", err, text)
	}
	out, err := scanModelRows(rows)
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	return out
}

// integMergeAll pages through shape 5 as the loop does (the extra row's cursor, inclusive).
func integMergeAll(t *testing.T, pool *pgxpool.Pool, q PageQuery) (pages [][]int, cursors []string) {
	t.Helper()
	for i := 0; i < 10; i++ {
		rows := integMergePage(t, pool, q, nil)
		page := integIDs(rows)
		if len(rows) > q.Take {
			page = page[:q.Take]
		}
		pages = append(pages, page)
		if len(rows) <= q.Take {
			return pages, cursors
		}
		q.Cursor = *rows[q.Take].CursorID
		cursors = append(cursors, q.Cursor)
	}
	t.Fatal("more than 10 pages")
	return nil, nil
}

func TestIntegrationMultiBaseMergePages(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedMerge(t, pool)
	// The brute-force order of the seed, by hand: best visible slice per model, hotScore DESC.
	want := [][]int{{3140001, 3140003, 3140002}, {3140007, 3140008, 3140009}, {3140004, 3140010, 3140011}, {3140012}}
	pages, cursors := integMergeAll(t, pool, mergeQuery(0, "MergeA", "MergeB", "MergeC"))
	integWant(t, "signed-out pages", pages, want)
	integWant(t, "signed-out cursors", cursors, []string{"70|3140007", "50|3140004", "20|3140012"})
	// A repeated base model is one leg: the same pages.
	pages, _ = integMergeAll(t, pool, mergeQuery(0, "MergeA", "MergeB", "MergeA", "MergeC"))
	integWant(t, "repeated base model", pages, want)
	// The owner of 3140004 and 3140005 sees 3140004 at its minor slice (99) and 3140005, whose Model row
	// is minor.
	pages, _ = integMergeAll(t, pool, mergeQuery(3140904, "MergeA", "MergeB", "MergeC"))
	integWant(t, "owner pages", pages, [][]int{{3140001, 3140004, 3140003}, {3140002, 3140005, 3140007}, {3140008, 3140009, 3140010}, {3140011, 3140012}})
	// The returned gate columns are the stricter of slice and Model: 3140005's slice is not minor.
	rows := integMergePage(t, pool, PageQuery{Take: 10, Sort: SortHot, BrowsingLevel: 1, ViewerID: 3140904, DisableMinor: true,
		BaseModels: []string{"MergeC", "MergeB"}}, nil)
	for _, r := range rows {
		if r.ID == 3140005 && !r.Minor {
			t.Fatal("3140005 returned minor=false: the slice's value, not the Model row's")
		}
	}
}

// Negative control: without the best-slice probe, 3140001 (MergeA and MergeB) and 3140003 (MergeB and
// MergeC) each come back twice.
func TestIntegrationMultiBaseMergeProbeControl(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedMerge(t, pool)
	q := mergeQuery(0, "MergeA", "MergeB", "MergeC")
	q.Take = 20
	got := integIDs(integMergePage(t, pool, q, func(s string) string { return strings.Replace(s, `NOT r."better"`, `true`, 1) }))
	seen := map[int]int{}
	for _, id := range got {
		seen[id]++
	}
	if seen[3140001] != 2 || seen[3140003] != 2 {
		t.Fatalf("without the probe: 3140001 x%d, 3140003 x%d, want 2 each (%v)", seen[3140001], seen[3140003], got)
	}
	got = integIDs(integMergePage(t, pool, q, nil))
	integWant(t, "with the probe", got, []int{3140001, 3140003, 3140002, 3140007, 3140008, 3140009, 3140004, 3140010, 3140011, 3140012})
}

// sleepTx runs shape 5 with a pg_sleep in its first leg, so the statement is still running when the
// timeout ends it.
type sleepBeginner struct {
	pool  *pgxpool.Pool
	sleep string
}

func (s sleepBeginner) BeginTx(ctx context.Context, opts pgx.TxOptions) (pgx.Tx, error) {
	tx, err := s.pool.BeginTx(ctx, opts)
	return sleepTx{Tx: tx, sleep: s.sleep}, err
}

type sleepTx struct {
	pgx.Tx
	sleep string
}

func (s sleepTx) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	return s.Tx.Query(ctx, withSleep(sql, s.sleep), args...)
}

func withSleep(sql, seconds string) string {
	return strings.Replace(sql, `FROM "ModelBaseModelMetric" x`, `FROM "ModelBaseModelMetric" x, pg_sleep(`+seconds+`) zz`, 1)
}

// sleepDB is the pool with a pg_sleep in today's statement (the fallback).
type sleepDB struct {
	pool  *pgxpool.Pool
	sleep string
}

func (s sleepDB) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	return s.pool.Query(ctx, strings.Replace(sql, `JOIN "Model" m ON m."id" = mm."modelId"`, `JOIN "Model" m ON m."id" = mm."modelId" CROSS JOIN pg_sleep(`+s.sleep+`) zz`, 1), args...)
}

// shape5Running counts the backends still running a shape-5 statement.
func shape5Running(t *testing.T, pool *pgxpool.Pool) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), `SELECT count(*)::int FROM pg_stat_activity
		WHERE state = 'active' AND pid <> pg_backend_pid() AND query LIKE '/* modelfeed:shape5 */%'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// The timeout: Postgres ends the statement (statement_timeout, not only the Go deadline), today's
// page is served, and no backend is left running it. Revert controls, run by hand: without the
// SET LOCAL the 57014 assertion fails; with the statement on the pool rather than the transaction,
// the timeout never fires; with the fallback removed pageRows returns 57014; without the pin the
// pin assertion fails.
func TestIntegrationMultiBaseMergeTimeout(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedMerge(t, pool)
	q := mergeQuery(0, "MergeA", "MergeB", "MergeC")
	today, err := q.Build()
	if err != nil {
		t.Fatal(err)
	}
	wantToday := integIDs(integPage(t, pool, q))
	// Postgres ends it (57014), not the Go backstop: pgx's broken-connection close also cancels the
	// backend, so the probe below alone would pass without the SET LOCAL.
	legs := q.mergeLegs()
	stmt, err := q.BuildMultiBaseMerge(legs)
	if err != nil {
		t.Fatal(err)
	}
	_, err = runShape5(integtest.Ctx(t), &Deps{Tx: sleepBeginner{pool, "5"}, MultiBaseMergeTimeout: time.Millisecond}, stmt)
	if pgErr := (*pgconn.PgError)(nil); !errors.As(err, &pgErr) || pgErr.Code != "57014" {
		t.Fatalf("shape 5 under a 1ms timeout: %v, want statement_timeout's 57014", err)
	}
	obs := &outcomes{}
	d := &Deps{DB: pool, Tx: sleepBeginner{pool, "5"}, MultiBaseMerge: on{}, MultiBaseMergeTimeout: time.Millisecond, ObserveMultiBaseMerge: obs.observe}
	start := time.Now()
	rows, err := pageRows(integtest.Ctx(t), d, &q, today)
	if err != nil {
		t.Fatalf("pageRows: %v", err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("took %s: the sleep ran out instead of the timeout ending it", took)
	}
	integWant(t, "the fallback's page", integIDs(rows), wantToday)
	integWant(t, "outcomes", obs.got, []string{"timeout"})
	time.Sleep(300 * time.Millisecond)
	if n := shape5Running(t, pool); n != 0 {
		t.Fatalf("%d backend(s) still running shape 5 300ms after the timeout", n)
	}
	// The fallback page's cursor is today's: the next page takes today's shape without trying shape 5.
	integSetCursor(&q, *rows[len(rows)-1].CursorID)
	if today, err = q.Build(); err != nil {
		t.Fatal(err)
	}
	if _, err := pageRows(integtest.Ctx(t), d, &q, today); err != nil {
		t.Fatal(err)
	}
	integWant(t, "outcomes after the fallback", obs.got, []string{"timeout", "skipped_cursor"})
}

// The control: with a 10s timeout the same sleeping statement is found running, so the probe above can
// see a shape-5 backend.
func TestIntegrationMultiBaseMergeProbeSeesRunning(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedMerge(t, pool)
	q := mergeQuery(0, "MergeA", "MergeB", "MergeC")
	today, err := q.Build()
	if err != nil {
		t.Fatal(err)
	}
	obs := &outcomes{}
	d := &Deps{DB: pool, Tx: sleepBeginner{pool, "1"}, MultiBaseMerge: on{}, MultiBaseMergeTimeout: 10 * time.Second, ObserveMultiBaseMerge: obs.observe}
	done := make(chan error, 1)
	go func() {
		_, err := pageRows(context.Background(), d, &q, today)
		done <- err
	}()
	time.Sleep(300 * time.Millisecond)
	n := shape5Running(t, pool)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("probe found %d shape-5 backend(s) during a 1s statement, want 1", n)
	}
	integWant(t, "outcomes", obs.got, []string{"served"})
}

// A fallback slower than shape 5's timeout still completes: it runs on the pool, not on the aborted
// transaction that carries the 1ms statement_timeout.
func TestIntegrationMultiBaseMergeSlowFallback(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedMerge(t, pool)
	q := mergeQuery(0, "MergeA", "MergeB", "MergeC")
	today, err := q.Build()
	if err != nil {
		t.Fatal(err)
	}
	obs := &outcomes{}
	d := &Deps{DB: sleepDB{pool, "0.4"}, Tx: sleepBeginner{pool, "5"}, MultiBaseMerge: on{}, MultiBaseMergeTimeout: time.Millisecond, ObserveMultiBaseMerge: obs.observe}
	rows, err := pageRows(integtest.Ctx(t), d, &q, today)
	if err != nil {
		t.Fatalf("slow fallback: %v", err)
	}
	if len(rows) == 0 {
		t.Fatal("slow fallback served no rows")
	}
	integWant(t, "outcomes", obs.got, []string{"timeout"})
}

// Any other shape-5 error (here a statement the server refuses) falls back too, as outcome error.
func TestIntegrationMultiBaseMergeErrorFallsBack(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedMerge(t, pool)
	q := mergeQuery(0, "MergeA", "MergeB", "MergeC")
	today, err := q.Build()
	if err != nil {
		t.Fatal(err)
	}
	obs := &outcomes{}
	d := &Deps{DB: pool, Tx: sleepBeginner{pool, "'x'"}, MultiBaseMerge: on{}, ObserveMultiBaseMerge: obs.observe}
	rows, err := pageRows(integtest.Ctx(t), d, &q, today)
	if err != nil {
		t.Fatalf("error fallback: %v", err)
	}
	integWant(t, "the fallback's page", integIDs(rows), integIDs(integPage(t, pool, q)))
	integWant(t, "outcomes", obs.got, []string{"error"})
}

// countDB counts the statements today's shape sends.
type countDB struct {
	Querier
	n *int
}

func (c countDB) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	*c.n++
	return c.Querier.Query(ctx, sql, args...)
}

// A page of a shape-5 scroll never runs today's shape: its cursor is a slice score, which today's
// shape would read as a whole-model score and skip or repeat models. Shape 5 failing on it is
// errMergeCursorLost and the flag off an empty page; Serve ends the feed on both (lead's decisions,
// 2026-12-13). Revert control: without the
// MergeCursor cases in pageRows both calls run today's shape and return its rows.
func TestIntegrationMultiBaseMergeCursorNeverRunsToday(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedMerge(t, pool)
	q := mergeQuery(0, "MergeA", "MergeB", "MergeC")
	today, err := q.Build()
	if err != nil {
		t.Fatal(err)
	}
	todaySent := 0
	obs := &outcomes{}
	d := &Deps{DB: countDB{pool, &todaySent}, Tx: pool, MultiBaseMerge: on{}, ObserveMultiBaseMerge: obs.observe}
	rows, err := pageRows(integtest.Ctx(t), d, &q, today)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) <= q.Take || !strings.HasPrefix(*rows[q.Take].CursorID, mergeCursorMark) {
		t.Fatalf("the served shape-5 page has no marked next cursor: %d rows", len(rows))
	}
	integSetCursor(&q, *rows[q.Take].CursorID)
	if today, err = q.Build(); err != nil {
		t.Fatal(err)
	}
	d.Tx, d.MultiBaseMergeTimeout = sleepBeginner{pool, "5"}, time.Millisecond
	rows, err = pageRows(integtest.Ctx(t), d, &q, today)
	if !errors.Is(err, errMergeCursorLost) || len(rows) != 0 || todaySent != 0 {
		t.Fatalf("timeout on a shape-5 cursor: %d rows, err %v, today's shape sent %d time(s); want 0, errMergeCursorLost, 0", len(rows), err, todaySent)
	}
	d.MultiBaseMerge = nil
	rows, err = pageRows(integtest.Ctx(t), d, &q, today)
	if err != nil || len(rows) != 0 || todaySent != 0 {
		t.Fatalf("flag off on a shape-5 cursor: %d rows, err %v, today's shape sent %d time(s); want 0, nil, 0", len(rows), err, todaySent)
	}
	integWant(t, "outcomes", obs.got, []string{"served", "timeout", "skipped_flag_off"})
}

// integSetCursor sets q's cursor as servePage does from a request's.
func integSetCursor(q *PageQuery, cursor string) { q.Cursor, q.MergeCursor = parsePageCursor(cursor) }

// integScroll pages a scroll the way /models does, one request per page: page 1 with first, every
// later page with rest, each request with the previous page's nextCursor.
func integScroll(t *testing.T, first, rest *Deps) []int {
	t.Helper()
	q := mergeQuery(0, "MergeA", "MergeB", "MergeC")
	var ids []int
	for i := 0; i < 10; i++ {
		d := rest
		if i == 0 {
			d = first
		}
		today, err := q.Build()
		if err != nil {
			t.Fatal(err)
		}
		rows, err := pageRows(integtest.Ctx(t), d, &q, today)
		if err != nil {
			t.Fatalf("page %d: %v", i+1, err)
		}
		page := integIDs(rows)
		if len(rows) <= q.Take {
			return append(ids, page...)
		}
		ids = append(ids, page[:q.Take]...)
		integSetCursor(&q, *rows[q.Take].CursorID)
	}
	t.Fatal("more than 10 pages")
	return nil
}

// A scroll stays on the shape that started it when the next request would take the other one
// (finding f_04d6cb8f35d0): the flag turned off under a shape-5 scroll, or on under today's. What is
// served is a prefix of the one-shape scroll, so no model twice and none skipped. ModelMetric's whole-model
// hotScore is set to interleave with the slice scores, so a cursor read by the other shape lands mid
// list. Fail-first: on the code before mergeCursorMark both cases fail.
func TestIntegrationMultiBaseMergeCursorAcrossRequests(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedMerge(t, pool)
	integtest.Exec(t, pool, `UPDATE "ModelMetric" SET "hotScore" = 110 - ("modelId" - 3140000) * 5 WHERE "modelId" BETWEEN 3140001 AND 3140013`)
	shape5 := &Deps{DB: pool, Tx: pool, MultiBaseMerge: on{}}
	off := &Deps{DB: pool, Tx: pool}
	for _, c := range []struct {
		name        string
		first, rest *Deps
	}{
		{"shape 5, then the flag off", shape5, off},
		{"the flag off, then on", off, shape5},
	} {
		t.Run(c.name, func(t *testing.T) {
			want := integScroll(t, c.first, c.first)
			got := integScroll(t, c.first, c.rest)
			seen := map[int]bool{}
			dups := 0
			for _, id := range got {
				if seen[id] {
					dups++
				}
				seen[id] = true
			}
			// Skipped: a model the one-shape scroll ranks above the last one served, never served.
			skipped, last := 0, -1
			for i, id := range want {
				if len(got) > 0 && id == got[len(got)-1] {
					last = i
				}
			}
			for _, id := range want[:last+1] {
				if !seen[id] {
					skipped++
				}
			}
			if len(got) > len(want) || !slices.Equal(got, want[:len(got)]) {
				t.Fatalf("served %v against the one-shape scroll %v: %d duplicate(s), %d skipped", got, want, dups, skipped)
			}
		})
	}
}
