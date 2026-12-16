package usercreator

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The column readers take what pgx's database/sql decoding hands over (and NULL), and refuse anything
// else, so a column type the port does not model fails the read (a hand-back), never a wrong value.
func TestColumnScannersAcceptAndRefuse(t *testing.T) {
	for _, k := range []struct {
		name string
		col  interface {
			Scan(any) error
			value() any
		}
		in   any
		want any
	}{
		{"num null", &numCol{}, nil, nil},
		{"num int32", &numCol{}, int32(7), float64(7)},
		{"num float32", &numCol{}, float32(1.5), float64(1.5)},
		{"text null", &textCol{}, nil, nil},
		{"text string", &textCol{}, "a", "a"},
		{"text bytes", &textCol{}, []byte("b"), "b"},
		{"bool null", &boolCol{}, nil, nil},
		{"bool", &boolCol{}, true, true},
		{"time null", &timeCol{}, nil, nil},
		{"json null", &jsonCol{}, nil, nil},
		{"json string", &jsonCol{}, `{"a":1}`, jspack.O("a", float64(1))},
		{"json bytes", &jsonCol{}, []byte(`[1]`), []any{float64(1)}},
	} {
		if err := k.col.Scan(k.in); err != nil {
			t.Errorf("%s: %v", k.name, err)
			continue
		}
		if got := k.col.value(); !jsonEqualValues(got, k.want) {
			t.Errorf("%s: %#v, want %#v", k.name, got, k.want)
		}
	}
	for _, k := range []struct {
		name string
		col  interface{ Scan(any) error }
		in   any
	}{
		{"num bool", &numCol{}, true},
		{"num text", &numCol{}, "twelve"},
		{"text int", &textCol{}, int64(1)},
		{"bool text", &boolCol{}, "true"},
		{"time text", &timeCol{}, "2026-01-01"},
		{"json int", &jsonCol{}, int64(1)},
		{"json invalid", &jsonCol{}, "{"},
	} {
		if err := k.col.Scan(k.in); err == nil {
			t.Errorf("%s: accepted %#v", k.name, k.in)
		}
	}
}

func jsonEqualValues(a, b any) bool {
	return string(jspack.Pack(a)) == string(jspack.Pack(b))
}

// scriptedReplica answers statement i with rows[i] (nil: an error), and a broken connection with err.
type scriptedReplica struct {
	rows []pgx.Rows
	errs []error
	i    int
}

func (s *scriptedReplica) WithConn(ctx context.Context, fn func(Querier) error) error { return fn(s) }

func (s *scriptedReplica) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	i := s.i
	s.i++
	if i < len(s.errs) && s.errs[i] != nil {
		return nil, s.errs[i]
	}
	return s.rows[i], nil
}

// erroredRows ends with an error (a connection lost mid-result).
type erroredRows struct {
	*testkit.Rows
	err error
}

func (e erroredRows) Err() error { return e.err }

// Every way the read can fail is the fill-failed hand-back, after releasing the lease: the user
// statement, its scan, a user id that is not a number, the stats statement, the rows' own error.
func TestReadFailures(t *testing.T) {
	boom := errors.New("boom")
	badID := userRow(map[string]any{"id": nil})
	badScan := userRow(map[string]any{"muted": "yes"})
	errRows := erroredRows{testkit.NewRows(creatorColumns), boom}
	for _, k := range []struct {
		name string
		rep  *scriptedReplica
	}{
		{"user statement", &scriptedReplica{errs: []error{boom}}},
		{"user scan", &scriptedReplica{rows: []pgx.Rows{testkit.NewRows(creatorColumns, badScan)}}},
		{"user id", &scriptedReplica{rows: []pgx.Rows{testkit.NewRows(creatorColumns, badID)}}},
		{"rows error", &scriptedReplica{rows: []pgx.Rows{errRows}}},
		{"stats scan", &scriptedReplica{rows: []pgx.Rows{testkit.NewRows(creatorColumns, userRow(nil)), testkit.NewRows(statColumns, []any{"x", nil, nil, nil, nil, nil})}}},
		{"stats statement", &scriptedReplica{rows: []pgx.Rows{testkit.NewRows(creatorColumns, userRow(nil)), nil}, errs: []error{nil, boom}}},
	} {
		r := testkit.NewRedis()
		d, seen := fillDeps(r, &fakeReplica{})
		d.Replica = k.rep
		_, err := Serve(context.Background(), d, Request{ID: 42})
		if fallback.Reason(err) != ReasonFillFailed || seen["cache_miss/failed"] != 1 || len(r.AllKeys()) != 0 {
			t.Errorf("%s: %v, outcomes %v, keys %v; want %s, failed, the lease released", k.name, err, seen, r.AllKeys(), ReasonFillFailed)
		}
	}
}

