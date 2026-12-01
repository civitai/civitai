package feed

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

// The outcomes of the image.getInfinite feed-call retry (feed_go_feed_retry_total{outcome}).
const (
	// RetryRecovered: the second call answered 200 (the page is then computed from it; the request can
	// still end past its budget, the `deadline` fallback).
	RetryRecovered = "recovered"
	// RetryFailed: the second call failed as the first did (a failed call or a 5xx), so the request
	// is the app's 503 (UnavailableError).
	RetryFailed = "failed"
	// RetryOther: the second call ended any other way (a status that is neither 200 nor 5xx, or the
	// request's own context ending), handled as that answer always is.
	RetryOther = "other"
	// RetryHandedBack: the request's deadline left less than one full feed call, so there was no
	// second call here: the request is handed back unmarked and the app's own call is the retry.
	RetryHandedBack = "handed_back"
	// RetryShortRecovered: with WithShortRetry, the deadline left less than one full feed call but at
	// least ShortRetryMin, so the second call was made here with the time left, and it answered 200.
	RetryShortRecovered = "short_recovered"
	// RetryShortHandedBack: the same short second call failed as the first did (a failed call or a
	// 5xx): the request is handed back unmarked, as without WithShortRetry, and the app's own call is
	// the third.
	RetryShortHandedBack = "short_handed_back"
)

// RetryOutcomes is every outcome of the retry, in a fixed order (the series are seeded).
var RetryOutcomes = []string{RetryRecovered, RetryFailed, RetryOther, RetryHandedBack, RetryShortRecovered, RetryShortHandedBack}

type feedRetryKey struct{}

type shortRetryKey struct{}

// WithShortRetry (FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME) gives the retry a second call
// when the request's deadline leaves less than one whole feed call: fetchInfiniteFeed then makes it
// with the time left (shortRetryLimit) instead of handing back at once, and still hands back if that
// call fails too. Nothing here answers the app's 503 that the hand-back would not have: the request
// either gets a page from the short call or is handed back exactly as before. It changes nothing
// without WithFeedRetry on the same ctx.
func WithShortRetry(ctx context.Context) context.Context {
	return context.WithValue(ctx, shortRetryKey{}, true)
}

func shortRetryFrom(ctx context.Context) bool {
	on, _ := ctx.Value(shortRetryKey{}).(bool)
	return on
}

// WithFeedRetry turns on the feed-call retry for computes under ctx: an image.getInfinite feed call
// that fails as the app's 503 (UnavailableError) is made once more before that 503 is answered.
// observe is told each retry's outcome (one of RetryOutcomes).
//
// Why: handed back, the request makes the Node app call the feed itself (serveFromFeed, one call
// with its own 5 s FEED_PRIMARY_TIMEOUT_MS), so each request gets two calls, this service's and the
// app's. Node's serveFromFeed has no retry of its own; the hand-back is the second call. A route
// that answers the 503 here (server.Server.AnswerInfiniteFeedUnavailable) would remove it, so it
// sets this to make the second call itself. Only that route sets it: off, the hand-back already
// gives the second call, and a retry here would make a third.
func WithFeedRetry(ctx context.Context, observe func(outcome string)) context.Context {
	if observe == nil {
		observe = func(string) {}
	}
	return context.WithValue(ctx, feedRetryKey{}, observe)
}

func feedRetryFrom(ctx context.Context) (func(string), bool) {
	observe, ok := ctx.Value(feedRetryKey{}).(func(string))
	return observe, ok
}

// attemptTimeout is the time one feed call may take: the fetcher's own (feedsvc.Client.AttemptTimeout),
// else feedsvc.Timeout (FEED_PRIMARY_TIMEOUT_MS).
func attemptTimeout(f FeedFetcher) time.Duration {
	if t, ok := f.(interface{ AttemptTimeout() time.Duration }); ok {
		return t.AttemptTimeout()
	}
	return feedsvc.Timeout
}

// The short second call under WithShortRetry (shortRetryLimit).
//
// Why: with the 6 s request budget (FEED_GO_REQUEST_BUDGET_MS) and the 5 s feed call, the feed
// failures that happen are timeouts, and a timed-out call leaves under 1 s: never a whole call, so
// that failure is always handed back. Most feed calls answer in well under a second, so the time
// left is still worth one call. The first call is never cut short for it: a call that would have
// answered in time still does.
const (
	// ShortRetryMin is the least time left after the first failure for which the short call is made.
	ShortRetryMin = 500 * time.Millisecond
	// ShortRetryPageReserve is the part of the time left kept back from the short call for the page
	// computed from its answer (the reads after the feed call), and so that a short call that hangs
	// fails as a feed call before the request's own deadline ends.
	ShortRetryPageReserve = 250 * time.Millisecond
)

