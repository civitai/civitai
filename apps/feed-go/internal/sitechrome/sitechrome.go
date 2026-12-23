// Package sitechrome answers three of the page-chrome tRPC reads every page of the web app makes: the
// header's live indicator (`system.getLiveNow`, getLiveNow in src/server/services/system-cache.ts),
// the footer's status dot (`system.getSiteStatus`, getSiteStatus in
// src/server/services/site-status.service.ts), each one GET of one key of the cache cluster, and the
// footer's bug dot (`bug.getLatest`, getLatestBugUpdate in src/server/services/bug.service.ts), one
// replica statement per domain per minute. Each is the same for every viewer. Nothing is written.
// DESIGN.md §39.
package sitechrome

import (
	"context"
	"errors"
	"math"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// LiveNowKey is REDIS_KEYS.LIVE_NOW (packages/civitai-redis/src/client.ts): `'true'` or `'false'`, a
// plain string written by setLiveNow.
const LiveNowKey = "live-now"

// SiteStatusKey is REDIS_KEYS.SITE_STATUS: a msgpack-packed SiteStatusState written by pollSiteStatus
// (`redis.packed.set`, no compression).
const SiteStatusKey = "site-status"

// SiteStatusStaleMS is SITE_STATUS_STALE_MS (src/shared/utils/site-status.ts): past it since the last
// read the poller recorded, the dot is no longer shown.
const SiteStatusStaleMS = 10 * 60 * 1000

// Hand-back reasons of this package.
const (
	// ReasonLiveNowRead: the live-now GET failed (not a missing key). Node's read rejects and the
	// procedure answers a 500; the app answers it here too.
	ReasonLiveNowRead = "live-now-read"
	// ReasonSiteStatusRead: the site-status GET failed (not a missing key). Node's read rejects (500).
	ReasonSiteStatusRead = "site-status-read"
	// ReasonSiteStatusValue: a site-status value this port does not read as Node does: not msgpack
	// (Node's safeUnpack reads it as null and EVICTS the key, a write this service never makes), not a
	// map, a `checkedAt` that is not a finite number, or a `dot` that is absent or not one of the
	// writer's values (`red`, `yellow`, null).
	ReasonSiteStatusValue = "site-status-value"
)

// Reasons are every hand-back reason this package returns, for the route's seeded series.
var Reasons = []string{ReasonLiveNowRead, ReasonSiteStatusRead, ReasonSiteStatusValue, ReasonBugLatestRead, ReasonBugLatestUnconfigured}

// Deps reads the cache cluster. Prefix is CACHE_KEY_PREFIX (empty in production; the same prefix the
// packed reader takes): REDIS_KEYS is prefixed as a whole (applyCacheKeyPrefix).
type Deps struct {
	Redis  redis.UniversalClient
	Prefix string
}

// LiveNow is getLiveNow: the key's value is exactly `true`. A missing key is false; any other value
// (`false`, empty, anything) is false too, as `cachedLiveNow === 'true'` reads it.
//
// Node memoizes the read per process for 5 s (LIVE_NOW_INPROC_TTL_MS); this reads it on every call, so
// a flip shows here up to 5 s before a warm Node pod shows it.
func LiveNow(ctx context.Context, d *Deps) (bool, error) {
	v, err := d.Redis.Get(ctx, d.Prefix+LiveNowKey).Result()
	if errors.Is(err, redis.Nil) {
		return false, nil
	}
	if err != nil {
		return false, fallback.Wrap(ReasonLiveNowRead, err)
	}
	return v == "true", nil
}

// SiteStatus is getSiteStatus at nowMS (epoch milliseconds): `{ dot: currentDot(state, now) }`, where
// state is the packed SiteStatusState (null when the key is missing). currentDot is null without a
// state or once `now - checkedAt > SITE_STATUS_STALE_MS`, else the state's dot.
func SiteStatus(ctx context.Context, d *Deps, nowMS int64) (superjson.Object, error) {
	b, err := d.Redis.Get(ctx, d.Prefix+SiteStatusKey).Bytes()
	if errors.Is(err, redis.Nil) {
		return dotAnswer(nil), nil
	}
	if err != nil {
		return nil, fallback.Wrap(ReasonSiteStatusRead, err)
	}
	dot, err := CurrentDot(b, nowMS)
	if err != nil {
		return nil, err
	}
	return dotAnswer(dot), nil
}

// CurrentDot is currentDot over one packed SiteStatusState: nil (JS null) or "red" / "yellow".
func CurrentDot(packed []byte, nowMS int64) (any, error) {
	v, err := hydrate.Unpack(packed)
	if err != nil {
		return nil, fallback.Wrap(ReasonSiteStatusValue, err)
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, fallback.Newf(ReasonSiteStatusValue, "a %T, not a map", v)
	}
	checkedAt, ok := finite(m["checkedAt"])
	if !ok {
		return nil, fallback.New(ReasonSiteStatusValue)
	}
	raw, present := m["dot"]
	if !present {
		return nil, fallback.New(ReasonSiteStatusValue)
	}
	var dot any
	switch raw {
	case nil:
	case "red", "yellow":
		dot = raw
	default:
		return nil, fallback.New(ReasonSiteStatusValue)
	}
	// isStale: `now - state.checkedAt > SITE_STATUS_STALE_MS`, in doubles as JS computes it.
	if float64(nowMS)-checkedAt > SiteStatusStaleMS {
		return nil, nil
	}
	return dot, nil
}

// finite is a msgpack number as the JS number it unpacks to, ok only when it is finite.
func finite(v any) (float64, bool) {
	var f float64
	switch n := v.(type) {
	case int64:
		f = float64(n)
	case uint64:
		f = float64(n)
	case float64:
		f = n
	default:
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

// dotAnswer is the procedure's `{ dot }`.
func dotAnswer(dot any) superjson.Object {
	return superjson.Object{{Key: "dot", Val: dot}}
}

// ---- bug.getLatest ----------------------------------------------------------------------------------

// Querier is the replica pool (a *pgxpool.Pool in production).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// LatestBugSQL is getLatestBugUpdate's Prisma findFirst (src/server/services/bug.service.ts) as SQL:
// the newest `updatedAt` of a bug that is not disabled, published at or before now, unresolved, and
// whose `domain` overlaps the request's (`hasSome`: [all] with no domain, else [all, domain]). $1 is
// the instant (UTC), $2 the domain list.
const LatestBugSQL = `SELECT "updatedAt" FROM "Bug" WHERE "disabled" = false AND "publishedAt" <= $1 AND "publishedAt" IS NOT NULL AND "resolvedAt" IS NULL AND "domain" && $2::text[]::"DomainColor"[] ORDER BY "updatedAt" DESC LIMIT 1`

// LatestBugTTL is LATEST_BUG_UPDATE_INPROC_TTL_MS (CacheTTL.xs, 60 s): Node memoizes each domain's
// answer per process for this long; this service does the same.
const LatestBugTTL = 60 * time.Second

// ReasonBugLatestRead: the statement failed. Node's findFirst rejects (500); the app answers it.
const ReasonBugLatestRead = "bug-latest-read"

// ReasonBugLatestUnconfigured: a BugDeps without a ReadTimeout.
const ReasonBugLatestUnconfigured = "bug-latest-unconfigured"

// BugDeps reads the replica, behind a per-process memo per domain with one read in flight per domain
// (createKeyedTtlMemo / createTtlMemo, src/server/utils/ttl-memoize.ts).
type BugDeps struct {
	Replica Querier
	// ReadTimeout bounds the one shared read of an expiry: the request budget (FEED_GO_REQUEST_BUDGET_MS,
	// config.Config.RequestBudget), the longest any caller waiting on it is allowed to take. The read runs
	// detached from every caller's context (context.WithoutCancel), so this is its only bound. Zero: the
	// route is unconfigured (ReasonBugLatestUnconfigured), never an unbounded read.
	ReadTimeout time.Duration

	mu      sync.Mutex
	memo    map[string]bugMemo
	flights map[string]*bugFlight
	// gen is bumped per started read; a read writes the memo only when no later-started read has written
	// it already, so an older answer never replaces a newer one.
	gen uint64
}

type bugMemo struct {
	v     int64
	until time.Time
	gen   uint64
}

// bugFlight is one read in progress; its callers wait on done and share v and err.
type bugFlight struct {
	done chan struct{}
	v    int64
	err  error
}

// LatestBug is getLatestBugUpdate({ domain }) at now: the newest qualifying bug's `updatedAt` in epoch
// milliseconds, 0 when there is none. domain is "" (no color: the statement matches `all` only) or a
// DomainColor.
//
// As Node's memo: an answer younger than LatestBugTTL is returned as it is; otherwise the callers that
// arrive while a read for the domain is in flight share that one read (single-flight), so an expiry
// under load is one statement, not one per caller. A successful read is memoized for LatestBugTTL from
// when it finished (`expiresAt: now() + ttlMs` after the fetch); a failure is returned to every caller
// sharing it and never memoized. The read runs detached from every caller's context
// (context.WithoutCancel of the first caller's, so its values but not its cancellation or deadline)
// and bounded by d.ReadTimeout: the caller that started it leaving does not fail the others sharing it.
// A caller whose own context ends while it waits (the first caller included) returns its context's
// error at once, and the read goes on for the others.
func LatestBug(ctx context.Context, d *BugDeps, domain string, now time.Time) (int64, error) {
	if d.ReadTimeout <= 0 {
		return 0, fallback.New(ReasonBugLatestUnconfigured)
	}
	d.mu.Lock()
	if m, ok := d.memo[domain]; ok && clock.Now().Before(m.until) {
		d.mu.Unlock()
		return m.v, nil
	}
	if f, ok := d.flights[domain]; ok {
		d.mu.Unlock()
		return waitFlight(ctx, f)
	}
	if d.flights == nil {
		d.flights = map[string]*bugFlight{}
	}
	f := &bugFlight{done: make(chan struct{})}
	d.flights[domain] = f
	d.gen++
	gen := d.gen
	d.mu.Unlock()

	go d.runFlight(context.WithoutCancel(ctx), f, domain, now, gen)
	return waitFlight(ctx, f)
}

// waitFlight is one caller's wait on a shared read: its answer, or the caller's own context error.
func waitFlight(ctx context.Context, f *bugFlight) (int64, error) {
	select {
	case <-f.done:
		return f.v, f.err
	case <-ctx.Done():
		return 0, fallback.Wrap(ReasonBugLatestRead, ctx.Err())
	}
}

// runFlight sends the read under detached (no caller's cancellation) bounded by d.ReadTimeout, memoizes
// a success unless a later-started read already wrote the domain, and releases every waiter.
func (d *BugDeps) runFlight(detached context.Context, f *bugFlight, domain string, now time.Time, gen uint64) {
	rctx, cancel := context.WithTimeout(detached, d.ReadTimeout)
	defer cancel()
	f.v, f.err = readLatestBug(rctx, d.Replica, domain, now)

	d.mu.Lock()
	if d.flights[domain] == f {
		delete(d.flights, domain)
	}
	if f.err == nil {
		if m, ok := d.memo[domain]; !ok || m.gen < gen {
			if d.memo == nil {
				d.memo = map[string]bugMemo{}
			}
			d.memo[domain] = bugMemo{v: f.v, until: clock.Now().Add(LatestBugTTL), gen: gen}
		}
	}
	d.mu.Unlock()
	close(f.done)
}

// readLatestBug sends LatestBugSQL once.
func readLatestBug(ctx context.Context, q Querier, domain string, now time.Time) (int64, error) {
	domains := []string{"all"}
	if domain != "" {
		domains = append(domains, domain)
	}
	rows, err := q.Query(ctx, LatestBugSQL, now.UTC(), domains)
	if err != nil {
		return 0, fallback.Wrap(ReasonBugLatestRead, err)
	}
	defer rows.Close()
	var v int64
	if rows.Next() {
		var at time.Time
		if err := rows.Scan(&at); err != nil {
			return 0, fallback.Wrap(ReasonBugLatestRead, err)
		}
		v = at.UnixMilli()
	}
	if err := rows.Err(); err != nil {
		return 0, fallback.Wrap(ReasonBugLatestRead, err)
	}
	return v, nil
}
