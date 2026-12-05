package checknotifications

import "strings"

// The statements Node sends. Stubbed in this commit.

// HeldCountsSQL is countHeldItemsByDefinitionId. Stubbed.
func HeldCountsSQL(int) (string, []any) { return "", nil }

// DefinitionsSQL reads the held kinds' definitions.
const DefinitionsSQL = `SELECT id, params FROM "ItemDefinition" WHERE id = ANY($1::int[]) ORDER BY id ASC`

// PrizesSQL is countUnclaimedPrizes.
const PrizesSQL = `select count(*)::int as "count" from "Prize" where "Prize"."userId" = $1 and "Prize"."claimedAt" is null and "Prize"."voidedAt" is null`

// PlacementsSQL is countPendingPlacementsBySurface. Stubbed.
func PlacementsSQL(int) (string, []any) { return "", nil }

// ReviewsSQL is getPendingCollectionReviewCounts' statement. Stubbed.
func ReviewsSQL(int, int, Exclusions) (string, []any) { return "", nil }

// NodeText is a statement of this package as Node writes it (`$n::text::"E"` -> `$n::"E"`).
func NodeText(sql string) string {
	return strings.ReplaceAll(sql, `::text::"`, `::"`)
}

// NormalizeSQL drops every space, tab, carriage return and newline.
func NormalizeSQL(sql string) string {
	var out strings.Builder
	for _, r := range sql {
		if r == ' ' || r == '\t' || r == '\r' || r == '\n' {
			continue
		}
		out.WriteRune(r)
	}
	return out.String()
}
