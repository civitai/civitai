// Generates generation-data/: Node's answer to `image.getGenerationData` (assertGenerationDataAccess, then
// getImageGenerationData, src/server/services/image.service.ts) for a signed-in session that is not a
// moderator, and for an API key's user (DESIGN.md §36.5: a full-scope personal key, which reads as the
// session; a scoped key or an OAuth client's token, which reads with neither the owner's nor the
// moderator's view; a key enforceTokenScope refuses), the statements it sends and the cache entries it
// reads, per fixture (DESIGN.md §36).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the image-resources entry and the hidden-preferences field, as
//     packages/civitai-redis/src/client.ts writes them), kysely's Postgres compiler (the generation fields
//     statement and the model faces statement, built as getImageGenerationFields and listModelFaces build
//     them), the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs), and the
//     image visibility statement's text, read from comment-section-route/cases.json (written from the real
//     assertImageVisibleToViewer);
//   - transcribed: the visibility statement for a viewer with no owner's view (`{ id, userId: undefined,
//     isModerator: false, ownerSeesHeld: false, music: false }`: the session text above with each viewer
//     fragment in its signed-out shape, signedOutVisibilityStatement), enforceTokenScope's refusal of a
//     key without MediaRead, the visibility statement's arguments for `{ id, userId, isModerator: false,
//     ownerSeesHeld: true, music: false }` (every fixture's viewer holds no `music` flag: canSeeSongs
//     reads it from the user's feature flags, which the app test cannot set without mocking a module
//     of its own; the statement with the flag on is held by comment-section-route and votable-tags), amIBlockedByUser over the blocked-by list, viewerCanSeeImageMedia
//     (no block; the owner or a rating within the domain cap; else managesPostCollection's statement for a
//     session or a full-scope key and an image in a post), withoutMediaReferences and getRemixSourceIds
//     (copied from their source), imageResourcesCache's read (an entry, a
//     notFound marker, or a miss its lookupFn answers from the replica with imageResourcesQuery's
//     text), imageMetaOutput's parse for the values the fixtures hold, servedModelFace and
//     withServedModelNames, and the rest of getImageGenerationData (the clipSkip fold, removeEmpty, the
//     process rule, the resource strengths, the tools and techniques, the remix fields).
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/generation-data.feed-go-golden.test.ts runs the real procedure (the
// router's input schema, assertGenerationDataAccess, getImageGenerationData with
// assertImageVisibleToViewer, amIBlockedByUser, imageResourcesCache, getImageGenerationFields and
// getServedModelNames) over each fixture's entries and rows and requires the statements it sends (text
// and arguments), the NOT_FOUND it throws, and the value it returns (superjson and devalue bytes) to
// equal the fixture's. internal/server/generationdata_golden_test.go requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-generation-data.mjs
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'generation-data');
const superjson = (await importDep('superjson')).default;
const kysely = await importDep('kysely');
const { jsonArrayFrom, jsonBuildObject } = await importDep('kysely/helpers/postgres');

const KEY = 'packed:caches:image-resources';
// The instant the procedure runs at: the image-resources entries were cached half an hour before (fresh
// for its 8 h ttl, so Node neither refreshes nor looks them up).
const NOW = '2026-12-05T12:00:00.000Z';
const CACHED_AT = { $date: '2026-12-05T11:30:00.000Z' };
const VIEWER = 7101;
const BLOCKED_BY_FIELD = 'blocked-by-users-2';

// ---- the statements ----------------------------------------------------------------------------------

// assertImageVisibleToViewer's statement, as the comment-section-route golden holds it (music on: no
// songs clause; off: `AND (i."type" != 'audio' OR i."userId" = $31)`).
const routeGolden = JSON.parse(
  readFileSync(join(HERE, 'comment-section-route', 'cases.json'), 'utf8')
);
const visibilityTexts = routeGolden.statements.filter((s) =>
  s.startsWith(
    '\n    SELECT i.id, i."userId", i."nsfwLevel", i."postId", i.ingestion::text AS ingestion,'
  )
);
const visibilityText = (music) => {
  const found = visibilityTexts.filter((s) => s.includes(`i."type" != 'audio'`) !== music);
  if (found.length !== 1)
    throw new Error(`${found.length} visibility statements for music=${music}`);
  return found[0];
};

// imageVisibilityConditions' arguments for a session that is not a moderator (ownerSeesHeld true).
function visibilityStatement(imageId, viewerId, music) {
  const v = viewerId;
  const args = [
    imageId,
    v,
    'Scanned',
    'Blocked',
    'NotFound',
    'Error',
    'Knights Vote',
    'permanent',
    'permanent',
    v,
    v,
    v,
    v,
    v,
    v,
    v,
    v,
    v,
    32,
    v,
    v,
    v,
    'csam',
    'minor',
    v,
    4,
    v,
    v,
    60,
    v,
  ];
  if (!music) args.push(v);
  return { sql: visibilityText(music), args };
}

// The same statement for a viewer whose credential carries no owner's view (ownerOrModeratorViewer(ctx)
// undefined: an API key that is not a full-scope personal key): `{ id, userId: undefined, isModerator:
// false, ownerSeesHeld: false, music }`. Each viewer fragment of imageVisibilityConditions takes its
// signed-out shape (no `OR i."userId" = …` owner exception: the report-listed rule, the review hold, acceptable
// minors, the minor-mature rule, blockedFor, the base-model restriction, the songs clause; the poi rule
// without its viewer), and every `userId` it still binds is undefined (null here, as pg sends it).
const SIGNED_OUT_FRAGMENTS = [
  [
    '(NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i.id) OR i."userId" = $2)',
    '(NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i.id))',
  ],
  [
    '("p"."userId" = $17 OR NOT EXISTS (\n    SELECT 1 FROM "ModelVersion" pmv\n    JOIN "Model" pm ON pm.id = pmv."modelId"\n    WHERE pmv.id = "p"."modelVersionId" AND NOT ("pm".poi IS NOT TRUE OR "pm"."userId" = $18)\n  ))',
    'NOT EXISTS (\n    SELECT 1 FROM "ModelVersion" pmv\n    JOIN "Model" pm ON pm.id = pmv."modelId"\n    WHERE pmv.id = "p"."modelVersionId" AND NOT ("pm".poi IS NOT TRUE)\n  )',
  ],
  ['(i."acceptableMinor" = FALSE OR i."userId" = $22)', '(i."acceptableMinor" = FALSE)'],
  [`NOT IN ($23,$24) OR (i."userId" = $25 AND i."needsReview" IS DISTINCT FROM 'csam'))`, 'NOT IN ($23,$24))'],
  ['>= $26)) OR i."userId" = $27)', '>= $26)))'],
  ['(i."blockedFor" IS NULL OR i."userId" = $28)', '(i."blockedFor" IS NULL)'],
  ['OR NOT i."modelRestricted" OR i."userId" = $30)', 'OR NOT i."modelRestricted")'],
  [`(i."type" != 'audio' OR i."userId" = $31)`, `i."type" != 'audio'`],
];
function signedOutVisibilityStatement(imageId, music) {
  let sql = visibilityText(music);
  for (const [from, to] of SIGNED_OUT_FRAGMENTS) {
    if (music && from.includes(`'audio'`)) continue;
    const n = sql.split(from).length - 1;
    if (n !== 1) throw new Error(`${n} occurrences of a viewer fragment: ${from}`);
    sql = sql.replace(from, to);
  }
  let i = 0;
  sql = sql.replace(/\$\d+/g, () => `$${++i}`);
  const args = [
    imageId,
    'Scanned',
    'Blocked',
    'NotFound',
    'Error',
    'Knights Vote',
    'permanent',
    'permanent',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    32,
    null,
    null,
    'csam',
    'minor',
    4,
    60,
  ];
  if (i !== args.length) throw new Error(`${i} placeholders for ${args.length} arguments`);
  return { sql, args };
}

