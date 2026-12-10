// Package resourceselect answers `model.getResourceSelect` (getResourceSelectModels,
// src/server/services/resource-select.service.ts): the generator's resource picker, one page of
// models-index documents for a tab, filters and query. Its Node CPU is serializing those documents
// (about 47 KB per model), which this service does cheaply; the search call is the one Node makes.
// DESIGN.md §23.
package resourceselect

import (
	"bytes"
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Index is MODELS_SEARCH_INDEX (packages/civitai-shared/src/search-index-queue.ts).
const Index = "models_v9"

// Querier runs one statement on the replica.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Searcher posts one search to an index and returns the response body (v1models.MeiliClient.SearchRaw:
// the backend Node's `searchClient` talks to).
type Searcher interface {
	SearchRaw(ctx context.Context, index string, body []byte) ([]byte, error)
}

// Deps are what Serve reads.
type Deps struct {
	// Replica answers the liked tab's bookmark reads (getUserBookmarkedModels' statements).
	Replica Querier
	Search  Searcher
	// Official is getOfficialModelIds (hydrate.Sources.OfficialModels: its cache, read as Node reads it).
	Official func(ctx context.Context) ([]hydrate.OfficialModel, error)
	// CoverageNext and LoadingOpenToAll mirror the `generation-coverage-next` and
	// `generation-loading-open-to-all` flags (FEED_GO_GENERATION_COVERAGE_NEXT,
	// FEED_GO_GENERATION_LOADING_OPEN_TO_ALL) that coverageAudience reads.
	CoverageNext, LoadingOpenToAll bool
	// ServeOfficialPin is FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN (default off): serve the default
	// browse's first page while official models of the requested types exist, its pin read from Pin.
	// Off, or Pin nil, that page is handed back (resource-select-official-pin).
	ServeOfficialPin bool
	// Pin reads officialPinRecordsCache (PackedPin): Node writes it, this service only reads it.
	Pin PinReader
}

// Request is one call.
type Request struct {
	Input Input
	// ViewerID is the session user (0: signed out).
	ViewerID int
}

// searchBody is the body meilisearch-js posts for index.search(query, params): `q`, then the params
// JSON.stringify keeps (an undefined one dropped). Key order does not change the answer.
type searchBody struct {
	Q      string   `json:"q"`
	Filter *string  `json:"filter,omitempty"`
	Sort   []string `json:"sort,omitempty"`
	Offset *int     `json:"offset,omitempty"`
	Limit  int      `json:"limit"`
}

// meiliSort is meiliSortFor.
func meiliSort(sort string) []string {
	switch sort {
	case "popularity":
		return []string{"metrics.thumbsUpCount:desc"}
	case "newest":
		return []string{"createdAt:desc"}
	}
	return nil
}

// Serve answers the call as getResourceSelectModels does, for the shapes served here. Handed back:
//
//   - `resource-select-coverage`: generation-coverage-next on without loading open to all (whether
//     the viewer is a member then turns on their tier);
//   - `resource-select-tab`: the featured tab, and the recent tab outside the generator
//     (resolveTabIDs); `resource-select-bookmarks-missing`: a liked tab with no bookmark collection;
//   - `resource-select-official-pin`: the first page of the default browse while official models of the
//     requested types exist (Node prepends them from Postgres-built index records), unless
//     ServeOfficialPin is on and Node's record cache answers every one of those ids (pin.go);
//   - the official-models cache's own reasons (hydrate.Sources.OfficialModels), read only where Node
//     reads it;
//   - `resource-select-search`: a failed search call or a response that is not a search answer (Node
//     answers a transient one with SERVICE_UNAVAILABLE, another with a 500);
//   - `resource-select-hit` and `resource-select-value`: a document transformModelHits throws on or
//     treats otherwise, or a value JSON.parse or the writers here read otherwise.
func Serve(ctx context.Context, d *Deps, req Request) (superjson.Object, error) {
	// coverageAudience: `next` off is a member whoever asks; on, open to all is too. Only those two
	// audiences are served (a member is the one coverageFilter reads as a single field).
	if d.CoverageNext && !d.LoadingOpenToAll {
		return nil, fallback.New("resource-select-coverage")
	}
	in := req.Input
	if in.Lookup != nil {
		return lookup(ctx, d, req)
	}
	tabIDs, err := resolveTabIDs(ctx, d, in, req.ViewerID)
	if err != nil {
		return nil, err
	}
	pinActive := in.Tab == "all" && in.Query == "" && len(in.FilterTypes) == 0 &&
		len(in.FilterBaseModels) == 0 && !in.FilterLoaded && !in.FilterTurbo &&
		in.FilterSamplingMode == "" && in.TagName == ""
	var exclude []int
	var pinned []any
	if pinActive {
		official, err := d.Official(ctx)
		if err != nil {
			return nil, err
		}
		for _, m := range official {
			for _, r := range in.Resources {
				if r.Type == m.Type {
					exclude = append(exclude, m.ID)
					break
				}
			}
		}
		if (in.Cursor == nil || *in.Cursor == 0) && len(exclude) > 0 {
			// The first page leads with the official models, read from Node's record cache before the
			// search so a miss costs no search.
			if pinned, err = pinnedItems(ctx, d, in, exclude); err != nil {
				return nil, err
			}
		}
	}
	offset := 0
	if in.Cursor != nil {
		offset = *in.Cursor
	}
	filter := buildFilter(filterInput{in: in, viewerID: req.ViewerID, coverageNext: d.CoverageNext, excludeIDs: exclude, tabIDs: tabIDs})
	hits, err := search(ctx, d, searchBody{Q: in.Query, Filter: filter, Sort: meiliSort(in.Sort), Offset: &offset, Limit: in.Limit})
	if err != nil {
		return nil, err
	}
	items, err := transformHits(hits)
	if err != nil {
		return nil, err
	}
	if len(pinned) > 0 {
		// `items = [...officialItems, ...items]`: the stream already excludes these ids.
		items = append(pinned, items...)
	}
	var next any = superjson.Undefined{}
	if len(hits) == in.Limit {
		next = float64(offset + in.Limit)
	}
	return answer(items, next, d.CoverageNext), nil
}

// lookup is lookupResourceSelectModel: a pasted link's model or version, through the same visibility
// rules with the type, base-model, tag and pricing filters dropped, one hit.
func lookup(ctx context.Context, d *Deps, req Request) (superjson.Object, error) {
	in := req.Input
	base := in
	base.Tab, base.TagName = "all", ""
	base.Resources, base.FilterTypes, base.FilterBaseModels = nil, nil, nil
	base.FilterLoaded, base.FilterTurbo, base.FilterSamplingMode = false, false, ""
	f := false
	base.HidePaid = &f
	var model, version clause
	if in.Lookup.ModelID != 0 {
		model = eq("id", in.Lookup.ModelID)
	}
	if in.Lookup.ModelVersionID != 0 {
		version = eq("versions.id", in.Lookup.ModelVersionID)
	}
	filter := and(buildFilter(filterInput{in: base, viewerID: req.ViewerID, coverageNext: d.CoverageNext}), model, version)
	hits, err := search(ctx, d, searchBody{Q: "", Filter: filter, Limit: 1})
	if err != nil {
		return nil, err
	}
	items, err := transformHits(hits)
	if err != nil {
		return nil, err
	}
	return answer(items, superjson.Undefined{}, d.CoverageNext), nil
}

// resolveTabIDs is resolveTabIds: the liked tab's bookmarked models, the recent tab's list on the
// generator (the history ids the client sends), an empty list for either signed out (it restricts to
// nothing), and nil for the tabs that restrict nothing (all, official, mine). Handed back
// (resource-select-tab): the featured tab, and the recent tab of any other picker (its list is a
// database read per source, not ported).
func resolveTabIDs(ctx context.Context, d *Deps, in Input, viewerID int) ([]int, error) {
	switch in.Tab {
	case "all", "official", "mine":
		return nil, nil
	case "liked":
		if viewerID == 0 {
			return []int{}, nil
		}
		return bookmarkedModels(ctx, d, viewerID)
	case "recent":
		if viewerID == 0 {
			return []int{}, nil
		}
		if in.SelectSource == "generation" {
			if in.RestrictToIDs == nil {
				return []int{}, nil
			}
			return in.RestrictToIDs, nil
		}
	}
	return nil, fallback.Newf("resource-select-tab", "%s", in.Tab)
}

// The statements getUserBookmarkedModels' two Prisma reads send (src/server/services/user.service.ts):
// the viewer's bookmark collections, then the model collection's items.
const (
	sqlBookmarkCollections = `SELECT "id", "type"::text FROM "Collection" WHERE "userId" = $1 AND "mode" = 'Bookmark'::"CollectionMode"`
	sqlCollectionModels    = `SELECT "modelId" FROM "CollectionItem" WHERE "collectionId" = $1`
)

// bookmarkedModels is getUserBookmarkedModels: the first Model-type bookmark collection the read
// returns (getUserBookmarkCollections, in its order), then its items' model ids, nulls dropped, in the
// order the read returns them. A viewer with no such collection is handed back
// (resource-select-bookmarks-missing): Node creates it (ensureBookmarkCollection), a write.
func bookmarkedModels(ctx context.Context, d *Deps, viewerID int) ([]int, error) {
	if d.Replica == nil {
		return nil, fallback.New("resource-select-unconfigured")
	}
	rows, err := d.Replica.Query(ctx, sqlBookmarkCollections, viewerID)
	if err != nil {
		return nil, err
	}
	collection := 0
	for rows.Next() {
		var id int
		var typ *string // CollectionType is nullable
		if err := rows.Scan(&id, &typ); err != nil {
			rows.Close()
			return nil, err
		}
		if typ != nil && *typ == "Model" && collection == 0 {
			collection = id
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if collection == 0 {
		return nil, fallback.New("resource-select-bookmarks-missing")
	}
	items, err := d.Replica.Query(ctx, sqlCollectionModels, collection)
	if err != nil {
		return nil, err
	}
	defer items.Close()
	ids := []int{}
	for items.Next() {
		var id *int
		if err := items.Scan(&id); err != nil {
			return nil, err
		}
		if id != nil {
			ids = append(ids, *id)
		}
	}
	return ids, items.Err()
}

// answer is `{ items, nextCursor, coverageNext, member }`.
func answer(items []any, next any, coverageNext bool) superjson.Object {
	return superjson.Object{
		{Key: "items", Val: items},
		{Key: "nextCursor", Val: next},
		{Key: "coverageNext", Val: coverageNext},
		{Key: "member", Val: true},
	}
}

var errSearch = fallback.New("resource-select-search")

// search posts body and returns the response's `hits`, each as JSON.parse reads it.
func search(ctx context.Context, d *Deps, body searchBody) ([]any, error) {
	if d.Search == nil {
		return nil, fallback.New("resource-select-unconfigured")
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(body); err != nil {
		return nil, err
	}
	raw, err := d.Search.SearchRaw(ctx, Index, bytes.TrimSpace(buf.Bytes()))
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fallback.Wrap("resource-select-search", err)
	}
	v, err := parseJS(raw)
	if err != nil {
		return nil, fallback.Wrap("resource-select-value", err)
	}
	obj, ok := v.(superjson.Object)
	if !ok {
		return nil, errSearch
	}
	h, _ := get(obj, "hits")
	hits, ok := h.([]any)
	if !ok {
		return nil, errSearch
	}
	return hits, nil
}

func transformHits(hits []any) ([]any, error) {
	out := make([]any, 0, len(hits))
	for _, h := range hits {
		t, err := transformHit(h)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}
