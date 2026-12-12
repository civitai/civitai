package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// commentRouteGoldenFile holds the REAL getCommentSectionHandler's answers and every statement it sent,
// written by testdata/golden/gen-comment-section-route.mjs and recomputed by
// src/server/__tests__/feed-go-comment-section-route.test.ts.
const commentRouteGoldenFile = "../../testdata/golden/comment-section-route/cases.json"

type commentRouteQuery struct {
	Statement  int               `json:"statement"`
	Parameters []json.RawMessage `json:"parameters"`
	Columns    []string          `json:"columns"`
	Rows       [][]any           `json:"rows"`
}

type commentRoutePrisma struct {
	Call string `json:"call"`
	Args struct {
		Where  map[string]any  `json:"where"`
		Select map[string]bool `json:"select"`
	} `json:"args"`
	Result map[string]any `json:"result"`
}

type commentRouteCase struct {
	Name   string `json:"name"`
	Input  string `json:"input"`
	Viewer struct {
		ID int `json:"id"`
	} `json:"viewer"`
	Music bool `json:"music"`
	// EntityOwner is a post case's Post.userId in the post database (null: no such post).
	EntityOwner *int                 `json:"entityOwner"`
	Error       string               `json:"error"`
	Queries     []commentRouteQuery  `json:"queries"`
	Prisma      []commentRoutePrisma `json:"prisma"`
	Redis       struct {
		Packed map[string]struct {
			Packed string `json:"packed"`
		} `json:"packed"`
		HiddenPrefs struct {
			Key    string            `json:"key"`
			Fields map[string]string `json:"fields"`
		} `json:"hiddenPrefs"`
	} `json:"redis"`
	SuperjsonBody string `json:"superjsonBody"`
	DevalueBody   string `json:"devalueBody"`
}

type commentRouteGolden struct {
	Statements []string           `json:"statements"`
	Cases      []commentRouteCase `json:"cases"`
}

// commentRouteHandBacks is what this route answers where Node answers NOT_FOUND: the reason it hands
// the request back under, by case.
var commentRouteHandBacks = map[string]string{
	"image-not-visible":          commentv3.ReasonImageNotVisible,
	"image-owner-blocked-viewer": commentv3.ReasonOwnerBlocked,
	"model-poi-not-owner":        commentv3.ReasonModelNotVisible,
	"model-draft-not-owner":      commentv3.ReasonModelNotVisible,
	"model-missing":              commentv3.ReasonModelNotVisible,

	"post-unpublished-not-owner":        commentv3.ReasonPostNotVisible,
	"post-unrated-not-owner":            commentv3.ReasonPostNotVisible,
	"post-scheduled-not-owner":          commentv3.ReasonPostNotVisible,
	"post-poi-model-not-owner":          commentv3.ReasonPostNotVisible,
	"post-collection-not-manager":       commentv3.ReasonPostNotVisible,
	"post-collection-manager-poi-model": commentv3.ReasonPostNotVisible,
	"post-deleted":                      commentv3.ReasonPostNotVisible,
	"post-tos-private-unlisted":         commentv3.ReasonPostNotVisible,
	"post-tos-not-owner":                commentv3.ReasonPostNotVisible,
	"post-private-not-owner":            commentv3.ReasonPostNotVisible,
	"post-private-collection-manager":   commentv3.ReasonPostNotVisible,
	"post-tos-collection-manager":       commentv3.ReasonPostNotVisible,
	"article-private-not-owner":         commentv3.ReasonArticleNotVisible,
	"article-draft-not-owner":           commentv3.ReasonArticleNotVisible,
	"article-unpublished-not-owner":     commentv3.ReasonArticleNotVisible,
	"article-violation-not-owner":       commentv3.ReasonArticleNotVisible,
	"article-missing":                   commentv3.ReasonArticleNotVisible,
}

