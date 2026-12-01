package v1models

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/inputschema"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The list's answers to a request the app certainly refuses, at the app's status with this service's
// own message (operator decision 2026-12-01, "same status, Go's message"), each behind its own switch:
//
//   - Config.AnswerMalformed (FEED_GO_V1_MODELS_ANSWER_MALFORMED): a query modelsEndpointSchema
//     refuses whatever the rest of it holds (schemaRefuses): the handler's 400, written right after
//     its authedOnly 401 and before anything else it reads. zod collects every issue and the handler
//     answers 400 for any, so one key it certainly refuses decides the status, whatever the other keys
//     hold. Only a query that would otherwise be handed back is marked, so an answer this service
//     already writes (the authedOnly 401, the schema 400s issues.go writes with the app's own body)
//     stands.
//   - Config.AnswerCursor (FEED_GO_V1_MODELS_ANSWER_CURSOR): a database-path cursor parseCursor
//     (src/server/utils/pagination-helpers.ts) certainly refuses with its 400 (cursorRefused), written
//     by handleEndpointError under noStore.

// MalformedMessage is the message of the schema 400 this service writes (malformedBody).
const MalformedMessage = "Invalid query parameter: "

// CursorRefusedBody is the 400 this service writes to a cursor parseCursor refuses, in
// handleEndpointError's `{"message":…}` shape.
const CursorRefusedBody = `{"message":"Invalid cursor: the cursor does not fit this sort"}`

// schemaRefusedAlways are the modelsEndpointSchema keys whose schema refuses every value a query string
// can give them (a string, or an array of strings): z.number() (browsingLevel, collectionId,
// collectionTagId), z.boolean() (the licensing booleans, pending, disablePoi, disableMinor, isFeatured,
// poiOnly, minorOnly) and z.array(z.number()) (the excluded* lists). Measured on civitai.com
// 2026-12-01: browsingLevel, collectionId, collectionTagId, allowNoCredit, excludedTagIds, pending,
// disablePoi and isFeatured each answer 400.
var schemaRefusedAlways = map[string]bool{
	"browsingLevel": true, "collectionId": true, "collectionTagId": true,
	"allowNoCredit": true, "allowDerivatives": true, "allowDifferentLicense": true,
	"pending": true, "disablePoi": true, "disableMinor": true, "isFeatured": true, "poiOnly": true, "minorOnly": true,
	"excludedModelIds": true, "excludedUserIds": true, "excludedTagIds": true, "excludedImageIds": true,
}

// schemaScalars are the modelsEndpointSchema keys whose schema refuses an array: a repeated key (req.query
// holds an array for it) is refused whatever its values. Number() of an array of two or more is NaN
// (limit, page, rating); the rest are z.string(), an enum, keysetCursorSchema's union or
// booleanString, none of which takes an array.
var schemaScalars = map[string]bool{
	"limit": true, "page": true, "rating": true, "cursor": true, "query": true, "tag": true, "tagname": true,
	"user": true, "username": true, "sort": true, "period": true, "periodMode": true, "checkpointType": true,
	"availability": true,
}

// schemaBooleans are the booleanString keys: z.boolean().or(z.stringbool()).or(z.number()), whose only
// arm a string can pass is stringbool.
var schemaBooleans = map[string]bool{
	"nsfw": true, "primaryFileOnly": true, "favorites": true, "hidden": true, "needsReview": true,
	"earlyAccess": true, "paidAccess": true, "hidePaid": true, "onSale": true, "supportsGeneration": true,
	"fromPlatform": true, "followed": true, "newCreators": true, "archived": true,
}

// checkpointTypes and availabilities are the CheckpointType and Availability enums
// (packages/civitai-db-schema/src/enums.ts).
var (
	checkpointTypes = map[string]bool{"Trained": true, "Merge": true}
	availabilities  = map[string]bool{"Public": true, "Unsearchable": true, "Private": true, "EarlyAccess": true}
)

