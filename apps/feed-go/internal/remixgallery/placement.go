package remixgallery

import (
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// The placement layer's pure rules for the remix-gallery surface (src/shared/utils/placement.ts,
// src/server/services/placement.service.ts, subscriptions.service.ts), as getRemixGalleryVisibility
// reaches them through resolvePlacementSpaceFor.

// The remixGallery row of PLACEMENT_SURFACES.
const (
	defaultPrice          = 100
	defaultFreeSlots      = 1
	defaultDeclineFeeRate = 0.3
	minDeclineFeeRate     = 0.05 // MIN_DECLINE_FEE_RATE
	maxDeclineFeeRate     = 0.5  // MAX_DECLINE_FEE_RATE
	minOwnerShare         = 0.5  // MIN_OWNER_SHARE
	nsfwXXX               = 16   // NsfwLevel.XXX
)

// capTier is one band of a cap table (PlacementPriceTier): the caps by membership tier.
type capTier struct {
	minScore int
	caps     map[string]int
}

func defaultTiers(rows [][5]int) []capTier {
	out := make([]capTier, 0, len(rows))
	for _, r := range rows {
		out = append(out, capTier{r[0], map[string]int{"free": r[1], "bronze": r[2], "silver": r[3], "gold": r[4]}})
	}
	return out
}

// priceCapTiers is PLACEMENT_PRICE_CAP_TIERS; freeSlotTiers PLACEMENT_FREE_SLOT_CAP_TIERS.
var (
	priceCapTiers = defaultTiers([][5]int{
		{0, 100, 200, 300, 500}, {10_000, 250, 500, 750, 1_000},
		{25_000, 500, 1_000, 1_500, 2_500}, {100_000, 1_000, 2_000, 3_000, 5_000},
	})
	freeSlotTiers = defaultTiers([][5]int{
		{0, 1, 2, 3, 4}, {10_000, 2, 3, 4, 6}, {25_000, 3, 4, 6, 8}, {100_000, 4, 6, 8, 10},
	})
)

// placementConfig is what getPlacementConfig answers for the remix-gallery surface.
type placementConfig struct {
	declineFeeRate          float64
	priceTiers, slotTiers   []capTier
	sellerShare, platformSh float64
}

// parseConfig is getPlacementConfig for this surface over the KeyValue row's value (nil: no row, or a
// JSON null): placementConfigSchema.safeParse, any refusal reading as `{}` (every default), then the
// surface's clamps.
func parseConfig(raw []byte) placementConfig {
	stored := map[string]any{}
	if raw != nil {
		var v any
		d := json.NewDecoder(strings.NewReader(string(raw)))
		d.UseNumber()
		if d.Decode(&v) == nil {
			switch t := v.(type) {
			case nil:
			case map[string]any:
				if configValid(t) {
					stored = t
				}
			}
		}
	}
	c := placementConfig{declineFeeRate: defaultDeclineFeeRate}
	if r, ok := recordEntry(stored, "declineFeeRates", Surface); ok {
		f, _ := jsonFloat(r)
		c.declineFeeRate = f
	}
	c.declineFeeRate = math.Min(math.Max(c.declineFeeRate, minDeclineFeeRate), maxDeclineFeeRate)
	c.priceTiers = usableTiers(surfaceTiers(stored, "priceCapTiersBySurface", "priceCapTiers"), priceCapTiers)
	c.slotTiers = usableTiers(surfaceTiers(stored, "freeSlotTiersBySurface", "freeSlotTiers"), freeSlotTiers)
	var seller, platform any
	if s, ok := recordEntry(stored, "approvalShares", Surface); ok {
		m := s.(map[string]any)
		seller, platform = m["seller"], m["platform"]
	}
	// clampApprovalShares against the surface defaults (0 and 0).
	c.sellerShare, c.platformSh = usableShare(seller), usableShare(platform)
	if c.sellerShare+c.platformSh > 1-minOwnerShare {
		c.sellerShare, c.platformSh = 0, 0
	}
	return c
}

// recordEntry is `stored[key]?.[entry]`.
func recordEntry(stored map[string]any, key, entry string) (any, bool) {
	rec, ok := stored[key].(map[string]any)
	if !ok {
		return nil, false
	}
	v, ok := rec[entry]
	return v, ok
}

// surfaceTiers is `stored[bySurface]?.[surface] ?? stored[flat]` as parsed tables (nil: neither).
func surfaceTiers(stored map[string]any, bySurface, flat string) []capTier {
	v, ok := recordEntry(stored, bySurface, Surface)
	if !ok {
		if v, ok = stored[flat]; !ok {
			return nil
		}
	}
	list := v.([]any)
	out := make([]capTier, 0, len(list))
	for _, e := range list {
		m := e.(map[string]any)
		caps := m["caps"].(map[string]any)
		t := capTier{minScore: mustInt(m["minScore"]), caps: map[string]int{}}
		for _, k := range []string{"free", "bronze", "silver", "gold"} {
			t.caps[k] = mustInt(caps[k])
		}
		out = append(out, t)
	}
	return out
}

// usableTiers is usableCapTiers: a table with no band at score 0 is not used.
func usableTiers(tiers, fallback []capTier) []capTier {
	for _, t := range tiers {
		if t.minScore == 0 {
			return tiers
		}
	}
	return fallback
}

// usableShare is clampApprovalShares' `usable` against a default of 0.
func usableShare(v any) float64 {
	if f, ok := jsonFloat(v); ok && f >= 0 && f <= 1 {
		return f
	}
	return 0
}

// tierCap is placementPriceCap(score, tier, tiers): the highest band at or below the score (bands
// sorted by minScore, stably), its cap for the tier.
func tierCap(score int, tier string, tiers []capTier) int {
	sorted := slices.Clone(tiers)
	slices.SortStableFunc(sorted, func(a, b capTier) int { return a.minScore - b.minScore })
	usable := max(score, 0)
	cp := 0
	for _, t := range sorted {
		if usable >= t.minScore {
			cp = t.caps[tier]
		}
	}
	return cp
}

// declineFeeAmount is declineFeeAmount(amount, rate).
func declineFeeAmount(amount int, rate float64) int {
	if rate <= 0 || amount <= 0 {
		return 0
	}
	exact := jsRound(float64(amount)*rate*1e4) / 1e4
	return min(amount, max(1, int(math.Floor(exact))))
}

// jsRound is Math.round: halves round toward +Infinity.
func jsRound(x float64) float64 {
	r := math.Floor(x)
	if x-r >= 0.5 {
		r++
	}
	return r
}

// configValid is placementConfigSchema's acceptance of an object (unknown keys are stripped, so pass).
func configValid(m map[string]any) bool {
	numRecord := func(v any, positive bool) bool {
		rec, ok := v.(map[string]any)
		if !ok {
			return false
		}
		for _, x := range rec {
			f, ok := jsonFloat(x)
			if !ok || (positive && f <= 0) {
				return false
			}
		}
		return true
	}
	tierList := func(v any) bool {
		list, ok := v.([]any)
		if !ok || len(list) == 0 {
			return false
		}
		for _, e := range list {
			t, ok := e.(map[string]any)
			if !ok || !nonNegInt(t["minScore"]) {
				return false
			}
			caps, ok := t["caps"].(map[string]any)
			if !ok {
				return false
			}
			for _, k := range []string{"free", "bronze", "silver", "gold"} {
				if !nonNegInt(caps[k]) {
					return false
				}
			}
		}
		return true
	}
	tierRecord := func(v any) bool {
		rec, ok := v.(map[string]any)
		if !ok {
			return false
		}
		for _, x := range rec {
			if !tierList(x) {
				return false
			}
		}
		return true
	}
	shares := func(v any) bool {
		rec, ok := v.(map[string]any)
		if !ok {
			return false
		}
		for _, x := range rec {
			o, ok := x.(map[string]any)
			if !ok {
				return false
			}
			for _, k := range []string{"seller", "platform"} {
				if s, has := o[k]; has {
					if _, ok := jsonFloat(s); !ok {
						return false
					}
				}
			}
		}
		return true
	}
	checks := map[string]func(any) bool{
		"declineFeeRates":        func(v any) bool { return numRecord(v, false) },
		"expiryHours":            func(v any) bool { return numRecord(v, true) },
		"priceCapTiers":          tierList,
		"priceCapTiersBySurface": tierRecord,
		"freeSlotTiers":          tierList,
		"freeSlotTiersBySurface": tierRecord,
		"approvalShares":         shares,
	}
	for k, check := range checks {
		if v, has := m[k]; has && !check(v) {
			return false
		}
	}
	return true
}

// jsonFloat is a JSON number's value (finite: JSON.parse reads an overflowing literal as Infinity,
// which z.number() refuses).
func jsonFloat(v any) (float64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := strconv.ParseFloat(string(n), 64)
	return f, err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
}

// nonNegInt is z.number().int().min(0): a safe integer at or above 0.
func nonNegInt(v any) bool {
	f, ok := jsonFloat(v)
	return ok && f == math.Trunc(f) && f >= 0 && f <= maxSafeInteger
}

// mustInt is a value nonNegInt accepted.
func mustInt(v any) int {
	f, _ := jsonFloat(v)
	return int(f)
}

// badStateSubscriptionStatuses is badStateSubscriptionStatuses (buzz-membership.ts): isBadState.
var badStateSubscriptionStatuses = []string{"incomplete", "incomplete_expired", "past_due", "unpaid"}

// errProductMetadata is a subscription whose product metadata is not one this port can say
// subscriptionProductMetadataSchema.parse accepts (Node throws on a refusal). The schema's own `tier`
// field is required; which key the tier is then read from is errTier's question.
var errProductMetadata = fallback.New("remix-visibility-product-metadata")

// subscriptionRow is one listUserSubscriptionRows row's fields capTiers reads.
type subscriptionRow struct {
	status                    string
	metadata, productMetadata any
}

// errTier is an owner with a good-standing subscription whose cap tier would change the answer. Node reads
// the tier from the product metadata under env.TIER_METADATA_KEY, a deployment setting this service has
// not verified, so it reads no tier at all: an answer that is the same for every tier (free, bronze,
// silver, gold; anything else reads as free) is served, any other is handed back.
var errTier = fallback.New("remix-visibility-tier")

// capTiers is the cap tiers getCapTierViaKysely's rows can give the owner, through toPriceCapTier: free
// alone when no row is in good standing (each row's product metadata parsed first, a refusal being
// errProductMetadata; rows whose metadata has a truthy renewalEmailSent, and bad-state rows, dropped),
// else every tier, the one the rows name being unknown here (errTier).
func capTiers(rows []subscriptionRow) ([]string, error) {
	member := false
	for _, r := range rows {
		meta, ok := r.productMetadata.(map[string]any)
		if !ok || !productMetadataValid(meta) {
			return nil, errProductMetadata
		}
		if m, ok := r.metadata.(map[string]any); ok && jsTruthy(m["renewalEmailSent"]) {
			continue
		}
		if slices.Contains(badStateSubscriptionStatuses, r.status) {
			continue
		}
		member = true
	}
	if member {
		return []string{"free", "bronze", "silver", "gold"}, nil
	}
	return []string{"free"}, nil
}

// jsTruthy is JS truthiness of a JSON value.
func jsTruthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		return err != nil || (f != 0 && !math.IsNaN(f))
	case float64:
		return t != 0 && !math.IsNaN(t)
	case string:
		return t != ""
	}
	return true
}

