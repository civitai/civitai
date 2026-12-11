package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// hiddenPrefsQuery is one database call Node's fill sent (gen-hidden-prefs.mjs): a Prisma call (Model,
// Method, Args in Node's key order) or a $queryRaw (SQL with `?` placeholders, Values).
type hiddenPrefsQuery struct {
	DB     string          `json:"db"`
	Model  string          `json:"model"`
	Method string          `json:"method"`
	Args   json.RawMessage `json:"args"`
	SQL    string          `json:"sql"`
	Values []any           `json:"values"`
}

// kv is one member of a JSON object, in document order.
type kv struct {
	K string
	V json.RawMessage
}

// orderedObject reads a JSON object's members in document order (Prisma writes its WHERE in the order
// of the `where` object's keys).
func orderedObject(t *testing.T, raw json.RawMessage) []kv {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		t.Fatalf("not an object: %s", raw)
	}
	var out []kv
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			t.Fatal(err)
		}
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			t.Fatal(err)
		}
		out = append(out, kv{tok.(string), v})
	}
	return out
}

// nodeSQL is the SQL Node's call q sends, in this port's spelling: a $queryRaw's text with its first
// value (the user id) as $1 and each later (enum) value inlined as a literal; a findMany as Prisma
// renders it: the selected columns, the model's table, and each `where` member in order (`userId` as
// $1, `type` as the model's enum literal, `{ in }` as = ANY($2), `{ gt: n }` as > n, a boolean as =).
// Built from what Node sent, never from this port's constants, so a wrong table, enum value or a
// dropped predicate here cannot match it.
func nodeSQL(t *testing.T, q hiddenPrefsQuery) string {
	t.Helper()
	if q.Model == "" {
		parts := strings.Split(q.SQL, "?")
		if len(parts) != len(q.Values)+1 {
			t.Fatalf("%d placeholders for %d values in %q", len(parts)-1, len(q.Values), q.SQL)
		}
		var b strings.Builder
		for i, p := range parts {
			b.WriteString(p)
			if i == len(q.Values) {
				break
			}
			if i == 0 {
				b.WriteString("$1")
				continue
			}
			s, ok := q.Values[i].(string)
			if !ok {
				t.Fatalf("value %d of %q is %T, want an enum string", i, q.SQL, q.Values[i])
			}
			b.WriteString("'" + s + "'")
		}
		return normSQL(b.String())
	}
	if q.Method != "findMany" {
		t.Fatalf("%s.%s is not modelled", q.Model, q.Method)
	}
	table := strings.ToUpper(q.Model[:1]) + q.Model[1:]
	var args struct {
		Where  json.RawMessage `json:"where"`
		Select json.RawMessage `json:"select"`
	}
	if err := json.Unmarshal(q.Args, &args); err != nil {
		t.Fatal(err)
	}
	var cols, preds []string
	for _, m := range orderedObject(t, args.Select) {
		cols = append(cols, strconv.Quote(m.K))
	}
	for _, m := range orderedObject(t, args.Where) {
		col := strconv.Quote(m.K)
		var v any
		if err := json.Unmarshal(m.V, &v); err != nil {
			t.Fatal(err)
		}
		switch x := v.(type) {
		case float64:
			if m.K != "userId" {
				t.Fatalf("a number for %s", m.K)
			}
			preds = append(preds, col+" = $1")
		case string:
			preds = append(preds, col+" = '"+x+"'::\""+table+"Type\"")
		case bool:
			preds = append(preds, col+" = "+strconv.FormatBool(x))
		case map[string]any:
			switch {
			case x["in"] != nil && len(x) == 1:
				preds = append(preds, col+" = ANY($2)")
			case x["gt"] != nil && len(x) == 1:
				preds = append(preds, fmt.Sprintf("%s > %v", col, x["gt"]))
			default:
				t.Fatalf("where %s %v is not modelled", m.K, x)
			}
		default:
			t.Fatalf("where %s %T is not modelled", m.K, v)
		}
	}
	return normSQL("SELECT " + strings.Join(cols, ", ") + ` FROM "` + table + `" WHERE ` + strings.Join(preds, " AND "))
}

