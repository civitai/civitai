package feed

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// The window a turf event can be acted on in, at its boundaries and inside: from 5 minutes before
// birthday2026's start (2026-11-01T00:00Z) to 6 minutes after its end (2026-12-01T00:00Z: the 60 s
// player cache plus the 5 minute clock margin), exclusive.
func TestTurfEventMayRun(t *testing.T) {
	at := func(s string) time.Time {
		t.Helper()
		v, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	for s, want := range map[string]bool{
		"2026-06-15T12:00:00Z":     false,
		"2026-10-31T23:54:59.999Z": false,
		"2026-10-31T23:55:00Z":     true,
		"2026-11-01T00:00:00Z":     true,
		"2026-11-17T09:30:00Z":     true,
		"2026-11-30T23:59:59.999Z": true,
		"2026-12-01T00:00:00Z":     true,
		"2026-12-01T00:01:00Z":     true,
		"2026-12-01T00:05:59.999Z": true,
		"2026-12-01T00:06:00Z":     false,
		"2027-02-03T04:05:06Z":     false,
	} {
		if got := turfEventMayRun(at(s)); got != want {
			t.Errorf("turfEventMayRun(%s) = %v, want %v", s, got, want)
		}
	}
}

// nodeRepoFile reads a file of the Node app (the repo root is four levels above this package).
func nodeRepoFile(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", filepath.FromSlash(rel))) //nolint:gosec // G304: a fixed path in this repo
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	return string(b)
}

// turfEvents is the Node registry's turf events with their dates, and the two constants the window is
// built on are still Node's: read from the source, so a new turf event, a moved date or a changed
// player cache fails here rather than serving a running event's feed without its hats. Every event in
// `events` (src/server/events/registered-events.ts) is resolved to its file; one with a `turf:` key is a turf event.
func TestTurfEventsMirrorNode(t *testing.T) {
	index := nodeRepoFile(t, "src/server/events/registered-events.ts")
	list := regexp.MustCompile(`(?m)^export const events = \[([^\]]*)\];`).FindStringSubmatch(index)
	if list == nil {
		t.Fatal("src/server/events/registered-events.ts: no `export const events = [...]`")
	}
	var names []string
	for _, n := range strings.Split(list[1], ",") {
		if n = strings.TrimSpace(n); n != "" {
			names = append(names, n)
		}
	}
	if len(names) < 2 {
		t.Fatalf("events = %v: fewer than the two registered when this was written", names)
	}
	// The constants the event files read their name and dates from.
	dates, strs := map[string]string{}, map[string]string{}
	for _, file := range []string{"src/shared/constants/birthday2026.constants.ts"} {
		src := nodeRepoFile(t, file)
		for _, m := range regexp.MustCompile(`(?m)^export const (\w+) = new Date\('([^']+)'\);`).FindAllStringSubmatch(src, -1) {
			dates[m[1]] = m[2]
		}
		for _, m := range regexp.MustCompile(`(?m)^export const (\w+) = '([^']+)';`).FindAllStringSubmatch(src, -1) {
			strs[m[1]] = m[2]
		}
	}
	date := func(event, expr string) time.Time {
		t.Helper()
		iso := ""
		if m := regexp.MustCompile(`^new Date\('([^']+)'\)$`).FindStringSubmatch(expr); m != nil {
			iso = m[1]
		} else if m := regexp.MustCompile(`^new Date\((\w+)\.getTime\(\)\)$`).FindStringSubmatch(expr); m != nil {
			iso = dates[m[1]]
		}
		v, err := time.Parse(time.RFC3339Nano, iso)
		if err != nil {
			t.Fatalf("%s: date %q not read (%v): mirror it by hand and extend this test", event, expr, err)
		}
		return v
	}
	var got []turfEventWindow
	for _, n := range names {
		imp := regexp.MustCompile(`(?m)^import \{ ` + regexp.QuoteMeta(n) + ` \} from '~/([^']+)';`).FindStringSubmatch(index)
		if imp == nil {
			t.Fatalf("%s: no import in src/server/events/registered-events.ts", n)
		}
		src := nodeRepoFile(t, "src/"+imp[1]+".ts")
		if !regexp.MustCompile(`(?m)^\s*turf\s*:`).MatchString(src) {
			continue
		}
		start := regexp.MustCompile(`(?m)^\s*startDate: (.+),$`).FindStringSubmatch(src)
		end := regexp.MustCompile(`(?m)^\s*endDate: (.+),$`).FindStringSubmatch(src)
		if start == nil || end == nil {
			t.Fatalf("%s: no startDate / endDate line", n)
		}
		// createEvent(name, …): `name` is a constant of the event's constants file.
		name := regexp.MustCompile(`(?m)^const name[^=]*= (\w+);`).FindStringSubmatch(src)
		if name == nil || strs[name[1]] == "" {
			t.Fatalf("%s: its event name is not read: mirror it by hand and extend this test", n)
		}
		got = append(got, turfEventWindow{name: strs[name[1]], start: date(n, start[1]), end: date(n, end[1])})
	}
	want := []turfEventWindow{{
		name:  "birthday2026",
		start: time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC),
		end:   time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC),
	}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Node's turf events = %+v, want %+v (update turfEvents and this pin together)", got, want)
	}
	if !reflect.DeepEqual(turfEvents, want) {
		t.Fatalf("turfEvents = %+v, want Node's %+v", turfEvents, want)
	}

	// The window's other inputs: the player cache's lifetime and isRunning's test.
	if feedSrc := nodeRepoFile(t, "src/server/events/turf/turf-feed.ts"); !strings.Contains(feedSrc, "const PLAYER_TTL_MS = 60_000;") {
		t.Error("turf-feed.ts: PLAYER_TTL_MS is no longer 60_000 (turfPlayerTTL mirrors it)")
	}
	if turfPlayerTTL != time.Minute {
		t.Errorf("turfPlayerTTL = %v, want 1m", turfPlayerTTL)
	}
	if svc := nodeRepoFile(t, "src/server/events/turf/turf.service.ts"); !strings.Contains(svc,
		"export const isRunning = (event: TurfEvent, now: Date) =>\n  event.turf.mode !== 'off' && now >= event.startDate && now < event.endDate;") {
		t.Error("turf.service.ts: isRunning changed; re-read whether a turf event can run outside [startDate, endDate)")
	}
}

