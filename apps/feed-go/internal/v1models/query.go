package v1models

import (
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// ListInput is modelsEndpointSchema.safeParse(req.query) (src/server/schema/model.schema.ts) for
// the ported subset, after its defaults and transforms.
type ListInput struct {
	Limit           int // 1-100, default 100
	Page            int // 0 = absent
	Cursor          string
	Sort            string
	Period          string
	PeriodMode      string
	Types           []string
	BaseModels      []string
	Username        string // postgresSlugify'd; "" = no filter
	Nsfw            bool
	PrimaryFileOnly bool
	EarlyAccess     bool
	Archived        bool
	IDs             []int // nil = absent
	// Tag is the tag filter's name, modelFeedTagNames' one name: `tagname` when the query has it, else
	// `tag` ("" = none: modelFeedTagNames drops a falsy name).
	Tag string
	// tagnamed: the query has `tagname` (read under ListPorts.Tagname), so `tag` names nothing.
	tagnamed bool
	// Text is a truthy `query`: the text search (DESIGN.md §16.11); "" = the database path.
	Text string
	// TextOffset is the text search's offset, the `cursor` read as a number (0 = none).
	TextOffset int
	// SortNamed: the request names `sort` (`'sort' in req.query`), so the text search sorts by it.
	SortNamed bool
	// Query is req.query in Object.keys order, for nextPage.
	Query []feed.QueryParam
	// AllowCommercialUse, PaidAccess and SupportsGeneration are read only with their ListPorts switch
	// (otherwise the key falls back with its `v1-models-<key>` reason). AllowCommercialUse is nil when
	// absent or a lone empty value (licensingSchema's preprocess: a falsy value is undefined).
	AllowCommercialUse []string
	PaidAccess         bool
	SupportsGeneration bool
	// Favorites, Hidden and Followed are the caller's own lists (booleanString each), read only with
	// ListPorts.OwnList; otherwise `favorites` / `hidden` are the 401 and `followed` its fallback.
	Favorites, Hidden, Followed bool
	// followedSignedOut: `followed` was read under ListPorts.FollowedSignedOut (OwnList off). readOwnLists
	// reads no list for it with no viewer, and hands it back (`v1-models-followed`) for a signed-in viewer.
	followedSignedOut bool
	// FromPlatform is `fromPlatform` (booleanString), read only with ListPorts.FromPlatform.
	FromPlatform bool
	// HidePaid, OnSale, CheckpointType ("" = none), FileFormats and ModelVersionIDs (nil = none) are
	// getModelsRaw's filters of those names, read only with ListPorts.Filters (filters.go); `rating`
	// is read there too and changes nothing (getModelsRaw reads no rating).
	HidePaid, OnSale bool
	CheckpointType   string
	FileFormats      []string
	ModelVersionIDs  []int
	// Availability is `availability` ("" = none), read only with ListPorts.Availability.
	Availability string
	// User is `user` (z.string(), not slugified; "" = none: the empty string is falsy to `username ||
	// user`), read only with ListPorts.User.
	User string
	// PriceMin and PriceMax are the price range (`priceMin` / `priceMax`), read only with
	// ListPorts.Price (filters.go, priceParam): PriceMin 0 is no lower bound (getModelsRaw's falsy
	// `priceMin`), a nil PriceMax no upper bound (`priceMax != null`).
	PriceMin int
	PriceMax *int
	// Downloadable is `downloadable` (booleanString), read only with ListPorts.Downloadable.
	Downloadable bool
	// idsRefused: an `ids` part is a number the database refuses as getModelsRaw binds it (a fraction,
	// an integer outside int4), read under ListPorts.AnswerIDs (idsParam). IDs leaves it out; the
	// statement is never run for it: ErrIDsRefused.
	idsRefused bool
}

// ownList reports whether the query asks for one of the caller's own lists (a truthy `favorites`,
// `hidden` or `followed`).
func (in *ListInput) ownList() bool { return in.Favorites || in.Hidden || in.Followed }

// ListPorts are the list filters served behind their own switch (Config.ServeAllowCommercialUse,
// ServePaidAccess, ServeSupportsGeneration) on a public request, all off by default; a shadow sample
// reads all three (Deps.ParseList). Off, a request naming the key falls back with its `v1-models-<key>` reason, as before the
// port.
type ListPorts struct {
	AllowCommercialUse, PaidAccess, SupportsGeneration bool
	// PrototypeKeys is Config.PrototypeKeysFallBack: a key named after an Object.prototype member
	// falls back (prototypeKey) before any answer the query decides here.
	PrototypeKeys bool
	// The input answers and ports, each its Config switch (Config.AnswerInputEnum and the rest;
	// issues.go): off, the input falls back with the reason it had before.
	AnswerInputEnum, AnswerSort, AnswerSortRecentlyAdded, AnswerInputBool, AnswerIDs, AnswerQuery bool
	ServeQueryCursor                                                                              bool
	// TagUnicode is Config.ServeTagUnicode: a non-ASCII `tag` is read (its blocked-name test is JS's).
	TagUnicode bool
	// AnswerMalformed is Config.AnswerMalformed: a query the schema certainly refuses that would
	// otherwise be handed back is marked with the schema's 400, the app's own body (malformed.go).
	AnswerMalformed bool
	// Filters, Availability and User are Config.ServeFilters, ServeAvailability and ServeUser
	// (filters.go): `hidePaid`, `onSale`, `checkpointType`, `fileFormats`, `modelVersionIds` and
	// `rating`; `availability`; `user`. Off, each key falls back with its `v1-models-<key>` reason.
	Filters, Availability, User bool
	// Tagname is Config.ServeTagname: `tagname` is read (z.string(), as given) and, present, replaces
	// `tag` (modelFeedTagNames, src/shared/utils/model-feed-tags.ts: `tagname !== undefined ?
	// [tagname] : tag`), an empty one leaving no tag filter at all. Off, it falls back
	// (`v1-models-tagname`).
	Tagname bool
	// IDsNumber is Config.ServeIDsNumber: an `ids` part Number() reads as an integer within int4 in a
	// spelling other than plain digits (`+5`, `5.0`, `1e3`, `0x10`, `-5`, an empty part's 0) is that id
	// (idsParam) instead of the `v1-models-ids-number` fallback.
	IDsNumber bool
	// QueryEncoding is Config.ServeQueryEncoding: a query string with a `%` not followed by two hex
	// digits is decoded as URLSearchParams decodes it, the `%` kept (feed.ParseSearchLenient), instead of
	// the `v1-models-query-encoding` fallback. Bytes that decode to invalid UTF-8 still fall back
	// (`v1-models-query-utf8`), unless QueryUTF8.
	QueryEncoding bool
	// QueryUTF8 is Config.ServeQueryUTF8 (with QueryEncoding): escaped bytes that decode to invalid
	// UTF-8 are read as URLSearchParams reads them, each maximal invalid subpart one U+FFFD
	// (feed.ParseSearchReplacing), instead of the `v1-models-query-utf8` fallback.
	QueryUTF8 bool
	// Price is Config.ServePrice: `priceMin` and `priceMax` are read (priceParam) instead of their
	// `v1-models-<key>` fallback. Downloadable is Config.ServeDownloadable: `downloadable` is read
	// (booleanString) instead of `v1-models-downloadable`.
	Price, Downloadable bool
	// BaseModelsEmpty is Config.ServeBaseModelsEmpty: a lone empty `baseModels` value is read as
	// modelsEndpointSchema's transform reads it (`if (!rel) return undefined`): no base model filter,
	// on the statement and the text search alike. Off, it falls back: `v1-models-query` with a text
	// query, `v1-models-base-models-empty` without one.
	BaseModelsEmpty bool
	// FollowedSignedOut is Config.ServeFollowedSignedOut: `followed` from a caller with no user (not an
	// own-list caller, OwnList false) is read as the handler reads it: not an authedOnlyOption, so the
	// signed-out search, where getModelsRaw adds no follow clause (`followed && sessionUser?.id`) but
	// turns hidePrivateModels off. Off, it falls back (`v1-models-followed`). The parse cannot see the
	// viewer, so readOwnLists hands a signed-in viewer's lifted `followed` back (`v1-models-followed`):
	// only OwnList reads a viewer's follow list.
	FollowedSignedOut bool
	// FromPlatform is Config.ServeFromPlatform: `fromPlatform` (booleanString) is read, and true adds
	// getModelsRaw's trainingStatus EXISTS. Off, it falls back (`v1-models-fromPlatform`).
	FromPlatform bool
	// OwnList: the request's caller was decided as one Node lets read its own lists
	// (FEED_GO_V1_MODELS_SERVE_OWN_LIST, a public request only: the server's signedInViewer and scopedOwnList), so
	// `favorites`, `hidden` and `followed` are read (ListInput.Favorites and the rest) instead of the
	// authedOnly 401 and the `v1-models-followed` fallback.
	OwnList bool
}

// lifts reports whether the unported key key is read under p.
func (p ListPorts) lifts(key string) bool {
	switch key {
	case "favorites", "hidden":
		return p.OwnList
	case "followed":
		return p.OwnList || p.FollowedSignedOut
	case "fromPlatform":
		return p.FromPlatform
	case "allowCommercialUse":
		return p.AllowCommercialUse
	case "paidAccess":
		return p.PaidAccess
	case "supportsGeneration":
		return p.SupportsGeneration
	case "hidePaid", "onSale", "checkpointType", "fileFormats", "modelVersionIds", "rating":
		return p.Filters
	case "availability":
		return p.Availability
	case "user":
		return p.User
	case "tagname":
		return p.Tagname
	case "priceMin", "priceMax":
		return p.Price
	case "downloadable":
		return p.Downloadable
	}
	return false
}

// commercialUses is the CommercialUse enum (packages/civitai-db-schema/src/enums.ts).
var commercialUses = map[string]bool{"None": true, "Image": true, "RentCivit": true, "Rent": true, "Sell": true, "SellMerge": true}

// ported are the schema keys this port reads. Every other schema key falls back with its own reason;
// a key outside the schema is ignored, as zod ignores it, and kept for nextPage.
var ported = map[string]bool{
	"limit": true, "page": true, "cursor": true, "sort": true, "period": true, "periodMode": true,
	"types": true, "baseModels": true, "username": true, "nsfw": true, "primaryFileOnly": true,
	"earlyAccess": true, "archived": true, "ids": true, "status": true, "tag": true,
}

// unported are the schema's other keys (getAllModelsSchema + userPreferencesSchema + the endpoint's
// own), each its own fallback reason (`v1-models-<key>`), so the reason label is bounded by the schema.
// `query` is read apart (textQueryAbsent): a truthy one is the text search (ListInput.Text).
var unported = map[string]bool{
	"tagname": true, "user": true, "rating": true, "favorites": true,
	"hidden": true, "checkpointType": true, "needsReview": true, "paidAccess": true, "hidePaid": true,
	"onSale": true, "modelVersionIds": true, "supportsGeneration": true, "fromPlatform": true,
	"followed": true, "newCreators": true, "collectionId": true, "collectionItemStatus": true,
	"fileFormats": true, "pending": true, "collectionTagId": true, "availability": true,
	"disablePoi": true, "disableMinor": true, "isFeatured": true, "poiOnly": true, "minorOnly": true,
	"allowNoCredit": true, "allowCommercialUse": true, "allowDerivatives": true, "allowDifferentLicense": true,
	"priceMin": true, "priceMax": true, "downloadable": true, "downloadDisabled": true,
	"browsingLevel": true, "excludedModelIds": true, "excludedUserIds": true, "excludedTagIds": true,
	"excludedImageIds": true,
}

// authedOnly are the unported keys a signed-out caller is refused on (authedOnlyOptions: a 401),
// checked before unported: their own `v1-models-<key>` reason is never reached.
var authedOnly = map[string]bool{"favorites": true, "hidden": true}

// UnportedFallbackKeys are the keys whose `v1-models-<key>` fallback ParseList can reach: the unported
// keys less authedOnly, sorted.
func UnportedFallbackKeys() []string {
	out := make([]string, 0, len(unported))
	for k := range unported {
		if !authedOnly[k] {
			out = append(out, k)
		}
	}
	slices.Sort(out)
	return out
}

var (
	digits = regexp.MustCompile(`^[0-9]{1,10}$`)
	// offsetDigits is a text search cursor read here: decimal digits Number() reads as the same
	// integer, short enough that the next offset stays an int4.
	offsetDigits = regexp.MustCompile(`^[0-9]{1,9}$`)
)

// zod's stringbool defaults, compared case-insensitively (booleanString on a query string).
var (
	stringboolTrue  = map[string]bool{"true": true, "1": true, "yes": true, "on": true, "y": true, "enabled": true}
	stringboolFalse = map[string]bool{"false": true, "0": true, "no": true, "off": true, "n": true, "disabled": true}
)

// stringbool is zod's stringbool over one query string: its defaults, compared case-insensitively. ok
// is false for a string it rejects; non-ASCII text is rejected too: JS toLowerCase maps no non-ASCII
// character onto a letter of these words (U+0130 lowercases to "i̇", two code points), where Go's
// strings.ToLower would read `dİsabled` as `disabled`.
func stringbool(s string) (val, ok bool) {
	if !feed.IsASCII(s) {
		return false, false
	}
	l := strings.ToLower(s)
	switch {
	case stringboolTrue[l]:
		return true, true
	case stringboolFalse[l]:
		return false, true
	}
	return false, false
}

// boolParam reads a booleanString key: a repeated key is `v1-models-input-duplicate`, a string the
// schema rejects `v1-models-input-bool` (recorded as an issue instead, reading false, when c answers
// it).
func (c *listIssues) boolParam(key string, vals []string) (bool, error) {
	if len(vals) != 1 {
		return false, fallback.New("v1-models-input-duplicate")
	}
	if b, ok := stringbool(vals[0]); ok {
		return b, nil
	}
	fb := fallback.NewfSafe("v1-models-input-bool", fallback.Token(key), "%s", key)
	if c.invalid(issueBool, key, fb) {
		return false, nil
	}
	return false, fb
}

// intParam reads a value Number() turns into a plain integer the same way: decimal digits only.
func intParam(vals []string) (int, error) {
	if len(vals) != 1 || !digits.MatchString(vals[0]) {
		return 0, fallback.New("v1-models-input-number")
	}
	n, err := strconv.Atoi(vals[0])
	if err != nil || n > int4Max {
		return 0, fallback.New("v1-models-input-number")
	}
	return n, nil
}

func scalar(vals []string) (string, error) {
	if len(vals) != 1 {
		return "", fallback.New("v1-models-input-duplicate")
	}
	return vals[0], nil
}

// postgresSlugify (src/utils/string-helpers.ts): the FIRST space an underscore, everything outside
// [a-zA-Z0-9_] dropped, lowercased.
func postgresSlugify(s string) string {
	s = strings.Replace(s, " ", "_", 1)
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' {
			b.WriteByte(c)
		}
	}
	return strings.ToLower(b.String())
}

