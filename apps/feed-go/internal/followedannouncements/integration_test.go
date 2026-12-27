//go:build integration

package followedannouncements

// announcement.getFollowedAnnouncements' statement (Serve) against a real Postgres: that pgx binds the
// instant against the timestamp(3) columns (both window bounds inclusive, as Prisma's lte/gte) and the
// color pair against the DomainColor[] column, and that each condition of the statement decides what it
// should: a follow (not a hide or a block), a row that is not profile-only, enabled, live at the
// instant, and in the domain. Ids live in 4_145_000..4_145_999.

import (
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

func TestIntegrationServe(t *testing.T) {
	pool := integtest.Postgres(t)
	now := time.Date(2026, 12, 26, 15, 0, 0, 0, time.UTC)
	integtest.Exec(t, pool, `
		DELETE FROM "UserEngagement" WHERE "userId" BETWEEN 4145000 AND 4145999;
		DELETE FROM "Announcement" WHERE id BETWEEN 4145000 AND 4145999;
		INSERT INTO "Announcement" (id, "userId", domain, "startsAt", "endsAt", disabled, "profileOnly") VALUES
		  -- author 4145201: live, every domain, open-ended
		  (4145001, 4145201, ARRAY['all']::"DomainColor"[], NULL, NULL, false, false),
		  -- author 4145202: live but profile-only
		  (4145002, 4145202, ARRAY['all']::"DomainColor"[], NULL, NULL, false, true),
		  -- author 4145203: in the window but disabled
		  (4145003, 4145203, ARRAY['all']::"DomainColor"[], '2026-12-26 14:00:00', '2026-12-26 16:00:00', true, false),
		  -- author 4145204: ended a millisecond before the instant, and starts a millisecond after it
		  (4145004, 4145204, ARRAY['all']::"DomainColor"[], '2026-12-26 10:00:00', '2026-12-26 14:59:59.999', false, false),
		  (4145005, 4145204, ARRAY['all']::"DomainColor"[], '2026-12-26 15:00:00.001', NULL, false, false),
		  -- author 4145205: ends exactly at the instant (inclusive)
		  (4145006, 4145205, ARRAY['all']::"DomainColor"[], NULL, '2026-12-26 15:00:00', false, false),
		  -- author 4145206: starts exactly at the instant (inclusive), red only
		  (4145007, 4145206, ARRAY['red']::"DomainColor"[], '2026-12-26 15:00:00', NULL, false, false),
		  -- a platform row (no author): never followed
		  (4145008, NULL, ARRAY['all']::"DomainColor"[], NULL, NULL, false, false);
		INSERT INTO "UserEngagement" ("userId", "targetUserId", type) VALUES
		  (4145101, 4145201, 'Follow'),
		  (4145102, 4145202, 'Follow'),
		  (4145103, 4145203, 'Follow'),
		  (4145104, 4145204, 'Follow'),
		  (4145105, 4145201, 'Hide'),
		  (4145106, 4145201, 'Block'),
		  (4145107, 4145205, 'Follow'),
		  (4145108, 4145206, 'Follow');
	`)
	for _, c := range []struct {
		name   string
		viewer int
		domain string
		reason string // "" = answered Empty
	}{
		{"follows a live author", 4145101, "", ReasonPresent},
		{"follows a live author, green", 4145101, "green", ReasonPresent},
		{"follows an author whose row is profile-only", 4145102, "", ""},
		{"follows an author whose row is disabled", 4145103, "", ""},
		{"follows an author with no row live at the instant", 4145104, "", ""},
		{"hides a live author", 4145105, "", ""},
		{"blocks a live author", 4145106, "", ""},
		{"follows an author whose row ends at the instant", 4145107, "", ReasonPresent},
		{"follows a red-only author, no color", 4145108, "", ReasonPresent},
		{"follows a red-only author, red", 4145108, "red", ReasonPresent},
		{"follows a red-only author, green", 4145108, "green", ""},
		{"follows a red-only author, blue", 4145108, "blue", ""},
		{"follows nobody", 4145199, "", ""},
	} {
		got, err := Serve(integtest.Ctx(t), pool, c.viewer, c.domain, now)
		if c.reason == "" {
			if err != nil || len(got) != 2 {
				t.Errorf("%s: %v, %v; want the empty answer", c.name, got, err)
			}
			continue
		}
		if fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v, %v; want %s", c.name, got, err, c.reason)
		}
	}
}
