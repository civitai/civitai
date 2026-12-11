package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// hiddenPrefsGolden is testdata/golden/hidden-prefs/cases.json (gen-hidden-prefs.mjs, the real
// getAllHiddenForUser over the same cache bytes), as this test reads it.
type hiddenPrefsGolden struct {
	Cases []hiddenPrefsCase `json:"cases"`
}

type hiddenPrefsCase struct {
	Name   string `json:"name"`
	Viewer *struct {
		ID          int  `json:"id"`
		IsModerator bool `json:"isModerator"`
	} `json:"viewer"`
	Compact bool `json:"compact"`
	Hash    struct {
		Key    string            `json:"key"`
		Fields map[string]string `json:"fields"`
	} `json:"hash"`
	ModeratedTags struct {
		Key    string `json:"key"`
		Packed string `json:"packed"`
	} `json:"moderatedTags"`
	SuperjsonBody string `json:"superjsonBody"`
	// DB is the rows the case's database answers (gen-hidden-prefs.mjs: by Prisma model, or by a
	// substring of a $queryRaw's SQL), and Queries what Node sent it.
	DB      map[string][]map[string]any `json:"db"`
	Queries []struct {
		DB    string `json:"db"`
		Model string `json:"model"`
		SQL   string `json:"sql"`
		Args  struct {
			Where struct {
				TagID *struct {
					In []float64 `json:"in"`
				} `json:"tagId"`
			} `json:"where"`
		} `json:"args"`
	} `json:"queries"`
}

// hiddenPrefsHandBacks are the golden cases Node answers and this port hands back, by reason, with
// FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS off. Every one is a field miss, which that switch serves
// (TestHiddenPrefsSSRGoldenFieldMissFilled).
var hiddenPrefsHandBacks = map[string]string{
	"field-miss":              hiddenprefs.ReasonFieldMiss,
	"field-miss/compact":      hiddenprefs.ReasonFieldMiss,
	"all-fields-miss":         hiddenprefs.ReasonFieldMiss,
	"all-fields-miss/compact": hiddenprefs.ReasonFieldMiss,
	"implicit-miss":           hiddenprefs.ReasonFieldMiss,
	"implicit-miss/compact":   hiddenprefs.ReasonFieldMiss,
	"null-field":              hiddenprefs.ReasonFieldMiss,
	"null-field/compact":      hiddenprefs.ReasonFieldMiss,
}

// hiddenPrefsShapeHeader is the wire shape the app asks for (the request's `hiddenPrefsCompact`
// feature): `compact` or `legacy`, written by the app beside the forwarded headers.
const hiddenPrefsShapeHeader = "x-feed-go-ssr-hidden-prefs-shape"

// shapeOf is the shape header value a golden case's request carries.
func (c hiddenPrefsCase) shapeOf() string {
	if c.Compact {
		return "compact"
	}
	return "legacy"
}

func loadHiddenPrefsGolden(t *testing.T) []hiddenPrefsCase {
	t.Helper()
	b, err := os.ReadFile("../../testdata/golden/hidden-prefs/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var g hiddenPrefsGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	// Positive control: every spec in both shapes, served signed out and in and as a moderator, and the
	// hand-backs.
	served, compact, signedOut, mod := 0, 0, 0, 0
	for _, c := range g.Cases {
		if _, back := hiddenPrefsHandBacks[c.Name]; back {
			continue
		}
		served++
		if c.Compact {
			compact++
		}
		if c.Viewer == nil {
			signedOut++
		} else if c.Viewer.IsModerator {
			mod++
		}
	}
	if served != 12 || compact != 6 || signedOut != 2 || mod != 2 || len(g.Cases) != served+len(hiddenPrefsHandBacks) {
		t.Fatalf("%d cases, %d served (%d compact, %d signed out, %d moderator); want 12 served, 6 compact, 2 signed out, 2 moderator and the %d hand-backs",
			len(g.Cases), served, compact, signedOut, mod, len(hiddenPrefsHandBacks))
	}
	return g.Cases
}

// hiddenPrefsServer is a server with the SSR endpoint on over c's entries.
func hiddenPrefsServer(t *testing.T, reg *prometheus.Registry, c hiddenPrefsCase) (*Server, *testkit.Redis) {
	t.Helper()
	rdb := testkit.NewRedis()
	fields := map[string]string{}
	for f, b64 := range c.Hash.Fields {
		b, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			t.Fatal(err)
		}
		fields[f] = string(b)
	}
	rdb.SetHash(c.Hash.Key, fields)
	mod, err := base64.StdEncoding.DecodeString(c.ModeratedTags.Packed)
	if err != nil {
		t.Fatal(err)
	}
	rdb.SetString(c.ModeratedTags.Key, mod)
	s := &Server{
		Metrics:             NewMetrics(reg),
		Log:                 quietLog(),
		Fallback:            &proxyRecorder{},
		Resolver:            &auth.Resolver{},
		HiddenPrefs:         &hiddenprefs.Deps{Cache: rdb},
		HiddenPrefsServeSSR: true,
	}
	return s, rdb
}

