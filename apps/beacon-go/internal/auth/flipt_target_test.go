package auth

import (
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/beacon-go/internal/fliptuser"
)

// A cached session user carries its Flipt target, read as buildFliptContext reads it (the verified id,
// the four properties, the creator-program bit of onboarding), and the first doubtful property's key.
func TestSessionUserFliptTarget(t *testing.T) {
	gold := "gold"
	u, err := SessionUserFrom(4101, map[string]any{"id": int64(4101), "tier": "gold", "isModerator": true, "isEarlyAdopter": true,
		"onboarding": int64(1 | 16 | 64)})
	if err != nil {
		t.Fatal(err)
	}
	want := fliptuser.Target{ID: 4101, IsModerator: true, Tier: &gold, IsEarlyAdopter: true, InCreatorProgram: true}
	if !reflect.DeepEqual(u.FliptTarget, want) || u.FliptDoubt != "" {
		t.Fatalf("target %+v doubt %q, want %+v", u.FliptTarget, u.FliptDoubt, want)
	}
	u, err = SessionUserFrom(4102, map[string]any{"id": int64(4102), "appBuilderApproved": "true"})
	if err != nil {
		t.Fatal(err)
	}
	if u.FliptDoubt != fliptuser.KeyAppBuilderApproved || u.FliptTarget.ID != 0 {
		t.Fatalf("doubt %q target %+v, want %q and no target", u.FliptDoubt, u.FliptTarget, fliptuser.KeyAppBuilderApproved)
	}
}
