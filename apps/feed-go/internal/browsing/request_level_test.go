package browsing

import "testing"

// RequestLevel is getServerBrowsingLevel (src/server/utils/browsing-level.ts). The first four rows
// are model.router.getall-browsing-level.test.ts's expectations (saved level 13 = PG|R|X, a value
// equal to no flag constant); the rest pin the selectable-level hold and the showNsfw/saved gate.
func TestRequestLevel(t *testing.T) {
	for _, c := range []struct {
		name                  string
		signedIn, mod         bool
		saved                 int
		showNsfw, canViewNsfw bool
		want                  int
	}{
		{"saved level where mature content is allowed", true, false, 13, true, true, 13},
		{"mature content off", true, false, 13, false, true, 1},
		{"SFW domain", true, false, 13, true, false, 3},
		{"signed out", false, false, 0, false, true, 1},
		{"signed out, SFW domain", false, false, 0, false, false, 1},
		{"no saved level", true, false, 0, true, true, 1},
		{"Blocked dropped for a non-moderator", true, false, 1 | 32, true, true, 1},
		{"Blocked kept for a moderator", true, true, 1 | 32, true, true, 33},
		{"only Blocked, non-moderator: nothing selectable, so PG", true, false, 32, true, true, 1},
		{"only Blocked, moderator", true, true, 32, true, true, 32},
		{"moderator, SFW domain", true, true, 13, true, false, 3},
	} {
		if got := RequestLevel(c.signedIn, c.mod, c.saved, c.showNsfw, c.canViewNsfw); got != c.want {
			t.Errorf("%s: %d, want %d", c.name, got, c.want)
		}
	}
}
