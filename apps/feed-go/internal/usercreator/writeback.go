package usercreator

import (
	"context"
	crand "crypto/rand"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/safe"
)

// The write-back (Deps.WriteBack, with FEED_GO_USER_CREATOR_SERVE_CACHE_MISS outside eval mode): the
// record this service read from the database is written into the entry as userCreatorCache's fetch
// writes it (createCachedObject: `redis.packed.set(key, { ...record, cachedAt }, { EX: ttl })`, a plain
// SET, msgpackr's `pack`), with one difference that keeps it from resurrecting a stale card.
//
// The hazard: every write path commits to the database and then busts the entry (bustUserCreatorCache:
// SET of the `{ id, debounce: true }` marker, EX USER_CREATOR_BUST_WINDOW_S). A fill that read the
// database BEFORE that commit and writes AFTER the bust puts the old card back over the marker (or
// after it expired), where it stands until the entry's TTL. Node's own fill has this race (its SET is
// unconditional; the service's doc says so); this port must not add to it, and must never overwrite a
// value another writer put there.
//
// So the entry is LEASED before the database read: its sentinel is SET where the key is absent
// (LeaseScript). The record is written only if the key still holds this request's sentinel
// (WriteScript, a compare-and-set). Every writer that touches the key in between removes the lease:
//   - a bust (SET of the debounce marker) or any other SET (Node's fill, another write): the write is
//     skipped (never overwritten);
//   - a Node reader: the sentinel does not unpack (0xc1 plus trailing bytes: msgpackr throws, and the
//     packed read UNLINKs the key and looks the card up): the write is skipped;
//   - the key's own expiry (LeaseTTL): the write is skipped.
//
// A key holding anything but a lease is never leased (Serve hands it back or serves it), with one
// exception: a lease (any request's) stamped more than LeaseStaleAfter ago is taken over, its holder's
// write then skipped. A lease can outlive its request: a read that fails or a write that fails releases
// it (ReleaseScript, compare-and-delete), but that release is best effort, and a lease EVAL the client
// gave up on (a timeout) may still run on the server after the release. Such a lease reads as a miss
// to every reader (Node evicts it, this service fills past it), is never written by its holder, is taken
// over after LeaseStaleAfter and expires after LeaseTTL.
//
// The residual race is the replica's: a change committed on the primary and busted before the lease is
// taken can still be missing from the replica this reads, exactly as in Node's own fill (which reads
// the same replica, and whose bust window exists for that lag).
//
// No write fails the request: each round trip (the lease, the write, a release) is bounded by
// WriteTimeout and detached from the request's cancellation, and only counted. The bound holds only on
// a Writer that applies the context deadline to its socket I/O, which cmd/feed-go's
// boundedCacheClient is.

// Writer is the cache cluster's write side: EVALs, pipelined.
type Writer interface {
	Pipelined(ctx context.Context, fn func(redis.Pipeliner) error) ([]redis.Cmder, error)
}

// DefaultWriteTimeout bounds each write-back round trip when Deps.WriteTimeout is 0.
const DefaultWriteTimeout = 250 * time.Millisecond

// EntryTTL is the entry's EX: USER_CREATOR_CACHE_TTL (CacheTTL.xs) with no stale-while-revalidate tail
// (resolveCacheExpiry). The golden's `cache.ttl` (the real createUserCreatorCache's) pins it.
const EntryTTL = 60 * time.Second

// LeaseStaleAfter is how old a lease is before the next fill takes it over: far longer than a fill's
// read and write (bounded by the request budget and WriteTimeout), so a live lease is never taken.
const LeaseStaleAfter = 30 * time.Second

// LeaseTTL is the lease's own EX, so one left behind is gone without a takeover.
const LeaseTTL = 2 * LeaseStaleAfter

// SentinelPrefix starts every lease value: 0xc1 (msgpack's never-used code: msgpackr's unpack throws on
// it with the bytes that follow, and jspack does not decode it), so every reader takes a leased key as
// a miss. A sentinel is SentinelPrefix, the lease's time (13 decimal digits of milliseconds since the
// epoch, LeaseScript's stale test), ":" and a random token.
const SentinelPrefix = "\xc1feed-go-user-creator-lease:"

// IsLease reports whether a value is a lease (any request's).
func IsLease(v []byte) bool { return strings.HasPrefix(string(v), SentinelPrefix) }

// LeaseScript: KEYS[1] the entry; ARGV[1] the sentinel, ARGV[2] SentinelPrefix, ARGV[3] the stale cutoff
// (milliseconds since the epoch: a lease stamped before it is stale), ARGV[4] the lease's EX in seconds.
// Leases the key when it is absent or holds a stale lease: 1 leased, 0 held.
const LeaseScript = `local v = redis.call('GET', KEYS[1])
local free = v == false
if not free then
  local plen = #ARGV[2]
  if string.sub(v, 1, plen) == ARGV[2] then
    local at = tonumber(string.sub(v, plen + 1, plen + 13))
    free = at ~= nil and at < tonumber(ARGV[3])
  end
end
if free then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[4])
  return 1
end
return 0`

