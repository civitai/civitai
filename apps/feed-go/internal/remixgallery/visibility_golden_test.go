package remixgallery

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/placement"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// The visibility goldens (testdata/golden/remix-visibility; the server package's TestRemixVisibilityGolden
// runs them through the public route) run here through ServeVisibility itself, so this package's own tests
// cover the paths the route reaches: each statement is checked against Node's text, arguments and pool,
// and the answer against Node's superjson bytes, or the hand-back against the fixture's (the hosts the
// router's check refuses, and the owner). A moderator's fixture is the route's alone: it hands a moderator
// back before ServeVisibility runs.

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
		Input     string `json:"input"`
		ViewerID  *int   `json:"viewerId"`
		Moderator bool   `json:"moderator"`
	} `json:"request"`
	// BlockedBy is the viewer's cached blocked-by list (null: not cached).
	BlockedBy *[]int `json:"blockedBy"`
	Redis     struct {
		Hosts map[string]struct {
			Packed string `json:"packed"`
		} `json:"hosts"`
		// HiddenPrefs is the viewer's hash and the lists it misses that Node fills (the blocked-by list).
		HiddenPrefs struct {
			Key    string            `json:"key"`
			Fields map[string]string `json:"fields"`
			Fills  []struct {
				Field string           `json:"field"`
				DB    string           `json:"db"`
				SQL   string           `json:"sql"`
				Args  []any            `json:"args"`
				Rows  []map[string]any `json:"rows"`
			} `json:"fills"`
		} `json:"hiddenPrefs"`
	} `json:"redis"`
	Expect struct {
		Level         int            `json:"level"`
		Cap           int            `json:"cap"`
		Statements    []visStatement `json:"statements"`
		SuperjsonBody string         `json:"superjsonBody"`
		GoHandBack    string         `json:"goHandBack"`
	} `json:"expect"`
}

var visColumns = map[string][]string{
	"hostVisible": {"id", "userId", "nsfwLevel", "postId", "ingestion", "blockedFor", "visibleSignedOut"},
	"target":      {"id", "userId", "postId", "type", "username"},
	"spaces":      {"entityType", "mode", "price", "freeSlots", "settings"},
	"config":      {"key", "value"},
	"score":       {"score"},
	"hosts":       {"hostId"},
	"host":        {"nsfwLevel", "minor", "showable"},
	"pending":     {"id", "amount", "free", "data", "createdAt", "expiresAt"},
	"subscriptions": {"id", "status", "cancelAtPeriodEnd", "cancelAt", "canceledAt", "currentPeriodStart",
		"currentPeriodEnd", "createdAt", "endedAt", "metadata", "buzzType", "productId", "productName",
		"productDescription", "productMetadata", "productProvider", "productActive", "priceId",
		"priceUnitAmount", "priceInterval", "priceIntervalCount", "priceCurrency", "priceActive"},
}