// kysely's Postgres compiler with no connection: the text and parameters the replica client sends.
const compiler = new kysely.Kysely({
  dialect: {
    createAdapter: () => new kysely.PostgresAdapter(),
    createDriver: () => new kysely.DummyDriver(),
    createIntrospector: (db) => new kysely.PostgresIntrospector(db),
    createQueryCompiler: () => new kysely.PostgresQueryCompiler(),
  },
});

// getImageGenerationFields (packages/civitai-db-queries/src/image.db.ts).
function fieldsStatement(id) {
  const q = compiler
    .selectFrom('Image')
    .select((eb) => [
      'Image.hideMeta',
      'Image.generationProcess',
      'Image.meta',
      'Image.type',
      eb
        .selectFrom('ImageTool')
        .innerJoin('Tool', 'Tool.id', 'ImageTool.toolId')
        .select((eb) =>
          eb.fn
            .coalesce(
              eb.fn
                .jsonAgg(
                  jsonBuildObject({
                    notes: eb.ref('ImageTool.notes'),
                    tool: jsonBuildObject({
                      id: eb.ref('Tool.id'),
                      name: eb.ref('Tool.name'),
                      icon: eb.ref('Tool.icon'),
                      domain: eb.ref('Tool.domain'),
                      priority: eb.ref('Tool.priority'),
                    }),
                  })
                )
                .orderBy('Tool.priority', 'asc'),
              kysely.sql`'[]'`
            )
            .as('tools')
        )
        .whereRef('ImageTool.imageId', '=', 'Image.id')
        .as('tools'),
      jsonArrayFrom(
        eb
          .selectFrom('ImageTechnique')
          .innerJoin('Technique', 'Technique.id', 'ImageTechnique.techniqueId')
          .select((eb) => [
            'ImageTechnique.notes',
            jsonBuildObject({
              id: eb.ref('Technique.id'),
              name: eb.ref('Technique.name'),
            }).as('technique'),
          ])
          .whereRef('ImageTechnique.imageId', '=', 'Image.id')
      ).as('techniques'),
    ])
    .where('Image.id', '=', id)
    .compile();
  return { sql: q.sql, args: [...q.parameters] };
}
const FIELDS_COLUMNS = ['hideMeta', 'generationProcess', 'meta', 'type', 'tools', 'techniques'];

// listModelFaces (packages/civitai-db-queries/src/hot-reads-7.db.ts): kysely-hot-reads-7 on.
function facesStatement(ids) {
  const q = compiler
    .selectFrom('Model')
    .select([
      'Model.id',
      'Model.name',
      'Model.type',
      'Model.nsfw',
      'Model.nsfwLevel',
      'Model.sfwName',
      'Model.sfwCoverImageId',
      'Model.meta',
    ])
    .where('Model.id', 'in', ids)
    .where((eb) => eb.or([eb('Model.sfwName', 'is not', null), eb('Model.nsfw', '=', true)]))
    .compile();
  return { sql: q.sql, args: [...q.parameters] };
}
// imageResourcesCache's lookupFn on a miss (src/server/redis/caches.ts), image-resource-use-write off and
// no lag flag: dbRead.$queryRaw(imageResourcesQuery([id])) (src/server/redis/image-resources.sql.ts), its
// Prisma.sql text for one id. Node then writes the entry back; feed-go reads the replica with its own text
// of the same query (hydrate's sqlImageResources, pinned to this one by
// src/server/redis/__tests__/image-resources.sql.behavior.test.ts) and writes nothing.
function resourcesStatement(id) {
  const sql = `
    SELECT
      ir."imageId",
      ir."modelVersionId",
      ir.strength,
      ir.detected,
      m.id as "modelId",
      m.name as "modelName",
      m.type as "modelType",
      mv.name as "versionName",
      mv."baseModel",
      m.poi,
      m.minor
    FROM "ImageResourceNew" ir
    JOIN "ModelVersion" mv ON ir."modelVersionId" = mv.id
    JOIN "Model" m ON mv."modelId" = m.id
    WHERE ir."imageId" IN ($1)
    ORDER BY ir."imageId", ir."modelVersionId"
  `;
  return { sql, args: [id] };
}
const RESOURCES_COLUMNS = [
  'imageId',
  'modelVersionId',
  'strength',
  'detected',
  'modelId',
  'modelName',
  'modelType',
  'versionName',
  'baseModel',
  'poi',
  'minor',
];

// managesPostCollection (src/server/utils/image-media-visibility.ts): dbRead.$queryRaw of its Prisma.sql
// template, the text with `$n` placeholders (Prisma.sql's `.text`) and its values in order.
function managerStatement(postId, imageOwnerId, userId) {
  const sql = `
    SELECT EXISTS (
      SELECT 1 FROM "Post" p
      JOIN "CollectionContributor" cc ON cc."collectionId" = p."collectionId"
      WHERE p.id = $1
        AND p."userId" = $2
        AND cc."userId" = $3
        AND cc."permissions" && ARRAY['MANAGE']::"CollectionContributorPermission"[]
    ) AS managed
  `;
  return { sql, args: [postId, imageOwnerId, userId] };
}

const FACES_COLUMNS = [
  'id',
  'name',
  'type',
  'nsfw',
  'nsfwLevel',
  'sfwName',
  'sfwCoverImageId',
  'meta',
];

// A jsonb value as Postgres prints it: keys ordered by length, then bytewise; `, ` and `: `.
function jsonbText(v) {
  if (Array.isArray(v)) return `[${v.map(jsonbText).join(', ')}]`;
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort((a, b) =>
      a.length !== b.length ? a.length - b.length : Buffer.compare(Buffer.from(a), Buffer.from(b))
    );
    return `{${keys.map((k) => `${JSON.stringify(k)}: ${jsonbText(v[k])}`).join(', ')}}`;
  }
  return JSON.stringify(v);
}

// ---- the Node path, transcribed ----------------------------------------------------------------------

const SFW_LEVELS = 1 | 2;
const NSFW_LEVELS = 4 | 8 | 16 | 32;

// imageMetaOutput's shape, in its key order; each value of the fixtures is one the parse copies.
const SHAPE = [
  ['baseModel', 'string'],
  ['prompt', 'falsyString'],
  ['negativePrompt', 'falsyString'],
  ['cfgScale', 'number'],
  ['steps', 'number'],
  ['sampler', 'falsyString'],
  ['seed', 'number'],
  ['hashes', 'record'],
  ['unmatchedResources', 'objects', ['type', 'name', 'hash']],
  ['clipSkip', 'number'],
  ['Clip skip', 'number'],
  ['comfy', 'comfy'],
  ['external', 'never'],
  ['effects', 'record'],
  ['engine', 'string'],
  ['version', 'string'],
  ['process', 'string'],
  ['type', 'string'],
  ['workflow', 'string'],
  ['resources', 'objects', ['type', 'name', 'weight', 'hash', 'unmatched']],
  ['additionalResources', 'objects', ['name', 'type', 'strength', 'strengthClip', 'air']],
  ['civitaiResources', 'objects', ['type', 'weight', 'modelVersionId']],
  ['extra', 'extra', ['remixOfId', 'provenance', 'sourceImageIds']],
  ['controlNets', 'strings'],
  ['software', 'string'],
];
const SHAPE_KEYS = new Set(SHAPE.map(([k]) => k));

