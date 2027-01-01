// Package generationdata answers `image.getGenerationData` (getImageGenerationData, src/server/
// services/image.service.ts, behind the router's assertGenerationDataAccess): an image's generation
// data (its meta, the resources it used, its tools and techniques) for a signed-in session. It runs
// the image's visibility statement Node runs (assertImageVisibleToViewer, commentv3.ImageVisible) and
// the owner block check from the viewer's cached blocked-by list, decides the media rule
// (viewerCanSeeImageMedia) from that row, reads the image-resources cache Node reads
// (imageResourcesCache) and, with Deps.Resources, looks a miss up on the replica as the cache's lookupFn
// does, the image's generation fields with Node's own statement (getImageGenerationFields) and, where
// the viewer is served a model's other face, the models' faces with Node's statement (listModelFaces).
// It writes nothing. DESIGN.md §36.
//
// Every shape it does not model is handed back by name, so Node answers it: the on-site generations
// (their displayKeys run the generation graph), ComfyUI meta it does not read (Deps.Comfy off, or a
// value parseComfy does not model), an external source, recorded source
// images, songs, an image whose media a block withholds (and, with Deps.MediaCapped off, one rated
// outside the domain cap), a resources-cache miss it does not look up, and every meta value zod reads
// with a coercion, a default or a failure. With Deps.MediaCapped on, an image rated outside the cap is
// answered as Node answers it: the post's collection managers keep the media, everyone else gets the
// meta without its media references (withoutMediaReferences). The on-site generations' displayKeys
// come from the generation form graph (src/shared/form-graph and its engine), which is not ported:
// with Deps.OnSite off they are handed back; with it on they are answered with displayKeys left out
// (undefined), which the image page computes itself in the browser. Off, Deps.ObserveOnSite is told
// what each handed-back on-site meta would have come to with it on (onSiteShadow, no read).
package generationdata

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/devalue"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jskeys"
	"github.com/civitai/civitai/apps/feed-go/internal/modelface"
	"github.com/civitai/civitai/apps/feed-go/internal/safe"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// ResourcesKey is imageResourcesCache's key (REDIS_KEYS.CACHES.IMAGE_RESOURCES): one entry per image,
// `${ResourcesKey}:${id}`, `{ imageId, resources: [...], cachedAt }` for an image with resource rows and
// `{ imageId, notFound: true, cachedAt }` for one without. ttl 8 h with stale-while-revalidate (Node
// serves a stale entry and refreshes it behind the answer; so does this port, without the refresh), a
// 30 s per-pod L1 in Node (not readable here), no compression.
const ResourcesKey = "packed:caches:image-resources"

// Hand-back reasons of this package (the route's own are in internal/server/generationdata.go).
const (
	// ReasonID: an id that is not a positive int4. The schema takes any number; Node answers NOT_FOUND
	// for one past int4 (isPgInt4) and runs the statement for any other.
	ReasonID = "generation-data-id"
	// ReasonImageNotVisible: the visibility statement returned no row (Node: NOT_FOUND).
	ReasonImageNotVisible = "generation-data-image-not-visible"
	// ReasonOwnerBlocked: the image's owner blocked the viewer (amIBlockedByUser; Node: NOT_FOUND).
	ReasonOwnerBlocked = "generation-data-owner-blocked"
	// ReasonPrefsMiss: the viewer's blocked-by list is not cached (Node then reads the database and
	// fills it). Read only when the image is another user's, as amIBlockedByUser reads it.
	ReasonPrefsMiss = "generation-data-prefs-miss"
	// ReasonPrefsUnread: the blocked-by list could not be read (Node's read throws).
	ReasonPrefsUnread = "generation-data-prefs-unread"
	// ReasonMediaBlocked: the image carries a block marker (a `blockedFor` or a Blocked scan). Node
	// withholds its media references from the meta (withoutMediaReferences), or, for an exempt block,
	// does not; neither is modelled.
	ReasonMediaBlocked = "generation-data-media-blocked"
	// ReasonMediaCapped: another user's image (or a KeyUser's own) rated outside the request's domain
	// cap; returned only with Deps.MediaCapped off (FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED). With it
	// on, Serve answers as Node does: collection managers keep the media, others get it withheld.
	ReasonMediaCapped = "generation-data-media-capped"
	// ReasonMediaCappedLookup: with Deps.MediaCapped on, the collection-manager read
	// (ManagesPostCollectionSQL) of a capped image failed.
	ReasonMediaCappedLookup = "generation-data-media-capped-lookup"
	// ReasonImageGone: the generation fields statement found no row after the visibility statement
	// did (Node: NOT_FOUND).
	ReasonImageGone = "generation-data-image-gone"
	// ReasonAudio: a song. Node reads its metadata cache for the remix rule (songAllowsRemix).
	ReasonAudio = "generation-data-audio"
	// ReasonResourcesMiss: the image-resources cache does not answer (no key, a debounce marker, an
	// unreadable value, a failed read) and the miss is not looked up here: no Deps.Resources
	// (FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP off), or a lookup gate refuses it
	// (hydrate.ImageResourceLookup: the use-write flag not known off, a miss Node would not write
	// back, a lag flag). Node looks it up, on the primary when the image's lag flag is set, and writes
	// it back.
	ReasonResourcesMiss = "generation-data-resources-miss"
	// ReasonResourcesLookupFailed: the replica lookup of a miss failed.
	ReasonResourcesLookupFailed = "generation-data-resources-lookup-failed"
	// ReasonCacheID: an entry whose `imageId` is not the id it is filed under.
	ReasonCacheID = "generation-data-cache-id"
	// ReasonCacheValue: an entry or resource record Node would read with a JS coercion this port does
	// not model: `resources` not a list of objects, a record field missing or of another type.
	ReasonCacheValue = "generation-data-cache-value"
	// ReasonComfy: ComfyUI meta (`comfy`) not read here: Deps.Comfy off (FEED_GO_GENERATION_DATA_COMFY),
	// or a value parseComfy does not model (see parseComfy).
	ReasonComfy = "generation-data-comfy"
	// ReasonExternal: an external source (`external`), whose URLs zod validates.
	ReasonExternal = "generation-data-external"
	// ReasonSourceImages: recorded source images (`extra.sourceImageIds`) on an image whose media the
	// viewer may see. Node reads each source's visibility to decide the media references
	// (viewerCanSeeSourceMedia). Where the image's own media is withheld Node never asks (its `&&`
	// stops first), and neither does this port.
	ReasonSourceImages = "generation-data-source-images"
	// ReasonOnSite: an on-site generation (isImageMetaOnSite), with Deps.OnSite off
	// (FEED_GO_GENERATION_DATA_ON_SITE). Its displayKeys come from the generation graph
	// (getGenerationDisplayKeys), which is not ported. With it on, the call goes on to the checks after
	// it and is answered with displayKeys undefined.
	ReasonOnSite = "generation-data-on-site"
	// ReasonMetaValue: a meta value imageMetaOutput reads with a coercion, a failure or a shape this
	// port does not model (a number where a string is read, a string where a number is, a null, a key
	// that is not plain ASCII where the ControlNet rule reads keys, `__proto__`).
	ReasonMetaValue = "generation-data-meta-value"
	// ReasonValue: an answer value superjson writes otherwise than the writer here (a string that is
	// not plain UTF-8, a number that is not finite or is -0, an integer past 2^53).
	ReasonValue = "generation-data-value"
)

