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

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/placement"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// remixVisibilityGoldenDir holds Node's answers to placement.getRemixGalleryVisibility and the
// statements it sends, written by testdata/golden/gen-remix-visibility.mjs and checked against the
// running service by src/server/services/__tests__/remix-gallery-visibility.feed-go-golden.test.ts.
const remixVisibilityGoldenDir = "../../testdata/golden/remix-visibility"

type visibilityStatement struct {
	Name     string           `json:"name"`
	Pool     string           `json:"pool"`
	SQL      string           `json:"sql"`
	Args     []any            `json:"args"`
	Rows     []map[string]any `json:"rows"`
	NodeOnly bool             `json:"nodeOnly"`
}

type visibilityFixture struct {
	Name    string `json:"name"`
	Request struct {
		Host      string `json:"host"`
		Input     string `json:"input"`
		ViewerID  *int   `json:"viewerId"`
		Moderator bool   `json:"moderator"`
	} `json:"request"`
	Redis struct {
		Hosts map[string]struct {
			Packed string `json:"packed"`
		} `json:"hosts"`
		// HiddenPrefs is the viewer's hidden-preferences hash: the blocked-by list the host check reads.
		HiddenPrefs struct {
			Key    string            `json:"key"`
			Fields map[string]string `json:"fields"`
			// Fills are the lists the hash does not hold that Node reads (the blocked-by list).
			Fills []prefsFill `json:"fills"`
		} `json:"hiddenPrefs"`
	} `json:"redis"`
	Expect struct {
		Level         int                   `json:"level"`
		Statements    []visibilityStatement `json:"statements"`
		SuperjsonBody string                `json:"superjsonBody"`
		DevalueBody   string                `json:"devalueBody"`
		// GoHandBack is the reason this route hands the call back with (Node answers it): the hosts
		// the router's host check refuses, the owner, a moderator.
		GoHandBack string `json:"goHandBack"`
	} `json:"expect"`
}

// visibilityColumns are each statement's result columns, in the order the service scans them.
// `settings` and `value` are jsonb, which the driver hands over as their JSON text.
var visibilityColumns = map[string][]string{
	"hostVisible": {"id", "userId", "nsfwLevel", "postId", "ingestion", "blockedFor", "visibleSignedOut"},
	"target":      {"id", "userId", "postId", "type", "username"},
	"spaces":      {"entityType", "mode", "price", "freeSlots", "settings"},
	"config":      {"key", "value"},
	"score":       {"score"},
	"hosts":       {"hostId"},
	"exists":      {"exists"},
	"host":        {"nsfwLevel", "minor", "showable"},
	"pending":     {"id", "amount", "free", "data", "createdAt", "expiresAt"},
	"subscriptions": {"id", "status", "cancelAtPeriodEnd", "cancelAt", "canceledAt", "currentPeriodStart",
		"currentPeriodEnd", "createdAt", "endedAt", "metadata", "buzzType", "productId", "productName",
		"productDescription", "productMetadata", "productProvider", "productActive", "priceId",
		"priceUnitAmount", "priceInterval", "priceIntervalCount", "priceCurrency", "priceActive"},
	"count": {"count"},
}

func visibilityColumnsOf(name string) []string {
	switch name {
	case "hasEntries":
		return visibilityColumns["exists"]
	case "reserved", "reservedTeam", "reservedEvent", "ownerPendingCount":
		return visibilityColumns["count"]
	}
	return visibilityColumns[name]
}

func loadVisibilityFixtures(t *testing.T) []visibilityFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(remixVisibilityGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]visibilityFixture, 0, len(paths))
	kinds := map[string]int{}
	handBacks := map[string]int{}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx visibilityFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		for _, st := range fx.Expect.Statements {
			if !st.NodeOnly {
				kinds[st.Name]++
			}
		}
		handBacks[fx.Expect.GoHandBack]++
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them every statement feed-go sends is
	// exercised, a served reserved count among them, and every hand-back the host check adds.
	if len(out) < 11 || kinds["hosts"] < 1 || kinds["hasEntries"] < 2 || kinds["reservedTeam"] < 1 || kinds["pending"] < 2 || kinds["hostVisible"] < 9 {
		t.Fatalf("%d remix-visibility fixtures, statements %v; want at least 11 fixtures, 1 hosts, 2 hasEntries, 1 reservedTeam, 2 pending, 9 hostVisible", len(out), kinds)
	}
	if handBacks["remix-visibility-host-not-visible"] < 4 || handBacks["remix-gallery-moderator"] < 1 || kinds["ownerPendingCount"] != len(remixVisibilityOwnerFixtures) {
		t.Fatalf("hand-back fixtures %v, owner pending counts %d; want at least 4 remix-visibility-host-not-visible and 1 remix-gallery-moderator, and %d owner counts",
			handBacks, kinds["ownerPendingCount"], len(remixVisibilityOwnerFixtures))
	}
	return out
}

