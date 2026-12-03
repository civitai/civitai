package v1models

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Answer is one computed REST body.
type Answer struct {
	Body superjson.Object
	// Trivial: no model was loaded (an empty page, a not-found id); kept apart in the CPU and match
	// series (DESIGN.md §13.6).
	Trivial bool
	// Cached: the `[id]` body came from the origin response cache, as Node's did (no build).
	Cached bool
	// NotFound: the `[id]` body is the not-found answer, which Node sends with a 404.
	NotFound bool
	// Absent: a NotFound answer the public route may write as Node's 404 (Config.AnswerNotFound): the
	// request is a public one (DetailRequest.Serving), the model statement returned no row, and the
	// model's lag flag read clean (absentWhy). Every other NotFound answer (a statement row that
	// getModelsWithVersions then dropped, a set or unreadable lag flag, the switch off, a shadow
	// sample) leaves it false, and the public route falls back.
	Absent bool
	// NotFoundWhy is why a NotFound answer is not Absent, a fixed word logged as the
	// `v1-models-not-found` hand-back's detail: `rows-dropped` (the statement returned a row the
	// transform dropped), `lag-flagged` / `lag-unread` (the model's lag flag set, or not read),
	// `not-serving` (a shadow sample, or the switch off). "" for an Absent answer.
	NotFoundWhy string
	// OwnUsername: a list answer for a viewer whose `username` filter is their own
	// (Config.ServeOwnUsername), the addons' excluded tags left out (counted by the server).
	OwnUsername bool
}

// NodeBuiltWindow is how recent an origin cache entry must be to count as the one Node built for the
// sampled request itself. Node builds on a miss and awaits the write before it answers; the sample
// is posted after the answer, its POST is cut at FEED_GO_SHADOW_TIMEOUT_MS (at most 10 s), and the
// comparison then runs from a bounded queue. So an entry Node wrote for this request is at most a
// few seconds old when it is read here, and 15 s covers the longest sample timeout with margin. Read
// as a hit, such an entry would be Node's own answer compared with itself (always `match_cached`);
// it is built instead, so the comparison measures the port. An entry older than this was served by
// Node from the cache as well, and is read (DESIGN.md §16.5).
const NodeBuiltWindow = 15 * time.Second

// DetailRequest is one `GET /api/v1/models/[id]`.
type DetailRequest struct {
	// ID is the path segment.
	ID string
	// RegionRestricted: the caller's region holds the level to PG/PG-13 (apiBrowsingLevel).
	RegionRestricted bool
	// Serving: a public request, not a shadow sample. Every fresh origin cache entry is read, as Node
	// reads it; a sample ignores one younger than NodeBuiltWindow.
	Serving bool
	// Host is the request's Host header (isRedCapableHost, for the Training Data listing).
	Host string
	// TrainingDataSQL is the Node Training Data rule-set id a sample carried (TrainingDataSQLHeader);
	// "" = none (always so on a public request, whose header is never read).
	TrainingDataSQL string
	// Rules, on a public request, vouches for this build's rules when the Node app published exactly
	// them; read only when the body has a Training Data candidate. With neither
	// vouching, a Training Data candidate falls back as drift.
	Rules *TrainingDataRules
}