function readShape(key, kind, fields, v) {
  const fail = () => {
    throw new Error(`fixture meta ${key} is a value the parse does not copy: ${JSON.stringify(v)}`);
  };
  switch (kind) {
    case 'string':
      return typeof v === 'string' ? v : fail();
    case 'falsyString':
      if (!v) return undefined;
      return typeof v === 'string' ? v : fail();
    case 'number':
      return typeof v === 'number' ? v : fail();
    case 'record':
      return v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : fail();
    case 'objects':
      if (!Array.isArray(v)) fail();
      return v.map((o) => {
        const out = {};
        for (const f of fields) if (f in o) out[f] = o[f];
        return out;
      });
    case 'strings':
      return Array.isArray(v) && v.every((s) => typeof s === 'string') ? [...v] : fail();
    case 'comfy': {
      // z.preprocess (a string: the first `"workflow": undefined` and the first `[NaN]` replaced, then
      // JSON.parse), then comfyMetaSchema.optional(): z.object({ prompt: z.looseObject({}), workflow:
      // z.looseObject({ nodes: z.looseObject({}).array().optional() }) }).partial(), stripping other keys.
      let c = v;
      if (typeof c === 'string') {
        let r = c.replace('"workflow": undefined', '"workflow": {}');
        r = r.replace('[NaN]', '[]');
        c = JSON.parse(r); // every fixture's string parses
      }
      const isObj = (o) => o && typeof o === 'object' && !Array.isArray(o);
      if (!isObj(c)) fail();
      const out = {};
      if ('prompt' in c) {
        if (!isObj(c.prompt)) fail();
        out.prompt = { ...c.prompt };
      }
      if ('workflow' in c) {
        if (!isObj(c.workflow)) fail();
        const wf = {};
        if ('nodes' in c.workflow) {
          if (!Array.isArray(c.workflow.nodes) || !c.workflow.nodes.every(isObj)) fail();
          wf.nodes = c.workflow.nodes.map((n) => ({ ...n }));
        }
        for (const k in c.workflow) if (k !== 'nodes') wf[k] = c.workflow[k];
        out.workflow = wf;
      }
      return out;
    }
    case 'extra': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
      const out = {};
      for (const f of fields) if (f in v) out[f] = v[f];
      return out;
    }
  }
  return fail();
}

// imageMetaOutput.safeParse for the fixtures' meta: shape keys first, then the input's other keys.
function parseMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { success: false };
  const data = {};
  for (const [key, kind, fields] of SHAPE) {
    if (!(key in raw)) continue;
    data[key] = readShape(key, kind, fields, raw[key]);
  }
  for (const key in raw) if (!SHAPE_KEYS.has(key) && key !== '__proto__') data[key] = raw[key];
  return { success: true, data };
}

const removeEmpty = (o) =>
  Object.fromEntries(
    Object.entries(o).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length))
  );

function isImageMetaOnSite(m) {
  if (!m || typeof m !== 'object') return false;
  if (!('civitaiResources' in m)) return false;
  if ('Version' in m) return false;
  if ('Model' in m && !(typeof m.Model === 'string' && m.Model.startsWith('urn:air:')))
    return false;
  return true;
}

// servedModelFace for a viewer (no editor read).
function servedFace(model, red, showSfwFace) {
  if (!model.nsfw) return showSfwFace && model.sfwName != null ? 'face' : 'own';
  const removed = !!model.meta?.comFaceRemoved;
  if (red) return showSfwFace && model.sfwName != null && !removed ? 'face' : 'own';
  const complete =
    model.sfwName != null && model.sfwCoverImageId != null && (model.nsfwLevel & SFW_LEVELS) !== 0;
  return showSfwFace && !removed && complete ? 'face' : 'own';
}

// getServedModelNames + withServedModelNames over the cached resources.
function servedResources(resources, faces, red, showSfwFace) {
  const names = new Map();
  for (const m of faces) {
    const face = servedFace(m, red, showSfwFace);
    if (face === 'face') names.set(m.id, m.sfwName);
  }
  if (!names.size) return resources;
  return resources.map((r) => {
    const name = names.get(r.modelId);
    return name ? { ...r, modelName: name } : r;
  });
}

const STRENGTH_TYPES = ['TextualInversion', 'LORA', 'DoRA', 'LoCon'];

// withoutMediaReferences (src/server/utils/image-media-visibility.ts), transcribed.
const BARE_URL = /^\s*(https?:\/\/|\/\/|data:)\S*\s*$/i;
const isMediaReference = (key, value) =>
  typeof value === 'string' && (key.toLowerCase() === 'url' || BARE_URL.test(value));
const isWorkflowGraph = (key, value) => {
  const name = key.toLowerCase();
  if (name.startsWith('comfy')) return true;
  if (name !== 'workflow') return false;
  return typeof value !== 'string' || /^\s*[[{]/.test(value);
};
const REMOVED = Symbol('removed');
function strip(value, key) {
  if (isMediaReference(key, value) || isWorkflowGraph(key, value)) return REMOVED;
  if (Array.isArray(value))
    return value.map((item) => strip(item, '')).filter((item) => item !== REMOVED);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.some(([k, item]) => k.toLowerCase() === 'url' && isMediaReference(k, item)))
      return REMOVED;
    return stripEntries(entries);
  }
  return value;
}
const stripEntries = (entries) =>
  Object.fromEntries(
    entries.map(([k, item]) => [k, strip(item, k)]).filter(([, item]) => item !== REMOVED)
  );
const withoutMediaReferences = (meta) => stripEntries(Object.entries(meta));

// getRemixSourceIds over storedSourceImageIds (src/server/utils/source-image-ids.ts), transcribed.
const MAX_SOURCE_IMAGES = 8;
function getRemixSourceIds(imageId, meta) {
  const value = meta?.extra?.sourceImageIds;
  const ids = Array.isArray(value) ? value.filter((id) => Number.isInteger(id) && id > 0) : [];
  const stored = ids.length ? ids.slice(0, MAX_SOURCE_IMAGES) : [];
  return [...new Set(stored)].filter((sourceId) => sourceId !== imageId);
}