// shortRetryLimit is the timeout of the short second call with left remaining after the first
// failure, and whether it is made at all: not under ShortRetryMin; else left minus
// ShortRetryPageReserve.
func shortRetryLimit(left time.Duration) (time.Duration, bool) {
	if left < ShortRetryMin {
		return 0, false
	}
	return left - ShortRetryPageReserve, true
}

// fetchInfiniteFeed is image.getInfinite's feed call (fetchInfiniteFeedOnce), retried once when ctx
// carries WithFeedRetry and the first call failed as the app's 503 (UnavailableError: a failed call
// or a 5xx, on a page no last-good copy can answer). The second call is the one the app would make
// after a hand-back: the same query at once (a GET, no delay), with a whole call's time. If the
// request's deadline leaves less than that, nothing is retried here and the first failure is
// returned unmarked, so the request is handed back and the app's call is the retry. With
// WithShortRetry that second call is made anyway when at least ShortRetryMin is left, with the time
// left (shortRetryLimit): a page from it is served, and any failure of it is handed back unmarked as
// before. Every other first result (an answer, a refusal status, an unmarked failure, the request
// ending) is returned as it was, without a second call.
func fetchInfiniteFeed(ctx context.Context, f FeedFetcher, query string, viewer Viewer) (feedsvc.Answer, error) {
	ans, err := fetchInfiniteFeedOnce(ctx, f, query, viewer, 0)
	var unavailable *UnavailableError
	if err == nil || !errors.As(err, &unavailable) {
		return ans, err
	}
	observe, on := feedRetryFrom(ctx)
	if !on {
		return ans, err
	}
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) < attemptTimeout(f) {
		limit, short := shortRetryLimit(time.Until(deadline))
		if !shortRetryFrom(ctx) || !short {
			observe(RetryHandedBack)
			return ans, unavailable.Fallback
		}
		ans, err = fetchInfiniteFeedOnce(feedsvc.WithAttempt(ctx, 2), f, query, viewer, limit)
		var again *UnavailableError
		switch {
		case err == nil:
			observe(RetryShortRecovered)
		case errors.As(err, &again):
			observe(RetryShortHandedBack)
			return ans, again.Fallback
		default:
			observe(RetryOther)
		}
		return ans, err
	}
	ans, err = fetchInfiniteFeedOnce(feedsvc.WithAttempt(ctx, 2), f, query, viewer, 0)
	switch {
	case err == nil:
		observe(RetryRecovered)
	case IsUnavailable(err):
		observe(RetryFailed)
	default:
		observe(RetryOther)
	}
	return ans, err
}

// fetchInfiniteFeedOnce is one feed call with serveFromFeed's reading of its result: a 200 answer;
// the request's own context error when it ended first; a failed call (Node's `timeout` / `error`) or
// a 5xx (`status:5xx`) as the `feed-unavailable` / `feed-status` fallback, marked as the app's 503
// when no last-good page can answer it (nodeUnavailable); any other status as the plain
// `feed-status` fallback (Node's empty page). limit, when not 0, is the call's own timeout (on top of
// the fetcher's and the request's): a call it ends is a failed call (`feed-unavailable`, class
// deadline, as the fetcher's own timeout), not the request ending.
func fetchInfiniteFeedOnce(ctx context.Context, f FeedFetcher, query string, viewer Viewer, limit time.Duration) (feedsvc.Answer, error) {
	callCtx := ctx
	if limit > 0 {
		var cancel context.CancelFunc
		callCtx, cancel = context.WithTimeout(ctx, limit)
		defer cancel()
	}
	ans, err := f.Fetch(callCtx, query)
	if err != nil {
		if ctx.Err() != nil {
			return feedsvc.Answer{}, ctx.Err()
		}
		return feedsvc.Answer{}, nodeUnavailable(fallback.Wrap("feed-unavailable", err), viewer, query)
	}
	if ans.Status != 200 {
		status := fallback.Safef("feed-status", "%d", ans.Status)
		if ans.Status >= 500 && ans.Status <= 599 {
			return feedsvc.Answer{}, nodeUnavailable(status, viewer, query)
		}
		return feedsvc.Answer{}, status
	}
	return ans, nil
}