// ServeDetail answers `GET /api/v1/models/[id]` (the PublicEndpoint path: no session is read).
func ServeDetail(ctx context.Context, d *Deps, req DetailRequest) (*Answer, error) {
	parse := ParseID
	if d.Config.AnswerID {
		parse = ParseIDAnswered
	}
	id, err := parse(req.ID)
	if err != nil {
		return nil, err
	}
	if d.Config.ImageLocation == "" || d.Config.BaseURL == "" {
		// The edge URLs and the download URLs would not be Node's.
		return nil, fallback.New("v1-models-unconfigured-urls")
	}
	level := browsing.AllLevels
	if req.RegionRestricted {
		level = browsing.SFWLevels
	}
	if d.Config.ResponseCacheTTL > 0 {
		if body, age, ok := d.cachedDetail(ctx, id, level); ok && (req.Serving || age >= NodeBuiltWindow) {
			// withListableTrainingData runs after the cache, which keys on neither the host nor a
			// restriction placed since the entry was written.
			out, err := d.withListableTrainingData(ctx, body, listingRequest{host: req.Host, sqlHash: req.TrainingDataSQL, rules: req.Rules})
			if err != nil {
				return nil, err
			}
			return &Answer{Body: out, Cached: true}, nil
		}
	}
	res, err := d.getModelsWithVersions(ctx, withVersionsInput{
		raw: RawInput{
			IDs: []int{id}, Sort: SortHighestRated, Archived: true, IncludeWithheld: true, Period: "AllTime", PeriodMode: "published",
			BrowsingLevel: level, misses: d.misses(req.Serving),
		},
		ignoreAddons: true,
	})
	if err != nil {
		return nil, err
	}
	if len(res.items) == 0 {
		ans := &Answer{Body: superjson.Object{{Key: "error", Val: "No model with id " + strconv.Itoa(id)}}, Trivial: true, NotFound: true}
		switch {
		case !req.Serving || !d.Config.AnswerNotFound:
			ans.NotFoundWhy = "not-serving"
		case res.statementRows != 0:
			ans.NotFoundWhy = "rows-dropped"
		default:
			ans.Absent, ans.NotFoundWhy = d.absentWhy(ctx, id)
		}
		return ans, nil
	}
	// buildPublicModelResponse lists every Public file (Training Data too, without its metadata); the
	// listing is applied to the built body as to a cached one.
	body, err := shapeModel(res.items[0], shapeOptions{
		level: level, detail: true, downloadBase: d.Config.BaseURL, imageLocation: d.Config.ImageLocation,
		unicodeNames: d.misses(req.Serving).filename,
	})
	if err != nil {
		return nil, err
	}
	out, err := d.withListableTrainingData(ctx, body, listingRequest{host: req.Host, sqlHash: req.TrainingDataSQL, rules: req.Rules})
	if err != nil {
		return nil, err
	}
	return &Answer{Body: out}, nil
}

// absentWhy reports whether a model the statement found no row for may be answered not found
// here: its lag flag (`lag-helper:model:<id>`, hydrate.Sources.ModelLagFlagged) reads clean. Node's
// statement reads the replica without consulting the flag, so this is stricter than Node: a model a
// recent write flagged (a replica that may not show it yet) is handed to Node, unless
// Config.IDAnswerLagFlagged answers it as Node does (operator 2026-12-02, "Go answers 404 too"), and
// so is one whose flag cannot be read (no cache client, a failed read). A refusal carries its word
// (Answer.NotFoundWhy): `lag-unread` when the flag was not read, `lag-flagged` when it is set.
func (d *Deps) absentWhy(ctx context.Context, id int) (bool, string) {
	if d.Sources == nil || d.Sources.Packed == nil || d.Sources.Packed.Redis == nil {
		return false, "lag-unread"
	}
	flagged, err := d.Sources.ModelLagFlagged(ctx, []int{id})
	switch {
	case err != nil:
		return false, "lag-unread"
	case flagged && !d.Config.IDAnswerLagFlagged:
		return false, "lag-flagged"
	}
	return true, ""
}

// cachedDetail is fetchModelResponseCached's read: the packed `{ data, cachedAt }` entry, served when
// it is within the logical TTL, with its age. A miss, a stale or malformed entry, or a read failure
// builds.
func (d *Deps) cachedDetail(ctx context.Context, id, level int) (superjson.Object, time.Duration, bool) {
	if d.Packed == nil {
		return nil, 0, false
	}
	key := KeyPublicModelResponse + ":v2:" + strconv.Itoa(id) + ":" + strconv.Itoa(level)
	entry, ok := d.Packed.GetOrdered(ctx, key)
	if !ok {
		return nil, 0, false
	}
	data, ok := getVal(entry, "data").(superjson.Object)
	if !ok {
		return nil, 0, false
	}
	at, ok := numberOf(getVal(entry, "cachedAt"))
	if !ok {
		return nil, 0, false
	}
	ageMS := float64(d.now().UnixMilli()) - at
	if ageMS > float64(d.Config.ResponseCacheTTL/time.Millisecond) {
		return nil, 0, false
	}
	return data, time.Duration(ageMS) * time.Millisecond, true
}