// textQueryAbsent reports whether a `query` parameter leaves the handler on its database path, as
// if it were absent. `query` is `z.string().optional()` (no trim, no coercion), and the handler
// branches on its truthiness (`if (query)`, `query && page`, `!query ? cursor : undefined`), so only
// the one empty value is falsy. A repeated key is an array, which the schema answers with a 400; a
// blank (`query=%20`) is a truthy text query.
func textQueryAbsent(vals []string) bool {
	return len(vals) == 1 && vals[0] == ""
}

// ParseList parses a `/api/v1/models` query string for a signed-out caller. Every input Node answers
// with a 400, 401 or 429, and every schema key not ported, falls back. A truthy `query` is parsed
// into Text; whether it is answered is the caller's decision (ServeList). It is ParseListWith with
// every ListPorts switch off.
func ParseList(raw string) (*ListInput, error) {
	return ParseListWith(raw, ListPorts{})
}

// ParseList is ParseListWith for one request: a public one (serving) under the deps' ListPorts switches
// (a nil d: every switch off), a shadow sample with every list filter read, whatever the switches say:
// the filters read no cache and write nothing, so the shadow compares them before a switch serves them.
// The server's own reads of a list query (its early 400 check, the headers' `nsfw`) parse it this way,
// as ServeList does.
func (d *Deps) ParseList(raw string, serving bool) (*ListInput, error) {
	return d.ParseListOwn(raw, serving, false)
}

