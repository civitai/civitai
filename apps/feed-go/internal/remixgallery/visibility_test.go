package remixgallery

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// parseConfig is getPlacementConfig for this surface: a refused row reads as every default; an accepted
// one feeds the clamps. Expected values are the rules' own literals (placement.ts), not this code's.
func TestParseConfig(t *testing.T) {
	cases := []struct {
		name                    string
		raw                     string
		rate, seller, platform  float64
		priceCap0, slotCapGold0 int
	}{
		{"no row", "", 0.3, 0, 0, 100, 4},
		{"json null", "null", 0.3, 0, 0, 100, 4},
		{"empty", `{}`, 0.3, 0, 0, 100, 4},
		{"rate clamped up", `{"declineFeeRates":{"remixGallery":0.01}}`, 0.05, 0, 0, 100, 4},
		{"rate clamped down", `{"declineFeeRates":{"remixGallery":0.9}}`, 0.5, 0, 0, 100, 4},
		{"other surface's rate", `{"declineFeeRates":{"sticker":0.4}}`, 0.3, 0, 0, 100, 4},
		{"a non-number rate refuses the row", `{"declineFeeRates":{"remixGallery":"0.4"},"approvalShares":{"remixGallery":{"platform":0.1}}}`, 0.3, 0, 0, 100, 4},
		{"shares", `{"approvalShares":{"remixGallery":{"seller":0.2,"platform":0.1}}}`, 0.3, 0.2, 0.1, 100, 4},
		{"shares past the owner floor", `{"approvalShares":{"remixGallery":{"seller":0.3,"platform":0.3}}}`, 0.3, 0, 0, 100, 4},
		{"a share out of range is the default", `{"approvalShares":{"remixGallery":{"seller":2,"platform":0.1}}}`, 0.3, 0, 0.1, 100, 4},
		{"null optional refuses the row", `{"priceCapTiers":null,"declineFeeRates":{"remixGallery":0.2}}`, 0.3, 0, 0, 100, 4},
		{"empty table refuses the row", `{"priceCapTiers":[],"declineFeeRates":{"remixGallery":0.2}}`, 0.3, 0, 0, 100, 4},
		{"surface table over the flat one", `{"priceCapTiers":[{"minScore":0,"caps":{"free":7,"bronze":7,"silver":7,"gold":7}}],"priceCapTiersBySurface":{"remixGallery":[{"minScore":0,"caps":{"free":9,"bronze":9,"silver":9,"gold":9}}]}}`, 0.3, 0, 0, 9, 4},
		{"a table with no zero band is not used", `{"freeSlotTiers":[{"minScore":5,"caps":{"free":9,"bronze":9,"silver":9,"gold":9}}]}`, 0.3, 0, 0, 100, 4},
		{"a fractional cap refuses the row", `{"freeSlotTiers":[{"minScore":0,"caps":{"free":1.5,"bronze":9,"silver":9,"gold":9}}],"declineFeeRates":{"remixGallery":0.2}}`, 0.3, 0, 0, 100, 4},
		{"unknown keys pass", `{"somethingElse":[1],"declineFeeRates":{"remixGallery":0.2}}`, 0.2, 0, 0, 100, 4},
		{"not an object", `[1]`, 0.3, 0, 0, 100, 4},
	}
	for _, c := range cases {
		var raw []byte
		if c.raw != "" && c.raw != "null" {
			raw = []byte(c.raw)
		}
		got := parseConfig(raw)
		if got.declineFeeRate != c.rate || got.sellerShare != c.seller || got.platformSh != c.platform {
			t.Errorf("%s: rate %v seller %v platform %v, want %v %v %v", c.name, got.declineFeeRate, got.sellerShare, got.platformSh, c.rate, c.seller, c.platform)
		}
		if p := tierCap(0, "free", got.priceTiers); p != c.priceCap0 {
			t.Errorf("%s: free price cap at 0 = %d, want %d", c.name, p, c.priceCap0)
		}
		if s := tierCap(0, "gold", got.slotTiers); s != c.slotCapGold0 {
			t.Errorf("%s: gold slot cap at 0 = %d, want %d", c.name, s, c.slotCapGold0)
		}
	}
}

