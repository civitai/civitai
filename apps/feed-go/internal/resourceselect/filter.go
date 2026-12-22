package resourceselect

import (
	"strconv"
	"strings"
)

// The search filter, built as src/shared/utils/meili-filter.ts builds it: the clause text is what the
// search backend parses, so it is held to Node's (the golden's filters) rather than only to an
// equivalent meaning.

// clause is a filter clause, or none (Node's null / undefined / false, dropped by and/or).
type clause = *string

func some(s string) clause { return &s }

// quote is meili-filter's quote: a string in double quotes with `\` and `"` escaped, a number or bool
// as JS writes it.
func quote(v any) string {
	switch t := v.(type) {
	case string:
		return `"` + strings.ReplaceAll(strings.ReplaceAll(t, `\`, `\\`), `"`, `\"`) + `"`
	case int:
		return strconv.Itoa(t)
	case bool:
		return strconv.FormatBool(t)
	}
	panic("resourceselect: quote of an unexpected type")
}

func eq(field string, v any) clause { return some(field + " = " + quote(v)) }
func ne(field string, v any) clause { return some(field + " != " + quote(v)) }
func not(c clause) clause           { return some("NOT " + *c) }
func exists(field string) clause    { return some(field + " EXISTS") }

func inArray[T any](field string, values []T) clause {
	q := make([]string, len(values))
	for i, v := range values {
		q[i] = quote(any(v))
	}
	return some(field + " IN [" + strings.Join(q, ", ") + "]")
}

func combine(op string, clauses []clause) clause {
	var valid []string
	for _, c := range clauses {
		if c != nil && *c != "" {
			valid = append(valid, *c)
		}
	}
	switch len(valid) {
	case 0:
		return nil
	case 1:
		return some(valid[0])
	}
	return some("(" + strings.Join(valid, " "+op+" ") + ")")
}

func and(c ...clause) clause { return combine("AND", c) }
func or(c ...clause) clause  { return combine("OR", c) }

// when is `cond && c`: the clause, or none.
func when(cond bool, c clause) clause {
	if !cond {
		return nil
	}
	return c
}

// officialUserID is constants.system.officialUserId (src/server/common/constants.ts).
const officialUserID = 12042163

// pricingFilterField is PRICING_FILTER_FIELD (src/shared/search/model-pricing-filter.ts) and
// generationFree ModelVersionPricingSignal.GenerationFree, a numeric enum member
// (packages/civitai-buzz/src/model-version-pricing.ts).
const (
	pricingFilterField = "versions.pricing"
	generationFree     = 3
)

// coverageFilter is coverageFilter (src/shared/generation/coverage-fields.ts) for an audience that is a
// member (the only one served here): `coveredNext`'s index field, `canGenerateNext`, with
// generation-coverage-next on, `canGenerate` off.
func coverageFilter(canGenerate *bool, coverageNext bool) clause {
	if canGenerate == nil {
		return nil
	}
	field := "canGenerate"
	if coverageNext {
		field = "canGenerateNext"
	}
	return eq(field, *canGenerate)
}

// pricingClause is modelPricingFilterClause({ hidePaid }).
func pricingClause(hidePaid *bool) clause {
	if hidePaid == nil || !*hidePaid {
		return nil
	}
	return or(eq(pricingFilterField, generationFree), not(exists(pricingFilterField)))
}

// filterInput is buildFilter's input (resource-select.service.ts), after the caller's overrides.
type filterInput struct {
	in       Input
	viewerID int
	// coverageNext is the audience's `next` (the member half is always true here).
	coverageNext bool
	// excludeIDs are the official ids pinned from Postgres, kept out of the stream.
	excludeIDs []int
	// tabIDs is resolveTabIds' list (nil: the tab restricts nothing; empty: it restricts to nothing).
	tabIDs []int
}

// buildFilter is buildFilter with no featured list (the featured tab is handed back).
func buildFilter(f filterInput) clause {
	in := f.in
	skipBaseModel := (in.Tab == "mine" || in.Tab == "official") && in.SelectSource == "modelVersion"
	typeClauses := make([]clause, 0, len(in.Resources))
	for _, r := range in.Resources {
		typ := r.Type
		if len(in.FilterTypes) > 0 {
			typ = ""
			for _, x := range in.FilterTypes {
				if x == r.Type {
					typ = x
					break
				}
			}
		}
		if typ == "" {
			typeClauses = append(typeClauses, nil)
			continue
		}
		var bases []string
		switch {
		case skipBaseModel:
		case len(in.FilterBaseModels) > 0:
			for _, b := range in.FilterBaseModels {
				for _, rb := range r.BaseModels {
					if rb == b {
						bases = append(bases, b)
						break
					}
				}
			}
		default:
			bases = r.BaseModels
		}
		if len(bases) > 0 {
			typeClauses = append(typeClauses, and(eq("type", typ), inArray("versions.baseModel", bases)))
		} else {
			typeClauses = append(typeClauses, eq("type", typ))
		}
	}

	var visibility clause
	if in.SelectSource == "auction" || f.viewerID == 0 {
		visibility = ne("availability", "Private")
	} else {
		visibility = or(ne("availability", "Private"), eq("user.id", f.viewerID))
	}
	var tag, tabIDs, mine, official, exclude clause
	if in.TagName != "" {
		tag = eq("tags.name", in.TagName)
	}
	if f.tabIDs != nil {
		tabIDs = inArray("id", f.tabIDs)
	}
	if in.Tab == "mine" && f.viewerID != 0 {
		mine = eq("user.id", f.viewerID)
	}
	if in.Tab == "official" {
		official = eq("user.id", officialUserID)
	}
	if len(f.excludeIDs) > 0 {
		exclude = not(inArray("id", f.excludeIDs))
	}
	return and(
		visibility,
		coverageFilter(in.CanGenerate, f.coverageNext),
		when(in.SelectSource == "auction", not(eq("cannotPromote", true))),
		or(typeClauses...),
		when(len(in.FilterTypes) > 0, inArray("type", in.FilterTypes)),
		when(len(in.FilterBaseModels) > 0, inArray("versions.baseModel", in.FilterBaseModels)),
		when(in.FilterLoaded, eq("versions.generatorLoaded", true)),
		// Documents indexed before versions.samplingMode carry only versions.turbo.
		when(in.FilterTurbo || in.FilterSamplingMode == "turbo", eq("versions.turbo", true)),
		when(in.FilterSamplingMode != "" && in.FilterSamplingMode != "turbo",
			eq("versions.samplingMode", in.FilterSamplingMode)),
		tag,
		pricingClause(in.HidePaid),
		tabIDs,
		mine,
		official,
		exclude,
		not(eq("tags.name", "celebrity")),
	)
}
