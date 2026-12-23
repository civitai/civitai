package v1models

import (
	"context"
	"fmt"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// The caller's own lists on `GET /api/v1/models` (FEED_GO_V1_MODELS_SERVE_OWN_LIST; DESIGN.md §16.16):
// `hidden`, `followed` and `favorites`, read for the viewer the server decided (ListRequest.Viewer,
// ListRequest.OwnList). Node (src/pages/api/v1/models/index.ts, model.service.ts getModelsRaw):
//
//   - favorites (index.ts:104-109): getUserBookmarkCollections({ userId }) reads the user's Bookmark
//     collections on the replica and CREATES the Article and the Model one when either is missing
//     (user.service.ts getUserBookmarkCollections, dbWrite.collection.create); the Model one's id is the
//     list's collectionId. getModelsRaw then checks getUserCollectionPermissionsById (the owner reads)
//     and keeps the models with a CollectionItem in it that getAvailableCollectionItemsFilterForUser
//     lets the user see (model.service.ts:1194-1230);
//   - hidden (:956-963): the viewer's ModelEngagement rows of type Hide;
//   - followed (:965-985): the users the viewer follows (UserEngagement type Follow), or `1 = 0` when
//     there are none;
//   - followed and favorites turn hidePrivateModels off (:849): non-Public versions are listed.
//
// What this service does not answer exactly as Node does is handed back, each under its own reason:
// a write Node would make first (`v1-models-own-list-favorites-missing`), a bookmark collection Node
// would pick among several (`-favorites-multiple`), a collection gone between the two reads
// (`-favorites-gone`) or not the viewer's (`-favorites-permission`), a Recently Added favorites list
// without Config.ServeOwnListRecent (`-favorites-recently-added`; with it, RawQuery's CollectionItem join
// ordered by the item id, model.service.ts:1211-1215 and :1254) and an own list with no viewer
// (`v1-models-own-list-signed-out`).

// ErrFavoritesMissing is the reason of a favorites request whose Article or Model bookmark collection
// does not exist yet: Node creates them before it answers (a write), so the request goes to Node.
const ErrFavoritesMissing = "v1-models-own-list-favorites-missing"

// ownLists is what the viewer's own lists add to the statement (RawInput.HiddenBy and the rest).
type ownLists struct {
	hiddenBy        int
	followed        bool
	followedUserIDs []int
	collectionID    int
	viewerID        int
}

// apply sets o on raw.
func (o ownLists) apply(raw *RawInput) {
	raw.HiddenBy = o.hiddenBy
	raw.Followed = o.followed
	raw.FollowedUserIDs = o.followedUserIDs
	raw.CollectionID = o.collectionID
	if o.collectionID != 0 {
		raw.CollectionViewerID = o.viewerID
	}
}

// readOwnLists reads the lists in names for viewer v on the replica, as the handler and getModelsRaw
// read them. Nothing is read for a query naming no own list as truthy.
func (d *Deps) readOwnLists(ctx context.Context, in *ListInput, v *ListViewer) (ownLists, error) {
	if in.followedSignedOut && v != nil && v.ID != 0 {
		// `followed` was read under ListPorts.FollowedSignedOut (OwnList off), which covers a caller with
		// no user only. A viewer's own `followed` is their follow list, read only with
		// FEED_GO_V1_MODELS_SERVE_OWN_LIST (OwnList): handed back as it was before that lift, whatever the
		// value, never read here.
		return ownLists{}, fallback.New("v1-models-followed")
	}
	if !in.ownList() {
		return ownLists{}, nil
	}
	if v == nil || v.ID == 0 {
		if in.followedSignedOut && !in.Favorites && !in.Hidden {
			// `followed` read for a caller with no user (ListPorts.FollowedSignedOut): `followed &&
			// sessionUser?.id` adds no clause; hidePrivateModels reads in.Followed.
			return ownLists{}, nil
		}
		// An own-list caller (OwnList) naming a list as truthy with no viewer: `hidden && sessionUser?.id`
		// and the rest. Not ported for that caller, whatever the lists; a caller with no user and OwnList off
		// naming `followed` alone is the branch above (FollowedSignedOut), and `favorites` / `hidden`
		// without OwnList are the authedOnly 401 at parse.
		return ownLists{}, fallback.New("v1-models-own-list-signed-out")
	}
	if d.DB == nil {
		return ownLists{}, fallback.New("v1-models-own-list-unconfigured")
	}
	o := ownLists{viewerID: v.ID}
	if in.Favorites {
		if in.Sort == SortRecentlyAdded && !d.Config.ServeOwnListRecent {
			return ownLists{}, fallback.New("v1-models-own-list-favorites-recently-added")
		}
		id, err := d.favoritesCollection(ctx, v.ID)
		if err != nil {
			return ownLists{}, err
		}
		o.collectionID = id
	}
	if in.Hidden {
		o.hiddenBy = v.ID
	}
	if in.Followed {
		ids, err := d.followedUserIDs(ctx, v.ID)
		if err != nil {
			return ownLists{}, err
		}
		o.followed, o.followedUserIDs = true, ids
	}
	return o, nil
}

// favoritesCollection is getUserBookmarkCollections' read and its Model collection's id, then
// getUserCollectionPermissionsById's read of that collection. Node creates a missing Article or Model
// Bookmark collection (ErrFavoritesMissing here: a write), and `collections.find` picks the first Model
// one of an unordered read (several: handed back).
func (d *Deps) favoritesCollection(ctx context.Context, userID int) (int, error) {
	rows, err := queryRows(ctx, d.DB, `SELECT "id", "type"::text AS "type" FROM "Collection" WHERE "userId" = $1 AND "mode" = 'Bookmark'::"CollectionMode"`, userID)
	if err != nil {
		return 0, err
	}
	article, model, id := false, 0, 0
	for _, r := range rows {
		t, _ := r["type"].(string)
		switch t {
		case "Article":
			article = true
		case "Model":
			model++
			n, ok := hydrate.Int(r["id"])
			if !ok {
				return 0, fmt.Errorf("bookmark collection id %v is not an integer", r["id"])
			}
			id = n
		}
	}
	if !article || model == 0 {
		if !d.Config.ServeFavoritesMissing || d.Primary == nil {
			return 0, fallback.New(ErrFavoritesMissing)
		}
		if model == 0 {
			return d.favoritesModelMissing(ctx, userID)
		}
		// Only the Article collection is missing: the app creates it and lists the Model one, which the
		// replica holds. The list is the same without the write.
	}
	if model > 1 {
		return 0, fallback.New("v1-models-own-list-favorites-multiple")
	}
	// getUserCollectionPermissionsById({ userId, id }): read on the collection's owner, and the owner
	// reads (manage, read and write set; never a contributor). A collection gone since the first read
	// would read as no permission and an empty page after every other lookup: handed back.
	perm, err := queryRows(ctx, d.DB, `SELECT c."userId" FROM "Collection" c WHERE c.id = $1`, id)
	if err != nil {
		return 0, err
	}
	if len(perm) == 0 {
		return 0, fallback.New("v1-models-own-list-favorites-gone")
	}
	if owner, ok := hydrate.Int(perm[0]["userId"]); !ok || owner != userID {
		return 0, fallback.New("v1-models-own-list-favorites-permission")
	}
	return id, nil
}

// NoFavoritesCollection is the collection id favoritesModelMissing answers for a user with no Model
// bookmark collection on the primary either: the one getUserBookmarkCollections would create holds no
// item, so the list reads the items of a collection no row has (ids are positive), and every page is
// computed exactly as for an empty collection (a text query still runs its search rounds).
const NoFavoritesCollection = -1

// favoritesModelMissing is ensureBookmarkCollection for the Model type when the replica holds none
// (Config.ServeFavoritesMissing): the app reads the primary first (`dbWrite.collection.findFirst({
// where: { userId, type, mode: 'Bookmark' } })`). One found there (the replica lags) is not answered
// here: the app lists it, and the items' and permission reads would race the replica
// (ErrFavoritesMissing). None found: the app creates it, empty, and answers the empty list, which is
// answered here without the write (NoFavoritesCollection).
func (d *Deps) favoritesModelMissing(ctx context.Context, userID int) (int, error) {
	rows, err := queryRows(ctx, d.Primary, `SELECT "id" FROM "Collection" WHERE "userId" = $1 AND "type" = 'Model'::"CollectionType" AND "mode" = 'Bookmark'::"CollectionMode" LIMIT 1`, userID)
	if err != nil {
		return 0, fallback.Wrap(ErrFavoritesMissing, err)
	}
	if len(rows) > 0 {
		return 0, fallback.New(ErrFavoritesMissing)
	}
	return NoFavoritesCollection, nil
}

// followedUserIDs is getModelsRaw's `dbRead.user.findUnique({ where: { id }, select: { engagingUsers:
// { select: { targetUser: { select: { id } } }, where: { type: 'Follow' } } } })`: the target of each of
// the user's Follow engagements (UserEngagement's primary key is (userId, targetUserId), so no
// repeats). Their order is the read's, as Node's; it changes no row the IN clause keeps.
func (d *Deps) followedUserIDs(ctx context.Context, userID int) ([]int, error) {
	rows, err := queryRows(ctx, d.DB, `SELECT "targetUserId" FROM "UserEngagement" WHERE "userId" = $1 AND "type" = 'Follow'::"UserEngagementType"`, userID)
	if err != nil {
		return nil, err
	}
	ids := make([]int, 0, len(rows))
	for _, r := range rows {
		n, ok := hydrate.Int(r["targetUserId"])
		if !ok {
			return nil, fmt.Errorf("followed user id %v is not an integer", r["targetUserId"])
		}
		ids = append(ids, n)
	}
	return ids, nil
}