// tierCap is placementPriceCap: the highest band at or below the score, in minScore order whatever
// the table's order; a negative score is the bottom band.
func TestTierCap(t *testing.T) {
	for _, c := range []struct {
		score int
		tier  string
		want  int
	}{
		{-50, "gold", 500}, {0, "free", 100}, {9_999, "silver", 300}, {10_000, "silver", 750},
		{24_999, "bronze", 500}, {25_000, "gold", 2_500}, {1_000_000, "free", 1_000},
	} {
		if got := tierCap(c.score, c.tier, priceCapTiers); got != c.want {
			t.Errorf("tierCap(%d, %s) = %d, want %d", c.score, c.tier, got, c.want)
		}
	}
	unsorted := []capTier{{10, map[string]int{"free": 2}}, {0, map[string]int{"free": 1}}}
	if got := tierCap(11, "free", unsorted); got != 2 {
		t.Errorf("unsorted table: %d, want 2", got)
	}
}

// declineFeeAmount rounds to four places before flooring (100 at 29% keeps 29), floors at 1, and never
// exceeds the amount.
func TestDeclineFeeAmount(t *testing.T) {
	for _, c := range []struct {
		amount int
		rate   float64
		want   int
	}{
		{100, 0.29, 29}, {100, 0.3, 30}, {330, 0.29, 95}, {3, 0.05, 1}, {1, 0.5, 1}, {0, 0.3, 0}, {100, 0, 0},
	} {
		if got := declineFeeAmount(c.amount, c.rate); got != c.want {
			t.Errorf("declineFeeAmount(%d, %v) = %d, want %d", c.amount, c.rate, got, c.want)
		}
	}
}

func meta(t *testing.T, s string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// capTiers: free alone without a good-standing subscription; every tier with one (which tier the rows
// name is read under a deployment key not verified here); a product metadata the schema might refuse is
// handed back, even on a row then dropped.
func TestCapTiers(t *testing.T) {
	row := func(status, m, pm string) subscriptionRow {
		return subscriptionRow{status: status, metadata: meta(t, m), productMetadata: meta(t, pm)}
	}
	all := []string{"free", "bronze", "silver", "gold"}
	for _, c := range []struct {
		name string
		rows []subscriptionRow
		want []string
		err  string
	}{
		{"none", nil, []string{"free"}, ""},
		{"gold", []subscriptionRow{row("active", `{}`, `{"tier":"gold"}`)}, all, ""},
		{"founder is still a member", []subscriptionRow{row("active", `{}`, `{"tier":"founder"}`)}, all, ""},
		{"bad state dropped", []subscriptionRow{row("incomplete", `{}`, `{"tier":"gold"}`)}, []string{"free"}, ""},
		{"renewal email sent dropped", []subscriptionRow{row("active", `{"renewalEmailSent":true}`, `{"tier":"gold"}`)}, []string{"free"}, ""},
		{"coerced numbers", []subscriptionRow{row("active", `{}`, `{"tier":"gold","monthlyBuzz":"5000","vaultSizeKb":null,"rewardsMultiplier":1.5}`)}, all, ""},
		{"no tier", []subscriptionRow{row("active", `{}`, `{"badge":"x"}`)}, nil, "remix-visibility-product-metadata"},
		{"unknown tier", []subscriptionRow{row("active", `{}`, `{"tier":"platinum"}`)}, nil, "remix-visibility-product-metadata"},
		{"non-numeric coerced", []subscriptionRow{row("active", `{}`, `{"tier":"gold","monthlyBuzz":"lots"}`)}, nil, "remix-visibility-product-metadata"},
		{"zero multiplier", []subscriptionRow{row("active", `{}`, `{"tier":"gold","rewardsMultiplier":0}`)}, nil, "remix-visibility-product-metadata"},
		{"bad enum", []subscriptionRow{row("active", `{}`, `{"tier":"gold","buzzType":"purple"}`)}, nil, "remix-visibility-product-metadata"},
		{"a refused row even when dropped", []subscriptionRow{row("active", `{"renewalEmailSent":true}`, `{"tier":"gold","badge":1}`)}, nil, "remix-visibility-product-metadata"},
		{"stringbool word not modelled", []subscriptionRow{row("active", `{}`, `{"tier":"gold","buzzPurchase":"yes"}`)}, nil, "remix-visibility-product-metadata"},
	} {
		got, err := capTiers(c.rows)
		if r := fallback.Reason(err); r != c.err || !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, %v; want %v, %q", c.name, got, err, c.want, c.err)
		}
	}
}

// The visibility level defaults to every level where the domain caps nothing, and is otherwise the
// cards' rule.
func TestVisibilityLevel(t *testing.T) {
	l := func(v int) *int { return &v }
	for _, c := range []struct {
		in        *int
		domainCap int
		green     bool
		want      int
	}{
		{nil, 0, false, 31}, {nil, 1, false, 1}, {l(31), 3, true, 3}, {l(28), 0, false, 28}, {l(63), 0, false, 31}, {nil, 0, true, 3},
	} {
		if got := (VisibilityInput{ImageID: 1, Level: c.in}).VisibilityLevel(c.domainCap, c.green); got != c.want {
			t.Errorf("level(%v, cap %d, green %v) = %d, want %d", c.in, c.domainCap, c.green, got, c.want)
		}
	}
}