func (c hiddenPrefsCase) session() *auth.SessionUser {
	if c.Viewer == nil {
		return nil
	}
	return &auth.SessionUser{ID: c.Viewer.ID, Username: "viewer", IsModerator: c.Viewer.IsModerator}
}

// postHiddenPrefsSSR posts the page prefetch's body (no input: the app writes an undefined input as
// an empty one) to the SSR serve endpoint on the internal mux, as user or signed out.
func postHiddenPrefsSSR(t *testing.T, s *Server, user *auth.SessionUser, input string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	// The page's own viewer and the legacy shape, as the app sends them, unless the case sets them.
	h := map[string]string{SSRViewerHeader: "anon", hiddenPrefsShapeHeader: "legacy"}
	if user != nil {
		h[SSRViewerHeader] = strconv.Itoa(user.ID)
	}
	for k, v := range headers {
		h[k] = v
	}
	body, err := json.Marshal(ShadowRequest{Input: input, Headers: h})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if user != nil {
		ctx = auth.WithResolved(ctx, user, nil)
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, SSRServePathPrefix+ProcedureHiddenPrefs, strings.NewReader(string(body)))
	InternalMux(s, http.NotFoundHandler(), false).ServeHTTP(w, r)
	return w
}

// The SSR serve endpoint answers a page's getHidden prefetch with exactly the superjson envelope of
// Node's answer, from the same hash and moderated-tags bytes: signed out (the civitai account's hash),
// signed in and as a moderator, a verified crawler's included. Nothing is proxied and nothing is
// written.
func TestHiddenPrefsSSRGolden(t *testing.T) {
	for _, c := range loadHiddenPrefsGolden(t) {
		if _, back := hiddenPrefsHandBacks[c.Name]; back {
			continue
		}
		t.Run(c.Name, func(t *testing.T) {
			for _, h := range []map[string]string{
				{"host": "civitai.example", hiddenPrefsShapeHeader: c.shapeOf()},
				{"host": "civitai.example", "x-civitai-verified-bot": "googlebot", hiddenPrefsShapeHeader: c.shapeOf()},
			} {
				reg := prometheus.NewRegistry()
				s, rdb := hiddenPrefsServer(t, reg, c)
				before := homeBlockCacheState(rdb)
				w := postHiddenPrefsSSR(t, s, c.session(), "", h)
				if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
					t.Fatalf("headers %v: status %d served by %q (reason %q), want 200 go", h, w.Code,
						w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader))
				}
				if got, want := w.Body.String(), ssrEnvelope(t, c.SuperjsonBody); got != want {
					t.Errorf("headers %v body:\n got %s\nwant %s", h, got, want)
				}
				if after := homeBlockCacheState(rdb); after != before {
					t.Errorf("the cache changed:\n before %s\n after  %s", before, after)
				}
				l := map[string]string{"feed_endpoint": EndpointHiddenPrefs, "mode": ModeSSR, "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("requests%v = %v, want 1", l, v)
				}
			}
		})
	}
}

