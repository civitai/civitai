package server

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/homeblock"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// homeBlockViewerGoldenDir holds Node's answers to homeBlock.getHomeBlock for the shapes that depend on
// the caller, written by testdata/golden/gen-home-block-viewer.mjs.
const homeBlockViewerGoldenDir = "../../testdata/golden/home-block-viewer"

type homeBlockViewerFixture struct {
	Name   string `json:"name"`
	Viewer *struct {
		ID          int  `json:"id"`
		IsModerator bool `json:"isModerator"`
	} `json:"viewer"`
	Request struct {
		Host    string            `json:"host"`
		Input   string            `json:"input"`
		Headers map[string]string `json:"headers"`
	} `json:"request"`
	DB struct {
		HomeBlock struct {
			ID       int    `json:"id"`
			Metadata string `json:"metadata"`
			Type     string `json:"type"`
			UserID   int    `json:"userId"`
			SourceID *int   `json:"sourceId"`
		} `json:"homeBlock"`
		Collection *struct {
			ID     int    `json:"id"`
			Read   string `json:"read"`
			UserID int    `json:"userId"`
		} `json:"collection"`
	} `json:"db"`
	Redis struct {
		Key    string `json:"key"`
		Packed string `json:"packed"`
	} `json:"redis"`
	Expect struct {
		Status  int               `json:"status"`
		Headers map[string]string `json:"headers"`
		Body    string            `json:"body"`
	} `json:"expect"`
}

// A signed-in caller and a user's shared Collection block (for a signed-in and a signed-out caller) are
// answered as Node answers them, body and every header byte for byte: the public 60 s TTL edgeCacheIt
// sets for every one of them.
func TestHomeBlockViewerGolden(t *testing.T) {
	paths, err := filepath.Glob(filepath.Join(homeBlockViewerGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) < 5 {
		t.Fatalf("%d viewer fixtures, want at least 5", len(paths))
	}
	// Positive control: the signed-in cases asked with the `authed: true` every signed-in browser's
	// input carries (authedCacheBypassLink) are among them.
	for _, name := range []string{"signed-in-ungated-authed", "user-collection-public-authed"} {
		if !slices.Contains(paths, filepath.Join(homeBlockViewerGoldenDir, name+".json")) {
			t.Fatalf("no %s fixture among %v", name, paths)
		}
	}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx homeBlockViewerFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		t.Run(fx.Name, func(t *testing.T) {
			row := fx.DB.HomeBlock
			db := &testkit.DB{Routes: []testkit.Route{
				{Match: `FROM "Collection"`, Rows: func(args []any) (*testkit.Rows, error) {
					out := testkit.NewRows([]string{"read", "userId"})
					if c := fx.DB.Collection; c != nil {
						if id, ok := args[0].(int); ok && id == c.ID {
							out.Data = append(out.Data, []any{c.Read, c.UserID})
						}
					}
					return out, nil
				}},
				{Match: `FROM "HomeBlock"`, Rows: func(args []any) (*testkit.Rows, error) {
					out := testkit.NewRows([]string{"id", "metadata", "type", "userId", "sourceId"})
					if id, ok := args[0].(int); ok && id == row.ID {
						out.Data = append(out.Data, []any{row.ID, row.Metadata, row.Type, row.UserID, nil})
					}
					return out, nil
				}},
			}}
			packed, err := base64.StdEncoding.DecodeString(fx.Redis.Packed)
			if err != nil {
				t.Fatal(err)
			}
			rdb := testkit.NewRedis()
			rdb.SetString(fx.Redis.Key, packed)
			hosts, primaries := homeBlockHosts(t)
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s := &Server{
				Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up,
				Resolver: &auth.Resolver{}, Hosts: hosts, HostPrimaries: primaries,
				ServeHomeBlock: true,
				HomeBlock:      &homeblock.Deps{Replica: db, Cache: rdb, ServeUserCollections: true},
			}
			r := homeBlockRequest(fx.Request.Host, fx.Request.Input)
			for k, v := range fx.Request.Headers {
				r.Header.Set(k, v)
			}
			if v := fx.Viewer; v != nil {
				r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: v.ID, Username: "u", IsModerator: v.IsModerator}, nil))
			}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, r)
			if w.Code != fx.Expect.Status {
				t.Fatalf("status %d (served by %q, reasons %v), want Node's %d", w.Code, w.Header().Get(ServedByHeader), fallbackReasons(t, reg), fx.Expect.Status)
			}
			body, _ := io.ReadAll(w.Body)
			if string(body) != fx.Expect.Body {
				t.Errorf("body:\n got %s\nwant %s", body, fx.Expect.Body)
			}
			got := map[string]string{}
			for k, v := range w.Header() {
				k = strings.ToLower(k)
				if k == strings.ToLower(ServedByHeader) || k == strings.ToLower(VersionHeader) {
					continue
				}
				got[k] = strings.Join(v, ", ")
			}
			for k, v := range fx.Expect.Headers {
				if got[k] != v {
					t.Errorf("header %s = %q, want Node's %q", k, got[k], v)
				}
			}
			for k := range got {
				if _, ok := fx.Expect.Headers[k]; !ok {
					t.Errorf("header %s = %q, which Node's answer does not carry", k, got[k])
				}
			}
			if up.calls != 0 {
				t.Errorf("proxied %d times, want 0", up.calls)
			}
		})
	}
}

// A block with a `featureFlag` is decided per viewer by Node (canViewHomeBlock through Flipt), which
// this service does not port: it is handed back `home-block-gated` whoever asks: signed in, a
// moderator, signed out, a banned session, an API key. (Control: the same request on the block without
// the flag is served.)
func TestHomeBlockFlaggedHandedBackForEveryViewer(t *testing.T) {
	fx := homeBlockFixtureNamed(t, "feed-green")
	for _, flagged := range []bool{true, false} {
		for _, c := range []struct {
			name string
			user *auth.SessionUser
		}{
			{"signed in", &auth.SessionUser{ID: 1001, Username: "alpha"}},
			{"a moderator", &auth.SessionUser{ID: 1002, Username: "beta", IsModerator: true}},
			{"signed out", nil},
			{"a banned session", &auth.SessionUser{ID: 1003, Username: "gamma", Banned: true}},
			{"an API key", &auth.SessionUser{ID: 1004, Username: "delta", APIKey: true}},
		} {
			reg := prometheus.NewRegistry()
			s, _, up := homeBlockServer(t, reg, fx)
			meta := `{"title": "Trending images", "feed": {"entity": "images"}}`
			if flagged {
				meta = `{"title": "Testers", "featureFlag": "feedGoTransportInfinite", "feed": {"entity": "images"}}`
			}
			s.HomeBlock.Replica.(*testkit.DB).Routes = []testkit.Route{{Match: `FROM "HomeBlock"`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows([]string{"id", "metadata", "type", "userId", "sourceId"}, []any{101, meta, "Feed", -1, nil}), nil
			}}}
			s.HomeBlock.ServeUserCollections = true
			r := homeBlockRequest(fx.Request.Host, fx.Request.Input)
			if c.user != nil {
				r = r.WithContext(auth.WithResolved(r.Context(), c.user, nil))
			}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, r)
			if !flagged {
				if w.Code != 200 || up.calls != 0 {
					t.Errorf("control, %s: code %d proxied %d, reasons %v; want served", c.name, w.Code, up.calls, fallbackReasons(t, reg))
				}
				continue
			}
			checkHomeBlockHandedBack(t, c.name, reg, w, up, "home-block-gated")
		}
	}
}
