package usercreator

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// testdata/golden/user-creator/cases.json at the package level (internal/server's route tests hold the
// same file through the route, both wire formats): every case Node filled is filled here through Serve,
// with the statements, parameters, entry bytes and superjson answer Node's; every username case is
// looked up and answered as Node answered it.

type goldenQuery struct {
	Statement  int               `json:"statement"`
	Parameters json.RawMessage   `json:"parameters"`
	Rows       []json.RawMessage `json:"rows"`
}

type goldenCase struct {
	Name   string `json:"name"`
	Input  string `json:"input"`
	Viewer *struct {
		IsModerator bool `json:"isModerator"`
	} `json:"viewer"`
	Entry *struct {
		Key string `json:"key"`
	} `json:"entry"`
	Fill struct {
		Queries       []goldenQuery `json:"queries"`
		Packed        string        `json:"packed"`
		Error         string        `json:"error"`
		SuperjsonBody string        `json:"superjsonBody"`
	} `json:"fill"`
	Hit struct {
		Queries []goldenQuery `json:"queries"`
	} `json:"hit"`
	Error         string `json:"error"`
	SuperjsonBody string `json:"superjsonBody"`
}

type goldenFile struct {
	CachedAt   string       `json:"cachedAt"`
	Statements []string     `json:"statements"`
	Cases      []goldenCase `json:"cases"`
}

func loadGolden(t *testing.T) goldenFile {
	t.Helper()
	b, err := os.ReadFile("../../testdata/golden/user-creator/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var g goldenFile
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	return g
}

// orderedMembers reads a JSON object's members in document order.
func orderedMembers(t *testing.T, raw json.RawMessage) [][2]json.RawMessage {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		t.Fatalf("not an object: %s", raw)
	}
	var out [][2]json.RawMessage
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			t.Fatal(err)
		}
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			t.Fatal(err)
		}
		k, _ := json.Marshal(tok)
		out = append(out, [2]json.RawMessage{k, v})
	}
	return out
}

var jsonCols = map[string]bool{"publicSettings": true, "settings": true, "profilePictureMetadata": true, "links": true, "cosmetics": true}

// rowValues is a recorded row as node-postgres hands it over, in cols order (which must be the row's).
func rowValues(t *testing.T, raw json.RawMessage, cols []string) []any {
	t.Helper()
	members := orderedMembers(t, raw)
	if len(members) != len(cols) {
		t.Fatalf("a row of %d columns, the port scans %d", len(members), len(cols))
	}
	out := make([]any, len(cols))
	for i, m := range members {
		var name string
		_ = json.Unmarshal(m[0], &name)
		if name != cols[i] {
			t.Fatalf("column %d is %q in Node's row, %q in the port", i, name, cols[i])
		}
		if jsonCols[name] {
			if string(m[1]) != "null" {
				out[i] = []byte(m[1])
			}
			continue
		}
		var v any
		if err := json.Unmarshal(m[1], &v); err != nil {
			t.Fatal(err)
		}
		if d, ok := v.(map[string]any); ok {
			at, err := time.Parse(time.RFC3339Nano, fmt.Sprint(d["$date"]))
			if err != nil {
				t.Fatalf("column %s: %s", name, m[1])
			}
			v = at
		}
		out[i] = v
	}
	return out
}

// recordedReplica answers the statements Node recorded, by text and parameters, and records what it was
// sent (one connection per WithConn).
type recordedReplica struct {
	t          *testing.T
	statements []string
	queries    []goldenQuery
	sent       []string
	conns      int
}

func (r *recordedReplica) WithConn(ctx context.Context, fn func(Querier) error) error {
	r.conns++
	return fn(r)
}

func (r *recordedReplica) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	a, _ := json.Marshal(args)
	r.sent = append(r.sent, sql+" "+string(a))
	for _, q := range r.queries {
		var p any
		_ = json.Unmarshal(q.Parameters, &p)
		pb, _ := json.Marshal(p)
		if r.statements[q.Statement] != sql || string(pb) != string(a) {
			continue
		}
		cols := creatorColumns
		if sql == SQLUserStat {
			cols = statColumns
		}
		data := make([][]any, 0, len(q.Rows))
		for _, row := range q.Rows {
			data = append(data, rowValues(r.t, row, cols))
		}
		return testkit.NewRows(cols, data...), nil
	}
	return nil, fmt.Errorf("a statement the golden does not hold: %s %s", sql, a)
}

