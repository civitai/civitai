package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/stickerplacements"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// stickerPlacementsGoldenDir holds Node's answers to placement.getStickerPlacementsAndCounts, the
// listing statement it sends, the cosmetic cache entries it reads and the rows of its two lookups,
// written by testdata/golden/gen-sticker-placements.mjs and checked against the running service by
// src/server/services/__tests__/sticker-placements.feed-go-golden.test.ts.
const stickerPlacementsGoldenDir = "../../testdata/golden/sticker-placements"

// stickerLookup is one of the kept-off check's lookups: the ids Node looks up, and the rows found.
type stickerLookup struct {
	IDs  []int            `json:"ids"`
	Rows []map[string]any `json:"rows"`
}

type stickerPlacementsFixture struct {
	Name    string `json:"name"`
	Now     string `json:"now"`
	Request struct {
		Input    string `json:"input"`
		ViewerID int    `json:"viewerId"`
	} `json:"request"`
	Redis map[string]struct {
		Packed string `json:"packed"`
	} `json:"redis"`
	Expect struct {
		Listing struct {
			SQL  string           `json:"sql"`
			Args []any            `json:"args"`
			Rows []map[string]any `json:"rows"`
		} `json:"listing"`
		Lookups struct {
			Cosmetics *stickerLookup `json:"cosmetics"`
			Images    *stickerLookup `json:"images"`
		} `json:"lookups"`
		SuperjsonBody string `json:"superjsonBody"`
		DevalueBody   string `json:"devalueBody"`
	} `json:"expect"`
}

// stickerListingColumns are the listing's result columns, in the order stickerplacements scans them.
var stickerListingColumns = []string{"id", "targetId", "placerId", "ownerId", "status", "amount", "free", "data", "createdAt"}

func loadStickerPlacementsFixtures(t *testing.T) []stickerPlacementsFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(stickerPlacementsGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]stickerPlacementsFixture, 0, len(paths))
	rows, entries, cosmetics, images := 0, 0, 0, 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx stickerPlacementsFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		rows += len(fx.Expect.Listing.Rows)
		entries += len(fx.Redis)
		if fx.Expect.Lookups.Cosmetics != nil {
			cosmetics++
		}
		if fx.Expect.Lookups.Images != nil {
			images++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them the listing, the cache and both
	// lookups answer something.
	if len(out) < 4 || rows < 15 || entries < 5 || cosmetics < 2 || images < 2 {
		t.Fatalf("%d sticker-placements fixtures, %d rows, %d cache entries, %d cosmetic and %d image lookups; want at least 4, 15, 5, 2, 2",
			len(out), rows, entries, cosmetics, images)
	}
	return out
}

// stickerPlacementsDB answers the fixture's three statements, after checking the listing's text and
// arguments against Node's and each lookup's ids against the ones Node looks up.
type stickerPlacementsDB struct {
	t                                   *testing.T
	fx                                  stickerPlacementsFixture
	mu                                  sync.Mutex
	listings, cosmeticReads, imageReads int
}

func (d *stickerPlacementsDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		switch {
		case strings.Contains(sql, `from "Placement"`):
			d.listings++
			if sql != d.fx.Expect.Listing.SQL {
				d.t.Errorf("listing text differs from Node's:\n got %q\nwant %q", sql, d.fx.Expect.Listing.SQL)
			}
			if a, w := jsonOf(d.t, args), jsonOf(d.t, d.fx.Expect.Listing.Args); !reflect.DeepEqual(a, w) {
				d.t.Errorf("listing args %v, want Node's %v", a, w)
			}
			rows := testkit.NewRows(stickerListingColumns)
			for _, r := range d.fx.Expect.Listing.Rows {
				row := make([]any, len(stickerListingColumns))
				for i, c := range stickerListingColumns {
					row[i] = r[c]
				}
				at, err := time.Parse(time.RFC3339Nano, r["createdAt"].(string))
				if err != nil {
					d.t.Fatal(err)
				}
				row[8] = at
				rows.Data = append(rows.Data, row)
			}
			return rows, nil
		case sql == stickerplacements.CosmeticsSQL:
			d.cosmeticReads++
			return d.lookup("cosmetics", d.fx.Expect.Lookups.Cosmetics, args, "id", "flags"), nil
		case sql == stickerplacements.ImagesSQL:
			d.imageReads++
			return d.lookup("images", d.fx.Expect.Lookups.Images, args, "id", "nsfwLevel"), nil
		}
		d.t.Errorf("a statement Node does not send:\n%s", sql)
		return nil, errors.New("unexpected statement")
	}}
}

