package placementspace

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// The goldens (testdata/golden/placement-space, written by gen-placement-space.mjs and checked against
// the running procedure by src/server/services/__tests__/placement-space.feed-go-golden.test.ts) run
// here through ParseInput and Serve; the server package's TestPlacementSpaceGolden runs them through the
// public route. Each statement is checked against Node's text (exactly), arguments and pool, and sent
// once; the answer against Node's superjson bytes.

// GoldenDir is the fixtures' directory, from this package.
const goldenDir = "../../testdata/golden/placement-space"

type goldenStatement struct {
	Name string                       `json:"name"`
	Pool string                       `json:"pool"`
	SQL  string                       `json:"sql"`
	Args []any                        `json:"args"`
	Rows []map[string]json.RawMessage `json:"rows"`
}

type goldenFixture struct {
	Name    string `json:"name"`
	Request struct {
		Input    string `json:"input"`
		ViewerID *int   `json:"viewerId"`
	} `json:"request"`
	Expect struct {
		Statements    []goldenStatement `json:"statements"`
		SuperjsonBody string            `json:"superjsonBody"`
		DevalueBody   string            `json:"devalueBody"`
	} `json:"expect"`
}

// goldenColumns are each statement's result columns, in the order the reads scan them.
var goldenColumns = map[string][]string{
	"target": {"id", "userId", "postId", "type", "username"},
	"spaces": {"entityType", "mode", "price", "freeSlots", "settings"},
	"config": {"key", "value"},
	"score":  {"score"},
	"count":  {"count"},
	"subscriptions": {"id", "status", "cancelAtPeriodEnd", "cancelAt", "canceledAt", "currentPeriodStart",
		"currentPeriodEnd", "createdAt", "endedAt", "metadata", "buzzType", "productId", "productName",
		"productDescription", "productMetadata", "productProvider", "productActive", "priceId",
		"priceUnitAmount", "priceInterval", "priceIntervalCount", "priceCurrency", "priceActive"},
}

func columnsOf(name string) []string {
	switch name {
	case "reserved", "reservedTeam", "reservedEvent":
		return goldenColumns["count"]
	}
	return goldenColumns[name]
}

func loadGolden(t *testing.T) []goldenFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(goldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]goldenFixture, 0, len(paths))
	kinds := map[string]int{}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this module's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx goldenFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		for _, st := range fx.Expect.Statements {
			kinds[st.Name]++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them every statement is exercised, the
	// waived counts among them, and one fixture sends no reserved count at all.
	if len(out) < 4 || kinds["reservedTeam"] < 2 || kinds["reserved"] >= len(out) {
		t.Fatalf("%d placement-space fixtures, statements %v; want at least 4, 2 reservedTeam, and one without a reserved count", len(out), kinds)
	}
	return out
}

// goldenDB answers the statements of one fixture from their rows, after checking the text, the
// arguments and the pool against Node's. A jsonb column (settings, value) is handed over as the
// fixture's JSON text, keys in its order, as the driver hands over Postgres's.
type goldenDB struct {
	t    *testing.T
	fx   goldenFixture
	mu   sync.Mutex
	used map[string]int
}

func jsonOf(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func (d *goldenDB) on(pool string) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		a := jsonOf(d.t, args)
		for _, st := range d.fx.Expect.Statements {
			if st.SQL != sql || !reflect.DeepEqual(a, jsonOf(d.t, st.Args)) {
				continue
			}
			d.used[st.Name]++
			if st.Pool != pool {
				d.t.Errorf("%s sent to the %s, Node sends it to the %s", st.Name, pool, st.Pool)
			}
			cols := columnsOf(st.Name)
			rows := testkit.NewRows(cols)
			for _, r := range st.Rows {
				row := make([]any, len(cols))
				for i, c := range cols {
					raw, ok := r[c]
					if !ok || string(raw) == "null" {
						continue
					}
					if c == "settings" || c == "value" {
						row[i] = string(raw)
						continue
					}
					var v any
					if err := json.Unmarshal(raw, &v); err != nil {
						return nil, err
					}
					row[i] = v
				}
				rows.Data = append(rows.Data, row)
			}
			return rows, nil
		}
		d.t.Errorf("a statement Node does not send (%s):\n%s\n%v", pool, sql, a)
		return nil, errors.New("unexpected statement")
	}}}}
}

// off is a read-cache flag known to be off.
type off struct{}

func (off) Off() bool { return true }

func TestServeGolden(t *testing.T) {
	for _, fx := range loadGolden(t) {
		t.Run(fx.Name, func(t *testing.T) {
			db := &goldenDB{t: t, fx: fx, used: map[string]int{}}
			raw, err := trpc.DecodeEnvelope([]byte(fx.Request.Input), trpc.DecodeOptions{})
			if err != nil {
				t.Fatal(err)
			}
			in, err := ParseInput(raw)
			if err != nil {
				t.Fatal(err)
			}
			d := &Deps{Primary: db.on("primary"), Replica: db.on("replica"), ReadCache: off{}, TierKey: "tier"}
			v, err := Serve(context.Background(), d, in)
			if err != nil {
				t.Fatalf("serve: %v", err)
			}
			body, err := superjson.Serialize(v)
			if err != nil {
				t.Fatal(err)
			}
			if got := `{"result":{"data":` + string(body) + `}}`; got != fx.Expect.SuperjsonBody {
				t.Errorf("body\n got %s\nwant %s", got, fx.Expect.SuperjsonBody)
			}
			for _, st := range fx.Expect.Statements {
				if db.used[st.Name] != 1 {
					t.Errorf("statement %s sent %d times, want 1", st.Name, db.used[st.Name])
				}
			}
		})
	}
}