// mergedContentRule is Object.assign({}, user, post, image).contentRule: the most specific level holding
// the key wins whatever its value (a null included); settings that are not an object add nothing; a
// __proto__ key (which Object.assign would make the merged object's prototype) is handed back.
func TestMergedContentRule(t *testing.T) {
	row := func(settings string) spaceRow {
		return spaceRow{mode: "review", settings: []byte(settings)}
	}
	for _, c := range []struct {
		name   string
		rows   map[string]spaceRow
		want   any
		reason string
	}{
		{"none", map[string]spaceRow{}, nil, ""},
		{"user any", map[string]spaceRow{"user": row(`{"contentRule":"any"}`)}, "any", ""},
		{"image null over user any", map[string]spaceRow{"user": row(`{"contentRule":"any"}`), "image": row(`{"contentRule":null}`)}, nil, ""},
		{"post over user, image without the key", map[string]spaceRow{"user": row(`{"contentRule":"any"}`), "post": row(`{"contentRule":"atOrBelow"}`), "image": row(`{"x":1}`)}, "atOrBelow", ""},
		{"image any over post atOrBelow", map[string]spaceRow{"post": row(`{"contentRule":"atOrBelow"}`), "image": row(`{"contentRule":"any"}`)}, "any", ""},
		{"non-object settings add nothing", map[string]spaceRow{"user": row(`{"contentRule":"any"}`), "image": row(`"any"`), "post": row(`[1]`)}, "any", ""},
		{"null settings", map[string]spaceRow{"user": row(`{"contentRule":"any"}`), "image": row(`null`)}, "any", ""},
		{"__proto__ handed back", map[string]spaceRow{"user": row(`{"__proto__":{"contentRule":"any"}}`)}, nil, "remix-visibility-settings"},
	} {
		got, err := mergedContentRule(c.rows)
		if r := fallback.Reason(err); r != c.reason || (err == nil && got != c.want) {
			t.Errorf("%s: %v, %v; want %v, %q", c.name, got, err, c.want, c.reason)
		}
	}
}

// A coerced number past float64 (Number() gives Infinity, which zod refuses) is not accepted.
func TestProductMetadataOverflow(t *testing.T) {
	huge := strings.Repeat("9", 400)
	if productMetadataValid(map[string]any{"tier": "gold", "monthlyBuzz": huge}) {
		t.Errorf("a %d-digit monthlyBuzz accepted", len(huge))
	}
	if !productMetadataValid(map[string]any{"tier": "gold", "monthlyBuzz": "5000"}) {
		t.Errorf("control: 5000 refused")
	}
}

// The input getRemixGalleryVisibilitySchema accepts: `authed`, the key the site's tRPC client adds to a
// signed-in browser's input (authedCacheBypassLink), is stripped by the schema whatever its value, so it
// is ignored; any other key outside the schema is still handed back.
func TestParseVisibilityInputKeys(t *testing.T) {
	lvl := func(n int) *int { return &n }
	cases := []struct {
		in     string
		reason string
		id     int
		level  *int
	}{
		{`{"imageId":7}`, "", 7, nil},
		{`{"imageId":8,"browsingLevel":31}`, "", 8, lvl(31)},
		{`{"imageId":9,"authed":true}`, "", 9, nil},
		{`{"imageId":11,"browsingLevel":3,"authed":false}`, "", 11, lvl(3)},
		{`{"authed":true}`, "input-invalid", 0, nil},
		{`{"imageId":7,"limit":2}`, "input-unknown-key", 0, nil},
		{`{"imageId":7,"authed":true,"limit":2}`, "input-unknown-key", 0, nil},
		{`{"imageId":7,"direction":"forward"}`, "input-unknown-key", 0, nil},
		{`{"imageId":7,"Authed":true}`, "input-unknown-key", 0, nil},
	}
	for _, c := range cases {
		in, err := ParseVisibilityInput(rawInput(t, c.in))
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.in, got, err, c.reason)
			continue
		}
		if c.reason != "" {
			continue
		}
		if in.ImageID != c.id || (in.Level == nil) != (c.level == nil) || (c.level != nil && *in.Level != *c.level) {
			t.Errorf("%s: %+v, want id %d level %v", c.in, in, c.id, c.level)
		}
	}
}
