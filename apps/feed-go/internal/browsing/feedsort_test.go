package browsing

import (
	"encoding/json"
	"os"
	"testing"
)

// The cases the TS resolveFeedSort test reads too (sort-availability.test.ts).
const parityFixture = "../../../../src/components/Filters/__tests__/sort-availability.parity.json"

func TestResolveFeedSortParity(t *testing.T) {
	b, err := os.ReadFile(parityFixture)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Cases []struct {
			Type        string `json:"type"`
			Sort        string `json:"sort"`
			IsModerator bool   `json:"isModerator"`
			CanViewNsfw bool   `json:"canViewNsfw"`
			ShowNsfw    bool   `json:"showNsfw"`
			Want        string `json:"want"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Cases) == 0 {
		t.Fatal("no parity cases read")
	}
	for _, c := range doc.Cases {
		got := ResolveFeedSort(c.Type, c.Sort, SortAvailability{IsModerator: c.IsModerator, CanViewNsfw: c.CanViewNsfw, ShowNsfw: c.ShowNsfw})
		if got != c.Want {
			t.Errorf("%+v: got %q", c, got)
		}
	}
}

// The edge cache keys on the URL, not the region: SortByRegion is what keeps a restricted region's
// downgraded answer and another region's from sharing a cache entry.
func TestSortByRegion(t *testing.T) {
	guest := SortAvailability{}
	for _, c := range []struct {
		name     string
		feedType string
		sort     string
		a        SortAvailability
		host     bool
		want     bool
	}{
		{"gallery Newest on a mature host", FeedModelImages, sortNewest, guest, true, true},
		{"images Oldest on a mature host", FeedImages, sortOldest, guest, true, true},
		{"images Newest: Most Reactions in every region", FeedImages, sortNewest, guest, true, false},
		{"an SFW host: the host decides", FeedModelImages, sortNewest, guest, false, false},
		{"Most Reactions is never withheld", FeedModelImages, sortMostReactions, guest, true, false},
		{"a moderator is served the sort anywhere", FeedModelImages, sortNewest, SortAvailability{IsModerator: true}, true, false},
	} {
		if got := SortByRegion(c.feedType, c.sort, c.a, c.host); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

func TestFeedSortExemptParity(t *testing.T) {
	b, err := os.ReadFile(parityFixture)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Exempt []struct {
			Name          string `json:"name"`
			CollectionID  int    `json:"collectionId"`
			UserID        int    `json:"userId"`
			SessionUserID int    `json:"sessionUserId"`
			Want          bool   `json:"want"`
		} `json:"exempt"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Exempt) == 0 {
		t.Fatal("no exempt cases read")
	}
	for _, c := range doc.Exempt {
		if got := FeedSortExempt(c.CollectionID, c.UserID, c.SessionUserID); got != c.Want {
			t.Errorf("%s: got %v", c.Name, got)
		}
	}
}