// commentRouteOwnerViews are the cases whose viewer owns the section's entity: served with the owner's
// view on (commentv3.Deps.ServeOwnerView, as commentRouteServer builds the route), the comment-owner-view
// hand-back with it off (TestCommentSectionGoldenOwnerViewOff).
var commentRouteOwnerViews = map[string]bool{
	"image-owner-newest-masking-on":   true,
	"model-owner-draft-cursor":        true,
	"post-owner-view":                 true,
	"post-unpublished-owner":          true,
	"post-unrated-owner":              true,
	"post-own-on-poi-model":           true,
	"post-tos-private-unlisted-owner": true,
	"post-tos-owner":                  true,
	"post-private-owner":              true,
	"article-private-owner":           true,
	"article-draft-owner":             true,
}

func loadCommentRouteGolden(t *testing.T) commentRouteGolden {
	t.Helper()
	b, err := os.ReadFile(commentRouteGoldenFile)
	if err != nil {
		t.Fatal(err)
	}
	var g commentRouteGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	// Positive control: the file holds the cases this test is written against, served and refused, on
	// both surfaces, the owner's view among the served.
	served, refused, owners := 0, 0, 0
	for _, c := range g.Cases {
		if c.Error != "" {
			refused++
			if _, ok := commentRouteHandBacks[c.Name]; !ok || c.Error != "NOT_FOUND" {
				t.Fatalf("%s: Node error %q has no hand-back here", c.Name, c.Error)
			}
			continue
		}
		if commentRouteOwnerViews[c.Name] {
			owners++
		}
		served++
	}
	if served < 9 || refused < 5 || owners != len(commentRouteOwnerViews) {
		t.Fatalf("%d served, %d handed back, %d owner cases; want at least 9 and 5, and %d", served,
			refused, owners, len(commentRouteOwnerViews))
	}
	// And every hand-back named here is a case the file holds, refused there.
	for name := range commentRouteHandBacks {
		found := false
		for _, c := range g.Cases {
			found = found || (c.Name == name && c.Error == "NOT_FOUND")
		}
		if !found {
			t.Fatalf("%s: no NOT_FOUND case of that name in the golden", name)
		}
	}
	return g
}

// commentRouteDB answers each statement of the case from Node's recorded rows, once, matched by text
// (whitespace aside) and parameters; the model read (Prisma in Node) from the recorded findUnique.
type commentRouteDB struct {
	t     *testing.T
	g     commentRouteGolden
	c     commentRouteCase
	mu    sync.Mutex
	used  []int
	model int
	// post and article count the post and article visibility reads answered.
	post, article int
}

func (d *commentRouteDB) route() testkit.Route {
	return testkit.Route{SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		params, err := json.Marshal(args)
		if err != nil {
			return nil, err
		}
		norm := commentv3.NormalizeSQL(sql)
		if norm == commentv3.NormalizeSQL(commentv3.ModelVisibleSQL) {
			for _, p := range d.c.Prisma {
				if p.Call != "model.findUnique" || !p.Args.Select["status"] {
					continue
				}
				d.model++
				if a, w := jsonOf(d.t, args), jsonOf(d.t, []any{p.Args.Where["id"]}); !reflect.DeepEqual(a, w) {
					d.t.Errorf("model read args %v, want Node's id %v", a, w)
				}
				rows := testkit.NewRows([]string{"status", "userId", "poi"})
				if p.Result != nil {
					rows.Data = append(rows.Data, []any{p.Result["status"], p.Result["userId"], p.Result["poi"]})
				}
				return rows, nil
			}
			d.t.Errorf("a model read Node did not make")
			return nil, errors.New("unexpected model read")
		}
		if norm == commentv3.NormalizeSQL(commentv3.PostVisibleSQL) {
			for _, p := range d.c.Prisma {
				if p.Call != "post.findFirst" {
					continue
				}
				d.post++
				if a, w := jsonOf(d.t, args), jsonOf(d.t, []any{p.Args.Where["id"], d.c.Viewer.ID}); !reflect.DeepEqual(a, w) {
					d.t.Errorf("post read args %v, want Node's post and viewer %v", a, w)
				}
				rows := testkit.NewRows([]string{"userId"})
				if p.Result != nil {
					if d.c.EntityOwner == nil {
						d.t.Errorf("Node found a post the seed does not hold")
						return nil, errors.New("no owner")
					}
					rows.Data = append(rows.Data, []any{int64(*d.c.EntityOwner)})
				}
				return rows, nil
			}
			d.t.Errorf("a post read Node did not make")
			return nil, errors.New("unexpected post read")
		}
		if norm == commentv3.NormalizeSQL(commentv3.ArticleVisibleSQL) {
			for _, p := range d.c.Prisma {
				if p.Call != "article.findUnique" || !p.Args.Select["status"] {
					continue
				}
				d.article++
				if a, w := jsonOf(d.t, args), jsonOf(d.t, []any{p.Args.Where["id"]}); !reflect.DeepEqual(a, w) {
					d.t.Errorf("article read args %v, want Node's id %v", a, w)
				}
				rows := testkit.NewRows([]string{"userId", "status", "availability"})
				if p.Result != nil {
					rows.Data = append(rows.Data, []any{p.Result["userId"], p.Result["status"], p.Result["availability"]})
				}
				return rows, nil
			}
			d.t.Errorf("an article read Node did not make")
			return nil, errors.New("unexpected article read")
		}
		for i, q := range d.c.Queries {
			if d.used[i] > 0 || commentv3.NormalizeSQL(d.g.Statements[q.Statement]) != norm {
				continue
			}
			want, err := json.Marshal(q.Parameters)
			if err != nil {
				return nil, err
			}
			if string(want) != string(params) {
				continue
			}
			d.used[i]++
			return testkit.NewRows(q.Columns, q.Rows...), nil
		}
		d.t.Errorf("a statement Node did not send: %.200s %s", norm, params)
		return nil, errors.New("unexpected statement")
	}}
}

