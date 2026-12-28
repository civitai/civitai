package server

import (
	"context"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/activesales"
	"github.com/civitai/civitai/apps/feed-go/internal/auctions"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/checknotifications"
	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/donationgoal"
	"github.com/civitai/civitai/apps/feed-go/internal/engagedmodels"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/generationdata"
	"github.com/civitai/civitai/apps/feed-go/internal/homeblock"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/placementspace"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/resourceselect"
	"github.com/civitai/civitai/apps/feed-go/internal/sitechrome"
	"github.com/civitai/civitai/apps/feed-go/internal/stickercosmetics"
	"github.com/civitai/civitai/apps/feed-go/internal/stickerplacements"
	"github.com/civitai/civitai/apps/feed-go/internal/storylineposts"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/usercreator"
	"github.com/civitai/civitai/apps/feed-go/internal/votabletags"
)

// FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED (Server.TRPCHandBackNestedUndefined) on every route that reads
// a tRPC input. An input whose nested superjson `undefined` annotation lies over a value that is not
// null (`<key>.1` over 2): off (the default), the route reads it as it reads the same input without the
// annotation (its control's answer); on, it is the `input-envelope` hand-back, with
// FEED_GO_TRPC_ANSWER_MALFORMED on too (the app does not certainly refuse it, so it is never answered
// here). The safe detail is the branch, `annotation`, on the routes that read the refusal with
// envelopeFallback, and fallback.Wrap's class, `other`, on the three that wrap it.
func TestNestedUndefinedSwitchOnEveryTRPCRoute(t *testing.T) {
	ctx := context.Background()
	routes := []struct {
		procedure string
		prepare   func(*Server, *http.Request) error
		// key is the input key holding [1, 2]: one the route reads, or (where the route's parser stops
		// on any key outside its schema) one it does not.
		key string
		// controlReason is the reason prepare answers the control with ("": none).
		controlReason string
		// onDetail is the hand-back's safe detail with the switch on.
		onDetail string
	}{
		{Procedure, func(s *Server, r *http.Request) error { _, _, err := s.prepareViewer(ctx, r); return err },
			"excludedTagIds", "verified-bot", "annotation"},
		{ProcedureInfinite, func(s *Server, r *http.Request) error { _, _, _, err := s.prepareInfiniteViewer(ctx, r); return err },
			"excludedTagIds", "", "annotation"},
		{ProcedureModelGetAll, func(s *Server, r *http.Request) error { _, _, err := s.prepareModelGetAllViewer(ctx, r); return err },
			"excludedTagIds", "verified-bot", "annotation"},
		{ProcedureHomeBlock, func(s *Server, r *http.Request) error { _, err := s.computeHomeBlock(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureResourceSelect, func(s *Server, r *http.Request) error { _, err := s.computeResourceSelect(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureAssociated, func(s *Server, r *http.Request) error { _, _, err := s.prepareAssociated(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureRemixCards, func(s *Server, r *http.Request) error { _, err := s.computeRemixCards(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureCommentSection, func(s *Server, r *http.Request) error { _, err := s.computeCommentSection(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureRemixVisibility, func(s *Server, r *http.Request) error { _, err := s.computeRemixVisibility(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureUserCreator, func(s *Server, r *http.Request) error { _, err := s.computeUserCreator(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureActiveSales, func(s *Server, r *http.Request) error { _, err := s.computeActiveSales(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureStorylinePosts, func(s *Server, r *http.Request) error { _, err := s.computeStorylinePosts(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureStickerPlacements, func(s *Server, r *http.Request) error { _, err := s.computeStickerPlacements(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureVotableTags, func(s *Server, r *http.Request) error { _, err := s.computeVotableTags(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureEngagedModels, func(s *Server, r *http.Request) error { _, err := s.computeEngagedModels(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureDonationGoal, func(s *Server, r *http.Request) error { _, err := s.computeDonationGoal(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedurePlacementSpace, func(s *Server, r *http.Request) error { _, err := s.computePlacementSpace(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		// No input schema: any key is read past, to the request's next gate.
		{ProcedureCheckNotifications, func(s *Server, r *http.Request) error { _, err := s.computeCheckNotifications(ctx, r); return err },
			"x", "verified-bot", "other"},
		{ProcedureGenerationData, func(s *Server, r *http.Request) error { _, err := s.computeGenerationData(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		// No input schema either: any key is read past, to the request's next gate.
		{ProcedureLiveNow, func(s *Server, r *http.Request) error { _, err := s.computeLiveNow(ctx, r); return err },
			"x", "verified-bot", "other"},
		{ProcedureSiteStatus, func(s *Server, r *http.Request) error { _, err := s.computeSiteStatus(ctx, r); return err },
			"x", "verified-bot", "other"},
		// A key outside its schema is stripped, as zod strips it.
		{ProcedureBugLatest, func(s *Server, r *http.Request) error { _, err := s.computeBugLatest(ctx, r); return err },
			"x", "verified-bot", "other"},
		{ProcedureStickerCosmetics, func(s *Server, r *http.Request) error { _, err := s.computeStickerCosmetics(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		// No input schema: any key is read past, to the request's next gate.
		{ProcedureChatUnreadCount, func(s *Server, r *http.Request) error { _, err := s.computeChatUnreadCount(ctx, r); return err },
			"x", "verified-bot", "other"},
		// A key outside its schema is stripped, as zod strips it.
		{ProcedureDismissedAnnouncements, func(s *Server, r *http.Request) error { _, err := s.computeDismissedAnnouncements(ctx, r); return err },
			"x", "verified-bot", "other"},
		{ProcedureFreeStanding, func(s *Server, r *http.Request) error { _, err := s.computeFreeStanding(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureSearchHydration, func(s *Server, r *http.Request) error { _, err := s.computeSearchHydration(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureEntityCollaborators, func(s *Server, r *http.Request) error { _, err := s.computeEntityCollaborators(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		// No input schema: any key is read past, to the request's next gate.
		{ProcedureAuctions, func(s *Server, r *http.Request) error { _, err := s.computeAuctions(ctx, r); return err },
			"x", "verified-bot", "other"},
		{ProcedureFollowedAnnouncements, func(s *Server, r *http.Request) error { _, err := s.computeFollowedAnnouncements(ctx, r); return err },
			"x", "input-unknown-key", "other"},
		{ProcedureContestDetails, func(s *Server, r *http.Request) error { _, err := s.computeContestDetails(ctx, r); return err },
			"x", "input-unknown-key", "other"},
	}
	request := func(procedure, input string) *http.Request {
		r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/trpc/"+procedure+"?input="+url.QueryEscape(input), nil)
		r.Header.Set(verifiedBotHeader, "googlebot")
		r.Header.Set("Origin", "https://site.example")
		return r
	}
	server := func(on bool) *Server {
		return &Server{
			Resolver: &auth.Resolver{}, Infinite: &feed.InfiniteDeps{}, Models: &modelfeed.Deps{},
			HomeBlock: &homeblock.Deps{}, ResourceSelect: &resourceselect.Deps{}, Associated: &modelfeed.AssocDeps{},
			RemixGallery: &remixgallery.Deps{Primary: &testkit.DB{}}, CommentSection: &commentv3.Deps{},
			UserCreator:       &usercreator.Deps{Cache: testkit.NewRedis()},
			ActiveSales:       &activesales.Deps{Cache: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: &testkit.DB{}},
			StorylinePosts:    &storylineposts.Deps{Replica: &testkit.DB{}},
			StickerPlacements: &stickerplacements.Deps{Cache: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: &testkit.DB{}},
			VotableTags:       &votabletags.Deps{Cache: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: &testkit.DB{}, Prefs: &modelfeed.PackedHiddenPrefs{Redis: testkit.NewRedis()}},
			EngagedModels:     &engagedmodels.Deps{Replica: &testkit.DB{}},
			DonationGoal:      &donationgoal.Deps{Cache: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: &testkit.DB{}},
			PlacementSpace:    &placementspace.Deps{Primary: &testkit.DB{}, Replica: &testkit.DB{}},
			AllowedOrigins:    allowed, TRPCAnswerMalformed: true, TRPCHandBackNestedUndefined: on,
			CheckNotifications:    &checknotifications.Deps{Notifications: unusedCountClient(), Replica: &testkit.DB{}},
			GenerationDataRoute:   &generationdata.Deps{Cache: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: &testkit.DB{}, Prefs: &modelfeed.PackedHiddenPrefs{Redis: testkit.NewRedis()}},
			SiteChrome:            &sitechrome.Deps{Redis: testkit.NewRedis()},
			BugLatest:             &sitechrome.BugDeps{Replica: &testkit.DB{}, ReadTimeout: DefaultRequestBudget},
			StickerCosmetics:      &stickercosmetics.Deps{Cache: &hydrate.PackedReader{Redis: testkit.NewRedis()}},
			ViewerChrome:          &testkit.DB{},
			FreeStanding:          &testkit.DB{},
			SearchHydration:       &hydrate.Sources{Packed: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: &testkit.DB{}},
			EntityCollaborators:   &testkit.DB{},
			Auctions:              &auctions.Deps{Redis: testkit.NewRedis()},
			FollowedAnnouncements: &testkit.DB{},
			ContestDetails:        &testkit.DB{},
		}
	}
	for _, rt := range routes {
		control := `{"json":{"` + rt.key + `":[1,2]}}`
		nested := `{"json":{"` + rt.key + `":[1,2]},"meta":{"values":{"` + rt.key + `.1":["undefined"]}}}`
		// The control, either way: the route's own next step.
		for _, on := range []bool{false, true} {
			err := rt.prepare(server(on), request(rt.procedure, control))
			if got := fallback.Reason(err); got != rt.controlReason || (rt.controlReason == "" && err != nil) {
				t.Errorf("%s control, switch %v: %q (%v), want %q", rt.procedure, on, got, err, rt.controlReason)
			}
		}
		// Off: read as the control is.
		err := rt.prepare(server(false), request(rt.procedure, nested))
		if got := fallback.Reason(err); got != rt.controlReason || (rt.controlReason == "" && err != nil) {
			t.Errorf("%s off: %q (%v), want the control's %q", rt.procedure, got, err, rt.controlReason)
		}
		// On: the input-envelope hand-back, never a fixed answer.
		err = rt.prepare(server(true), request(rt.procedure, nested))
		if fallback.Reason(err) != "input-envelope" || fallback.SafeDetail(err) != rt.onDetail {
			t.Errorf("%s on: %q / %q (%v), want input-envelope / %q", rt.procedure, fallback.Reason(err), fallback.SafeDetail(err), err, rt.onDetail)
		}
		if _, answered := nodeanswer.From(err); answered {
			t.Errorf("%s on: marked with a fixed answer, want the plain hand-back", rt.procedure)
		}
	}
}

// parseTRPCInput passes the server's switch to trpc.ParseInput.
func TestParseTRPCInputCarriesTheSwitch(t *testing.T) {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/x?input="+
		url.QueryEscape(`{"json":{"a":{"b":5}},"meta":{"values":{"a.b":["undefined"]}}}`), nil)
	if m, err := (&Server{}).parseTRPCInput(r); err != nil || m == nil {
		t.Errorf("off: %v, %v; want the input read", m, err)
	}
	if _, err := (&Server{TRPCHandBackNestedUndefined: true}).parseTRPCInput(r); err == nil {
		t.Error("on: read, want refused")
	}
}

// The seam the switch rides on: outside tests, trpc.ParseInput and trpc.DecodeEnvelope are called only
// by parseTRPCInput (one call, in server.go), so no route reads a tRPC input without the switch; and
// parseTRPCInput's callers are this ledger. A new caller of either side (or one gone) fails here: add it
// to TestNestedUndefinedSwitchOnEveryTRPCRoute, then to the ledger.
func TestTRPCInputReadersLedger(t *testing.T) {
	root := filepath.Join("..", "..") // the feed-go module
	direct := regexp.MustCompile(`trpc\.(ParseInput|DecodeEnvelope)\(`)
	via := regexp.MustCompile(`\.parseTRPCInput\(`)
	directs, vias := map[string]int{}, map[string]int{}
	files := 0
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() && (d.Name() == "testdata" || d.Name() == "vendor") {
			return filepath.SkipDir
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		b, err := os.ReadFile(path) //nolint:gosec // G304: a Go source file of this module, from WalkDir
		if err != nil {
			return err
		}
		files++
		rel, _ := filepath.Rel(root, path)
		rel = filepath.ToSlash(rel)
		if n := len(direct.FindAll(b, -1)); n > 0 {
			directs[rel] = n
		}
		if n := len(via.FindAll(b, -1)); n > 0 {
			vias[rel] = n
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// Positive control: the walk saw the module (this package alone has dozens of files).
	if files < 50 {
		t.Fatalf("walked %d Go files under %s, want the module", files, root)
	}
	if want := map[string]int{"internal/server/server.go": 1}; !reflect.DeepEqual(directs, want) {
		t.Errorf("trpc.ParseInput / DecodeEnvelope callers outside tests: %v, want %v (parseTRPCInput only)", directs, want)
	}
	want := map[string]int{
		"internal/server/server.go":             3, // prepareViewer, prepareInfiniteViewer, prepareModelGetAllViewer
		"internal/server/homeblock.go":          1,
		"internal/server/resourceselect.go":     1,
		"internal/server/remixgallery.go":       1,
		"internal/server/remixvisibility.go":    1,
		"internal/server/commentv3.go":          1,
		"internal/server/usercreator.go":        1,
		"internal/server/activesales.go":        1,
		"internal/server/storylineposts.go":     1,
		"internal/server/stickerplacements.go":  1,
		"internal/server/votabletags.go":        1,
		"internal/server/engagedmodels.go":      1,
		"internal/server/donationgoal.go":       1,
		"internal/server/emptyreads.go":         2, // announcement.getFollowedAnnouncements, image.getContestCollectionDetails
		"internal/server/placementspace.go":     1,
		"internal/server/associated.go":         1,
		"internal/server/empty_hydrate.go":      1, // requestFilterKeys (the empty-hydrate note's keys)
		"internal/server/checknotifications.go": 1,
		"internal/server/generationdata.go":     1,
		"internal/server/freestanding.go":       1,
		"internal/server/searchhydration.go":    1,
		"internal/server/signedinreads.go":      2, // entityCollaborator.get, auction.getAll
		"internal/server/sitechrome.go":         2, // siteChromeGates (system.getLiveNow, system.getSiteStatus, bug.getLatest), viewerChromeGates (chat.getUnreadCount, announcement.getDismissedAnnouncements)
		"internal/server/stickercosmetics.go":   1,
	}
	if !reflect.DeepEqual(vias, want) {
		t.Errorf("parseTRPCInput callers: %v, want %v", vias, want)
	}
}
