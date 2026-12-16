package placement

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
)

func meta(t *testing.T, s string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// CapTiers under TierKey is the tier pickHighestTier keeps over the good-standing rows (the highest in
// tierOrder, a founder above free and below bronze), as toPriceCapTier maps it; under any other key, with
// a good-standing row, every tier. The literals are the rules' (subscriptions.service.ts,
// placement.service.ts), not this code's.
func TestCapTiersTierKey(t *testing.T) {
	row := func(status, m, pm string) SubscriptionRow {
		return SubscriptionRow{Status: status, Metadata: meta(t, m), ProductMetadata: meta(t, pm)}
	}
	all := []string{"free", "bronze", "silver", "gold"}
	for _, c := range []struct {
		name string
		rows []SubscriptionRow
		key  string
		want []string
		err  error
	}{
		{"no rows", nil, TierKey, []string{"free"}, nil},
		{"gold", []SubscriptionRow{row("active", `{}`, `{"tier":"gold"}`)}, TierKey, []string{"gold"}, nil},
		{"highest of several", []SubscriptionRow{row("active", `{}`, `{"tier":"bronze"}`), row("trialing", `{}`, `{"tier":"silver"}`), row("active", `{}`, `{"tier":"founder"}`)}, TierKey, []string{"silver"}, nil},
		{"founder prices as free", []SubscriptionRow{row("active", `{}`, `{"tier":"founder"}`)}, TierKey, []string{"free"}, nil},
		{"founder over free", []SubscriptionRow{row("active", `{}`, `{"tier":"free"}`), row("active", `{}`, `{"tier":"founder"}`)}, TierKey, []string{"free"}, nil},
		{"bad state and renewal-sent dropped", []SubscriptionRow{row("past_due", `{}`, `{"tier":"gold"}`), row("active", `{"renewalEmailSent":1}`, `{"tier":"gold"}`), row("active", `{}`, `{"tier":"bronze"}`)}, TierKey, []string{"bronze"}, nil},
		{"every row dropped", []SubscriptionRow{row("unpaid", `{}`, `{"tier":"gold"}`)}, TierKey, []string{"free"}, nil},
		{"no key: unknown", []SubscriptionRow{row("active", `{}`, `{"tier":"bronze"}`)}, "", all, nil},
		{"another key: unknown", []SubscriptionRow{row("active", `{}`, `{"tier":"bronze"}`)}, "membership", all, nil},
		{"another key, no member", nil, "membership", []string{"free"}, nil},
		{"a refused row, even dropped", []SubscriptionRow{row("unpaid", `{}`, `{"tier":"gold","badge":1}`)}, TierKey, nil, ErrProductMetadata},
		{"metadata not an object", []SubscriptionRow{{Status: "active", ProductMetadata: "gold"}}, TierKey, nil, ErrProductMetadata},
	} {
		got, err := CapTiers(c.rows, c.key)
		if !errors.Is(err, c.err) || (c.err == nil && err != nil) || !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, %v; want %v, %v", c.name, got, err, c.want, c.err)
		}
	}
}

// ParseConfig reads the surface's own entries and defaults: the sticker surface's rate and shares are not
// the remix gallery's, and a share pair past the owner floor falls back to the surface's defaults.
func TestParseConfigBySurface(t *testing.T) {
	raw := []byte(`{"declineFeeRates":{"sticker":0.2,"remixGallery":0.4},"approvalShares":{"sticker":{"seller":0.1},"remixGallery":{"platform":0.2}},"priceCapTiersBySurface":{"remixGallery":[{"minScore":0,"caps":{"free":9,"bronze":9,"silver":9,"gold":9}}]}}`)
	s := ParseConfig(raw, "sticker")
	if s.DeclineFeeRate != 0.2 || s.SellerShare != 0.1 || s.PlatformShare != 0 || TierCap(0, "free", s.PriceTiers) != 100 {
		t.Errorf("sticker: %+v", s)
	}
	r := ParseConfig(raw, "remixGallery")
	if r.DeclineFeeRate != 0.4 || r.SellerShare != 0 || r.PlatformShare != 0.2 || TierCap(0, "free", r.PriceTiers) != 9 {
		t.Errorf("remixGallery: %+v", r)
	}
	floor := ParseConfig([]byte(`{"approvalShares":{"sticker":{"seller":0.4,"platform":0.2}}}`), "sticker")
	if floor.SellerShare != 0 || floor.PlatformShare != 0 {
		t.Errorf("past the owner floor: %+v, want the defaults", floor)
	}
	none := ParseConfig(nil, "sticker")
	if none.DeclineFeeRate != 0.3 || TierCap(0, "gold", none.SlotTiers) != 4 {
		t.Errorf("no row: %+v", none)
	}
}

// The statements bind the surface and target they are given.
func TestStatementsBindTheirSurface(t *testing.T) {
	sql, args := SpacesSQL("sticker", []Level{{"image", 1}, {"user", 2}})
	if sql != `select "entityType", "mode", "price", "freeSlots", "settings" from "PlacementSpace" where "surface" = $1 and (("entityType" = $2 and "entityId" = $3) or ("entityType" = $4 and "entityId" = $5))` ||
		!slices.Equal(args, []any{"sticker", "image", 1, "user", 2}) {
		t.Errorf("spaces: %s %v", sql, args)
	}
	sql, args = ReservedSQL("sticker", "image", 7, "team")
	if sql != `select count(*) as "count" from "Placement" where "surface" = $1 and "targetType" = $2 and "targetId" = $3 and "free" = $4 and "status" in ($5, $6) and "data"->>$7 = $8` ||
		!slices.Equal(args, []any{"sticker", "image", 7, true, "pending", "approved", "waiver", "team"}) {
		t.Errorf("reserved: %s %v", sql, args)
	}
}