// The golden cases Node answers otherwise than this port are handed back by name as a 204 the page
// answers itself; with the switch off every case is `hidden-prefs-ssr-off` and nothing is read.
func TestHiddenPrefsSSRGoldenHandBacks(t *testing.T) {
	back := 0
	for _, c := range loadHiddenPrefsGolden(t) {
		reason, isBack := hiddenPrefsHandBacks[c.Name]
		for _, on := range []bool{false, true} {
			if on && !isBack {
				continue
			}
			want := reason
			if !on {
				want = "hidden-prefs-ssr-off"
			}
			reg := prometheus.NewRegistry()
			s, rdb := hiddenPrefsServer(t, reg, c)
			s.HiddenPrefsServeSSR = on
			w := postHiddenPrefsSSR(t, s, c.session(), "", map[string]string{"host": "civitai.example", hiddenPrefsShapeHeader: c.shapeOf()})
			if w.Code != http.StatusNoContent || w.Header().Get(ServedByHeader) != ServedByNode ||
				w.Header().Get(HandbackReasonHeader) != want {
				t.Errorf("%s (switch %v): %d served by %q reason %q, want 204 node %q", c.Name, on, w.Code,
					w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader), want)
			}
			if !on && rdb.Calls != 0 {
				t.Errorf("%s: the switch is off but %d cache calls were made", c.Name, rdb.Calls)
			}
			if on {
				back++
			}
		}
	}
	if back != len(hiddenPrefsHandBacks) {
		t.Fatalf("%d hand-back cases on, want %d", back, len(hiddenPrefsHandBacks))
	}
}