// ParseListOwn is ParseList for a public request whose caller the server decided may read its own
// lists (ownList: ListPorts.OwnList). A shadow sample never is: ownList is read serving only.
func (d *Deps) ParseListOwn(raw string, serving, ownList bool) (*ListInput, error) {
	if !serving {
		var p ListPorts
		if d != nil {
			p = d.Config.answerPorts()
		}
		p.AllowCommercialUse, p.PaidAccess, p.SupportsGeneration = true, true, true
		p.Filters, p.Availability, p.User, p.Tagname = true, true, true, true
		p.Price, p.Downloadable = true, true
		p.BaseModelsEmpty, p.FollowedSignedOut, p.FromPlatform = true, true, true
		return ParseListWith(raw, p)
	}
	if d == nil {
		return ParseListWith(raw, ListPorts{OwnList: ownList})
	}
	p := d.Config.listPorts()
	p.OwnList = ownList
	return ParseListWith(raw, p)
}

// int4Min is the least Postgres int4.
const int4Min = -2147483648

// QueryDecoding is how the list query is decoded (ParseSearch): Config.ServeQueryEncoding and
// Config.ServeQueryUTF8.
type QueryDecoding struct {
	// Lenient keeps a `%` not followed by two hex digits (feed.ParseSearchLenient).
	Lenient bool
	// UTF8, with Lenient, reads escaped bytes that are not UTF-8 as URLSearchParams reads them
	// (feed.ParseSearchReplacing). Inert without Lenient.
	UTF8 bool
}

