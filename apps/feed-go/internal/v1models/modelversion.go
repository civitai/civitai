package v1models

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/modelface"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// `GET /api/v1/model-versions/[id]` (src/pages/api/v1/model-versions/[id].ts, a MixedAuthEndpoint;
// DESIGN.md §37): one model version by id, with its model, files, showcase images, paid access,
// AIR and stats. This port answers a signed-out caller (a decided one with DecideViewer), outside a
// restricted region or, with ServeRegion, inside one: the handler's
// own statement on the replica, then prepareModelVersionResponse's reads (the linked VAE's files,
// the showcase images getImagesForModelVersion reads live, the curated-showcase guard, the
// held-gallery level, paid access, the Training Data listing, the creator's metric privacy and
// membership), shaped as the handler shapes them. Every other shape is handed back by name.

// VersionRequest is one `GET /api/v1/model-versions/[id]`.
type VersionRequest struct {
	// ID is the path segment.
	ID string
	// RegionRestricted: the caller's region holds the level to PG/PG-13 (apiBrowsingLevel).
	RegionRestricted bool
	// ServeRegion (FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG): a RegionRestricted request is answered
	// as the handler answers it (the SFW level, the .com face, the region's `private, no-store`)
	// instead of handed back `v1-model-versions-region`.
	ServeRegion bool
	// RedHost: the request's board color is red (getRequestBoardDomainColor): its files are named
	// under the stored face; on any other host (downloadNameShowsSfwFace) under the .com one. A
	// restricted region names them under the .com one whatever the host.
	RedHost bool
	// Host is the request's Host header: the download URLs' origin and isRedCapableHost.
	Host string
	// Serving: a public request (the misses each switch turns on, Deps.misses).
	Serving bool
	// Rules vouches for this build's Training Data rules (the Node app's published rule sets); a
	// Training Data candidate with nothing vouching falls back as drift.
	Rules *TrainingDataRules
	// HandBackOff: the route answers this request's fallback with the hand-back-off 503.
	HandBackOff bool
	// DecideViewer (FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL): the caller was decided (Viewer), so a
	// `poi` or Private version is answered for it as getHiddenModelVersionIds does, instead of handed
	// back `v1-model-versions-restricted`, and a moderator Viewer reads unpublished versions.
	DecideViewer bool
	// Viewer is the handler's viewer, read only with DecideViewer: nil for a caller the handler reads
	// as no one (signed out, or a credential restOwnerOrModeratorViewer drops: a scoped key, an OAuth
	// client's token, a key standing for no session).
	Viewer *VersionViewer
}

// VersionViewer is restOwnerOrModeratorViewer's viewer (src/server/auth/rest-viewer.ts): a session's
// user or a full-scope personal key's, its moderator flag as withModeratorRightsFor leaves it (both
// credentials keep it). restModeratorViewer's moderator, the one that drops the statement's
// Published filter, is the same user on these credentials.
type VersionViewer struct {
	ID        int
	Moderator bool
}

// sees is getHiddenModelVersionIds over one restricted version (a `poi` model's, or a Private one):
// visible to a moderator (getHiddenModelIds and canViewOwnerOnly both pass one) or to the model's
// owner (canViewOwnerOnly: a positive integer id equal to the owner's), hidden from anyone else.
func (v *VersionViewer) sees(owner int, ownerKnown bool) bool {
	if v == nil {
		return false
	}
	return v.Moderator || (ownerKnown && v.ID > 0 && v.ID == owner)
}

// VersionAnswer is one computed `[id]` answer.
type VersionAnswer struct {
	Body superjson.Object
	// NotFound: Node's 404 (`Model not found`, or `Missing model file` for a version with no
	// primary file).
	NotFound bool
	// NoStore: the handler's own `Cache-Control: private, no-store` over the wrapper's.
	NoStore bool
	// TrainingDataOmitted: every Training Data file left out on a rules drift (Config.TrainingDataDriftOmit).
	TrainingDataOmitted bool
}

// The fallbacks this port names (seeded per route, server.RequestFallbackReasons).
var (
	errVersionID           = fallback.New("v1-model-versions-id")
	errVersionRegion       = fallback.New("v1-model-versions-region")
	errVersionRestricted   = fallback.New("v1-model-versions-restricted")
	errVersionUnreadable   = fallback.New("v1-model-versions-unreadable")
	errVersionURLs         = fallback.New("v1-model-versions-unconfigured-urls")
	errVersionPrivacy      = fallback.New("v1-model-versions-privacy-row")
	errVersionUnconfigured = fallback.New("v1-model-versions-unconfigured")
)

// versionIDSegment is the ids this port reads as Node's `Number(val)` does with no doubt: a
// positive decimal integer with no sign, no leading zero, no space and no exponent, whose value fits
// int4 (checked after).
var versionIDSegment = regexp.MustCompile(`^[1-9][0-9]{0,9}$`)