// visibilityDB answers the statements of fx sent to one pool from their rows, after checking the text
// (normalised, with the enum text casts undone), the arguments and the pool against Node's.
type visibilityDB struct {
	t    *testing.T
	fx   visibilityFixture
	mu   *sync.Mutex
	used map[string]int
}

func (d *visibilityDB) on(pool string) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		got := remixgallery.NormalizeSQL(remixgallery.NodeText(sql))
		a := jsonOf(d.t, args)
		for _, st := range d.fx.Expect.Statements {
			if remixgallery.NormalizeSQL(st.SQL) != got || !reflect.DeepEqual(a, jsonOf(d.t, st.Args)) {
				continue
			}
			d.used[st.Name]++
			if st.Pool != pool {
				d.t.Errorf("%s sent to the %s, Node sends it to the %s", st.Name, pool, st.Pool)
			}
			cols := visibilityColumnsOf(st.Name)
			rows := testkit.NewRows(cols)
			for _, r := range st.Rows {
				row := make([]any, len(cols))
				for i, c := range cols {
					v := r[c]
					if (c == "settings" || c == "value") && v != nil {
						b, err := json.Marshal(v)
						if err != nil {
							return nil, err
						}
						v = string(b)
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

// visibilityServer is a server with the route on over the fixture's rows and hosts cache, and, for a
// fixture whose hash misses the blocked-by list, FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS on (the
// fill over the fixture's rows, its write-back into the fake).
func visibilityServer(t *testing.T, reg *prometheus.Registry, fx visibilityFixture) (*Server, *testkit.Redis, *proxyRecorder, *visibilityDB) {
	t.Helper()
	s, rdb, up, db, _ := visibilityServerFill(t, reg, fx, len(fx.Redis.HiddenPrefs.Fills) > 0)
	return s, rdb, up, db
}

// visibilityServerFill is visibilityServer with the fill on (fill) or off, and the fill's two pools.
func visibilityServerFill(t *testing.T, reg *prometheus.Registry, fx visibilityFixture, fill bool) (*Server, *testkit.Redis, *proxyRecorder, *visibilityDB, [2]*prefsFillDB) {
	t.Helper()
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis.Hosts {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	if len(fx.Redis.HiddenPrefs.Fields) > 0 {
		fields := map[string]string{}
		for f, v := range fx.Redis.HiddenPrefs.Fields {
			b, err := base64.StdEncoding.DecodeString(v)
			if err != nil {
				t.Fatal(err)
			}
			fields[f] = string(b)
		}
		rdb.SetHash(fx.Redis.HiddenPrefs.Key, fields)
	}
	db := &visibilityDB{t: t, fx: fx, mu: &sync.Mutex{}, used: map[string]int{}}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:              NewMetrics(reg),
		Log:                  quietLog(),
		AllowedOrigins:       allowed,
		Fallback:             up,
		Resolver:             &auth.Resolver{},
		Hosts:                remixHosts,
		ServeRemixVisibility: true,
		WriteDevalue:         true,
		RemixGallery: &remixgallery.Deps{
			Replica:   db.on("replica"),
			Primary:   db.on("primary"),
			Hosts:     &hydrate.PackedReader{Redis: rdb},
			BlockedBy: &modelfeed.PackedHiddenPrefs{Redis: rdb},
			// FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER on, TIER_METADATA_KEY Node's default: the owner's
			// tier read as Node reads it (TestRemixVisibilityGoldenTierOff runs without).
			TierKey: placement.TierKey,
			// FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER on: the owner fixtures are served
			// (TestRemixVisibilityGoldenOwnerOff runs without).
			ServeOwnerView: true,
		},
	}
	var fdbs [2]*prefsFillDB
	if fill {
		viewer := 0
		if fx.Request.ViewerID != nil {
			viewer = *fx.Request.ViewerID
		}
		fills := fx.Redis.HiddenPrefs.Fills
		fdbs = [2]*prefsFillDB{{t: t, db: "read", fills: fills, viewer: viewer}, {t: t, db: "write", fills: fills, viewer: viewer}}
		observe, latency := s.Metrics.HiddenPrefsFillObservers(EndpointRemixVisibility)
		s.RemixGallery.BlockedByFill = &hiddenprefs.Deps{Cache: rdb, FillMisses: true,
			Replica: fdbs[0].querier(), Primary: fdbs[1].querier(), WriteBack: true, Writer: rdb,
			Observe: observe, ObserveFillLatency: latency}
	}
	return s, rdb, up, db, fdbs
}

// checkPrefsWriteBack requires each of fills read once and written into the hash with exactly Node's
// bytes, every field the hash held before (prefsBefore) left as it was, nothing else in it, and each
// counted written_back under endpoint.
func checkPrefsWriteBack(t *testing.T, name string, reg *prometheus.Registry, endpoint string, fills []prefsFill, fdbs [2]*prefsFillDB, prefsBefore, prefsAfter map[string]string) {
	t.Helper()
	written := map[string]string{}
	for _, fl := range fills {
		b, err := base64.StdEncoding.DecodeString(fl.Written.Packed)
		if err != nil {
			t.Fatal(err)
		}
		written[fl.Field] = string(b)
		if fdbs[0].used[fl.Field]+fdbs[1].used[fl.Field] != 1 {
			t.Errorf("%s: %s filled %d times, want once", name, fl.Field, fdbs[0].used[fl.Field]+fdbs[1].used[fl.Field])
		}
		wl := map[string]string{"feed_endpoint": endpoint, "field": fl.Field, "outcome": hiddenprefs.FillWrittenBack}
		if v, _ := metricValue(t, reg, "feed_go_hidden_prefs_fill_total", wl); v != 1 {
			t.Errorf("%s: fill%v = %v, want 1", name, wl, v)
		}
	}
	for field, v := range prefsAfter {
		want, wrote := written[field]
		if !wrote {
			want = prefsBefore[field]
		}
		if v != want {
			t.Errorf("%s: hash field %s %x, want %x (Node's)", name, field, v, want)
		}
	}
	if len(prefsAfter) != len(prefsBefore)+len(written) {
		t.Errorf("%s: hash fields %d, want the %d it held and Node's %d", name, len(prefsAfter), len(prefsBefore), len(written))
	}
}

// visibilityFixtureRequest is visibilityRequest for fx's viewer, a moderator where fx says so.
func visibilityFixtureRequest(fx visibilityFixture, headers map[string]string) *http.Request {
	r := visibilityRequest(fx.Request.Host, fx.Request.Input, fx.Request.ViewerID, headers)
	if fx.Request.Moderator {
		r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: *fx.Request.ViewerID, Username: "viewer", IsModerator: true}, nil))
	}
	return r
}

// visibilityRequest is a browser's GET of the procedure with input on host, signed in as viewerID when
// set.
func visibilityRequest(host, input string, viewerID *int, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureRemixVisibility+"?input="+url.QueryEscape(input), nil)
	r.Host = host
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if viewerID != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: *viewerID, Username: "viewer"}, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, after sending Node's statements with
// Node's arguments to Node's pool, each once, except the reserved counts Node reads and shows to nobody
// (nodeOnly), which are never sent: superjson for every caller, devalue for a signed-in web client. A
// fixture Node answers otherwise than this route models (a host the router's check refuses, the owner, a
// moderator) is handed back with its reason, proxied to Node once, after the statements this route sends
// for it (none for a moderator, the host check alone for the rest).
func TestRemixVisibilityGolden(t *testing.T) {
	for _, fx := range loadVisibilityFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			formats := []struct {
				name    string
				headers map[string]string
				want    string
			}{{"superjson", nil, fx.Expect.SuperjsonBody}}
			if fx.Request.ViewerID != nil {
				formats = append(formats, struct {
					name    string
					headers map[string]string
					want    string
				}{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, fx.Expect.DevalueBody})
			}
			for _, f := range formats {
				reg := prometheus.NewRegistry()
				fills := fx.Redis.HiddenPrefs.Fills
				s, rdb, up, db, fdbs := visibilityServerFill(t, reg, fx, len(fills) > 0)
				prefsKey := fx.Redis.HiddenPrefs.Key
				prefsBefore := rdb.Hash(prefsKey)
				before := cacheStateExcept(rdb, prefsKey)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, visibilityFixtureRequest(fx, f.headers))
				if len(fills) > 0 {
					checkPrefsWriteBack(t, f.name, reg, EndpointRemixVisibility, fills, fdbs, prefsBefore, rdb.Hash(prefsKey))
				} else if !reflect.DeepEqual(rdb.Hash(prefsKey), prefsBefore) {
					t.Errorf("%s: the hidden-preferences hash changed", f.name)
				}
				if after := cacheStateExcept(rdb, prefsKey); after != before {
					t.Errorf("%s: the cache changed:\n before %s\n after  %s", f.name, before, after)
				}
				if fx.Expect.GoHandBack != "" {
					reasons := fallbackReasonsOf(t, reg, EndpointRemixVisibility)
					if len(reasons) != 1 || reasons[0] != fx.Expect.GoHandBack {
						t.Errorf("%s: hand-back reasons %v, want [%s]", f.name, reasons, fx.Expect.GoHandBack)
					}
					if w.Header().Get(ServedByHeader) == ServedByGo || up.calls != 1 {
						t.Errorf("%s: served by %q, proxied %d times; want Node and 1", f.name, w.Header().Get(ServedByHeader), up.calls)
					}
					checkVisibilityStatements(t, f.name, fx, db)
					continue
				}
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), fallbackReasonsOf(t, reg, EndpointRemixVisibility))
				}
				body, _ := io.ReadAll(w.Body)
				if string(body) != f.want {
					t.Errorf("%s body:\n got %s\nwant %s", f.name, body, f.want)
				}
				cc := w.Header().Get("Cache-Control")
				if public := strings.HasPrefix(cc, "public"); public != (fx.Request.ViewerID == nil) {
					t.Errorf("%s: Cache-Control %q; public only for a signed-out answer", f.name, cc)
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Errorf("%s: served by %q, proxied %d times; want go and 0", f.name, w.Header().Get(ServedByHeader), up.calls)
				}
				checkVisibilityStatements(t, f.name, fx, db)
			}
		})
	}
}

