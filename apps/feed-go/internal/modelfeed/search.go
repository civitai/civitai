package modelfeed

import (
	"context"
	"errors"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The text search of model.getAll (Ports.Query): getModelsRaw (src/server/services/model.service.ts),
// for a truthy `query` and no non-empty `ids`, asks the models search index for ids
// (`searchClient.index(MODELS_SEARCH_INDEX).search(query, { limit: take ?? 100, filter })`), answers an
// empty page when there is no hit, and otherwise holds the page query to those ids. The page keeps the
// sort's ORDER BY, not the index's order; the search takes no offset and no sort, and runs on every
// getModelsRaw call (every page of getModelsFeed's loop) with the same options.

// searchRequest is getModelsRaw's search call: the models index, the query as sent, `limit: take`,
// and one filter, `nsfwLevel IN [<the level's bits>]`, only for a truthy level
// (`browsingLevel ? … : undefined`, then `.filter(isDefined)`).
func searchRequest(query string, level, take int) v1models.SearchRequest {
	filter := []string{}
	if level != 0 {
		filter = append(filter, "nsfwLevel IN ["+strings.Join(levelBits(level), ",")+"]")
	}
	return v1models.SearchRequest{Index: v1models.ModelsSearchIndex, Query: query, Limit: take, Filter: filter}
}

// levelBits is Flags.instanceToArray(level): the level's bits, lowest first.
func levelBits(level int) []string {
	var out []string
	for v := level; v > 0; v &= v - 1 {
		out = append(out, strconv.Itoa(v&-v))
	}
	return out
}

// searchModelIDs runs the search. No search backend configured is `input-query` (the Node app then
// makes its own call). A call the guard rejected (v1models.ErrSearchRejected: the circuit open, the
// concurrency cap reached) was never made and is `input-query` too; any other failure is
// `model-query-search-failed`: Node makes its own call and decides its own answer (its 503 on a
// brownout).
func (d *Deps) searchModelIDs(ctx context.Context, query string, level, take int) ([]int, error) {
	if d.Search == nil {
		return nil, fallback.New("input-query")
	}
	ids, err := d.Search.SearchModelIDs(ctx, searchRequest(query, level, take))
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if errors.Is(err, v1models.ErrSearchRejected) {
			return nil, fallback.New("input-query")
		}
		return nil, fallback.Wrap("model-query-search-failed", err)
	}
	return ids, nil
}