// ListRequest is one `GET /api/v1/models`.
type ListRequest struct {
	// Query is the raw query string, Path the request path, Host its Host header.
	Query, Path, Host string
	// RegionRestricted: the caller's region holds the level to PG/PG-13.
	RegionRestricted bool
	// TrainingDataSQL and Rules vouch for the listing, as on DetailRequest.
	TrainingDataSQL string
	Rules           *TrainingDataRules
	// Serving: a public request, not a shadow sample. A text query is answered serving only with
	// Config.ServeQuery (FEED_GO_V1_MODELS_SERVE_QUERY); a sample is computed whenever a search
	// backend is configured (the Node sampler sends one only with FEED_GO_SHADOW_V1_MODELS_QUERY).
	// The cache misses are computed per Deps.misses: serving, each behind its own switch; a sample
	// whenever the miss computation is on (Config.ComputeMisses).
	Serving bool
	// Viewer is the signed-in viewer the list is answered for (FEED_GO_V1_MODELS_SERVE_SIGNED_IN, a
	// public request only); nil signed out.
	Viewer *ListViewer
	// OwnList: the server decided the caller may read its own lists (FEED_GO_V1_MODELS_SERVE_OWN_LIST, a
	// public request only): `favorites`, `hidden` and `followed` are read for Viewer (ownlist.go).
	OwnList bool
}

// UsernameResolver is the `username` filter's user lookup on the replica.
type UsernameResolver interface {
	UserIDByUsername(ctx context.Context, username string) (int, bool, error)
}

var (
	listPathRE = regexp.MustCompile(`^/api/v1/models/?$`)
	hostRE     = regexp.MustCompile(`^[a-z0-9.-]+(:[0-9]{1,5})?$`)
)

// origin is getNextPage's baseUrl.origin: https://<host> in production (the WHATWG URL lowercases the
// host and drops https's default port), else http://localhost:3000.
func (d *Deps) origin(host string) (string, error) {
	if !d.Config.Production {
		return "http://localhost:3000", nil
	}
	h := strings.ToLower(host)
	if h == "" || !hostRE.MatchString(h) {
		return "", fallback.New("v1-models-host")
	}
	return "https://" + strings.TrimSuffix(h, ":443"), nil
}

