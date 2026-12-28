package hiddenprefs

import (
	"context"
	"math"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// UserListFields are the fields UserIDs reads: the createUserCache caches whose value is a list of
// `{ id, username }` rows (HiddenUsers, BlockedUsers, BlockedByUsers).
var UserListFields = map[string]bool{FieldHiddenUsers: true, FieldBlockedUsers: true, FieldBlockedByUsers: true}

// UserIDs is `(await X.getCached({ userId })).map((u) => u.id)` for each of fields (each one of
// UserListFields), in order, read from the same hash Serve reads and filled the same way: one HGETALL,
// then every field the hash does not hold (absent, empty, null or not unpacking) read from its
// createUserCache callback's query (the block lists on the primary) and, with the write-back, written
// back through its lease (Deps.fill). Only fields is read or filled: a missing field the caller does not
// name is left as it is, as getCached leaves it.
//
// Handed back (a fallback): ReasonHashFailed, ReasonFieldMiss (FillMisses off, or a block list with no
// Primary), ReasonFillFailed, and ReasonShape for a field that is not a list of objects whose `id` is a
// safe integer (Node's `.map((u) => u.id)` over anything else is not modelled). A field outside
// UserListFields is ReasonFieldMiss, read or not.
func UserIDs(ctx context.Context, d *Deps, userID int, fields ...string) ([][]int, error) {
	for _, f := range fields {
		if !UserListFields[f] {
			return nil, fallback.Newf(ReasonFieldMiss, "%s is not a user list", f)
		}
	}
	lists, missing, err := d.readFields(ctx, userID, fields)
	if err != nil {
		return nil, err
	}
	if len(missing) > 0 {
		// No moderated tags: no user list's fill reads them (only the implicit images' does).
		if err := d.fill(ctx, userID, missing, lists, nil); err != nil {
			return nil, err
		}
	}
	out := make([][]int, len(fields))
	for i, f := range fields {
		ids, err := entryUserIDs(lists[f])
		if err != nil {
			return nil, err
		}
		out[i] = ids
	}
	return out, nil
}

// entryUserIDs is `list.map((u) => u.id)` for a list of objects each holding a safe-integer `id`;
// anything else is ReasonShape.
func entryUserIDs(list []any) ([]int, error) {
	out := make([]int, 0, len(list))
	for _, e := range list {
		o, isObj := e.(jspack.Obj)
		if !isObj {
			return nil, fallback.Newf(ReasonShape, "a %T user entry", e)
		}
		v, _ := o.Get("id")
		f, isNum := v.(float64)
		if !isNum || f != math.Trunc(f) || math.Abs(f) > 1<<53-1 {
			return nil, fallback.Newf(ReasonShape, "a user id %v", v)
		}
		out = append(out, int(f))
	}
	return out, nil
}