// Without FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS (the default), and with it on but the primary
// pool not opened (the block lists fill from the primary), every fixture whose hash misses the blocked-by
// list is the remix-visibility-prefs-miss hand-back after the host check alone, having filled and written
// nothing.
func TestRemixVisibilityGoldenPrefsMissHandsBack(t *testing.T) {
	n := 0
	for _, fx := range loadVisibilityFixtures(t) {
		if len(fx.Redis.HiddenPrefs.Fills) == 0 {
			continue
		}
		n++
		for _, noPrimary := range []bool{false, true} {
			reg := prometheus.NewRegistry()
			s, rdb, up, db, fdbs := visibilityServerFill(t, reg, fx, noPrimary)
			if noPrimary {
				s.RemixGallery.BlockedByFill.Primary = nil
			}
			prefsBefore := rdb.Hash(fx.Redis.HiddenPrefs.Key)
			before := homeBlockCacheState(rdb)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, visibilityFixtureRequest(fx, nil))
			if reasons := fallbackReasonsOf(t, reg, EndpointRemixVisibility); !reflect.DeepEqual(reasons, []string{"remix-visibility-prefs-miss"}) || up.calls != 1 {
				t.Errorf("%s (no primary %v): reasons %v, proxied %d; want [remix-visibility-prefs-miss], 1", fx.Name, noPrimary, reasons, up.calls)
			}
			if homeBlockCacheState(rdb) != before || !reflect.DeepEqual(rdb.Hash(fx.Redis.HiddenPrefs.Key), prefsBefore) {
				t.Errorf("%s (no primary %v): the cache changed on a hand-back", fx.Name, noPrimary)
			}
			if fdbs[0] != nil && len(fdbs[0].used)+len(fdbs[1].used) != 0 {
				t.Errorf("%s: filled %v %v before handing back", fx.Name, fdbs[0].used, fdbs[1].used)
			}
			for _, st := range fx.Expect.Statements {
				want := 0
				if st.Name == "hostVisible" {
					want = 1
				}
				if db.used[st.Name] != want {
					t.Errorf("%s: statement %s sent %d times, want %d", fx.Name, st.Name, db.used[st.Name], want)
				}
			}
		}
	}
	if n < 3 {
		t.Fatalf("%d fixtures missing the blocked-by list, want at least 3", n)
	}
}