// Querier runs one statement on the replica (the pool Node's kyselyRead reads).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// BlockedBy reads the viewer's BlockedByUsers cache (modelfeed.PackedHiddenPrefs.BlockedByUserIDs):
// ok false when it is not cached.
type BlockedBy interface {
	BlockedByUserIDs(ctx context.Context, userID int) (ids []int, ok bool, err error)
}

// ResourcesLookup answers an image-resources miss as the cache's lookupFn does
// (hydrate.ImageResourceLookup.Records): the image's records in row order, ok false where the miss is
// handed back instead.
type ResourcesLookup interface {
	Records(ctx context.Context, id int, writable bool) (records []superjson.Object, ok bool, err error)
}

// Deps are what Serve reads.
type Deps struct {
	// Cache reads the ResourcesKey entries; never written here.
	Cache *hydrate.PackedReader
	// Resources looks an image-resources miss up on the replica (FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP);
	// nil hands every miss back (ReasonResourcesMiss), before the generation fields are read.
	Resources ResourcesLookup
	// Replica answers the visibility statement, the generation fields and the model faces.
	Replica Querier
	// Prefs reads the viewer's blocked-by list.
	Prefs BlockedBy
	// Comfy answers ComfyUI meta (FEED_GO_GENERATION_DATA_COMFY): the parsed graph in the meta and the
	// `comfy` process. Off, any `comfy` key is the ReasonComfy hand-back.
	Comfy bool
	// MediaCapped answers an image rated outside the domain cap (FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED):
	// a session or a full-scope personal key that manages the post's collection keeps the media (one
	// replica read, ManagesPostCollectionSQL), everyone else is served the meta without its media
	// references. Off, it is the ReasonMediaCapped hand-back.
	MediaCapped bool
	// OnSite answers an on-site generation (FEED_GO_GENERATION_DATA_ON_SITE) instead of handing it back
	// (ReasonOnSite): the call goes on through the checks after the meta (the resources lookup, the
	// faces, the process, the answer's values), each of which still hands back where it applies, and is
	// answered with `onSite: true` and displayKeys undefined. The web client computes the keys in the
	// browser when the field is absent; Node, which runs the graph, writes them (or null) itself.
	OnSite bool
	// ObserveOnSite, when set, is told each on-site meta that reached the on-site check, by the switch
	// (OnSiteSwitchOff, OnSiteSwitchOn) and what it came to (OnSiteOutcome): with OnSite on, how the call
	// ended; off, what it would have come to with it on (onSiteShadow: no read made for it)
	// (feed_go_generation_data_on_site_total).
	ObserveOnSite func(switchState, outcome string)
	// Observe, when set, is told how the image-resources cache answered each call that reached it:
	// CacheHit, CacheNotFound, CacheLookup or CacheMiss (feed_go_generation_data_resources_cache_total).
	// A miss handed back for another reason before its lookup (the generation fields, a song, the meta)
	// is told nothing.
	Observe func(outcome string)
}

// The image-resources cache outcomes Deps.Observe is told: an entry with resources (CacheHit), a
// notFound marker (CacheNotFound: no resources), a miss looked up on the replica (CacheLookup, rows or
// none), or a miss handed back as ReasonResourcesMiss or ReasonResourcesLookupFailed (CacheMiss: no
// key, a debounce marker, an unreadable value or a failed read, not looked up or its lookup failed).
const (
	CacheHit      = "hit"
	CacheNotFound = "not_found"
	CacheLookup   = "lookup"
	CacheMiss     = "miss"
)

// CacheOutcomes are the outcomes, in that order (the metric is seeded on each).
var CacheOutcomes = []string{CacheHit, CacheNotFound, CacheLookup, CacheMiss}

// The switch states Deps.ObserveOnSite is told: Deps.OnSite off (the meta was handed back as
// ReasonOnSite; the outcome is the shadow's) or on (the outcome is the call's own).
const (
	OnSiteSwitchOff = "off"
	OnSiteSwitchOn  = "on"
)

// The outcomes Deps.ObserveOnSite is told besides a hand-back reason (OnSiteOutcome):
//   - OnSiteServed: answered (on), or every check after the on-site one passes (off);
//   - OnSiteLookupUnread: off only, the image-resources entry is a miss Deps.Resources would look up on
//     the replica. The shadow does not make that read, so it does not know what the lookup and the
//     checks after it would come to;
//   - OnSiteError: an error that is not a hand-back (a failed statement; Node's 500).
//
// Any other outcome is the hand-back reason the call reached (on) or would reach (off) next.
const (
	OnSiteServed       = "served"
	OnSiteLookupUnread = "lookup-unread"
	OnSiteError        = "error"
)