// ParseSearch is the list query as Next's `req.query` holds it (feed.ParseSearch); dec.Lenient
// (Config.ServeQueryEncoding) keeps a `%` not followed by two hex digits, as URLSearchParams does
// (feed.ParseSearchLenient), and dec.UTF8 with it (Config.ServeQueryUTF8) reads escaped bytes that
// are not UTF-8 as URLSearchParams does (feed.ParseSearchReplacing). Every reader of the list query
// reads it through here, so they agree. A query not read is `v1-models-query-encoding`, or with
// Lenient (where only bytes that decode to invalid UTF-8 remain) `v1-models-query-utf8`.
func ParseSearch(raw string, dec QueryDecoding) ([]feed.QueryParam, error) {
	if dec.Lenient {
		parse := feed.ParseSearchLenient
		if dec.UTF8 {
			parse = feed.ParseSearchReplacing
		}
		params, err := parse(raw)
		if err != nil {
			return nil, fallback.New("v1-models-query-utf8")
		}
		return params, nil
	}
	params, err := feed.ParseSearch(raw)
	if err != nil {
		return nil, fallback.New("v1-models-query-encoding")
	}
	return params, nil
}

// ParseListWith is ParseList with the keys ports lifts read instead of falling back, and the input
// answers ports turns on (issues.go): a query the schema rejects only in ways an answer switch covers
// is the route's 400 (nodeanswer.V1ModelsInputInvalid over the first issue's own fallback).
func ParseListWith(raw string, ports ListPorts) (*ListInput, error) {
	params, err := ParseSearch(raw, QueryDecoding{Lenient: ports.QueryEncoding, UTF8: ports.QueryUTF8})
	if err != nil {
		return nil, err
	}
	in, err := parseListParams(params, ports)
	if err != nil && ports.AnswerMalformed {
		// The schema's 400, when the query is one it certainly refuses (malformed.go).
		err = malformedAnswer(params, ports, err)
	}
	return in, err
}