// The array-of-enum keys' values (z.enum(…).array()), as the app's schema lists them.
var (
	fileFormatValues           = inputschema.Get(inputschema.AllModels).ItemEnum("fileFormats")
	collectionItemStatusValues = inputschema.Get(inputschema.AllModels).ItemEnum("collectionItemStatus")
)

var (
	plainDigits = regexp.MustCompile(`^[0-9]+$`)
	negDigits   = regexp.MustCompile(`^-[0-9]+$`)
)

// schemaRefuses returns the first key (in query order) of a query modelsEndpointSchema certainly refuses,
// or "" when none is. A value whose reading the app may decide another way (a non-ASCII number, a
// fraction, whitespace around a boolean) is never called refused.
func schemaRefuses(params []feed.QueryParam) string {
	for _, p := range params {
		if keyRefused(p.Key, p.Values) {
			return p.Key
		}
	}
	return ""
}

func keyRefused(key string, v []string) bool {
	if schemaRefusedAlways[key] {
		return true
	}
	if len(v) == 0 {
		return false
	}
	if len(v) > 1 && (schemaScalars[key] || schemaBooleans[key]) {
		return true
	}
	switch key {
	case "limit":
		// z.preprocess(Number, z.number().min(0).max(100)).
		return jsNaNCertain(v[0]) || digitsAbove(v[0], 100) || negativeNonZero(v[0])
	case "page":
		// z.preprocess(Number, z.number().min(1)): NaN, or below 1 (an empty value is Number('') = 0).
		return jsNaNCertain(v[0]) || v[0] == "" || zeroDigits(v[0]) || negativeNonZero(v[0])
	case "rating":
		// z.preprocess(Number, z.number()).
		return jsNaNCertain(v[0])
	case "checkpointType":
		return !checkpointTypes[v[0]]
	case "availability":
		return !availabilities[v[0]]
	case "sort", "period", "periodMode":
		return listIssueTexts.rejects(key, v[0])
	case "types", "status":
		// z.union([z.enum(E), z.enum(E).array()]): every value in the enum.
		for _, s := range v {
			if listIssueTexts.rejects(key, s) {
				return true
			}
		}
	case "fileFormats", "collectionItemStatus":
		// z.enum(…).array(): one value is a string, not an array; a repeated key every element in the enum.
		if len(v) == 1 {
			return true
		}
		enum := fileFormatValues
		if key == "collectionItemStatus" {
			enum = collectionItemStatusValues
		}
		for _, s := range v {
			if !enum[s] {
				return true
			}
		}
	case "allowCommercialUse":
		// licensingSchema's preprocess: a lone empty value is undefined; otherwise each element in the enum.
		if len(v) == 1 && v[0] == "" {
			return false
		}
		for _, s := range v {
			if !commercialUses[s] {
				return true
			}
		}
	case "ids", "modelVersionIds":
		// commaDelimitedNumberArray: one value split on commas, each part Number()'d; NaN is refused.
		parts := v
		if len(v) == 1 {
			parts = strings.Split(v[0], ",")
		}
		for _, s := range parts {
			if jsNaNCertain(s) {
				return true
			}
		}
	}
	if schemaBooleans[key] {
		return boolRefused(v[0])
	}
	return false
}

// jsNaNCertain reports whether Number(s) is certainly NaN: decided for ASCII s only.
func jsNaNCertain(s string) bool {
	nan, ok := jsNaN(s)
	return ok && nan
}

// digitsAbove reports whether s is plain decimal digits whose value is above max.
func digitsAbove(s string, max int) bool {
	if !plainDigits.MatchString(s) {
		return false
	}
	n, err := strconv.Atoi(s)
	return err != nil || n > max
}

// zeroDigits reports whether s is plain decimal digits reading 0.
func zeroDigits(s string) bool {
	return plainDigits.MatchString(s) && strings.Trim(s, "0") == ""
}

// negativeNonZero reports whether s is `-` and decimal digits reading a number below 0 (`-0` is not).
func negativeNonZero(s string) bool {
	return negDigits.MatchString(s) && strings.Trim(s[1:], "0") != ""
}