func (d *stickerPlacementsDB) lookup(name string, l *stickerLookup, args []any, cols ...string) *testkit.Rows {
	if l == nil {
		d.t.Errorf("%s looked up %v; Node looks nothing up", name, args)
		return testkit.NewRows(cols)
	}
	if len(args) != 1 || !reflect.DeepEqual(args[0], l.IDs) {
		d.t.Errorf("%s looked up %v, want Node's ids %v", name, args, l.IDs)
	}
	rows := testkit.NewRows(cols)
	for _, r := range l.Rows {
		row := make([]any, len(cols))
		for i, c := range cols {
			row[i] = int(r[c].(float64))
		}
		rows.Data = append(rows.Data, row)
	}
	return rows
}

// stickerPlacementsServer is a server with the route on over the fixture's cache entries and replica
// rows.
func stickerPlacementsServer(t *testing.T, reg *prometheus.Registry, fx stickerPlacementsFixture) (*Server, *testkit.Redis, *proxyRecorder, *stickerPlacementsDB) {
	t.Helper()
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	db := &stickerPlacementsDB{t: t, fx: fx}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:                NewMetrics(reg),
		Log:                    quietLog(),
		AllowedOrigins:         allowed,
		Fallback:               up,
		Resolver:               &auth.Resolver{},
		ServeStickerPlacements: true,
		WriteDevalue:           true,
		StickerPlacements: &stickerplacements.Deps{
			Cache:   &hydrate.PackedReader{Redis: rdb},
			Replica: &testkit.DB{Routes: []testkit.Route{db.route()}},
		},
	}
	return s, rdb, up, db
}

// stickerPlacementsRequest is a signed-in browser's GET of the procedure with input (an allowed
// Origin), the resolver's answer put on the context; user nil sends it signed out.
func stickerPlacementsRequest(input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureStickerPlacements+"?input="+url.QueryEscape(input), nil)
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if user != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, after sending exactly Node's listing
// statement (text and arguments) and looking up exactly the cosmetics and images Node looks up:
// superjson, and devalue for a web client that can read it, both with the private Cache-Control a
// session's answer carries in Node too (applyApiRequestPolicy's default), so no edge keeps it. Nothing
// is proxied and the cache is never written.
func TestStickerPlacementsGolden(t *testing.T) {
	defer clock.Reset()
	for _, fx := range loadStickerPlacementsFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			// The fixture's instant: its cosmetic entries are an hour old there, so none reads as stale.
			now, err := time.Parse(time.RFC3339Nano, fx.Now)
			if err != nil {
				t.Fatal(err)
			}
			clock.Freeze(now)
			formats := []struct {
				name    string
				headers map[string]string
				want    string
			}{
				{"superjson", nil, fx.Expect.SuperjsonBody},
				{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, fx.Expect.DevalueBody},
			}
			for _, f := range formats {
				reg := prometheus.NewRegistry()
				s, rdb, up, db := stickerPlacementsServer(t, reg, fx)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				user := &auth.SessionUser{ID: fx.Request.ViewerID, Username: "viewer"}
				PublicMux(s).ServeHTTP(w, stickerPlacementsRequest(fx.Request.Input, user, f.headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, EndpointStickerPlacements))
				}
				body, _ := io.ReadAll(w.Body)
				if string(body) != f.want {
					t.Errorf("%s body:\n got %s\nwant %s", f.name, body, f.want)
				}
				if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
					t.Errorf("%s: Cache-Control %q, want the private %q (a session's answer)", f.name, cc, apipolicy.PrivateCacheControl())
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Errorf("%s: served by %q, proxied %d times; want go and 0", f.name, w.Header().Get(ServedByHeader), up.calls)
				}
				if after := homeBlockCacheState(rdb); after != before {
					t.Errorf("%s: the cache changed:\n before %s\n after  %s", f.name, before, after)
				}
				wantCosmetics, wantImages := 0, 0
				if fx.Expect.Lookups.Cosmetics != nil {
					wantCosmetics = 1
				}
				if fx.Expect.Lookups.Images != nil {
					wantImages = 1
				}
				if db.listings != 1 || db.cosmeticReads != wantCosmetics || db.imageReads != wantImages {
					t.Errorf("%s: %d listings, %d cosmetic and %d image lookups; want 1, %d, %d", f.name,
						db.listings, db.cosmeticReads, db.imageReads, wantCosmetics, wantImages)
				}
				l := map[string]string{"feed_endpoint": EndpointStickerPlacements, "mode": "serve", "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
				}
			}
		})
	}
}
