package server

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
)

// The gate with FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR on: a flagged viewer's later page passes and
// is marked for the lead exclusion; their page 1 still falls back unmarked; an unflagged viewer's later
// page passes unmarked; an unreadable flag still falls back. With the switch off, the flagged later page
// falls back, as before the port.
func TestPersonalHotLeadCursorGate(t *testing.T) {
	for _, c := range []struct {
		name   string
		on     bool // the switch
		flag   *stubUserFlag
		input  string
		reason string
		marked bool
	}{
		{"flagged, page 2", true, &stubUserFlag{on: true}, leadHotPage2, "", true},
		{"flagged, page 1", true, &stubUserFlag{on: true}, leadHotPage1, ReasonPersonalHotLead, false},
		{"unflagged, page 2", true, &stubUserFlag{}, leadHotPage2, "", false},
		{"unknown, page 2", true, &stubUserFlag{err: errors.New("flipt: http 503")}, leadHotPage2, ReasonPersonalHotLeadUnknown, false},
		{"switch off, flagged, page 2", false, &stubUserFlag{on: true}, leadHotPage2, ReasonPersonalHotLead, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := &Server{Models: &modelfeed.Deps{}, PersonalHotLead: c.flag, ServePersonalLeadCursor: c.on}
			ctx, r := leadRequest(t, c.input, leadViewer())
			req, user, err := s.prepareModelGetAllViewer(ctx, r)
			if err != nil {
				t.Fatal(err)
			}
			err = s.personalHotLead(ctx, &req, user)
			if got := fallback.Reason(err); got != c.reason || (c.reason == "" && err != nil) {
				t.Fatalf("gate %v (reason %q), want reason %q", err, got, c.reason)
			}
			if req.PersonalLeadCursor != c.marked {
				t.Fatalf("PersonalLeadCursor %v, want %v", req.PersonalLeadCursor, c.marked)
			}
			if n := len(c.flag.asked()); n != 1 {
				t.Fatalf("flag asked %d times, want 1", n)
			}
		})
	}
}

// End to end over the golden signed-in Hot page 2 (viewer 1003, level 31, official pin 5004, 5009,
// 5098), the flag on and the switch on: computeModelGetAll serves it through the lead cache read.
//   - No cached lead: Node's later page excludes nothing more (getPersonalLeadModelIds answers `[]`),
//     so the page Node recorded with the flag off is the answer, byte for byte.
//   - A cached lead [5050, 5004]: the page query binds the lead first, then the official ids, 5004 once
//     (the fixture's recorded exclusion is replaced by that list; the golden database refuses any other).
func TestPersonalHotLeadCursorGolden(t *testing.T) {
	const key = "packed:caches:personal-hot-lead:1003:31"
	for _, c := range []struct {
		name    string
		lead    []any
		exclude []int
	}{
		{"no cached lead", nil, []int{5004, 5009, 5098}},
		{"cached lead", []any{5050, 5004}, []int{5050, 5004, 5009, 5098}},
	} {
		t.Run(c.name, func(t *testing.T) {
			fx := goldenLoad(t, filepath.Join(goldenDir, "model-getall", "hot-official-pin-page2.json"))
			if got := fx.DB.ModelPages[0].ExcludeModelIDs; !reflect.DeepEqual(got, []int{5004, 5009, 5098}) {
				t.Fatalf("fixture's recorded exclusion %v moved; this test's lists assume [5004 5009 5098]", got)
			}
			fx.DB.ModelPages[0].ExcludeModelIDs = c.exclude
			env := goldenSetupModels(t, fx)
			flag := &stubUserFlag{on: true}
			env.server.PersonalHotLead = flag
			env.server.ServePersonalLeadCursor = true
			env.server.Models.PersonalLeads = &modelfeed.PackedPersonalLeads{Redis: env.cache}
			if c.lead != nil {
				env.cache.SetString(key, jspack.Pack(c.lead))
			}
			ctx := context.Background()
			r, err := SyntheticModelGetAllRequest(ctx, ShadowRequest{Input: fx.Request.Input, Headers: env.headers})
			if err != nil {
				t.Fatal(err)
			}
			comp, err := env.server.computeModelGetAll(ctx, r)
			if err != nil {
				t.Fatalf("computeModelGetAll: %v (reason %q), want served", err, fallback.Reason(err))
			}
			defer comp.release()
			rep, err := shadow.Compare(comp.payload, fx.Expect.Envelope)
			if err != nil {
				t.Fatalf("compare: %v", err)
			}
			goldenReport(t, rep, comp.payload)
			if n := len(flag.asked()); n != 1 {
				t.Fatalf("flag asked %d times, want 1", n)
			}
			if comp.ttl != nil {
				t.Fatalf("a session's later page: cache TTL %+v, want none", *comp.ttl)
			}
		})
	}
}