// OnSiteOutcomes are the outcomes an on-site meta can come to past the on-site check, as this package
// decides them (the metric is seeded on each, and on the route's own reason for Request.ShowSfwFace):
// served, the unread lookup, an error, the resources lookup's hand-backs (on only), a record it cannot
// read, and the process's and the answer's value checks.
var OnSiteOutcomes = []string{OnSiteServed, OnSiteLookupUnread, OnSiteError, ReasonResourcesMiss,
	ReasonResourcesLookupFailed, ReasonCacheValue, ReasonMetaValue, ReasonValue}

// OnSiteOutcome is what Deps.ObserveOnSite is told for a call that ended in err: OnSiteServed for none,
// the hand-back's reason, else OnSiteError. Every reason past the on-site check is a constant (this
// package's, or the route's for Request.ShowSfwFace), so the label stays bounded.
func OnSiteOutcome(err error) string {
	if err == nil {
		return OnSiteServed
	}
	if r := fallback.Reason(err); r != "" {
		return r
	}
	return OnSiteError
}

var errInvalid = fallback.New("input-invalid")

// inputKeys are getByIdSchema's key; `authed` is the key the web client adds to a signed-in browser's
// input (authedCacheBypassLink), which zod strips.
var inputKeys = map[string]bool{"id": true, "authed": true}