// getImageGenerationData's value past its reads (not on-site, not a song): showMedia is
// viewerCanSeeImageMedia's answer; a shown meta carries no recorded sources (viewerCanSeeSourceMedia is
// not transcribed: feed-go hands those back), a withheld one is never asked about them.
function answer(id, spec, resources, showMedia) {
  const tools = spec.tools.map(({ notes, tool }) => ({ ...tool, notes }));
  const techniques = spec.techniques.map(({ notes, technique }) => ({ ...technique, notes }));
  const mapped = resources.map((r) => ({
    imageId: r.imageId,
    modelVersionId: r.modelVersionId,
    strength: r.strength,
    modelId: r.modelId,
    modelName: r.modelName,
    modelType: r.modelType,
    versionId: r.modelVersionId,
    versionName: r.versionName,
    baseModel: r.baseModel,
  }));
  // The meta as pg parses the jsonb text.
  const raw = spec.metaText == null ? null : JSON.parse(spec.metaText);
  const parsed = parseMeta(raw);
  const data = parsed.success ? parsed.data : {};
  const isComfy = !!data.comfy;
  if (showMedia && data.extra?.sourceImageIds)
    throw new Error(`${spec.name}: recorded sources on a shown meta are handed back`);
  const {
    'Clip skip': legacyClipSkip,
    clipSkip = legacyClipSkip,
    external,
    ...rest
  } = showMedia ? data : withoutMediaReferences(data);
  const meta = parsed.success && !spec.hideMeta ? removeEmpty({ ...rest, clipSkip }) : undefined;
  let onSite = false;
  let process = undefined;
  let hasControlNet = false;
  if (meta) {
    onSite = isImageMetaOnSite(meta);
    if (onSite) throw new Error(`${spec.name}: an on-site meta is handed back`);
    if ('engine' in meta) process = meta.process ?? meta.type;
    hasControlNet = isComfy
      ? !!meta.controlNets?.length
      : Object.keys(meta).some((x) => x.toLowerCase().startsWith('controlnet'));
    if (!process) {
      if (isComfy) process = 'comfy';
      else if (spec.generationProcess === 'txt2imgHiRes') process = 'txt2img + Hi-Res';
      else process = spec.generationProcess;
      if (process && hasControlNet) process += ' + ControlNet';
    }
  }
  return {
    type: spec.type,
    onSite,
    process,
    meta,
    displayKeys: undefined,
    resources: mapped.map((resource) => ({
      ...resource,
      strength:
        STRENGTH_TYPES.includes(resource.modelType) && resource.strength
          ? resource.strength / 100
          : undefined,
    })),
    tools,
    techniques,
    external,
    canRemix: !spec.hideMeta && !!meta?.prompt,
    remixOfId: meta?.extra?.remixOfId,
    remixOfIds: getRemixSourceIds(id, meta),
  };
}

// ---- the fixtures ------------------------------------------------------------------------------------

// One imageResourcesCache record (imageResourcesQuery's columns, in its order).
const res = (imageId, modelVersionId, modelId, modelName, modelType, versionName, o = {}) => ({
  imageId,
  modelVersionId,
  strength: o.strength === undefined ? null : o.strength,
  detected: o.detected ?? false,
  modelId,
  modelName,
  modelType,
  versionName,
  baseModel: o.baseModel === undefined ? 'SDXL 1.0' : o.baseModel,
  poi: false,
  minor: false,
});
const entry = (imageId, resources) => ({ imageId, resources, cachedAt: CACHED_AT });
const notFound = (imageId) => ({ imageId, notFound: true, cachedAt: CACHED_AT });
const face = (id, name, type, o = {}) => ({
  id,
  name,
  type,
  nsfw: o.nsfw ?? false,
  nsfwLevel: o.nsfwLevel ?? 1,
  sfwName: o.sfwName === undefined ? null : o.sfwName,
  sfwCoverImageId: o.sfwCoverImageId === undefined ? null : o.sfwCoverImageId,
  meta: o.meta === undefined ? null : o.meta,
});
const tool = (id, name, priority, notes = null) => ({
  notes,
  tool: {
    id,
    name,
    icon: `${name.toLowerCase()}.png`,
    domain: `${name.toLowerCase()}.example`,
    priority,
  },
});
const technique = (id, name, notes = null) => ({ notes, technique: { id, name } });

// Each viewer: `browsingLevel`/`showNsfw` are the session's saved preferences; `host` the request's host
// (no board color in the app's test environment, so the .com site); `canViewNsfw` the request's feature.
const MATURE = { showNsfw: true, browsingLevel: 31 };
const SFW_ONLY = { showNsfw: false, browsingLevel: 1 };

// An API key's credential (createContext's tokenScope, apiKeyId, apiKeyType and subject), by kind: a
// full-scope personal key (isSessionOrFullUserKey: the session's views), a scoped personal key, an OAuth
// client's access token. The scope values are literal TokenScope bits (packages/civitai-auth/src/
// token-scope.ts): Full is bits 0..24, MediaRead 1<<5, ModelsRead 1<<2, the ReadOnly preset 10701093.
const API_KEY_ID = 8801;
const SCOPE_FULL = 33554431;
const SCOPE_MEDIA_READ = 32;
const SCOPE_MODELS_READ = 4;
const SCOPE_READ_ONLY = 10701093;
const OAUTH_CLIENT = 'client-g1';
function credentialOf(c) {
  if (!c) return null;
  switch (c.kind) {
    case 'full':
      return {
        apiKeyId: API_KEY_ID,
        apiKeyType: 'User',
        subject: { type: 'apiKey', id: API_KEY_ID },
        tokenScope: String(SCOPE_FULL),
      };
    case 'scoped':
      return {
        apiKeyId: API_KEY_ID,
        apiKeyType: 'User',
        subject: { type: 'apiKey', id: API_KEY_ID },
        tokenScope: String(c.scope),
      };
    case 'oauth':
      return {
        apiKeyId: API_KEY_ID,
        apiKeyType: 'Access',
        subject: { type: 'oauth', id: OAUTH_CLIENT },
        tokenScope: String(c.scope),
      };
  }
  throw new Error(`credential kind ${c.kind}`);
}