// parseListParams is ParseListWith over the query's parsed pairs.
func parseListParams(params []feed.QueryParam, ports ListPorts) (*ListInput, error) {
	if ports.PrototypeKeys {
		// First, so no answer built here (the 401, the 429) wins over the app's own reading of it.
		if err := prototypeKey(params); err != nil {
			return nil, err
		}
	}
	c := &listIssues{ports: ports}
	in := &ListInput{Limit: 100, Sort: SortHighestRated, Period: "AllTime", PeriodMode: "published", Query: params}
	for _, p := range params {
		switch {
		case authedOnly[p.Key] && !ports.OwnList:
			// authedOnlyOptions: a signed-out caller naming either is a 401, the handler's first check
			// (before the schema, so whatever else the query holds), with the wrapper's headers.
			return nil, nodeanswer.Wrap(fallback.New("v1-models-authed-only"), nodeanswer.Answer{
				Kind: nodeanswer.V1ModelsAuthedOnly, Status: 401, Body: []byte(nodeanswer.UnauthorizedBody),
			})
		case p.Key == "query" && !textQueryAbsent(p.Values):
			if len(p.Values) != 1 {
				// A repeated `query` is an array: the schema answers a 400.
				fb := fallback.New("v1-models-query")
				if c.repeated(issueQuery, "query", fb) {
					continue
				}
				return nil, c.fail(fb)
			}
			in.Text = p.Values[0]
		case unported[p.Key] && !ports.lifts(p.Key):
			return nil, c.fail(fallback.New("v1-models-" + p.Key))
		}
	}
	for _, p := range params {
		if !ported[p.Key] && !ports.lifts(p.Key) {
			continue
		}
		if err := c.read(in, p); err != nil {
			return nil, c.fail(err)
		}
	}
	if len(c.issues) > 0 {
		// The schema's 400, before the paging guard and anything the handler reads after it.
		return nil, c.answer(params)
	}
	usingPaging := in.Page > 0 && in.Cursor == ""
	if usingPaging && in.Page*in.Limit > 1000 {
		// The handler's 429, after the schema accepted the query (every key read above as it reads
		// it) and after it set its own `private, no-store` for a truthy nsfw.
		a := nodeanswer.Answer{Kind: nodeanswer.V1ModelsPageLimit, Status: 429, Body: []byte(nodeanswer.PageLimitBody)}
		if in.Nsfw {
			a.CacheControl = noStoreCacheControl
		}
		return nil, nodeanswer.Wrap(fallback.New("v1-models-page-limit"), a)
	}
	if in.Text != "" {
		if err := parseTextSearch(in, ports); err != nil {
			return nil, err
		}
		if in.Sort == SortRecentlyAdded {
			// The handler searches before getModelsRaw refuses the sort (a failed search is its 503):
			// not ported.
			return nil, fallback.New("v1-models-sort-recently-added-query")
		}
	} else if len(in.BaseModels) == 1 && in.BaseModels[0] == "" {
		// A lone empty `baseModels` is no filter to the schema's transform, where the statement here would
		// bind `IN ('')` and list nothing. Only left here without ListPorts.BaseModelsEmpty, whose read
		// drops it. (With a text query parseTextSearch hands it back as `v1-models-query`.)
		return nil, fallback.New("v1-models-base-models-empty")
	}
	return in, nil
}

