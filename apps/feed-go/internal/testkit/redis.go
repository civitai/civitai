// Package testkit holds hermetic fakes shared by the unit and golden tests: an in-memory Redis that
// answers the handful of commands this service sends, and pgx.Rows over literal values. Only tests
// import it; the binary never does.
package testkit

import (
	"context"
	"errors"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Redis is an in-memory redis.UniversalClient for the commands this service sends: GET, HGET,
// HGETALL, SET, SET NX, INCR, SET with SetArgs (NX and an absolute expiry), SADD and (pipelined) DEL,
// EXISTS, EXPIRE, HSETNX, HLEN, PFADD and EVAL of a registered script, directly or in a pipeline (MULTI
// included: TxPipelined). Any other command panics (the embedded nil
// interface), so a test never passes on a command the fake silently ignored.
//
// Failure modes: Err makes every command fail with it (a transport failure); KeyErr, when it returns
// an error for a key, fails only the commands on that key with it (one shard of a cluster down, the
// rest of the pipeline answering); Delay holds every call (direct or pipelined) for that long or until
// the context ends, whichever is first, and a context that ends first fails the call with the
// context's error (a slow store under a deadline).
type Redis struct {
	redis.UniversalClient

	mu sync.Mutex
	tx sync.Mutex // held by TxPipelined
	// script is held while a script runs (Eval): Redis runs a Lua script atomically, so two concurrent
	// EVALs of a read-modify-write script never interleave.
	script  sync.Mutex
	strings map[string][]byte
	hashes  map[string]map[string]string
	sets    map[string]map[string]bool
	ttls    map[string]time.Duration
	at      map[string]time.Time

	Err    error
	KeyErr func(key string) error
	Delay  time.Duration

	// Calls counts round trips (one per direct command, one per Pipelined call).
	Calls int
}

// NewRedis returns an empty fake.
func NewRedis() *Redis {
	return &Redis{
		strings: map[string][]byte{},
		hashes:  map[string]map[string]string{},
		sets:    map[string]map[string]bool{},
		ttls:    map[string]time.Duration{},
		at:      map[string]time.Time{},
	}
}

// SetString stores a string value.
func (r *Redis) SetString(key string, val []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.strings[key] = append([]byte(nil), val...)
}

// SetHash stores a hash.
func (r *Redis) SetHash(key string, fields map[string]string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	h := make(map[string]string, len(fields))
	for k, v := range fields {
		h[k] = v
	}
	r.hashes[key] = h
}

// String returns a stored string value and whether it exists.
func (r *Redis) String(key string) ([]byte, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	v, ok := r.strings[key]
	return v, ok
}

// Expiry returns the expiry a SET gave key (0 = none or absent). (Not TTL: that name belongs to the
// embedded client interface.)
func (r *Redis) Expiry(key string) time.Duration {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.ttls[key]
}

// ExpiresAt returns the absolute expiry a SET with SetArgs.ExpireAt gave key (zero = none or absent).
// (Not ExpireAt: that name belongs to the embedded client interface.)
func (r *Redis) ExpiresAt(key string) time.Time {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.at[key]
}

// Members returns a set's members, sorted.
func (r *Redis) Members(key string) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]string, 0, len(r.sets[key]))
	for m := range r.sets[key] {
		out = append(out, m)
	}
	sort.Strings(out)
	return out
}

