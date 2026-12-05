// Package generationdata answers `image.getGenerationData` (getImageGenerationData, src/server/
// services/image.service.ts, behind the router's assertGenerationDataAccess): an image's generation
// data (its meta, the resources it used, its tools and techniques) for a signed-in session. It runs
// the image's visibility statement Node runs (assertImageVisibleToViewer, commentv3.ImageVisible) and
// the owner block check from the viewer's cached blocked-by list, decides the media rule
// (viewerCanSeeImageMedia) from that row, reads the image-resources cache Node reads
// (imageResourcesCache), the image's generation fields with Node's own statement
// (getImageGenerationFields) and, where the viewer is served a model's other face, the models' faces
// with Node's statement (listModelFaces). It writes nothing. DESIGN.md §35.
//
// Every shape it does not model is handed back by name, so Node answers it: the on-site generations
// (their displayKeys run the generation graph), ComfyUI meta, an external source, recorded source
// images, songs, an image whose media Node withholds from this viewer, a resources-cache miss, a model
// served neutral, and every meta value zod reads with a coercion, a default or a failure.
package generationdata

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/devalue"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jskeys"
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
	// ReasonMediaCapped: another user's image rated outside the request's domain cap. Node checks the
	// post's collection managers and otherwise withholds the media references.
	ReasonMediaCapped = "generation-data-media-capped"
	// ReasonImageGone: the generation fields statement found no row after the visibility statement
	// did (Node: NOT_FOUND).
	ReasonImageGone = "generation-data-image-gone"
	// ReasonAudio: a song. Node reads its metadata cache for the remix rule (songAllowsRemix).
	ReasonAudio = "generation-data-audio"
	// ReasonResourcesMiss: the image-resources cache does not answer (no key, a debounce marker, an
	// unreadable value, a failed read). Node looks it up, on the primary when the image's lag flag is
	// set, and writes it back.
	ReasonResourcesMiss = "generation-data-resources-miss"
	// ReasonCacheID: an entry whose `imageId` is not the id it is filed under.
	ReasonCacheID = "generation-data-cache-id"
	// ReasonCacheValue: an entry or resource record Node would read with a JS coercion this port does
	// not model: `resources` not a list of objects, a record field missing or of another type.
	ReasonCacheValue = "generation-data-cache-value"
	// ReasonModelNeutral: a resource's model is served neutral to this viewer. Node then names its
	// versions from the model's listed versions (a Prisma read).
	ReasonModelNeutral = "generation-data-model-neutral"
	// ReasonComfy: ComfyUI meta (`comfy`). zod parses its string with two replacements, and the answer
	// carries the parsed graph.
	ReasonComfy = "generation-data-comfy"
	// ReasonExternal: an external source (`external`), whose URLs zod validates.
	ReasonExternal = "generation-data-external"
	// ReasonSourceImages: recorded source images (`extra.sourceImageIds`). Node reads each source's
	// visibility to decide the media references (viewerCanSeeSourceMedia).
	ReasonSourceImages = "generation-data-source-images"
	// ReasonOnSite: an on-site generation (isImageMetaOnSite). Its displayKeys come from the
	// generation graph (getGenerationDisplayKeys), which is not ported.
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

// Deps are what Serve reads.
type Deps struct {
	// Cache reads the ResourcesKey entries; never written here.
	Cache *hydrate.PackedReader
	// Replica answers the visibility statement, the generation fields and the model faces.
	Replica Querier
	// Prefs reads the viewer's blocked-by list.
	Prefs BlockedBy
	// Observe, when set, is told how the image-resources cache answered each call that reached it:
	// CacheHit, CacheNotFound or CacheMiss (feed_go_generation_data_resources_cache_total).
	Observe func(outcome string)
}

// The image-resources cache outcomes Deps.Observe is told: an entry with resources (CacheHit), a
// notFound marker (CacheNotFound: no resources), or a miss handed back as ReasonResourcesMiss
// (CacheMiss: no key, a debounce marker, an unreadable value or a failed read).
const (
	CacheHit      = "hit"
	CacheNotFound = "not_found"
	CacheMiss     = "miss"
)

// CacheOutcomes are the outcomes, in that order (the metric is seeded on each).
var CacheOutcomes = []string{CacheHit, CacheNotFound, CacheMiss}

var errInvalid = fallback.New("input-invalid")

// inputKeys are getByIdSchema's key; `authed` is the key the web client adds to a signed-in browser's
// input (authedCacheBypassLink), which zod strips.
var inputKeys = map[string]bool{"id": true, "authed": true}

// ParseInput is a stub: the port lands in the next commit.
func ParseInput(raw map[string]any) (int, error) {
	return 0, fallback.New("generation-data-stub")
}

// Request is one call.
type Request struct {
	ImageID int
	// ViewerID is the signed-in session's user: never a moderator, an API key's user or banned (the
	// server hands those back), so ownerOrModeratorViewer(ctx) is this user, actsAsModerator is false
	// and ownerSeesHeld is true.
	ViewerID int
	// Music is the viewer's `music` flag (canSeeSongs(ctx.user) for a viewer who is not a moderator).
	Music bool
	// Cap is the request's domain cap (domainBrowsingLevelCap: browsing.DomainCap for a signed-in
	// viewer); 0 is no cap.
	Cap int
	// Red is modelFaceSite(getRequestBoardDomainColor(req)) == 'red'.
	Red bool
	// ShowSfwFace is showsSfwFace(getRequestBrowsingLevel(ctx)): asked only when a resource's model
	// face has to be read. An error hands the call back.
	ShowSfwFace func() (bool, error)
}

// Serve is a stub: the port lands in the next commit.
func Serve(ctx context.Context, d *Deps, req Request) (superjson.Object, error) {
	return nil, fallback.New("generation-data-stub")
}

func mediaVisible(row *commentv3.ImageVisibleRow, req Request) error { return nil }

// resource is one image-resources record, the fields getImageGenerationData reads.
type resource struct {
	imageID, modelVersionID, modelID  any
	strength                          any
	modelName, modelType, versionName string
	baseModel                         any
	modelIDNum                        float64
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

func readFields(ctx context.Context, q Querier, id int) (*fields, error) { return nil, nil }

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

// meta is what the answer takes from the image's meta: the `meta` it serves (nil for undefined) and
// whether the parse kept `hideMeta` out.
type meta struct {
	value superjson.Object
	set   bool
}

func readMeta(f *fields) (meta, error) { return meta{}, nil }

func answer(id int, f *fields, m meta, resources []resource) (superjson.Object, error) {
	return nil, nil
}

func processOf(m superjson.Object, generationProcess *string) (any, error) { return nil, nil }

func checkValue(v any) error { return nil }

// FacesSQL is a stub: the port lands in the next commit.
func FacesSQL(n int) string { return "" }

func servedNames(ctx context.Context, q Querier, resources []resource, req Request) ([]resource, error) {
	return resources, nil
}

// ShowsSfwFace is a stub: the port lands in the next commit.
func ShowsSfwFace(level int) bool { return false }
