package auth

import (
	"context"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// FEED_GO_SESSION_ROLL_HANDBACK: a resolved session whose token Node would roll (maybeRollHubCookie,
// src/server/auth/session-client.ts) is handed to Node as `session-roll-due`; everything else resolves
// as before.
func TestResolveHandsASessionDueForRollingToNode(t *testing.T) {
	const day = 24 * time.Hour
	type tc struct {
		name   string
		on     bool
		after  time.Duration
		mode   func(string) string // nil: unset
		cookie string              // the cookie name the token is sent under
		mut    func(now time.Time) func(map[string]any)
		noIss  bool // clear the verifier's issuer after signing (no hub origin)
		due    bool
	}
	iatAgo := func(d time.Duration) func(time.Time) func(map[string]any) {
		return func(now time.Time) func(map[string]any) {
			return func(m map[string]any) { m["iat"] = now.Add(-d).Unix() }
		}
	}
	shared := func(string) string { return "shared" }
	hostMode := func(string) string { return "host" }
	cases := []tc{
		{name: "off: an old token resolves", on: false, after: day, cookie: "__Secure-civ-token", mut: iatAgo(25 * time.Hour)},
		{name: "on: a fresh token resolves", on: true, after: day, cookie: "__Secure-civ-token", mut: iatAgo(23 * time.Hour)},
		{name: "on: a token past the update age is due", on: true, after: day, cookie: "__Secure-civ-token", mut: iatAgo(25 * time.Hour), due: true},
		{name: "on: exactly the update age is due (Node rolls unless age < UPDATE_AGE)", on: true, after: day, cookie: "__Secure-civ-token", mut: iatAgo(day), due: true},
		{name: "on: a short update age makes a 2h token due", on: true, after: time.Hour, cookie: "__Secure-civ-token", mut: iatAgo(2 * time.Hour), due: true},
		{name: "on: no iat is never due", on: true, after: day, cookie: "__Secure-civ-token", mut: func(time.Time) func(map[string]any) {
			return func(m map[string]any) { delete(m, "iat") }
		}},
		{name: "on: iat 0 is never due", on: true, after: day, cookie: "__Secure-civ-token", mut: func(time.Time) func(map[string]any) {
			return func(m map[string]any) { m["iat"] = 0 }
		}},
		{name: "on: a negative update age makes every session due", on: true, after: -time.Second, cookie: "__Secure-civ-token", mut: iatAgo(0), due: true},
		{name: "on: zero update age (unset) is off", on: true, after: 0, cookie: "__Secure-civ-token", mut: iatAgo(25 * time.Hour)},
		{name: "on: host-only slot rolls in host mode", on: true, after: day, mode: hostMode, cookie: "__Host-civ-token", mut: iatAgo(25 * time.Hour), due: true},
		{name: "on: shared slot does not roll in host mode", on: true, after: day, mode: hostMode, cookie: "__Secure-civ-token", mut: iatAgo(25 * time.Hour)},
		{name: "on: shared slot rolls in shared mode", on: true, after: day, mode: shared, cookie: "__Secure-civ-token", mut: iatAgo(25 * time.Hour), due: true},
		{name: "on: no hub origin, Node never rolls", on: true, after: day, cookie: "__Secure-civ-token", mut: iatAgo(25 * time.Hour), noIss: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newResolveFixture(t)
			f.session(t, 42, map[string]any{"id": 42, "username": "viewer-a"})
			f.r.RollHandback, f.r.RollAfter, f.r.CookieMode = c.on, c.after, c.mode
			tok := f.token(t, c.mut(f.now))
			if c.noIss {
				// The token still verifies (Verify skips the issuer check when it is empty), but with no
				// hub origin Node has nowhere to mint a fresh token.
				f.r.Verifier.Issuer = ""
			}
			u, err := f.r.Resolve(context.Background(), request(map[string]string{"Cookie": c.cookie + "=" + tok}, "/x"))
			if c.due {
				if u != nil || fallback.Reason(err) != "session-roll-due" {
					t.Fatalf("got %+v, %v; want the session-roll-due fallback", u, err)
				}
				return
			}
			if err != nil || u == nil || u.ID != 42 {
				t.Fatalf("got %+v, %v; want viewer 42", u, err)
			}
		})
	}
}

// A request that is signed out anyway (a revoked token) stays signed out: Node rolls only a session
// getHubSession resolved.
func TestResolveRollHandbackKeepsARevokedTokenSignedOut(t *testing.T) {
	f := newResolveFixture(t)
	f.session(t, 42, map[string]any{"id": 42, "username": "viewer-a"})
	f.r.RollHandback, f.r.RollAfter = true, time.Hour
	f.sys.SetHash("session:token-state", map[string]string{"tok-old": "invalid"})
	tok := f.token(t, func(m map[string]any) { m["jti"] = "tok-old"; m["iat"] = f.now.Add(-48 * time.Hour).Unix() })
	u, err := f.r.Resolve(context.Background(), request(map[string]string{"Cookie": "__Secure-civ-token=" + tok}, "/x"))
	if u != nil || err != nil {
		t.Fatalf("revoked old token: got %+v, %v; want signed out with no fallback", u, err)
	}
}
