package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/usercreator"
)

// The fill's Go stand-ins for its Lua (their semantics on the real cluster are
// internal/usercreator's integration tests').
func init() {
	testkit.Scripts[usercreator.LeaseScript] = testkit.StringLeaseScript
	testkit.Scripts[usercreator.WriteScript] = testkit.StringLeaseWriteScript
	testkit.Scripts[usercreator.ReleaseScript] = testkit.StringLeaseReleaseScript
}

// sentStatement is one statement the fill sent: its text, its parameters as JSON, and which
// connection (WithConn call) sent it.
type sentStatement struct {
	sql  string
	args string
	conn int
}

// goldenReplica answers each statement from a case's recorded queries, matched by text AND
// parameters (as the app's own golden test does): a statement or a parameter the golden does not hold
// fails the read. Each recorded row is handed over as node-postgres hands it to Kysely (numbers,
// strings, booleans, Dates, json columns as their text), in the order of the columns the port scans,
// after checking that order is the row's own (the select list Node sent).
type goldenReplica struct {
	t          *testing.T
	statements []string
	queries    []userCreatorQuery
	// fail fails every statement; during runs before each statement.
	fail   error
	during func()

	mu    sync.Mutex
	conns int
	sent  []sentStatement
}

func (g *goldenReplica) WithConn(ctx context.Context, fn func(usercreator.Querier) error) error {
	g.mu.Lock()
	g.conns++
	conn := g.conns
	g.mu.Unlock()
	return fn(&goldenConn{g: g, conn: conn})
}

type goldenConn struct {
	g    *goldenReplica
	conn int
}

func (c *goldenConn) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	g := c.g
	a, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	g.mu.Lock()
	g.sent = append(g.sent, sentStatement{sql: sql, args: string(a), conn: c.conn})
	g.mu.Unlock()
	if g.during != nil {
		g.during()
	}
	if g.fail != nil {
		return nil, g.fail
	}
	for _, q := range g.queries {
		if g.statements[q.Statement] != sql || !jsonEqual(q.Parameters, a) {
			continue
		}
		cols := usercreator.CreatorColumns()
		if strings.Contains(sql, `from "UserStat"`) {
			cols = usercreator.StatColumns()
		}
		data := make([][]any, 0, len(q.Rows))
		for _, raw := range q.Rows {
			data = append(data, goldenRowValues(g.t, raw, cols))
		}
		return testkit.NewRows(cols, data...), nil
	}
	return nil, fmt.Errorf("a statement the golden does not hold: %s %s", sql, a)
}

// jsonEqual compares two JSON texts by value (the parameters as Kysely bound them).
func jsonEqual(a, b []byte) bool {
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		return false
	}
	ax, _ := json.Marshal(x)
	by, _ := json.Marshal(y)
	return bytes.Equal(ax, by)
}

// jsonColumns are the columns node-postgres parses (json / jsonb); the port reads their text.
var jsonColumns = map[string]bool{"publicSettings": true, "settings": true, "profilePictureMetadata": true, "links": true, "cosmetics": true}

// goldenRowValues is a recorded row's values in cols order, failing unless the row's own columns are
// exactly cols, in that order.
func goldenRowValues(t *testing.T, raw json.RawMessage, cols []string) []any {
	t.Helper()
	members := orderedObject(t, raw)
	if len(members) != len(cols) {
		t.Fatalf("a row of %d columns, the port scans %d", len(members), len(cols))
	}
	out := make([]any, len(cols))
	for i, m := range members {
		if m.K != cols[i] {
			t.Fatalf("column %d is %q in the row Node read, %q in the port", i, m.K, cols[i])
		}
		if jsonColumns[m.K] {
			if string(m.V) == "null" {
				out[i] = nil
			} else {
				out[i] = []byte(m.V)
			}
			continue
		}
		var v any
		if err := json.Unmarshal(m.V, &v); err != nil {
			t.Fatal(err)
		}
		if d, ok := v.(map[string]any); ok {
			s, _ := d["$date"].(string)
			at, err := time.Parse(time.RFC3339Nano, s)
			if err != nil {
				t.Fatalf("column %s: %s", m.K, m.V)
			}
			v = at
		}
		out[i] = v
	}
	return out
}