// A username lookup that fails, or maps a row this port does not, is handed back; one that succeeds is
// timed and counted.
func TestUsernameLookupOutcomes(t *testing.T) {
	d, seen := fillDeps(testkit.NewRedis(), &fakeReplica{fail: errors.New("down")})
	var timed []string
	d.ObserveFillLatency = func(lookup, outcome string, _ time.Duration) { timed = append(timed, lookup+"/"+outcome) }
	if _, err := Serve(context.Background(), d, Request{Username: "u", HasUsername: true}); fallback.Reason(err) != ReasonFillFailed {
		t.Errorf("failed read: %v", err)
	}
	d.Replica = &fakeReplica{user: userRow(map[string]any{"cosmetics": []byte(`{}`)})}
	if _, err := Serve(context.Background(), d, Request{Username: "u", HasUsername: true}); fallback.Reason(err) != ReasonFillValue {
		t.Errorf("unmapped row: %v", err)
	}
	d.Replica = &fakeReplica{user: userRow(nil)}
	if v, err := Serve(context.Background(), d, Request{ID: 42, Username: "u", HasUsername: true}); err != nil || v == nil {
		t.Errorf("served: %v, %v", v, err)
	}
	if seen["username/failed"] != 1 || seen["username/filled"] != 2 || len(timed) != 3 {
		t.Errorf("outcomes %v, timed %v", seen, timed)
	}
}

// The mapping's shapes Node's code would throw on, or this port does not model, are the fill-value
// hand-back; the falsy and missing members it does model are mapped as JS reads them.
func TestBuildRecordShapes(t *testing.T) {
	for _, k := range []struct {
		name  string
		over  map[string]any
		check func(jspack.Obj) bool
		err   bool
	}{
		{"cosmetics not an array", map[string]any{"cosmetics": []byte(`{}`)}, nil, true},
		{"a cosmetic not an object", map[string]any{"cosmetics": []byte(`[1]`)}, nil, true},
		{"a cosmetic missing members", map[string]any{"cosmetics": []byte(`[{"cosmeticId":1}]`)}, func(o jspack.Obj) bool {
			c, _ := o.Get("cosmetics")
			e := c.([]any)[0].(jspack.Obj)
			data, _ := e.Get("data")
			cos, _ := e.Get("cosmetic")
			name, _ := cos.(jspack.Obj).Get("name")
			return data == jspack.Undefined{} && name == jspack.Undefined{}
		}, false},
		{"shop not an object", map[string]any{"settings": []byte(`{"creatorShop":true}`)}, func(o jspack.Obj) bool {
			v, _ := o.Get("creatorShopEnabled")
			return v == false
		}, false},
		{"metadata with nothing to strip is kept", map[string]any{"profilePictureMetadata": []byte(`{"a":1}`)}, func(o jspack.Obj) bool {
			p, _ := o.Get("profilePicture")
			m, _ := p.(jspack.Obj).Get("metadata")
			return jsonEqualValues(m, jspack.O("a", float64(1)))
		}, false},
		{"a held picture with no url keeps image", map[string]any{"profilePictureNeedsReview": "minor", "profilePictureUrl": nil}, func(o jspack.Obj) bool {
			v, _ := o.Get("image")
			return v == "https://img.example.test/a.png"
		}, false},
		{"a held picture image does not name keeps image", map[string]any{"profilePictureNeedsReview": "minor"}, func(o jspack.Obj) bool {
			v, _ := o.Get("image")
			return v == "https://img.example.test/a.png"
		}, false},
		{"no picture", map[string]any{"profilePictureId": nil}, func(o jspack.Obj) bool {
			v, _ := o.Get("profilePicture")
			return v == nil
		}, false},
	} {
		rows := testkit.NewRows(creatorColumns, userRow(k.over))
		rows.Next()
		row, err := scanCreatorRow(rows)
		if err != nil {
			t.Fatal(err)
		}
		rec, err := buildRecord(row, nil)
		if k.err {
			if fallback.Reason(err) != ReasonFillValue {
				t.Errorf("%s: %v, want %s", k.name, err, ReasonFillValue)
			}
			continue
		}
		if err != nil || !k.check(rec) {
			t.Errorf("%s: %v, %v", k.name, err, rec)
		}
	}
}