// parseVersionID reads the path id. Anything else (`0`, `1e3`, ` 12`, `0x10`, a fraction, past
// int4) is Node's to answer: its schema's 400, its `Missing modelVersionId`, or a statement over a
// number the replica casts.
func parseVersionID(segment string) (int, error) {
	if !versionIDSegment.MatchString(segment) {
		return 0, errVersionID
	}
	n, err := strconv.Atoi(segment)
	if err != nil || n > int4Max {
		return 0, errVersionID
	}
	return n, nil
}

// sqlModelVersion is the handler's statement for a caller that is not a moderator (`status` set to
// Published, `allowedBrowsingLevels` the level), word for word but for the text casts: every json and
// jsonb column is read as its text, which JSON.parse reads in the member order Prisma hands the
// handler, enum columns as their labels and `trainedWords` as its JSON array. `faceRow` is not
// Node's: the three columns servedModelFace reads beside the ones `model` holds (getServedModelNames'
// own read of the model row), for the file names on a .com board.
var sqlModelVersion = `SELECT
        mv.id,
        mv."modelId",
        mv.name,
        mv."nsfwLevel",
        mv."createdAt",
        mv."updatedAt",
        mv.status::text AS status,
        mv."publishedAt",
        to_json(mv."trainedWords")::text AS "trainedWords",
        mv."trainingStatus"::text AS "trainingStatus",
        mv."trainingDetails"::text AS "trainingDetails",
        mv."baseModel",
        mv."baseModelType",
        mv.description,
        (SELECT rr."resourceId" FROM "RecommendedResource" rr
         WHERE rr."sourceId" = mv.id
           AND rr.settings->>'isLinkedComponent' = 'true'
           AND rr.settings->>'componentType' = 'VAE'
           AND EXISTS (SELECT 1 FROM "ModelFile" mf WHERE mf.id = (rr.settings->>'fileId')::int)
           AND ` + hydrate.LinkedTargetListable(`rr."resourceId"`) + `
         LIMIT 1) AS "vaeId",
        mv."uploadType"::text AS "uploadType",
        mv."usageControl"::text AS "usageControl",
        mv."availability"::text AS availability,
        mv.flags,
        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'downloadCount', m."downloadCount",
                'ratingCount', m."ratingCount",
                'rating', m.rating,
                'thumbsUpCount', m."thumbsUpCount",
                'thumbsDownCount', m."thumbsDownCount"
              )
            )
            FROM "ModelVersionMetric" m
            WHERE m."modelVersionId" = mv.id AND m.timeframe = 'AllTime'
          ),
          '[]'::json
        )::text as metrics,
        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'id', mf.id,
                'url', mf.url,
                'sizeKB', mf."sizeKB",
                'name', mf.name,
                'overrideName', mf."overrideName",
                'type', mf.type,
                'visibility', mf.visibility,
                'metadata', mf.metadata,
                'pickleScanResult', mf."pickleScanResult",
                'pickleScanMessage', mf."pickleScanMessage",
                'virusScanResult', mf."virusScanResult",
                'virusScanMessage', mf."virusScanMessage",
                'scannedAt', mf."scannedAt",
                'modelVersionId', mf."modelVersionId",
                'hashes', COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'type', h.type,
                        'hash', h.hash
                      )
                    )
                    FROM "ModelFileHash" h
                    WHERE h."fileId" = mf.id
                  ),
                  '[]'::json
                )
              )
            )
            FROM "ModelFile" mf
            WHERE mf."modelVersionId" = mv.id
              AND mf."deletedAt" IS NULL
          ),
          '[]'::json
        )::text as files,
        (
          SELECT json_build_object(
            'name', m.name,
            'sfwName', m."sfwName",
            'type', m.type,
            'nsfw', m.nsfw,
            'poi', m.poi,
            'mode', m.mode,
            'availability', m.availability,
            'userId', m."userId",
            'minor', m.minor,
            'sfwOnly', m."sfwOnly"
          )
          FROM "Model" m
          WHERE m.id = mv."modelId"
        )::text as model,
        (
          SELECT json_build_object(
            'nsfwLevel', m."nsfwLevel",
            'sfwCoverImageId', m."sfwCoverImageId",
            'comFaceRemoved', m.meta->'comFaceRemoved'
          )
          FROM "Model" m
          WHERE m.id = mv."modelId"
        )::text as "faceRow"
      FROM "ModelVersion" mv
      WHERE mv.id = $1
        AND mv.status = 'Published'::"ModelStatus"
              AND (mv."publishedAt" IS NULL OR mv."publishedAt" <= now())
              AND EXISTS (
                SELECT 1 FROM "Model" m WHERE m.id = mv."modelId" AND m.status = 'Published'::"ModelStatus"
              )
        AND (mv."nsfwLevel" & $2) != 0
      LIMIT 1`

