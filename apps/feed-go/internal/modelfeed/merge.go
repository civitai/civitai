package modelfeed

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/civitai/civitai/apps/feed-go/internal/engagedmodels"
)

// MultiBaseMergeFlag is the Flipt boolean that sends a multi-pick Hot page to shape 5
// (PageQuery.BuildMultiBaseMerge). Off, a page runs today's statement, except a page of a scroll
// shape 5 started, which ends the feed (pageRows).
const MultiBaseMergeFlag = "model-feed-multi-base-merge"

// TxBeginner opens the read-only transaction shape 5 runs in (a *pgxpool.Pool satisfies it).
type TxBeginner interface {
	BeginTx(ctx context.Context, opts pgx.TxOptions) (pgx.Tx, error)
}

// Switch is a live flag (a *flipt.Switch satisfies it; nil reads off).
type Switch interface{ On() bool }

// multiBaseMergeTimeout is shape 5's statement_timeout: Postgres ends the walk, and today's shape
// answers the page.
const multiBaseMergeTimeout = 250 * time.Millisecond

// MultiBaseMergeOutcomes are feed_go_multi_base_merge_seconds' outcomes, one per multi-pick Hot page:
// served (shape 5 answered), timeout (statement_timeout or the backstop), error (any other shape-5
// error), and the skips, in the order they are checked: no transaction wired, the flag off, an
// unmarked cursor (today's shape issued it), an input shape 5 does not take, a type it predictably
// loses on (mergeTypes).
var MultiBaseMergeOutcomes = []string{"served", "timeout", "error", "skipped_no_tx", "skipped_flag_off", "skipped_cursor", "skipped_input", "skipped_rare"}

// mergeCursorMark leads every nextCursor a shape-5 page issues. Shape 5's cursor is a slice's
// hotScore and today's a whole model's, so the two shapes cannot continue each other's scroll; the
// mark says which one issued it. Node never parses it (keysetCursorSchema takes any string and
// model.getAll forwards it), so only parsePageCursor sees it.
const mergeCursorMark = "s5:"

// parsePageCursor splits a request's cursor into the keyset cursor and whether shape 5 issued it.
func parsePageCursor(cursor string) (keyset string, merge bool) {
	if rest, ok := strings.CutPrefix(cursor, mergeCursorMark); ok {
		return rest, true
	}
	return cursor, false
}

// mergeTypes are the type filters shape 5 runs with (no type filter runs it too). A rarer type walks
// every leg for few rows and hits the 250ms timeout every time (Poses × 44 bases: 11 of 11 on the
// replica, 2026-12-13), costing the page 250ms before today's shape answers it. To add a type,
// measure it on the replica first (testdata/multi-base-merge/measure.json) against today's shape.
var mergeTypes = map[string]bool{"Checkpoint": true, "LORA": true}

func mergeTypesAllowed(types []string) bool {
	for _, t := range types {
		if !mergeTypes[t] {
			return false
		}
	}
	return true
}

// errMergeCursorLost: a page of a shape-5 scroll that shape 5 could not answer (timeout or error).
// Today's shape would skip or repeat models from it; Serve ends the scroll instead.
var errMergeCursorLost = errors.New("modelfeed: shape-5 cursor lost")

// pageRows runs a page: shape 5 when it applies and answers, else today's statement on d.DB. A page
// whose cursor shape 5 issued never runs today's statement: with shape 5 off for it (the flag off,
// or an input it no longer takes) the page is empty and ends the feed, and with shape 5 failing it is
// errMergeCursorLost.
func pageRows(ctx context.Context, d *Deps, q *PageQuery, today SQL) ([]modelRow, error) {
	rows, ran, err := multiBaseMerge(ctx, d, q)
	switch {
	case ran && err == nil:
		return rows, nil
	case ran && ctx.Err() != nil:
		return nil, ctx.Err()
	case q.MergeCursor && ran:
		return nil, errMergeCursorLost
	case q.MergeCursor:
		return nil, nil
	}
	pgRows, err := d.DB.Query(ctx, today.Text, today.Args...)
	if err != nil {
		return nil, err
	}
	return scanModelRows(pgRows)
}

