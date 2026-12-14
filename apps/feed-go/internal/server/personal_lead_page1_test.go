package server

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
)

// The gate with FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1: on, a flagged viewer's page 1 passes and is
// marked for the lead (PersonalLeadFirstPage), their later page still falls back (the cursor switch is
// off) and an unflagged viewer's page 1 passes unmarked; off, the flagged page 1 falls back, as before
// the port.
func TestPersonalHotLeadPage1Gate(t *testing.T) {
	for _, c := range []struct {
		name   string
		on     bool
		flag   *stubUserFlag
		input  string
		reason string
		marked bool
	}{
		{"flagged, page 1", true, &stubUserFlag{on: true}, leadHotPage1, "", true},
		{"flagged, page 2", true, &stubUserFlag{on: true}, leadHotPage2, ReasonPersonalHotLead, false},
		{"unflagged, page 1", true, &stubUserFlag{}, leadHotPage1, "", false},
		{"unknown, page 1", true, &stubUserFlag{err: errors.New("flipt: http 503")}, leadHotPage1, ReasonPersonalHotLeadUnknown, false},
		{"switch off, flagged, page 1", false, &stubUserFlag{on: true}, leadHotPage1, ReasonPersonalHotLead, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := &Server{Models: &modelfeed.Deps{}, PersonalHotLead: c.flag, ServePersonalLeadPage1: c.on}
			ctx, r := leadRequest(t, c.input, leadViewer())
			req, user, err := s.prepareModelGetAllViewer(ctx, r)
			if err != nil {
				t.Fatal(err)
			}
			err = s.personalHotLead(ctx, &req, user)
			if got := fallback.Reason(err); got != c.reason || (c.reason == "" && err != nil) {
				t.Fatalf("gate %v (reason %q), want reason %q", err, got, c.reason)
			}
			if req.PersonalLeadFirstPage != c.marked || req.PersonalLeadCursor {
				t.Fatalf("PersonalLeadFirstPage %v, PersonalLeadCursor %v; want %v, false", req.PersonalLeadFirstPage, req.PersonalLeadCursor, c.marked)
			}
		})
	}
}

// failingLeadSources fails the test on any compute read: a shadow sample never computes.
type failingLeadSources struct{ t *testing.T }

func (f failingLeadSources) Candidates(context.Context) ([]modelfeed.PersonalLeadCandidate, error) {
	f.t.Error("candidates read on a shadow sample")
	return nil, errors.New("unexpected")
}

func (f failingLeadSources) Stake(context.Context, int) ([]modelfeed.PersonalLeadStake, error) {
	f.t.Error("stake read on a shadow sample")
	return nil, errors.New("unexpected")
}

func (f failingLeadSources) Follows(context.Context, int, int64) ([]modelfeed.PersonalLeadFollow, error) {
	f.t.Error("follows read on a shadow sample")
	return nil, errors.New("unexpected")
}

func (f failingLeadSources) Hidden(context.Context, int) (modelfeed.PersonalLeadHidden, error) {
	f.t.Error("hidden read on a shadow sample")
	return modelfeed.PersonalLeadHidden{}, errors.New("unexpected")
}

// End to end over the golden signed-in Hot page 1 (viewer 1003, level 31, official pin 5004, 5009,
// 5098), the flag on and the page-1 switch on, as a shadow sample (SyntheticModelGetAllRequest):
//   - A cached empty lead (a timed-out compute's entry): Node's page 1 leads with nothing, so the page
//     Node recorded with the flag off is the answer, byte for byte, and the entry is left as it was.
//   - No cached lead: the sample hands back (model-getall-personal-hot-lead) without computing.
func TestPersonalHotLeadPage1Golden(t *testing.T) {
	const key = "packed:caches:personal-hot-lead:1003:31"
	setup := func(t *testing.T, fallsBack bool) (*goldenEnv, *goldenFixture, *stubUserFlag) {
		fx := goldenLoad(t, filepath.Join(goldenDir, "model-getall", "hot-official-pin-page1.json"))
		if fallsBack {
			fx.Expect.Fallback = ReasonPersonalHotLead
		}
		env := goldenSetupModels(t, fx)
		flag := &stubUserFlag{on: true}
		env.server.PersonalHotLead = flag
		env.server.ServePersonalLeadPage1 = true
		env.server.Models.PersonalLeadPage1 = &modelfeed.PersonalLeadPage1{
			Cache: &modelfeed.PackedPersonalLeads{Redis: env.cache}, Sources: failingLeadSources{t}}
		return env, fx, flag
	}

	t.Run("cached empty lead", func(t *testing.T) {
		env, fx, flag := setup(t, false)
		env.cache.SetStringTTL(key, jspack.Pack([]any{}), 60*time.Second)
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
		if raw, _ := env.cache.String(key); len(raw) != 1 || raw[0] != 0x90 || env.cache.Expiry(key) != 60*time.Second {
			t.Fatalf("entry now %x for %v, want 90 for 1m0s", raw, env.cache.Expiry(key))
		}
	})

	t.Run("no cached lead", func(t *testing.T) {
		env, fx, _ := setup(t, true)
		ctx := context.Background()
		r, err := SyntheticModelGetAllRequest(ctx, ShadowRequest{Input: fx.Request.Input, Headers: env.headers})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := env.server.computeModelGetAll(ctx, r); fallback.Reason(err) != ReasonPersonalHotLead {
			t.Fatalf("computeModelGetAll: %v, want %q", err, ReasonPersonalHotLead)
		}
		if env.cache.Has(key) {
			t.Fatal("a shadow sample wrote a lead")
		}
	})
}
