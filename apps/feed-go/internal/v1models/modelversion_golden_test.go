package v1models

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// GET /api/v1/model-versions/[id] for every caller x version visibility state (DESIGN.md §37.5),
// held to testdata/golden/v1-model-versions/visibility.json. Each case's `expect` is the REAL Node
// handler's answer: src/tests/api/v1/model-versions/private-visibility.test.ts ran
// src/pages/api/v1/model-versions/[id].ts over the same file and required it, until that handler was
// deleted (DESIGN.md §20.8). The file is now a frozen record of Node's answers. Never derived from this
// port: when a case fails here, the port is wrong.

type visibilityFixture struct {
	Owner int `json:"owner"`
	Users map[string]struct {
		ID          int  `json:"id"`
		IsModerator bool `json:"isModerator"`
	} `json:"users"`
	Callers map[string]struct {
		Kind string  `json:"kind"`
		User *string `json:"user"`
	} `json:"callers"`
	Versions map[string]struct {
		Published         bool   `json:"published"`
		Poi               bool   `json:"poi"`
		Availability      string `json:"availability"`
		ModelAvailability string `json:"modelAvailability"`
	} `json:"versions"`
	Cases []struct {
		Name    string `json:"name"`
		Caller  string `json:"caller"`
		Version string `json:"version"`
		Expect  struct {
			Status   int             `json:"status"`
			Filtered bool            `json:"filtered"`
			NoStore  bool            `json:"noStore"`
			Body     json.RawMessage `json:"body"`
		} `json:"expect"`
	} `json:"cases"`
}

func loadVisibility(t *testing.T) *visibilityFixture {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "testdata", "golden", "v1-model-versions", "visibility.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f visibilityFixture
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	return &f
}

// callerViewer is the VersionViewer the route hands the port for a fixture caller
// (server.v1ModelVersionsCaller, held to the credential forms in the server package): the resolved
// user on a session or a full-scope personal key, nil for every other credential and for none.
func (f *visibilityFixture) callerViewer(t *testing.T, name string) *VersionViewer {
	t.Helper()
	c, ok := f.Callers[name]
	if !ok {
		t.Fatalf("unknown caller %q", name)
	}
	switch c.Kind {
	case "session", "full-key", "token-full-key":
		u := f.Users[*c.User]
		return &VersionViewer{ID: u.ID, Moderator: u.IsModerator}
	case "anonymous", "scoped-key", "oauth-token":
		return nil
	}
	t.Fatalf("caller %q: unknown kind %q", name, c.Kind)
	return nil
}

func TestServeModelVersionVisibilityGolden(t *testing.T) {
	f := loadVisibility(t)
	// Positive control: the fixture holds every outcome the port can give, so a port that answers
	// one way for everyone cannot pass.
	seen := map[[3]any]bool{}
	for _, c := range f.Cases {
		seen[[3]any{c.Expect.Status, c.Expect.Filtered, c.Expect.NoStore}] = true
	}
	if len(f.Cases) != 72 || len(seen) != 5 {
		t.Fatalf("fixture: %d cases, %d outcomes; want 72 and 5", len(f.Cases), len(seen))
	}
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			v := f.Versions[c.Version]
			w := newVersionWorld()
			w.unpublished = !v.Published
			w.row["availability"] = v.Availability
			m := w.row["model"].(string)
			m = strings.Replace(m, `"poi" : false`, `"poi" : `+map[bool]string{true: "true", false: "false"}[v.Poi], 1)
			m = strings.Replace(m, `"availability" : "Public"`, `"availability" : "`+v.ModelAvailability+`"`, 1)
			m = strings.Replace(m, `"userId" : 1001`, `"userId" : `+itoaTest(f.Owner), 1)
			w.row["model"] = m
			ans, body, err := serveVersion(t, w, VersionRequest{RedHost: true, DecideViewer: true, Viewer: f.callerViewer(t, c.Caller)})
			if err != nil {
				t.Fatalf("handed back %v (%s); Node answers %d", err, reason(err), c.Expect.Status)
			}
			status := 200
			if ans.NotFound {
				status = 404
			}
			if status != c.Expect.Status || ans.NoStore != c.Expect.NoStore {
				t.Fatalf("status %d noStore %v, want %d %v (body %s)", status, ans.NoStore, c.Expect.Status, c.Expect.NoStore, body)
			}
			if c.Expect.Body != nil {
				var want bytes.Buffer
				if err := json.Compact(&want, c.Expect.Body); err != nil {
					t.Fatal(err)
				}
				if body != want.String() {
					t.Errorf("body %s, want %s", body, want.String())
				}
			}
			if len(w.versionSQL) != 1 {
				t.Fatalf("%d version statements, want 1", len(w.versionSQL))
			}
			if filtered := strings.Contains(w.versionSQL[0], `mv.status = 'Published'`); filtered != c.Expect.Filtered {
				t.Errorf("Published filter %v, want %v", filtered, c.Expect.Filtered)
			}
		})
	}
}

func itoaTest(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

// Without DecideViewer (FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL off) a restricted version is still
// handed back whatever the viewer, and the statement is always the Published one: the switch's off
// state is today's behaviour. Invariant guard (green on the base too, where the field did not exist).
func TestServeModelVersionViewerIgnoredWhenUndecided(t *testing.T) {
	mod := &VersionViewer{ID: 1, Moderator: true}
	w := newVersionWorld()
	w.row["availability"] = "Private"
	if _, _, err := serveVersion(t, w, VersionRequest{RedHost: true, Viewer: mod}); reason(err) != "v1-model-versions-restricted" {
		t.Fatalf("reason %q, want v1-model-versions-restricted", reason(err))
	}
	w = newVersionWorld()
	w.unpublished = true
	ans, _, err := serveVersion(t, w, VersionRequest{RedHost: true, Viewer: mod})
	if err != nil || !ans.NotFound || !strings.Contains(w.versionSQL[0], `mv.status = 'Published'`) {
		t.Fatalf("unpublished, undecided: %+v %v", ans, err)
	}
}

// canViewOwnerOnly needs a positive integer viewer id equal to the owner's: a viewer with id 0 does not
// own a model whose owner is unknown (userId null), nor one owned by user 0.
func TestServeModelVersionOwnerNeedsAPositiveID(t *testing.T) {
	for _, owner := range []string{"null", "0"} {
		w := newVersionWorld()
		w.row["availability"] = "Private"
		w.row["model"] = strings.Replace(w.row["model"].(string), `"userId" : 1001`, `"userId" : `+owner, 1)
		ans, _, err := serveVersion(t, w, VersionRequest{RedHost: true, DecideViewer: true, Viewer: &VersionViewer{ID: 0}})
		if err != nil || !ans.NotFound {
			t.Fatalf("owner %s, viewer 0: %+v %v, want the 404", owner, ans, err)
		}
	}
}

// The moderator statement is the Published one minus exactly its status term (Prisma.empty).
func TestModelVersionModeratorStatement(t *testing.T) {
	if strings.Contains(sqlModelVersionModerator, "'Published'") || sqlModelVersionModerator == sqlModelVersion {
		t.Fatal("the moderator statement still filters Published")
	}
	if strings.Replace(sqlModelVersion, sqlPublishedFilter, "", 1) != sqlModelVersionModerator ||
		!strings.Contains(sqlModelVersionModerator, "WHERE mv.id = $1\n        AND (mv.\"nsfwLevel\" & $2) != 0") {
		t.Fatalf("moderator statement:\n%s", sqlModelVersionModerator)
	}
}
