package resourceselect

import (
	"math"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// errHit is a search hit transformModelHits would throw on, or treat in a way not modelled here.
var errHit = fallback.New("resource-select-hit")

// transformHit is transformModelHits' map over one hit (src/shared/search/models-transform.ts):
//
//	{ ...item, nsfwLevel: flagifyBrowsingLevel(item.nsfwLevel),
//	  publishedAt / lastVersionAt / earlyAccessDeadline: a truthy value as `new Date(value)`, else as is,
//	  tags: item.tags.map((t) => t.id),
//	  images: item.images?.map((image) => ({ ...image, tags: handleOldImageTags(image.tags) })) ?? [] }
//
// Each assigned key stays where the spread put it, or is appended when the hit has none (a missing date
// is then `undefined`). Handed back (resource-select-hit): an `nsfwLevel` that is not an array of
// numbers, `tags` that is not an array of objects (Node throws on a missing one, and writes null for
// an entry with no `id`, which JS maps to undefined), an image that is not an object, a date value `new Date` would not read
// as an ISO instant here.
func transformHit(hit any) (superjson.Object, error) {
	item, ok := hit.(superjson.Object)
	if !ok {
		return nil, errHit
	}
	out := append(superjson.Object(nil), item...)

	levels, _ := get(item, "nsfwLevel")
	list, ok := levels.([]any)
	if !ok {
		return nil, errHit
	}
	sum := 0.0
	for _, l := range list {
		f, ok := l.(float64)
		if !ok {
			return nil, errHit
		}
		sum += flagValue(f)
	}
	out = set(out, "nsfwLevel", sum)

	for _, k := range []string{"publishedAt", "lastVersionAt", "earlyAccessDeadline"} {
		v, has := get(item, k)
		if !has {
			out = set(out, k, superjson.Undefined{})
			continue
		}
		d, err := dateOf(v)
		if err != nil {
			return nil, err
		}
		out = set(out, k, d)
	}

	tags, _ := get(item, "tags")
	tagList, ok := tags.([]any)
	if !ok {
		return nil, errHit
	}
	ids := make([]any, 0, len(tagList))
	for _, t := range tagList {
		obj, ok := t.(superjson.Object)
		if !ok {
			return nil, errHit
		}
		id, has := get(obj, "id")
		if !has {
			return nil, errHit
		}
		ids = append(ids, id)
	}
	out = set(out, "tags", ids)

	images := []any{}
	if raw, has := get(item, "images"); has && !nullish(raw) {
		list, ok := raw.([]any)
		if !ok {
			return nil, errHit
		}
		for _, im := range list {
			image, ok := im.(superjson.Object)
			if !ok {
				return nil, errHit
			}
			tags, err := oldImageTags(image)
			if err != nil {
				return nil, err
			}
			images = append(images, set(append(superjson.Object(nil), image...), "tags", tags))
		}
	}
	out = set(out, "images", images)
	return out, nil
}

// oldImageTags is handleOldImageTags(image.tags): absent or null is [], a number kept, an object's
// `id` (`tag?.id`).
func oldImageTags(image superjson.Object) ([]any, error) {
	raw, _ := get(image, "tags")
	if nullish(raw) {
		return []any{}, nil
	}
	list, ok := raw.([]any)
	if !ok {
		return nil, errHit
	}
	out := make([]any, 0, len(list))
	for _, t := range list {
		switch v := t.(type) {
		case float64:
			out = append(out, v)
		case superjson.Object:
			id, has := get(v, "id")
			if !has {
				return nil, errHit
			}
			out = append(out, id)
		default:
			return nil, errHit
		}
	}
	return out, nil
}

// isoLayout is Date#toISOString's form, the only date spelling read here.
const isoLayout = "2006-01-02T15:04:05.000Z"

// dateOf is `value ? new Date(value) : value` for one date member: a falsy value (null, undefined, "",
// 0, false) as it is, a Date (a cached record's) as it is, an ISO instant written as toISOString writes
// it as that instant. Anything else is handed
// back: JS Date parsing of other spellings is not modelled.
func dateOf(v any) (any, error) {
	switch t := v.(type) {
	case nil:
		return nil, nil
	case superjson.Undefined:
		// A cached record's member that is undefined (an absent one is assigned undefined above).
		return t, nil
	case time.Time:
		// A cached record's Date (msgpackr's timestamp): `new Date(date)` is the same instant.
		return t, nil
	case bool:
		if !t {
			return false, nil
		}
	case float64:
		if t == 0 {
			return t, nil
		}
	case string:
		if t == "" {
			return t, nil
		}
		d, err := time.Parse(isoLayout, t)
		if err == nil && d.UTC().Format(isoLayout) == t {
			return d.UTC(), nil
		}
	}
	return nil, errHit
}

// flagValue is one element's share of Flags.arrayToInstance (src/shared/utils/flags.ts): the element
// itself when it is one of 2^0..2^31, else 0. The elements are SUMMED, so a repeated level counts twice
// (not browsing.ArrayToInstance's OR).
func flagValue(f float64) float64 {
	if f < 1 || f > 1<<31 || f != math.Trunc(f) {
		return 0
	}
	n := uint64(f)
	if n&(n-1) != 0 {
		return 0
	}
	return f
}

// nullish reports a value `?.` and `??` treat as absent: null or undefined.
func nullish(v any) bool {
	if v == nil {
		return true
	}
	_, undef := v.(superjson.Undefined)
	return undef
}
