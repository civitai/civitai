package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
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
	Flags []struct {
		FliptKey string `json:"fliptKey"`
		Entity   string `json:"entity"`
		On       bool   `json:"on"`
	} `json:"flags"`
	WriteDevalue bool `json:"writeDevalue"`
	Request      struct {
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

// recordedFlags answers Enabled from a fixture's recorded Flipt answers; an evaluation it does not
// hold fails the test (the fixture names every one Node made).
type recordedFlags struct {
	t  *testing.T
	on map[string]bool
}

func (f recordedFlags) Enabled(_ context.Context, fliptKey, entityID string, evalCtx map[string]string) (bool, error) {
	on, ok := f.on[fliptKey+"/"+entityID]
	if !ok {
		f.t.Errorf("Flipt asked %s/%s, which Node did not evaluate", fliptKey, entityID)
	}
	if evalCtx["userId"] != entityID || evalCtx["isModerator"] != "false" || len(evalCtx) != 2 {
		f.t.Errorf("Flipt context %v, want {userId: %s, isModerator: false}", evalCtx, entityID)
	}
	return on, nil
}

// A signed-in caller, a flagged block decided for the viewer and a user's shared Collection block are
// answered as Node answers them, body and every header byte for byte: the public 60 s TTL where
// edgeCacheIt sets it (a signed-in caller included), the private default where the controller skips
// the cache (a gated block), and devalue for a web bundle that reads it on a pool that writes it.
func TestHomeBlockViewerGolden(t *testing.T) {
	paths, err := filepath.Glob(filepath.Join(homeBlockViewerGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) < 7 {
		t.Fatalf("%d viewer fixtures, want at least 7", len(paths))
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
			on := map[string]bool{}
			for _, f := range fx.Flags {
				on[f.FliptKey+"/"+f.Entity] = f.On
			}
			hosts, primaries := homeBlockHosts(t)
			reg := prometheus.NewRegistry()
			up := &proxyRecorder{}
			s := &Server{
				Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up,
				Resolver: &auth.Resolver{}, Hosts: hosts, HostPrimaries: primaries,
				ServeHomeBlock: true, WriteDevalue: fx.WriteDevalue,
				HomeBlock: &homeblock.Deps{Replica: db, Cache: rdb, ServeFlagged: true, ServeUserCollections: true,
					Flags: recordedFlags{t: t, on: on}},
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

// The viewer the route decides a flagged block for is eventViewerOf(ctx): a banned session has no
// ctx.user (trpcViewer moves it to bannedUser), so it is decided as signed out (isFliptPublic); an
// API key's viewer is handed back (`home-block-gated-key`).
func TestHomeBlockViewerOfTheSession(t *testing.T) {
	fx := homeBlockFixtureNamed(t, "feed-green")
	for _, c := range []struct {
		name   string
		user   *auth.SessionUser
		on     map[string]bool
		served bool
		reason string
	}{
		{"a banned session reads as signed out (public flag)", &auth.SessionUser{ID: 1001, Banned: true}, map[string]bool{"feed-go-transport-infinite/0": true}, true, ""},
		{"a banned session, the flag only on for it", &auth.SessionUser{ID: 1001, Banned: true}, map[string]bool{"feed-go-transport-infinite/1001": true, "feed-go-transport-infinite/0": false}, false, "home-block-denied"},
		{"an API key", &auth.SessionUser{ID: 1001, APIKey: true}, map[string]bool{"feed-go-transport-infinite/1001": true}, false, "home-block-gated-key"},
	} {
		reg := prometheus.NewRegistry()
		s, _, up := homeBlockServer(t, reg, fx)
		db := s.HomeBlock.Replica.(*testkit.DB)
		db.Routes = []testkit.Route{{Match: `FROM "HomeBlock"`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"id", "metadata", "type", "userId", "sourceId"},
				[]any{101, `{"title": "Testers", "featureFlag": "feedGoTransportInfinite"}`, "Feed", -1, nil}), nil
		}}}
		s.HomeBlock.ServeFlagged = true
		s.HomeBlock.Flags = recordedFlags{t: t, on: c.on}
		r := homeBlockRequest(fx.Request.Host, fx.Request.Input)
		r = r.WithContext(auth.WithResolved(r.Context(), c.user, nil))
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.served {
			if w.Code != 200 || up.calls != 0 {
				t.Errorf("%s: code %d proxied %d, reasons %v; want served", c.name, w.Code, up.calls, fallbackReasons(t, reg))
			}
			continue
		}
		checkHomeBlockHandedBack(t, c.name, reg, w, up, c.reason)
	}
}