// ServeList answers `GET /api/v1/models` for a signed-out caller, or for req.Viewer (ListViewer). A
// truthy `query` is the text search (DESIGN.md §16.11): answered only with a search backend
// (Deps.Search) and, on a public request, with Config.ServeQuery; otherwise it falls back
// (`v1-models-query`).
func ServeList(ctx context.Context, d *Deps, users UsernameResolver, req ListRequest) (ans *Answer, err error) {
	in, err := d.ParseListOwn(req.Query, req.Serving, req.OwnList)
	if err != nil {
		return nil, err
	}
	if in.Availability == "Private" && in.ownList() {
		// searchViewer's privateListing: a narrower credential's own list with availability Private is
		// searched as signed out (src/pages/api/v1/models/index.ts): not ported. `user` needs no such
		// carve-out: applyAddonExclusions own-scopes on `username` alone, and the Private check below
		// compares the listed user's id with the viewer's, as getModelsRaw does.
		return nil, fallback.New("v1-models-availability-own-list")
	}
	if ownScoped(req.Viewer, in.Username) {
		if !d.Config.ServeOwnUsername {
			return nil, errSignedInOwnUsername()
		}
		// Exact (ownUsername): a non-ASCII viewer username that cannot lower to the filter is not the
		// viewer's own, and is answered as any other user's filter.
		if ownUsername(req.Viewer, in.Username) {
			defer func() {
				if ans != nil {
					ans.OwnUsername = true
				}
			}()
		}
	}
	// The handler's favorites read comes before its search and everything getModelsRaw reads; the
	// hidden and followed reads are getModelsRaw's, read here once for every page round.
	own, err := d.readOwnLists(ctx, in, req.Viewer)
	if err != nil {
		return nil, err
	}
	if in.Text != "" && (d.Search == nil || (req.Serving && !d.Config.ServeQuery)) {
		return nil, fallback.New("v1-models-query")
	}
	if d.Config.ImageLocation == "" {
		return nil, fallback.New("v1-models-unconfigured-urls")
	}
	path := req.Path
	if path == "" {
		path = "/api/v1/models"
	}
	if !listPathRE.MatchString(path) {
		return nil, fallback.New("v1-models-path")
	}
	origin, err := d.origin(req.Host)
	if err != nil {
		return nil, err
	}
	if in.Sort == SortRecentlyAdded && own.collectionID == 0 {
		// getModelsRaw's first statement, ahead of every lookup (ParseList read it only with
		// AnswerSortRecentlyAdded, and only without a text query): `sort === RecentlyAdded &&
		// !collectionId`. A favorites list read here (Config.ServeOwnListRecent) has its collection.
		return nil, ErrSortRecentlyAdded()
	}
	level := browsing.PublicLevels
	if in.Nsfw {
		level = browsing.AllLevels
	}
	if req.RegionRestricted {
		level = browsing.SFWLevels
	}
	// The text search runs before getModelsRaw (resolveModelSearchIds): its ids are the page, its
	// lookahead the cursor. Hits the statement drops are refilled from the next offset (refill).
	var text *textPage
	if in.Text != "" {
		if text, err = d.searchPage(ctx, in, level, in.TextOffset, in.Limit); err != nil {
			return nil, err
		}
	}
	// enforceBlockedBrowsingTagsForModels, ahead of every lookup in getModelsRaw: a blocked tag name
	// is an empty page (`{ items: [] }`, no cursor but the text search's), with no statement and no
	// username read. Each refill round finds it empty too.
	blocked, err := d.tagBlocked(ctx, in.Tag)
	if err != nil {
		return nil, err
	}
	if blocked {
		for round := 1; text != nil; round++ {
			cursor := text.cursor
			if text, err = d.refill(ctx, in, level, text, 0, round); err != nil {
				return nil, err
			}
			if text == nil {
				return listAnswer(in, nil, cursor, origin, path), nil
			}
		}
		return listAnswer(in, nil, "", origin, path), nil
	}
	target, userMissing := 0, false
	if listed := listedUsername(in); listed != "" {
		if users == nil {
			return nil, fallback.New("v1-models-username-miss")
		}
		id, ok, err := users.UserIDByUsername(ctx, listed)
		if err != nil {
			return nil, err
		}
		if !ok {
			// Node reads the primary next (dbWrite), then answers 404: read here only with
			// ServeUsernameMiss and the primary open.
			if !d.Config.ServeUsernameMiss || d.Primary == nil {
				return nil, fallback.New("v1-models-username-miss")
			}
			if id, ok, err = hydrate.UserIDByUsername(ctx, d.Primary, listed); err != nil {
				return nil, err
			}
			if !ok {
				if in.Text != "" {
					// getModelsRaw may search again before its user lookup (its own `query` branch):
					// not ported.
					return nil, fallback.New("v1-models-username-miss-query")
				}
				userMissing = true
			}
		}
		target = id
	}
	// getModelsRaw's tag clause: `dbRead.tag.findUnique({ where: { name } })` (Tag.name is citext:
	// the name is passed as given, matched case-insensitively by the replica); a name no tag has adds
	// no clause.
	var tagID *int
	if in.Tag != "" {
		id, found, err := hydrate.TagIDByName(ctx, d.DB, in.Tag)
		if err != nil {
			return nil, err
		}
		if found {
			tagID = &id
		}
	}
	if userMissing {
		// getModelsRaw's throwNotFoundError, after its tag lookup.
		return nil, ErrUserNotFound()
	}
	if in.Availability == "Private" && (req.Viewer == nil || target != req.Viewer.ID) {
		// getModelsRaw's throwAuthorizationError: Private models are listed only to their owner (the
		// listed user is the viewer) and moderators (never answered here). After its user lookup.
		return nil, ErrAvailabilityPrivate()
	}
	raw := RawInput{
		Take: in.Limit, Cursor: in.Cursor, Archived: in.Archived, DisablePoi: true, TargetUserID: target, TagID: tagID,
		Types: in.Types, BaseModels: in.BaseModels, Sort: in.Sort, Period: in.Period, PeriodMode: in.PeriodMode,
		IDs: in.IDs, EarlyAccess: in.EarlyAccess, BrowsingLevel: level,
		AllowCommercialUse: in.AllowCommercialUse, PaidAccess: in.PaidAccess, SupportsGeneration: in.SupportsGeneration,
		HidePaid: in.HidePaid, OnSale: in.OnSale, CheckpointType: in.CheckpointType, FileFormats: in.FileFormats,
		ModelVersionIDs: in.ModelVersionIDs, Availability: in.Availability,
		misses: d.misses(req.Serving),
	}
	if req.Viewer != nil {
		raw.ViewerID = req.Viewer.ID
		raw.NoOwnerView = req.Viewer.NoOwnerView
	}
	own.apply(&raw)
	if text == nil {
		shaped, cursor, err := d.listPage(ctx, req, in, raw, level, origin, nil)
		if err != nil {
			return nil, err
		}
		return listAnswer(in, shaped, cursor, origin, path), nil
	}
	shaped := []any{}
	for round := 1; ; round++ {
		if len(text.ids) > 0 {
			// No hit is no result (runModelSearch's noTextMatches): Node's statement then carries no
			// id clause and its rows are discarded, so it is not sent here. Otherwise `ids:
			// searchIds`, no cursor and no skip: the search's offset is the page.
			raw.IDs, raw.Cursor = text.ids, ""
			page, _, err := d.listPage(ctx, req, in, raw, level, origin, text.ids)
			if err != nil {
				return nil, err
			}
			shaped = append(shaped, page...)
		}
		cursor := text.cursor
		if text, err = d.refill(ctx, in, level, text, len(shaped), round); err != nil {
			return nil, err
		}
		if text == nil {
			return listAnswer(in, shaped, cursor, origin, path), nil
		}
	}
}