// multiBaseMerge answers a multi-pick Hot page with shape 5. ran reports whether shape 5 was sent;
// err is its failure, which today's shape answers unless the cursor is shape 5's (pageRows). Served
// rows carry mergeCursorMark on their cursor. Only multi-pick Hot pages are observed.
func multiBaseMerge(ctx context.Context, d *Deps, q *PageQuery) (rows []modelRow, ran bool, err error) {
	if q.Sort != SortHot || len(q.BaseModels) < 2 {
		return nil, false, nil
	}
	observe := func(outcome string, took time.Duration) {
		if d.ObserveMultiBaseMerge != nil {
			d.ObserveMultiBaseMerge(outcome, took)
		}
	}
	// No transaction first, so the flag-off release check also proves Tx is wired.
	if d.Tx == nil {
		observe("skipped_no_tx", 0)
		return nil, false, nil
	}
	if d.MultiBaseMerge == nil || !d.MultiBaseMerge.On() {
		observe("skipped_flag_off", 0)
		return nil, false, nil
	}
	if q.Cursor != "" && !q.MergeCursor {
		// A scroll today's shape started (before the flag, or on a fallback page) stays on it.
		observe("skipped_cursor", 0)
		return nil, false, nil
	}
	legs := q.mergeLegs()
	if legs == nil {
		observe("skipped_input", 0)
		return nil, false, nil
	}
	if !mergeTypesAllowed(q.Types) {
		observe("skipped_rare", 0)
		return nil, false, nil
	}
	stmt, err := q.BuildMultiBaseMerge(legs)
	if err != nil {
		observe("error", 0)
		return nil, true, err
	}
	start := time.Now()
	rows, err = runShape5(ctx, d, stmt)
	took := time.Since(start)
	if err != nil {
		outcome := "error"
		var pgErr *pgconn.PgError
		if ctx.Err() == nil && ((errors.As(err, &pgErr) && pgErr.Code == "57014") || errors.Is(err, context.DeadlineExceeded) || pgconn.Timeout(err)) {
			outcome = "timeout"
		}
		observe(outcome, took)
		return nil, true, err
	}
	observe("served", took)
	for i := range rows {
		if c := rows[i].CursorID; c != nil {
			marked := mergeCursorMark + *c
			rows[i].CursorID = &marked
		}
	}
	return rows, true, nil
}

// runShape5 runs stmt in a read-only transaction under SET LOCAL statement_timeout, unnamed (its text
// varies with the leg count, so it stays out of the statement cache and no generic plan is reused).
// A Go deadline alone would leave the backend running (pgx's default deadline handler sends no
// cancel), so Postgres ends it; the context is only a backstop. On any error the transaction is rolled
// back, and its connection released, before the caller runs today's shape on the pool.
func runShape5(ctx context.Context, d *Deps, stmt SQL) ([]modelRow, error) {
	timeout := d.MultiBaseMergeTimeout
	if timeout <= 0 {
		timeout = multiBaseMergeTimeout
	}
	bctx, cancel := context.WithTimeout(ctx, timeout+50*time.Millisecond)
	defer cancel()
	tx, err := d.Tx.BeginTx(bctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	var rows []modelRow
	_, err = tx.Exec(bctx, "SET LOCAL statement_timeout = '"+strconv.FormatInt(max(timeout.Milliseconds(), 1), 10)+"ms'")
	if err == nil {
		var pgRows pgx.Rows
		if pgRows, err = engagedmodels.Unprepared(tx).Query(bctx, stmt.Text, stmt.Args...); err == nil {
			rows, err = scanModelRows(pgRows)
		}
	}
	if err == nil {
		err = tx.Commit(bctx)
	}
	if err != nil {
		rctx, rcancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		_ = tx.Rollback(rctx)
		rcancel()
		return nil, err
	}
	return rows, nil
}
