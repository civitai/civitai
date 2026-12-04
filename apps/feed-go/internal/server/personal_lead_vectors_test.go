package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
)

// feed-go reads the targeting properties off its own SessionUser (auth.SessionUserFrom), not through
// fliptuser.TargetFromSession, so this pins that path to the same Node vectors beacon-go's is pinned
// to (fliptuser/vectors.json, written by the real buildFliptContext): every canonical signed-in vector,
// read the way a cached session is read here, gives Node's entity id and context exactly. The count
// is pinned so a vector file that lost its cases cannot pass. (Non-canonical vectors, a boolean
// property holding a string or a number, are beacon-go's doubts; feed-go reads those as false.)
func TestPersonalHotLeadTargetNodeVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "fliptuser", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Cases []struct {
			Name         string            `json:"name"`
			User         map[string]any    `json:"user"`
			DeploymentID *string           `json:"deploymentId"`
			Canonical    bool              `json:"canonical"`
			EntityID     *string           `json:"entityId"`
			Context      map[string]string `json:"context"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, c := range v.Cases {
		if c.User == nil || !c.Canonical {
			continue
		}
		n++
		id := int(c.User["id"].(float64))
		u, err := auth.SessionUserFrom(id, c.User)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		dep := ""
		if c.DeploymentID != nil {
			dep = *c.DeploymentID
		}
		if c.EntityID == nil || strconv.Itoa(u.ID) != *c.EntityID {
			t.Errorf("%s: entity id %d, want Node's %v", c.Name, u.ID, c.EntityID)
		}
		if got := fliptuser.UserContext(personalHotLeadTarget(u), dep); !reflect.DeepEqual(got, c.Context) {
			t.Errorf("%s: %v, want Node's %v", c.Name, got, c.Context)
		}
	}
	if n != 26 {
		t.Fatalf("%d canonical signed-in vectors, want 26", n)
	}
}
