package testkit

import (
	"strconv"
	"time"
)

// CallerLimitScript is the fake's one implementation of the tRPC caller limit's counter script
// (callerlimit.Script, the app's CALLER_LIMIT_SCRIPT), for registering in Scripts under that script's text:
// ARGV holds three values per key (TTL seconds, limit, scope `c`/`a`); every caller counter is
// incremented first (a new one gets its TTL); if any is then over its limit the account counters are
// left alone and answered 0, else they are incremented too. One total per key, in KEYS order.
//
// It is the Lua's steps, not the Lua: the script itself runs against a real Redis Cluster in the
// integration tier (internal/callerlimit/integration_test.go), which is what catches a Lua bug.
func CallerLimitScript(r *Redis, keys []string, args []any) (any, error) { //nolint:unparam // Scripts' signature
	out := make([]any, len(keys))
	incr := func(i int) int64 {
		v, _ := r.String(keys[i])
		n, _ := strconv.ParseInt(string(v), 10, 64)
		n++
		ttl := r.Expiry(keys[i])
		if n == 1 {
			secs, _ := strconv.Atoi(args[3*i].(string))
			ttl = time.Duration(secs) * time.Second
		}
		r.SetStringTTL(keys[i], []byte(strconv.FormatInt(n, 10)), ttl)
		return n
	}
	over := false
	for i := range keys {
		if args[3*i+2] == "c" {
			n := incr(i)
			if limit, _ := strconv.ParseInt(args[3*i+1].(string), 10, 64); n > limit {
				over = true
			}
			out[i] = n
		}
	}
	for i := range keys {
		if args[3*i+2] == "a" {
			if over {
				out[i] = int64(0)
			} else {
				out[i] = incr(i)
			}
		}
	}
	return out, nil
}

// CallerLimitRefundScript is the fake's implementation of the caller limit's refund script
// (callerlimit.RefundScript): each key that still exists is decremented, keeping its TTL; a missing one
// is not re-created.
func CallerLimitRefundScript(r *Redis, keys []string, _ []any) (any, error) { //nolint:unparam // Scripts' signature
	for _, k := range keys {
		if v, ok := r.String(k); ok {
			n, _ := strconv.ParseInt(string(v), 10, 64)
			r.SetStringTTL(k, []byte(strconv.FormatInt(n-1, 10)), r.Expiry(k))
		}
	}
	return int64(0), nil
}