// normSQL collapses whitespace.
func normSQL(s string) string { return strings.Join(strings.Fields(s), " ") }

// hiddenPrefsFillRoutes answer this port's fill queries from a golden case's rows: Match picks the
// query (hidden users before blocked users: both join on the target user, only the first orders), Key
// names the golden `db` entry holding its rows (the Prisma model, or the $queryRaw SQL substring the
// generator keys it by), Cols the row members read, in the query's column order.
var hiddenPrefsFillRoutes = []struct {
	Match, Key string
	Cols       []string
}{
	{`"TagEngagement"`, `"TagEngagement"`, []string{"id", "name"}},
	{`"ImageEngagement"`, "imageEngagement", []string{"imageId"}},
	{`"ModelEngagement"`, "modelEngagement", []string{"modelId"}},
	{`"Model3DEngagement"`, "model3DEngagement", []string{"model3dId"}},
	{`ORDER BY ue."createdAt" DESC`, `ORDER BY ue."createdAt" DESC`, []string{"id", "username"}},
	{`WHERE ue."targetUserId" = `, `ue."targetUserId" = `, []string{"id", "username"}},
	{`u."id" = ue."targetUserId"`, `u."id" = ue."targetUserId"`, []string{"id", "username"}},
	{`"TagsOnImageVote"`, "tagsOnImageVote", []string{"imageId", "tagId"}},
}

// hiddenPrefsFillKey is the golden key of a query ("" for none).
func hiddenPrefsFillKey(sql string) string {
	for _, r := range hiddenPrefsFillRoutes {
		if strings.Contains(sql, r.Match) {
			return r.Key
		}
	}
	return ""
}

// queryKey is the golden key of Node's call q.
func (q hiddenPrefsQuery) key() string {
	if q.Model != "" {
		return q.Model
	}
	return hiddenPrefsFillKey(q.SQL)
}

// hiddenPrefsFillDB is a database answering every fill query from c's rows (all of them, whatever the
// WHERE says, as the generator's database does: TestHiddenPrefsSSRGoldenFieldMissFilled pins the SQL
// itself against Node's), checking the viewer's id and the implicit read's tag ids. during, when set,
// runs inside each query (a concurrent writer).
func hiddenPrefsFillDB(t *testing.T, c hiddenPrefsCase, during func(key string)) *testkit.DB {
	t.Helper()
	db := &testkit.DB{}
	for _, r := range hiddenPrefsFillRoutes {
		db.Routes = append(db.Routes, testkit.Route{Match: r.Match, Rows: func(args []any) (*testkit.Rows, error) {
			if c.Viewer == nil || len(args) == 0 || args[0] != c.Viewer.ID {
				t.Errorf("%s: args %v, want the viewer's id first", r.Key, args)
			}
			if r.Key == "tagsOnImageVote" {
				// The tag ids are Node's `tagId: { in: allHidden }`, in its order.
				var in []float64
				for _, q := range c.Queries {
					if q.Model == r.Key {
						var a struct {
							Where struct {
								TagID struct {
									In []float64 `json:"in"`
								} `json:"tagId"`
							} `json:"where"`
						}
						if err := json.Unmarshal(q.Args, &a); err != nil {
							t.Fatal(err)
						}
						in = a.Where.TagID.In
					}
				}
				// Compared as decimal integers: %v writes a float64 of 2^31-1 in e-notation.
				wantIDs := make([]string, len(in))
				for i, f := range in {
					wantIDs[i] = strconv.FormatFloat(f, 'f', -1, 64)
				}
				if got, want := fmt.Sprint(args[1:]), fmt.Sprint(wantIDs); len(args) != 2 || strings.Trim(got, "[]") != strings.Trim(want, "[]") || len(in) == 0 {
					t.Errorf("%s: tag ids %v, want %v", r.Key, args[1:], in)
				}
			}
			if during != nil {
				during(r.Key)
			}
			var data [][]any
			for _, row := range c.DB[r.Key] {
				vals := make([]any, len(r.Cols))
				for i, col := range r.Cols {
					vals[i] = row[col]
				}
				data = append(data, vals)
			}
			return testkit.NewRows(r.Cols, data...), nil
		}})
	}
	return db
}