// sqlPublishedFilter is the statement's `status` term: Prisma.empty for a moderator.
const sqlPublishedFilter = `
        AND mv.status = 'Published'::"ModelStatus"
              AND (mv."publishedAt" IS NULL OR mv."publishedAt" <= now())
              AND EXISTS (
                SELECT 1 FROM "Model" m WHERE m.id = mv."modelId" AND m.status = 'Published'::"ModelStatus"
              )`

// sqlModelVersionModerator is the handler's statement for a moderator (restModeratorViewer: `status`
// undefined, so Prisma.empty): every status, every publish time, the model's status unread.
var sqlModelVersionModerator = strings.Replace(sqlModelVersion, sqlPublishedFilter, "", 1)

// versionColumns are the statement's columns the body spreads (`...storedVersion`), in its SELECT
// order: what remains of the row once `files`, `model`, `metrics`, `vaeId`, `availability` and
// `flags` are destructured out.
var versionColumns = []string{"id", "modelId", "name", "nsfwLevel", "createdAt", "updatedAt", "status", "publishedAt",
	"trainedWords", "trainingStatus", "trainingDetails", "baseModel", "baseModelType", "description", "uploadType", "usageControl"}

// versionJSONColumns are read as their text and parsed as JSON.parse parses them.
var versionJSONColumns = map[string]bool{"trainedWords": true, "trainingDetails": true}

// sqlVersionPrivacy is getModelVersionPrivacyRow (packages/civitai-db-queries/src/hot-reads-6.db.ts),
// the json columns read as their text.
const sqlVersionPrivacy = `SELECT "ModelVersion".meta::text AS meta, "Model".id AS "modelRowId", "Model".meta::text AS "modelMeta",
  "Model"."userId" AS "modelUserId", "User".id AS "userRowId", "User".settings::text AS "userSettings"
  FROM "ModelVersion" LEFT JOIN "Model" ON "Model".id = "ModelVersion"."modelId"
  LEFT JOIN "User" ON "User".id = "Model"."userId" WHERE "ModelVersion".id = $1`

// sqlVersionShowcaseImages is getImagesForModelVersion (src/server/services/image.service.ts) as
// getVersionShowcaseImages calls it: one version, `include: ['meta', 'tags']`, 10 images, the level,
// no user, and the exclusions every region's level applies (excludedTagIds, excludePoi,
// excludeMinor, spliced in by versionShowcaseSQL). Its other terms are the version-images cache
// lookup's (hydrate's sqlVersionImages), with the level's own selectable bits.
func versionShowcaseSQL(level int, excludedTags bool, excludePoi, excludeMinor bool) string {
	extra := ""
	if excludedTags {
		extra += `
      AND (i."nsfwLevel" != 0 AND NOT EXISTS (SELECT 1 FROM "TagsOnImageDetails" toi WHERE toi."imageId" = i.id AND toi."disabled" = FALSE AND toi."tagId" = ANY($2::int[]) ))`
	}
	if excludePoi {
		extra += `
      AND i.poi IS NOT TRUE`
	}
	if excludeMinor {
		extra += `
      AND i.minor IS NOT TRUE`
	}
	return `WITH targets AS (
  SELECT i.id, full_mv.id::int AS "modelVersionId"
  FROM unnest(ARRAY[$1::int]) AS full_mv(id)
  CROSS JOIN LATERAL (
    SELECT i.id
    FROM "Image" i
    JOIN "Post" p ON p.id = i."postId"
    JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE (p."userId" = m."userId" OR m."userId" = -1)
      AND p."modelVersionId" = full_mv.id
      AND p."publishedAt" IS NOT NULL
      AND i."tosViolation" = FALSE` + extra + `
      AND (i."blockedFor" IS NULL)
      AND i."needsReview" IS NULL AND i."acceptableMinor" = FALSE
      AND (i."nsfwLevel" & ` + strconv.Itoa(browsing.OnlySelectable(level)) + `) != 0
      AND ` + hydrate.ImageReviewedSQL("i") + `
      AND ` + hydrate.MinorMatureImageHiddenSQL("i") + `
      AND i."type" != 'audio'
      AND (
        (i."nsfwLevel" & ` + strconv.Itoa(browsing.NSFWLevels) + `) = 0
        OR NOT i."modelRestricted"
      )
    ORDER BY i."postId", i.index, i.id
    LIMIT 10
  ) i
)
SELECT
  i.id,
  i."userId",
  i.name,
  i.url,
  i."nsfwLevel",
  i.width,
  i.height,
  i.hash,
  i.type::text AS type,
  i.metadata::text AS metadata,
  i.minor,
  i.poi,
  t."modelVersionId",
  (CASE WHEN i."hideMeta" THEN NULL ELSE i.meta END)::text AS meta,
  p."availability"::text AS availability,
  (
    CASE
      WHEN i.meta IS NULL OR jsonb_typeof(i.meta) = 'null' OR i."hideMeta" THEN FALSE
      ELSE TRUE
    END
  ) AS "hasMeta",
  (
    CASE
      WHEN i.meta IS NOT NULL AND jsonb_typeof(i.meta) != 'null' AND NOT i."hideMeta"
        AND i.meta->>'prompt' IS NOT NULL
      THEN TRUE
      ELSE FALSE
    END
  ) AS "hasPositivePrompt",
  ` + hydrate.ImageOnSiteSQL + ` AS "onSite",
  (i."meta"->'extra'->'remixOfId')::text AS "remixOfId"
FROM targets t
JOIN "Image" i ON i.id = t.id
JOIN "Post" p ON p.id = i."postId"
ORDER BY i."postId", i."index", i.id`
}