// AllKeys returns every key holding a value of any type, sorted. (Not KEYS: that name belongs to the
// embedded client interface.)
func (r *Redis) AllKeys() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]string, 0, len(r.strings)+len(r.hashes)+len(r.sets))
	for k := range r.strings {
		out = append(out, k)
	}
	for k := range r.hashes {
		out = append(out, k)
	}
	for k := range r.sets {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// wait applies Delay and the context; a non-nil error fails the call.
func (r *Redis) wait(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if r.Delay > 0 {
		t := time.NewTimer(r.Delay)
		defer t.Stop()
		select {
		case <-t.C:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return r.Err
}

// keyErr is KeyErr's verdict on key (nil = the command runs).
func (r *Redis) keyErr(key string) error {
	if r.KeyErr == nil {
		return nil
	}
	return r.KeyErr(key)
}

func (r *Redis) get(key string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if v, ok := r.strings[key]; ok {
		return string(v), nil
	}
	return "", redis.Nil
}

func (r *Redis) hget(key, field string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if v, ok := r.hashes[key][field]; ok {
		return v, nil
	}
	return "", redis.Nil
}

func (r *Redis) hgetall(key string) map[string]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := map[string]string{}
	for k, v := range r.hashes[key] {
		out[k] = v
	}
	return out
}

func (r *Redis) set(key string, val any, ttl time.Duration) {
	var b []byte
	switch t := val.(type) {
	case []byte:
		b = append([]byte(nil), t...)
	case string:
		b = []byte(t)
	default:
		panic("testkit.Redis: SET of an unsupported value type")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.strings[key] = b
	r.ttls[key] = ttl
	delete(r.at, key)
}

func (r *Redis) sadd(key string, members ...any) int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.sets[key]
	if s == nil {
		s = map[string]bool{}
		r.sets[key] = s
	}
	var n int64
	for _, m := range members {
		v, ok := m.(string)
		if !ok {
			panic("testkit.Redis: SADD of a non-string member")
		}
		if !s[v] {
			s[v] = true
			n++
		}
	}
	return n
}

func (r *Redis) count() {
	r.mu.Lock()
	r.Calls++
	r.mu.Unlock()
}

// Get is GET.
func (r *Redis) Get(ctx context.Context, key string) *redis.StringCmd {
	r.count()
	if err := r.wait(ctx); err != nil {
		return redis.NewStringResult("", err)
	}
	if err := r.keyErr(key); err != nil {
		return redis.NewStringResult("", err)
	}
	return redis.NewStringResult(r.get(key))
}

// HGet is HGET.
func (r *Redis) HGet(ctx context.Context, key, field string) *redis.StringCmd {
	r.count()
	if err := r.wait(ctx); err != nil {
		return redis.NewStringResult("", err)
	}
	if err := r.keyErr(key); err != nil {
		return redis.NewStringResult("", err)
	}
	return redis.NewStringResult(r.hget(key, field))
}

// HGetAll is HGETALL.
func (r *Redis) HGetAll(ctx context.Context, key string) *redis.MapStringStringCmd {
	r.count()
	cmd := redis.NewMapStringStringCmd(ctx, "hgetall", key)
	if err := r.wait(ctx); err != nil {
		cmd.SetErr(err)
		return cmd
	}
	if err := r.keyErr(key); err != nil {
		cmd.SetErr(err)
		return cmd
	}
	cmd.SetVal(r.hgetall(key))
	return cmd
}

// Pipelined runs fn against a pipeline whose commands all answer at once, as one round trip. Like
// go-redis it returns the first command error (redis.Nil included).
func (r *Redis) Pipelined(ctx context.Context, fn func(redis.Pipeliner) error) ([]redis.Cmder, error) {
	return r.pipelined(ctx, fn, nil)
}

// pipelined is Pipelined, running the queued commands under tx when it is set (after Delay, so a
// stalled transaction does not hold the others).
func (r *Redis) pipelined(ctx context.Context, fn func(redis.Pipeliner) error, tx *sync.Mutex) ([]redis.Cmder, error) {
	r.count()
	p := &pipe{r: r, ctx: ctx}
	if err := fn(p); err != nil {
		return nil, err
	}
	failErr := r.wait(ctx)
	if tx != nil {
		tx.Lock()
		defer tx.Unlock()
	}
	for _, op := range p.ops {
		op(failErr)
	}
	var first error
	for _, c := range p.cmds {
		if err := c.Err(); err != nil && first == nil {
			first = err
		}
	}
	return p.cmds, first
}

// TxPipelined is MULTI ... EXEC: Pipelined, with the queued commands run while no other transaction
// runs, so concurrent transactions each see the state the one before left (as Redis runs a MULTI).
func (r *Redis) TxPipelined(ctx context.Context, fn func(redis.Pipeliner) error) ([]redis.Cmder, error) {
	return r.pipelined(ctx, fn, &r.tx)
}

// pipe queues commands; their results are filled in when Pipelined executes them.
type pipe struct {
	redis.Pipeliner
	r    *Redis
	ctx  context.Context
	cmds []redis.Cmder
	ops  []func(failErr error)
}

func (p *pipe) Get(ctx context.Context, key string) *redis.StringCmd {
	cmd := redis.NewStringCmd(ctx, "get", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		v, err := p.r.get(key)
		cmd.SetVal(v)
		cmd.SetErr(err)
	})
	return cmd
}

func (p *pipe) HGet(ctx context.Context, key, field string) *redis.StringCmd {
	cmd := redis.NewStringCmd(ctx, "hget", key, field)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		v, err := p.r.hget(key, field)
		cmd.SetVal(v)
		cmd.SetErr(err)
	})
	return cmd
}

func (p *pipe) HGetAll(ctx context.Context, key string) *redis.MapStringStringCmd {
	cmd := redis.NewMapStringStringCmd(ctx, "hgetall", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		cmd.SetVal(p.r.hgetall(key))
	})
	return cmd
}

func (p *pipe) Set(ctx context.Context, key string, val any, ttl time.Duration) *redis.StatusCmd {
	cmd := redis.NewStatusCmd(ctx, "set", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		p.r.set(key, val, ttl)
		cmd.SetVal("OK")
	})
	return cmd
}