// statementsOf is a run's statements as Node recorded them (text, parameters).
func statementsOf(g userCreatorGolden, qs []userCreatorQuery) []string {
	out := make([]string, len(qs))
	for i, q := range qs {
		var p any
		_ = json.Unmarshal(q.Parameters, &p)
		b, _ := json.Marshal(p)
		out[i] = g.Statements[q.Statement] + " " + string(b)
	}
	return out
}

func sentOf(sent []sentStatement) []string {
	out := make([]string, len(sent))
	for i, s := range sent {
		var p any
		_ = json.Unmarshal([]byte(s.args), &p)
		b, _ := json.Marshal(p)
		out[i] = s.sql + " " + string(b)
	}
	return out
}

// creatorFillServer is userCreatorServer with the cache empty and the fill on (write-back on, through rdb), its
// replica answering from qs, its clock the golden's `cachedAt`.
func creatorFillServer(t *testing.T, reg *prometheus.Registry, g userCreatorGolden, c userCreatorCase, qs []userCreatorQuery) (*Server, *testkit.Redis, *goldenReplica, *proxyRecorder) {
	t.Helper()
	c.Entry = nil
	s, rdb, up := userCreatorServer(t, reg, c)
	at, err := time.Parse(time.RFC3339Nano, g.CachedAt)
	if err != nil {
		t.Fatal(err)
	}
	rep := &goldenReplica{t: t, statements: g.Statements, queries: qs}
	d := s.UserCreator
	d.FillMisses, d.ServeUsername, d.Replica = true, true, rep
	d.WriteBack, d.Writer, d.Now = true, rdb, func() time.Time { return at }
	d.Observe, d.ObserveFillLatency = s.Metrics.ObserveUserCreatorFill, s.Metrics.ObserveUserCreatorFillLatency
	return s, rdb, rep, up
}

// The cache options the port's write-back holds to are the real createUserCreatorCache's: EX = ttl
// (no stale-while-revalidate tail), a plain SET (no fillIfAbsent), no negative entries, the same key.
func TestUserCreatorFillCacheOptions(t *testing.T) {
	g := loadUserCreatorGoldenFile(t)
	if g.Cache.Key != usercreator.KeyUserCreator || g.Cache.IDKey != "id" ||
		time.Duration(g.Cache.TTL)*time.Second != usercreator.EntryTTL ||
		g.Cache.StaleWhileRevalidate || g.Cache.CacheNotFound || g.Cache.FillIfAbsent {
		t.Errorf("Node's cache options %+v; the port writes key %s, EX %v, a plain SET, no SWR, no negatives",
			g.Cache, usercreator.KeyUserCreator, usercreator.EntryTTL)
	}
}

// The port's statements are Node's, byte for byte: every statement the golden recorded is one of the
// port's constants, and each of the port's constants was recorded.
func TestUserCreatorFillStatementsPinned(t *testing.T) {
	g := loadUserCreatorGoldenFile(t)
	port := map[string]string{
		usercreator.SQLCreatorByID:            "SQLCreatorByID",
		usercreator.SQLCreatorByUsername:      "SQLCreatorByUsername",
		usercreator.SQLCreatorByIDAndUsername: "SQLCreatorByIDAndUsername",
		usercreator.SQLUserStat:               "SQLUserStat",
	}
	recorded := map[string]bool{}
	for _, st := range g.Statements {
		recorded[st] = true
		if _, ok := port[st]; !ok {
			t.Errorf("Node sent a statement the port does not hold:\n%s", st)
		}
	}
	for st, name := range port {
		if !recorded[st] {
			t.Errorf("%s was never sent by Node:\n%s", name, st)
		}
	}
}