// listPage is one getModelsWithVersions read of raw, shaped (runModelSearch after its search). With
// searchIDs, the items keep the search's order and the statement's cursor is dropped.
func (d *Deps) listPage(ctx context.Context, req ListRequest, in *ListInput, raw RawInput, level int, origin string, searchIDs []int) ([]any, string, error) {
	res, err := d.getModelsWithVersions(ctx, withVersionsInput{
		raw:         raw,
		hidePrivate: hidePrivateModels(in, &raw),
		ownScoped:   d.Config.ServeOwnUsername && ownUsername(req.Viewer, in.Username),
	})
	if err != nil {
		return nil, "", err
	}
	items := res.items
	cursor := res.nextCursor
	if searchIDs != nil {
		// The search's order, not the statement's (getModelsWithVersions re-sorts): each hit the
		// statement returned, in hit order; a hit it did not return is left out.
		items = inSearchOrder(searchIDs, items)
		cursor = ""
	}
	// runModelSearch's trainingDataListing over every item's versions (all their files, before the
	// shaper's own filters).
	versions := make([]superjson.Object, 0, len(items))
	for _, it := range items {
		versions = append(versions, it.versions...)
	}
	listing, err := d.trainingDataListing(ctx, versions, listingRequest{host: req.Host, sqlHash: req.TrainingDataSQL, rules: req.Rules})
	if err != nil {
		return nil, "", err
	}
	opts := shapeOptions{
		level: level, downloadBase: origin, nsfwImagePassthrough: in.Nsfw && !req.RegionRestricted,
		primaryFileOnly: in.PrimaryFileOnly, imageLocation: d.Config.ImageLocation, listing: listing,
		unicodeNames: raw.misses.filename, supportsGeneration: in.SupportsGeneration,
	}
	if req.Viewer != nil {
		// runModelSearch's `{ metadata: user?.filePreferences }`.
		opts.filePreferences = req.Viewer.FilePreferences
	}
	shaped := make([]any, 0, len(items))
	for _, it := range items {
		o, err := shapeModel(it, opts)
		if err != nil {
			return nil, "", err
		}
		shaped = append(shaped, o)
	}
	return shaped, cursor, nil
}

// hidePrivateModels is getModelsRaw's `!ids && !username && !user && !followed && !collectionId`
// (model.service.ts): the search's ids are an array, even empty; followed is the parsed value,
// collectionId the favorites list's collection.
func hidePrivateModels(in *ListInput, raw *RawInput) bool {
	return raw.IDs == nil && in.Username == "" && in.User == "" && !in.Followed && raw.CollectionID == 0
}

// textSearchRounds is the most searches one text-search page makes: the handler's TEXT_SEARCH_ROUNDS.
const textSearchRounds = 3

// refill is the handler's next text-search round: the hits after text's, enough to fill the page
// from have items, or nil when the page is done (no more hits, full, or round is the last).
func (d *Deps) refill(ctx context.Context, in *ListInput, level int, text *textPage, have, round int) (*textPage, error) {
	if text.cursor == "" || have >= in.Limit || round >= textSearchRounds {
		return nil, nil
	}
	offset, err := strconv.Atoi(text.cursor)
	if err != nil {
		return nil, err
	}
	return d.searchPage(ctx, in, level, offset, in.Limit-have)
}

// textPage is resolveModelSearchIds' answer: the page's ids in the index's order, and the next
// offset when the lookahead hit came back ("" = none).
type textPage struct {
	ids    []int
	cursor string
}