// The other hand-backs, each by name, from the signed-in `full` case's entries with one thing changed.
func TestHiddenPrefsSSRHandBacks(t *testing.T) {
	var full hiddenPrefsCase
	for _, c := range loadHiddenPrefsGolden(t) {
		if c.Name == "full" {
			full = c
		}
	}
	cases := []struct {
		name      string
		input     string
		user      *auth.SessionUser
		signedOut bool
		headers   map[string]string
		mutate    func(*Server, *testkit.Redis)
		want      string
	}{
		{name: "an input", input: `{"json":{}}`, want: ReasonHiddenPrefsInput},
		// The wire shape is the app's to name (its own hiddenPrefsCompact feature): absent or unknown, Node answers.
		{name: "no shape header", headers: map[string]string{hiddenPrefsShapeHeader: ""}, want: "hidden-prefs-wire-shape"},
		{name: "an unknown shape", headers: map[string]string{hiddenPrefsShapeHeader: "Compact"}, want: "hidden-prefs-wire-shape"},
		// The compact split reads each implicit entry's tagId: an entry that is not an object is not modelled.
		{name: "compact, an implicit entry that is not an object", headers: map[string]string{hiddenPrefsShapeHeader: "compact"},
			mutate: func(_ *Server, r *testkit.Redis) {
				h := r.Hash(full.Hash.Key)
				h[hiddenprefs.FieldImplicitImages] = "\x91\x07" // msgpack [7]
				r.SetHash(full.Hash.Key, h)
			}, want: hiddenprefs.ReasonShape},
		// The page and this service read the session differently: never another viewer's lists.
		{name: "page signed in, resolved signed out", user: nil, headers: map[string]string{SSRViewerHeader: "101"},
			signedOut: true, want: ReasonHiddenPrefsViewer},
		{name: "page signed out, resolved signed in", headers: map[string]string{SSRViewerHeader: "anon"},
			want: ReasonHiddenPrefsViewer},
		{name: "another user", headers: map[string]string{SSRViewerHeader: "102"}, want: ReasonHiddenPrefsViewer},
		{name: "no viewer header", headers: map[string]string{SSRViewerHeader: ""}, want: ReasonHiddenPrefsViewer},
		{name: "banned", user: &auth.SessionUser{ID: 101, Banned: true}, want: "hidden-prefs-banned"},
		{name: "api key", user: &auth.SessionUser{ID: 101, APIKey: true}, want: "hidden-prefs-api-key"},
		{name: "no moderated tags", mutate: func(_ *Server, r *testkit.Redis) { r.DelKey(full.ModeratedTags.Key) },
			want: hiddenprefs.ReasonModeratedMiss},
		{name: "no hash", mutate: func(_ *Server, r *testkit.Redis) { r.DelKey(full.Hash.Key) },
			want: hiddenprefs.ReasonFieldMiss},
		{name: "a failed hash read", mutate: func(_ *Server, r *testkit.Redis) {
			r.KeyErr = func(k string) error {
				if k == full.Hash.Key {
					return errors.New("shard down")
				}
				return nil
			}
		}, want: hiddenprefs.ReasonHashFailed},
		{name: "a field that is not a list", mutate: func(_ *Server, r *testkit.Redis) {
			h := r.Hash(full.Hash.Key)
			h[hiddenprefs.FieldHiddenModels] = "\x07" // msgpack 7
			r.SetHash(full.Hash.Key, h)
		}, want: hiddenprefs.ReasonShape},
		{name: "a user entry that is not an object", mutate: func(_ *Server, r *testkit.Redis) {
			h := r.Hash(full.Hash.Key)
			h[hiddenprefs.FieldHiddenUsers] = "\x91\x07" // msgpack [7]
			r.SetHash(full.Hash.Key, h)
		}, want: hiddenprefs.ReasonShape},
		{name: "a field that does not unpack", mutate: func(_ *Server, r *testkit.Redis) {
			h := r.Hash(full.Hash.Key)
			h[hiddenprefs.FieldHiddenTags] = "\xc1"
			r.SetHash(full.Hash.Key, h)
		}, want: hiddenprefs.ReasonFieldMiss},
		{name: "a null field", mutate: func(_ *Server, r *testkit.Redis) {
			h := r.Hash(full.Hash.Key)
			h[hiddenprefs.FieldBlockedUsers] = "\xc0"
			r.SetHash(full.Hash.Key, h)
		}, want: hiddenprefs.ReasonFieldMiss},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb := hiddenPrefsServer(t, reg, full)
			if tc.mutate != nil {
				tc.mutate(s, rdb)
			}
			user := tc.user
			if user == nil && !tc.signedOut {
				user = full.session()
			}
			h := map[string]string{"host": "civitai.example"}
			for k, v := range tc.headers {
				h[k] = v
			}
			w := postHiddenPrefsSSR(t, s, user, tc.input, h)
			if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != tc.want {
				t.Fatalf("%d reason %q, want 204 %q", w.Code, w.Header().Get(HandbackReasonHeader), tc.want)
			}
		})
	}
}

// hiddenPrefsFillRoute is one fill query as the golden database answers it: Match picks this port's
// SQL, Key is the golden `db` entry (a Prisma model, or the $queryRaw SQL substring) holding its rows,
// Cols the row members read, in the query's column order. Hidden users before blocked users: both
// join on the target user, only the first orders.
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

// hiddenPrefsFillKey is the golden key of a query this port sent ("" for none).
func hiddenPrefsFillKey(sql string) string {
	for _, r := range hiddenPrefsFillRoutes {
		if strings.Contains(sql, r.Match) {
			return r.Key
		}
	}
	return ""
}

// hiddenPrefsFillDB is a database answering every fill query from c's rows (all of them, whatever the
// arguments, as the generator's database does), checking that each is for c's viewer.
func hiddenPrefsFillDB(t *testing.T, c hiddenPrefsCase) *testkit.DB {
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
					if q.Model == r.Key && q.Args.Where.TagID != nil {
						in = q.Args.Where.TagID.In
					}
				}
				if got, want := fmt.Sprint(args[1:]), fmt.Sprint([]any{in}); len(args) != 2 || strings.Trim(got, "[]") != strings.Trim(want, "[]") || len(in) == 0 {
					t.Errorf("%s: tag ids %v, want %v", r.Key, args[1:], in)
				}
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

