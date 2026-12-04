package remixgallery

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// The visibility goldens (testdata/golden/remix-visibility; the server package's TestRemixVisibilityGolden
// runs them through the public route) run here through ServeVisibility itself, so this package's own tests
// cover the paths the route reaches: each statement is checked against Node's text, arguments and pool,
// and the answer against Node's superjson bytes.

type visStatement struct {
	Name     string           `json:"name"`
	Pool     string           `json:"pool"`
	SQL      string           `json:"sql"`
	Args     []any            `json:"args"`
	Rows     []map[string]any `json:"rows"`
	NodeOnly bool             `json:"nodeOnly"`
}

type visFixture struct {
	Name    string `json:"name"`
	Request struct {
		Input    string `json:"input"`
		ViewerID *int   `json:"viewerId"`
	} `json:"request"`
	Redis struct {
		Hosts map[string]struct {
			Packed string `json:"packed"`
		} `json:"hosts"`
	} `json:"redis"`
	Expect struct {
		Level         int            `json:"level"`
		Statements    []visStatement `json:"statements"`
		SuperjsonBody string         `json:"superjsonBody"`
	} `json:"expect"`
}

var visColumns = map[string][]string{
	"target":  {"id", "userId", "postId", "type", "username"},
	"spaces":  {"entityType", "mode", "price", "freeSlots", "settings"},
	"config":  {"key", "value"},
	"score":   {"score"},
	"hosts":   {"hostId"},
	"host":    {"nsfwLevel", "minor", "showable"},
	"pending": {"id", "amount", "free", "data", "createdAt", "expiresAt"},
	"subscriptions": {"id", "status", "cancelAtPeriodEnd", "cancelAt", "canceledAt", "currentPeriodStart",
		"currentPeriodEnd", "createdAt", "endedAt", "metadata", "buzzType", "productId", "productName",
		"productDescription", "productMetadata", "productProvider", "productActive", "priceId",
		"priceUnitAmount", "priceInterval", "priceIntervalCount", "priceCurrency", "priceActive"},
}

func visColumnsOf(name string) []string {
	switch name {
	case "hasEntries":
		return []string{"exists"}
	case "reserved", "reservedTeam", "reservedEvent":
		return []string{"count"}
	}
	return visColumns[name]
}

func asJSON(t *testing.T, v any) any {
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

func TestServeVisibilityGolden(t *testing.T) {
	paths, err := filepath.Glob("../../testdata/golden/remix-visibility/*.json")
	if err != nil {
		t.Fatal(err)
	}
	// Positive control: the fixtures are there.
	if len(paths) < 4 {
		t.Fatalf("%d remix-visibility fixtures, want at least 4", len(paths))
	}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this module's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx visFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		t.Run(fx.Name, func(t *testing.T) {
			var mu sync.Mutex
			used := map[string]int{}
			on := func(pool string) *testkit.DB {
				return &testkit.DB{Routes: []testkit.Route{{SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
					mu.Lock()
					defer mu.Unlock()
					got := NormalizeSQL(NodeText(sql))
					a := asJSON(t, args)
					for _, st := range fx.Expect.Statements {
						if NormalizeSQL(st.SQL) != got || !reflect.DeepEqual(a, asJSON(t, st.Args)) {
							continue
						}
						used[st.Name]++
						if st.Pool != pool {
							t.Errorf("%s sent to the %s, Node sends it to the %s", st.Name, pool, st.Pool)
						}
						cols := visColumnsOf(st.Name)
						rows := testkit.NewRows(cols)
						for _, r := range st.Rows {
							row := make([]any, len(cols))
							for i, c := range cols {
								v := r[c]
								if (c == "settings" || c == "value") && v != nil {
									raw, err := json.Marshal(v)
									if err != nil {
										return nil, err
									}
									v = string(raw)
								}
								row[i] = v
							}
							rows.Data = append(rows.Data, row)
						}
						return rows, nil
					}
					t.Errorf("a statement Node does not send (%s):\n%s\n%v", pool, sql, a)
					return nil, errors.New("unexpected statement")
				}}}}
			}
			rdb := testkit.NewRedis()
			for k, v := range fx.Redis.Hosts {
				raw, err := base64.StdEncoding.DecodeString(v.Packed)
				if err != nil {
					t.Fatal(err)
				}
				rdb.SetString(k, raw)
			}
			raw, err := trpc.DecodeEnvelope([]byte(fx.Request.Input), trpc.DecodeOptions{})
			if err != nil {
				t.Fatal(err)
			}
			in, err := ParseVisibilityInput(raw)
			if err != nil {
				t.Fatal(err)
			}
			viewer := 0
			if fx.Request.ViewerID != nil {
				viewer = *fx.Request.ViewerID
			}
			d := &Deps{Replica: on("replica"), Primary: on("primary"), Hosts: &hydrate.PackedReader{Redis: rdb}}
			v, err := ServeVisibility(context.Background(), d, VisibilityRequest{Input: in, Level: fx.Expect.Level, ViewerID: viewer})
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
				want := 1
				if st.NodeOnly {
					want = 0
				}
				if used[st.Name] != want {
					t.Errorf("statement %s sent %d times, want %d", st.Name, used[st.Name], want)
				}
			}
		})
	}
}