// The fake runs the write-back scripts as their Lua does.
func init() {
	str := func(v any) string { return v.(string) }
	expireNX := func(r *testkit.Redis, key, secs string) {
		if r.Expiry(key) != 0 || !r.Has(key) {
			return
		}
		n, _ := strconv.Atoi(secs)
		r.SetHashTTL(key, r.Hash(key), time.Duration(n)*time.Second)
	}
	setField := func(r *testkit.Redis, key, field, val string) {
		h, ttl := r.Hash(key), r.Expiry(key)
		if h == nil {
			h = map[string]string{}
		}
		h[field] = val
		r.SetHashTTL(key, h, ttl)
	}
	testkit.Scripts[hiddenprefs.LeaseScript] = func(r *testkit.Redis, keys []string, args []any) (any, error) {
		if len(keys) != 1 {
			return nil, errors.New("one key: the hash")
		}
		var out []any
		anyLeased := false
		prefix := str(args[2])
		cutoff, _ := strconv.ParseInt(str(args[3]), 10, 64)
		for _, f := range args[4:] {
			if v, held := r.Hash(keys[0])[str(f)]; held {
				stale := false
				if strings.HasPrefix(v, prefix) && len(v) >= len(prefix)+13 {
					at, err := strconv.ParseInt(v[len(prefix):len(prefix)+13], 10, 64)
					stale = err == nil && at < cutoff
				}
				if !stale {
					out = append(out, int64(0))
					continue
				}
			}
			setField(r, keys[0], str(f), str(args[1]))
			out = append(out, int64(1))
			anyLeased = true
		}
		if anyLeased {
			expireNX(r, keys[0], str(args[0]))
		}
		return out, nil
	}
	testkit.Scripts[hiddenprefs.WriteScript] = func(r *testkit.Redis, keys []string, args []any) (any, error) {
		if len(keys) != 1 {
			return nil, errors.New("one key: the hash")
		}
		var out []any
		wrote := false
		for i := 2; i+1 < len(args); i += 2 {
			if v, held := r.Hash(keys[0])[str(args[i])]; held && v == str(args[1]) {
				setField(r, keys[0], str(args[i]), str(args[i+1]))
				out = append(out, int64(1))
				wrote = true
				continue
			}
			out = append(out, int64(0))
		}
		if wrote {
			expireNX(r, keys[0], str(args[0]))
		}
		return out, nil
	}
	testkit.Scripts[hiddenprefs.ReleaseScript] = func(r *testkit.Redis, keys []string, args []any) (any, error) {
		if len(keys) != 1 {
			return nil, errors.New("one key: the hash")
		}
		h, ttl := r.Hash(keys[0]), r.Expiry(keys[0])
		for _, f := range args[1:] {
			if h[str(f)] == str(args[0]) {
				delete(h, str(f))
			}
		}
		r.SetHashTTL(keys[0], h, ttl)
		return int64(1), nil
	}
}

// fillCases are the golden field-miss cases (served with the fill on).
func fillCases(t *testing.T) []hiddenPrefsCase {
	t.Helper()
	var out []hiddenPrefsCase
	for _, c := range loadHiddenPrefsGolden(t) {
		if hiddenPrefsHandBacks[c.Name] == hiddenprefs.ReasonFieldMiss {
			out = append(out, c)
		}
	}
	if len(out) != 10 {
		t.Fatalf("%d field-miss cases, want 10", len(out))
	}
	return out
}

