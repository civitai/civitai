package v1models

import (
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/inputschema"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The list's answers to a request the app certainly refuses, with the app's own body, byte for byte
// (operator decision 2026-12-01 for `/api/v1/models`: "Node's exact error body"), each behind its own
// switch:
//
//   - Config.AnswerMalformed (FEED_GO_V1_MODELS_ANSWER_MALFORMED): a query modelsEndpointSchema
//     refuses, answered with the handler's `res.status(400).json({ error: parsedParams.error })`, written
//     right after its authedOnly 401 and before anything else it reads (so under the wrapper's
//     Cache-Control). zod reports every issue of every key, in shape order, so the body is written only
//     when every key the query names is decided here (schemaIssues): each issue is the schema's own
//     object, projected into schemas.json (modelsEndpointIssues), and a key whose issue this service
//     cannot name exactly leaves the request handed back. Only a query that would otherwise be handed
//     back is marked, so an answer this service already writes (the authedOnly 401, issues.go's 400s)
//     stands.
//   - Config.AnswerCursor (FEED_GO_V1_MODELS_ANSWER_CURSOR): a database-path cursor parseCursor
//     (src/server/utils/pagination-helpers.ts) certainly refuses, answered with its BAD_REQUEST message
//     as handleEndpointError writes it: `{"message":…}` under noStore (cursorRefusedMessage).

// The array keys of modelsEndpointSchema: a repeated query key is an array they may accept.
var schemaArrayKeys = map[string]bool{
	"types": true, "status": true, "baseModels": true, "ids": true, "modelVersionIds": true,
	"allowCommercialUse": true, "fileFormats": true, "collectionItemStatus": true,
	"excludedModelIds": true, "excludedUserIds": true, "excludedTagIds": true, "excludedImageIds": true,
}

// schemaRefusedString are the keys whose schema refuses every string: z.number() and z.boolean() keys,
// and the array keys a lone string cannot be (z.array, z.enum(…).array()).
var schemaRefusedString = map[string]bool{
	"browsingLevel": true, "collectionId": true, "collectionTagId": true,
	"allowNoCredit": true, "allowDerivatives": true, "allowDifferentLicense": true,
	"pending": true, "disablePoi": true, "disableMinor": true, "isFeatured": true, "poiOnly": true, "minorOnly": true,
	"downloadDisabled": true,
	"excludedModelIds": true, "excludedUserIds": true, "excludedTagIds": true, "excludedImageIds": true,
	"fileFormats": true, "collectionItemStatus": true,
}

// schemaEnums are the enum keys, read by the values their issue lists (listIssueTexts.values).
var schemaEnums = map[string]bool{
	"sort": true, "period": true, "periodMode": true, "types": true, "status": true,
	"checkpointType": true, "availability": true,
}

// schemaBooleans are the booleanString keys: z.boolean().or(z.stringbool()).or(z.number()), whose only
// arm a string can pass is stringbool.
var schemaBooleans = map[string]bool{
	"nsfw": true, "primaryFileOnly": true, "favorites": true, "hidden": true, "needsReview": true,
	"earlyAccess": true, "paidAccess": true, "hidePaid": true, "onSale": true, "supportsGeneration": true,
	"fromPlatform": true, "followed": true, "newCreators": true, "archived": true,
}

// schemaStrings are the keys whose schema takes any one string: z.string(), keysetCursorSchema (its
// z.string() arm), and baseModels' union with z.string().
var schemaStrings = map[string]bool{
	"cursor": true, "query": true, "tag": true, "tagname": true, "user": true, "username": true, "baseModels": true,
}

// itemEnumValues are the enum arrays' element values, as the app's schema lists them.
var itemEnumValues = map[string]map[string]bool{
	"fileFormats":          inputschema.Get(inputschema.AllModels).ItemEnum("fileFormats"),
	"collectionItemStatus": inputschema.Get(inputschema.AllModels).ItemEnum("collectionItemStatus"),
	"allowCommercialUse":   commercialUses,
}

// schemaIssues are the issues modelsEndpointSchema reports for a query, in the order zod reports them,
// and whether every one is decided here: false when a key's verdict, or the text of its issue, is not
// read here as the app reads it (a value Number() or stringbool may read another way, a key named
// after an Object.prototype member, an issue text the projection lacks).
func schemaIssues(params []feed.QueryParam) ([]listIssue, bool) {
	var out []listIssue
	for _, p := range params {
		if feed.JSObjectPrototypeKey(p.Key) {
			return nil, false
		}
		if _, inSchema := listIssueTexts.order[p.Key]; !inSchema {
			// zod drops a key outside the schema.
			continue
		}
		texts, ok := keyIssues(p.Key, p.Values)
		if !ok {
			return nil, false
		}
		for _, t := range texts {
			out = append(out, listIssue{key: p.Key, text: t})
		}
	}
	// Shape order; one key's elements keep their index order.
	slices.SortStableFunc(out, func(a, b listIssue) int {
		return listIssueTexts.order[a.key] - listIssueTexts.order[b.key]
	})
	return out, true
}

// keyIssues are one key's issues (none: the schema accepts its values), and whether they are decided.
func keyIssues(key string, v []string) ([]string, bool) {
	text := func(t string) ([]string, bool) { return []string{t}, t != "" }
	if len(v) == 0 {
		return nil, false
	}
	if len(v) > 1 && !schemaArrayKeys[key] {
		return text(listIssueTexts.repeated[key])
	}
	if len(v) > 1 || key == "ids" || key == "modelVersionIds" || key == "allowCommercialUse" {
		return itemIssues(key, v)
	}
	s := v[0]
	switch {
	case schemaRefusedString[key]:
		return text(listIssueTexts.invalid[key])
	case schemaStrings[key]:
		return nil, true
	case schemaEnums[key]:
		set := listIssueTexts.values[key]
		if len(set) == 0 {
			return nil, false
		}
		if set[s] {
			return nil, true
		}
		return text(listIssueTexts.invalid[key])
	case schemaBooleans[key]:
		if !boolDecided(s) {
			return nil, false
		}
		if _, ok := stringbool(s); ok {
			return nil, true
		}
		return text(listIssueTexts.invalid[key])
	}
	n, decided := jsNumber(s)
	if !decided || math.IsInf(n, 0) {
		return nil, false
	}
	switch key {
	case "limit":
		// z.preprocess(Number, z.number().min(0).max(100)).
		switch {
		case math.IsNaN(n):
			return text(listIssueTexts.invalid[key])
		case n > 100:
			return text(listIssueTexts.bounds["limitTooBig"])
		case n < 0:
			return text(listIssueTexts.bounds["limitTooSmall"])
		}
		return nil, true
	case "page":
		// z.preprocess(Number, z.number().min(1)).
		switch {
		case math.IsNaN(n):
			return text(listIssueTexts.invalid[key])
		case n < 1:
			return text(listIssueTexts.bounds["pageTooSmall"])
		}
		return nil, true
	case "rating":
		// z.preprocess(Number, z.number()).
		if math.IsNaN(n) {
			return text(listIssueTexts.invalid[key])
		}
		return nil, true
	}
	return nil, false
}

// itemIssues are an array key's issues, one per element it refuses, at that element's index. `ids` and
// `modelVersionIds` (commaDelimitedNumberArray) split one value on commas and Number() each part;
// `allowCommercialUse` takes a lone empty value as undefined and wraps one value in an array; the
// excluded lists refuse every element (a string where a number is wanted).
func itemIssues(key string, v []string) ([]string, bool) {
	var out []string
	add := func(i int) bool {
		head, ok := listIssueTexts.itemHead[key]
		if !ok {
			return false
		}
		out = append(out, head+strconv.Itoa(i)+listIssueTexts.itemTail[key])
		return true
	}
	switch key {
	case "types", "status":
		// A repeated key with an element outside the enum: the union's one issue, its array arm listing
		// each bad element at its index.
		set := listIssueTexts.values[key]
		if len(set) == 0 {
			return nil, false
		}
		var bad []int
		for i, s := range v {
			if !set[s] {
				bad = append(bad, i)
			}
		}
		if len(bad) == 0 {
			return nil, true
		}
		e, ok := listIssueTexts.enumArray[key]
		if !ok {
			return nil, false
		}
		return []string{e.text(bad)}, true
	case "baseModels":
		return nil, true
	case "ids", "modelVersionIds":
		parts := v
		if len(v) == 1 {
			parts = strings.Split(v[0], ",")
		}
		for i, s := range parts {
			n, decided := jsNumber(s)
			if !decided || math.IsInf(n, 0) {
				return nil, false
			}
			if math.IsNaN(n) && !add(i) {
				return nil, false
			}
		}
		return out, true
	case "allowCommercialUse":
		if len(v) == 1 && v[0] == "" {
			return nil, true
		}
	case "excludedModelIds", "excludedUserIds", "excludedTagIds", "excludedImageIds":
		for i := range v {
			if !add(i) {
				return nil, false
			}
		}
		return out, true
	}
	set, ok := itemEnumValues[key]
	if !ok {
		return nil, false
	}
	for i, s := range v {
		if !set[s] && !add(i) {
			return nil, false
		}
	}
	return out, true
}

// jsNumber is Number(s), decided for ASCII s only: JS's ASCII whitespace trimmed, an empty string 0,
// a text jsNumberRE does not match NaN, Infinity infinite, a 0x / 0o / 0b literal or a decimal its
// value.
func jsNumber(s string) (float64, bool) {
	if !feed.IsASCII(s) {
		return 0, false
	}
	t := strings.Trim(s, "\t\n\v\f\r ")
	switch {
	case t == "":
		return 0, true
	case !jsNumberRE.MatchString(t):
		return math.NaN(), true
	case strings.HasSuffix(t, "Infinity"):
		if strings.HasPrefix(t, "-") {
			return math.Inf(-1), true
		}
		return math.Inf(1), true
	}
	if len(t) > 2 && t[0] == '0' && strings.ContainsRune("xXoObB", rune(t[1])) {
		base := map[byte]int{'x': 16, 'X': 16, 'o': 8, 'O': 8, 'b': 2, 'B': 2}[t[1]]
		n, err := strconv.ParseUint(t[2:], base, 64)
		if err != nil {
			return 0, false
		}
		return float64(n), true
	}
	n, err := strconv.ParseFloat(t, 64)
	if err != nil {
		return 0, false
	}
	return n, true
}

// boolDecided reports whether stringbool's reading of s is the one made here: printable ASCII with no
// whitespace (JS lowercases no non-ASCII letter onto one of its words' letters, but whether stringbool
// trims is not read here).
func boolDecided(s string) bool {
	for i := 0; i < len(s); i++ {
		if c := s[i]; c <= ' ' || c > '~' {
			return false
		}
	}
	return true
}

// malformedAnswer marks fb, the fallback a list query would be handed back with, with the schema's 400
// when Config.AnswerMalformed may answer it: no answer already stands (an authedOnly 401, issues.go's
// 400), the handler's authedOnly 401 does not come first (a key it refuses a caller on, wherever it is
// in the query: the parse may have stopped at an earlier key), and the schema refuses the query with
// issues every one of which is decided here.
func malformedAnswer(params []feed.QueryParam, ports ListPorts, fb error) error {
	if _, answered := nodeanswer.From(fb); answered {
		return fb
	}
	for _, p := range params {
		if authedOnly[p.Key] && !ports.OwnList {
			return fb
		}
	}
	issues, decided := schemaIssues(params)
	if !decided || len(issues) == 0 {
		return fb
	}
	texts := make([]string, len(issues))
	for i, is := range issues {
		texts[i] = is.text
	}
	body, ok := nodeanswer.ZodErrorBody(texts)
	if !ok {
		return fb
	}
	return nodeanswer.Wrap(fb, nodeanswer.Answer{Kind: nodeanswer.V1ModelsMalformed, Status: 400, Body: body})
}

// cursorRefusedMessage is parseCursor's throwBadRequestError message for a string cursor over fields,
// when it certainly throws one this service can write exactly; "" otherwise. In parseCursor's order: a
// cursor keysetCursorSchema turns into a Date is a scalar, refused for a multi-field sort (every model
// sort has a tiebreak); a token count other than the sort's; then each token in turn, the first that
// throws deciding the message. A date-branch token (one holding a `-` that is not
// NUMERIC_CURSOR_TOKEN) is read only where dayjsUTC reads it as dayjs.utc does (a valid date: the next
// token); any other reading of it leaves the cursor undecided. A numeric-branch token is parseInt's:
// NaN, or outside CURSOR_MIN (0) .. INT4_MAX, throws with the token quoted in the message, which is
// written only for a printable-ASCII token.
func cursorRefusedMessage(fields []sortField, cursor string) string {
	n := strconv.Itoa(len(fields))
	if len(fields) != 1 && isoStrictCursor.MatchString(cursor) {
		return "Invalid cursor: expected " + n + " value(s) for this sort, received 1"
	}
	values := strings.Split(cursor, "|")
	if len(values) != len(fields) {
		return "Invalid cursor: expected " + n + " value(s) for this sort, received " + strconv.Itoa(len(values))
	}
	for _, v := range values {
		if strings.Contains(v, "-") && !numericCursorToken.MatchString(v) {
			if _, ok := dayjsUTC(normalizeCursorTimestamp(v)); ok {
				continue
			}
			return ""
		}
		refused, decided := parseIntRefused(v)
		if !decided {
			return ""
		}
		if refused == "" {
			continue
		}
		for i := 0; i < len(v); i++ {
			if c := v[i]; c < 0x20 || c > 0x7e {
				return ""
			}
		}
		return "Invalid cursor: " + refused + ` "` + v + `"`
	}
	return ""
}

// parseIntRefused is parseCursor's numeric branch over token v: "unparseable numeric value" when
// parseInt(v, 10) is NaN, "numeric value out of range" when it is below 0 or above INT4_MAX, "" when it
// is read. parseInt skips leading whitespace (decided here for ASCII whitespace: a token whose first
// character past it is not ASCII is undecided), reads an optional sign and the digits after it.
func parseIntRefused(v string) (string, bool) {
	s := strings.TrimLeft(v, "\t\n\v\f\r ")
	if s != "" && s[0] >= 0x80 {
		return "", false
	}
	neg := false
	if s != "" && (s[0] == '+' || s[0] == '-') {
		neg = s[0] == '-'
		s = s[1:]
	}
	end := 0
	for end < len(s) && s[end] >= '0' && s[end] <= '9' {
		end++
	}
	if end == 0 {
		return "unparseable numeric value", true
	}
	if neg && strings.Trim(s[:end], "0") != "" {
		return "numeric value out of range", true
	}
	if d := strings.TrimLeft(s[:end], "0"); len(d) > 10 || (len(d) == 10 && d > "2147483647") {
		return "numeric value out of range", true
	}
	return "", true
}

// errCursorRefused is the `v1-models-cursor` fallback fb marked with parseCursor's 400 as
// handleEndpointError writes it (`{"message":…}` under noStore).
func errCursorRefused(fb error, message string) error {
	return nodeanswer.Wrap(fb, nodeanswer.Answer{
		Kind: nodeanswer.V1ModelsCursorRefused, Status: 400, Body: cursorRefusedBody(message), CacheControl: handlerErrorCacheControl,
	})
}

// cursorRefusedBody is JSON.stringify({ message }) for a printable-ASCII message: only `"` and `\` are
// escaped.
func cursorRefusedBody(message string) []byte {
	var b strings.Builder
	b.WriteString(`{"message":"`)
	for i := 0; i < len(message); i++ {
		if c := message[i]; c == '"' || c == '\\' {
			b.WriteByte('\\')
		}
		b.WriteByte(message[i])
	}
	b.WriteString(`"}`)
	return []byte(b.String())
}