// productMetadataValid is a conservative subscriptionProductMetadataSchema: true only where zod surely
// accepts. Coerced numbers are accepted as a JSON number, null, or a plain decimal string; boolean
// strings as a boolean, a number, or "true" / "false".
func productMetadataValid(m map[string]any) bool {
	switch m["tier"] {
	case "free", "founder", "bronze", "silver", "gold":
	default:
		return false
	}
	coerce := func(k string, positive bool) bool {
		v, has := m[k]
		if !has {
			return true
		}
		var f float64
		switch t := v.(type) {
		case nil:
			f = 0
		case json.Number:
			var ok bool
			if f, ok = jsonFloat(t); !ok {
				return false
			}
		case float64:
			f = t
		case string:
			if !plainDecimal(t) {
				return false
			}
			var err error
			if f, err = strconv.ParseFloat(t, 64); err != nil || math.IsInf(f, 0) {
				return false // past float64: Number() is Infinity, which zod refuses
			}
		default:
			return false
		}
		if positive {
			return f > 0
		}
		return f >= 0
	}
	for _, k := range []string{"vaultSizeKb", "monthlyBuzz", "generationLimit", "quantityLimit", "queueLimit", "maxPrivateModels", "buzzPrice"} {
		if !coerce(k, false) {
			return false
		}
	}
	for _, k := range []string{"rewardsMultiplier", "purchasesMultiplier"} {
		if !coerce(k, true) {
			return false
		}
	}
	for _, k := range []string{"badge", "supportLevel"} {
		if v, has := m[k]; has {
			if _, ok := v.(string); !ok {
				return false
			}
		}
	}
	for _, k := range []string{"animatedBadge", "includeWithTransaction", "buzzPurchase"} {
		if v, has := m[k]; has && !boolString(v) {
			return false
		}
	}
	enum := func(k string, set ...string) bool {
		v, has := m[k]
		if !has {
			return true
		}
		s, ok := v.(string)
		return ok && slices.Contains(set, s)
	}
	return enum("badgeType", "none", "static", "animated") && enum("buzzType", "green", "yellow", "blue", "red")
}

// plainDecimal is a string of digits with an optional fraction: one Number() reads as that decimal.
func plainDecimal(s string) bool {
	dot := false
	if s == "" || s[0] == '.' || s[len(s)-1] == '.' {
		return false
	}
	for _, r := range s {
		switch {
		case r >= '0' && r <= '9':
		case r == '.' && !dot:
			dot = true
		default:
			return false
		}
	}
	return true
}

// boolString is a conservative booleanString(): a boolean, a number, or "true" / "false" (z.stringbool()
// accepts more words; those are not modelled).
func boolString(v any) bool {
	switch t := v.(type) {
	case bool:
		return true
	case json.Number:
		_, ok := jsonFloat(t)
		return ok
	case float64:
		return true
	case string:
		return t == "true" || t == "false"
	}
	return false
}