// fillServer is hiddenPrefsServer with the fill on over c's rows (and the write-back when writeBack).
func fillServer(t *testing.T, reg *prometheus.Registry, c hiddenPrefsCase, writeBack bool, during func(string)) (*Server, *testkit.Redis, *testkit.DB, *testkit.DB) {
	t.Helper()
	s, rdb := hiddenPrefsServer(t, reg, c)
	replica, primary := hiddenPrefsFillDB(t, c, during), hiddenPrefsFillDB(t, c, during)
	d := s.HiddenPrefs
	d.FillMisses, d.Replica, d.Primary = true, replica, primary
	d.Observe, d.ObserveFillLatency = s.Metrics.ObserveHiddenPrefsFill, s.Metrics.ObserveHiddenPrefsFillLatency
	if writeBack {
		d.WriteBack, d.Writer = true, rdb
	}
	return s, rdb, replica, primary
}

func postFill(t *testing.T, s *Server, c hiddenPrefsCase) *httptest.ResponseRecorder {
	t.Helper()
	return postHiddenPrefsSSR(t, s, c.session(), "", map[string]string{"host": "civitai.example", hiddenPrefsShapeHeader: c.shapeOf()})
}

// With FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS, every field-miss golden case (a field absent, the whole
// hash absent, only the implicit images absent, a null field) is answered with exactly the superjson
// envelope of Node's answer, from the same bytes and the same database rows, by exactly the queries Node
// sent: each query's SQL is Node's own (its table, columns and every WHERE predicate with Node's
// values, nodeSQL), on the same database (the block lists on the primary). With the write-back off,
// nothing is written.
func TestHiddenPrefsSSRGoldenFieldMissFilled(t *testing.T) {
	for _, c := range fillCases(t) {
		t.Run(c.Name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb, replica, primary := fillServer(t, reg, c, false, nil)
			before := homeBlockCacheState(rdb)
			res := postFill(t, s, c)
			body := res.Body
			if res.Code != http.StatusOK || res.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("status %d served by %q (reason %q), want 200 go", res.Code,
					res.Header().Get(ServedByHeader), res.Header().Get(HandbackReasonHeader))
			}
			if got, want := body.String(), ssrEnvelope(t, c.SuperjsonBody); got != want {
				t.Errorf("body:\n got %s\nwant %s", got, want)
			}
			if after := homeBlockCacheState(rdb); after != before {
				t.Errorf("the cache changed with the write-back off:\n before %s\n after  %s", before, after)
			}
			// Every query: Node's SQL, on Node's database, once each.
			node := map[string]hiddenPrefsQuery{}
			var want []string
			for _, q := range c.Queries {
				node[q.key()] = q
				want = append(want, q.DB+" "+q.key())
			}
			var got []string
			for _, db := range []struct {
				name  string
				calls []string
			}{{"read", replica.Calls}, {"write", primary.Calls}} {
				for _, sql := range db.calls {
					k := hiddenPrefsFillKey(sql)
					got = append(got, db.name+" "+k)
					q, ok := node[k]
					if !ok {
						continue
					}
					if g, w := normSQL(sql), nodeSQL(t, q); g != w {
						t.Errorf("SQL pin: %s query\n got  %s\n want %s (Node's)", k, g, w)
					}
				}
			}
			sort.Strings(got)
			sort.Strings(want)
			if strings.Join(got, ",") != strings.Join(want, ",") || len(want) == 0 {
				t.Errorf("queries %v, want Node's %v", got, want)
			}
			// Each missing field counted filled.
			filled := 0.0
			for _, f := range hiddenprefs.Fields {
				v, _ := metricValue(t, reg, "feed_go_hidden_prefs_fill_total", map[string]string{"feed_endpoint": EndpointHiddenPrefs, "field": f, "outcome": hiddenprefs.FillFilled})
				filled += v
			}
			if int(filled) != len(c.Written) {
				t.Errorf("filled %v fields, want %d (Node's fills)", filled, len(c.Written))
			}
		})
	}
}

