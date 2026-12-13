package modelfeed

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/civitai/civitai/apps/feed-go/internal/engagedmodels"
)

// MultiBaseMergeFlag is the Flipt boolean that sends a multi-pick Hot page to shape 5
// (PageQuery.BuildMultiBaseMerge). Off, every page runs today's statement.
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
// served (shape 5 answered), timeout (statement_timeout or the backstop: today's shape answered),
// error (any other shape-5 error: today's shape answered), and the skips, in the order they are
// checked (no transaction wired, the flag off, an input shape 5 does not take, the request already
// fell back once).
var MultiBaseMergeOutcomes = []string{"served", "timeout", "error", "skipped_no_tx", "skipped_flag_off", "skipped_input", "skipped_pinned"}

// mergeRun is one request's shape-5 state across its page loop.
type mergeRun struct {
	// pinned: a page fell back, so the rest of the loop takes today's shape (one timeout per request,
	// and a fallback page's whole-model cursor is never read as a slice score).
	pinned bool
	// served: shape 5 answered a page, so the loop's cursor is a slice score that today's shape
	// would misread; a later fallback ends the loop instead (an empty page, the last cursor kept).
	served bool
}

// pageRows runs a page: shape 5 when it applies and answers, else today's statement on d.DB, except
// after a served shape-5 page of the same loop, where a fallback returns no rows (mergeRun.served).
func pageRows(ctx context.Context, d *Deps, q *PageQuery, today SQL, run *mergeRun) ([]modelRow, error) {
	if rows, ok, err := multiBaseMerge(ctx, d, q, run); ok {
		return rows, err
	}
	pgRows, err := d.DB.Query(ctx, today.Text, today.Args...)
	if err != nil {
		return nil, err
	}
	return scanModelRows(pgRows)
}

// multiBaseMerge answers a multi-pick Hot page with shape 5; ok false means today's shape answers it.
// Only multi-pick Hot pages are observed.
func multiBaseMerge(ctx context.Context, d *Deps, q *PageQuery, run *mergeRun) (rows []modelRow, ok bool, err error) {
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
	legs := q.mergeLegs()
	if legs == nil {
		observe("skipped_input", 0)
		return nil, false, nil
	}
	if run != nil && run.pinned {
		observe("skipped_pinned", 0)
		return nil, false, nil
	}
	stmt, err := q.BuildMultiBaseMerge(legs)
	if err != nil {
		observe("error", 0)
		return nil, false, nil
	}
	start := time.Now()
	rows, err = runShape5(ctx, d, stmt)
	took := time.Since(start)
	if err == nil {
		observe("served", took)
		if run != nil {
			run.served = true
		}
		return rows, true, nil
	}
	if ctx.Err() != nil {
		// The request itself ended: nothing to fall back for.
		observe("error", took)
		return nil, true, ctx.Err()
	}
	outcome := "error"
	var pgErr *pgconn.PgError
	if (errors.As(err, &pgErr) && pgErr.Code == "57014") || errors.Is(err, context.DeadlineExceeded) || pgconn.Timeout(err) {
		outcome = "timeout"
	}
	observe(outcome, took)
	if run == nil {
		return nil, false, nil
	}
	run.pinned = true
	if run.served {
		// No rows: Serve ends its loop on an empty page, with the last shape-5 page's nextCursor.
		return nil, true, nil
	}
	return nil, false, nil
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
