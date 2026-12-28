package hiddenprefs

import (
	"context"
	crand "crypto/rand"
	"encoding/hex"
	"fmt"
	"math/rand/v2"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/safe"
)

// The write-back (Deps.WriteBack, FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK, default off): a field this
// service read from the database is written into the hash as createUserCache's get writes it
// (`redis.packed.hSet(hashKey, field, data)`, msgpackr's `pack`, then `redis.expire(hashKey,
// getHiddenCacheExpiry(), 'NX')`), with one difference that keeps it from resurrecting a stale value.
//
// The hazard: every write path commits to the database and then drops the field it changed
// (`refreshCache`: HDEL). A fill that read the database BEFORE that commit and writes AFTER the HDEL puts
// the old value back, where it stands until the hash expires (up to ~4.5h). Node's own fill has this
// race; this port must not add to it, and must never overwrite a field another writer filled.
//
// So each missing field is LEASED before the database read: its sentinel is set where the field is absent
// (LeaseScript, one round trip with the hash's EXPIRE NX). The value is written only if the field still
// holds this request's sentinel (WriteScript, a compare-and-set). Every writer that touches the field in
// between removes the lease:
//   - a write path's HDEL (the change this read may predate): the write is skipped;
//   - Node's fill (HSET over it) or another writer: the write is skipped (never overwritten);
//   - a Node reader: the sentinel does not unpack (0xc1 plus trailing bytes: msgpackr throws, and its
//     packed hGet / hGetAll evicts the field with HDEL and reads the database): the write is skipped.
//
// A field the hash already held (null, or not unpacking) is never leased, so never written, with one
// exception: a lease (any request's) older than LeaseStaleAfter is taken over, its holder's write then
// skipped. That is what makes a lease left behind harmless. A lease can outlive its request: a read that
// fails or a write that fails releases its leases (ReleaseScript, compare-and-delete), but that release
// is itself best effort, and a lease EVAL the client gave up on (a timeout) may still run on the server
// after the release. Such a lease reads as a miss to every reader (Node evicts it on read), is never
// written by its holder (its write was skipped or failed), and is taken over by the next fill after
// LeaseStaleAfter, so the user's fills are not wasted for the hash's life.
//
// The residual race is the replica's: a change committed on the primary and dropped before the lease is
// taken can still be missing from the replica this reads, exactly as in Node's own fill (which is why the
// block lists, here as there, read the primary).
//
// No write fails the request: each round trip (the lease, the write, a release) is bounded by
// WriteTimeout and detached from the request's cancellation, and only counted (FillWrittenBack,
// FillWriteBackSkipped, FillWriteBackFailed). The bound holds only on a Writer that applies the context
// deadline to its socket I/O: feed-go's shared cache client does not (it is built without
// ContextTimeoutEnabled), so cmd/feed-go wires a dedicated client with ContextTimeoutEnabled, read and
// write timeouts of WriteTimeout and no retries (writeBackClient there).

// Writer is the cache cluster's write side: EVALs, pipelined.
type Writer interface {
	Pipelined(ctx context.Context, fn func(redis.Pipeliner) error) ([]redis.Cmder, error)
}

// DefaultWriteTimeout bounds each write-back round trip (the lease, the write, the release) when
// Deps.WriteTimeout is 0.
const DefaultWriteTimeout = 250 * time.Millisecond

// Fill outcomes, per field (Deps.Observe): read from the database or not, then written back, skipped
// (the lease was gone: another writer, a delete or a reader touched the field) or failed.
const (
	FillFilled           = "filled"
	FillFailed           = "failed"
	FillWrittenBack      = "written_back"
	FillWriteBackSkipped = "writeback_skipped"
	FillWriteBackFailed  = "writeback_failed"
)

// FillOutcomes are every Observe outcome (the metric's seeded label values).
var FillOutcomes = []string{FillFilled, FillFailed, FillWrittenBack, FillWriteBackSkipped, FillWriteBackFailed}

