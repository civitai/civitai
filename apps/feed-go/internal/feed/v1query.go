package feed

import (
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/inputschema"
	"github.com/civitai/civitai/apps/feed-go/internal/jskeys"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// QueryParam is one key of Next's `req.query`: its values in order (a repeated key collects them).
type QueryParam struct {
	Key    string
	Values []string
}

// V1Input is the `/api/v1/images` query (imagesEndpointSchema in src/server/schema/images-endpoint.schema.ts)
// for the supported subset, after the schema's defaults and transforms.
type V1Input struct {
	Limit          int // 0-200, default 100
	Page           int // 0 = absent (falsy)
	PostID         int
	ModelID        int
	ModelVersionID int
	UserID         int
	Username       string // "" = absent (falsy)
	Period         string
	Sort           string
	// HotAsReactions is a `sort=Hot` read as Most Reactions (V1Ports.HotAsReactions; Sort is then
	// SortMostReactions): what the app's handler searches while `imageHotSort` is off for the request
	// (withHotSortGate). Only that evaluation makes the answer the app's, so the caller confirms the
	// flag is off for the request's viewer before answering, or hands the request back.
	HotAsReactions bool
	// BrowsingLevel and Nsfw are the schema's two maturity inputs; nil = undefined.
	BrowsingLevel *int
	Nsfw          *int
	Cursor        string // "" = none (the REST cursor always parses as a string)
	Type          string // "" = none
	RequiringMeta bool
	// IDs is the `ids` batch as sent (duplicates kept; 1 to imageIDsBatchMax positive ids). A batch
	// takes the legacy Postgres path (runImageSearch's useLegacyMethod).
	IDs []int
	// ImageID is `imageId` (0 = absent; read only with V1Ports.ImageID). It takes the legacy Postgres
	// path too, as does a ModelID without a ModelVersionID (V1Ports.ModelOnly): Legacy.
	ImageID int
	// WithMeta adds each image's cached `meta`; FlatMeta is `flatMeta` (nil = undefined: flat on the
	// feed path, wrapped as `{id, meta}` on the legacy path).
	WithMeta bool
	FlatMeta *bool
	// Tags is `tags` as sent (order and repeats kept; read only with V1Ports.Tags): the tag inclusion
	// filter, before enforceBlockedBrowsingTags strips the blocked ones.
	Tags []int
	// BaseModels is `baseModels` as sent, each name trimmed (order and repeats kept; read only with
	// V1Ports.BaseModels): only images with a resource on one of these base models.
	BaseModels []string
	// WithTags is `withTags=true` (read only with V1Ports.WithTags): each image's `tags`, as
	// `{ id, name }`.
	WithTags bool
	// Query is req.query in Object.keys order, for nextPage.
	Query []QueryParam
}

// V1Ports are the switches of the `/api/v1/images` shapes ported behind one (DESIGN.md §13.2.1). Off,
// the shape falls back with the reason it had before its port.
type V1Ports struct {
	// ImageID is FEED_GO_V1_IMAGES_SERVE_IMAGE_ID: answer an `imageId` on the legacy path instead of the
	// `v1-image-id` fallback.
	ImageID bool
	// ModelOnly is FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY: answer a `modelId` without a `modelVersionId` on
	// the legacy path instead of the `v1-model-only` fallback.
	ModelOnly bool
	// UnknownKeys is FEED_GO_V1_IMAGES_IGNORE_UNKNOWN_KEYS: ignore a key outside the schema, as zod
	// strips it (it stays in Query, so nextPage keeps it as req.query does), instead of the
	// `input-unknown-key` fallback: v1-models' policy.
	UnknownKeys bool
	// Tags is FEED_GO_V1_IMAGES_SERVE_TAGS: answer a `tags` filter (blocked tags stripped) instead of
	// the `v1-tags` fallback.
	Tags bool
	// BaseModels is FEED_GO_V1_IMAGES_SERVE_BASE_MODELS: answer a `baseModels` filter instead of the
	// `v1-base-models` fallback.
	BaseModels bool
	// WithTags is FEED_GO_V1_IMAGES_SERVE_WITH_TAGS: answer `withTags=true` (each image's tags) instead
	// of the `v1-with-tags` fallback.
	WithTags bool
	// RepeatedFilters is FEED_GO_V1_IMAGES_SERVE_REPEATED_FILTERS: read a repeated `tags`, `ids` or
	// `baseModels` as the schema reads req.query's array (each element one part: no comma split, a
	// baseModels element not trimmed) instead of the `v1-input-duplicate` fallback. Each filter is
	// still behind its own switch (Tags, BaseModels; `ids` has none).
	RepeatedFilters bool
	// UnmappedSorts is FEED_GO_V1_IMAGES_SERVE_UNMAPPED_SORTS: read `Random` and `Recently Added`
	// (ImageSort values the feed does not serve) instead of the `v1-sort` fallback, so the feed mapper
	// refuses them as the app's does; the legacy path falls back `v1-sort-legacy`.
	UnmappedSorts bool
	// HotAsReactions is FEED_GO_V1_IMAGES_SERVE_HOT_AS_REACTIONS: read `sort=Hot` as Most Reactions,
	// marked on V1Input.HotAsReactions, instead of the `v1-sort` fallback. The parse cannot know the
	// flag that decides it: the caller answers only once `imageHotSort` is known off for the viewer.
	HotAsReactions bool
	// AnswerRepeatedKey, AnswerInputBool, AnswerSort and AnswerBaseModels are
	// FEED_GO_V1_IMAGES_ANSWER_REPEATED_KEY, _ANSWER_INPUT_BOOL, _ANSWER_SORT and _ANSWER_BASE_MODELS:
	// mark the route's 400 (v1InvalidAnswer) for one kind of schema issue each, instead of its
	// fallback (`v1-input-duplicate`, `v1-input-bool`, `v1-sort`, `v1-base-models`).
	AnswerRepeatedKey bool
	AnswerInputBool   bool
	AnswerSort        bool
	AnswerBaseModels  bool
	// AnswerInputNumber is FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER: mark the route's 400 for a number key
	// Number() reads as NaN (numericString's custom issue, browsingLevel's invalid_type) and for a
	// plain integer outside limit's or browsingLevel's range, instead of `v1-input-number`. Any other
	// spelling Number() reads (a fraction, an exponent, a sign) is not decided here: handed back
	// (`v1-input-number-other` when no issue is recorded), unless AnswerInputFraction or
	// AnswerInputSpelling decides it.
	AnswerInputNumber bool
	// AnswerInputUsername, AnswerInputPeriod and AnswerInputType are
	// FEED_GO_V1_IMAGES_ANSWER_INPUT_USERNAME, _PERIOD and _TYPE: mark the route's 400 for a username
	// outside its pattern, a period outside MetricTimeframe and a type outside MediaType, instead of
	// `v1-input-username`, `v1-input-period`, `v1-input-type`.
	AnswerInputUsername bool
	AnswerInputPeriod   bool
	AnswerInputType     bool
	// AnswerInputIDs is FEED_GO_V1_IMAGES_ANSWER_INPUT_IDS: mark the route's 400 for `ids` parts Number()
	// reads as NaN or as an integer below 1, and for more than IMAGE_IDS_BATCH_MAX parts, instead of
	// `v1-input-ids`. Any other spelling is handed back, unless AnswerInputFraction or
	// AnswerInputSpelling decides it.
	AnswerInputIDs bool
	// AnswerInputFraction is FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION: widens AnswerInputNumber and
	// AnswerInputIDs (each for its own keys, only while on) to a value spelled as a decimal fraction
	// (`1.5`, `.5`, `5.`, `-0.0`; no exponent): browsingLevel's `.int()` issue for a non-integer, an `ids`
	// part's `ids.int`, and limit's, browsingLevel's or an `ids` part's range issue for the number it
	// reads as. A fraction the schema takes (`page=1.5`, `limit=2.5`: numericString has no `.int()`) is
	// handed back `v1-input-fraction-other`. Counted on the `input-fraction` port.
	AnswerInputFraction bool
	// AnswerInputSpelling is FEED_GO_V1_IMAGES_ANSWER_INPUT_SPELLING: the same widening for `Infinity`
	// (signed or not: z.number()'s non-finite issue), an exponent (`1e2`, `1E2`, `.5e1`, `1e400` read as
	// Infinity) and an unsigned 0x / 0o / 0b literal. A value the schema takes is handed back
	// `v1-input-spelling-other`. Counted on the `input-spelling` port.
	AnswerInputSpelling bool
	// AnswerTags is FEED_GO_V1_IMAGES_ANSWER_TAGS (with Tags): mark the route's 400 for `tags` parts
	// Number() reads as NaN, instead of `v1-tags`. A part the schema takes that this service does not
	// serve (0, a negative, a sign) is handed back.
	AnswerTags bool
	// AnswerDateCursor is FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR (with FEED_GO_V1_IMAGES_ANSWER_CURSOR):
	// a feed-path cursor in keysetCursorSchema's Date spelling carries the app's 400 too
	// (AssertFeedOffsetCursorWith): toISOString of the Date it parses to is the cursor as sent.
	AnswerDateCursor bool
	// AnswerInputRouting is FEED_GO_V1_IMAGES_ANSWER_INPUT_ROUTING: a routing check this service hands
	// back (`v1-user-zero`, `v1-image-id` for a `userId` / `imageId` reading as 0, NaN included,
	// `v1-model-only`, `v1-with-tags`) no longer stops the parse: the app's handler writes the schema's
	// 400 before it routes, so a query whose issues are each answered carries that 400 (counted on the
	// `input-routing` port too). With no issue the query is handed back under the routing check's
	// reason, as before. Alone it answers nothing.
	AnswerInputRouting bool
}

// AnswersInput reports whether any schema-issue answer is on (nodeanswer.V1ImagesInputInvalid is
// marked only then).
func (p V1Ports) AnswersInput() bool {
	return p.AnswerRepeatedKey || p.AnswerInputBool || p.AnswerSort || p.AnswerBaseModels ||
		p.AnswerInputNumber || p.AnswerInputUsername || p.AnswerInputPeriod || p.AnswerInputType ||
		p.AnswerInputIDs || p.AnswerTags || p.AnswerInputFraction || p.AnswerInputSpelling
}

// Legacy is runImageSearch's useLegacyMethod on this route (`postOrder` is the posts route's only):
// an `ids` batch, a truthy `imageId`, or a truthy `modelId` without a truthy `modelVersionId` read
// getAllImages itself instead of the feed.
func (in *V1Input) Legacy() bool {
	return len(in.IDs) > 0 || in.ImageID != 0 || (in.ModelID != 0 && in.ModelVersionID == 0)
}

// imageIDsBatchMax is IMAGE_IDS_BATCH_MAX (src/server/common/constants.ts): the most ids one `ids`
// batch may name.
const imageIDsBatchMax = 100

// v1Schema is imagesEndpointSchema's allow-list and defaults (why: the inputschema package doc); `token`,
// the API key Resolve hands to the app, is also allowed.
var v1Schema = inputschema.Get(inputschema.ImagesEndpoint)

// V1SchemaKey reports whether k is a key of /api/v1/images' query schema.
func V1SchemaKey(k string) bool { return v1Schema.Has(k) }

var v1TransportKeys = map[string]bool{"token": true}

// v1Defaults are imagesEndpointSchema's defaults, decoded once at package init.
var v1Defaults = struct{ period, sort string }{
	period: v1Schema.DefaultString("period"), sort: v1Schema.DefaultString("sort"),
}

// v1BaseModelNames are the names `baseModels` may hold (commaDelimitedEnumArray([...baseModels]):
// the base model record names, as the app's own schema projection lists them).
var v1BaseModelNames = v1Schema.ItemEnum("baseModels")

// v1ParsedKeys are the schema keys ParseV1 reads: every one (TestInputKeyLedger), so a key added to
// the schema must be ported or made a fallback.
var v1ParsedKeys = []string{
	"limit", "page", "postId", "modelId", "modelVersionId", "imageId", "ids", "username", "userId",
	"period", "sort", "nsfw", "browsingLevel", "tags", "cursor", "type", "baseModels", "withMeta",
	"requiringMeta", "flatMeta", "withTags",
}

var (
	v1Periods  = map[string]bool{"Day": true, "Week": true, "Month": true, "Year": true, "AllTime": true}
	v1Types    = map[string]bool{"image": true, "video": true, "audio": true}
	digitsRE   = regexp.MustCompile(`^[0-9]{1,10}$`)
	usernameRE = regexp.MustCompile(`^[A-Za-z0-9_]*$`)
)

// v1Sorts are the ImageSort values the feed service serves. Every other sort is answered with a 400 on
// this route (the mapper's `sort:` refusal), so it is never sampled; it falls back here.
var v1Sorts = map[string]bool{
	SortMostReactions: true, SortMostComments: true, SortMostCollected: true, SortNewest: true, SortOldest: true,
}

// nsfwLevelMapDeprecated (src/shared/constants/browsingLevel.constants.ts).
var nsfwDeprecatedLevels = map[string]int{
	"None":    browsing.PG,
	"Soft":    browsing.PG | browsing.PG13,
	"Mature":  browsing.PG | browsing.PG13 | browsing.R,
	"X":       browsing.PG | browsing.PG13 | browsing.R | browsing.X | browsing.XXX,
	"Blocked": browsing.Blocked,
}

// zod's stringbool defaults, compared case-insensitively.
var (
	stringboolTrue  = map[string]bool{"true": true, "1": true, "yes": true, "on": true, "y": true, "enabled": true}
	stringboolFalse = map[string]bool{"false": true, "0": true, "no": true, "off": true, "n": true, "disabled": true}
)

// ParseSearch splits a raw query string as URLSearchParams does (`&`-separated, `+` as a space,
// percent-decoding), then collects it the way Next builds `req.query` (searchParamsToUrlQuery: a
// repeated key becomes an array, in first-seen key order). A malformed escape or a non-UTF-8 value
// falls back: URLSearchParams and Node's querystring disagree there.
func ParseSearch(raw string) ([]QueryParam, error) {
	return parseSearch(raw, decodeStrict)
}

// ParseSearchLenient is ParseSearch with a `%` not followed by two hex digits kept as it is, as
// URLSearchParams' percent-decode keeps it (civitai.com 2026-12-01: `/api/v1/models` read the cursor
// token `a%%2041` as `a% 41`, `%41%2` as `A%2`, `%` as `%`, `a%zz` as `a%zz`). A value whose decoded bytes are not UTF-8 still
// falls back: the two decoders replace invalid sequences differently.
func ParseSearchLenient(raw string) ([]QueryParam, error) {
	return parseSearch(raw, decodeLenient)
}

// ParseSearchReplacing is ParseSearchLenient with decoded bytes that are not UTF-8 read as
// URLSearchParams reads them: its percent-decode is followed by "UTF-8 decode without BOM", which
// replaces each maximal invalid subpart with U+FFFD (DecodeUTF8WHATWG; civitai.com 2026-12-02:
// `/api/v1/models?zz=%E2%82x%F0%9F%98%ED%A0%80` echoed `zz` in nextPage as
// `%EF%BF%BDx%EF%BF%BD%EF%BF%BD%EF%BF%BD%EF%BF%BD`). A pair holding a raw byte outside ASCII (no
// escape) still falls back: what the app reads for one depends on how the request line was decoded
// before the URL parser saw it, which is not decided here.
func ParseSearchReplacing(raw string) ([]QueryParam, error) {
	return parseSearch(raw, decodeReplacing)
}

// decodeMode is how formDecode reads what the strict decoder refuses.
type decodeMode int

const (
	// decodeStrict: a malformed escape, or decoded bytes that are not UTF-8, fall back.
	decodeStrict decodeMode = iota
	// decodeLenient: a `%` not followed by two hex digits is kept; bytes that are not UTF-8 fall back.
	decodeLenient
	// decodeReplacing: decodeLenient, and decoded bytes that are not UTF-8 are read as WHATWG reads them.
	decodeReplacing
)

func parseSearch(raw string, mode decodeMode) ([]QueryParam, error) {
	raw = strings.TrimPrefix(raw, "?")
	var out []QueryParam
	index := map[string]int{}
	for _, seg := range strings.Split(raw, "&") {
		if seg == "" {
			continue
		}
		k, v, _ := strings.Cut(seg, "=")
		key, err := formDecode(k, mode)
		if err != nil {
			return nil, err
		}
		val, err := formDecode(v, mode)
		if err != nil {
			return nil, err
		}
		if i, ok := index[key]; ok {
			out[i].Values = append(out[i].Values, val)
			continue
		}
		index[key] = len(out)
		out = append(out, QueryParam{Key: key, Values: []string{val}})
	}
	return objectKeyOrder(out), nil
}

func formDecode(s string, mode decodeMode) (string, error) {
	s = strings.ReplaceAll(s, "+", " ")
	if !strings.Contains(s, "%") {
		if !utf8.ValidString(s) {
			return "", fallback.New("v1-query-encoding")
		}
		return s, nil
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			b.WriteByte(s[i])
			continue
		}
		if i+2 >= len(s) || !isHex(s[i+1]) || !isHex(s[i+2]) {
			if mode != decodeStrict {
				b.WriteByte('%')
				continue
			}
			return "", fallback.New("v1-query-encoding")
		}
		n, _ := strconv.ParseUint(s[i+1:i+3], 16, 8)
		b.WriteByte(byte(n))
		i += 2
	}
	out := b.String()
	if !utf8.ValidString(out) {
		if mode == decodeReplacing && asciiOnly(s) {
			return DecodeUTF8WHATWG(out), nil
		}
		return "", fallback.New("v1-query-encoding")
	}
	return out, nil
}

