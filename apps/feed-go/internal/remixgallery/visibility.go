package remixgallery

import (
	"context"
	"math"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// VisibilityInput is a parsed getRemixGalleryVisibilitySchema input.
type VisibilityInput struct {
	ImageID int
	// Level is `browsingLevel` as sent (nil: absent).
	Level *int
}

// ParseVisibilityInput reads the input getRemixGalleryVisibilitySchema accepts, as ParseCardsInput
// does: `input-unknown-key` for a key outside it, `input-invalid` for an `imageId` that is not a
// positive safe integer or a `browsingLevel` that is not an integer from 0 to 2^31-1 (the schema takes
// any number at or above 0; a fraction is not modelled), and `input-invalid` too for an id past int4
// (the schema accepts it; Node's primary read of the target then fails).
func ParseVisibilityInput(raw map[string]any) (VisibilityInput, error) {
	for k := range raw {
		if k != "imageId" && k != "browsingLevel" {
			return VisibilityInput{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	f, ok := number(raw["imageId"])
	if !ok || f != math.Trunc(f) || f < 1 || f > maxSafeInteger {
		return VisibilityInput{}, fallback.New("input-invalid")
	}
	in := VisibilityInput{ImageID: int(f)}
	if v, present := raw["browsingLevel"]; present {
		f, ok := number(v)
		if !ok || f != math.Trunc(f) || f < 0 || f > math.MaxInt32 {
			return VisibilityInput{}, fallback.New("input-invalid")
		}
		l := int(f)
		in.Level = &l
	}
	if !isPgInt4(in.ImageID) {
		return VisibilityInput{}, fallback.New("input-invalid")
	}
	return in, nil
}

// VisibilityLevel is the level the service is called with, as CardsLevel computes it but with this
// schema's default (every browsing level).
func (in VisibilityInput) VisibilityLevel(domainCap int, green bool) int {
	return routerLevel(in.Level, browsing.AllLevels, domainCap, green)
}

// VisibilityRequest is one call.
type VisibilityRequest struct {
	Input VisibilityInput
	// Level is VisibilityInput.VisibilityLevel for the request.
	Level int
	// ViewerID is the signed-in viewer (0: none). A moderator, an API key's user and a banned session
	// are the caller's to hand back.
	ViewerID int
}

// ServeVisibility answers the call as getRemixGalleryVisibility does. STUB: the tests and goldens land
// first; the port follows.
func ServeVisibility(context.Context, *Deps, VisibilityRequest) (superjson.Object, error) {
	return nil, fallback.New("remix-visibility-stub")
}