// With FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS, every field-miss golden case (a field absent, the whole
// hash absent, only the implicit images absent, a null field) is answered with exactly the superjson
// envelope of Node's answer, from the same bytes and the same database rows, by the queries Node sent
// (the same tables, on the same database: the block lists on the primary), and nothing is written.
func TestHiddenPrefsSSRGoldenFieldMissFilled(t *testing.T) {
	n := 0
	for _, c := range loadHiddenPrefsGolden(t) {
		if hiddenPrefsHandBacks[c.Name] != hiddenprefs.ReasonFieldMiss {
			continue
		}
		n++
		t.Run(c.Name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb := hiddenPrefsServer(t, reg, c)
			replica, primary := hiddenPrefsFillDB(t, c), hiddenPrefsFillDB(t, c)
			s.HiddenPrefs.FillMisses, s.HiddenPrefs.Replica, s.HiddenPrefs.Primary = true, replica, primary
			before := homeBlockCacheState(rdb)
			w := postHiddenPrefsSSR(t, s, c.session(), "", map[string]string{"host": "civitai.example", hiddenPrefsShapeHeader: c.shapeOf()})
			if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("status %d served by %q (reason %q), want 200 go", w.Code,
					w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader))
			}
			if got, want := w.Body.String(), ssrEnvelope(t, c.SuperjsonBody); got != want {
				t.Errorf("body:\n got %s\nwant %s", got, want)
			}
			if after := homeBlockCacheState(rdb); after != before {
				t.Errorf("the cache changed:\n before %s\n after  %s", before, after)
			}
			var got, want []string
			for _, q := range replica.Calls {
				got = append(got, "read "+hiddenPrefsFillKey(q))
			}
			for _, q := range primary.Calls {
				got = append(got, "write "+hiddenPrefsFillKey(q))
			}
			for _, q := range c.Queries {
				key := q.Model
				if key == "" {
					key = hiddenPrefsFillKey(q.SQL) // a $queryRaw: its SQL, as this port's routes read it
				}
				want = append(want, q.DB+" "+key)
			}
			sort.Strings(got)
			sort.Strings(want)
			if strings.Join(got, ",") != strings.Join(want, ",") || len(want) == 0 {
				t.Errorf("queries %v, want Node's %v", got, want)
			}
		})
	}
	if n != 8 {
		t.Fatalf("%d field-miss cases, want 8", n)
	}
}

// The fill's own hand-backs: a block-list miss with the primary not opened, and a failed read.
func TestHiddenPrefsSSRFieldMissFillHandBacks(t *testing.T) {
	var all hiddenPrefsCase
	for _, c := range loadHiddenPrefsGolden(t) {
		if c.Name == "all-fields-miss" {
			all = c
		}
	}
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
			s, _ := hiddenPrefsServer(t, prometheus.NewRegistry(), all)
			replica := hiddenPrefsFillDB(t, all)
			if tc.fail != "" {
				replica.Routes = append([]testkit.Route{{Match: tc.fail, Rows: func([]any) (*testkit.Rows, error) {
					return nil, errors.New("replica down")
				}}}, replica.Routes...)
			}
			s.HiddenPrefs.FillMisses, s.HiddenPrefs.Replica = true, replica
			if tc.primary {
				s.HiddenPrefs.Primary = hiddenPrefsFillDB(t, all)
			}
			w := postHiddenPrefsSSR(t, s, all.session(), "", map[string]string{"host": "civitai.example", hiddenPrefsShapeHeader: "legacy"})
			if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != tc.want {
				t.Fatalf("%d reason %q, want 204 %q", w.Code, w.Header().Get(HandbackReasonHeader), tc.want)
			}
			if !tc.primary && len(replica.Calls) != 0 {
				t.Errorf("handed back after %d queries, want none started", len(replica.Calls))
			}
		})
	}
}
