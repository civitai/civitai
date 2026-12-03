// Package resourceselect answers `model.getResourceSelect` (DESIGN.md §23). This commit holds only the
// API the tests compile against; the port follows.
package resourceselect

import (
	"context"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

const Index = "models_v9"

type Searcher interface {
	SearchRaw(ctx context.Context, index string, body []byte) ([]byte, error)
}

type Deps struct {
	Search                         Searcher
	Official                       func(ctx context.Context) ([]hydrate.OfficialModel, error)
	CoverageNext, LoadingOpenToAll bool
}

type Request struct {
	Input    Input
	ViewerID int
}

type Input struct {
	Tab, SelectSource, Query, Sort string
	Cursor                         *int
	Limit                          int
	Resources                      []Resource
	FilterTypes, FilterBaseModels  []string
	FilterLoaded, FilterTurbo      bool
	TagName                        string
	CanGenerate, HidePaid          *bool
	Lookup                         *Lookup
}

type Resource struct {
	Type       string
	BaseModels []string
}

type Lookup struct{ ModelID, ModelVersionID int }

func Parse(map[string]any) (Input, error) { return Input{}, nil }

type filterInput struct {
	in           Input
	viewerID     int
	coverageNext bool
	excludeIDs   []int
}

func buildFilter(filterInput) *string { return nil }

func parseJS([]byte) (any, error) { return nil, nil }

func transformHit(any) (superjson.Object, error) { return nil, nil }

func get(superjson.Object, string) (any, bool) { return nil, false }

func Serve(context.Context, *Deps, Request) (superjson.Object, error) {
	return nil, fallback.New("resource-select-unported")
}
