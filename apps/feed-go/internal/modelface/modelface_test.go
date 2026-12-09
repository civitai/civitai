package modelface

import (
	"encoding/json"
	"os"
	"testing"
)

// Policy: docs/features/model-com-face.md (civitai/civitai#12086), mirrored from isComTitleHeld.
func TestServedMatureOnCom(t *testing.T) {
	mature := Model{Nsfw: true, NsfwLevel: 28}
	intent := map[string]any{"systemNsfwLock": map[string]any{"source": "com-face-intent"}}
	cases := []struct {
		name string
		meta map[string]any
		want Face
	}{
		{"nothing holds it", nil, Title},
		{"never checked", map[string]any{"comTitleChecked": nil}, Neutral},
		{"retitled since the check", map[string]any{"comTitleChecked": map[string]any{"name": "Old", "list": "L1"}}, Neutral},
		{"checked against another list version", map[string]any{"comTitleChecked": map[string]any{"name": "T", "list": "L0"}}, Neutral},
		{"empty profanityMatches", map[string]any{"profanityMatches": []any{}}, Title},
		{"intent lock", intent, Neutral},
		{"filter marker for the title", map[string]any{"systemNsfwLock": map[string]any{"source": "profanity-filter", "fields": []any{"name"}}}, Neutral},
		{"filter marker for the description only", map[string]any{"systemNsfwLock": map[string]any{"source": "profanity-filter", "fields": []any{"description"}}}, Title},
		{"legacy profanityMatches", map[string]any{"profanityMatches": []any{"x"}}, Neutral},
		{"removed face", map[string]any{"comFaceRemoved": map[string]any{"at": "x"}}, Neutral},
	}
	for _, c := range cases {
		m := mature
		meta := map[string]any{"comTitleChecked": map[string]any{"name": "T", "list": "L1"}}
		for k, v := range c.meta {
			meta[k] = v
		}
		m.TitleHeld = TitleHeld(meta, "T", "L1")
		if got := Served(m, false, true); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestServedKeepsRedAndCompleteFace(t *testing.T) {
	name, cover := "Com title", 5
	held := Model{Nsfw: true, NsfwLevel: 29, SfwName: &name, SfwCoverImageID: &cover, TitleHeld: true}
	if got := Served(held, false, true); got != Com {
		t.Errorf("a complete .com face wins over a held title: got %v", got)
	}
	if got := Served(Model{Nsfw: true, NsfwLevel: 28}, true, true); got != Neutral {
		t.Errorf(".red keeps its neutral name: got %v", got)
	}
	if !Title.HidesBody() || !Neutral.HidesBody() || Com.HidesBody() || Own.HidesBody() {
		t.Error("HidesBody must be true for Title and Neutral only")
	}
}

func TestTitleHeldJSON(t *testing.T) {
	if !TitleHeldJSON([]byte(`{"comTitleChecked":{"name":"T","list":"L1"}}`), "T", "") {
		t.Error("no managed list in force holds every title")
	}
	if !TitleHeldJSON(nil, "T", "L1") || !TitleHeldJSON([]byte("null"), "T", "L1") || !TitleHeldJSON([]byte("{"), "T", "L1") {
		t.Error("an absent, null or unreadable meta holds the title")
	}
	if TitleHeldJSON([]byte(`{"comTitleChecked":{"name":"T","list":"L1"}}`), "T", "L1") {
		t.Error("a clean record for this title frees it")
	}
	if !TitleHeldJSON([]byte(`{"comTitleChecked":{"name":"T","list":"L1"},"profanityMatches":["x"]}`), "T", "L1") {
		t.Error("recorded matches hold the title")
	}
}

func TestMetaFlagsJSON(t *testing.T) {
	removed, held := MetaFlagsJSON([]byte(`{"comTitleChecked":{"name":"T","list":"L1"},"comFaceRemoved":true}`), "T", "L1")
	if !removed || !held {
		t.Fatalf("removed face must read removed and held, got %v %v", removed, held)
	}
	removed, held = MetaFlagsJSON([]byte(`{"comTitleChecked":{"name":"T","list":"L1"}}`), "T", "L1")
	if removed || held {
		t.Fatalf("a clean check of this title shows it, got %v %v", removed, held)
	}
	for _, raw := range [][]byte{nil, []byte("{")} {
		if removed, held = MetaFlagsJSON(raw, "T", "L1"); removed || !held {
			t.Fatalf("unreadable meta holds the title without removing the face, got %v %v", removed, held)
		}
	}
}

// TestTitleHeldSharedCases runs the table the TypeScript test of isComTitleHeld also runs.
func TestTitleHeldSharedCases(t *testing.T) {
	raw, err := os.ReadFile("title-held-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Cases []struct {
			Name string         `json:"name"`
			Meta map[string]any `json:"meta"`
			Held bool           `json:"held"`
			// CurrentList is the list version in force; absent is "L1".
			CurrentList *string `json:"currentList"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Cases) < 6 {
		t.Fatalf("shared table has %d cases", len(table.Cases))
	}
	for _, c := range table.Cases {
		meta := map[string]any{"comTitleChecked": map[string]any{"name": "T", "list": "L1"}}
		for k, v := range c.Meta {
			meta[k] = v
		}
		current := "L1"
		if c.CurrentList != nil {
			current = *c.CurrentList
		}
		if got := TitleHeld(meta, "T", current); got != c.Held {
			t.Errorf("%s: got %v, want %v", c.Name, got, c.Held)
		}
	}
}