// remixVisibilityTierFixtures are the fixtures whose answer the gallery owner's tier changes.
var remixVisibilityTierFixtures = map[string]bool{"signed-in-blue-gold-tier": true}

// Without the tier read (FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER's default), a fixture whose answer the
// owner's tier changes is handed back as remix-visibility-tier and proxied to Node once, in both formats.
func TestRemixVisibilityGoldenTierOff(t *testing.T) {
	seen := 0
	for _, fx := range loadVisibilityFixtures(t) {
		if !remixVisibilityTierFixtures[fx.Name] {
			continue
		}
		seen++
		for _, headers := range []map[string]string{nil, {"x-client": "web", "x-client-version": "5.1.0"}} {
			reg := prometheus.NewRegistry()
			s, _, up, _ := visibilityServer(t, reg, fx)
			s.RemixGallery.TierKey = ""
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, visibilityFixtureRequest(fx, headers))
			if reasons := fallbackReasonsOf(t, reg, EndpointRemixVisibility); len(reasons) != 1 || reasons[0] != "remix-visibility-tier" {
				t.Errorf("%s: hand-back reasons %v, want [remix-visibility-tier]", fx.Name, reasons)
			}
			if w.Header().Get(ServedByHeader) == ServedByGo || up.calls != 1 {
				t.Errorf("%s: served by %q, proxied %d times; want Node and 1", fx.Name, w.Header().Get(ServedByHeader), up.calls)
			}
		}
	}
	if seen != len(remixVisibilityTierFixtures) {
		t.Fatalf("%d tier fixtures found, want %d", seen, len(remixVisibilityTierFixtures))
	}
}