func (r *recordedReplica) want(qs []goldenQuery) string {
	out := make([]string, len(qs))
	for i, q := range qs {
		var p any
		_ = json.Unmarshal(q.Parameters, &p)
		b, _ := json.Marshal(p)
		out[i] = r.statements[q.Statement] + " " + string(b)
	}
	return strings.Join(out, "\n")
}

// envelope is the superjson envelope in a golden tRPC body.
func envelope(t *testing.T, body string) string {
	t.Helper()
	var b struct {
		Result struct {
			Data json.RawMessage `json:"data"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(body), &b); err != nil {
		t.Fatal(err)
	}
	return string(b.Result.Data)
}

// requestOf parses a case's input as the route does, the username switch on.
func requestOf(t *testing.T, c goldenCase) Request {
	t.Helper()
	var in struct {
		JSON json.RawMessage `json:"json"`
	}
	if err := json.Unmarshal([]byte(c.Input), &in); err != nil {
		t.Fatal(err)
	}
	req, err := ParseLookup(raw(t, string(in.JSON)), true)
	if err != nil {
		t.Fatalf("%s: %v", c.Name, err)
	}
	return req
}

func TestGoldenFill(t *testing.T) {
	g := loadGolden(t)
	at, err := time.Parse(time.RFC3339Nano, g.CachedAt)
	if err != nil {
		t.Fatal(err)
	}
	filled, looked := 0, 0
	for _, c := range g.Cases {
		if c.Viewer != nil && c.Viewer.IsModerator {
			continue
		}
		req := requestOf(t, c)
		r := testkit.NewRedis()
		rep := &recordedReplica{t: t, statements: g.Statements, queries: c.Fill.Queries}
		if req.HasUsername {
			rep.queries = c.Hit.Queries
		}
		d := &Deps{Cache: r, FillMisses: true, ServeUsername: true, Replica: rep, WriteBack: true, Writer: r,
			Now: func() time.Time { return at }}
		v, err := Serve(context.Background(), d, req)
		wantQueries, wantErr, wantBody := c.Fill.Queries, c.Fill.Error, c.Fill.SuperjsonBody
		if req.HasUsername {
			wantQueries, wantErr, wantBody = c.Hit.Queries, c.Error, c.SuperjsonBody
			looked++
		}
		if got, want := strings.Join(rep.sent, "\n"), rep.want(wantQueries); got != want {
			t.Errorf("%s statements:\n got %s\nwant %s", c.Name, got, want)
		}
		if rep.conns > 1 {
			t.Errorf("%s: %d connections, want one", c.Name, rep.conns)
		}
		if wantErr != "" {
			if err == nil {
				t.Errorf("%s: %v, want a hand-back (Node: %s)", c.Name, v, wantErr)
			}
			if keys := r.AllKeys(); len(keys) != 0 {
				t.Errorf("%s: keys %v, want none", c.Name, keys)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		b, err := superjson.Serialize(v)
		if err != nil {
			t.Fatal(err)
		}
		if got, want := string(b), envelope(t, wantBody); got != want {
			t.Errorf("%s answer:\n got %s\nwant %s", c.Name, got, want)
		}
		if c.Fill.Packed == "" || req.HasUsername {
			if keys := r.AllKeys(); len(keys) != 0 {
				t.Errorf("%s: keys %v, want none", c.Name, keys)
			}
			continue
		}
		filled++
		want, _ := base64.StdEncoding.DecodeString(c.Fill.Packed)
		if got, _ := r.String(c.Entry.Key); !bytes.Equal(got, want) || r.Expiry(c.Entry.Key) != EntryTTL {
			t.Errorf("%s entry %x (EX %v), want %x (EX %v)", c.Name, got, r.Expiry(c.Entry.Key), want, EntryTTL)
		}
	}
	if filled < 17 || looked != 4 {
		t.Fatalf("%d fills, %d username lookups; want at least 17 and 4", filled, looked)
	}
}