// LeaseScript: KEYS[1] the hash; ARGV[1] the expiry in seconds, ARGV[2] the sentinel, ARGV[3]
// SentinelPrefix, ARGV[4] the stale cutoff (milliseconds since the epoch: a lease stamped before it is
// stale), ARGV[5..] the fields. Leases each field that is absent or holds a stale lease (1 leased, 0 the
// field is held), then EXPIRE NX when any was leased. Returns the results in field order.
const LeaseScript = `local out = {}
local any = false
local plen = #ARGV[3]
local cutoff = tonumber(ARGV[4])
for i = 5, #ARGV do
  local v = redis.call('HGET', KEYS[1], ARGV[i])
  local free = v == false
  if not free and string.sub(v, 1, plen) == ARGV[3] then
    local at = tonumber(string.sub(v, plen + 1, plen + 13))
    free = at ~= nil and at < cutoff
  end
  if free then
    redis.call('HSET', KEYS[1], ARGV[i], ARGV[2])
    out[#out + 1] = 1
    any = true
  else
    out[#out + 1] = 0
  end
end
if any then redis.call('EXPIRE', KEYS[1], ARGV[1], 'NX') end
return out`

// WriteScript: KEYS[1] the hash; ARGV[1] the expiry in seconds, ARGV[2] the sentinel, then field, value
// pairs. HSET each field whose value is still the sentinel (1 written, 0 skipped), then EXPIRE NX when
// any was written (createUserCache's `expire(hashKey, ttl, 'NX')`). Returns the results in pair order.
const WriteScript = `local out = {}
local any = false
for i = 3, #ARGV, 2 do
  if redis.call('HGET', KEYS[1], ARGV[i]) == ARGV[2] then
    redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1])
    out[#out + 1] = 1
    any = true
  else
    out[#out + 1] = 0
  end
end
if any then redis.call('EXPIRE', KEYS[1], ARGV[1], 'NX') end
return out`

// ReleaseScript: KEYS[1] the hash; ARGV[1] the sentinel, ARGV[2..] the fields. HDEL each field whose
// value is still the sentinel.
const ReleaseScript = `for i = 2, #ARGV do
  if redis.call('HGET', KEYS[1], ARGV[i]) == ARGV[1] then redis.call('HDEL', KEYS[1], ARGV[i]) end
end
return 1`

// SentinelPrefix starts every lease value: 0xc1 (msgpack's never-used code: msgpackr's unpack throws on
// it with the bytes that follow, and jspack does not decode it), so every reader takes a leased field as
// a miss. A sentinel is SentinelPrefix, the lease's time (13 decimal digits of milliseconds since the
// epoch, LeaseScript's stale test), ":" and a random token.
const SentinelPrefix = "\xc1feed-go-hidden-prefs-lease:"

// LeaseStaleAfter is how old a lease is before the next fill takes it over (LeaseScript): far longer
// than a fill's read and write (each bounded by the request budget and WriteTimeout), so a live lease is
// never taken, and short enough that a lease left behind costs a few fills, not the hash's hours.
const LeaseStaleAfter = 30 * time.Second

// sentinel is the lease value for a lease taken at now.
func sentinel(now time.Time, token string) string {
	return SentinelPrefix + fmt.Sprintf("%013d", now.UnixMilli()) + ":" + token
}

// lease is one request's leased fields.
type lease struct {
	sentinel string
	ttl      time.Duration
	fields   []string
}

// NodeExpiry is getHiddenCacheExpiry: 4 hours plus up to 30 minutes of jitter (whole seconds).
func NodeExpiry() time.Duration {
	return time.Duration(60*60*4+rand.IntN(60*30)) * time.Second //nolint:gosec // G404: expiry jitter (Node's Math.random), not a secret
}

func (d *Deps) writesBack() bool { return d.FillMisses && d.WriteBack && d.Writer != nil }

func (d *Deps) writeTimeout() time.Duration {
	if d.WriteTimeout > 0 {
		return d.WriteTimeout
	}
	return DefaultWriteTimeout
}

func (d *Deps) expiry() time.Duration {
	if d.Expiry != nil {
		return d.Expiry()
	}
	return NodeExpiry()
}

func (d *Deps) observe(field, outcome string) {
	if d.Observe != nil {
		d.Observe(field, outcome)
	}
}