// boolRefused reports whether booleanString certainly refuses one string: printable ASCII with no
// whitespace (stringbool's reading of it is then the case-insensitive compare stringbool makes here)
// that is neither a truthy nor a falsy word.
func boolRefused(s string) bool {
	for i := 0; i < len(s); i++ {
		if c := s[i]; c <= ' ' || c > '~' {
			return false
		}
	}
	_, ok := stringbool(s)
	return !ok
}

// malformedAnswer marks fb, the fallback a list query would be handed back with, with the schema 400
// when Config.AnswerMalformed may answer it: no answer already stands (an authedOnly 401, a schema 400
// written with the app's body), no key is named after an Object.prototype member (req.query is not
// built here as the app builds it then), and the schema certainly refuses the query.
func malformedAnswer(params []feed.QueryParam, fb error) error {
	if true {
		return fb // STUB: today's hand-back (red-first commit)
	}
	if _, answered := nodeanswer.From(fb); answered {
		return fb
	}
	for _, p := range params {
		if feed.JSObjectPrototypeKey(p.Key) {
			return fb
		}
	}
	key := schemaRefuses(params)
	if key == "" {
		return fb
	}
	return nodeanswer.Wrap(fb, nodeanswer.Answer{Kind: nodeanswer.V1ModelsMalformed, Status: 400, Body: malformedBody(key)})
}

// malformedBody is `{"error":"Invalid query parameter: <key>"}`; key is a schema key (plain ASCII
// letters), so it needs no escaping.
func malformedBody(key string) []byte {
	return []byte(`{"error":"` + MalformedMessage + key + `"}`)
}

// cursorRefused reports whether parseCursor certainly throws its 400 for a string cursor over fields (two
// or more: every model sort has a tiebreak): a cursor keysetCursorSchema turns into a Date (a scalar for
// a multi-field sort), a token count other than the sort's, or a token on parseInt's branch that is NaN
// or outside CURSOR_MIN (0) .. INT4_MAX (a Date is refused only for a multi-field sort). A token on the date branch (dayjs.utc) throws or reads as a date,
// so it decides nothing either way: one certainly refused token refuses the cursor, wherever it is.
func cursorRefused(fields []sortField, cursor string) bool {
	if true {
		return false // STUB: today's hand-back (red-first commit)
	}
	if len(fields) != 1 && isoStrictCursor.MatchString(cursor) {
		return true
	}
	values := strings.Split(cursor, "|")
	if len(values) != len(fields) {
		return true
	}
	for _, v := range values {
		if cursorTokenRefused(v) {
			return true
		}
	}
	return false
}

// cursorTokenRefused reports whether parseCursor's numeric branch certainly refuses token v. The branch
// takes a token holding no `-`, or one matching NUMERIC_CURSOR_TOKEN (`^-?\d+$`); parseInt skips leading
// whitespace (decided here for ASCII whitespace only: a token whose first character past it is not
// ASCII is undecided), reads an optional sign and the digits after it, and is NaN without any.
func cursorTokenRefused(v string) bool {
	if strings.Contains(v, "-") {
		if !numericCursorToken.MatchString(v) {
			return false // the date branch
		}
		return negativeNonZero(v) || digitsAbove(strings.TrimPrefix(v, "-"), int4Max)
	}
	s := strings.TrimLeft(v, "\t\n\v\f\r ")
	if s != "" && s[0] >= 0x80 {
		return false
	}
	s = strings.TrimPrefix(s, "+")
	end := 0
	for end < len(s) && s[end] >= '0' && s[end] <= '9' {
		end++
	}
	if end == 0 {
		return true
	}
	return digitsAbove(s[:end], int4Max)
}

// errCursorRefused is the `v1-models-cursor` fallback fb marked with this service's 400 to a cursor
// parseCursor refuses (CursorRefusedBody, under noStore as handleEndpointError writes it).
func errCursorRefused(fb error) error {
	return nodeanswer.Wrap(fb, nodeanswer.Answer{
		Kind: nodeanswer.V1ModelsCursorRefused, Status: 400, Body: []byte(CursorRefusedBody), CacheControl: handlerErrorCacheControl,
	})
}
