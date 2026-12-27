//go:build integration

package sitechrome

// LatestBugSQL against a real Postgres: every predicate getLatestBugUpdate's findFirst carries
// (disabled, published at or before now, unresolved, the domain overlap with `all` always included), the
// newest updatedAt winning, the enum-array cast of the domain list, and the timestamp(3) scan in UTC
// milliseconds. Ids live in 4_139_000..4_139_999; the statement reads the whole table, so the test
// deletes every other row first (no other test writes "Bug").

import (
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

func TestIntegrationLatestBug(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Bug";
		INSERT INTO "Bug" (id, "publishedAt", "resolvedAt", "updatedAt", disabled, domain) VALUES
		  (4139001, '2026-12-01 00:00:00', NULL, '2026-12-20 10:00:00.123', false, ARRAY['all']::"DomainColor"[]),
		  (4139002, '2026-12-01 00:00:00', NULL, '2026-12-22 10:00:00.000', false, ARRAY['red']::"DomainColor"[]),
		  (4139003, '2026-12-01 00:00:00', NULL, '2026-12-23 14:00:00.000', true,  ARRAY['all']::"DomainColor"[]),
		  (4139004, '2026-12-01 00:00:00', '2026-12-02 00:00:00', '2026-12-23 14:30:00.000', false, ARRAY['all']::"DomainColor"[]),
		  (4139005, NULL,                  NULL, '2026-12-23 14:40:00.000', false, ARRAY['all']::"DomainColor"[]),
		  (4139006, '2026-12-24 00:00:00', NULL, '2026-12-23 14:50:00.000', false, ARRAY['all']::"DomainColor"[]),
		  (4139007, '2026-12-01 00:00:00', NULL, '2026-12-21 08:00:00.000', false, ARRAY['blue','green']::"DomainColor"[]);
	`)
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	ctx := integtest.Ctx(t)
	ms := func(s string) int64 {
		at, err := time.Parse("2006-01-02 15:04:05.000", s)
		if err != nil {
			t.Fatal(err)
		}
		return at.UnixMilli()
	}
	for _, c := range []struct {
		domain string
		want   int64
	}{
		{"", ms("2026-12-20 10:00:00.123")},    // `all` only: 4139001
		{"red", ms("2026-12-22 10:00:00.000")}, // 4139002 beats 4139001
		{"green", ms("2026-12-21 08:00:00.000")},
		{"blue", ms("2026-12-21 08:00:00.000")},
	} {
		got, err := LatestBug(ctx, &BugDeps{Replica: pool, ReadTimeout: time.Minute}, c.domain, now)
		if err != nil {
			t.Fatal(err)
		}
		if got != c.want {
			t.Errorf("domain %q: %d, want %d", c.domain, got, c.want)
		}
	}
	integtest.Exec(t, pool, `DELETE FROM "Bug"`)
	if got, err := LatestBug(ctx, &BugDeps{Replica: pool, ReadTimeout: time.Minute}, "", now); err != nil || got != 0 {
		t.Errorf("no bugs: %d, %v; want 0", got, err)
	}
}