// With the write-back on, each field Node's fill wrote is written with exactly Node's bytes, the hash's
// expiry set as Node sets it (EXPIRE NX, 4h plus up to 30 minutes), every field the hash held left as it
// was, and the answer unchanged. A field the hash held as null is never leased, so not written (Node
// overwrites it): counted writeback_skipped.
func TestHiddenPrefsSSRFieldMissWriteBack(t *testing.T) {
	for _, c := range fillCases(t) {
		t.Run(c.Name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb, _, _ := fillServer(t, reg, c, true, nil)
			before := rdb.Hash(c.Hash.Key)
			res := postFill(t, s, c)
			body := res.Body
			if res.Code != http.StatusOK || body.String() != ssrEnvelope(t, c.SuperjsonBody) {
				t.Fatalf("status %d (reason %q) or body differs from Node's", res.Code, res.Header().Get(HandbackReasonHeader))
			}
			after := rdb.Hash(c.Hash.Key)
			wrote := 0
			for f, b64 := range c.Written {
				nodeBytes, err := base64.StdEncoding.DecodeString(b64)
				if err != nil {
					t.Fatal(err)
				}
				if _, held := before[f]; held {
					if after[f] != before[f] {
						t.Errorf("%s: the hash held it (%x) and it was overwritten (%x)", f, before[f], after[f])
					}
					if v, _ := metricValue(t, reg, "feed_go_hidden_prefs_fill_total", map[string]string{"feed_endpoint": EndpointHiddenPrefs, "field": f, "outcome": hiddenprefs.FillWriteBackSkipped}); v != 1 {
						t.Errorf("%s: writeback_skipped %v, want 1", f, v)
					}
					continue
				}
				wrote++
				if after[f] != string(nodeBytes) {
					t.Errorf("%s: wrote %x, want Node's %x", f, after[f], nodeBytes)
				}
				if v, _ := metricValue(t, reg, "feed_go_hidden_prefs_fill_total", map[string]string{"feed_endpoint": EndpointHiddenPrefs, "field": f, "outcome": hiddenprefs.FillWrittenBack}); v != 1 {
					t.Errorf("%s: written_back %v, want 1", f, v)
				}
			}
			for f, v := range before {
				if after[f] != v {
					t.Errorf("%s: a field the hash held changed", f)
				}
			}
			for f, v := range after {
				if strings.HasPrefix(v, hiddenprefs.SentinelPrefix) {
					t.Errorf("%s: a lease was left behind", f)
				}
			}
			if wrote > 0 {
				if ttl := rdb.Expiry(c.Hash.Key); ttl < 4*time.Hour || ttl >= 4*time.Hour+30*time.Minute {
					t.Errorf("hash expiry %v, want Node's 4h + [0, 30m)", ttl)
				}
			}
			if (c.Name == "all-fields-miss" || c.Name == "wide-values-miss") && wrote != 8 {
				t.Errorf("wrote %d fields, want all 8", wrote)
			}
		})
	}
}

// EXPIRE NX: a hash that already has an expiry keeps it.
func TestHiddenPrefsSSRFieldMissWriteBackKeepsExpiry(t *testing.T) {
	c := fillCaseNamed(t, "field-miss")
	s, rdb, _, _ := fillServer(t, prometheus.NewRegistry(), c, true, nil)
	rdb.SetHashTTL(c.Hash.Key, rdb.Hash(c.Hash.Key), 17*time.Minute)
	if res := postFill(t, s, c); res.Code != http.StatusOK {
		t.Fatalf("status %d", res.Code)
	}
	if _, ok := rdb.Hash(c.Hash.Key)[hiddenprefs.FieldHiddenModel3Ds]; !ok {
		t.Fatal("the field was not written")
	}
	if ttl := rdb.Expiry(c.Hash.Key); ttl != 17*time.Minute {
		t.Errorf("expiry %v, want the hash's own 17m", ttl)
	}
}