// A missing entry is filled as Node fills it, byte for byte: the statements Node sent (text and
// parameters, the user and then its stats, on one connection), the answer Node gave on that miss
// (superjson and devalue), and the entry Node wrote (msgpackr's bytes, `cachedAt` the golden's clock)
// with Node's EX; every case of the golden that Node filled.
func TestUserCreatorFillGolden(t *testing.T) {
	g := loadUserCreatorGoldenFile(t)
	filled := 0
	for _, c := range g.Cases {
		if c.Fill.Packed == "" || userCreatorHandBack(c, true, true, false) != "" {
			continue
		}
		filled++
		t.Run(c.Name, func(t *testing.T) {
			want, err := base64.StdEncoding.DecodeString(c.Fill.Packed)
			if err != nil {
				t.Fatal(err)
			}
			for _, f := range []struct {
				name    string
				headers map[string]string
				body    string
			}{
				{"superjson", nil, c.Fill.SuperjsonBody},
				{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, c.Fill.DevalueBody},
			} {
				reg := prometheus.NewRegistry()
				s, rdb, rep, up := creatorFillServer(t, reg, g, c, c.Fill.Queries)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, userCreatorRequest(c.Input, c.sessionOf(), f.headers))
				if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Fatalf("%s: status %d served by %q (reasons %v), proxied %d; want 200 go 0", f.name, w.Code,
						w.Header().Get(ServedByHeader), fallbackReasonsOf(t, reg, EndpointUserCreator), up.calls)
				}
				body, _ := io.ReadAll(w.Body)
				if string(body) != f.body {
					t.Errorf("%s body:\n got %s\nwant %s", f.name, body, f.body)
				}
				if got, want := strings.Join(sentOf(rep.sent), "\n"), strings.Join(statementsOf(g, c.Fill.Queries), "\n"); got != want {
					t.Errorf("%s statements:\n got %s\nwant %s", f.name, got, want)
				}
				if rep.conns != 1 {
					t.Errorf("%s: %d connections, want both statements on 1", f.name, rep.conns)
				}
				key := c.Entry.Key
				got, has := rdb.String(key)
				if !has || !bytes.Equal(got, want) {
					t.Errorf("%s entry %s:\n got %x\nwant %x", f.name, key, got, want)
				}
				if ttl := rdb.Expiry(key); ttl != usercreator.EntryTTL {
					t.Errorf("%s: EX %v, want %v", f.name, ttl, usercreator.EntryTTL)
				}
				if keys := rdb.AllKeys(); len(keys) != 1 {
					t.Errorf("%s: keys %v, want only the entry", f.name, keys)
				}
				for o, n := range map[string]float64{usercreator.FillFilled: 1, usercreator.FillWrittenBack: 1, usercreator.FillWriteBackSkipped: 0} {
					l := map[string]string{"feed_endpoint": EndpointUserCreator, "lookup": usercreator.LookupCacheMiss, "outcome": o}
					if v, _ := metricValue(t, reg, "feed_go_user_creator_fill_total", l); v != n {
						t.Errorf("%s: fill%v = %v, want %v", f.name, l, v, n)
					}
				}
				l := map[string]string{"feed_endpoint": EndpointUserCreator, "lookup": usercreator.LookupCacheMiss, "outcome": usercreator.FillFilled}
				if v, _ := metricValue(t, reg, "feed_go_user_creator_fill_seconds", l); v != 1 {
					t.Errorf("%s: fill latency%v count %v, want 1", f.name, l, v)
				}
			}
		})
	}
	// Positive control: every id case Node filled but the moderator's and the signed-out one (handed
	// back before the cache is read).
	if filled < 15 {
		t.Fatalf("%d fill cases, want at least 15", filled)
	}
}

// The username lookups are served from the replica as Node reads them (uncached: nothing read from or
// written to the cache), the system user's name is null before anything is read, and a name no user
// has is handed back: each answer byte for byte Node's.
func TestUserCreatorUsernameGolden(t *testing.T) {
	g := loadUserCreatorGoldenFile(t)
	served, back := 0, 0
	for _, c := range g.Cases {
		if !c.isUsername() {
			continue
		}
		t.Run(c.Name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb, rep, up := creatorFillServer(t, reg, g, c, c.Hit.Queries)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, userCreatorRequest(c.Input, c.sessionOf(), nil))
			if got, want := strings.Join(sentOf(rep.sent), "\n"), strings.Join(statementsOf(g, c.Hit.Queries), "\n"); got != want {
				t.Errorf("statements:\n got %s\nwant %s", got, want)
			}
			if rdb.Calls != 0 {
				t.Errorf("%d cache round trips, want none (an uncached lookup)", rdb.Calls)
			}
			if reason := userCreatorHandBack(c, true, true, false); reason != "" {
				back++
				l := map[string]string{"feed_endpoint": EndpointUserCreator, "mode": "serve", "reason": reason}
				if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
					t.Errorf("fallback%v = %v, proxied %d; want 1 and 1", l, v, up.calls)
				}
				return
			}
			served++
			body, _ := io.ReadAll(w.Body)
			if w.Code != http.StatusOK || string(body) != c.SuperjsonBody {
				t.Errorf("status %d body:\n got %s\nwant %s (reasons %v)", w.Code, body, c.SuperjsonBody, fallbackReasonsOf(t, reg, EndpointUserCreator))
			}
		})
	}
	if served != 3 || back != 1 {
		t.Fatalf("%d served, %d handed back; want 3 (by name, with an id, the system user) and 1 (not found)", served, back)
	}
}