// read reads one schema key the port reads into in; a value the schema rejects is recorded as an
// issue when its kind is answered (c), and is otherwise the key's fallback.
func (c *listIssues) read(in *ListInput, p feed.QueryParam) error {
	v := p.Values
	ports := c.ports
	var err error
	switch p.Key {
	case "limit":
		n, err := intParam(v)
		if err != nil {
			return err
		}
		if n == 0 || n > 100 {
			// 0 reads one row and never pages (`take ?? 100` vs `take &&`): not ported; > 100 is a 400.
			return fallback.New("v1-models-limit")
		}
		in.Limit = n
	case "page":
		n, err := intParam(v)
		if err != nil {
			return err
		}
		if n < 1 {
			return fallback.New("v1-models-input-number")
		}
		in.Page = n
	case "cursor":
		s, err := scalar(v)
		if err != nil {
			return err
		}
		in.Cursor = s
	case "sort":
		s, err := scalar(v)
		if err != nil {
			return err
		}
		switch {
		case sortsPorted[s], s == SortRecentlyAdded && ports.AnswerSortRecentlyAdded:
			// Recently Added is answered later: getModelsRaw's 400 (ServeList), or with a text query
			// its fallback.
			in.Sort = s
			in.SortNamed = true
		case listIssueTexts.rejects("sort", s) && c.invalid(issueSort, "sort", fallback.New("v1-models-sort")):
		default:
			return fallback.New("v1-models-sort")
		}
	case "period":
		s, err := scalar(v)
		if err != nil {
			return err
		}
		if periods[s] {
			in.Period = s
		} else if !c.enumIssue("period", s) {
			return fallback.New("v1-models-input-enum")
		}
	case "periodMode":
		s, err := scalar(v)
		if err != nil {
			return err
		}
		if s == "stats" || s == "published" {
			in.PeriodMode = s
		} else if !c.enumIssue("periodMode", s) {
			return fallback.New("v1-models-input-enum")
		}
	case "types":
		if err := c.enumList("types", v, modelTypes); err != nil {
			return err
		}
		in.Types = append([]string{}, v...)
	case "status":
		// A signed-out caller is served Published models whatever `status` names.
		if err := c.enumList("status", v, modelStatuses); err != nil {
			return err
		}
	case "baseModels":
		if ports.BaseModelsEmpty && len(v) == 1 && v[0] == "" {
			// The transform's `!rel`: a lone empty value is undefined, no filter.
			in.BaseModels = nil
			return nil
		}
		in.BaseModels = append([]string{}, v...)
	case "username":
		s, err := scalar(v)
		if err != nil {
			return err
		}
		in.Username = postgresSlugify(s)
	case "nsfw":
		if in.Nsfw, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	case "primaryFileOnly":
		if in.PrimaryFileOnly, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	case "earlyAccess":
		if in.EarlyAccess, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	case "archived":
		if in.Archived, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	case "ids":
		ids, refused, err := c.idsParam(v)
		if err != nil {
			return err
		}
		in.IDs, in.idsRefused = ids, refused
	case "tag":
		s, err := scalar(v)
		if err != nil {
			return err
		}
		if !feed.IsASCII(s) && !ports.TagUnicode {
			// The blocked-name test lowercases the name (`toLowerCase`), whose non-ASCII mappings
			// Go's tables do not follow exactly (TagUnicode decides them: feed.JSLower).
			return fallback.New("v1-models-tag")
		}
		if !in.tagnamed {
			in.Tag = s
		}
	case "tagname":
		s, err := scalar(v)
		if err != nil {
			return err
		}
		if !feed.IsASCII(s) && !ports.TagUnicode {
			// The blocked-name test lowercases it, as it does `tag`.
			return fallback.New("v1-models-tagname")
		}
		// modelFeedTagNames: a present `tagname` is the one name, whatever `tag` says, in either
		// order of the two keys; "" is dropped as falsy, so no tag filter at all.
		in.Tag, in.tagnamed = s, true
	case "allowCommercialUse":
		// licensingSchema: `z.preprocess((val) => !val ? undefined : Array.isArray(val) ? val : [val],
		// z.enum(CommercialUse).array())`. A lone empty value is falsy (no filter); a repeated key is an
		// array taken as it is, so an empty value in it is outside the enum (a 400, at its index).
		if len(v) == 1 && v[0] == "" {
			return nil
		}
		bad := false
		for i, u := range v {
			if commercialUses[u] {
				continue
			}
			if !listIssueTexts.rejects("allowCommercialUse", u) ||
				!c.item(issueEnum, "allowCommercialUse", i, fallback.New("v1-models-input-enum")) {
				return fallback.New("v1-models-input-enum")
			}
			bad = true
		}
		if !bad {
			in.AllowCommercialUse = append([]string{}, v...)
		}
	case "paidAccess":
		if in.PaidAccess, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	case "supportsGeneration":
		if in.SupportsGeneration, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	case "hidePaid":
		if in.HidePaid, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	case "onSale":
		if in.OnSale, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	case "checkpointType", "fileFormats", "modelVersionIds", "rating", "availability", "user":
		return readFilter(in, p.Key, v)
	case "priceMin":
		n, err := priceParam(p.Key, v)
		if err != nil {
			return err
		}
		in.PriceMin = n
	case "priceMax":
		n, err := priceParam(p.Key, v)
		if err != nil {
			return err
		}
		in.PriceMax = &n
	case "downloadable":
		if in.Downloadable, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	case "favorites", "hidden", "followed":
		b, err := ownListBool(v)
		if err != nil {
			return err
		}
		switch p.Key {
		case "favorites":
			in.Favorites = b
		case "hidden":
			in.Hidden = b
		default:
			in.Followed = b
			in.followedSignedOut = !ports.OwnList
		}
	case "fromPlatform":
		if in.FromPlatform, err = c.boolParam(p.Key, v); err != nil {
			return err
		}
	}
	return nil
}