// showcaseImageColumns are the image statement's columns in SELECT order (each image's member
// order); the json ones are parsed.
var showcaseImageColumns = []string{"id", "userId", "name", "url", "nsfwLevel", "width", "height", "hash", "type",
	"metadata", "minor", "poi", "modelVersionId", "meta", "availability", "hasMeta", "hasPositivePrompt", "onSite", "remixOfId"}

var showcaseImageJSONColumns = map[string]bool{"metadata": true, "meta": true, "remixOfId": true}

// ServeModelVersion answers `GET /api/v1/model-versions/[id]` for a signed-out caller, or with
// req.DecideViewer for req.Viewer.
func ServeModelVersion(ctx context.Context, d *Deps, req VersionRequest) (*VersionAnswer, error) {
	id, err := parseVersionID(req.ID)
	if err != nil {
		return nil, err
	}
	// apiBrowsingLevel: a restricted region reads PG/PG-13 only (the statement, the showcase and its
	// filter), is shown the .com face (showsSfwFace), and every "Model not found" and 200 it gets is
	// `private, no-store`. Without ServeRegion it is handed back.
	level := browsing.AllLevels
	if req.RegionRestricted {
		if !req.ServeRegion {
			return nil, errVersionRegion
		}
		level = browsing.SFWLevels
	}
	if d.Config.ImageLocation == "" {
		return nil, errVersionURLs
	}
	if d.Packed == nil || d.Sources == nil {
		return nil, errVersionUnconfigured
	}
	origin, err := d.origin(req.Host)
	if err != nil {
		return nil, err
	}
	m := d.misses(req.Serving)
	// resModelVersionDetails' first 404, for a missing version and a hidden one alike: a region held to
	// SFW also gets `private, no-store` on it.
	modelNotFound := func() *VersionAnswer {
		ans := notFoundVersion("Model not found")
		ans.NoStore = req.RegionRestricted
		return ans
	}

	stmt := sqlModelVersion
	if req.DecideViewer && req.Viewer != nil && req.Viewer.Moderator {
		stmt = sqlModelVersionModerator
	}
	rows, err := queryRows(ctx, d.DB, stmt, id, level)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return modelNotFound(), nil
	}
	row := rows[0]
	model, err := jsonObjectColumn(row["model"])
	if err != nil || model == nil {
		// No model row: the handler's destructuring throws, its 500.
		return nil, errVersionUnreadable
	}
	vid, _ := intOf(row["id"])
	modelID, _ := intOf(row["modelId"])
	versionAvailability, _ := row["availability"].(string)
	modelAvailability, _ := getVal(model, "availability").(string)
	// getHiddenModelVersionIds: a poi model's version, or a Private one (isPrivateModelVersion: a
	// missing availability reads as Private), asks for the viewer; the owner and a moderator see it,
	// anyone else gets the 404 a missing version gets. Decided for the caller with DecideViewer, else
	// handed back.
	private := versionAvailability == "" || modelAvailability == "" ||
		versionAvailability == "Private" || modelAvailability == "Private"
	if getVal(model, "poi") == true || private {
		if !req.DecideViewer {
			return nil, errVersionRestricted
		}
		owner, ownerKnown := intOf(getVal(model, "userId"))
		if !req.Viewer.sees(owner, ownerKnown) {
			return modelNotFound(), nil
		}
	}
	modelType, _ := getVal(model, "type").(string)
	modelName, _ := getVal(model, "name").(string)
	minor := getVal(model, "minor") == true
	sfwOnly := getVal(model, "sfwOnly") == true
	nsfw := getVal(model, "nsfw") == true
	sfwName := strPtr(getVal(model, "sfwName"))
	var mode *string
	if s, ok := getVal(model, "mode").(string); ok {
		mode = &s
	}

	version := make(superjson.Object, 0, len(versionColumns)+8)
	for _, c := range versionColumns {
		v, err := versionValue(c, row[c])
		if err != nil {
			return nil, errVersionUnreadable
		}
		version = append(version, superjson.Field{Key: c, Val: v})
	}
	files, err := versionFileObjects(row["files"])
	if err != nil {
		return nil, err
	}
	metrics, err := jsonArrayColumn(row["metrics"])
	if err != nil {
		return nil, errVersionUnreadable
	}

	// The file face (downloadNameShowsSfwFace): the stored names on a red board outside a restricted
	// region, else servedModelFace for the .com site. The response's own face
	// (getServedModelNamesForResponse's `served`) is the stored one, but in a restricted region
	// (showsSfwFace), where apiModelFaceSite is .com too: the same face the files get there.
	fileFaceOf := modelface.Own
	if !req.RedHost || req.RegionRestricted {
		faceRow, err := jsonObjectColumn(row["faceRow"])
		if err != nil || faceRow == nil {
			return nil, errVersionUnreadable
		}
		nl, _ := intOf(getVal(faceRow, "nsfwLevel"))
		fileFaceOf = modelface.Served(modelface.Model{
			Nsfw: nsfw, NsfwLevel: nl, SfwName: sfwName, SfwCoverImageID: intPtr(getVal(faceRow, "sfwCoverImageId")),
			ComFaceRemoved: modelface.Truthy(getVal(faceRow, "comFaceRemoved")),
		}, false, true)
	}
	faceOf := modelface.Own
	if req.RegionRestricted {
		faceOf = fileFaceOf
	}

	// The reads, together.
	b := hydrate.NewBatch()
	paidRead := d.Packed.QueueOrdered(b, KeyPaidAccessVersion, []int{vid}, 0)
	showcaseRead := d.Packed.QueueShowcases(b, []int{vid})
	b.Exec(ctx)

	addons := d.addons(ctx)
	withinSfw := resolveAt(addons, browsing.SFWLevels)
	withinAll := resolveAt(addons, browsing.AllLevels)
	excluded := intersectInts(withinSfw.ExcludedTagIDs, withinAll.ExcludedTagIDs)

	g := d.group(ctx)
	var (
		vae     []superjson.Object
		images  []superjson.Object
		held    map[int]int
		privacy map[string]any
		paid    superjson.Object
	)
	if vaeID, ok := intOf(row["vaeId"]); ok && vaeID != 0 {
		g.Go(func(ctx context.Context) error {
			byVersion, err := d.vaeFiles(ctx, []int{vaeID})
			vae = byVersion[vaeID]
			return err
		})
	}
	g.Go(func(ctx context.Context) (err error) {
		images, err = d.versionShowcaseImages(ctx, vid, level, excluded, withinSfw.DisablePoi && withinAll.DisablePoi,
			withinSfw.DisableMinor && withinAll.DisableMinor)
		return
	})
	if minor || sfwOnly {
		g.Go(func(ctx context.Context) (err error) {
			held, err = d.heldLevels(ctx, []*rawItem{{row: ModelRow{ID: modelID}}}, m.gallery)
			return
		})
	}
	g.Go(func(ctx context.Context) (err error) {
		privacy, err = d.versionPrivacy(ctx, vid)
		return
	})
	now := d.now()
	if e, ok := paidRead.Entries()[vid]; ok {
		if !e.NotFound {
			var endsAt any
			if ms, ok := numberOf(getVal(e.Value, "endsAtMs")); ok {
				endsAt = time.UnixMilli(int64(ms)).UTC()
			}
			paid = publicPaidAccess(endsAt, getVal(e.Value, "timeframeDays"), now)
		}
	} else {
		g.Go(func(ctx context.Context) error {
			out := map[int]superjson.Object{}
			err := d.paidAccessFromDB(ctx, []int{vid}, now, out)
			paid = out[vid]
			return err
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	files = append(files, vae...)
	views := make([]fileView, len(files))
	for i, f := range files {
		if md, _ := f.Get("metadata"); md == nil {
			// reduceToBasicFileMetadata(null) throws (and so would an absent one): the handler's 500.
			return nil, errVersionUnreadable
		}
		views[i] = viewFile(f)
	}
	pi := primaryFile(views)
	if pi < 0 {
		return notFoundVersion("Missing model file"), nil
	}
	primary := views[pi]

	// The showcase: curated (handed back), at the level and through the filter, held to a minor or
	// SFW-only model's gallery level.
	if err := curatedShowcaseGuard(ctx, d.Sources, showcaseRead, []int{vid}, m.showcase, m.showcaseStale); err != nil {
		return nil, err
	}
	shows := d.showcaseFilter(ctx, RawInput{BrowsingLevel: level})
	shown := make([]superjson.Object, 0, len(images))
	heldLevel, isHeld := held[modelID]
	for _, img := range images {
		nl, _ := intOf(getVal(img, "nsfwLevel"))
		if nl&level == 0 || !shows(img) {
			continue
		}
		if isHeld && nl&heldLevel == 0 {
			continue
		}
		shown = append(shown, img)
	}

	// The Training Data listing over the version's files, its linked VAE's included.
	listing, err := d.trainingDataListing(ctx, []superjson.Object{{{Key: "id", Val: int64(vid)}, {Key: "files", Val: objectsToAny(files)}}},
		listingRequest{host: req.Host, rules: req.Rules, omitOnDrift: d.driftOmits(req.Serving, req.HandBackOff)})
	if err != nil {
		return nil, err
	}

	downloadsHidden, err := d.versionDownloadsHidden(ctx, privacy, m)
	if err != nil {
		return nil, err
	}

	baseModel, _ := getVal(version, "baseModel").(string)
	air, err := versionAir(baseModel, modelType, modelID, vid, views)
	if err != nil {
		return nil, err
	}

	var stats0 superjson.Object
	if len(metrics) > 0 {
		stats0, _ = metrics[0].(superjson.Object)
	}
	downloadCount := orZero(getVal(stats0, "downloadCount"))
	if downloadsHidden {
		downloadCount = nil
	}

	modeStr := ""
	if mode != nil {
		modeStr = *mode
	}
	// A weights-locked version lists no files and no download url (the Node handler's
	// includeDownloadUrl); `flags` itself is not part of the body.
	flags, _ := intOf(row["flags"])
	includeDownloadURL := modeStr != "Archived" && flags&weightsLockedFlag == 0
	includeImages := modeStr != "TakenDown"

	// Files are named as the download route names them, by the stored model and version names,
	// under the file face.
	nm := nameModel{name: modelName, typ: modelType, unicode: m.filename}
	if fileFaceOf == modelface.Com {
		nm.name = *sfwName
	}
	ver := versionNaming(version)
	nameFileOf := func(f fileView) nameFile {
		n := f.nameFile()
		if fileFaceOf != modelface.Own {
			n.overrideName = ""
		}
		return n
	}
	nameFiles := make([]nameFile, len(views))
	for i, f := range views {
		nameFiles[i] = nameFileOf(f)
	}
	outFiles := []any{}
	if includeDownloadURL {
		for _, f := range views {
			if f.vis != "Public" || !listing.listed(f.obj) {
				continue
			}
			name, err := resolveFileName(nm, ver, nameFileOf(f), nameFiles)
			if err != nil {
				return nil, err
			}
			out := omit(f.obj, "hashes", "url", "visibility", "metadata", "modelVersionId")
			if fileFaceOf != modelface.Own {
				out.Set("overrideName", nil)
			}
			out.Set("metadata", basicFileMetadata(getVal(f.obj, "metadata")))
			out.Set("hashes", hashesObject(getVal(f.obj, "hashes")))
			out.Set("name", name)
			out.Set("primary", f.id == primary.id)
			owner, ownerKnown := intOf(f.owner)
			var url string
			if f.owner != nil && ownerKnown && owner == vid {
				url = downloadURL(vid, nil, nil, false, f.id)
			} else {
				url = downloadURL(vid, f.typ, f.metadata, f.id == primary.id, 0)
			}
			out.Set("downloadUrl", origin+url)
			outFiles = append(outFiles, out)
		}
	}
	outImages := []any{}
	if includeImages {
		for _, img := range shown {
			iid, _ := intOf(getVal(img, "id"))
			src, _ := getVal(img, "url").(string)
			name := strconv.Itoa(iid)
			opts := feed.EdgeOptions{Original: boolTrue(), Name: &name}
			if t, ok := getVal(img, "type").(string); ok {
				opts.Type = t
			}
			out := append(superjson.Object{{Key: "url", Val: feed.EdgeURL(d.Config.ImageLocation, src, opts)}},
				omit(img, "url", "id", "userId", "name", "modelVersionId", "tags")...)
			outImages = append(outImages, out)
		}
	}

	// The response's face: the .com pair's name (servedModelText) over the stored one, and, as a .com
	// face has no per-version description, the version's description null in its place.
	outName := modelName
	if faceOf == modelface.Com {
		outName = *sfwName
		version.Set("description", nil)
	}
	modelOut := superjson.Object{
		{Key: "name", Val: outName}, {Key: "type", Val: getVal(model, "type")},
		{Key: "nsfw", Val: getVal(model, "nsfw")}, {Key: "poi", Val: getVal(model, "poi")},
		{Key: "mode", Val: nullableUndefined(getVal(model, "mode"))},
	}
	body := version
	body.Set("licensingFee", nil)
	if paid != nil {
		body.Set("paidAccess", paid)
	} else {
		body.Set("paidAccess", nil)
	}
	body.Set("air", air)
	body.Set("stats", superjson.Object{
		{Key: "downloadCount", Val: downloadCount},
		{Key: "thumbsUpCount", Val: orZero(getVal(stats0, "thumbsUpCount"))},
	})
	body.Set("model", modelOut)
	body.Set("files", outFiles)
	body.Set("images", outImages)
	if includeDownloadURL {
		body.Set("downloadUrl", origin+downloadURL(vid, nil, nil, true, 0))
	}

	// resModelVersionDetails' `private, no-store`: a Private version (only its owner or a moderator gets
	// here with one), a restricted region, an sfwName, an nsfw model, or a showcase that varies by region.
	noStore := private || req.RegionRestricted || sfwName != nil || nsfw
	if !noStore {
		noStore = d.showcaseVariesByRegion(ctx, getVal(version, "nsfwLevel"), images)
	}
	return &VersionAnswer{Body: body, NoStore: noStore, TrainingDataOmitted: listing.omitted()}, nil
}

// notFoundVersion is the handler's `res.status(404).json({ error })`.
func notFoundVersion(msg string) *VersionAnswer {
	return &VersionAnswer{Body: superjson.Object{{Key: "error", Val: msg}}, NotFound: true}
}

// versionValue is one spread column as the Prisma row holds it: a json column parsed, an integer
// as a number, a timestamp as a Date, text and SQL NULL as they are.
func versionValue(col string, v any) (any, error) {
	if versionJSONColumns[col] {
		return jsonColumnValue(v)
	}
	switch t := v.(type) {
	case nil, string, bool:
		return t, nil
	case time.Time:
		return t.UTC(), nil
	}
	if n, ok := intOf(v); ok {
		return int64(n), nil
	}
	return nil, errors.New("v1models: unreadable version column " + col)
}

// jsonColumnValue is JSON.parse of a json column's text, as the superjson writer takes it (NULL:
// null). A value the writer would not write as JSON.stringify does is unreadable.
func jsonColumnValue(v any) (any, error) {
	var text string
	switch t := v.(type) {
	case nil:
		return nil, nil
	case string:
		text = t
	case []byte:
		text = string(t)
	default:
		return nil, errors.New("v1models: json column is not text")
	}
	parsed, err := jspack.FromJSON(text)
	if err != nil {
		return nil, err
	}
	return jspack.Wire(parsed)
}

func jsonObjectColumn(v any) (superjson.Object, error) {
	w, err := jsonColumnValue(v)
	if err != nil || w == nil {
		return nil, err
	}
	o, ok := w.(superjson.Object)
	if !ok {
		return nil, errors.New("v1models: json column is not an object")
	}
	return o, nil
}

func jsonArrayColumn(v any) ([]any, error) {
	w, err := jsonColumnValue(v)
	if err != nil {
		return nil, err
	}
	a, ok := w.([]any)
	if !ok {
		return nil, errors.New("v1models: json column is not an array")
	}
	return a, nil
}

// versionFileObjects is the statement's `files`: each an object, its `metadata` an object (or a
// value reduceToBasicFileMetadata reads as no metadata).
func versionFileObjects(v any) ([]superjson.Object, error) {
	list, err := jsonArrayColumn(v)
	if err != nil {
		return nil, errVersionUnreadable
	}
	out := make([]superjson.Object, 0, len(list))
	for _, x := range list {
		o, ok := x.(superjson.Object)
		if !ok {
			return nil, errVersionUnreadable
		}
		out = append(out, o)
	}
	return out, nil
}

// basicFileMetadata is reduceToBasicFileMetadata: `{ format, size, fp }` of an object, each only when
// present (JSON.stringify leaves an undefined member out); `{}` for a value that is not an object.
// The caller hands back a null one (the function throws on it).
func basicFileMetadata(v any) superjson.Object {
	out := superjson.Object{}
	o, ok := v.(superjson.Object)
	if !ok {
		return out
	}
	for _, k := range []string{"format", "size", "fp"} {
		if x, present := o.Get(k); present {
			out = append(out, superjson.Field{Key: k, Val: x})
		}
	}
	return out
}

// orZero is `x ?? 0`.
func orZero(v any) any {
	switch v.(type) {
	case nil, superjson.Undefined:
		return int64(0)
	}
	return v
}

// nullableUndefined is `x == null ? undefined : x`.
func nullableUndefined(v any) any {
	if v == nil {
		return superjson.Undefined{}
	}
	return v
}

func objectsToAny(list []superjson.Object) []any {
	out := make([]any, len(list))
	for i, o := range list {
		out[i] = o
	}
	return out
}

// intersectInts is a's members that b holds, in a's order.
func intersectInts(a, b []int) []int {
	in := make(map[int]bool, len(b))
	for _, x := range b {
		in[x] = true
	}
	var out []int
	for _, x := range a {
		if in[x] {
			out = append(out, x)
		}
	}
	return out
}

// versionShowcaseImages is getVersionShowcaseImages' read: the statement, then each image's `tags`
// from the image-tags cache (`image.tags ?? []`).
func (d *Deps) versionShowcaseImages(ctx context.Context, vid, level int, excludedTags []int, excludePoi, excludeMinor bool) ([]superjson.Object, error) {
	args := []any{vid}
	if len(excludedTags) > 0 {
		args = append(args, excludedTags)
	}
	rows, err := queryRows(ctx, d.DB, versionShowcaseSQL(level, len(excludedTags) > 0, excludePoi, excludeMinor), args...)
	if err != nil {
		return nil, err
	}
	out := make([]superjson.Object, 0, len(rows))
	ids := make([]int, 0, len(rows))
	for _, r := range rows {
		img := make(superjson.Object, 0, len(showcaseImageColumns)+1)
		for _, c := range showcaseImageColumns {
			var v any
			if showcaseImageJSONColumns[c] {
				if v, err = jsonColumnValue(r[c]); err != nil {
					return nil, errVersionUnreadable
				}
			} else if v, err = versionValue(c, r[c]); err != nil {
				return nil, errVersionUnreadable
			}
			img = append(img, superjson.Field{Key: c, Val: v})
		}
		if iid, ok := intOf(r["id"]); ok {
			ids = append(ids, iid)
		}
		out = append(out, img)
	}
	if len(ids) == 0 {
		return out, nil
	}
	tags, err := d.Sources.ImageTagIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	for i, img := range out {
		iid, _ := intOf(getVal(img, "id"))
		if t, ok := tags[iid]; ok && t != nil {
			img.Set("tags", t)
		} else {
			img.Set("tags", []any{})
		}
		out[i] = img
	}
	return out, nil
}

// versionPrivacy is readModelVersionPrivacyViaKysely: nil for no version row; a version whose model or
// user row is gone is handed back (the handler's Prisma read throws for it).
func (d *Deps) versionPrivacy(ctx context.Context, vid int) (map[string]any, error) {
	rows, err := queryRows(ctx, d.DB, sqlVersionPrivacy, vid)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	r := rows[0]
	if r["modelRowId"] == nil || r["userRowId"] == nil {
		return nil, errVersionPrivacy
	}
	return r, nil
}

// versionDownloadsHidden is resolveVersionHiddenMetrics(...).downloads for a caller who is neither
// the owner nor a moderator: hidden only when the owner holds a valid Creator Program membership,
// read only when the version meta, the model meta or the owner's defaults hide something.
func (d *Deps) versionDownloadsHidden(ctx context.Context, privacy map[string]any, m missServe) (bool, error) {
	if privacy == nil {
		return false, nil
	}
	verMeta := jsonObject(privacy["meta"])
	modelMeta := jsonObject(privacy["modelMeta"])
	settings := jsonObject(privacy["userSettings"])
	userDefaults := hidden{truthyJS(settings["hideModelBuzz"]), truthyJS(settings["hideModelDownloads"]), truthyJS(settings["hideModelGenerations"])}
	if !anyHidden(metaHidden(verMeta)) && !anyHidden(metaHidden(modelMeta)) && !anyHidden(userDefaults) {
		return false, nil
	}
	owner, ok := intOf(privacy["modelUserId"])
	if !ok || owner == 0 {
		return false, nil
	}
	valid, err := d.ownerMembership(ctx, owner, m)
	if err != nil || !valid {
		return false, err
	}
	return nearestExplicit([]map[string]string{metricVisibility(verMeta), metricVisibility(modelMeta)}, userDefaults).downloads, nil
}

// ownerMembership is hasValidCreatorMembershipCached: the cached boolean, and with the membership
// miss switch a miss computed as getValidCreatorMembershipMap computes it; else a miss falls back.
func (d *Deps) ownerMembership(ctx context.Context, owner int, m missServe) (bool, error) {
	if m.membership && d.Sources != nil && d.Sources.Compute != nil {
		vals, err := d.Sources.CreatorMembershipsComputed(ctx, []int{owner})
		if err != nil {
			return false, err
		}
		return vals[owner], nil
	}
	vals, failed := d.membershipBools(ctx, []int{owner})
	v, ok := vals[owner]
	if !ok {
		if err := firstFailed([]int{owner}, failed); err != nil {
			return false, fallback.Wrap("v1-models-membership-read-failed", err)
		}
		return false, fallback.New("v1-models-membership-miss")
	}
	return v, nil
}

// showcaseVariesByRegion is the handler's: a caller served only SFW levels could get another body
// when the version or a showcase image is above SFW, or the showcase filter at SFW and at every level
// keeps different images (over the images as read, before the curation, level and hold).
func (d *Deps) showcaseVariesByRegion(ctx context.Context, versionLevel any, images []superjson.Object) bool {
	// isAboveSfwLevel: any bit outside PG|PG-13, Blocked included.
	above := func(v any) bool {
		n, _ := intOf(v)
		return n&^browsing.SFWLevels != 0
	}
	if above(versionLevel) {
		return true
	}
	for _, img := range images {
		if above(getVal(img, "nsfwLevel")) {
			return true
		}
	}
	atSfw := d.showcaseFilter(ctx, RawInput{BrowsingLevel: browsing.SFWLevels})
	atAll := d.showcaseFilter(ctx, RawInput{BrowsingLevel: browsing.AllLevels})
	for _, img := range images {
		if atSfw(img) != atAll(img) {
			return true
		}
	}
	return false
}
