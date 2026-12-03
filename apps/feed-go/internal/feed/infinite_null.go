package feed

import (
	"errors"
)

// The null port of image.getInfinite (InfinitePorts.NullParity, FEED_GO_INFINITE_NULL_PARITY).
//
// getInfiniteImagesSchema types every key `.optional()` or `.default(…)`, never `.nullish()`: a JSON
// null (one with no superjson `undefined` annotation: trpc.DecodeEnvelope removes those) is refused
// by the schema on every key but three, and the app answers the request its 400 BAD_REQUEST whatever
// else the input holds. The parser below read such a null as an absent key, so the request was
// computed and served where the app refuses it.
//
// With the port on, the null is read as the schema reads it:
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
//     this is decided by the route once the viewer resolves (InfiniteInput.LevelNull).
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

// NullRefusedPath reports the path of the null err refuses (InfinitePorts.NullParity), if err is one.
func NullRefusedPath(err error) (string, bool) {
	var r nullRefusal
	if errors.As(err, &r) {
		return r.path, true
	}
	return "", false
}

// infiniteNullRefused is the input's first null the schema refuses (nullRefusal), or nil when it
// holds none; and the level key holding a null, "" for none (decided by the route:
// InfiniteInput.LevelNull).
func infiniteNullRefused(m map[string]any) (levelNull string, err error) {
	return "", nil
}
