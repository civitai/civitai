package feed

import (
	"context"
	"errors"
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
	// RetryNoTimeAnswered: with WithNoTimeAnswer, the request's deadline left less than NoTimeRetryMin
	// after the first failure, so there was no second call here, and the first failure is answered as
	// the app's 503 (UnavailableError, still marked) instead of handed back: the client's own retry is
	// the second call.
	RetryNoTimeAnswered = "no_time_answered"
)

// RetryOutcomes is every outcome of the retry, in a fixed order (the series are seeded).
var RetryOutcomes = []string{RetryRecovered, RetryFailed, RetryOther, RetryHandedBack, RetryNoTimeAnswered}

type feedRetryKey struct{}

type noTimeAnswerKey struct{}

// WithNoTimeAnswer marks computes under ctx to answer, rather than hand back, a feed failure the retry
// has no time for (FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME). The retry's time is split so
// that it has some (noTimeFirstLimit, noTimeRetryLimit), and only when the request's deadline leaves
// less than NoTimeRetryMin after the first failure does fetchInfiniteFeed return that failure still
// marked as the app's 503 (outcome no_time_answered) instead of unmarked (handed_back). It changes
// nothing without WithFeedRetry on the same ctx (no retry, no deadline check: the failure is returned
// marked as always).
func WithNoTimeAnswer(ctx context.Context) context.Context {
	return context.WithValue(ctx, noTimeAnswerKey{}, true)
}

func noTimeAnswerFrom(ctx context.Context) bool {
	on, _ := ctx.Value(noTimeAnswerKey{}).(bool)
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

// The time split of the retry under WithNoTimeAnswer (noTimeFirstLimit, noTimeRetryLimit).
//
// Why: with the 6 s request budget (FEED_GO_REQUEST_BUDGET_MS) and the 5 s feed call, a call that
// fails by timing out leaves under 1 s, never a whole call, so the retry never ran: the feed failures
// that happen are timeouts, and each one was the no-time case. With WithNoTimeAnswer each one was then
// the app's 503 at once, where the hand-back had given the query a second call (the app's). So under
// WithNoTimeAnswer the first call is cut short enough to leave the second call time of its own, and the
// second call needs only a realistic call's time, not a whole 5 s one.
const (
	// NoTimeRetryReserve is the part of the request's remaining time kept back from the first call for
	// the second call and the page computed from its answer.
	NoTimeRetryReserve = 2 * time.Second
	// NoTimePageReserve is the part kept back from the second call for the page computed from its
	// answer (the reads after the feed call).
	NoTimePageReserve = 250 * time.Millisecond
	// NoTimeRetryMin is the least time left after the first failure for which the second call is made:
	// a realistic feed call (most answer in well under a second), plus NoTimePageReserve.
	NoTimeRetryMin = 500 * time.Millisecond
)

// noTimeFirstLimit is the timeout of the first call under WithNoTimeAnswer, for a request with left
// remaining: left minus NoTimeRetryReserve when that is under the fetcher's own per-call timeout
// (attempt), so the retry has its reserve; 0 (no limit of its own: attempt and the request's deadline
// bound it, as without WithNoTimeAnswer) when attempt already leaves the reserve, or when left is not
// over the reserve (no room for both calls: the first call keeps all of it).
func noTimeFirstLimit(left, attempt time.Duration) time.Duration {
	limit := left - NoTimeRetryReserve
	if limit <= 0 || limit >= attempt {
		return 0
	}
	return limit
}

// noTimeRetryLimit is the timeout of the second call under WithNoTimeAnswer, with left remaining after
// the first failure, and whether it is made at all: not under NoTimeRetryMin (the no-time case,
// RetryNoTimeAnswered); else left minus NoTimePageReserve, so a second call that hangs fails as a
// feed call (the app's 503), not as the request's deadline (a hand-back).
func noTimeRetryLimit(left time.Duration) (time.Duration, bool) {
	if left < NoTimeRetryMin {
		return 0, false
	}
	return left - NoTimePageReserve, true
}

// fetchInfiniteFeed is image.getInfinite's feed call (fetchInfiniteFeedOnce), retried once when ctx
// carries WithFeedRetry and the first call failed as the app's 503 (UnavailableError: a failed call
// or a 5xx, on a page no last-good copy can answer). The second call is the one the app would make
// after a hand-back: the same query at once (a GET, no delay), with a whole call's time. If the
// request's deadline leaves less than that, nothing is retried here and the first failure is
// returned unmarked, so the request is handed back and the app's call is the retry.
//
// With WithNoTimeAnswer the time is split instead (noTimeFirstLimit, noTimeRetryLimit): the first
// call is cut short to leave NoTimeRetryReserve, and the second call is made whenever NoTimeRetryMin
// is left; only under that is the first failure returned still marked, so the route answers the app's
// 503 and the client's retry is the second call. The set of requests this can answer with the 503 is
// the set the hand-back took (a first result marked UnavailableError); every other first result (an
// answer, a refusal status, an unmarked failure, the request ending) is returned as it was, without a
// second call.
func fetchInfiniteFeed(ctx context.Context, f FeedFetcher, query string, viewer Viewer) (feedsvc.Answer, error) {
	observe, on := feedRetryFrom(ctx)
	noTime := on && noTimeAnswerFrom(ctx)
	var first time.Duration
	if deadline, ok := ctx.Deadline(); ok && noTime && lastGoodUncacheable(viewer, query) {
		// Only a page whose failure is the app's 503 (and so retried) is cut short: an anonymous first
		// page's call keeps its whole time, as without WithNoTimeAnswer.
		first = noTimeFirstLimit(time.Until(deadline), attemptTimeout(f))
	}
	ans, err := fetchInfiniteFeedOnce(ctx, f, query, viewer, first)
	var unavailable *UnavailableError
	if err == nil || !errors.As(err, &unavailable) {
		return ans, err
	}
	if !on {
		return ans, err
	}
	var second time.Duration
	if deadline, ok := ctx.Deadline(); ok && noTime {
		limit, retry := noTimeRetryLimit(time.Until(deadline))
		if !retry {
			observe(RetryNoTimeAnswered)
			return ans, err
		}
		second = limit
	} else if ok && time.Until(deadline) < attemptTimeout(f) {
		observe(RetryHandedBack)
		return ans, unavailable.Fallback
	}
	ans, err = fetchInfiniteFeedOnce(ctx, f, query, viewer, second)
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