// asciiOnly reports whether s holds no byte outside ASCII.
func asciiOnly(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// DecodeUTF8WHATWG is the Encoding Standard's UTF-8 decoder (https://encoding.spec.whatwg.org/#utf-8-decoder)
// in replacement mode, as URLSearchParams (and every WHATWG "UTF-8 decode") reads bytes: a byte that
// cannot start a sequence, and each maximal prefix of a sequence that is cut short (by a byte outside the
// range the next position allows, or by the end), is one U+FFFD; the byte that cut it short is read
// again. Go's own decoders differ: utf8.DecodeRune yields one U+FFFD per byte of a truncated sequence,
// strings.ToValidUTF8 one per run.
func DecodeUTF8WHATWG(b string) string {
	var out strings.Builder
	out.Grow(len(b))
	var cp rune
	needed, seen := 0, 0
	lower, upper := byte(0x80), byte(0xBF)
	for i := 0; i < len(b); i++ {
		c := b[i]
		if needed == 0 {
			switch {
			case c <= 0x7F:
				out.WriteByte(c)
			case c >= 0xC2 && c <= 0xDF:
				needed, cp = 1, rune(c&0x1F)
			case c >= 0xE0 && c <= 0xEF:
				if c == 0xE0 {
					lower = 0xA0
				}
				if c == 0xED {
					upper = 0x9F
				}
				needed, cp = 2, rune(c&0x0F)
			case c >= 0xF0 && c <= 0xF4:
				if c == 0xF0 {
					lower = 0x90
				}
				if c == 0xF4 {
					upper = 0x8F
				}
				needed, cp = 3, rune(c&0x07)
			default:
				out.WriteRune(utf8.RuneError)
			}
			continue
		}
		if c < lower || c > upper {
			// The sequence is cut short: one U+FFFD for it, and this byte is read again.
			cp, needed, seen = 0, 0, 0
			lower, upper = 0x80, 0xBF
			out.WriteRune(utf8.RuneError)
			i--
			continue
		}
		lower, upper = 0x80, 0xBF
		cp = cp<<6 | rune(c&0x3F)
		seen++
		if seen == needed {
			out.WriteRune(cp)
			cp, needed, seen = 0, 0, 0
		}
	}
	if needed != 0 {
		// Cut short by the end.
		out.WriteRune(utf8.RuneError)
	}
	return out.String()
}

func isHex(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

// objectKeyOrder is Object.keys order (jskeys.Order).
func objectKeyOrder(params []QueryParam) []QueryParam {
	return jskeys.Order(params, func(p QueryParam) string { return p.Key })
}

// JSObjectPrototypeKey reports whether a query key is named after a property a plain JavaScript
// object inherits from Object.prototype (or is `__proto__`). Next builds req.query on a plain object,
// so such a key is not an ordinary unknown key there: the others become own properties holding
// [function, value], and `__proto__` replaces the object's prototype (later keys named after an
// Array.prototype member, such as `sort`, then read arrays; req.query's later copies drop the key
// itself). ParseV1With and v1models.ParseListWith keep it falling back.
func JSObjectPrototypeKey(k string) bool { return jsObjectPrototypeKeys[k] }

// jsObjectPrototypeKeys are JSObjectPrototypeKey's names.
var jsObjectPrototypeKeys = map[string]bool{
	"__proto__": true, "constructor": true, "hasOwnProperty": true, "isPrototypeOf": true,
	"propertyIsEnumerable": true, "toLocaleString": true, "toString": true, "valueOf": true,
	"__defineGetter__": true, "__defineSetter__": true, "__lookupGetter__": true, "__lookupSetter__": true,
}

// ParseV1 is ParseV1With every port off.
func ParseV1(raw string) (*V1Input, error) { return ParseV1With(raw, V1Ports{}) }

// ParseV1With is imagesEndpointSchema.safeParse(req.query) plus the routing runImageSearch does, for
// the supported subset and the shapes ports turns on. Shapes not ported, and every input Node answers
// with a 400, fall back; with an answer switch on (V1Ports.AnswerRepeatedKey and the rest), a query
// whose only issues are of answered kinds carries the route's 400 instead (v1Issues.answer).
func ParseV1With(raw string, ports V1Ports) (*V1Input, error) {
	params, err := ParseSearch(raw)
	if err != nil {
		return nil, err
	}
	iss := &v1Issues{ports: ports}
	vals := map[string]string{}
	// arrays are the repeated keys the schema reads as arrays (ports.RepeatedFilters).
	arrays := map[string][]string{}
	for _, p := range params {
		if !v1Schema.Has(p.Key) {
			continue
		}
		if len(p.Values) > 1 {
			// An array reaches the schema member: a list for ids, tags and baseModels (each preprocess
			// keeps an array), a 400 for every other.
			dup := fallback.New("v1-input-duplicate")
			switch {
			case ports.RepeatedFilters && v1ArrayKeys[p.Key]:
				arrays[p.Key] = p.Values
			case iss.repeated(p.Key, dup):
			default:
				return iss.fail(dup)
			}
			continue
		}
		vals[p.Key] = p.Values[0]
	}
	has := func(k string) bool {
		_, ok := vals[k]
		_, arr := arrays[k]
		return ok || arr
	}

	// Shapes taking a path this service does not port (or ports behind a switch that is off).
	switch {
	case has("imageId") && !ports.ImageID:
		return iss.fail(fallback.New("v1-image-id"))
	case has("tags") && !ports.Tags:
		return iss.fail(fallback.New("v1-tags"))
	case has("baseModels") && !ports.BaseModels:
		return iss.fail(fallback.New("v1-base-models"))
	}
	// After unsupported keys so the reason names the parity gap (the app's shape counter uses this order).
	keys := make([]string, 0, len(params))
	for _, p := range params {
		keys = append(keys, p.Key)
	}
	if k, ok := v1Schema.Unknown(keys, v1TransportKeys); ok && !ports.UnknownKeys {
		return iss.fail(fallback.NewfSafe("input-unknown-key", fallback.Token(k), "%s", k))
	}
	if ports.UnknownKeys {
		// A key named after an Object.prototype member is not stripped the way zod strips other keys
		// (JSObjectPrototypeKey): those still fall back.
		for _, k := range keys {
			if jsObjectPrototypeKeys[k] && !v1Schema.Has(k) {
				return iss.fail(fallback.NewfSafe("input-unknown-key", fallback.Token(k), "%s", k))
			}
		}
	}

	// The limit's default is not in the projection (numericString's preprocess hides it); it is the
	// same constants.galleryFilterDefaults.limit as getInfiniteImagesSchema's.
	in := &V1Input{Limit: imagesDefaults.limit, Period: v1Defaults.period, Sort: v1Defaults.sort, Query: params}
	num := func(k string, dst *int) error {
		v, ok := vals[k]
		if !ok {
			return nil
		}
		n, err := v1Int(v)
		if err != nil {
			if ports.AnswerInputNumber && iss.numberIssue(k, v, err) {
				return nil
			}
			return err
		}
		*dst = n
		return nil
	}
	// In the schema's key order, so the first issue's reason is the first key's.
	for _, k := range []struct {
		key string
		dst *int
	}{
		{"limit", &in.Limit}, {"page", &in.Page}, {"postId", &in.PostID}, {"modelId", &in.ModelID},
		{"modelVersionId", &in.ModelVersionID}, {"imageId", &in.ImageID}, {"userId", &in.UserID},
	} {
		if err := num(k.key, k.dst); err != nil {
			return iss.fail(err)
		}
	}
	if in.Limit > 200 {
		fb := fallback.New("v1-input-number")
		if !ports.AnswerInputNumber || !iss.rangeIssue("limit", true, fb) {
			return iss.fail(fb)
		}
	}
	// The routing checks below (and withTags' at the end) decide nothing the schema reads: the app's
	// handler writes the schema's 400 before it routes, so with AnswerInputRouting a query with an
	// issue reads on past them (iss.route).
	if has("userId") && in.UserID == 0 {
		// `userId=0` is not nullish, so no username is looked up for the feed, while getAllImages
		// still resolves the username for the hydrate: not ported. A NaN userId reads as 0 here.
		if fb := iss.route(fallback.New("v1-user-zero")); fb != nil {
			return iss.fail(fb)
		}
	}
	if has("imageId") && in.ImageID == 0 {
		// `imageId=0` is falsy to runImageSearch (no legacy path) yet a present key to the feed query
		// mapper, which refuses it (an empty page, a 400 beside a feed cursor): not ported, so it stays
		// the shape's fallback with the switch on. A NaN imageId reads as 0 here.
		if fb := iss.route(fallback.New("v1-image-id")); fb != nil {
			return iss.fail(fb)
		}
	}
	if in.ModelID != 0 && in.ModelVersionID == 0 && !ports.ModelOnly {
		// A modelId without a version takes the legacy Postgres path (served with ports.ModelOnly).
		if fb := iss.route(fallback.New("v1-model-only")); fb != nil {
			return iss.fail(fb)
		}
	}
	if v, ok := vals["username"]; ok {
		if fb := fallback.New("v1-input-username"); !usernameRE.MatchString(v) {
			if !iss.invalid(v1IssueUsername, "username", fb) {
				return iss.fail(fb)
			}
		} else {
			in.Username = v
		}
	}
	if v, ok := vals["period"]; ok {
		if fb := fallback.New("v1-input-period"); !v1Periods[v] {
			if !iss.invalid(v1IssuePeriod, "period", fb) {
				return iss.fail(fb)
			}
		} else {
			in.Period = v
		}
	}
	if v, ok := vals["sort"]; ok {
		switch fb := fallback.New("v1-sort"); {
		case v1Sorts[v]:
			in.Sort = v
		case v == SortHot && ports.HotAsReactions:
			// withHotSortGate's rewrite, conditional on the flag the caller reads (V1Input.HotAsReactions).
			// nextPage still echoes `sort=Hot`: it is built from Query, as getNextPage reads req.query.
			in.Sort, in.HotAsReactions = SortMostReactions, true
		case v1UnmappedSorts[v] && v1IssueTexts.imageSorts[v]:
			// An ImageSort the feed does not serve: the schema takes it, and the feed mapper refuses it
			// (ServeV1; the legacy path falls back).
			if !ports.UnmappedSorts {
				return iss.fail(fb)
			}
			in.Sort = v
		case v1IssueTexts.imageSorts[v]:
			// Any other ImageSort (one the app adds later): what its feed mapper does with it is not
			// known here, so it falls back whatever the switches.
			return iss.fail(fb)
		case len(v1IssueTexts.imageSorts) > 0 && iss.invalid(v1IssueSort, "sort", fb):
		default:
			return iss.fail(fb)
		}
	}
	if v, ok := vals["nsfw"]; ok {
		if lvl, ok := nsfwDeprecatedLevels[v]; ok {
			in.Nsfw = &lvl
		} else {
			b, err := stringbool(v)
			switch {
			case err == nil:
				if b {
					lvl := browsing.NSFWLevels
					in.Nsfw = &lvl
				}
			case iss.invalid(v1IssueBool, "nsfw", err):
			default:
				return iss.fail(err)
			}
		}
	}
	if v, ok := vals["browsingLevel"]; ok {
		n, err := v1Int(v)
		switch {
		case err == nil:
			in.BrowsingLevel = &n
		case ports.AnswerInputNumber && iss.numberIssue("browsingLevel", v, err):
		default:
			return iss.fail(err)
		}
	}
	if vs, ok := arrays["ids"]; ok {
		if in.IDs, err = v1IDPartsWith(vs, iss); err != nil {
			return iss.fail(err)
		}
	} else if v, ok := vals["ids"]; ok {
		if in.IDs, err = v1IDPartsWith(strings.Split(v, ","), iss); err != nil {
			return iss.fail(err)
		}
	}
	if vs, ok := arrays["tags"]; ok {
		if in.Tags, err = v1TagPartsWith(vs, iss); err != nil {
			return iss.fail(err)
		}
	} else if v, ok := vals["tags"]; ok {
		if in.Tags, err = v1TagPartsWith(strings.Split(v, ","), iss); err != nil {
			return iss.fail(err)
		}
	}
	if vs, ok := arrays["baseModels"]; ok {
		if in.BaseModels, err = v1BaseModelParts(vs, false, iss); err != nil {
			return iss.fail(err)
		}
	} else if v, ok := vals["baseModels"]; ok {
		if in.BaseModels, err = v1BaseModelParts(strings.Split(v, ","), true, iss); err != nil {
			return iss.fail(err)
		}
	}
	in.Cursor = vals["cursor"]
	if v, ok := vals["type"]; ok {
		if fb := fallback.New("v1-input-type"); !v1Types[v] {
			if !iss.invalid(v1IssueType, "type", fb) {
				return iss.fail(fb)
			}
		} else {
			in.Type = v
		}
	}
	var withTags, flatMeta bool
	// In the schema's order (the reason is the same for each; the order only decides which key an
	// unanswered one stops at).
	for _, b := range []struct {
		key string
		dst *bool
	}{{"withMeta", &in.WithMeta}, {"requiringMeta", &in.RequiringMeta}, {"flatMeta", &flatMeta}, {"withTags", &withTags}} {
		v, ok := vals[b.key]
		if !ok {
			continue
		}
		parsed, err := stringbool(v)
		switch {
		case err == nil:
			*b.dst = parsed
		case iss.invalid(v1IssueBool, b.key, err):
			if b.key == "flatMeta" {
				// The key has no value in the parsed input: flatMeta stays undefined.
				delete(vals, "flatMeta")
			}
		default:
			return iss.fail(err)
		}
	}
	if _, ok := vals["flatMeta"]; ok {
		in.FlatMeta = &flatMeta
	}
	if withTags {
		if !ports.WithTags {
			if fb := iss.route(fallback.New("v1-with-tags")); fb != nil {
				return iss.fail(fb)
			}
		}
		in.WithTags = true
	}
	if len(iss.issues) > 0 {
		return nil, iss.answer()
	}
	if iss.routed != nil {
		return nil, iss.routed
	}
	if iss.unserved != nil {
		return nil, iss.unserved
	}
	return in, nil
}

// v1UnmappedSorts are the ImageSort values the feed mapper refuses (`sort:` in its SORTS table's
// absence), pinned by name: a sort the app adds later is not assumed to be refused (it falls back).
var v1UnmappedSorts = map[string]bool{"Random": true, "Recently Added": true}

// v1ArrayKeys are the schema keys whose preprocess keeps req.query's array for a repeated key
// (commaDelimitedNumberArray, commaDelimitedEnumArray): read with V1Ports.RepeatedFilters.
var v1ArrayKeys = map[string]bool{"ids": true, "tags": true, "baseModels": true}

// v1Int accepts the plain decimal integers numericString turns into the same integer; anything Number()
// reads otherwise (fractions, exponents, hex, blanks, signs) falls back.
func v1Int(v string) (int, error) {
	if !digitsRE.MatchString(v) {
		return 0, fallback.New("v1-input-number")
	}
	n, err := strconv.Atoi(v)
	if err != nil || n > 1<<31-1 {
		return 0, fallback.New("v1-input-number")
	}
	return n, nil
}

// v1IDParts is commaDelimitedNumberArray(z.number().int().positive().array().min(1).max(100)) for
// the spellings that read the same in Go, over its parts: the comma list's (split on `,`), or a
// repeated `ids`' elements (the schema maps Number over req.query's array as over the split list, so
// each element reads as one part). Each part trimmed, every part a plain decimal integer from 1 to
// 2^31-1. Number() reads more (hex, exponents, a fraction of .0, `+1`) and the schema takes those
// too, so they fall back rather than being refused; so do ids past int4, which zod accepts and
// Postgres then rejects.
func v1IDParts(parts []string) ([]int, error) {
	if len(parts) > imageIDsBatchMax {
		return nil, fallback.New("v1-input-ids")
	}
	ids := make([]int, 0, len(parts))
	for _, p := range parts {
		// String.prototype.trim also strips Unicode spaces; a part carrying one is not all digits
		// after this ASCII trim, so it falls back.
		n, err := v1Int(strings.Trim(p, " \t\n\v\f\r"))
		if err != nil || n < 1 {
			return nil, fallback.New("v1-input-ids")
		}
		ids = append(ids, n)
	}
	return ids, nil
}

// v1IDPartsWith is v1IDParts with AnswerInputIDs (iss.ports): more than IMAGE_IDS_BATCH_MAX parts is
// the array's one too_big issue (zod reports no element's then); a part Number() reads as NaN, or as
// an integer below 1, its element issue at its index; a part the schema takes that v1IDParts refuses
// (a sign, past int4) is unservable. Any other part is not decided here (`v1-input-ids`). Off, it is
// v1IDParts.
func v1IDPartsWith(parts []string, iss *v1Issues) ([]int, error) {
	if !iss.ports.AnswerInputIDs {
		return v1IDParts(parts)
	}
	fb := fallback.New("v1-input-ids")
	if len(parts) > imageIDsBatchMax {
		if !iss.tooManyIDs(fb) {
			return nil, fb
		}
		return nil, nil
	}
	ids := make([]int, 0, len(parts))
	for i, p := range parts {
		if n, err := v1Int(strings.Trim(p, " \t\n\v\f\r")); err == nil && n >= 1 {
			ids = append(ids, n)
			continue
		}
		var ok bool
		switch n, class := jsNumber(p); {
		case class == jsNaN:
			ok = iss.elementIssue(v1IssueIDs, "ids.nan", i, fb)
		case class == jsInt && n < 1:
			ok = iss.elementIssue(v1IssueIDs, "ids.min", i, fb)
		case class == jsInt:
			// A positive integer v1Int does not read (a sign, a run past int4): no issue, not served.
			iss.unservable(fallback.New("v1-input-ids-other"))
			ok = true
		case class == jsUndecided:
			ok = iss.spelledIDIssue(p, i, fb)
		}
		if !ok {
			return nil, fb
		}
	}
	return ids, nil
}

// v1TagPartsWith is v1TagParts with AnswerTags (iss.ports): a part Number() reads as NaN is its
// element issue at its index (z.number() takes every other finite number), and a part the schema
// takes that v1TagParts refuses (0, a negative, a sign) is unservable. Any other part is not decided
// here (`v1-tags`). Off, it is v1TagParts.
func v1TagPartsWith(parts []string, iss *v1Issues) ([]int, error) {
	if !iss.ports.AnswerTags {
		return v1TagParts(parts)
	}
	fb := fallback.New("v1-tags")
	tags := make([]int, 0, len(parts))
	for i, p := range parts {
		if n, err := v1Int(strings.Trim(p, " \t\n\v\f\r")); err == nil && n >= 1 {
			tags = append(tags, n)
			continue
		}
		var ok bool
		switch _, class := jsNumber(p); class {
		case jsNaN:
			ok = iss.elementIssue(v1IssueTags, "tags.nan", i, fb)
		case jsInt:
			iss.unservable(fallback.New("v1-tags-other"))
			ok = true
		}
		if !ok {
			return nil, fb
		}
	}
	return tags, nil
}

// numberIssue records the issue a number key's value v earns, v1Int having refused it (err, the
// key's fallback), with AnswerInputNumber: NaN is the key's NaN issue; a plain integer is limit's or
// browsingLevel's range issue when outside it, and otherwise no issue, though not served (unservable,
// `v1-input-number-other`). Any other spelling is spelledNumberIssue's: false (nothing recorded)
// when that does not decide it.
func (c *v1Issues) numberIssue(key, v string, err error) bool {
	n, class := jsNumber(v)
	switch class {
	case jsNaN:
		return c.nanIssue(key, v, err)
	case jsInt:
		switch {
		case (key == "limit" || key == "browsingLevel") && n < 0:
			return c.rangeIssue(key, false, err)
		case key == "limit" && n > 200, key == "browsingLevel" && n > 1<<31-1:
			return c.rangeIssue(key, true, err)
		}
		c.unservable(fallback.New("v1-input-number-other"))
		return true
	}
	return c.spelledNumberIssue(key, v, err)
}

// The spellings readJSNumber reads, each decided with its own switch.
type jsSpelling int

const (
	jsSpellFraction jsSpelling = iota // a decimal with a `.` and no exponent: AnswerInputFraction
	jsSpellOther                      // Infinity, an exponent, a 0x / 0o / 0b literal: AnswerInputSpelling
)

// The reasons a value of each spelling the schema takes is handed back under, with its switch on.
const (
	v1FractionOther = "v1-input-fraction-other"
	v1SpellingOther = "v1-input-spelling-other"
)

// on reports whether s's switch is on in p.
func (s jsSpelling) on(p V1Ports) bool {
	if s == jsSpellFraction {
		return p.AnswerInputFraction
	}
	return p.AnswerInputSpelling
}

// port is the label s's answers are counted on; reason the hand-back of a value the schema takes.
func (s jsSpelling) port() string {
	if s == jsSpellFraction {
		return V1PortInputFraction
	}
	return V1PortInputSpelling
}

func (s jsSpelling) reason() string {
	if s == jsSpellFraction {
		return v1FractionOther
	}
	return v1SpellingOther
}

// maxSafeInt is Number.MAX_SAFE_INTEGER: past it, `.int()` reports its own safe-integer issue ahead of
// the range's (measured), which is not modelled.
const maxSafeInt = 1<<53 - 1

// readJSNumber is Number(v) for the spellings jsNumber leaves undecided that this service models: v
// trimmed of JS's ASCII white space; a decimal with a fraction (`1.5`, `.5`, `5.`, `-.5`) or an
// exponent (`1e2`, `1E2`, `.5e1`, `1.e2`; one past float64 reads as ±Infinity, one below its least
// denormal as ±0, as Number() rounds), `Infinity` with an optional sign, or an unsigned 0x / 0o / 0b
// literal of at most 2^53-1. Go's ParseFloat rounds a decimal to the nearest double, as Number() does.
// ok is false for anything else: NaN and a plain integer (jsNumber's), a digit run past 15 digits, a
// radix literal past 2^53-1, and a value with any non-ASCII byte (String.prototype.trim also strips
// Unicode spaces, and this reads ASCII only).
func readJSNumber(v string) (f float64, spell jsSpelling, ok bool) {
	for i := 0; i < len(v); i++ {
		if v[i] >= 0x80 {
			return 0, 0, false
		}
	}
	t := strings.Trim(v, " \t\n\v\f\r")
	switch {
	case jsDecimalRE.MatchString(t):
		body := strings.TrimLeft(t, "+-")
		switch {
		case body == "Infinity":
			if t[0] == '-' {
				return math.Inf(-1), jsSpellOther, true
			}
			return math.Inf(1), jsSpellOther, true
		case strings.ContainsAny(body, "eE"):
			spell = jsSpellOther
		case strings.Contains(body, "."):
			spell = jsSpellFraction
		default:
			return 0, 0, false
		}
		f, err := strconv.ParseFloat(t, 64)
		if err != nil && !errors.Is(err, strconv.ErrRange) {
			return 0, 0, false
		}
		return f, spell, true
	case jsRadixRE.MatchString(t):
		base := map[byte]int{'x': 16, 'X': 16, 'o': 8, 'O': 8, 'b': 2, 'B': 2}[t[1]]
		n, err := strconv.ParseUint(t[2:], base, 64)
		if err != nil || n > maxSafeInt {
			return 0, 0, false
		}
		return float64(n), jsSpellOther, true
	}
	return 0, 0, false
}

// spelledNumberIssue decides a number key's value that jsNumber leaves undecided, with the switch of
// its spelling on (AnswerInputFraction, AnswerInputSpelling; readJSNumber), as the schema reads the
// number Number() makes of it (measured on zod 4.6.7): ±Infinity is the key's non-finite issue alone;
// browsingLevel's non-integer is its `.int()` issue alone, whatever its sign or size; a number below
// limit's or browsingLevel's minimum or above its maximum is that range issue; any other number the
// schema takes, unservable under the spelling's reason. false (nothing recorded) when the spelling's
// switch is off or readJSNumber does not read v, and for browsingLevel past 2^53-1 (two issues).
func (c *v1Issues) spelledNumberIssue(key, v string, fb error) bool {
	f, spell, ok := readJSNumber(v)
	if !ok || !spell.on(c.ports) {
		return false
	}
	port := spell.port()
	switch {
	case math.IsInf(f, 1):
		return c.addOn(v1IssueNumber, port, key, v1IssueTexts.infinite[key+".infinity"], fb)
	case math.IsInf(f, -1):
		return c.addOn(v1IssueNumber, port, key, v1IssueTexts.infinite[key+".negInfinity"], fb)
	case key == "browsingLevel" && f != math.Trunc(f):
		return c.addOn(v1IssueNumber, port, key, v1IssueTexts.fraction[key], fb)
	case key == "browsingLevel" && math.Abs(f) > maxSafeInt:
		return false
	case (key == "limit" || key == "browsingLevel") && f < 0:
		return c.addOn(v1IssueNumber, port, key, v1IssueTexts.rng[key+".min"], fb)
	case key == "limit" && f > 200, key == "browsingLevel" && f > 1<<31-1:
		return c.addOn(v1IssueNumber, port, key, v1IssueTexts.rng[key+".max"], fb)
	}
	c.unservable(fallback.New(spell.reason()))
	return true
}

// spelledIDIssue is spelledNumberIssue for the `ids` part p at index i (z.number().int().positive()):
// ±Infinity is its non-finite element issue, a non-integer its `ids.int` alone (whatever its sign), an
// integer of at most 2^53-1 at or below 0 (-0 included) its `ids.min`, and any other unservable under
// the spelling's reason. false when the spelling's switch is off, readJSNumber does not read p, or the
// integer is past 2^53-1 (`.int()`'s safe-integer issue: not modelled).
func (c *v1Issues) spelledIDIssue(p string, i int, fb error) bool {
	f, spell, ok := readJSNumber(p)
	if !ok || !spell.on(c.ports) {
		return false
	}
	var kind string
	switch {
	case math.IsInf(f, 1):
		kind = "ids.infinity"
	case math.IsInf(f, -1):
		kind = "ids.negInfinity"
	case f != math.Trunc(f):
		kind = "ids.int"
	case math.Abs(f) > maxSafeInt:
		return false
	case f <= 0:
		kind = "ids.min"
	default:
		c.unservable(fallback.New(spell.reason()))
		return true
	}
	return c.elementIssueOn(v1IssueIDs, spell.port(), kind, i, fb)
}

// The classes jsNumber sorts a string into.
const (
	jsUndecided = iota // a value this service does not read as Number() does
	jsNaN              // Number(v) is NaN
	jsInt              // Number(v) is the integer n, |n| < 2^53
)

var (
	jsDecimalRE = regexp.MustCompile(`^[+-]?(Infinity|([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?)$`)
	jsRadixRE   = regexp.MustCompile(`^0([xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)$`)
	jsIntRE     = regexp.MustCompile(`^[+-]?[0-9]{1,15}$`)
)

// jsNumber is Number(v)'s reading of a string, for ASCII: v is trimmed of JS's ASCII white space (a
// value with any other byte is jsUndecided: String.prototype.trim also strips Unicode spaces); the
// empty string is 0; a StringNumericLiteral (a decimal with an optional sign, fraction and exponent,
// Infinity, or an unsigned 0x / 0o / 0b literal) is a number, an integer of at most 15 digits jsInt
// and any other jsUndecided; anything else is NaN.
func jsNumber(v string) (n int, class int) {
	for i := 0; i < len(v); i++ {
		if v[i] >= 0x80 {
			return 0, jsUndecided
		}
	}
	t := strings.Trim(v, " \t\n\v\f\r")
	switch {
	case t == "":
		return 0, jsInt
	case jsIntRE.MatchString(t):
		n, err := strconv.Atoi(t)
		if err != nil {
			return 0, jsUndecided
		}
		return n, jsInt
	case jsDecimalRE.MatchString(t), jsRadixRE.MatchString(t):
		return 0, jsUndecided
	}
	return 0, jsNaN
}

// v1TagParts is commaDelimitedNumberArray() (z.number().array(), no bounds) for the spellings that
// read the same in Go, over its parts: the comma list's (split on `,`), or a repeated `tags`' elements
// (Number over each element, as over each split part; Number trims as String.prototype.trim does, so
// the same ASCII trim holds). Each part trimmed, every part a plain decimal integer from 1 to 2^31-1,
// order and repeats kept. Number() reads more (an empty part as 0, fractions, negatives, hex,
// exponents) and the schema takes those (NaN is its 400), so they stay the shape's own `v1-tags`
// fallback, as do ids past int4.
func v1TagParts(parts []string) ([]int, error) {
	tags := make([]int, 0, len(parts))
	for _, p := range parts {
		n, err := v1Int(strings.Trim(p, " \t\n\v\f\r"))
		if err != nil || n < 1 {
			return nil, fallback.New("v1-tags")
		}
		tags = append(tags, n)
	}
	return tags, nil
}

// v1BaseModelParts is commaDelimitedEnumArray([...baseModels]) over parts: the comma list's, each
// trimmed (split), or a repeated `baseModels`' elements, each as sent (the preprocess keeps
// req.query's array, so an element is neither split nor trimmed). Every part must be one of the base
// model names (case-sensitive; an empty part is none), order and repeats kept. Any other part is the
// schema's 400: answered with AnswerBaseModels (one issue per such part, at its index; iss), else the
// shape's own `v1-base-models` fallback. A split part holding a byte String.prototype.trim may read
// differently from this ASCII trim (a Unicode space) is not decided here: that fallback, whatever
// the switches.
func v1BaseModelParts(parts []string, split bool, iss *v1Issues) ([]string, error) {
	names := make([]string, 0, len(parts))
	fb := fallback.New("v1-base-models")
	for i, p := range parts {
		name := p
		if split {
			if strings.ContainsFunc(p, func(r rune) bool { return r >= 0x80 }) {
				return nil, fb
			}
			name = strings.Trim(p, " \t\n\v\f\r")
		}
		if v1BaseModelNames[name] {
			names = append(names, name)
			continue
		}
		if !iss.baseModelItem(i, fb) {
			return nil, fb
		}
	}
	return names, nil
}

// stringbool is z.stringbool()'s reading (case-insensitive: JS toLowerCase), for ASCII. A value with
// any other byte is none of its words in JS (no non-ASCII character lowercases to one of their
// letters there), while Go's strings.ToLower may make it one (U+0130 to `i`): a rejection.
func stringbool(v string) (bool, error) {
	for i := 0; i < len(v); i++ {
		if v[i] >= 0x80 {
			return false, fallback.New("v1-input-bool")
		}
	}
	l := strings.ToLower(v)
	switch {
	case stringboolTrue[l]:
		return true, nil
	case stringboolFalse[l]:
		return false, nil
	}
	return false, fallback.New("v1-input-bool")
}

// AssertFeedOffsetCursor is runImageSearch's assertFeedOffsetCursor: a cursor that is neither the feed's
// own nor an `<offset>[|<anything>]` in range is a 400 (the `v1-cursor` fallback), which carries the
// app's answer (v1CursorAnswer) when its text is known.
func AssertFeedOffsetCursor(cursor string) error { return AssertFeedOffsetCursorWith(cursor, false) }

// AssertFeedOffsetCursorWith is AssertFeedOffsetCursor; with answerDate (V1Ports.AnswerDateCursor) a
// cursor in keysetCursorSchema's Date spelling carries the app's answer too. keysetCursorSchema turns
// a string dayjs reads strictly as `YYYY-MM-DDTHH:mm:ss.SSS[Z]` into `new Date(val)`, and
// assertFeedOffsetCursor prints it back with toISOString: `new Date` reads the trailing Z as UTC, so a
// date dayjs found valid prints back as the cursor as sent, and one it refused stays the string as
// sent. Either way the message names the cursor as sent (measured: 8 cursors, a DST gap and an
// out-of-range day among them, under TZ=UTC, America/New_York and Asia/Kolkata, 2026-12-01).
func AssertFeedOffsetCursorWith(cursor string, answerDate bool) error {
	if cursor == "" {
		return nil
	}
	if feedsvc.ParseCursor(cursor) != "" {
		return nil
	}
	m := feedOffsetCursorRE.FindStringSubmatch(cursor)
	if m == nil {
		return v1CursorError("not a feed offset", cursor, answerDate)
	}
	// A digit run past int64 is past int4 either way (Number reads it as a large finite number).
	n, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil || n < 0 || n > 1<<31-1 {
		return v1CursorError("out of range", cursor, answerDate)
	}
	return nil
}

// v1CursorError is the `v1-cursor` fallback carrying the app's 400: throwBadRequestError(`Invalid
// cursor: <what> "<value>"`), which handleEndpointError answers as `{"message":…}` under noStore's
// Cache-Control (src/server/services/image-search.service.ts, src/server/utils/endpoint-helpers.ts).
// The value is String(cursor), the request's string, unless keysetCursorSchema turned it into a Date
// (its strict `YYYY-MM-DDTHH:mm:ss.SSSZ` spelling), whose toISOString this service does not compute:
// such a cursor, and one whose text is not printable ASCII (plainJSONMessage), carry no answer.
// With answerDate (AssertFeedOffsetCursorWith) the Date spelling carries the answer too, counted on the
// date-cursor port (Answer.Ports).
func v1CursorError(what, cursor string, answerDate bool) error {
	fb := fallback.New("v1-cursor")
	date := dateCursorRE.MatchString(cursor)
	if date && !answerDate {
		return fb
	}
	body, ok := plainJSONMessage("Invalid cursor: " + what + ` "` + cursor + `"`)
	if !ok {
		return fb
	}
	a := nodeanswer.Answer{Kind: nodeanswer.V1ImagesCursor, Status: 400, Body: body, CacheControl: "no-store, max-age=0"}
	if date {
		a.Ports = []string{V1PortDateCursor}
	}
	return nodeanswer.Wrap(fb, a)
}

// dateCursorRE is the spelling keysetCursorSchema's transform may read as a Date (dayjs strict
// `YYYY-MM-DDTHH:mm:ss.SSS[Z]`), matched loosely: any such shape is left to the app.
var dateCursorRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`)

var feedOffsetCursorRE = regexp.MustCompile(`^(-?\d+)(?:\|[^|]*)?$`)

// StrictURIEncode is query-string's strict encoding: encodeURIComponent, then `!'()*` escaped too.
func StrictURIEncode(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
			continue
		}
		b.WriteByte('%')
		b.WriteByte(hex[c>>4])
		b.WriteByte(hex[c&15])
	}
	return b.String()
}

// QSStringify is QS.stringify (src/utils/qs.ts: query-string with skipEmptyString, skipNull, sort false)
// for req.query-shaped values: each value `key=value`, an empty string skipped, keys in order.
func QSStringify(params []QueryParam) string {
	var parts []string
	for _, p := range params {
		for _, v := range p.Values {
			if v == "" {
				continue
			}
			parts = append(parts, StrictURIEncode(p.Key)+"="+StrictURIEncode(v))
		}
	}
	return strings.Join(parts, "&")
}

// withParam sets key to value, in place when present (a JS property assignment keeps its position),
// else appended — then re-applies Object.keys order (an array-index key moves forward).
func withParam(params []QueryParam, key, value string) []QueryParam {
	out := make([]QueryParam, 0, len(params)+1)
	found := false
	for _, p := range params {
		if p.Key == key {
			out = append(out, QueryParam{Key: key, Values: []string{value}})
			found = true
			continue
		}
		out = append(out, p)
	}
	if !found {
		out = append(out, QueryParam{Key: key, Values: []string{value}})
	}
	return objectKeyOrder(out)
}