// SetArgs is SET with SetArgs, pipelined: Mode "NX" (or none) and ExpireAt only; any other argument
// panics, so a test never passes on an option the fake ignored. NX on a held key answers redis.Nil and
// writes nothing, as go-redis reports it.
func (p *pipe) SetArgs(ctx context.Context, key string, val any, a redis.SetArgs) *redis.StatusCmd {
	if (a.Mode != "" && a.Mode != "NX") || a.TTL != 0 || a.KeepTTL || a.Get || a.MatchValue != nil || a.MatchDigest != 0 {
		panic("testkit.Redis: SetArgs option not modelled")
	}
	cmd := redis.NewStatusCmd(ctx, "set", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		if a.Mode == "NX" && p.r.Has(key) {
			cmd.SetErr(redis.Nil)
			return
		}
		p.r.set(key, val, 0)
		p.r.mu.Lock()
		if !a.ExpireAt.IsZero() {
			p.r.at[key] = a.ExpireAt
		}
		p.r.mu.Unlock()
		cmd.SetVal("OK")
	})
	return cmd
}

func (p *pipe) SAdd(ctx context.Context, key string, members ...any) *redis.IntCmd {
	cmd := redis.NewIntCmd(ctx, "sadd", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		cmd.SetVal(p.r.sadd(key, members...))
	})
	return cmd
}

// PFAdd is PFADD, pipelined: the fake keeps the members as a set (Members reads them), where a real
// HyperLogLog keeps only an estimate; 1 when a member was new, else 0, as PFADD answers whether its
// estimate changed.
func (p *pipe) PFAdd(ctx context.Context, key string, members ...any) *redis.IntCmd {
	cmd := redis.NewIntCmd(ctx, "pfadd", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		if p.r.sadd(key, members...) > 0 {
			cmd.SetVal(1)
			return
		}
		cmd.SetVal(0)
	})
	return cmd
}

// HSetNX is HSETNX, pipelined: true (and the field written) only when the hash did not hold field.
func (p *pipe) HSetNX(ctx context.Context, key, field string, val any) *redis.BoolCmd {
	v, ok := val.(string)
	if !ok {
		panic("testkit.Redis: HSETNX of a non-string value")
	}
	cmd := redis.NewBoolCmd(ctx, "hsetnx", key, field)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		p.r.mu.Lock()
		defer p.r.mu.Unlock()
		h := p.r.hashes[key]
		if h == nil {
			h = map[string]string{}
			p.r.hashes[key] = h
		}
		if _, held := h[field]; held {
			cmd.SetVal(false)
			return
		}
		h[field] = v
		cmd.SetVal(true)
	})
	return cmd
}

// HLen is HLEN, pipelined: the number of fields of the hash (0 when absent).
func (p *pipe) HLen(ctx context.Context, key string) *redis.IntCmd {
	cmd := redis.NewIntCmd(ctx, "hlen", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		p.r.mu.Lock()
		defer p.r.mu.Unlock()
		cmd.SetVal(int64(len(p.r.hashes[key])))
	})
	return cmd
}

// exists is EXISTS over one key: 1 when it holds a value of any type (an empty hash is no key).
func (r *Redis) exists(key string) int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.strings[key]; ok {
		return 1
	}
	if len(r.hashes[key]) > 0 || len(r.sets[key]) > 0 {
		return 1
	}
	return 0
}

// Exists is EXISTS, pipelined. One key per command (a cluster pipeline sends one per slot anyway);
// several keys panic, so a test never passes on a count the fake did not compute.
func (p *pipe) Exists(ctx context.Context, keys ...string) *redis.IntCmd {
	if len(keys) != 1 {
		panic("testkit.Redis: EXISTS of other than one key")
	}
	key := keys[0]
	cmd := redis.NewIntCmd(ctx, "exists", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		cmd.SetVal(p.r.exists(key))
	})
	return cmd
}

// setNX is SET NX with an expiry: false (and nothing written) when key holds a value of any type.
func (r *Redis) setNX(key string, val any, ttl time.Duration) bool {
	r.mu.Lock()
	_, s := r.strings[key]
	_, h := r.hashes[key]
	_, m := r.sets[key]
	r.mu.Unlock()
	if s || h || m {
		return false
	}
	r.set(key, val, ttl)
	return true
}

// Has reports whether key holds a value of any type.
func (r *Redis) Has(key string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, s := r.strings[key]
	_, h := r.hashes[key]
	_, m := r.sets[key]
	return s || h || m
}

// Hash returns a stored hash (nil when absent).
func (r *Redis) Hash(key string) map[string]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.hashes[key] == nil {
		return nil
	}
	out := map[string]string{}
	for k, v := range r.hashes[key] {
		out[k] = v
	}
	return out
}