func fillCaseNamed(t *testing.T, name string) hiddenPrefsCase {
	t.Helper()
	for _, c := range fillCases(t) {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("no case %s", name)
	return hiddenPrefsCase{}
}

// failingWriter fails every write.
type failingWriter struct{ calls int }

func (w *failingWriter) Pipelined(context.Context, func(redis.Pipeliner) error) ([]redis.Cmder, error) {
	w.calls++
	return nil, errors.New("cache cluster down")
}

// The write-back never stands in the way of the answer, and never writes back a value a concurrent
// writer made stale: a write path's delete (HDEL after its commit) or Node's own fill during the read
// wins, and a failed read leaves no lease behind.
func TestHiddenPrefsSSRFieldMissWriteBackRaces(t *testing.T) {
	c := fillCaseNamed(t, "field-miss")
	field := hiddenprefs.FieldHiddenModel3Ds
	nodeValue := "\x91\x05" // msgpack [5]: what a Node writer put there
	for _, tc := range []struct {
		name    string
		during  func(r *testkit.Redis)
		writer  func(r *testkit.Redis) hiddenprefs.Writer
		fail    bool
		want    string // the field after: "" absent
		outcome string
		served  bool
	}{
		{name: "a write path deletes the field during the read", during: func(r *testkit.Redis) {
			h := r.Hash(c.Hash.Key)
			delete(h, field)
			r.SetHashTTL(c.Hash.Key, h, r.Expiry(c.Hash.Key))
		}, want: "", outcome: hiddenprefs.FillWriteBackSkipped, served: true},
		{name: "Node fills the field during the read", during: func(r *testkit.Redis) {
			h := r.Hash(c.Hash.Key)
			h[field] = nodeValue
			r.SetHashTTL(c.Hash.Key, h, r.Expiry(c.Hash.Key))
		}, want: nodeValue, outcome: hiddenprefs.FillWriteBackSkipped, served: true},
		{name: "the cache cluster refuses every write", writer: func(*testkit.Redis) hiddenprefs.Writer { return &failingWriter{} },
			want: "", outcome: hiddenprefs.FillWriteBackFailed, served: true},
		{name: "the read fails", fail: true, want: "", outcome: hiddenprefs.FillFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			var rdb *testkit.Redis
			s, r, replica, _ := fillServer(t, reg, c, true, func(string) {
				if tc.during != nil {
					tc.during(rdb)
				}
			})
			rdb = r
			if tc.writer != nil {
				s.HiddenPrefs.Writer = tc.writer(rdb)
			}
			if tc.fail {
				replica.Routes = append([]testkit.Route{{Match: `"Model3DEngagement"`, Rows: func([]any) (*testkit.Rows, error) {
					return nil, errors.New("replica down")
				}}}, replica.Routes...)
			}
			res := postFill(t, s, c)
			if served := res.Code == http.StatusOK; served != tc.served {
				t.Fatalf("status %d (reason %q), served want %v", res.Code, res.Header().Get(HandbackReasonHeader), tc.served)
			}
			got, held := rdb.Hash(c.Hash.Key)[field]
			if (tc.want == "" && held) || (tc.want != "" && got != tc.want) {
				t.Errorf("field after: %q (held %v), want %q", got, held, tc.want)
			}
			if v, _ := metricValue(t, reg, "feed_go_hidden_prefs_fill_total", map[string]string{"feed_endpoint": EndpointHiddenPrefs, "field": field, "outcome": tc.outcome}); v != 1 {
				t.Errorf("outcome %s counted %v, want 1", tc.outcome, v)
			}
		})
	}
}