// OwnListValue is ownListBool for the server's own-list decision, which reads the keys' truthiness
// before the port parses them.
func OwnListValue(v []string) (bool, error) { return ownListBool(v) }

// ownListBool reads an own-list key's booleanString. A value the schema rejects (a repeated key, a
// string outside stringbool's) is not answered with the schema's 400 here:
// `v1-models-own-list-input`.
func ownListBool(v []string) (bool, error) {
	if len(v) != 1 {
		return false, fallback.New("v1-models-own-list-input")
	}
	b, ok := stringbool(v[0])
	if !ok {
		return false, fallback.New("v1-models-own-list-input")
	}
	return b, nil
}

// enumIssue records key's rejected-string issue for s when the schema's enum holds no s and enum
// issues are answered.
func (c *listIssues) enumIssue(key, s string) bool {
	return listIssueTexts.rejects(key, s) && c.invalid(issueEnum, key, fallback.New("v1-models-input-enum"))
}

// enumList reads `types` / `status`: `z.union([z.enum(E), z.enum(E).array()])`. One value outside the
// enum is the union's issue, which names no value (enumIssue); a repeated key naming one is the array
// arm's issue listing each bad element, not ported (`v1-models-input-enum-array` with enum issues
// answered, `v1-models-input-enum` otherwise).
func (c *listIssues) enumList(key string, v []string, enum map[string]bool) error {
	for _, s := range v {
		if enum[s] {
			continue
		}
		if len(v) == 1 && c.enumIssue(key, s) {
			return nil
		}
		if len(v) > 1 && c.ports.AnswerInputEnum {
			return fallback.New("v1-models-input-enum-array")
		}
		return fallback.New("v1-models-input-enum")
	}
	return nil
}

// idsParam reads `ids`: commaDelimitedNumberArray: one value is split on commas (each part trimmed),
// several are taken as they are, and each is read by Number(). A part of decimal digits is an id. A
// part Number() reads as NaN is the schema's issue at its index (`v1-models-ids`, answered with
// AnswerIDs). With IDsNumber an ASCII part Number() reads as an integer within int4 is that id, and any other
// finite number it reads (a fraction, an integer outside int4) is `v1-models-ids-db-error`: getModelsRaw
// binds it into `mm."modelId" IN (…)` as it is (civitai.com 2026-12-01: `ids=0x10,%2B12` lists 16 and
// 12, `ids=1e1&ids=%2012` 10 and 12, `ids=-2147483648` and `ids=-0` nothing; the rest the database
// refuses with the app's 500: `ids=-2147483649`, `ids=1.5`). Any other part (non-ASCII text, which JS
// trims and reads its own way; Infinity, the schema's own issue naming the value; a number ParseFloat
// cannot read) is not ported: `v1-models-ids-number`
// with AnswerIDs or IDsNumber, `v1-models-ids` otherwise.
//
// With AnswerIDs a part the database refuses is not that fallback: refused is true, the part is left
// out of ids and the rest are read on (a later NaN part is still the schema's issue), and the
// statement answers it (ErrIDsRefused) once everything getModelsRaw reads before it has run.
func (c *listIssues) idsParam(v []string) (ids []int, refused bool, _ error) {
	parts := v
	if len(v) == 1 {
		parts = strings.Split(v[0], ",")
	}
	answering := c.ports.AnswerIDs
	ids = make([]int, 0, len(parts))
	for i, s := range parts {
		ascii := feed.IsASCII(s)
		if answering && !ascii {
			return nil, false, fallback.New("v1-models-ids-number")
		}
		if len(v) == 1 {
			s = strings.TrimSpace(s)
		}
		if digits.MatchString(s) {
			n, _ := strconv.Atoi(s)
			if n > int4Max {
				// Bound into the statement as it is, the database refuses it: the app's 500
				// (civitai.com 2026-12-01, `ids=2147483648`), never an empty list.
				if answering {
					refused = true
					continue
				}
				return nil, false, fallback.New("v1-models-ids-db-error")
			}
			ids = append(ids, n)
			continue
		}
		if c.ports.IDsNumber && ascii {
			if n, ok := jsNumber(s); ok && !math.IsNaN(n) && !math.IsInf(n, 0) {
				if n != math.Trunc(n) || n < int4Min || n > int4Max {
					// Bound into the statement as it is, the database refuses it: the app's 500.
					if answering {
						refused = true
						continue
					}
					return nil, false, fallback.New("v1-models-ids-db-error")
				}
				ids = append(ids, int(n))
				continue
			}
		}
		fb := fallback.New("v1-models-ids")
		if nan, ok := jsNaN(s); ok && nan {
			if c.item(issueIDs, "ids", i, fb) {
				continue
			}
			return nil, false, fb
		}
		if answering || c.ports.IDsNumber {
			return nil, false, fallback.New("v1-models-ids-number")
		}
		return nil, false, fb
	}
	return ids, refused, nil
}