// eval runs one script, bounded by writeTimeout and detached from the request's cancellation.
func (d *Deps) eval(ctx context.Context, script, key string, args ...any) ([]int64, error) {
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), d.writeTimeout())
	defer cancel()
	var cmd *redis.Cmd
	_, err := d.Writer.Pipelined(wctx, func(p redis.Pipeliner) error {
		cmd = p.Eval(wctx, script, []string{key}, args...)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return cmd.Int64Slice()
}

func (d *Deps) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

// takeLease leases the missing fields (LeaseScript). A failed lease (an error or the time bound) is
// every field's FillWriteBackFailed and nil (nothing will be written), after a best-effort release of
// whatever the EVAL may still lease on the server; a field the hash holds is not leased.
func (d *Deps) takeLease(ctx context.Context, key string, missing []string) *lease {
	var b [16]byte
	_, _ = crand.Read(b[:])
	now := d.now()
	l := &lease{sentinel: sentinel(now, hex.EncodeToString(b[:])), ttl: d.expiry()}
	args := make([]any, 0, 4+len(missing))
	args = append(args, strconv.Itoa(int(l.ttl/time.Second)), l.sentinel, SentinelPrefix,
		strconv.FormatInt(now.Add(-LeaseStaleAfter).UnixMilli(), 10))
	for _, f := range missing {
		args = append(args, f)
	}
	got, err := d.eval(ctx, LeaseScript, key, args...)
	if err != nil || len(got) != len(missing) {
		for _, f := range missing {
			d.observe(f, FillWriteBackFailed)
		}
		d.releaseInBackground(ctx, key, &lease{sentinel: l.sentinel, fields: missing})
		return nil
	}
	for i, f := range missing {
		if got[i] == 1 {
			l.fields = append(l.fields, f)
		} else {
			d.observe(f, FillWriteBackSkipped)
		}
	}
	return l
}

// releaseLease drops the leases l holds (ReleaseScript): after a failed read (in line), a failed lease or
// a failed write (in the background, so a slow cache does not hold the request for a third round trip).
// Best effort and bounded like every round trip: a lease left behind reads as a miss and is taken over
// after LeaseStaleAfter.
func (d *Deps) releaseLease(ctx context.Context, key string, l *lease) {
	if l == nil || len(l.fields) == 0 {
		return
	}
	args := make([]any, 0, 1+len(l.fields))
	args = append(args, l.sentinel)
	for _, f := range l.fields {
		args = append(args, f)
	}
	_, _ = d.eval(ctx, ReleaseScript, key, args...)
}

// writeLeased writes each leased field's value, packed as msgpackr's `pack` writes it (jspack.Pack),
// where the lease still stands (WriteScript). A failed write releases the leases.
func (d *Deps) writeLeased(ctx context.Context, key string, l *lease, lists map[string][]any) {
	if l == nil || len(l.fields) == 0 {
		return
	}
	args := make([]any, 0, 2+2*len(l.fields))
	args = append(args, strconv.Itoa(int(l.ttl/time.Second)), l.sentinel)
	for _, f := range l.fields {
		args = append(args, f, string(jspack.Pack(lists[f])))
	}
	got, err := d.eval(ctx, WriteScript, key, args...)
	failed := err != nil || len(got) != len(l.fields)
	for i, f := range l.fields {
		switch {
		case failed:
			d.observe(f, FillWriteBackFailed)
		case got[i] == 1:
			d.observe(f, FillWrittenBack)
		default:
			d.observe(f, FillWriteBackSkipped)
		}
	}
	if failed {
		d.releaseInBackground(ctx, key, l)
	}
}

// releaseInBackground runs releaseLease on its own goroutine, through safe.Go: a recover only catches a
// panic on its own goroutine, and this one is outside the request's, so without it a panic there
// would take the process down. A recovered panic is dropped like a failed release (the lease is
// taken over once stale).
func (d *Deps) releaseInBackground(ctx context.Context, key string, l *lease) {
	go func() {
		_ = safe.Go(func() error {
			d.releaseLease(ctx, key, l)
			return nil
		})()
	}()
}