// commentRouteServer is a server with the route on over the case's replica rows and cache entries, the
// viewer's music flag as the case reads it, and the masking filter off or on (empty rows: the shipped
// lists, which leave the seed's text clean).
func commentRouteServer(t *testing.T, reg *prometheus.Registry, g commentRouteGolden, c commentRouteCase) (*Server, *testkit.Redis, *proxyRecorder, *commentRouteDB) {
	t.Helper()
	rdb := testkit.NewRedis()
	for k, v := range c.Redis.Packed {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	fields := map[string]string{}
	for f, v := range c.Redis.HiddenPrefs.Fields {
		b, err := base64.StdEncoding.DecodeString(v)
		if err != nil {
			t.Fatal(err)
		}
		fields[f] = string(b)
	}
	rdb.SetHash(c.Redis.HiddenPrefs.Key, fields)
	data, err := profanity.Shipped()
	if err != nil {
		t.Fatal(err)
	}
	db := &commentRouteDB{t: t, g: g, c: c, used: make([]int, len(c.Queries))}
	replica := &testkit.DB{Routes: []testkit.Route{db.route()}}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:             NewMetrics(reg),
		Log:                 quietLog(),
		AllowedOrigins:      allowed,
		Fallback:            up,
		Resolver:            &auth.Resolver{},
		ServeCommentSection: true,
		WriteDevalue:        true,
		CommentSection: &commentv3.Deps{
			Replica:        replica,
			Prefs:          &modelfeed.PackedHiddenPrefs{Redis: rdb},
			Authors:        commentv3.HydrateAuthors{Sources: &hydrate.Sources{Packed: &hydrate.PackedReader{Redis: rdb}, Replica: replica}},
			ServeOwnerView: true,
			ServePost:      true,
			ServeArticle:   true,
		},
		Music: &stubUserFlag{on: c.Music},
		CommentProfanity: &profanity.Checker{Data: data, Redis: searchRows{
			profanity.KeyPrefix + profanity.TypeBenign:  `{"type":"ProfanityBenignWord","data":[]}`,
			profanity.KeyPrefix + profanity.TypeBlocked: `{"type":"ProfanityWord","data":[]}`,
		}},
	}
	return s, rdb, up, db
}

// commentRouteRequest is a browser's GET of the procedure with input (an allowed Origin), signed in as
// viewerID (the resolver's answer put on the context, as the resolver would have made it).
func commentRouteRequest(input string, viewerID int, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureCommentSection+"?input="+url.QueryEscape(input), nil)
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	return r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: viewerID, Username: "viewer"}, nil))
}

