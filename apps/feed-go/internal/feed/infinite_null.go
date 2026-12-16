package feed

import (
	"errors"
	"slices"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// The null reading of image.getInfinite (FEED_GO_INFINITE_NULL_PARITY, server.Server.InfiniteNullParity),
// read by the route ahead of ParseInfiniteWith.
//
// getInfiniteImagesSchema types every key `.optional()` or `.default(…)`, never `.nullish()`: a JSON
// null (one with no superjson `undefined` annotation: trpc.DecodeEnvelope removes those) is refused
// by the schema on every key but three, and the app answers the request its 400 BAD_REQUEST whatever
// else the input holds. The parser below read such a null as an absent key, so the request was
// computed and served where the app refuses it.
//
// With the switch on, the null is read as the schema reads it:
//
//   - refused (nullRefusal): any top-level schema key but the ones below, an entry of a list key
//     (each list's element type is required), and an entry, or its `type` / `targetId`, of
//     `hubExcludedSources` (both required in hubSourceExclusionSchema);
//   - accepted, as false: `fromPlatform`, `notPublished`, `scheduled` (z.coerce.boolean: Boolean(null)
//     is false), which the parser already reads so;
//   - rewritten ahead of the schema: `browsingLevel` and `preCapBrowsingLevel`. applyDomainFeature
//     runs before the input parser and clamps both to the domain cap, `(null ?? 0) & cap || cap` = the
//     cap, so under a cap the null is the cap (the parser's absent key, the same level), and only
//     where nothing is capped does the schema see, and refuse, the null. The cap is the viewer's, so
//     this is decided by the route once the viewer resolves (InfiniteNullRefused's levelNull).
//
// A key outside the schema is stripped by zod whatever its value, so a null there is nothing here.

// nullAcceptedKeys are the schema keys a JSON null passes (z.coerce.boolean).
var nullAcceptedKeys = map[string]bool{"fromPlatform": true, "notPublished": true, "scheduled": true}

// levelKeys are the schema keys applyDomainFeature rewrites before the schema reads them.
var levelKeys = map[string]bool{"browsingLevel": true, "preCapBrowsingLevel": true}

// nullRefusedLists are the schema's list keys, each of a required element type: a null entry is
// refused.
var nullRefusedLists = []string{
	"baseModels", "excludedTagIds", "excludedUserIds", "generation", "hatTeams", "ids", "include",
	"postIds", "prioritizedUserIds", "reactions", "tags", "techniques", "tools", "types",
}

// nullRefusal marks an `input-invalid` fallback whose input holds a null the schema refuses (path:
// the first such key, or `key.N` / `key.N.field` for a nested one, a schema name, safe to log and to
// answer with). NullRefusedPath reads it.
type nullRefusal struct {
	error
	path string
}

func (e nullRefusal) Unwrap() error { return e.error }

// NullRefusedPath reports the path of the null err refuses (InfiniteNullRefused), if err is one.
func NullRefusedPath(err error) (string, bool) {
	var r nullRefusal
	if errors.As(err, &r) {
		return r.path, true
	}
	return "", false
}

// InfiniteNullRefused reads the input's JSON nulls as getInfiniteImagesSchema does: err is its first
// null the schema refuses (nullRefusal: the `input-invalid` fallback, NullRefusedPath its path, first in
// key order), nil when it holds none; levelNull is the level key holding a null ("" = none;
// `browsingLevel` before `preCapBrowsingLevel`), which ParseInfiniteWith reads as absent and the route
// decides by the domain cap. Read before ParseInfiniteWith: a refused null is the schema's 400 whatever
// else the input holds.
func InfiniteNullRefused(m map[string]any) (levelNull string, err error) {
	// Key order, so the path named is the same whatever the map's order.
	keys := mapKeys(m)
	slices.Sort(keys)
	for _, k := range keys {
		v := m[k]
		if !imagesSchema.Has(k) {
			continue // stripped by zod, whatever its value
		}
		if path := nullPath(k, v); path != "" {
			if levelKeys[k] {
				if levelNull == "" || k == "browsingLevel" {
					levelNull = k
				}
				continue
			}
			return "", nullRefusal{fallback.NewfSafe("input-invalid", "null", "a null the schema refuses"), path}
		}
	}
	return levelNull, nil
}

// nullPath is the path of the first null in key k's value v the schema refuses ("" = none): v itself
// (but on nullAcceptedKeys), an entry of a list key, or an entry of `hubExcludedSources` or its
// required `type` / `targetId`. A value of another shape is left to the readers (any refusal of theirs
// is the same 400; a null is the one they read as absent).
func nullPath(k string, v any) string {
	if v == nil {
		if nullAcceptedKeys[k] {
			return ""
		}
		return k
	}
	list, isList := v.([]any)
	if !isList {
		return ""
	}
	if k == "hubExcludedSources" {
		for i, e := range list {
			if e == nil {
				return k + "." + strconv.Itoa(i)
			}
			entry, isObj := e.(map[string]any)
			if !isObj {
				continue
			}
			for _, f := range []string{"targetId", "type"} {
				if fv, ok := entry[f]; ok && fv == nil {
					return k + "." + strconv.Itoa(i) + "." + f
				}
			}
		}
		return ""
	}
	if !slices.Contains(nullRefusedLists, k) {
		return ""
	}
	for i, e := range list {
		if e == nil {
			return k + "." + strconv.Itoa(i)
		}
	}
	return ""
}