// WriteScript: KEYS[1] the entry; ARGV[1] the sentinel, ARGV[2] the packed entry, ARGV[3] its EX in
// seconds. SETs the entry only where the key still holds the sentinel: 1 written, 0 skipped.
const WriteScript = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  return 1
end
return 0`

// ReleaseScript: KEYS[1] the entry; ARGV[1] the sentinel. DELs the key only where it still holds it.
const ReleaseScript = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0`

// Fill outcomes (Deps.Observe): read from the database (filled, not_found or failed), then, with the
// write-back on, written_back, writeback_skipped (the lease was held by another fill, or gone: a bust,
// another writer or a reader touched the key) or writeback_failed.
const (
	FillFilled           = "filled"
	FillNotFound         = "not_found"
	FillFailed           = "failed"
	FillWrittenBack      = "written_back"
	FillWriteBackSkipped = "writeback_skipped"
	FillWriteBackFailed  = "writeback_failed"
)

// FillOutcomes are every Observe outcome (the metric's seeded label values).
var FillOutcomes = []string{FillFilled, FillNotFound, FillFailed, FillWrittenBack, FillWriteBackSkipped, FillWriteBackFailed}

// FillLatencyOutcomes are the fill latency's outcomes.
var FillLatencyOutcomes = []string{FillFilled, FillNotFound, FillFailed}

func (d *Deps) writesBack() bool { return d.FillMisses && d.WriteBack && d.Writer != nil }

func (d *Deps) writeTimeout() time.Duration {
	if d.WriteTimeout > 0 {
		return d.WriteTimeout
	}
	return DefaultWriteTimeout
}

func (d *Deps) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func (d *Deps) observe(outcome string) {
	if d.Observe != nil {
		d.Observe(LookupCacheMiss, outcome)
	}
}

// eval runs one script, bounded by writeTimeout and detached from the request's cancellation.
func (d *Deps) eval(ctx context.Context, script, key string, args ...any) (int64, error) {
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), d.writeTimeout())
	defer cancel()
	var cmd *redis.Cmd
	_, err := d.Writer.Pipelined(wctx, func(p redis.Pipeliner) error {
		cmd = p.Eval(wctx, script, []string{key}, args...)
		return nil
	})
	if err != nil {
		return 0, err
	}
	return cmd.Int64()
}

// sentinel is the lease value for a lease taken at now.
func sentinel(now time.Time, token string) string {
	return SentinelPrefix + fmt.Sprintf("%013d", now.UnixMilli()) + ":" + token
}

// takeLease leases key (LeaseScript) and returns the sentinel, or "" when nothing will be written: the
// key is held (FillWriteBackSkipped) or the lease failed (FillWriteBackFailed, after a best-effort
// release of whatever the EVAL may still lease on the server).
func (d *Deps) takeLease(ctx context.Context, key string) string {
	var b [16]byte
	_, _ = crand.Read(b[:])
	now := d.now()
	s := sentinel(now, hex.EncodeToString(b[:]))
	got, err := d.eval(ctx, LeaseScript, key, s, SentinelPrefix,
		strconv.FormatInt(now.Add(-LeaseStaleAfter).UnixMilli(), 10), strconv.Itoa(int(LeaseTTL/time.Second)))
	switch {
	case err != nil:
		d.observe(FillWriteBackFailed)
		d.releaseInBackground(ctx, key, s)
		return ""
	case got != 1:
		d.observe(FillWriteBackSkipped)
		return ""
	}
	return s
}

// releaseLease drops the lease s (ReleaseScript). Best effort and bounded like every round trip: a
// lease left behind reads as a miss, is taken over after LeaseStaleAfter and expires after LeaseTTL.
func (d *Deps) releaseLease(ctx context.Context, key, s string) {
	if s == "" {
		return
	}
	_, _ = d.eval(ctx, ReleaseScript, key, s)
}

// writeLeased writes packed where the lease s still stands (WriteScript), with the entry's EX. A
// failed write releases the lease in the background.
func (d *Deps) writeLeased(ctx context.Context, key, s string, packed []byte) {
	if s == "" {
		return
	}
	got, err := d.eval(ctx, WriteScript, key, s, string(packed), strconv.Itoa(int(EntryTTL/time.Second)))
	switch {
	case err != nil:
		d.observe(FillWriteBackFailed)
		d.releaseInBackground(ctx, key, s)
	case got == 1:
		d.observe(FillWrittenBack)
	default:
		d.observe(FillWriteBackSkipped)
	}
}

// releaseInBackground runs releaseLease on its own goroutine, through safe.Go: a recover only catches a
// panic on its own goroutine, and this one is outside the request's, so without it a panic there
// would take the process down. A recovered panic is dropped like a failed release.
func (d *Deps) releaseInBackground(ctx context.Context, key, s string) {
	go func() {
		_ = safe.Go(func() error {
			d.releaseLease(ctx, key, s)
			return nil
		})()
	}()
}