// sameSuperjson compares two superjson envelopes as values, the annotations included, without Node's
// meta.referentialEqualities: this service's writer does not emit them (they change identity after
// decode, never a value; internal/superjson).
func sameSuperjson(t *testing.T, got, want []byte) bool {
	t.Helper()
	decode := func(b []byte) any {
		dec := json.NewDecoder(bytes.NewReader(b))
		dec.UseNumber()
		var v any
		if err := dec.Decode(&v); err != nil {
			t.Fatalf("%v: %s", err, b)
		}
		return v
	}
	g, w := decode(got), decode(want)
	data := func(v any) map[string]any {
		r, _ := v.(map[string]any)["result"].(map[string]any)
		d, _ := r["data"].(map[string]any)
		return d
	}
	if wd := data(w); wd != nil {
		if meta, ok := wd["meta"].(map[string]any); ok {
			delete(meta, "referentialEqualities")
		}
	}
	return reflect.DeepEqual(g, w)
}

// The public route answers what the real handler answers, after sending exactly its statements with
// its arguments: superjson by value (the annotations included), devalue byte for byte (object
// identity included: one profile picture per author, one cosmetic record's data for every wearer).
// Where Node answers NOT_FOUND the request is handed back under its own reason. The cache is never
// written, and the answer is a session's: never cacheable.
func TestCommentSectionGolden(t *testing.T) {
	g := loadCommentRouteGolden(t)
	for _, c := range g.Cases {
		t.Run(c.Name, func(t *testing.T) {
			if c.Error != "" {
				reg := prometheus.NewRegistry()
				s, _, up, _ := commentRouteServer(t, reg, g, c)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, commentRouteRequest(c.Input, c.Viewer.ID, nil))
				want := commentRouteHandBacks[c.Name]
				if up.calls != 1 {
					t.Fatalf("proxied %d times, want 1 (reasons %v)", up.calls, commentFallbackReasons(t, reg))
				}
				if got := commentFallbackReasons(t, reg); !reflect.DeepEqual(got, []string{want}) {
					t.Fatalf("fallback reasons %v, want [%s]", got, want)
				}
				return
			}
			for _, f := range []struct {
				name    string
				headers map[string]string
				want    string
			}{
				{"superjson", nil, c.SuperjsonBody},
				{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, c.DevalueBody},
			} {
				reg := prometheus.NewRegistry()
				s, rdb, up, db := commentRouteServer(t, reg, g, c)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, commentRouteRequest(c.Input, c.Viewer.ID, f.headers))
				if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Fatalf("%s: status %d, served by %q, proxied %d (reasons %v); want 200 from go", f.name, w.Code,
						w.Header().Get(ServedByHeader), up.calls, commentFallbackReasons(t, reg))
				}
				body, _ := io.ReadAll(w.Body)
				if f.name == "devalue" {
					if string(body) != f.want {
						t.Errorf("devalue body:\n got %s\nwant %s", body, f.want)
					}
				} else if !sameSuperjson(t, body, []byte(f.want)) {
					t.Errorf("superjson body:\n got %s\nwant %s", body, f.want)
				}
				if cc := w.Header().Get("Cache-Control"); strings.HasPrefix(cc, "public") {
					t.Errorf("%s: Cache-Control %q on a session's answer", f.name, cc)
				}
				if after := homeBlockCacheState(rdb); after != before {
					t.Errorf("%s: the cache changed:\n before %s\n after  %s", f.name, before, after)
				}
				for i, n := range db.used {
					if n != 1 {
						t.Errorf("%s: Node's statement %d (%.80s…) sent %d times by Go, want once", f.name, i,
							commentv3.NormalizeSQL(g.Statements[c.Queries[i].Statement]), n)
					}
				}
				wantModel, wantPost, wantArticle := 0, 0, 0
				for _, p := range c.Prisma {
					switch {
					case p.Call == "model.findUnique" && p.Args.Select["status"]:
						wantModel++
					case p.Call == "post.findFirst":
						wantPost++
					case p.Call == "article.findUnique" && p.Args.Select["status"]:
						wantArticle++
					}
				}
				if db.model != wantModel || db.post != wantPost || db.article != wantArticle {
					t.Errorf("%s: %d model, %d post, %d article reads, want Node's %d, %d, %d", f.name,
						db.model, db.post, db.article, wantModel, wantPost, wantArticle)
				}
			}
		})
	}
}