// With HatTurf (and its companion HatTurfIgnored) on, a signed-in viewer's main feed carrying a Hat
// Turf key is the feed without it while no turf event can be running, and still the
// `infinite-hat-turf` fallback, before any feed call, while one can, or with HatTurf off.
func TestServeInfiniteHatTurfSignedIn(t *testing.T) {
	serve := func(m map[string]any, ports InfinitePorts, now time.Time) ([]string, string) {
		t.Helper()
		f := newInfFixture(t)
		f.deps.Now = func() time.Time { return now }
		f.deps.Ports = ports
		in, err := ParseInfiniteWith(m, ports)
		if err != nil {
			// A fallback at parse (HatTurfIgnored off) asks the feed nothing.
			if fallback.Reason(err) == "" {
				t.Fatalf("parse %v: %v", m, err)
			}
			return f.feed.queries, fallback.Reason(err)
		}
		_, err = ServeInfinite(context.Background(), f.deps, InfiniteRequest{Input: in, Viewer: &Viewer{ID: 9}, ViewerUsername: "nine"})
		if err != nil && fallback.Reason(err) == "" {
			t.Fatalf("%v: %v", m, err)
		}
		return f.feed.queries, fallback.Reason(err)
	}
	on := InfinitePorts{HatTurfIgnored: true, HatTurf: true}
	before := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)
	during := time.Date(2026, 11, 17, 9, 30, 0, 0, time.UTC)
	cached := time.Date(2026, 12, 1, 0, 3, 0, 0, time.UTC)
	after := time.Date(2026, 12, 9, 18, 0, 0, 0, time.UTC)
	base := map[string]any{"limit": num("3")}
	for _, now := range []time.Time{before, after} {
		plain, plainEnd := serve(base, on, now)
		if len(plain) != 1 || plainEnd == "infinite-hat-turf" {
			t.Fatalf("%v without hats: queries %v (%s)", now, plain, plainEnd)
		}
		for k, v := range map[string]any{"hatSort": "most", "hatTurfMine": true, "hatTurfExpired": true, "hideTurfHats": true, "hideWornHats": true} {
			m := map[string]any{k: v, "hatTeams": []any{"Pink"}, "limit": num("3")}
			if got, end := serve(m, on, now); end != plainEnd || !reflect.DeepEqual(got, plain) {
				t.Errorf("%v, %s: queries %v (%s); want %v (%s) as without it", now, k, got, end, plain, plainEnd)
			}
			if got, end := serve(m, InfinitePorts{HatTurfIgnored: true}, now); end != "infinite-hat-turf" || len(got) != 0 {
				t.Errorf("%v, %s, HatTurf off: queries %v (%s); want infinite-hat-turf before the feed", now, k, got, end)
			}
			if got, end := serve(m, InfinitePorts{HatTurf: true}, now); end != "infinite-hat-turf" || len(got) != 0 {
				t.Errorf("%v, %s, HatTurfIgnored off: queries %v (%s); want infinite-hat-turf at parse", now, k, got, end)
			}
		}
	}
	for _, now := range []time.Time{during, cached} {
		for k, v := range map[string]any{"hatSort": "fewest", "hatTurfMine": true, "hideTurfHats": true} {
			if got, end := serve(map[string]any{k: v, "limit": num("3")}, on, now); end != "infinite-hat-turf" || len(got) != 0 {
				t.Errorf("%v, %s: queries %v (%s); want infinite-hat-turf before the feed", now, k, got, end)
			}
		}
	}
}