const fixtures = [
  {
    // Another user's image (the blocked-by list read, the owner not on it), a viewer shown
    // mature content on the blue domain (no cap). Off-site A1111 meta: shape keys first in the shape's
    // order (clipSkip folded from `Clip skip`, last), then the input's other keys (Model, Version, a
    // `ControlNet 0` key) in JS order; no engine, so the process is the column's txt2imgHiRes renamed,
    // with ' + ControlNet'. The cache holds a LoRA (strength 80 -> 0.8) and a checkpoint (no strength);
    // the faces are read (a mature viewer on .com) and serve neither renamed: a model with a .com name is
    // not shown it at a mature level. Two tools (a null priority last), one technique with notes.
    name: 'offsite-a1111-cached',
    imageId: 5310001,
    owner: 9101,
    nsfwLevel: 4,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: [9102],
    meta: {
      prompt: 'a lighthouse at dusk, oil painting',
      negativePrompt: 'blurry, lowres',
      steps: 30,
      sampler: 'DPM++ 2M Karras',
      cfgScale: 7,
      seed: 1234567890123,
      'Clip skip': 2,
      Size: '832x1216',
      Model: 'sdxl_base',
      Version: 'v1.9.4',
      hashes: { model: 'abc123', 'lora:sunset': 'def456' },
      'ControlNet 0': 'Module: canny, Weight: 1',
      resources: [
        { type: 'model', name: 'sdxl_base', hash: 'abc123', extra: 'stripped' },
        { type: 'lora', name: 'sunset', weight: 0.8 },
      ],
    },
    generationProcess: 'txt2imgHiRes',
    type: 'image',
    hideMeta: false,
    cache: entry(5310001, [
      res(5310001, 61001, 51001, 'SDXL Base', 'Checkpoint', 'v1.0'),
      res(5310001, 61002, 51002, 'Sunset Glow', 'LORA', 'v2', { strength: 80 }),
    ]),
    faces: [face(51002, 'Sunset Glow', 'LORA', { sfwName: 'Sunset Glow (SFW)' })],
    tools: [tool(301, 'Photoshop', 1, 'final pass'), tool(302, 'Krita', null)],
    techniques: [technique(401, 'Inpainting', 'hands')],
  },
  {
    // The viewer's own image (the blocked-by list never read, though it is not cached), a viewer shown only SFW (their saved level PG): the faces are read and two models
    // are served their .com names (one not mature, one mature with a complete face); a third's .com name
    // is empty, so its stored name stays. An `engine` with a `process`: the process is the meta's.
    // `extra` keeps remixOfId and provenance and loses an unknown key; null and [] values are dropped;
    // clipSkip wins over the legacy key.
    name: 'own-image-sfw-faces',
    imageId: 5310002,
    owner: VIEWER,
    nsfwLevel: 8,
    viewer: SFW_ONLY,
    canViewNsfw: true,
    music: false,
    blockedBy: null,
    meta: {
      prompt: 'portrait of a knight',
      engine: 'flux',
      process: 'img2img',
      type: 'txt2img',
      clipSkip: 1,
      'Clip skip': 3,
      extra: { remixOfId: 5309990, provenance: 'v1.sig', note: 'stripped' },
      denoise: null,
      loras: [],
      quantity: 2,
    },
    generationProcess: null,
    type: 'image',
    hideMeta: false,
    cache: entry(5310002, [
      res(5310002, 61011, 51011, 'Knight Armor', 'LORA', 'v1', { strength: 65 }),
      res(5310002, 61012, 51012, 'Spicy Mix', 'Checkpoint', 'v3', { baseModel: 'Flux.1 D' }),
      res(5310002, 61013, 51013, 'Blank Face', 'TextualInversion', 'v1', { strength: 100 }),
    ]),
    faces: [
      face(51011, 'Knight Armor', 'LORA', { sfwName: 'Knight Armor .com' }),
      face(51012, 'Spicy Mix', 'Checkpoint', {
        nsfw: true,
        nsfwLevel: 1 | 4,
        sfwName: 'Smooth Mix',
        sfwCoverImageId: 7001,
      }),
      face(51013, 'Blank Face', 'TextualInversion', { sfwName: '' }),
    ],
    tools: [],
    techniques: [],
  },
  {
    // hideMeta: no meta, no process, no remix, whatever the meta holds (a prompt here). A notFound marker:
    // no resources, so no faces read. A video, rated PG13 on the green domain (SFW cap): within it.
    name: 'hidden-meta-no-resources',
    imageId: 5310003,
    owner: 9103,
    nsfwLevel: 2,
    viewer: MATURE,
    canViewNsfw: false,
    music: false,
    blockedBy: [],
    meta: { prompt: 'kept private', steps: 20 },
    generationProcess: 'txt2img',
    type: 'video',
    hideMeta: true,
    cache: notFound(5310003),
    faces: null,
    tools: [tool(303, 'Premiere', 2)],
    techniques: [technique(402, 'Video2Video')],
  },
  {
    // No meta (SQL NULL): the parse fails, so no meta and no process. A cached resource whose model has
    // no face row (the faces statement returns none): its stored name stays.
    name: 'null-meta',
    imageId: 5310004,
    owner: 9104,
    nsfwLevel: 1,
    viewer: SFW_ONLY,
    canViewNsfw: true,
    music: false,
    blockedBy: [9105, 9106],
    meta: null,
    generationProcess: 'img2img',
    type: 'image',
    hideMeta: false,
    cache: entry(5310004, [res(5310004, 61021, 51021, 'Plain Model', 'Checkpoint', 'v1')]),
    faces: [],
    tools: [],
    techniques: [],
  },
  {
    // A meta that is not an object (a jsonb array): the parse fails, so no meta, as for NULL.
    name: 'meta-not-object',
    imageId: 5310005,
    owner: 9107,
    nsfwLevel: 1,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: [],
    meta: ['not', 'an', 'object'],
    generationProcess: null,
    type: 'image',
    hideMeta: false,
    cache: notFound(5310005),
    faces: null,
    tools: [],
    techniques: [],
  },
  {
    // An engine with no process: the process is the meta's type. Falsy prompt, negativePrompt and sampler
    // values read as undefined and are dropped (so no remix). Integer-like keys come first, ascending, in
    // the meta and in a nested object, as JSON.parse and the object spread order them; a record keeps its
    // input's order; effects is copied whole.
    name: 'engine-type-js-key-order',
    imageId: 5310006,
    owner: 9108,
    nsfwLevel: 2,
    viewer: SFW_ONLY,
    canViewNsfw: false,
    music: false,
    blockedBy: [],
    meta: {
      engine: 'openai',
      type: 'txt2img',
      prompt: '',
      negativePrompt: null,
      sampler: 0,
      10: 'ten',
      2: 'two',
      weights: { 10: 1, 2: 2, a: 3 },
      effects: { glow: { strength: 0.5 }, 3: true },
      controlNets: ['canny', 'depth'],
      software: 'ComfyUI-free',
      workflow: 'txt2img',
      baseModel: 'SD 1.5',
    },
    generationProcess: 'txt2img',
    type: 'image',
    hideMeta: false,
    cache: entry(5310006, []),
    faces: null,
    tools: [],
    techniques: [],
  },
  {
    // An image-resources miss (no key): Node looks the image's resources up on the replica (the flag
    // off, no lag flag) and answers from the rows, in their order (by model version). A LoRA (strength
    // 45 -> 0.45) and a checkpoint; the faces are read and rename the checkpoint for an SFW viewer.
    name: 'resources-miss-lookup',
    imageId: 5310009,
    owner: 9111,
    nsfwLevel: 1,
    viewer: SFW_ONLY,
    canViewNsfw: true,
    music: false,
    blockedBy: [9112],
    meta: { prompt: 'a red fox in snow', steps: 25, cfgScale: 5, sampler: 'Euler a' },
    generationProcess: 'txt2img',
    type: 'image',
    hideMeta: false,
    cache: null,
    lookup: [
      res(5310009, 61031, 51031, 'Fox Style', 'LORA', 'v4', { strength: 45, detected: true }),
      res(5310009, 61032, 51032, 'Base Real', 'Checkpoint', 'v2', { baseModel: 'Pony' }),
    ],
    faces: [face(51032, 'Base Real', 'Checkpoint', { sfwName: 'Base Real .com' })],
    tools: [],
    techniques: [technique(403, 'txt2img', 'base pass')],
  },
  {
    // An image-resources miss the lookup finds no row for: no resources (Node caches a notFound
    // marker), so no faces read. The viewer's own image.
    name: 'resources-miss-no-rows',
    imageId: 5310010,
    owner: VIEWER,
    nsfwLevel: 4,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: null,
    meta: { prompt: 'abstract shapes', seed: 42 },
    generationProcess: null,
    type: 'image',
    hideMeta: false,
    cache: null,
    lookup: [],
    faces: null,
    tools: [tool(304, 'Blender', 3)],
    techniques: [],
  },
  {
    // ComfyUI meta stored as a string (FEED_GO_GENERATION_DATA_COMFY on): zod's preprocess parses it and
    // comfyMetaSchema keeps prompt and workflow only (an unknown top-level key stripped). The prompt's
    // node ids come in JS order (array-index keys ascending); the workflow puts its nodes first, then
    // its other keys with an array-index key ahead of them. A non-empty controlNets list makes the
    // process 'comfy + ControlNet' (no engine), whatever the generationProcess column says.
    name: 'comfy-string-controlnet',
    imageId: 5310011,
    owner: 9113,
    nsfwLevel: 1,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: [],
    meta: {
      prompt: 'a castle on a hill, comfy',
      negativePrompt: 'lowres',
      steps: 28,
      cfgScale: 6.5,
      sampler: 'euler',
      seed: 99,
      controlNets: ['canny'],
      comfy: JSON.stringify({
        prompt: {
          10: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sdxl.safetensors' } },
          3: {
            class_type: 'KSampler',
            inputs: { seed: 99, steps: 28, cfg: 6.5, model: ['10', 0] },
          },
          4: { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
        },
        workflow: {
          last_node_id: 10,
          nodes: [
            { id: 3, type: 'KSampler', pos: [400, 200], widgets_values: [99, 'fixed', 28] },
            { id: 10, type: 'CheckpointLoaderSimple', size: { 0: 315, 1: 98 } },
          ],
          links: [[1, 10, 0, 3, 0, 'MODEL']],
          5: 'an index key',
          version: 0.4,
        },
        extra_pnginfo: 'stripped by the schema',
      }),
    },
    generationProcess: 'txt2img',
    type: 'image',
    hideMeta: false,
    cache: entry(5310011, [res(5310011, 61041, 51041, 'Castle XL', 'Checkpoint', 'v1')]),
    faces: [],
    tools: [],
    techniques: [],
  },
  {
    // A ComfyUI string carrying `"workflow": undefined` and `[NaN]`: the preprocess replaces the first
    // of each before JSON.parse. No controlNets and no engine: the process is 'comfy'.
    name: 'comfy-workflow-undefined-nan',
    imageId: 5310012,
    owner: VIEWER,
    nsfwLevel: 1,
    viewer: SFW_ONLY,
    canViewNsfw: false,
    music: false,
    blockedBy: null,
    meta: {
      prompt: 'river at dawn',
      steps: 12,
      comfy:
        '{"prompt": {"7": {"class_type": "EmptyLatentImage", "inputs": {"width": 512, "batch": [NaN]}}}, "workflow": undefined}',
    },
    generationProcess: 'img2img',
    type: 'image',
    hideMeta: false,
    cache: notFound(5310012),
    faces: null,
    tools: [],
    techniques: [],
  },
  {
    // ComfyUI meta stored as an object (no preprocess) with only a prompt, and an engine with a type:
    // the process is the meta's type, not 'comfy'.
    name: 'comfy-object-engine',
    imageId: 5310013,
    owner: 9114,
    nsfwLevel: 2,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: [9115],
    meta: {
      prompt: 'stained glass fox',
      engine: 'comfyui',
      type: 'txt2img',
      comfy: { prompt: { 2: { class_type: 'VAEDecode', inputs: {} } } },
    },
    generationProcess: null,
    type: 'image',
    hideMeta: false,
    cache: notFound(5310013),
    faces: null,
    tools: [tool(305, 'ComfyUI', 1)],
    techniques: [],
  },
  // ---- API keys (DESIGN.md §36.5) ----
  {
    // A full-scope personal key reads as the session: the owner's statement, and the viewer's own image
    // keeps the owner's exemptions (no blocked-by read, the media outside the green cap). hideMeta: no
    // meta, process or remix, for the owner too.
    name: 'key-full-own-hidden-meta',
    credential: { kind: 'full' },
    imageId: 5310021,
    owner: VIEWER,
    nsfwLevel: 8,
    viewer: MATURE,
    canViewNsfw: false,
    music: false,
    blockedBy: null,
    meta: { prompt: 'my private prompt', steps: 30, sampler: 'Euler' },
    generationProcess: 'txt2img',
    type: 'image',
    hideMeta: true,
    cache: notFound(5310021),
    faces: null,
    tools: [],
    techniques: [technique(404, 'Upscaling')],
  },
  {
    // A full-scope personal key on another user's image: the owner block check reads the blocked-by
    // list (the owner not on it), as for the session.
    name: 'key-full-stranger',
    credential: { kind: 'full' },
    imageId: 5310022,
    owner: 9121,
    nsfwLevel: 1,
    viewer: SFW_ONLY,
    canViewNsfw: true,
    music: false,
    blockedBy: [9122],
    meta: { prompt: 'a quiet harbour', steps: 20, cfgScale: 4 },
    generationProcess: 'txt2img',
    type: 'image',
    hideMeta: false,
    cache: entry(5310022, [res(5310022, 61051, 51051, 'Harbour XL', 'Checkpoint', 'v1')]),
    faces: [face(51051, 'Harbour XL', 'Checkpoint', { sfwName: 'Harbour .com' })],
    tools: [],
    techniques: [],
  },
  {
    // A key holding MediaRead alone, on another user's image: the statement with no viewer (no
    // owner exception, ownerSeesHeld false) and no owner block check, so the blocked-by list is never
    // read. Within the green cap.
    name: 'key-scoped-stranger',
    credential: { kind: 'scoped', scope: SCOPE_MEDIA_READ },
    imageId: 5310023,
    owner: 9123,
    nsfwLevel: 2,
    viewer: MATURE,
    canViewNsfw: false,
    music: false,
    blockedBy: null,
    meta: { prompt: 'neon alley in rain', steps: 24, seed: 7 },
    generationProcess: 'txt2img',
    type: 'image',
    hideMeta: false,
    cache: entry(5310023, [
      res(5310023, 61061, 51061, 'Neon LoRA', 'LORA', 'v1', { strength: 70 }),
    ]),
    faces: [],
    tools: [tool(306, 'Lightroom', 1)],
    techniques: [],
  },
  {
    // The ReadOnly preset (it holds MediaRead) on the key's own image: still the statement with no viewer
    // and no blocked-by read; the media within the cap (blue: none), so no owner exemption is needed.
    // hideMeta: no meta for the owner on this key either.
    name: 'key-scoped-own-hidden-meta',
    credential: { kind: 'scoped', scope: SCOPE_READ_ONLY },
    imageId: 5310024,
    owner: VIEWER,
    nsfwLevel: 4,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: null,
    meta: { prompt: 'kept to myself' },
    generationProcess: null,
    type: 'image',
    hideMeta: true,
    cache: notFound(5310024),
    faces: null,
    tools: [],
    techniques: [],
  },
  {
    // A scoped key on an image the statement with no viewer does not return (the key's own unpublished
    // upload, say, which its session would see): NOT_FOUND, nothing else read.
    name: 'key-scoped-not-visible',
    credential: { kind: 'scoped', scope: SCOPE_MEDIA_READ },
    imageId: 5310025,
    owner: null,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: null,
    error: 'NOT_FOUND',
  },
  {
    // A key holding neither Full nor MediaRead (ModelsRead alone): enforceTokenScope's FORBIDDEN before
    // the query runs, so no statement is sent.
    name: 'key-scoped-no-media-read',
    credential: { kind: 'scoped', scope: SCOPE_MODELS_READ },
    imageId: 5310026,
    owner: null,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: null,
    error: 'FORBIDDEN',
  },
  {
    // An OAuth client's access token holding MediaRead: read as a scoped key (the subject is `oauth`,
    // never isFullScopeUserKey), so the statement with no viewer; enforceTokenScope writes its
    // scope-usage audit row after the call, which is not part of the answer.
    name: 'oauth-media-read',
    credential: { kind: 'oauth', scope: SCOPE_MEDIA_READ },
    imageId: 5310027,
    owner: 9124,
    nsfwLevel: 1,
    viewer: SFW_ONLY,
    canViewNsfw: true,
    music: false,
    blockedBy: null,
    meta: { prompt: 'paper cranes', steps: 18 },
    generationProcess: 'img2img',
    type: 'image',
    hideMeta: false,
    cache: notFound(5310027),
    faces: null,
    tools: [],
    techniques: [],
  },
  // ---- a rating outside the domain cap (FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED on) ----
  {
    // Another user's image rated X on the green domain (SFW cap), a session: viewerCanSeeImageMedia asks
    // managesPostCollection (not a manager), so the meta loses its media references
    // (withoutMediaReferences): a `URL` key, whole-string links at any depth (one with white space
    // around it, a falsy-string shape key holding one, `data:` and `//` links, inside arrays), objects
    // holding a `url` entry in any case (gone whole, their siblings kept; an upper-case `URL` holding a
    // relative path, which is no bare link, still counts), a `comfy*` key. A plain
    // `workflow` name stays; array-index keys stay first in a rebuilt object. Recorded source images are
    // never asked about: they are answered as remixOfIds (deduped, the image itself dropped).
    name: 'capped-session-stripped',
    imageId: 5310031,
    owner: 9131,
    nsfwLevel: 8,
    viewer: MATURE,
    canViewNsfw: false,
    music: false,
    blockedBy: [9139],
    manager: false,
    meta: {
      prompt: 'a lantern festival, ink wash',
      negativePrompt: 'https://neg.example/not-a-prompt.png',
      steps: 30,
      cfgScale: 5,
      sampler: 'Euler a',
      seed: 7,
      workflow: 'img2img:edit',
      URL: 'https://src.example/upload.png',
      image: '  https://src.example/a.png ',
      images: [
        { url: 'https://src.example/1.png', type: 'image' },
        { type: 'mask', strength: 0.4 },
        'data:image/png;base64,iVBOR',
        'kept text',
      ],
      params: {
        denoise: 0.6,
        init: { URL: 'uploads/init.png', w: 512 },
        mask: { Url: '//cdn.example/m.png' },
        refs: ['https://r.example/1', 'note'],
        10: 'ten',
        2: 'two',
      },
      comfyui_graph: { nodes: [] },
      extra: { remixOfId: 5310990, sourceImageIds: [5310991, 5310031, 5310991, 5310992] },
      hashes: { model: 'abc123' },
      resources: [{ type: 'lora', name: 'ink', weight: 0.7 }],
    },
    generationProcess: 'img2img',
    type: 'image',
    hideMeta: false,
    cache: entry(5310031, [res(5310031, 61071, 51071, 'Ink Wash', 'LORA', 'v1', { strength: 70 })]),
    faces: [],
    tools: [],
    techniques: [],
  },
  {
    // The same rule for a collection manager of the post: managesPostCollection says yes, so the media
    // stays: the links, the image objects, the `comfy` graph and a `workflow` that is JSON text.
    name: 'capped-session-manager',
    imageId: 5310032,
    owner: 9132,
    nsfwLevel: 16,
    viewer: MATURE,
    canViewNsfw: false,
    music: false,
    blockedBy: [],
    manager: true,
    meta: {
      prompt: 'a contest entry',
      steps: 20,
      workflow: '{"nodes": [{"id": 1}]}',
      url: 'https://src.example/kept.png',
      images: [{ url: 'https://src.example/2.png', type: 'image' }],
      comfy: {
        prompt: { 4: { class_type: 'LoadImage', inputs: { image: 'https://src.example/3.png' } } },
      },
    },
    generationProcess: 'img2img',
    type: 'image',
    hideMeta: false,
    cache: notFound(5310032),
    faces: null,
    tools: [],
    techniques: [],
  },
  {
    // A capped image with no post: there is no collection to manage, so nothing is asked and the media
    // references go. A nested `Workflow` that is JSON text goes, a `workflows` key stays.
    name: 'capped-session-no-post',
    imageId: 5310033,
    owner: 9133,
    nsfwLevel: 4,
    postId: null,
    viewer: SFW_ONLY,
    canViewNsfw: false,
    music: false,
    blockedBy: [],
    meta: {
      prompt: 'a quiet lake',
      sourceImage: 'https://src.example/lake.png',
      pipeline: { Workflow: '  [{"id": 2}]', workflows: { count: 1 }, strength: 0.3 },
    },
    generationProcess: null,
    type: 'image',
    hideMeta: false,
    cache: notFound(5310033),
    faces: null,
    tools: [],
    techniques: [],
  },
  {
    // A full-scope personal key reads as the session: a stranger's capped image asks
    // managesPostCollection too (not a manager), and the media references go.
    name: 'key-full-capped-stripped',
    credential: { kind: 'full' },
    imageId: 5310034,
    owner: 9134,
    nsfwLevel: 8,
    viewer: MATURE,
    canViewNsfw: false,
    music: false,
    blockedBy: [9135],
    manager: false,
    meta: { prompt: 'harbour lights', steps: 18, url: 'https://src.example/h.png', strength: 0.5 },
    generationProcess: 'img2img',
    type: 'image',
    hideMeta: false,
    cache: notFound(5310034),
    faces: null,
    tools: [],
    techniques: [],
  },
  {
    // A scoped key on its own image rated X under the green cap: no owner's exemption and no collection
    // read (not a session or a full-scope key), so the media references go. ComfyUI meta loses its graph
    // but keeps the `comfy` process (isComfy is read before the strip); its controlNets are all links, so
    // the list is emptied and dropped and the process has no ' + ControlNet'. A `workflow` that is JSON
    // text goes.
    name: 'key-scoped-own-capped-comfy',
    credential: { kind: 'scoped', scope: SCOPE_MEDIA_READ },
    imageId: 5310035,
    owner: VIEWER,
    nsfwLevel: 8,
    viewer: MATURE,
    canViewNsfw: false,
    music: false,
    blockedBy: null,
    meta: {
      prompt: 'my own capped comfy render',
      steps: 25,
      controlNets: ['https://cn.example/depth.png', '//cn.example/canny.png'],
      workflow: '[{"id": 9}]',
      comfy: JSON.stringify({
        prompt: { 1: { class_type: 'LoadImage', inputs: { image: 'x.png' } } },
      }),
    },
    generationProcess: 'txt2img',
    type: 'image',
    hideMeta: false,
    cache: notFound(5310035),
    faces: null,
    tools: [],
    techniques: [],
  },
  {
    // Not visible (the statement returns no row): NOT_FOUND, nothing else read.
    name: 'not-visible',
    imageId: 5310007,
    owner: null,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: [],
    error: 'NOT_FOUND',
  },
  {
    // The image's owner blocked the viewer: NOT_FOUND after the visibility statement.
    name: 'owner-blocked',
    imageId: 5310008,
    owner: 9109,
    nsfwLevel: 1,
    viewer: MATURE,
    canViewNsfw: true,
    music: false,
    blockedBy: [9110, 9109],
    error: 'NOT_FOUND',
  },
];

// The visibility row's postId: every fixture's image sits in post 5319000 unless it names another (null:
// no post).
const postIdOf = (spec) => (spec.postId === undefined ? 5319000 : spec.postId);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

for (const spec of fixtures) {
  const redis = {};
  if (spec.cache)
    redis[`${KEY}:${spec.imageId}`] = { value: spec.cache, packed: packMarked(spec.cache) };
  const hiddenPrefs = { key: `packed:user:${VIEWER}:hidden-prefs`, fields: {} };
  if (spec.blockedBy)
    hiddenPrefs.fields[BLOCKED_BY_FIELD] = packMarked(
      spec.blockedBy.map((id) => ({ id, username: `user${id}` }))
    );

  // ownerOrModeratorViewer(ctx): the user on a session or a full-scope personal key, no one otherwise.
  const ownerView = !spec.credential || spec.credential.kind === 'full';
  if (!ownerView && spec.blockedBy)
    throw new Error(`${spec.name}: no owner block check runs without the owner's view`);
  const vis = ownerView
    ? visibilityStatement(spec.imageId, VIEWER, spec.music)
    : signedOutVisibilityStatement(spec.imageId, spec.music);
  // enforceTokenScope refuses a key without the procedure's requiredScope before the query runs.
  const refused = spec.error === 'FORBIDDEN';
  const statements = refused
    ? []
    : [
        {
          name: 'visibility',
          sql: vis.sql,
          args: vis.args,
          columns: [
            'id',
            'userId',
            'nsfwLevel',
            'postId',
            'ingestion',
            'blockedFor',
            'visibleSignedOut',
          ],
          json: [],
          rows:
            spec.owner == null
              ? []
              : [[spec.imageId, spec.owner, spec.nsfwLevel, postIdOf(spec), 'Scanned', null, null]],
        },
      ];
  let value;
  if (!spec.error) {
    if (ownerView && spec.owner !== VIEWER && spec.blockedBy?.includes(spec.owner))
      throw new Error(`${spec.name}: the owner blocked the viewer`);
    // viewerCanSeeImageMedia: the owner on a session or a full-scope key, or a rating within the cap
    // (canViewImageMedia); else, for a session or a full-scope key and an image in a post,
    // managesPostCollection.
    let showMedia = true;
    if (
      !spec.canViewNsfw &&
      (!ownerView || spec.owner !== VIEWER) &&
      (spec.nsfwLevel & SFW_LEVELS) !== spec.nsfwLevel
    ) {
      showMedia = false;
      if (ownerView && postIdOf(spec)) {
        if (typeof spec.manager !== 'boolean')
          throw new Error(
            `${spec.name}: a capped image asked about its managers needs \`manager\``
          );
        const st = managerStatement(postIdOf(spec), spec.owner, VIEWER);
        statements.push({
          name: 'collection-manager',
          sql: st.sql,
          args: st.args,
          columns: ['managed'],
          json: [],
          rows: [[spec.manager]],
        });
        showMedia = spec.manager;
      } else if (spec.manager !== undefined) {
        throw new Error(`${spec.name}: \`manager\` set where nobody is asked`);
      }
    } else if (spec.manager !== undefined) {
      throw new Error(`${spec.name}: \`manager\` set on an image within the cap`);
    }
    spec.metaText = spec.meta == null ? null : jsonbText(spec.meta);
    const fields = fieldsStatement(spec.imageId);
    statements.push({
      name: 'fields',
      sql: fields.sql,
      args: fields.args,
      columns: FIELDS_COLUMNS,
      json: ['meta', 'tools', 'techniques'],
      rows: [
        [
          spec.hideMeta,
          spec.generationProcess,
          spec.metaText,
          spec.type,
          JSON.stringify(spec.tools),
          JSON.stringify(spec.techniques),
        ],
      ],
    });
    let resources;
    if (spec.cache) {
      if (spec.lookup) throw new Error(`${spec.name}: a cached entry and lookup rows`);
      resources = spec.cache.notFound ? [] : spec.cache.resources;
    } else {
      // A miss: the lookup's rows are the resources, in row order.
      if (!spec.lookup) throw new Error(`${spec.name}: a miss without lookup rows`);
      const st = resourcesStatement(spec.imageId);
      statements.push({
        name: 'resources',
        sql: st.sql,
        args: st.args,
        columns: RESOURCES_COLUMNS,
        json: [],
        rows: spec.lookup.map((r) => RESOURCES_COLUMNS.map((c) => r[c])),
      });
      resources = spec.lookup;
    }
    if (resources.length) {
      if (!spec.faces) throw new Error(`${spec.name}: resources without face rows`);
      const ids = [...new Set(resources.map((r) => r.modelId))];
      const faces = facesStatement(ids);
      statements.push({
        name: 'faces',
        sql: faces.sql,
        args: faces.args,
        columns: FACES_COLUMNS,
        json: ['meta'],
        rows: spec.faces.map((f) => [
          f.id,
          f.name,
          f.type,
          f.nsfw,
          f.nsfwLevel,
          f.sfwName,
          f.sfwCoverImageId,
          f.meta == null ? null : jsonbText(f.meta),
        ]),
      });
      // The fixtures' hosts have no board color, so the .com site; the level is the session's.
      const level = !spec.canViewNsfw
        ? SFW_LEVELS
        : spec.viewer.showNsfw && spec.viewer.browsingLevel
        ? spec.viewer.browsingLevel
        : 1;
      const showSfwFace = !!level && (level & NSFW_LEVELS) === 0;
      resources = servedResources(resources, spec.faces, false, showSfwFace);
    } else if (spec.faces) {
      throw new Error(`${spec.name}: face rows without resources`);
    }
    value = answer(spec.imageId, spec, resources, showMedia);
  }
  const input = { id: spec.imageId, authed: true };
  const fixture = {
    name: spec.name,
    now: NOW,
    viewer: { id: VIEWER, ...spec.viewer },
    credential: credentialOf(spec.credential),
    host: spec.canViewNsfw ? 'blue.example' : 'green.example',
    canViewNsfw: spec.canViewNsfw,
    music: spec.music,
    request: { input: JSON.stringify({ json: input }) },
    redis: { packed: redis, hiddenPrefs },
    blockedBy: spec.blockedBy,
    statements,
    expect: spec.error
      ? spec.error === 'FORBIDDEN'
        ? // enforceTokenScope's FORBIDDEN as the app writes it for one unbatched GET (superjson, errorFormatter's
          // shape; production carries no `stack`). The Node golden test renders the real procedure's response
          // through tRPC's HTTP handler and requires these bytes.
          {
            error: spec.error,
            errorBody: JSON.stringify({
              error: {
                json: {
                  message: 'Your API key does not have the required scope for this action',
                  code: -32003,
                  data: { code: 'FORBIDDEN', httpStatus: 403, path: 'image.getGenerationData' },
                },
              },
            }),
          }
        : { error: spec.error }
      : {
          superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
          devalueBody: devalueBody(value),
        },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
console.log(`wrote ${fixtures.length} fixtures to ${OUT}`);
