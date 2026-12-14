package modelfeed

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5"
)

// personalLeadVectors is testdata/personal_lead_vectors.json, which Node's pickPersonalLead test
// (src/server/services/__tests__/personal-hot-lead.test.ts) reads too: the same inputs must give the
// same lead on both sides, and leadDecay the same bits as V8's. The ranking policy it pins (30-day
// half-life, 180-day follow cap, Notify undecayed) is set in DESIGN.md §15.2.3 and PR #11913.
type personalLeadVectors struct {
	Decay []struct {
		AgeMs int64   `json:"ageMs"`
		W     float64 `json:"w"`
	} `json:"decay"`
	Cases []struct {
		Name           string `json:"name"`
		ViewerID       int    `json:"viewerId"`
		BrowsingLevel  int    `json:"browsingLevel"`
		Now            int64  `json:"now"`
		K              int    `json:"k"`
		HiddenModelIDs []int  `json:"hiddenModelIds"`
		HiddenUserIDs  []int  `json:"hiddenUserIds"`
		Stake          []struct {
			ModelID   int   `json:"modelId"`
			UserID    int   `json:"userId"`
			TouchedMs int64 `json:"touchedMs"`
			Muted     bool  `json:"muted"`
			Notify    bool  `json:"notify"`
		} `json:"stake"`
		Follows []struct {
			UserID     int   `json:"userId"`
			FollowedMs int64 `json:"followedMs"`
		} `json:"follows"`
		Candidates []struct {
			ModelID            int      `json:"modelId"`
			UserID             int      `json:"userId"`
			HotScore           *float64 `json:"hotScore"`
			VersionPublishedMs *int64   `json:"versionPublishedMs"`
			VersionNsfwLevel   int      `json:"versionNsfwLevel"`
		} `json:"candidates"`
		Want []int `json:"want"`
	} `json:"cases"`
}

func TestPersonalLeadNodeVectors(t *testing.T) {
	b, err := os.ReadFile("testdata/personal_lead_vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v personalLeadVectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	// A floor, so a file that lost its cases cannot pass; Node checks the same floor.
	if len(v.Cases) < 12 || len(v.Decay) < 11 {
		t.Fatalf("%d cases, %d decay ages; want at least 12 and 11", len(v.Cases), len(v.Decay))
	}
	for _, d := range v.Decay {
		if got := leadDecay(d.AgeMs); got != d.W {
			t.Errorf("leadDecay(%d) = %v, want %v", d.AgeMs, got, d.W)
		}
	}
	for _, c := range v.Cases {
		stake := make([]PersonalLeadStake, len(c.Stake))
		for i, s := range c.Stake {
			stake[i] = PersonalLeadStake{ModelID: s.ModelID, UserID: s.UserID, TouchedMs: s.TouchedMs, Muted: s.Muted, Notify: s.Notify}
		}
		follows := make([]PersonalLeadFollow, len(c.Follows))
		for i, f := range c.Follows {
			follows[i] = PersonalLeadFollow{UserID: f.UserID, FollowedMs: f.FollowedMs}
		}
		cands := make([]PersonalLeadCandidate, len(c.Candidates))
		for i, x := range c.Candidates {
			cands[i] = PersonalLeadCandidate{ModelID: x.ModelID, UserID: x.UserID, VersionNsfwLevel: x.VersionNsfwLevel}
			if x.HotScore != nil {
				cands[i].HotScore = *x.HotScore
			}
			if x.VersionPublishedMs != nil {
				cands[i].VersionPublishedMs = *x.VersionPublishedMs
			}
		}
		hidden := PersonalLeadHidden{ModelIDs: c.HiddenModelIDs, UserIDs: c.HiddenUserIDs}
		got := pickPersonalLead(c.ViewerID, c.BrowsingLevel, stake, follows, hidden, cands, c.Now, c.K)
		if want := append([]int{}, c.Want...); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %v, want %v", c.Name, got, want)
		}
	}
}

// stalledDB answers every query only when its context ends, as a long scan under a deadline does.
type stalledDB struct{}

func (stalledDB) Query(ctx context.Context, _ string, _ ...any) (pgx.Rows, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

// A follow read past personalLeadFollowsBudget answers no follows, counted, so the lead is still
// computed (and cached for the hour) from the stake alone; a request that ended is still an error.
func TestPersonalLeadFollowsBudget(t *testing.T) {
	var seen []string
	s := &PersonalLeadStore{DB: stalledDB{}, Observe: func(m string) { seen = append(seen, m) }}
	got, err := s.Follows(context.Background(), 1, 0)
	if err != nil || got != nil || !reflect.DeepEqual(seen, []string{"follows-timeout"}) {
		t.Fatalf("past the budget: %v, %v, observed %v; want no follows, no error, follows-timeout", got, err, seen)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := s.Follows(ctx, 1, 0); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled request: %v, want context.Canceled", err)
	}
}