// With the owner's view off (FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW's default), each case whose viewer
// owns the entity is handed back as comment-owner-view and proxied to Node once, in both formats.
func TestCommentSectionGoldenOwnerViewOff(t *testing.T) {
	g := loadCommentRouteGolden(t)
	seen := 0
	for _, c := range g.Cases {
		if !commentRouteOwnerViews[c.Name] {
			continue
		}
		seen++
		for _, headers := range []map[string]string{nil, {"x-client": "web", "x-client-version": "5.1.0"}} {
			reg := prometheus.NewRegistry()
			s, _, up, _ := commentRouteServer(t, reg, g, c)
			s.CommentSection.ServeOwnerView = false
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, commentRouteRequest(c.Input, c.Viewer.ID, headers))
			if up.calls != 1 || w.Header().Get(ServedByHeader) == ServedByGo {
				t.Errorf("%s: proxied %d times, served by %q; want handed back once", c.Name, up.calls, w.Header().Get(ServedByHeader))
			}
			if got := commentFallbackReasons(t, reg); !reflect.DeepEqual(got, []string{commentv3.ReasonOwnerView}) {
				t.Errorf("%s: fallback reasons %v, want [%s]", c.Name, got, commentv3.ReasonOwnerView)
			}
		}
	}
	if seen != len(commentRouteOwnerViews) {
		t.Fatalf("%d owner cases in the golden, want %d", seen, len(commentRouteOwnerViews))
	}
}

// commentFallbackReasons is every feed_go_fallback_total{feed_endpoint="comment-section"} reason counted
// above 0.
func commentFallbackReasons(t *testing.T, reg *prometheus.Registry) []string {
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
			if l["feed_endpoint"] == EndpointCommentSection {
				out = append(out, l["reason"])
			}
		}
	}
	return out
}

// With FEED_GO_COMMENT_SECTION_SERVE_POST / _ARTICLE off (the default), every post and article case is
// the comment-entity-other hand-back, proxied to Node once, counted under its entity type, with nothing
// read; with the other entity's switch on it is still handed back (each switch is its own).
func TestCommentSectionGoldenEntitySwitchesOff(t *testing.T) {
	g := loadCommentRouteGolden(t)
	seen := map[string]int{}
	for _, c := range g.Cases {
		var in struct {
			JSON struct {
				EntityType string `json:"entityType"`
			} `json:"json"`
		}
		if err := json.Unmarshal([]byte(c.Input), &in); err != nil {
			t.Fatal(err)
		}
		typ := in.JSON.EntityType
		if typ != "post" && typ != "article" {
			continue
		}
		seen[typ]++
		reg := prometheus.NewRegistry()
		s, _, up, db := commentRouteServer(t, reg, g, c)
		s.CommentSection.ServePost, s.CommentSection.ServeArticle = typ == "article", typ == "post"
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, commentRouteRequest(c.Input, c.Viewer.ID, nil))
		if up.calls != 1 || w.Header().Get(ServedByHeader) == ServedByGo {
			t.Errorf("%s: proxied %d times, served by %q; want handed back once", c.Name, up.calls, w.Header().Get(ServedByHeader))
		}
		if got := commentFallbackReasons(t, reg); !reflect.DeepEqual(got, []string{commentv3.ReasonEntityOther}) {
			t.Errorf("%s: fallback reasons %v, want [%s]", c.Name, got, commentv3.ReasonEntityOther)
		}
		if v, _ := metricValue(t, reg, "feed_go_comment_section_entity_other_total", map[string]string{"feed_endpoint": EndpointCommentSection, "entity_type": typ}); v != 1 {
			t.Errorf("%s: entity_other{%s} = %v, want 1", c.Name, typ, v)
		}
		if db.post+db.article+db.model != 0 {
			t.Errorf("%s: read the replica with the switch off", c.Name)
		}
	}
	if seen["post"] < 20 || seen["article"] < 8 {
		t.Fatalf("%v cases, want at least 20 post and 8 article", seen)
	}
}