// The outcomes of the gallery's empty-hydrate retry (feed_go_feed_hydrate_retry_total{outcome}).
const (
	// HydrateRescued: the second hydrate of the feed's ids, after HydrateRetryPause, found rows; the
	// page is computed from them.
	HydrateRescued = "rescued"
	// HydrateStillEmpty: the second hydrate found none either: the page is empty with the feed's
	// cursor, the answer Node gives once its own rescue read finds none (answerWithoutFeed's
	// `hydrate:empty`).
	HydrateStillEmpty = "still_empty"
	// HydrateRetryError: the second hydrate failed, or the request ended during the pause: that error
	// is the request's, as a failed first hydrate's is.
	HydrateRetryError = "error"
	// HydrateRetrySkipped: no retry was made, because the request already spent its one, or its
	// deadline leaves less than the pause and a read (hydrateRetryMinLeft): the `feed-hydrate-empty`
	// fallback, as without the switch.
	HydrateRetrySkipped = "skipped"
)

// HydrateRetryOutcomes is every outcome of the empty-hydrate retry, in a fixed order (the series are
// seeded).
var HydrateRetryOutcomes = []string{HydrateRescued, HydrateStillEmpty, HydrateRetryError, HydrateRetrySkipped}

// hydrateRetryMinLeft is the least time the request's deadline must leave for a retry: the pause and
// a hydrate read. With less, the pause would only run into the deadline.
func hydrateRetryMinLeft() time.Duration { return HydrateRetryPause + 500*time.Millisecond }

// HydrateRetryPause is the pause before the second hydrate: long enough for a lagging replica to
// apply the rows the feed already lists, short beside the request budget.
var HydrateRetryPause = 150 * time.Millisecond

type hydrateRetryKey struct{}

// WithHydrateRetry turns on the gallery's empty-hydrate retry for computes under ctx: when the feed
// service lists ids and the replica hydrates none of them, the same replica is read once more after
// HydrateRetryPause, and a second empty read is answered as Node answers it (an empty page with the
// feed's cursor) instead of the `feed-hydrate-empty` fallback. observe is told each retry's outcome
// (one of HydrateRetryOutcomes).
//
// Why the same replica: Node's hydrateWithReadRescue reads the other replica on an empty hydrate,
// which this service does not reach; the likely cause of an empty hydrate is replica lag, which a
// second read of the same replica after a pause covers (operator 2026-12-01, "Retry same replica
// once"). The outcome counts measure whether it does.
//
// At most one retry per request: a page loop or its completions can meet several empty hydrates in a
// lag burst, and each further pause would only spend the budget while the replica is behind. Every
// later one, and one whose deadline leaves less than hydrateRetryMinLeft, falls back as before
// (HydrateRetrySkipped).
func WithHydrateRetry(ctx context.Context, observe func(outcome string)) context.Context {
	if observe == nil {
		observe = func(string) {}
	}
	return context.WithValue(ctx, hydrateRetryKey{}, &hydrateRetry{observe: observe})
}

type hydrateRetry struct {
	observe func(string)
	used    atomic.Bool
}

// HydrateRetryFrom reports the empty-hydrate retry WithHydrateRetry set on ctx: its outcome observer,
// and whether there is one.
func HydrateRetryFrom(ctx context.Context) (func(string), bool) {
	r, ok := ctx.Value(hydrateRetryKey{}).(*hydrateRetry)
	if !ok {
		return nil, false
	}
	return r.observe, true
}

// takeHydrateRetry claims ctx's one retry: the observer and true when the switch set one, it is unused
// and the deadline leaves room; otherwise false (observed as skipped when the switch set one).
func takeHydrateRetry(ctx context.Context) (func(string), bool) {
	r, ok := ctx.Value(hydrateRetryKey{}).(*hydrateRetry)
	if !ok {
		return nil, false
	}
	if dl, has := ctx.Deadline(); (has && time.Until(dl) < hydrateRetryMinLeft()) || !r.used.CompareAndSwap(false, true) {
		r.observe(HydrateRetrySkipped)
		return nil, false
	}
	return r.observe, true
}