// The fill's own hand-backs: a block-list miss with the primary not opened, and a failed read.
func TestHiddenPrefsSSRFieldMissFillHandBacks(t *testing.T) {
	all := fillCaseNamed(t, "all-fields-miss")
	for _, tc := range []struct {
		name    string
		primary bool
		fail    string
		want    string
	}{
		{name: "no primary", want: hiddenprefs.ReasonFieldMiss},
		{name: "a failed replica read", primary: true, fail: `"ModelEngagement"`, want: hiddenprefs.ReasonFillFailed},
		{name: "a failed implicit read", primary: true, fail: `"TagsOnImageVote"`, want: hiddenprefs.ReasonFillFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _, replica, _ := fillServer(t, prometheus.NewRegistry(), all, false, nil)
			if tc.fail != "" {
				replica.Routes = append([]testkit.Route{{Match: tc.fail, Rows: func([]any) (*testkit.Rows, error) {
					return nil, errors.New("replica down")
				}}}, replica.Routes...)
			}
			if !tc.primary {
				s.HiddenPrefs.Primary = nil
			}
			res := postFill(t, s, all)
			if res.Code != http.StatusNoContent || res.Header().Get(HandbackReasonHeader) != tc.want {
				t.Fatalf("%d reason %q, want 204 %q", res.Code, res.Header().Get(HandbackReasonHeader), tc.want)
			}
			if !tc.primary && len(replica.Calls) != 0 {
				t.Errorf("handed back after %d queries, want none started", len(replica.Calls))
			}
		})
	}
}

// arrivalCache signals each hash read.
type arrivalCache struct {
	hiddenprefs.Cache
	arrived chan<- struct{}
}

func (c arrivalCache) HGetAll(ctx context.Context, key string) *redis.MapStringStringCmd {
	c.arrived <- struct{}{}
	return c.Cache.HGetAll(ctx, key)
}

// Concurrent requests for one viewer missing the same fields share one fill (the per-viewer
// singleflight): with the write-back off nothing refills the hash, so without it every SSR request of
// that viewer would read the database again. The first request's read is held until the others have
// arrived; then each query has run once, every request is answered with Node's body, and each joining
// request counts every field `shared`.
func TestHiddenPrefsSSRFieldMissFillSharedPerViewer(t *testing.T) {
	const n = 5
	c := fillCaseNamed(t, "all-fields-miss")
	reg := prometheus.NewRegistry()
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	s, rdb, replica, primary := fillServer(t, reg, c, false, func(string) {
		once.Do(func() { close(started) })
		<-release
	})
	arrived := make(chan struct{}, n)
	s.HiddenPrefs.Cache = arrivalCache{Cache: rdb, arrived: arrived}
	codes, bodies := make([]int, n), make([]string, n)
	var wg sync.WaitGroup
	serve := func(i int) {
		defer wg.Done()
		res := postFill(t, s, c)
		codes[i], bodies[i] = res.Code, res.Body.String()
	}
	wg.Add(1)
	go serve(0)
	<-started
	for i := 1; i < n; i++ {
		wg.Add(1)
		go serve(i)
	}
	for range n {
		<-arrived
	}
	// Each later request has read the hash; from there to joining the fill is in-memory work only.
	time.Sleep(200 * time.Millisecond)
	close(release)
	wg.Wait()
	want := ssrEnvelope(t, c.SuperjsonBody)
	for i := range n {
		if codes[i] != http.StatusOK || bodies[i] != want {
			t.Errorf("request %d: status %d, body equal to Node's %v", i, codes[i], bodies[i] == want)
		}
	}
	reads := 0
	for _, q := range c.Queries {
		if q.DB == "read" {
			reads++
		}
	}
	if got, wantN := len(replica.Calls)+len(primary.Calls), len(c.Queries); got != wantN {
		t.Errorf("%d queries (%d replica), want one fill's %d (%d replica)", got, len(replica.Calls), wantN, reads)
	}
	for _, f := range hiddenprefs.Fields {
		filled, _ := metricValue(t, reg, "feed_go_hidden_prefs_fill_total", map[string]string{"feed_endpoint": EndpointHiddenPrefs, "field": f, "outcome": hiddenprefs.FillFilled})
		shared, _ := metricValue(t, reg, "feed_go_hidden_prefs_fill_total", map[string]string{"feed_endpoint": EndpointHiddenPrefs, "field": f, "outcome": hiddenprefs.FillShared})
		if filled != 1 || shared != n-1 {
			t.Errorf("%s: filled %v shared %v, want 1 and %d", f, filled, shared, n-1)
		}
	}
}