// searchPage runs the request's text search for limit hits from offset. A failed search falls back
// (`v1-models-query-search-failed`): Node makes its own call and answers it (a 503 on a brownout). A
// search the guard rejected (ErrSearchRejected: the circuit open, the concurrency cap reached) was
// never made: it is handed back at once as an unanswered text query (`v1-models-query`), counted on
// its own by the guard's OnReject.
func (d *Deps) searchPage(ctx context.Context, in *ListInput, level, offset, limit int) (*textPage, error) {
	at := *in
	at.TextOffset, at.Limit = offset, limit
	hits, err := d.Search.SearchModelIDs(ctx, searchRequest(&at, level, d.Config.CoverageNext))
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if errors.Is(err, ErrSearchRejected) {
			return nil, fallback.New("v1-models-query")
		}
		return nil, fallback.New("v1-models-query-search-failed")
	}
	page := &textPage{ids: hits}
	if len(hits) > limit {
		page.ids = hits[:limit]
		page.cursor = strconv.Itoa(offset + limit)
	}
	return page, nil
}

// inSearchOrder is `searchIds.map((id) => items.find((m) => m.id === id)).filter(isDefined)`.
func inSearchOrder(ids []int, items []*item) []*item {
	byID := make(map[int]*item, len(items))
	for _, it := range items {
		if id, ok := intOf(getVal(it.base, "id")); ok {
			if _, seen := byID[id]; !seen {
				byID[id] = it
			}
		}
	}
	out := make([]*item, 0, len(ids))
	for _, id := range ids {
		if it := byID[id]; it != nil {
			out = append(out, it)
		}
	}
	return out
}

// listAnswer is the handler's body: `{ items, metadata: { nextCursor, nextPage, currentPage?,
// pageSize? } }`, the undefined members left out. cursor is the next cursor ("" = none): a string, the
// statement's CONCAT, except for Recently Added, whose cursor is the bare int column `ci."id"`, which
// node-postgres reads as a number (nextCursorValue).
func listAnswer(in *ListInput, items []any, cursor, origin, path string) *Answer {
	if items == nil {
		items = []any{}
	}
	meta := superjson.Object{}
	if cursor != "" {
		meta = append(meta, superjson.Field{Key: "nextCursor", Val: nextCursorValue(in.Sort, cursor)})
		params := feed.WithParam(in.Query, "cursor", cursor)
		meta = append(meta, superjson.Field{Key: "nextPage", Val: origin + path + "?" + feed.QSStringify(params)})
	}
	if in.Page > 0 && in.Cursor == "" {
		meta = append(meta, superjson.Field{Key: "currentPage", Val: int64(in.Page)}, superjson.Field{Key: "pageSize", Val: int64(in.Limit)})
	}
	return &Answer{
		Body:    superjson.Object{{Key: "items", Val: items}, {Key: "metadata", Val: meta}},
		Trivial: len(items) == 0,
	}
}

// nextCursorValue is metadata.nextCursor as Node writes it: getModelsRaw's `cursorId` column, the
// lookahead row's. For Recently Added that is `ci."id"` (an int4 node-postgres hands over as a number,
// so res.json writes it bare); every other sort's is a CONCAT, a string. cursor is that value's decimal
// text (modelRowFrom), so it reads back as the same integer.
func nextCursorValue(sort, cursor string) any {
	if sort == SortRecentlyAdded {
		if n, err := strconv.ParseInt(cursor, 10, 64); err == nil {
			return n
		}
	}
	return cursor
}

// tagBlocked is isBlockedTagName(tagname ?? tag, blocked names lowercased): the name, lowercased, is
// one of the blocked tags' names. An empty name is never blocked. With Config.ServeTagUnicode the test
// is JS's own lowercasing (feed.BlockedTags.BlockedNameMatch), any name it does not decide falling
// back; otherwise the name is ASCII (ParseList), and a blocked name that is not falls back, since Go's
// lowercasing of it is not always JS's.
func (d *Deps) tagBlocked(ctx context.Context, tag string) (bool, error) {
	if tag == "" {
		return false, nil
	}
	if d.Blocked == nil {
		return false, fallback.New("blocked-tags-unconfigured")
	}
	if d.Config.ServeTagUnicode {
		blocked, decided, err := d.Blocked.BlockedNameMatch(ctx, tag)
		if err != nil {
			return false, err
		}
		if !decided {
			return false, fallback.New("v1-models-tag")
		}
		return blocked, nil
	}
	names, ascii, err := d.Blocked.NamesASCII(ctx)
	if err != nil {
		return false, err
	}
	if !ascii {
		return false, fallback.New("v1-models-tag")
	}
	return names[strings.ToLower(tag)], nil
}
