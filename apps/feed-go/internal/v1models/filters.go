package v1models

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/inputschema"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The list filters getModelsRaw reads that this port serves behind its own switches (ListPorts):
//
//   - Config.ServeFilters (FEED_GO_V1_MODELS_SERVE_FILTERS): `hidePaid` and `onSale` (booleanString),
//     `checkpointType` (z.enum(CheckpointType)), `fileFormats` (z.enum(modelFileFormats).array(),
//     read only as a repeated key), `modelVersionIds` (commaDelimitedNumberArray) and `rating`
//     (z.preprocess(Number, z.number()), which getModelsRaw never reads: parsed and dropped);
//   - Config.ServeAvailability (FEED_GO_V1_MODELS_SERVE_AVAILABILITY): `availability`
//     (z.enum(Availability)): the clause in place of `!= 'Private'`, and getModelsRaw's
//     throwAuthorizationError to a Private listing that is not the viewer's own;
//   - Config.ServeUser (FEED_GO_V1_MODELS_SERVE_USER): `user` (z.string()), the user lookup of
//     `username || user` when `username` is falsy, and hidePrivateModels' `!user`.
//
// A value the schema refuses keeps its `v1-models-<key>` fallback (the schema's 400 is
// FEED_GO_V1_MODELS_ANSWER_MALFORMED's), as does a value this port does not read as the app does.

// fileFormatsEnum is constants.modelFileFormats, as the app's schema lists it.
var fileFormatsEnum = inputschema.Get(inputschema.AllModels).ItemEnum("fileFormats")

// checkpointTypesEnum and availabilitiesEnum are the CheckpointType and Availability enums
// (packages/civitai-db-schema/src/enums.ts).
var (
	checkpointTypesEnum = map[string]bool{"Trained": true, "Merge": true}
	availabilitiesEnum  = map[string]bool{"Public": true, "Unsearchable": true, "Private": true, "EarlyAccess": true}
)

// plainRating is a `rating` Number() reads as a finite number the same way here: an optional `-`,
// decimal digits, and an optional fraction. (Its value is never read.)
var plainRating = regexp.MustCompile(`^-?[0-9]{1,15}(\.[0-9]{1,15})?$`)

// filterFallbacks are the filter keys' own fallbacks, each its `v1-models-<key>` reason as a literal.
var filterFallbacks = map[string]error{
	"checkpointType":  fallback.New("v1-models-checkpointType"),
	"availability":    fallback.New("v1-models-availability"),
	"user":            fallback.New("v1-models-user"),
	"rating":          fallback.New("v1-models-rating"),
	"fileFormats":     fallback.New("v1-models-fileFormats"),
	"modelVersionIds": fallback.New("v1-models-modelVersionIds"),
	"priceMin":        fallback.New("v1-models-priceMin"),
	"priceMax":        fallback.New("v1-models-priceMax"),
}

// readFilter reads one of the filter keys into in (read: the key's switch is on).
func readFilter(in *ListInput, key string, v []string) error {
	fb := filterFallbacks[key]
	switch key {
	case "checkpointType":
		if len(v) != 1 || !checkpointTypesEnum[v[0]] {
			return fb
		}
		in.CheckpointType = v[0]
	case "availability":
		if len(v) != 1 || !availabilitiesEnum[v[0]] {
			return fb
		}
		in.Availability = v[0]
	case "user":
		if len(v) != 1 {
			return fb
		}
		in.User = v[0]
	case "rating":
		// An empty value is Number('') = 0.
		if len(v) != 1 || (v[0] != "" && !plainRating.MatchString(v[0])) {
			return fb
		}
	case "fileFormats":
		// One value is a string, not an array: the schema's 400.
		if len(v) < 2 {
			return fb
		}
		for _, f := range v {
			if !fileFormatsEnum[f] {
				return fb
			}
		}
		in.FileFormats = append([]string{}, v...)
	case "modelVersionIds":
		ids, ok := versionIDsParam(v)
		if !ok {
			return fb
		}
		in.ModelVersionIDs = ids
	}
	return nil
}

// versionIDsParam reads `modelVersionIds` as commaDelimitedNumberArray does: one value split on commas
// (each part trimmed), several taken as they are, each part Number()'d. Read here: ASCII parts that are
// decimal digits within int4 after JS's ASCII whitespace trim, or empty (Number() of an empty string is 0). Any other
// part is not read (ok false).
func versionIDsParam(v []string) ([]int, bool) {
	parts := v
	if len(v) == 1 {
		parts = strings.Split(v[0], ",")
	}
	ids := make([]int, 0, len(parts))
	for _, s := range parts {
		if !feed.IsASCII(s) {
			return nil, false
		}
		s = strings.Trim(s, "\t\n\v\f\r ")
		if s == "" {
			ids = append(ids, 0)
			continue
		}
		if !digits.MatchString(s) {
			return nil, false
		}
		n, err := strconv.Atoi(s)
		if err != nil || n > int4Max {
			return nil, false
		}
		ids = append(ids, n)
	}
	return ids, true
}

// maxPriceFilter is MAX_PRICE_FILTER (src/server/schema/model.schema.ts), the price bounds' maximum.
const maxPriceFilter = 10_000_000

// plainPrice is a `priceMin` / `priceMax` this port reads: decimal digits, which Number() reads as the
// integer they spell (leading zeros included), short enough to parse exactly.
var plainPrice = regexp.MustCompile(`^[0-9]{1,15}$`)

// priceParam reads `priceMin` / `priceMax` as modelsEndpointSchema reads req.query:
// numericString(z.number().int().min(0).max(MAX_PRICE_FILTER)), which Number()s a string ("" is 0).
// Read here: one value, empty or decimal digits, at most maxPriceFilter. Anything else is the key's
// `v1-models-<key>` fallback: a repeated key (an array: the schema's 400), a value above the maximum
// (its 400), and every other spelling (whitespace, a sign, a fraction, an exponent, a hex literal,
// words), which Number() may read as a number this parser does not.
func priceParam(key string, v []string) (int, error) {
	fb := filterFallbacks[key]
	if len(v) != 1 {
		return 0, fb
	}
	if v[0] == "" {
		return 0, nil
	}
	if !plainPrice.MatchString(v[0]) {
		return 0, fb
	}
	n, err := strconv.Atoi(v[0])
	if err != nil || n > maxPriceFilter {
		return 0, fb
	}
	return n, nil
}

// AvailabilityRefusedBody is getModelsRaw's throwAuthorizationError, as handleEndpointError writes it
// (measured on civitai.com 2026-12-01: 401, `no-store, max-age=0`).
const AvailabilityRefusedBody = `{"message":"You are not authorized to perform this action"}`

// ErrAvailabilityPrivate is the `v1-models-availability` fallback carrying getModelsRaw's 401 to a
// Private listing that is not the viewer's own (nodeanswer.V1ModelsAvailabilityPrivate).
func ErrAvailabilityPrivate() error {
	return nodeanswer.Wrap(fallback.New("v1-models-availability"), nodeanswer.Answer{
		Kind: nodeanswer.V1ModelsAvailabilityPrivate, Status: 401, Body: []byte(AvailabilityRefusedBody),
		CacheControl: handlerErrorCacheControl,
	})
}

// listedUsername is getModelsRaw's `username || user`: the slugified `username` when not empty, else
// `user`.
func listedUsername(in *ListInput) string {
	if in.Username != "" {
		return in.Username
	}
	return in.User
}

func containsInt(list []int, n int) bool {
	for _, x := range list {
		if x == n {
			return true
		}
	}
	return false
}