// With the username switch off, a username lookup is handed back before anything is read, whatever the
// fill switch says; with the fill switch off and a replica wired, a miss is handed back with nothing
// read or written (the switch, not the wiring, decides).
func TestUserCreatorFillSwitchesOff(t *testing.T) {
	g := loadUserCreatorGoldenFile(t)
	for _, c := range g.Cases {
		if c.Name != "username" && c.Name != "full" {
			continue
		}
		reg := prometheus.NewRegistry()
		s, rdb, rep, up := creatorFillServer(t, reg, g, c, c.Fill.Queries)
		reason := usercreator.ReasonCacheMiss
		if c.Name == "username" {
			s.UserCreator.ServeUsername = false
			reason = usercreator.ReasonUsername
		} else {
			s.UserCreator.FillMisses = false
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, userCreatorRequest(c.Input, c.sessionOf(), nil))
		l := map[string]string{"feed_endpoint": EndpointUserCreator, "mode": "serve", "reason": reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
			t.Errorf("%s: fallback%v = %v, proxied %d; want 1 and 1", c.Name, l, v, up.calls)
		}
		if len(rep.sent) != 0 || len(rdb.AllKeys()) != 0 {
			t.Errorf("%s: %d statements, keys %v; want none", c.Name, len(rep.sent), rdb.AllKeys())
		}
	}
}

// A deleted creator (no row) is handed back, nothing written and the lease released; a failed read
// likewise. Both are counted.
func TestUserCreatorFillHandBacks(t *testing.T) {
	g := loadUserCreatorGoldenFile(t)
	var deleted, full userCreatorCase
	for _, c := range g.Cases {
		switch c.Name {
		case "deleted":
			deleted = c
		case "full":
			full = c
		}
	}
	for _, k := range []struct {
		name    string
		c       userCreatorCase
		fail    error
		reason  string
		outcome string
	}{
		{"deleted", deleted, nil, usercreator.ReasonFillNotFound, usercreator.FillNotFound},
		{"read failed", full, errors.New("replica down"), usercreator.ReasonFillFailed, usercreator.FillFailed},
	} {
		reg := prometheus.NewRegistry()
		s, rdb, rep, up := creatorFillServer(t, reg, g, k.c, k.c.Fill.Queries)
		rep.fail = k.fail
		leased := false
		rep.during = func() {
			for _, key := range rdb.AllKeys() {
				if v, _ := rdb.String(key); usercreator.IsLease(v) {
					leased = true
				}
			}
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, userCreatorRequest(k.c.Input, k.c.sessionOf(), nil))
		l := map[string]string{"feed_endpoint": EndpointUserCreator, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
			t.Errorf("%s: fallback%v = %v, proxied %d; want 1 and 1", k.name, l, v, up.calls)
		}
		if !leased {
			t.Errorf("%s: no lease stood during the read (the positive control of the release below)", k.name)
		}
		if keys := rdb.AllKeys(); len(keys) != 0 {
			t.Errorf("%s: keys %v left, want the lease released", k.name, keys)
		}
		ol := map[string]string{"feed_endpoint": EndpointUserCreator, "lookup": usercreator.LookupCacheMiss, "outcome": k.outcome}
		if v, _ := metricValue(t, reg, "feed_go_user_creator_fill_total", ol); v != 1 {
			t.Errorf("%s: fill%v = %v, want 1", k.name, ol, v)
		}
	}
}
