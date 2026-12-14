package modelfeed

import (
	"context"
	"errors"
	"log/slog"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/engagedmodels"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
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

// MultiBaseMergeLegsNone is the legs label of the outcomes observed before the legs are known (the
// skips through skipped_input).
const MultiBaseMergeLegsNone = "n/a"

// MultiBaseMergeLegs are the legs labels of the outcomes observed with legs (mergeLegsBucket).
var MultiBaseMergeLegs = []string{"2-3", "4-10", "11-" + strconv.Itoa(maxMergeLegs)}

// MultiBaseMergeWithLegs reports whether outcome is observed with a legs bucket (else
// MultiBaseMergeLegsNone).
func MultiBaseMergeWithLegs(outcome string) bool {
	return outcome == "served" || outcome == "timeout" || outcome == "error" || outcome == "skipped_rare"
}

// mergeLegsBucket is the legs label of n legs (mergeLegs holds n to 2..maxMergeLegs).
func mergeLegsBucket(n int) string {
	switch {
	case n >= 2 && n <= 3:
		return MultiBaseMergeLegs[0]
	case n >= 4 && n <= 10:
		return MultiBaseMergeLegs[1]
	case n >= 11 && n <= maxMergeLegs:
		return MultiBaseMergeLegs[2]
	}
	return MultiBaseMergeLegsNone
}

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
// every leg for few rows and can hit the 250ms timeout every time (Poses × 44 bases did on the
// replica), costing the page 250ms before today's shape answers it. To add a type,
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
	legsLabel := MultiBaseMergeLegsNone
	observe := func(outcome string, took time.Duration) {
		if d.ObserveMultiBaseMerge != nil {
			d.ObserveMultiBaseMerge(outcome, legsLabel, took)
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
	legsLabel = mergeLegsBucket(len(legs))
	if !mergeTypesAllowed(q.Types) {
		observe("skipped_rare", 0)
		return nil, false, nil
	}
	stmt, err := q.BuildMultiBaseMerge(legs)
	if err != nil {
		observe("error", 0)
		logMergeFailure(ctx, d, q, legs, legsLabel, "error", "build", err, -1, ctx.Err() != nil)
		return nil, true, err
	}
	start := time.Now()
	rows, phase, err := runShape5(ctx, d, stmt)
	took := time.Since(start)
	if err != nil {
		// ended is read once: the outcome and whether the line is written must agree, so every
		// observed timeout has its line (a second ctx.Err() could see the request end in between).
		ended := ctx.Err() != nil
		outcome := "error"
		var pgErr *pgconn.PgError
		if !ended && ((errors.As(err, &pgErr) && pgErr.Code == "57014") || errors.Is(err, context.DeadlineExceeded) || pgconn.Timeout(err)) {
			outcome = "timeout"
		}
		observe(outcome, took)
		logMergeFailure(ctx, d, q, legs, legsLabel, outcome, phase, err, took, ended)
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
// phase is the step that failed: begin (a pool wait lands here), set_timeout, query or commit.
func runShape5(ctx context.Context, d *Deps, stmt SQL) (rows []modelRow, phase string, err error) {
	timeout := d.MultiBaseMergeTimeout
	if timeout <= 0 {
		timeout = multiBaseMergeTimeout
	}
	bctx, cancel := context.WithTimeout(ctx, timeout+50*time.Millisecond)
	defer cancel()
	tx, err := d.Tx.BeginTx(bctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, "begin", err
	}
	phase = "set_timeout"
	_, err = tx.Exec(bctx, "SET LOCAL statement_timeout = '"+strconv.FormatInt(max(timeout.Milliseconds(), 1), 10)+"ms'")
	if err == nil {
		phase = "query"
		var pgRows pgx.Rows
		if pgRows, err = engagedmodels.Unprepared(tx).Query(bctx, stmt.Text, stmt.Args...); err == nil {
			rows, err = scanModelRows(pgRows)
		}
	}
	if err == nil {
		phase = "commit"
		err = tx.Commit(bctx)
	}
	if err != nil {
		rctx, rcancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		_ = tx.Rollback(rctx)
		rcancel()
		return nil, phase, err
	}
	return rows, "", nil
}

// mergeLogSkip are the PageQuery fields a failure line never names in `inputs`: the viewer and the
// cursor (never logged), and the ones it logs by value.
var mergeLogSkip = map[string]bool{
	"ViewerID": true, "IsModerator": true, "KeyUser": true, "Cursor": true, "MergeCursor": true, "Take": true,
	"Sort": true, "BaseModels": true, "Types": true, "CheckpointType": true, "BrowsingLevel": true,
	"Period": true, "PeriodMode": true, "PeriodCutoff": true,
}

// logMergeFailure writes a failed shape-5 page's line (Deps.LogMultiBaseMerge), unless the request
// itself had ended (ended, read once by the caller). took < 0: the statement never ran (no elapsedMs).
func logMergeFailure(ctx context.Context, d *Deps, q *PageQuery, legs []string, legsLabel, outcome, phase string, err error, took time.Duration, ended bool) {
	if d.LogMultiBaseMerge == nil || ended {
		return
	}
	d.LogMultiBaseMerge(ctx, outcome, legsLabel, func() []slog.Attr {
		attrs := []slog.Attr{slog.String("outcome", outcome), slog.String("phase", phase), slog.String("errClass", fallback.Class(err))}
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) {
			attrs = append(attrs, slog.String("pgCode", pgErr.Code))
		}
		if took >= 0 {
			attrs = append(attrs, slog.Int64("elapsedMs", took.Milliseconds()))
		}
		// The input takes any base-model string: only the table's names are written.
		names := make([]string, len(legs))
		for i, bm := range legs {
			names[i] = "(other)"
			if _, ok := generationTypes[bm]; ok {
				names[i] = bm
			} else if _, ok := gateEcosystems[bm]; ok {
				names[i] = bm
			}
		}
		return append(attrs, slog.Int("legs", len(legs)), slog.Any("baseModels", names), slog.Any("types", q.Types),
			slog.String("checkpointType", q.CheckpointType), slog.Int("browsingLevel", browsing.OnlySelectable(q.BrowsingLevel)),
			slog.String("sort", q.Sort), slog.String("period", q.Period), slog.String("periodMode", q.PeriodMode),
			slog.Any("inputs", setPageInputs(q)), slog.Bool("signedIn", q.ViewerID != 0))
	})
}

// setPageInputs names q's non-zero fields outside mergeLogSkip (names only, never values), sorted.
func setPageInputs(q *PageQuery) []string {
	v := reflect.ValueOf(q).Elem()
	t := v.Type()
	var names []string
	for i := range t.NumField() {
		f, fv := t.Field(i), v.Field(i)
		if mergeLogSkip[f.Name] || fv.IsZero() || ((fv.Kind() == reflect.Slice || fv.Kind() == reflect.Map) && fv.Len() == 0) {
			continue
		}
		names = append(names, f.Name)
	}
	slices.Sort(names)
	return names
}
