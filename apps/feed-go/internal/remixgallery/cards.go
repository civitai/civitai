// Package remixgallery answers `placement.getRemixGalleryCardSummaries` (DESIGN.md §22). This commit
// holds only the API the tests compile against; the port follows.
package remixgallery

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

type HiddenPrefs interface {
	HiddenUserIDs(ctx context.Context, userID int) (ids []int, ok bool, err error)
}

const HostsKey = "packed:caches:remix-gallery-hosts"

type Audience int

const (
	AudienceUnknown Audience = iota
	AudienceNone
	AudienceEveryone
)

func ParseAudience(string) (Audience, error) { return AudienceUnknown, nil }

type Deps struct {
	Replica    Querier
	Hosts      *hydrate.PackedReader
	Hidden     HiddenPrefs
	Storylines Audience
}

const maxExcluded = 30000

type CardsInput struct {
	IDs   []int
	Level *int
}

func ParseCardsInput(map[string]any) (CardsInput, error) { return CardsInput{}, nil }

func (in CardsInput) CardsLevel(int, bool) int { return 0 }

type CardsRequest struct {
	Input    CardsInput
	Level    int
	ViewerID int
}

func ServeCards(context.Context, *Deps, CardsRequest) (superjson.Object, error) {
	return nil, fallback.New("remix-gallery-unported")
}