// The defaults: the write-back's bound, the clock, and a release with nothing leased.
func TestDepsDefaults(t *testing.T) {
	d := &Deps{}
	if d.writeTimeout() != DefaultWriteTimeout {
		t.Errorf("default bound %v", d.writeTimeout())
	}
	d.WriteTimeout = time.Second
	if d.writeTimeout() != time.Second {
		t.Errorf("set bound %v", d.writeTimeout())
	}
	if time.Since(d.now()) > time.Minute {
		t.Error("the default clock is not now")
	}
	d.releaseLease(context.Background(), "k", "")     // nothing leased: no round trip (Writer is nil)
	d.writeLeased(context.Background(), "k", "", nil) // likewise
	d.observe(FillFilled)                             // no Observe: nothing
}

// PoolConns hands back the pool's acquire error (a replica that cannot be reached is a failed read).
func TestPoolConnsAcquireError(t *testing.T) {
	pool, err := pgxpool.New(context.Background(), "postgres://x@127.0.0.1:1/x?connect_timeout=1")
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	called := false
	err = PoolConns{Pool: pool}.WithConn(context.Background(), func(Querier) error { called = true; return nil })
	if err == nil || called {
		t.Errorf("%v, called %v; want the acquire error and fn not called", err, called)
	}
}

// The columns the tests hand rows in are the port's, as copies.
func TestColumnLists(t *testing.T) {
	c := CreatorColumns()
	c[0] = "x"
	if creatorColumns[0] != "id" || len(StatColumns()) != 6 {
		t.Error("the column lists are shared, or wrong")
	}
}

// A JSON number input that is not finite is not an id.
func TestNumber(t *testing.T) {
	if _, ok := number(1.5); !ok {
		t.Error("a float64")
	}
	if _, ok := number("1"); ok {
		t.Error("a string")
	}
}

// failsOnWrite answers the lease and fails the write, so the lease is released in the background.
type failsOnWrite struct {
	*testkit.Redis
	calls int
}

func (f *failsOnWrite) Pipelined(ctx context.Context, fn func(redis.Pipeliner) error) ([]redis.Cmder, error) {
	f.calls++
	if f.calls == 2 {
		return nil, errors.New("write failed")
	}
	return f.Redis.Pipelined(ctx, fn)
}

// A write that fails is counted, the answer still served, and the lease released (in the background).
func TestWriteFailureReleasesTheLease(t *testing.T) {
	r := testkit.NewRedis()
	d, seen := fillDeps(r, &fakeReplica{user: userRow(nil)})
	d.Writer = &failsOnWrite{Redis: r}
	if _, err := Serve(context.Background(), d, Request{ID: 42}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for len(r.AllKeys()) != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if seen["cache_miss/writeback_failed"] != 1 || len(r.AllKeys()) != 0 {
		t.Errorf("outcomes %v, keys %v; want writeback_failed and the lease released", seen, r.AllKeys())
	}
}
