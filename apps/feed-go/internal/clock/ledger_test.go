package clock

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// wantNowReads is every read of clock.Now outside this package, per file: the reads that decide what
// an answer holds, which FEED_GO_EVAL_NOW must reach (the package doc). The ledger fails when a read
// is added (decide it belongs here, then add it) and when one goes (a read put back on time.Now is
// exactly what eval mode cannot see). Behaviour is pinned per package by the TestEvalClockReaches*
// tests (auth, feed, hydrate, server); this pins every EXISTING clock.Now site, including the ones those
// do not drive. It cannot see a new answer-affecting time.Now() nor a SQL now() (DESIGN.md §19.7 lists
// the queries that still read the database's clock): it is an invariant guard on the known sites, not
// proof that the seam is complete.
var wantNowReads = map[string]int{
	"auth/bearer.go":                   1, // API-key expiry
	"auth/jwt.go":                      1, // session-token exp / nbf / signedAt (tokenNow; the key set's pacing stays on the wall clock)
	"feed/infinite.go":                 1, // image.getInfinite publish and schedule filters
	"feed/newcreators.go":              1, // the new-creators board's staleness
	"feed/posts.go":                    1, // the gallery's publish filters
	"feed/v1images.go":                 2, // /api/v1/images publish filter (both paths)
	"homeblock/homeblock.go":           1, // a clone's system-metadata entry staleness (fetchThroughCache's ttl)
	"hydrate/batch.go":                 1, // cache-entry staleness
	"hydrate/official.go":              1, // the official-models entry's TTL
	"hydrate/ordered.go":               1, // cache-entry staleness
	"hydrate/showcase.go":              1, // the version showcase's staleness
	"modelfeed/assoc.go":               1, // the promotions window
	"modelfeed/featured.go":            1, // the featured-models entry's staleness
	"modelfeed/personal_lead_page1.go": 2, // the personal-lead candidate list's staleness; the lead's recency weights
	"modelfeed/serve.go":               1, // model.getAll's time filters
	"remixgallery/cards.go":            1, // the hosts write-back's cachedAt (writeHosts, behind FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK)
	"server/server.go":                 1, // regionMatches: every dated region rule
	"server/commentv3.go":              1, // commentv3.getSection: the showcase window (commentv3.ShowcaseMayBeLive)
	"server/usercreator.go":            1, // user.getCreator: the showcase window (commentv3.ShowcaseMayBeLive)
	"server/activesales.go":            1, // model.getActiveSales: the instant the sale windows are read at
	"server/storylineposts.go":         1, // storyline.getForPosts: chapter 1's publication (getStorylineRootHiddenReason)
	"server/v1modelversions.go":        1, // GET /api/v1/model-versions/{id}: the etag check's X-Expires (dayjs())
	"server/sitechrome.go":             3, // system.getSiteStatus (the status dot's staleness), bug.getLatest (the published-by instant) and announcement.getDismissedAnnouncements (the live-window instant)
	"sitechrome/sitechrome.go":         2, // bug.getLatest's memo: when an answer is current, and its expiry from when the read finished
	"server/votabletags.go":            1, // tag.getVotableTags: the instant the vote cutoff is computed at
	"server/donationgoal.go":           1, // modelVersion.donationGoal: the release time and the gate's window
	"server/freestanding.go":           1, // placement.getFreeStanding: the instant the free-placement day is read at
	"server/signedinreads.go":          1, // auction.getAll: the instant the cache entry's freshness is read at
	"server/emptyreads.go":             1, // announcement.getFollowedAnnouncements: the live-window instant
	"v1models/build.go":                1, // /api/v1/models time filters
}

func TestClockNowReadsLedger(t *testing.T) {
	got := map[string]int{}
	fset := token.NewFileSet()
	files := 0
	err := filepath.WalkDir("..", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		rel, err := filepath.Rel("..", path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if strings.HasPrefix(rel, "clock/") {
			return nil
		}
		f, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return err
		}
		files++
		ast.Inspect(f, func(n ast.Node) bool {
			sel, ok := n.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "Now" {
				return true
			}
			if id, ok := sel.X.(*ast.Ident); ok && id.Name == "clock" {
				got[rel]++
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// Positive control on the walk itself: an empty map must not pass because nothing was read.
	if files < 50 {
		t.Fatalf("walked %d files: not the internal tree", files)
	}
	if !reflect.DeepEqual(got, wantNowReads) {
		t.Fatalf("clock.Now reads = %v\nwant %v", got, wantNowReads)
	}
}
