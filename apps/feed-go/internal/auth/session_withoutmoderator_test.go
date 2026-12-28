package auth

import "testing"

// WithoutModerator copies: the user it is given (a cache's, shared) keeps its flag and its entry.
func TestSessionUserWithoutModeratorCopies(t *testing.T) {
	raw := map[string]any{"id": 42, "username": "mod-a", "isModerator": true}
	u := &SessionUser{ID: 42, Username: "mod-a", IsModerator: true, raw: raw}
	out := u.WithoutModerator()
	if out == u || out.IsModerator || out.raw["isModerator"] != false || out.Username != "mod-a" {
		t.Fatalf("copy %+v, want a distinct user 42 with isModerator false", out)
	}
	if !u.IsModerator || raw["isModerator"] != true {
		t.Fatalf("the original changed: %+v %v", u, raw)
	}
	plain := &SessionUser{ID: 45}
	if plain.WithoutModerator() != plain {
		t.Fatal("a user who is no moderator should be returned as is")
	}
	if (*SessionUser)(nil).WithoutModerator() != nil {
		t.Fatal("nil should stay nil")
	}
}