func (p *pipe) SetNX(ctx context.Context, key string, val any, ttl time.Duration) *redis.BoolCmd {
	cmd := redis.NewBoolCmd(ctx, "set", key, "nx")
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		cmd.SetVal(p.r.setNX(key, val, ttl))
	})
	return cmd
}

// incr is INCR: the integer the key holds plus one (a missing key counts from 0 and keeps no expiry;
// an existing key keeps its expiry); a value that is not a base-10 integer fails, as Redis refuses it.
func (r *Redis) incr(key string) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var n int64
	if v, ok := r.strings[key]; ok {
		parsed, err := strconv.ParseInt(string(v), 10, 64)
		if err != nil {
			return 0, errors.New("ERR value is not an integer or out of range")
		}
		n = parsed
	} else {
		delete(r.ttls, key)
		delete(r.at, key)
	}
	n++
	r.strings[key] = []byte(strconv.FormatInt(n, 10))
	return n, nil
}

// Incr is INCR, pipelined (TxPipelined included).
func (p *pipe) Incr(ctx context.Context, key string) *redis.IntCmd {
	cmd := redis.NewIntCmd(ctx, "incr", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		n, err := p.r.incr(key)
		if err != nil {
			cmd.SetErr(err)
			return
		}
		cmd.SetVal(n)
	})
	return cmd
}

// Del is DEL, pipelined: the number of the keys that held a value.
func (p *pipe) Del(ctx context.Context, keys ...string) *redis.IntCmd {
	cmd := redis.NewIntCmd(ctx, "del")
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		for _, key := range keys {
			if failErr == nil {
				failErr = p.r.keyErr(key)
			}
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		var n int64
		p.r.mu.Lock()
		for _, key := range keys {
			_, s := p.r.strings[key]
			_, h := p.r.hashes[key]
			_, m := p.r.sets[key]
			if s || h || m {
				n++
			}
			delete(p.r.strings, key)
			delete(p.r.hashes, key)
			delete(p.r.sets, key)
			delete(p.r.ttls, key)
		}
		p.r.mu.Unlock()
		cmd.SetVal(n)
	})
	return cmd
}

// Expire is EXPIRE, pipelined: true when key held a value (its expiry is then d).
func (p *pipe) Expire(ctx context.Context, key string, d time.Duration) *redis.BoolCmd {
	cmd := redis.NewBoolCmd(ctx, "expire", key)
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		if failErr == nil {
			failErr = p.r.keyErr(key)
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		if !p.r.Has(key) {
			cmd.SetVal(false)
			return
		}
		p.r.mu.Lock()
		p.r.ttls[key] = d
		p.r.mu.Unlock()
		cmd.SetVal(true)
	})
	return cmd
}

// Scripts maps a Lua script's exact text to the fake's implementation of it, for EVAL. A script
// not registered panics, so a test never passes on one the fake did not run.
var Scripts = map[string]func(r *Redis, keys []string, args []any) (any, error){}

// Eval is EVAL, pipelined, of a script registered in Scripts (run atomically under the fake's
// state).
func (p *pipe) Eval(ctx context.Context, script string, keys []string, args ...any) *redis.Cmd {
	fn, ok := Scripts[script]
	if !ok {
		panic("testkit.Redis: EVAL of an unregistered script")
	}
	cmd := redis.NewCmd(ctx, "eval")
	p.cmds = append(p.cmds, cmd)
	p.ops = append(p.ops, func(failErr error) {
		for _, key := range keys {
			if failErr == nil {
				failErr = p.r.keyErr(key)
			}
		}
		if failErr != nil {
			cmd.SetErr(failErr)
			return
		}
		p.r.script.Lock()
		v, err := fn(p.r, keys, args)
		p.r.script.Unlock()
		cmd.SetVal(v)
		cmd.SetErr(err)
	})
	return cmd
}

// DelKey deletes key of any type (for a script implementation).
func (r *Redis) DelKey(key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.strings, key)
	delete(r.hashes, key)
	delete(r.sets, key)
	delete(r.ttls, key)
	delete(r.at, key)
}

// SetStringTTL stores a string value with an expiry (0: none).
func (r *Redis) SetStringTTL(key string, val []byte, ttl time.Duration) {
	r.SetString(key, val)
	r.mu.Lock()
	defer r.mu.Unlock()
	if ttl > 0 {
		r.ttls[key] = ttl
	}
}

// SetHashTTL stores a hash with an expiry (for a script implementation).
func (r *Redis) SetHashTTL(key string, fields map[string]string, ttl time.Duration) {
	r.SetHash(key, fields)
	r.mu.Lock()
	defer r.mu.Unlock()
	if ttl > 0 {
		r.ttls[key] = ttl
	}
}

// ErrDown is a stand-in transport failure.
var ErrDown = errors.New("testkit: redis is down")