// remixVisibilityOwnerFixtures are the fixtures asked by the host's owner.
var remixVisibilityOwnerFixtures = map[string]bool{"signed-in-owner-viewer": true, "signed-in-owner-minor-host": true, "signed-in-owner-green-r-host": true}

// Without the owner's view (FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER's default), each owner fixture is
// handed back as remix-visibility-owner and proxied to Node once, in both formats.
func TestRemixVisibilityGoldenOwnerOff(t *testing.T) {
	seen := 0
	for _, fx := range loadVisibilityFixtures(t) {
		if !remixVisibilityOwnerFixtures[fx.Name] {
			continue
		}
		seen++
		for _, headers := range []map[string]string{nil, {"x-client": "web", "x-client-version": "5.1.0"}} {
			reg := prometheus.NewRegistry()
			s, _, up, _ := visibilityServer(t, reg, fx)
			s.RemixGallery.ServeOwnerView = false
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, visibilityFixtureRequest(fx, headers))
			if reasons := fallbackReasonsOf(t, reg, EndpointRemixVisibility); len(reasons) != 1 || reasons[0] != "remix-visibility-owner" {
				t.Errorf("%s: hand-back reasons %v, want [remix-visibility-owner]", fx.Name, reasons)
			}
			if w.Header().Get(ServedByHeader) == ServedByGo || up.calls != 1 {
				t.Errorf("%s: served by %q, proxied %d times; want Node and 1", fx.Name, w.Header().Get(ServedByHeader), up.calls)
			}
		}
	}
	if seen != len(remixVisibilityOwnerFixtures) {
		t.Fatalf("%d owner fixtures found, want %d", seen, len(remixVisibilityOwnerFixtures))
	}
}

// checkVisibilityStatements requires each of fx's statements sent once, or never where it is Node's
// alone (nodeOnly).
func checkVisibilityStatements(t *testing.T, name string, fx visibilityFixture, db *visibilityDB) {
	t.Helper()
	for _, st := range fx.Expect.Statements {
		want := 1
		if st.NodeOnly {
			want = 0
		}
		if db.used[st.Name] != want {
			t.Errorf("%s: statement %s sent %d times, want %d", name, st.Name, db.used[st.Name], want)
		}
	}
}

// fallbackReasonsOf is every feed_go_fallback_total{feed_endpoint=endpoint} reason counted above 0.
func fallbackReasonsOf(t *testing.T, reg *prometheus.Registry, endpoint string) []string {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, mf := range mfs {
		if mf.GetName() != "feed_go_fallback_total" {
			continue
		}
		for _, m := range mf.GetMetric() {
			if m.GetCounter().GetValue() == 0 {
				continue
			}
			l := map[string]string{}
			for _, lp := range m.GetLabel() {
				l[lp.GetName()] = lp.GetValue()
			}
			if l["feed_endpoint"] == endpoint {
				out = append(out, l["reason"])
			}
		}
	}
	return out
}
