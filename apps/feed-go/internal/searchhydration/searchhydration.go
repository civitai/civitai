// Package searchhydration answers `user.getSearchHydration` (getUserSearchHydrationHandler,
// src/server/controllers/user.controller.ts): the current profile picture of each user a search page
// shows, read through the profile-pictures cache Node reads (profilePictureCache), because the search
// indexes carry a stale copy. Public, read-only: answered only when the cache answers every id (an
// entry or a notFound marker); a miss is handed back so the app looks it up and fills the entry. Nothing
// is written. DESIGN.md §42.
package searchhydration

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// MaxIDs is getUserSearchHydrationSchema's `.max(200)` (src/server/schema/user.schema.ts).
const MaxIDs = 200

// ReasonID: an id that is not a positive int4. The schema takes any number; Node then looks up that key
// and binds it in the miss statement, which this port does for positive int4 ids only.
const ReasonID = "search-hydration-id"

// Reasons are every reason the package returns (input-invalid and input-unknown-key are the route's).
var Reasons = []string{ReasonID}

var errInvalid = fallback.New("input-invalid")

// inputKeys is the schema's one key and `authed`, which the web client adds to a signed-in browser's
// input and zod strips.
var inputKeys = map[string]bool{"ids": true, "authed": true}

// ParseInput reads `{ ids }` as getUserSearchHydrationSchema does: an array of 1..MaxIDs numbers. A key
// other than `ids` and `authed` is `input-unknown-key` (zod strips it; the client never sends one),
// anything the schema refuses is `input-invalid` (its 400), a number that is not a positive int4 is
// ReasonID.
func ParseInput(raw map[string]any) ([]int, error) {
	for k := range raw {
		if !inputKeys[k] {
			return nil, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	list, ok := raw["ids"].([]any)
	if !ok || len(list) == 0 || len(list) > MaxIDs {
		return nil, errInvalid
	}
	ids := make([]int, len(list))
	outside := false
	for i, v := range list {
		f, ok := number(v)
		if !ok {
			return nil, errInvalid
		}
		if f != math.Trunc(f) || f <= 0 || f > math.MaxInt32 {
			outside = true
			continue
		}
		ids[i] = int(f)
	}
	if outside {
		return nil, fallback.New(ReasonID)
	}
	return ids, nil
}

// number is a JSON number's finite value.
func number(v any) (float64, bool) {
	switch t := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		return f, err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
	case float64:
		return t, !math.IsInf(t, 0) && !math.IsNaN(t)
	}
	return 0, false
}

// Pictures reads the profile pictures of ids (hydrate.Sources.ViewerProfilePictures).
type Pictures interface {
	ViewerProfilePictures(ctx context.Context, ids []int) (map[int]superjson.Object, error)
}

// Serve is the handler: `{ profilePictures: await getProfilePicturesForUsers([...new Set(ids)]) }`, the
// record per user that has a servable picture, keyed by the user's id in ascending order (the integer
// keys of a JS object).
func Serve(ctx context.Context, p Pictures, ids []int) (superjson.Object, error) {
	pics, err := p.ViewerProfilePictures(ctx, ids)
	if err != nil {
		return nil, err
	}
	keys := make([]int, 0, len(pics))
	for id := range pics {
		keys = append(keys, id)
	}
	slices.Sort(keys)
	byUser := make(superjson.Object, 0, len(keys))
	for _, id := range keys {
		byUser = append(byUser, superjson.Field{Key: strconv.Itoa(id), Val: pics[id]})
	}
	return superjson.Object{{Key: "profilePictures", Val: byUser}}, nil
}
