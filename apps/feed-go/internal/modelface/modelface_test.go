package modelface

import "testing"

// Policy: docs/features/model-com-face.md (civitai/civitai#12086), mirrored from isComTitleHeld.
// Policy: Justin's decision, card hub:request:2026-12-09-143629-824ec30a (restore a mature model's real title on civitai.com unless held).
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
		{"retitled since the check", map[string]any{"comTitleChecked": map[string]any{"name": "Old"}}, Neutral},
		{"empty profanityMatches", map[string]any{"profanityMatches": []any{}}, Title},
		{"intent lock", intent, Neutral},
		{"filter marker for the title", map[string]any{"systemNsfwLock": map[string]any{"source": "profanity-filter", "fields": []any{"name"}}}, Neutral},
		{"filter marker for the description only", map[string]any{"systemNsfwLock": map[string]any{"source": "profanity-filter", "fields": []any{"description"}}}, Title},
		{"legacy profanityMatches", map[string]any{"profanityMatches": []any{"x"}}, Neutral},
		{"removed face", map[string]any{"comFaceRemoved": map[string]any{"at": "x"}}, Neutral},
	}
	for _, c := range cases {
		m := mature
		meta := map[string]any{"comTitleChecked": map[string]any{"name": "T"}}
		for k, v := range c.meta {
			meta[k] = v
		}
		m.TitleHeld = TitleHeld(meta, "T")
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
	if !TitleHeldJSON(nil, "T") || !TitleHeldJSON([]byte("null"), "T") || !TitleHeldJSON([]byte("{"), "T") {
		t.Error("an absent, null or unreadable meta holds the title")
	}
	if TitleHeldJSON([]byte(`{"comTitleChecked":{"name":"T"}}`), "T") {
		t.Error("a clean record for this title frees it")
	}
	if !TitleHeldJSON([]byte(`{"comTitleChecked":{"name":"T"},"profanityMatches":["x"]}`), "T") {
		t.Error("recorded matches hold the title")
	}
}

func TestMetaFlagsJSON(t *testing.T) {
	removed, held := MetaFlagsJSON([]byte(`{"comTitleChecked":{"name":"T"},"comFaceRemoved":true}`), "T")
	if !removed || !held {
		t.Fatalf("removed face must read removed and held, got %v %v", removed, held)
	}
	removed, held = MetaFlagsJSON([]byte(`{"comTitleChecked":{"name":"T"}}`), "T")
	if removed || held {
		t.Fatalf("a clean check of this title shows it, got %v %v", removed, held)
	}
	for _, raw := range [][]byte{nil, []byte("{")} {
		if removed, held = MetaFlagsJSON(raw, "T"); removed || !held {
			t.Fatalf("unreadable meta holds the title without removing the face, got %v %v", removed, held)
		}
	}
}