func visColumnsOf(name string) []string {
	switch name {
	case "hasEntries":
		return []string{"exists"}
	case "reserved", "reservedTeam", "reservedEvent", "ownerPendingCount":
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

func TestServeVisibilityGolden(t *testing.T) { serveVisibilityGolden(t, true) }

// ownerFixtures are the fixtures asked by the host's owner.
var ownerFixtures = map[string]bool{"signed-in-owner-viewer": true, "signed-in-owner-minor-host": true, "signed-in-owner-green-r-host": true}

// With the owner's view off (the default), each owner fixture is the remix-visibility-owner hand-back.
func TestServeVisibilityGoldenOwnerOff(t *testing.T) { serveVisibilityGolden(t, false) }

// serveVisibilityGolden runs every fixture (ownerView), or only the owner fixtures with the owner's view
// off (!ownerView).
func serveVisibilityGolden(t *testing.T, ownerView bool) {
	paths, err := filepath.Glob("../../testdata/golden/remix-visibility/*.json")
	if err != nil {
		t.Fatal(err)
	}
	// Positive control: the fixtures are there, the router's refusals among them.
	if len(paths) < 11 {
		t.Fatalf("%d remix-visibility fixtures, want at least 11", len(paths))
	}
	refused, owners := 0, 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this module's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx visFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		if fx.Request.Moderator || (!ownerView && !ownerFixtures[fx.Name]) {
			continue
		}
		if ownerFixtures[fx.Name] {
			owners++
		}
		if fx.Expect.GoHandBack == "remix-visibility-host-not-visible" {
			refused++
		}
		t.Run(fx.Name, func(t *testing.T) {
			// The owner's tier read as Node reads it (FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER on); the
			// default, no tier read, is TestServeVisibilityGoldenTierOff.
			// The owner's view on (FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER): the owner fixtures are
			// served; off, TestServeVisibilityGoldenOwnerOff.
			d, used, req := visibilityFixtureDeps(t, fx, placement.TierKey)
			d.ServeOwnerView = ownerView
			v, err := ServeVisibility(context.Background(), d, req)
			if !ownerView {
				if fallback.Reason(err) != "remix-visibility-owner" {
					t.Errorf("owner view off: %v, want the remix-visibility-owner hand-back", err)
				}
				return
			}
			if fx.Expect.GoHandBack != "" {
				if got := fallback.Reason(err); got != fx.Expect.GoHandBack {
					t.Errorf("hand-back %q (%v), want %q", got, err, fx.Expect.GoHandBack)
				}
			} else {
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
			for _, f := range fx.Redis.HiddenPrefs.Fills {
				if used["fill:"+f.Field] != 1 {
					t.Errorf("%s filled %d times, want once", f.Field, used["fill:"+f.Field])
				}
			}
		})
	}
	if ownerView && refused < 4 {
		t.Errorf("%d fixtures the router's host check refuses, want at least 4", refused)
	}
	if owners != len(ownerFixtures) {
		t.Errorf("%d owner fixtures, want %d", owners, len(ownerFixtures))
	}
}

// visibilityFixtureDeps are Deps over fx's statements (each answered from Node's rows after its text,
// arguments and pool are checked; the count of each sent is in used) and hosts cache, reading the owner's
// tier under tierKey, and fx's request.
func visibilityFixtureDeps(t *testing.T, fx visFixture, tierKey string) (*Deps, map[string]int, VisibilityRequest) {
	t.Helper()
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
	d := &Deps{Replica: on("replica"), Primary: on("primary"), Hosts: &hydrate.PackedReader{Redis: rdb},
		BlockedBy: fixtureBlockedBy{fx.BlockedBy}, TierKey: tierKey}
	if hp := fx.Redis.HiddenPrefs; len(hp.Fills) > 0 {
		// The list the hash misses, filled (FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS) from the
		// fixture's hash and Node's rows, on Node's pool, by Node's statement (its engagement type, bound
		// there, inlined here). The write-back and its bytes are internal/server's
		// TestRemixVisibilityGolden; the hand-back without the fill is TestRemixVisibilityGoldenPrefsMissHandsBack.
		fields := map[string]string{}
		for f, v := range hp.Fields {
			raw, err := base64.StdEncoding.DecodeString(v)
			if err != nil {
				t.Fatal(err)
			}
			fields[f] = string(raw)
		}
		if len(fields) > 0 {
			rdb.SetHash(hp.Key, fields)
		}
		fill := func(pool string) *testkit.DB {
			return &testkit.DB{Routes: []testkit.Route{{SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
				mu.Lock()
				defer mu.Unlock()
				for _, f := range hp.Fills {
					typ, _ := f.Args[1].(string)
					if NormalizeSQL(strings.ReplaceAll(f.SQL, "$2", "'"+typ+"'")) != NormalizeSQL(sql) {
						continue
					}
					if f.DB != pool || len(args) != 1 || !reflect.DeepEqual(asJSON(t, args[0]), asJSON(t, f.Args[0])) {
						t.Errorf("%s filled on %s with %v, Node's on %s with %v", f.Field, pool, args, f.DB, f.Args)
					}
					used["fill:"+f.Field]++
					rows := testkit.NewRows([]string{"id", "username"})
					for _, r := range f.Rows {
						rows.Data = append(rows.Data, []any{r["id"], r["username"]})
					}
					return rows, nil
				}
				t.Errorf("a %s statement that is no fill Node sends:\n%s", pool, sql)
				return nil, errors.New("unexpected fill")
			}}}}
		}
		d.BlockedByFill = &hiddenprefs.Deps{Cache: rdb, FillMisses: true, Replica: fill("read"), Primary: fill("write")}
	}
	return d, used, VisibilityRequest{Input: in, Level: fx.Expect.Level, ViewerID: viewer, Cap: fx.Expect.Cap}
}

// tierFixtures are the fixtures whose answer the owner's tier changes: served reading the tier, the
// remix-visibility-tier hand-back without.
var tierFixtures = map[string]bool{"signed-in-blue-gold-tier": true}

// Without the tier read (no key, the default), or under a key other than `tier` (TIER_METADATA_KEY set
// otherwise: placement.CapTiers leaves the tier unknown), an answer the owner's tier changes is the
// remix-visibility-tier hand-back.
func TestServeVisibilityGoldenTierOff(t *testing.T) {
	paths, err := filepath.Glob("../../testdata/golden/remix-visibility/*.json")
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this module's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx visFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		if !tierFixtures[fx.Name] {
			continue
		}
		seen++
		for _, key := range []string{"", "level"} {
			d, _, req := visibilityFixtureDeps(t, fx, key)
			if _, err := ServeVisibility(context.Background(), d, req); fallback.Reason(err) != "remix-visibility-tier" {
				t.Errorf("%s, tier key %q: %v, want the remix-visibility-tier hand-back", fx.Name, key, err)
			}
		}
	}
	if seen != len(tierFixtures) {
		t.Fatalf("%d tier fixtures found, want %d", seen, len(tierFixtures))
	}
}

// fixtureBlockedBy is a fixture's cached blocked-by list (nil: not cached).
type fixtureBlockedBy struct{ ids *[]int }

func (f fixtureBlockedBy) BlockedByUserIDs(context.Context, int) ([]int, bool, error) {
	if f.ids == nil {
		return nil, false, nil
	}
	return *f.ids, true, nil
}