// ParseInput reads the input getByIdSchema accepts (raw is trpc.ParseInput's, numbers as json.Number)
// and returns the image id. Handed back, the schema's refusals first:
//
//   - `input-unknown-key`: a key other than id and authed (zod strips it);
//   - `input-invalid`: `id` missing or not a number (the schema's 400);
//   - ReasonID (see it).
func ParseInput(raw map[string]any) (int, error) {
	for k := range raw {
		if !inputKeys[k] {
			return 0, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	id, ok := number(raw["id"])
	if !ok {
		return 0, errInvalid
	}
	if id != math.Trunc(id) || id < 1 || id > math.MaxInt32 {
		return 0, fallback.New(ReasonID)
	}
	return int(id), nil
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

// Request is one call.
type Request struct {
	ImageID int
	// ViewerID is the viewer's user: never a moderator (as the request reads it) or banned (the server
	// hands those back). Unless KeyUser, it is a session or a full-scope personal API key
	// (isSessionOrFullUserKey), so ownerOrModeratorViewer(ctx) is this user, actsAsModerator is false
	// and ownerSeesHeld is true.
	ViewerID int
	// KeyUser marks a viewer whose credential carries neither the owner's nor the moderator's view: an
	// API key that is not a full-scope personal key (a scoped or System key, an OAuth client's token),
	// whose user createContext still sets as ctx.user (assertGenerationDataAccess passes it) with any
	// moderator rights withheld. getImageGenerationData then reads ownerOrModeratorViewer(ctx) as
	// undefined: the visibility statement with no viewer and ownerSeesHeld false
	// (commentv3.ImageVisibleSignedOut), no owner block check
	// (amIBlockedByUser runs only with a userId, so the blocked-by list is not read), and
	// viewerCanSeeImageMedia without the owner's exemption (canViewImageMedia and the collection-manager
	// read both need isSessionOrFullUserKey): the domain cap alone, for the owner too.
	KeyUser bool
	// Cap is the request's domain cap (domainBrowsingLevelCap: browsing.DomainCap for a signed-in
	// viewer); 0 is no cap.
	Cap int
	// Red is modelFaceSite(getRequestBoardDomainColor(req)) == 'red'.
	Red bool
	// ShowSfwFace is showsSfwFace(getRequestBrowsingLevel(ctx)): asked only when a resource's model
	// face has to be read. An error hands the call back.
	ShowSfwFace func() (bool, error)
}

// Serve answers getImageGenerationData for an image: the visibility statement, the viewer's
// blocked-by list and the image-resources entry read together; then the owner block check, the media
// rule, the generation fields, the meta, and the model faces when a resource's model may be served by
// another face. A failed statement is an error; every other shape Node answers otherwise is a named
// hand-back (see the Reason constants).
func Serve(ctx context.Context, d *Deps, req Request) (superjson.Object, error) {
	var (
		row       *commentv3.ImageVisibleRow
		blockedBy []int
		prefsOK   bool
		prefsErr  error
		b         = hydrate.NewBatch()
		entry     = d.Cache.QueueOrdered(b, ResourcesKey, []int{req.ImageID}, 0)
		g, gctx   = errgroup.WithContext(ctx)
	)
	g.Go(safe.Go(func() (err error) {
		if req.KeyUser {
			row, err = commentv3.ImageVisibleSignedOut(gctx, d.Replica, req.ImageID)
			return err
		}
		row, err = commentv3.ImageVisible(gctx, d.Replica, req.ImageID, req.ViewerID)
		return err
	}))
	if !req.KeyUser {
		g.Go(safe.Go(func() error {
			blockedBy, prefsOK, prefsErr = d.Prefs.BlockedByUserIDs(gctx, req.ViewerID)
			return nil
		}))
	}
	g.Go(safe.Go(func() error { b.Exec(gctx); return nil }))
	if err := g.Wait(); err != nil {
		return nil, err
	}
	if row == nil {
		return nil, fallback.New(ReasonImageNotVisible)
	}
	// amIBlockedByUser: the viewer's own image is never blocked, and its cache is not read. A KeyUser
	// viewer has no userId there, so Node runs no block check.
	if !req.KeyUser && row.UserID != req.ViewerID {
		switch {
		case prefsErr != nil:
			return nil, fallback.Wrap(ReasonPrefsUnread, prefsErr)
		case !prefsOK:
			return nil, fallback.New(ReasonPrefsMiss)
		case slices.Contains(blockedBy, row.UserID):
			return nil, fallback.New(ReasonOwnerBlocked)
		}
	}
	// viewerCanSeeImageMedia (image.service.ts:8795), before the generation fields as Node reads it.
	showMedia := true
	if err := mediaVisible(row, req); err != nil {
		if fallback.Reason(err) != ReasonMediaCapped || !d.MediaCapped {
			return nil, err
		}
		if showMedia, err = collectionManager(ctx, d.Replica, row, req); err != nil {
			return nil, err
		}
	}
	got := entry.Entries()
	_, cached := got[req.ImageID]
	var resources []resource
	if cached || d.Resources == nil {
		r, err := cachedResources(got, req.ImageID, d.Observe)
		if err != nil {
			return nil, err
		}
		resources = r
	}
	f, err := readFields(ctx, d.Replica, req.ImageID)
	if err != nil {
		return nil, err
	}
	if f == nil {
		return nil, fallback.New(ReasonImageGone)
	}
	if f.typ == "audio" {
		return nil, fallback.New(ReasonAudio)
	}
	m, err := readMeta(f, d.Comfy, !showMedia)
	if err != nil {
		return nil, err
	}
	// A miss is looked up once nothing before it hands the call back (serveRest).
	lookup := !cached && d.Resources != nil
	writable := lookup && entry.Writable()[req.ImageID]
	if !m.onSite {
		return serveRest(ctx, d, req, f, m, resources, lookup, writable)
	}
	if !d.OnSite {
		if d.ObserveOnSite != nil {
			d.ObserveOnSite(OnSiteSwitchOff, onSiteShadow(req, f, m, resources, lookup))
		}
		return nil, fallback.New(ReasonOnSite)
	}
	v, err := serveRest(ctx, d, req, f, m, resources, lookup, writable)
	if d.ObserveOnSite != nil {
		d.ObserveOnSite(OnSiteSwitchOn, OnSiteOutcome(err))
	}
	return v, err
}

// serveRest is Serve past the meta: a miss looked up (lookup: not cached and Deps.Resources set;
// writable: a miss Node would write back), the model faces, then the answer.
func serveRest(ctx context.Context, d *Deps, req Request, f *fields, m meta, resources []resource,
	lookup, writable bool) (superjson.Object, error) {
	var err error
	if lookup {
		// Node fetches the cache after the generation fields; a miss is looked up here, once nothing
		// else hands the call back, so a hand-back costs no replica read.
		if resources, err = lookedUp(ctx, d, req.ImageID, writable); err != nil {
			return nil, err
		}
	}
	if resources, err = servedNames(ctx, d.Replica, resources, req); err != nil {
		return nil, err
	}
	return answer(req.ImageID, f, m, resources)
}

// onSiteShadow is what an on-site meta handed back with Deps.OnSite off would have come to with it on
// (OnSiteOutcome), decided from what Serve has already read, with no read of its own and nothing
// written: serveRest's steps in its order, each without its I/O.
//
//   - lookup (a miss Deps.Resources would look up on the replica): OnSiteLookupUnread. The lookup is a
//     replica read made only for this, so it is not made, and what it and the checks after it would
//     come to is not known;
//   - the faces: Request.ShowSfwFace (the session's saved level, no read) is asked where serveRest
//     asks it, so its hand-back is counted; the faces statement is not sent. It only renames a
//     resource (its sfwName) or fails as a statement does, so the outcome it leaves out is an error
//     or a value check on a .com name;
//   - the answer: built over the cached resources and checked as serveRest's (the process's
//     ReasonMetaValue, the values' ReasonValue), then dropped.
func onSiteShadow(req Request, f *fields, m meta, resources []resource, lookup bool) string {
	if lookup {
		return OnSiteLookupUnread
	}
	if len(resources) > 0 {
		if _, err := req.ShowSfwFace(); err != nil {
			return OnSiteOutcome(err)
		}
	}
	_, err := answer(req.ImageID, f, m, resources)
	return OnSiteOutcome(err)
}

// mediaVisible is viewerCanSeeImageMedia for a viewer who is not a moderator, as far as this port
// decides it: nil when the viewer may see the image's media (so the meta keeps its media references),
// else a hand-back. A block marker refuses it to everyone but its owner on an exempt block
// (ownerMediaAllowed), so any block is handed back (ReasonMediaBlocked). Otherwise the owner sees it
// (on a session or a full-scope personal key only: never a KeyUser), and anyone else when the domain
// caps nothing or the image's rating is within the cap (canViewImageMedia); outside it Node asks the
// post's collection managers (ReasonMediaCapped; for a KeyUser it asks nobody and withholds the media
// references). Serve decides ReasonMediaCapped with Deps.MediaCapped (collectionManager), or hands it back.
func mediaVisible(row *commentv3.ImageVisibleRow, req Request) error {
	if row.BlockedFor != nil || row.Ingestion == "Blocked" {
		return fallback.New(ReasonMediaBlocked)
	}
	if (!req.KeyUser && row.UserID == req.ViewerID) || req.Cap == 0 {
		return nil
	}
	// isRatingWithinCap: unrated and mixed ratings reaching above the cap fail closed.
	if row.NsfwLevel != 0 && row.NsfwLevel&req.Cap == row.NsfwLevel {
		return nil
	}
	return fallback.New(ReasonMediaCapped)
}

// resource is one image-resources record, the fields getImageGenerationData reads.
type resource struct {
	imageID, modelVersionID, modelID  any
	strength                          any
	modelName, modelType, versionName string
	baseModel                         any
	modelIDNum                        float64
}

// cachedResources is imageResourcesCache.fetch([id])[id]?.resources ?? []: an entry's records, none
// for a notFound marker. ReasonResourcesMiss for a miss, ReasonCacheID for an entry filed under another
// id, ReasonCacheValue for a record this port does not read as Node does.
func cachedResources(got map[int]hydrate.OrderedEntry, id int, observe func(string)) ([]resource, error) {
	e, ok := got[id]
	if !ok {
		if observe != nil {
			observe(CacheMiss)
		}
		return nil, fallback.New(ReasonResourcesMiss)
	}
	if v, _ := e.Value.Get("imageId"); !sameNumber(v, id) {
		return nil, fallback.Newf(ReasonCacheID, "%v under %d", v, id)
	}
	if e.NotFound {
		if observe != nil {
			observe(CacheNotFound)
		}
		return nil, nil
	}
	v, _ := e.Value.Get("resources")
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.Newf(ReasonCacheValue, "resources is a %T", v)
	}
	out := make([]resource, 0, len(list))
	for _, item := range list {
		o, ok := item.(superjson.Object)
		if !ok {
			return nil, fallback.Newf(ReasonCacheValue, "a resource is a %T", item)
		}
		r, err := resourceOf(o)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if observe != nil {
		observe(CacheHit)
	}
	return out, nil
}

// lookedUp is imageResourcesCache's lookupFn for a miss (d.Resources): the image's records read as a
// cached entry's are (resourceOf), none for an image with no row. ReasonResourcesMiss where a lookup
// gate refuses it, ReasonResourcesLookupFailed for a failed lookup.
func lookedUp(ctx context.Context, d *Deps, id int, writable bool) ([]resource, error) {
	observe := func(o string) {
		if d.Observe != nil {
			d.Observe(o)
		}
	}
	records, ok, err := d.Resources.Records(ctx, id, writable)
	switch {
	case err != nil:
		observe(CacheMiss)
		return nil, fallback.Wrap(ReasonResourcesLookupFailed, err)
	case !ok:
		observe(CacheMiss)
		return nil, fallback.New(ReasonResourcesMiss)
	}
	out := make([]resource, 0, len(records))
	for _, o := range records {
		r, err := resourceOf(o)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	observe(CacheLookup)
	return out, nil
}

// resourceOf reads one cached record: the numbers as numbers, the names as strings, strength a number
// or null, baseModel a string or null. Anything else is ReasonCacheValue.
func resourceOf(o superjson.Object) (resource, error) {
	var r resource
	for _, k := range []string{"imageId", "modelVersionId", "modelId"} {
		v, ok := o.Get(k)
		if _, isNum := num(v); !ok || !isNum {
			return r, fallback.Newf(ReasonCacheValue, "%s is a %T", k, v)
		}
	}
	r.imageID, _ = o.Get("imageId")
	r.modelVersionID, _ = o.Get("modelVersionId")
	r.modelID, _ = o.Get("modelId")
	// The faces statement binds it as an int4 (a model id always is one).
	if r.modelIDNum, _ = num(r.modelID); r.modelIDNum != math.Trunc(r.modelIDNum) || r.modelIDNum < 1 || r.modelIDNum > math.MaxInt32 {
		return r, fallback.Newf(ReasonCacheValue, "modelId %v", r.modelID)
	}
	for _, k := range []string{"modelName", "modelType", "versionName"} {
		v, _ := o.Get(k)
		s, ok := v.(string)
		if !ok {
			return r, fallback.Newf(ReasonCacheValue, "%s is a %T", k, v)
		}
		switch k {
		case "modelName":
			r.modelName = s
		case "modelType":
			r.modelType = s
		default:
			r.versionName = s
		}
	}
	strength, ok := o.Get("strength")
	if _, isNum := num(strength); !ok || (strength != nil && !isNum) {
		return r, fallback.Newf(ReasonCacheValue, "strength is a %T", strength)
	}
	r.strength = strength
	base, ok := o.Get("baseModel")
	if _, isString := base.(string); !ok || (base != nil && !isString) {
		return r, fallback.Newf(ReasonCacheValue, "baseModel is a %T", base)
	}
	r.baseModel = base
	return r, nil
}

// sameNumber reports whether a decoded `imageId` is the number id.
func sameNumber(v any, id int) bool {
	f, ok := num(v)
	return ok && f == float64(id)
}

// num is a decoded number as the float64 JS holds (int64, uint64 or float64).
func num(v any) (float64, bool) {
	switch t := v.(type) {
	case int64:
		return float64(t), true
	case uint64:
		return float64(t), true
	case float64:
		return t, true
	}
	return 0, false
}

// FieldsSQL is getImageGenerationFields' statement (packages/civitai-db-queries/src/image.db.ts) as
// Kysely compiles it. Its text is Node's, byte for byte (the golden test holds it).
const FieldsSQL = `select "Image"."hideMeta", "Image"."generationProcess", "Image"."meta", "Image"."type", (select coalesce(json_agg(json_build_object('notes', "ImageTool"."notes", 'tool', json_build_object('id', "Tool"."id", 'name', "Tool"."name", 'icon', "Tool"."icon", 'domain', "Tool"."domain", 'priority', "Tool"."priority")) order by "Tool"."priority" asc), '[]') as "tools" from "ImageTool" inner join "Tool" on "Tool"."id" = "ImageTool"."toolId" where "ImageTool"."imageId" = "Image"."id") as "tools", (select coalesce(json_agg(agg), '[]') from (select "ImageTechnique"."notes", json_build_object('id', "Technique"."id", 'name', "Technique"."name") as "technique" from "ImageTechnique" inner join "Technique" on "Technique"."id" = "ImageTechnique"."techniqueId" where "ImageTechnique"."imageId" = "Image"."id") as agg) as "techniques" from "Image" where "Image"."id" = $1`

// fields is the generation fields row.
type fields struct {
	hideMeta          bool
	generationProcess *string
	typ               string
	// meta is the jsonb text, nil for SQL NULL.
	meta              []byte
	tools, techniques []any
}

// readFields runs FieldsSQL: nil when the image has no row. The json columns are parsed as pg parses
// them (JSON.parse: the text's key order, array-index keys first).
func readFields(ctx context.Context, q Querier, id int) (*fields, error) {
	rows, err := q.Query(ctx, FieldsSQL, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out *fields
	for rows.Next() {
		var (
			f                 fields
			tools, techniques []byte
		)
		if err := rows.Scan(&f.hideMeta, &f.generationProcess, &f.meta, &f.typ, &tools, &techniques); err != nil {
			return nil, err
		}
		if f.tools, err = jsonList(tools); err != nil {
			return nil, err
		}
		if f.techniques, err = jsonList(techniques); err != nil {
			return nil, err
		}
		if out == nil {
			out = &f
		}
	}
	return out, rows.Err()
}

// jsonList parses a json array column.
func jsonList(b []byte) ([]any, error) {
	v, err := parseJS(b)
	if err != nil {
		return nil, err
	}
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.Newf(ReasonValue, "a json column is a %T", v)
	}
	return list, nil
}

// parseJS is JSON.parse: devalue.ParseJSON with every object's keys put in JS own-key order.
func parseJS(b []byte) (any, error) {
	v, err := devalue.ParseJSON(b)
	if err != nil {
		return nil, err
	}
	return jsOrder(v), nil
}

func jsOrder(v any) any {
	switch t := v.(type) {
	case superjson.Object:
		o := jskeys.Order(t, func(f superjson.Field) string { return f.Key })
		for i := range o {
			o[i].Val = jsOrder(o[i].Val)
		}
		return o
	case []any:
		for i := range t {
			t[i] = jsOrder(t[i])
		}
		return t
	}
	return v
}

// meta is what the answer takes from the image's meta: the `meta` it serves (nil for undefined),
// whether the parse kept `hideMeta` out, and isComfy (`!!data.comfy`, read before the media references
// are withheld, which drops the graph: image.service.ts:8825), and onSite (isImageMetaOnSite of the
// served meta: Serve hands it back unless Deps.OnSite, and the answer's `onSite` is it).
type meta struct {
	value  superjson.Object
	set    bool
	comfy  bool
	onSite bool
}

// readMeta is the meta half of getImageGenerationData: imageMetaOutput.safeParse(image.meta), then
// (withheld: the viewer may not see the image's media) withoutMediaReferences, then, unless hideMeta,
// removeEmpty({ ...rest, clipSkip }) with `Clip skip` folded into clipSkip (image.service.ts:8823-8837).
// A meta that is not an object fails the parse, as SQL NULL does: no meta. Handed back before the
// parse: ReasonComfy (unless comfy: the comfy port is on), ReasonExternal, ReasonSourceImages (on the
// raw meta, as Node reads it, and only when not withheld: viewerCanSeeSourceMedia runs only after
// showMedia); then ReasonMetaValue for a value the parse reads otherwise (and ReasonComfy for a comfy
// value parseComfy does not model). The served meta's on-site test is meta.onSite, which Serve decides
// (ReasonOnSite with Deps.OnSite off).
func readMeta(f *fields, comfy, withheld bool) (meta, error) {
	if f.meta == nil {
		return meta{}, nil
	}
	v, err := parseJS(f.meta)
	if err != nil {
		return meta{}, err
	}
	raw, ok := v.(superjson.Object)
	if !ok {
		// safeParse fails on anything but an object: data is {}, meta undefined.
		return meta{}, nil
	}
	if _, ok := raw.Get("comfy"); ok && !comfy {
		return meta{}, fallback.New(ReasonComfy)
	}
	if _, ok := raw.Get("external"); ok {
		return meta{}, fallback.New(ReasonExternal)
	}
	if extra, ok := raw.Get("extra"); ok && !withheld {
		if eo, isObj := extra.(superjson.Object); isObj {
			if _, ok := eo.Get("sourceImageIds"); ok {
				return meta{}, fallback.New(ReasonSourceImages)
			}
		}
	}
	if f.hideMeta {
		// The parse's outcome reaches only `external`, absent here (a comfy value it would refuse
		// changes nothing either: the meta is withheld whatever it holds).
		return meta{}, nil
	}
	data, err := parseMeta(raw)
	if err != nil {
		return meta{}, err
	}
	_, isComfy := data.Get("comfy")
	if withheld {
		data = withoutMediaReferences(data)
	}
	// The spread and removeEmpty build new objects, whose array-index keys JS puts first, ascending.
	out := jskeys.Order(removeEmpty(withClipSkip(data)), func(f superjson.Field) string { return f.Key })
	return meta{value: out, set: true, comfy: isComfy, onSite: onSite(out)}, nil
}

// withClipSkip is `const { 'Clip skip': legacyClipSkip, clipSkip = legacyClipSkip, external, ...rest }
// = data` then `{ ...rest, clipSkip }`: clipSkip, or the legacy key when it is undefined, last.
func withClipSkip(data superjson.Object) superjson.Object {
	legacy, _ := data.Get("Clip skip")
	clip, ok := data.Get("clipSkip")
	if !ok || isUndefined(clip) {
		clip, ok = legacy, legacy != nil
	}
	out := make(superjson.Object, 0, len(data)+1)
	for _, f := range data {
		if f.Key == "Clip skip" || f.Key == "clipSkip" || f.Key == "external" {
			continue
		}
		out = append(out, f)
	}
	if !ok {
		clip = superjson.Undefined{}
	}
	return append(out, superjson.Field{Key: "clipSkip", Val: clip})
}

func isUndefined(v any) bool { _, ok := v.(superjson.Undefined); return ok }

// removeEmpty is lodash omitBy(isNil || an empty array) over the top-level keys.
func removeEmpty(o superjson.Object) superjson.Object {
	out := make(superjson.Object, 0, len(o))
	for _, f := range o {
		switch t := f.Val.(type) {
		case nil, superjson.Undefined:
			continue
		case []any:
			if len(t) == 0 {
				continue
			}
		}
		out = append(out, f)
	}
	return out
}

// onSiteAudioBaseModels and onSiteAudioEcosystems are ON_SITE_AUDIO_BASE_MODELS and
// ON_SITE_AUDIO_ECOSYSTEMS (src/server/utils/image-onsite.ts), which
// src/server/utils/__tests__/image-onsite.test.ts holds to the generator's audio base models.
var onSiteAudioBaseModels = map[string]bool{
	"ACE Audio": true, "MiniMax Music 3": true, "YuE2": true, "Sonilo": true, "Seed Audio": true,
}

var onSiteAudioEcosystems = map[string]bool{
	"Ace": true, "MiniMaxMusic3": true, "YuE2": true, "Sonilo": true, "SeedAudio": true,
}

// onSiteSourceWorkflows is ON_SITE_SOURCE_WORKFLOWS (src/server/utils/image-onsite.ts).
var onSiteSourceWorkflows = map[string]bool{
	"vid2vid:upscale": true, "vid2vid:interpolate": true, "vid2vid:preprocess": true,
	"img2img:preprocess": true, "img2img:remove-background": true,
}

// onSite is isImageMetaOnSite: civitaiResources present, a song's `txt2music` workflow with an
// audio ecosystem (isOnSiteSongMeta), or a workflow in onSiteSourceWorkflows; no Version key, and
// no Model key unless it is an AIR string.
func onSite(m superjson.Object) bool {
	if _, ok := m.Get("civitaiResources"); !ok && !onSiteSong(m) && !onSiteSourceWorkflow(m) {
		return false
	}
	if _, ok := m.Get("Version"); ok {
		return false
	}
	if model, ok := m.Get("Model"); ok {
		s, isString := model.(string)
		return isString && strings.HasPrefix(s, "urn:air:")
	}
	return true
}

// Mirrors isOnSiteSongMeta (src/server/utils/image-onsite.ts).
func onSiteSong(m superjson.Object) bool {
	if workflow, _ := m.Get("workflow"); workflow != "txt2music" {
		return false
	}
	baseModel, _ := m.Get("baseModel")
	if b, ok := baseModel.(string); ok && onSiteAudioBaseModels[b] {
		return true
	}
	ecosystem, _ := m.Get("ecosystem")
	e, ok := ecosystem.(string)
	return ok && onSiteAudioEcosystems[e]
}

// Mirrors isOnSiteSourceWorkflowMeta (src/server/utils/image-onsite.ts).
func onSiteSourceWorkflow(m superjson.Object) bool {
	workflow, _ := m.Get("workflow")
	w, isString := workflow.(string)
	return isString && onSiteSourceWorkflows[w]
}

// answer is getImageGenerationData's return value for image id.
func answer(id int, f *fields, m meta, resources []resource) (superjson.Object, error) {
	var metaVal, process any = superjson.Undefined{}, superjson.Undefined{}
	if m.set {
		metaVal = m.value
		p, err := processOf(m.value, m.comfy, f.generationProcess)
		if err != nil {
			return nil, err
		}
		process = p
	}
	res := make([]any, len(resources))
	for i, r := range resources {
		var strength any = superjson.Undefined{}
		if s, ok := num(r.strength); ok && s != 0 && strengthType(r.modelType) {
			strength = s / 100
		}
		res[i] = superjson.Object{
			{Key: "imageId", Val: r.imageID},
			{Key: "modelVersionId", Val: r.modelVersionID},
			{Key: "strength", Val: strength},
			{Key: "modelId", Val: r.modelID},
			{Key: "modelName", Val: r.modelName},
			{Key: "modelType", Val: r.modelType},
			{Key: "versionId", Val: r.modelVersionID},
			{Key: "versionName", Val: r.versionName},
			{Key: "baseModel", Val: r.baseModel},
		}
	}
	tools, err := linked(f.tools, "tool")
	if err != nil {
		return nil, err
	}
	techniques, err := linked(f.techniques, "technique")
	if err != nil {
		return nil, err
	}
	canRemix := false
	var remixOfID any = superjson.Undefined{}
	if m.set {
		if p, ok := m.value.Get("prompt"); ok {
			canRemix = truthy(p)
		}
		if extra, ok := m.value.Get("extra"); ok {
			if eo, isObj := extra.(superjson.Object); isObj {
				if r, ok := eo.Get("remixOfId"); ok {
					remixOfID = r
				}
			}
		}
	}
	out := superjson.Object{
		{Key: "type", Val: f.typ},
		// isImageMetaOnSite of the served meta (false without one).
		{Key: "onSite", Val: m.set && m.onSite},
		{Key: "process", Val: process},
		{Key: "meta", Val: metaVal},
		// Off-site: Node's undefined. On-site (Deps.OnSite): left out, where Node runs the generation
		// graph (getGenerationDisplayKeys); the web client computes the keys from meta and resources.
		{Key: "displayKeys", Val: superjson.Undefined{}},
		{Key: "resources", Val: res},
		{Key: "tools", Val: tools},
		{Key: "techniques", Val: techniques},
		{Key: "external", Val: superjson.Undefined{}},
		{Key: "canRemix", Val: !f.hideMeta && canRemix},
		{Key: "remixOfId", Val: remixOfID},
		// getRemixSourceIds: ids reach here only in a withheld meta (else ReasonSourceImages).
		{Key: "remixOfIds", Val: remixSourceIDs(id, m)},
	}
	if err := checkValue(out); err != nil {
		return nil, err
	}
	return out, nil
}

// strengthTypes are the model types whose strength the answer carries (strength / 100).
var strengthTypes = []string{"TextualInversion", "LORA", "DoRA", "LoCon"}

func strengthType(t string) bool { return slices.Contains(strengthTypes, t) }

// processOf is the process rule over a served meta: `meta.process ?? meta.type` when it has `engine`;
// then, when that is falsy, `comfy` for ComfyUI meta (isComfy: the parsed meta held a `comfy`, which a
// withheld meta no longer does) with ' + ControlNet' when its controlNets list is not empty, else the
// image's generationProcess (txt2imgHiRes renamed), with ' + ControlNet' when a meta key starts with
// controlnet (case-insensitively). A string or null. Outside ComfyUI meta, a key that is not ASCII is
// ReasonMetaValue (JS and Go lower-case other scripts differently).
func processOf(m superjson.Object, isComfy bool, generationProcess *string) (any, error) {
	var process any = superjson.Undefined{}
	if _, ok := m.Get("engine"); ok {
		if p, ok := m.Get("process"); ok {
			process = p
		} else if t, ok := m.Get("type"); ok {
			process = t
		}
	}
	if truthy(process) {
		return process, nil
	}
	if isComfy {
		// removeEmpty dropped an empty controlNets list.
		if cn, ok := m.Get("controlNets"); ok {
			if list, ok := cn.([]any); ok && len(list) > 0 {
				return "comfy + ControlNet", nil
			}
		}
		return "comfy", nil
	}
	controlNet := false
	for _, f := range m {
		for i := 0; i < len(f.Key); i++ {
			if f.Key[i] >= utf8.RuneSelf {
				return nil, fallback.New(ReasonMetaValue)
			}
		}
		if strings.HasPrefix(strings.ToLower(f.Key), "controlnet") {
			controlNet = true
		}
	}
	if generationProcess == nil {
		return nil, nil
	}
	p := *generationProcess
	if p == "txt2imgHiRes" {
		p = "txt2img + Hi-Res"
	}
	if p != "" && controlNet {
		p += " + ControlNet"
	}
	return p, nil
}

// linked is `links.map(({ notes, tool }) => ({ ...tool, notes }))` (or technique): the linked row's
// keys in their order, then notes.
func linked(rows []any, key string) ([]any, error) {
	out := make([]any, len(rows))
	for i, r := range rows {
		o, ok := r.(superjson.Object)
		if !ok {
			return nil, fallback.Newf(ReasonValue, "a %s link is a %T", key, r)
		}
		inner, _ := o.Get(key)
		io, ok := inner.(superjson.Object)
		if !ok {
			return nil, fallback.Newf(ReasonValue, "a %s is a %T", key, inner)
		}
		notes, ok := o.Get("notes")
		if !ok {
			notes = superjson.Undefined{}
		}
		row := slices.Clone(io)
		row.Set("notes", notes)
		out[i] = row
	}
	return out, nil
}

// truthy is JS truthiness for a decoded value.
func truthy(v any) bool {
	switch t := v.(type) {
	case nil, superjson.Undefined:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case int64:
		return t != 0
	case uint64:
		return t != 0
	case float64:
		return t != 0 && !math.IsNaN(t)
	}
	return true
}

// checkValue refuses an answer value the superjson and devalue writers here would not write as Node's
// do (ReasonValue), at any depth.
func checkValue(v any) error {
	switch t := v.(type) {
	case nil, bool, superjson.Undefined:
		return nil
	case int64:
		if t > maxSafeInteger || t < -maxSafeInteger {
			return fallback.Newf(ReasonValue, "%d", t)
		}
		return nil
	case uint64:
		if t > maxSafeInteger {
			return fallback.Newf(ReasonValue, "%d", t)
		}
		return nil
	case string:
		// U+FFFD: what the JSON decoder makes of a lone surrogate escape, which JS keeps as it is.
		if !utf8.ValidString(t) || strings.ContainsAny(t, "  �") {
			return fallback.New(ReasonValue)
		}
		return nil
	case float64:
		if math.IsNaN(t) || math.IsInf(t, 0) || (t == 0 && math.Signbit(t)) {
			return fallback.Newf(ReasonValue, "%v", t)
		}
		return nil
	case superjson.Object:
		for _, f := range t {
			if f.Key == "__proto__" || checkValue(f.Key) != nil {
				return fallback.Newf(ReasonValue, "a key %q", f.Key)
			}
			if err := checkValue(f.Val); err != nil {
				return err
			}
		}
		return nil
	case []any:
		for _, e := range t {
			if err := checkValue(e); err != nil {
				return err
			}
		}
		return nil
	}
	return fallback.Newf(ReasonValue, "a %T", v)
}

// maxSafeInteger is Number.MAX_SAFE_INTEGER.
const maxSafeInteger = 1<<53 - 1

// FacesSQL is listModelFaces' statement (packages/civitai-db-queries/src/hot-reads-7.db.ts) for n model
// ids as Kysely compiles it, its arguments the ids then true: getServedModelNames' read with the
// kysely-hot-reads-7 flag on (Prisma's read, with the flag off, reads the same columns and rows).
func FacesSQL(n int) string {
	var b strings.Builder
	b.WriteString(`select "Model"."id", "Model"."name", "Model"."type", "Model"."nsfw", "Model"."nsfwLevel", "Model"."sfwName", "Model"."sfwCoverImageId", "Model"."meta" from "Model" where "Model"."id" in (`)
	for i := 1; i <= n; i++ {
		if i > 1 {
			b.WriteString(", ")
		}
		b.WriteString("$" + strconv.Itoa(i))
	}
	b.WriteString(`) and ("Model"."sfwName" is not null or "Model"."nsfw" = $` + strconv.Itoa(n+1) + `)`)
	return b.String()
}

// servedNames is getServedModelNames then withServedModelNames over the resources: each model whose
// served face is its .com one is named by its sfwName (an empty one leaves the stored name, as Node's
// falsy check does). Nothing is read without a resource, or on the red site for a viewer not shown
// the SFW face.
func servedNames(ctx context.Context, q Querier, resources []resource, req Request) ([]resource, error) {
	if len(resources) == 0 {
		return resources, nil
	}
	showSfwFace, err := req.ShowSfwFace()
	if err != nil {
		return nil, err
	}
	if req.Red && !showSfwFace {
		return resources, nil
	}
	// [...new Set(modelIds)]: each id once, in first-seen order, then the `nsfw = true` argument.
	var args []any
	seen := map[float64]bool{}
	for _, r := range resources {
		if !seen[r.modelIDNum] {
			seen[r.modelIDNum] = true
			args = append(args, int(r.modelIDNum))
		}
	}
	n := len(args)
	args = append(args, true)
	rows, err := q.Query(ctx, FacesSQL(n), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names := map[float64]string{}
	for rows.Next() {
		var (
			id, nsfwLevel   int
			name, typ       string
			nsfw            bool
			sfwName         *string
			sfwCoverImageID *int
			metaText        []byte
		)
		if err := rows.Scan(&id, &name, &typ, &nsfw, &nsfwLevel, &sfwName, &sfwCoverImageID, &metaText); err != nil {
			return nil, err
		}
		removed := false
		if metaText != nil {
			mv, err := parseJS(metaText)
			if err != nil {
				return nil, err
			}
			if mo, ok := mv.(superjson.Object); ok {
				r, _ := mo.Get("comFaceRemoved")
				removed = truthy(r)
			}
		}
		if modelface.Served(modelface.Model{Nsfw: nsfw, NsfwLevel: nsfwLevel, SfwName: sfwName,
			SfwCoverImageID: sfwCoverImageID, ComFaceRemoved: removed}, req.Red, showSfwFace) == modelface.Com {
			names[float64(id)] = *sfwName
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := slices.Clone(resources)
	for i, r := range out {
		if n := names[r.modelIDNum]; n != "" {
			out[i].modelName = n
		}
	}
	return out, nil
}

// ShowsSfwFace is showsSfwFace(level) (src/shared/utils/model-sfw-face.ts): a level with no mature bit.
func ShowsSfwFace(level int) bool { return level != 0 && level&browsing.NSFWLevels == 0 }
