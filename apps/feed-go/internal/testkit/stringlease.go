package testkit

import (
	"strconv"
	"strings"
	"time"
)

// The Go stand-ins of a whole-value lease's three Lua scripts (internal/usercreator/writeback.go:
// LeaseScript, WriteScript, ReleaseScript), for EVAL through Scripts. Their semantics on the real
// cluster are the integration tests' (internal/usercreator/writeback_integration_test.go).

// StringLeaseScript: KEYS[1]; ARGV[1] the sentinel, ARGV[2] the lease prefix, ARGV[3] the stale cutoff
// (milliseconds), ARGV[4] the lease's EX in seconds. SETs the sentinel where the key is absent or holds
// a lease stamped before the cutoff: 1, else 0.
func StringLeaseScript(r *Redis, keys []string, args []any) (any, error) { //nolint:unparam // Scripts' signature
	prefix := args[1].(string)
	v, has := r.String(keys[0])
	free := !has
	if has && strings.HasPrefix(string(v), prefix) {
		rest := string(v)[len(prefix):]
		at, err := strconv.ParseInt(rest[:min(13, len(rest))], 10, 64)
		cutoff, _ := strconv.ParseInt(args[2].(string), 10, 64)
		free = err == nil && at < cutoff
	}
	if !free {
		return int64(0), nil
	}
	secs, _ := strconv.Atoi(args[3].(string))
	r.SetStringTTL(keys[0], []byte(args[0].(string)), time.Duration(secs)*time.Second)
	return int64(1), nil
}

// StringLeaseWriteScript: KEYS[1]; ARGV[1] the sentinel, ARGV[2] the value, ARGV[3] its EX in seconds.
// SETs the value where the key still holds the sentinel: 1, else 0.
func StringLeaseWriteScript(r *Redis, keys []string, args []any) (any, error) { //nolint:unparam // Scripts' signature
	if v, has := r.String(keys[0]); !has || string(v) != args[0].(string) {
		return int64(0), nil
	}
	secs, _ := strconv.Atoi(args[2].(string))
	r.SetStringTTL(keys[0], []byte(args[1].(string)), time.Duration(secs)*time.Second)
	return int64(1), nil
}

// StringLeaseReleaseScript: KEYS[1]; ARGV[1] the sentinel. DELs the key where it still holds it.
func StringLeaseReleaseScript(r *Redis, keys []string, args []any) (any, error) { //nolint:unparam // Scripts' signature
	if v, has := r.String(keys[0]); has && string(v) == args[0].(string) {
		r.DelKey(keys[0])
		return int64(1), nil
	}
	return int64(0), nil
}