// textDateCursor is a text search cursor keysetCursorSchema may turn into a Date (dayjs strict
// `YYYY-MM-DDTHH:mm:ss.SSS[Z]`), whose time value Number() then reads: matched loosely, any such
// shape is left to the app.
var textDateCursor = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`)

var negativeInt = regexp.MustCompile(`^-[0-9]+$`)

// parseTextSearch reads what the handler does with a truthy `query`: `query && page` is the
// handler's 400 (answered with AnswerQuery, the handler's `private, no-store` for a truthy nsfw kept),
// and the cursor is the search offset (`cursor && Number.isFinite(Number(cursor)) ? Math.max(0,
// Number(cursor)) : 0`). Read here: a cursor of decimal digits (an empty one is no offset), and with
// ServeQueryCursor one Number() reads as NaN or as a negative integer (offset 0). Any other cursor
// Number() reads its own way (a fraction the search refuses, an exponent, a date the cursor schema
// turns into a Date, non-ASCII text) falls back: `v1-models-query-cursor` with ServeQueryCursor,
// `v1-models-query` otherwise. A `baseModels` holding an empty value falls back: the schema drops a
// lone empty value where the statement here would not. Each of these is the one text query reason,
// `v1-models-query`, unless named above: the request alone decides it.
func parseTextSearch(in *ListInput, ports ListPorts) error {
	if !utf8.ValidString(in.Text) {
		return fallback.New("v1-models-query-encoding")
	}
	if in.Page > 0 {
		if in.Favorites {
			// The handler reads (and may create) the bookmark collections before this 400.
			return fallback.New("v1-models-own-list-favorites-query-page")
		}
		fb := fallback.New("v1-models-query")
		if !ports.AnswerQuery {
			return fb
		}
		a := nodeanswer.Answer{Kind: nodeanswer.V1ModelsQueryPage, Status: 400, Body: []byte(nodeanswer.QueryPageBody)}
		if in.Nsfw {
			a.CacheControl = noStoreCacheControl
		}
		return nodeanswer.Wrap(fb, a)
	}
	if in.Cursor != "" {
		if err := textOffset(in, ports); err != nil {
			return err
		}
	}
	if slices.Contains(in.BaseModels, "") {
		return fallback.New("v1-models-query")
	}
	return nil
}

// textOffset reads a text query's non-empty cursor as the search offset (parseTextSearch).
func textOffset(in *ListInput, ports ListPorts) error {
	c := in.Cursor
	switch {
	case offsetDigits.MatchString(c):
		in.TextOffset, _ = strconv.Atoi(c)
		return nil
	case !ports.ServeQueryCursor:
		return fallback.New("v1-models-query")
	case textDateCursor.MatchString(c):
		return fallback.New("v1-models-query-cursor")
	case negativeInt.MatchString(c):
		// Math.max(0, a negative number).
		in.TextOffset = 0
		return nil
	}
	if nan, ok := jsNaN(c); ok && nan {
		// Not finite: offset 0.
		in.TextOffset = 0
		return nil
	}
	return fallback.New("v1-models-query-cursor")
}

// ParseID is `/api/v1/models/[id]`'s schema: `z.coerce.number().int().gt(0).lte(INT4_MAX)` over the
// path segment. Only decimal digits are read (Number() agrees with them, leading zeros included).
func ParseID(segment string) (int, error) {
	if segment == "" || len(segment) > 20 {
		return 0, fallback.New("v1-models-id")
	}
	for i := 0; i < len(segment); i++ {
		if !isDigit(segment[i]) {
			return 0, fallback.New("v1-models-id")
		}
	}
	n, err := strconv.ParseInt(segment, 10, 64)
	if err != nil || n <= 0 || n > int4Max {
		return 0, fallback.New("v1-models-id")
	}
	return int(n), nil
}

// prototypeKey is the `v1-models-prototype-key` fallback for the first query key named after an
// Object.prototype member (feed.JSObjectPrototypeKey); nil when there is none. None of those names is a
// schema key, so without ListPorts.PrototypeKeys they are ignored as unknown keys.
func prototypeKey(params []feed.QueryParam) error {
	for _, p := range params {
		if feed.JSObjectPrototypeKey(p.Key) {
			return fallback.NewfSafe("v1-models-prototype-key", fallback.Token(p.Key), "%s", p.Key)
		}
	}
	return nil
}
