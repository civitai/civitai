// Writes the golden fixtures in v1-models/ (GET /api/v1/models and /api/v1/models/[id]).
//
//   node apps/feed-go/testdata/golden/gen-v1-models.mjs
//
// Each fixture is one request and the synthetic world it reads (`world`: the model statement's
// rows, every cache value, every replica row), plus `redis`, the same cache values packed with
// msgpackr's `pack` under their real keys for the Go harness. Everything is SYNTHETIC: invented ids,
// usernames, `*.example.test` hosts, `00000000-0000-4000-8000-…` keys.
//
// The EXPECTED answer is not written here. It is the REAL Node handler's answer over this world:
// src/server/__tests__/feed-go-v1-models.golden.test.ts runs src/pages/api/v1/models/index.ts and
// [id].ts (with getModelsRaw, getModelsWithVersions, the shapers, the file naming, the edge URLs —
// everything but I/O) and requires `expect.body` (the bytes `res.json` writes) and `expect.sql` (the
// model statement) to equal what that code produces; on a mismatch it prints the actual answer.
// This script keeps an existing fixture's `expect` when it rewrites the file. Both Node handlers are
// deleted now (DESIGN.md §20.6, §20.7), and that test with them: a new fixture has no Node answer to
// take, so the existing ones are a frozen record.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packMarked } from './pack.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'v1-models');

const NOW = '2026-06-15T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const CACHED_AT = { $date: '2026-06-15T11:55:00.000Z' };
// Past a day-TTL cache's day at NOW: a stale entry.
const STALE_AT = { $date: '2026-06-13T12:00:00.000Z' };
const date = (iso) => ({ $date: iso });
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CONFIG = {
  imageLocation: 'https://image.example.test/golden',
  baseUrl: 'https://site.example.test',
  coverageNext: false,
  baseModelFeedMetrics: false,
  regionRestricted: false,
  // SERVER_DOMAIN_RED and its aliases, as the Node golden test sets them (isRedCapableHost).
  serverDomainRed: 'red.example.test',
  serverDomainRedAliases: ' Mirror.Red.Example.Test ,',
};
const RED_HOST = 'Mirror.Red.Example.Test';

// Default browsing-settings addons as the system redis holds them (getBrowsingSettingAddons).
const ADDONS = [
  { type: 'none', nsfwLevels: [8, 16], disablePoi: false },
  { type: 'some', nsfwLevels: [4, 8, 16], disableMinor: true, disablePoi: true },
];

// --- building blocks ---------------------------------------------------------------------------

function modelRow(id, o = {}) {
  return {
    id,
    name: `Model ${id}`,
    sfwName: null,
    coverImageId: null,
    sfwCoverImageId: null,
    description: `<p>About model ${id}</p>`,
    sfwDescription: null,
    allowNoCredit: true,
    allowCommercialUse: ['Image', 'RentCivit'],
    allowDerivatives: true,
    allowDifferentLicense: false,
    type: 'LORA',
    minor: false,
    sfwOnly: false,
    poi: false,
    nsfw: false,
    nsfwLevel: 1,
    // The model's own level (`m."nsfwLevel"`); nsfwLevel is the metric copy.
    modelNsfwLevel: o.modelNsfwLevel ?? o.nsfwLevel ?? 1,
    status: 'Published',
    createdAt: date('2026-05-01T08:00:00.000Z'),
    lastVersionAt: date('2026-06-01T10:00:00.500Z'),
    publishedAt: date('2026-05-02T08:00:00.000Z'),
    locked: false,
    meta: {},
    mode: null,
    availability: 'Public',
    rank: {
      downloadCount: 10,
      thumbsUpCount: 5,
      thumbsDownCount: 0,
      commentCount: 1,
      collectedCount: 2,
      tippedAmountCount: 0,
    },
    userId: 1001,
    cursorId: `5|10|${id}`,
    ...o,
  };
}

function version(id, o = {}) {
  return {
    id,
    index: 0,
    name: `v${id}`,
    earlyAccessTimeFrame: 0,
    baseModel: 'SDXL 1.0',
    baseModelType: 'Standard',
    createdAt: date('2026-05-03T09:00:00.000Z'),
    trainingStatus: null,
    publishedAt: date('2026-05-04T09:00:00.000Z'),
    status: 'Published',
    flags: 0,
    availability: 'Public',
    nsfwLevel: 1,
    description: `<p>Version ${id}</p>`,
    trainedWords: [],
    vaeId: null,
    covered: false,
    coveredNext: false,
    ...o,
  };
}

function file(id, versionId, o = {}) {
  const { metadata, hashes, ...rest } = o;
  return {
    id,
    url: `https://storage.example.test/models/${id}.safetensors`,
    sizeKB: 12345.6789,
    name: `file_${id}.safetensors`,
    overrideName: null,
    type: 'Model',
    visibility: 'Public',
    pickleScanResult: 'Success',
    pickleScanMessage: 'No Pickle imports',
    virusScanResult: 'Success',
    virusScanMessage: null,
    scannedAt: date('2026-05-04T09:30:00.000Z'),
    modelVersionId: versionId,
    hashes: hashes ?? [
      { type: 'AutoV2', hash: `A${id}` },
      { type: 'SHA256', hash: `ABCDEF${id}` },
    ],
    ...rest,
    metadata: metadata ?? { format: 'SafeTensor', size: 'pruned', fp: 'fp16' },
  };
}

function image(id, versionId, o = {}) {
  return {
    id,
    userId: 1001,
    name: `${uuid(id)}.jpeg`,
    url: uuid(id),
    nsfwLevel: 1,
    width: 832,
    height: 1216,
    hash: `UHASH${id}`,
    type: 'image',
    metadata: { width: 832, height: 1216, hash: `UHASH${id}` },
    onSite: false,
    hasMeta: true,
    hasPositivePrompt: true,
    remixOfId: null,
    poi: false,
    minor: false,
    availability: 'Public',
    modelVersionId: versionId,
    ...o,
  };
}

const USERS = {
  1001: { id: 1001, username: 'artist_one', deletedAt: null, image: uuid(901) },
  1002: { id: 1002, username: 'artist_two', deletedAt: null, image: null },
};
const PICTURES = {
  1001: {
    id: 8901,
    name: null,
    url: uuid(8901),
    nsfwLevel: 1,
    hash: 'UPROFILE8901',
    userId: 1001,
    ingestion: 'Scanned',
    type: 'image',
    width: 512,
    height: 512,
    metadata: { width: 512, height: 512 },
  },
  // No servable profile picture: the cache holds the notFound marker.
  1002: 'notFound',
};

function baseWorld() {
  return {
    models: [],
    modelData: {},
    modelTags: {},
    tags: {
      11: { id: 11, name: 'character', nsfwLevel: 1, type: 'UserGenerated' },
      12: { id: 12, name: 'style', nsfwLevel: 1, type: 'Label' },
      13: { id: 13, name: 'excluded thing', nsfwLevel: 1, type: 'UserGenerated' },
    },
    users: { ...USERS },
    profilePictures: { ...PICTURES },
    paidAccessGates: [],
    paidAccess: {},
    images: {},
    imageTags: {},
    files: {},
    metricPrivacy: {},
    membership: {},
    gallerySettings: {},
    addons: ADDONS,
    stats: { vaeLinked: [], modelMetrics: [], versionMetrics: [], versionMeta: [] },
    vaeFiles: [],
    usernames: {},
    // The replica's Tag rows by name (the list's `tag` filter) and the blocked browsing tags.
    tagIdsByName: {},
    blockedTags: [],
    // trainingDataListing's rows: one per Training Data file of a candidate version, as its
    // statement returns them (`restricted` is what the statement computes; the reasons behind it are
    // pinned on Postgres by feed-go-training-data-listing.parity.test.ts).
    trainingData: [],
    responseCache: {},
  };
}

/** A Training Data file and its listing row (clean, rated PG, scanned) with the row's edits. */
function dataset(w, id, versionId, { file: fo = {}, row = {} } = {}) {
  w.trainingData.push({
    id,
    modelVersionId: versionId,
    virusScanResult: 'Success',
    pickleScanResult: 'Success',
    nsfwLevel: 1,
    fullyRated: true,
    restricted: false,
    ...row,
  });
  return file(id, versionId, {
    type: 'Training Data',
    name: `dataset_${id}.zip`,
    sizeKB: 2048,
    metadata: {
      nsfwLevel: row.nsfwLevel ?? 1,
      fullyRated: true,
      datasetArchive: { status: 'archived' },
    },
    ...fo,
  });
}

/** Adds a model: its row, data record, tags, files, images, metrics and version metrics. */
function addModel(w, row, versions, { tagIds = [11, 12], files = {}, images = {}, metrics } = {}) {
  w.models.push(row);
  w.modelData[row.id] = { modelId: row.id, hashes: [`H${row.id}`], tags: [], versions };
  w.modelTags[row.id] = tagIds.length ? { modelId: row.id, tagIds } : 'notFound';
  for (const v of versions) {
    w.files[v.id] = files[v.id] ? { modelVersionId: v.id, files: files[v.id] } : 'notFound';
    w.images[v.id] = images[v.id] ? { modelVersionId: v.id, images: images[v.id] } : 'notFound';
    w.paidAccess[v.id] ??= 'notFound';
    w.stats.versionMetrics.push({
      modelVersionId: v.id,
      downloadCount: 100 + (v.id % 7),
      thumbsUpCount: 20 + (v.id % 5),
      thumbsDownCount: 1,
    });
    w.stats.versionMeta.push({ id: v.id, meta: {} });
    for (const img of images[v.id] ?? []) w.imageTags[img.id] ??= { imageId: img.id, tags: [] };
  }
  w.stats.modelMetrics.push(
    metrics ?? {
      modelId: row.id,
      downloadCount: 1000 + (row.id % 11),
      thumbsUpCount: 300 + (row.id % 13),
      thumbsDownCount: 3,
      commentCount: 12,
      tippedAmountCount: 40,
    }
  );
  w.metricPrivacy[row.userId] ??= {
    hideModelBuzz: false,
    hideModelDownloads: false,
    hideModelGenerations: false,
  };
}

// --- fixtures ----------------------------------------------------------------------------------

const fixtures = [];
const fx = (name, request, world, extra = {}) =>
  fixtures.push({
    name,
    now: NOW,
    config: { ...CONFIG, ...(extra.config ?? {}) },
    request,
    world,
    expect: extra.expect,
  });
const detail = (id, headers = {}) => ({
  path: `/api/v1/models/${id}`,
  query: '',
  headers: { host: 'site.example.test', 'cf-ipcountry': 'US', ...headers },
});
const list = (query, headers = {}) => ({
  path: '/api/v1/models',
  query,
  headers: { host: 'site.example.test', 'cf-ipcountry': 'US', ...headers },
});

// 1. One model, all levels: two versions (the draft is left out), the primary file elected by the
// default preference, a config file with its own discriminators, a gated version, a creator avatar.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5001, { type: 'Checkpoint', nsfwLevel: 31, nsfw: true, cursorId: '330|1001|5001' }),
    [
      version(6001, { trainedWords: ['golden token'], covered: true }),
      version(6002, { index: 1, status: 'Draft' }),
      version(6003, { index: 2, baseModel: 'Pony', nsfwLevel: 4 }),
    ],
    {
      files: {
        6001: [
          file(7001, 6001, {
            name: 'model.safetensors',
            metadata: { format: 'SafeTensor', size: 'full', fp: 'fp32' },
          }),
          file(7002, 6001, { name: 'golden_pruned.safetensors' }),
          file(7003, 6001, { type: 'Config', name: 'config.yaml', metadata: { format: 'Other' } }),
          file(7004, 6001, { visibility: 'Private', name: 'secret.bin' }),
          file(7006, 6001, { name: 'model.safetensors' }),
        ],
        6003: [file(7005, 6003, { name: 'pony_v3.safetensors' })],
      },
      images: {
        6001: [
          image(8001, 6001),
          image(8002, 6001, { nsfwLevel: 4, type: 'video', url: `${uuid(8002)}.mp4` }),
        ],
        6003: [image(8003, 6003, { nsfwLevel: 8 })],
      },
    }
  );
  w.paidAccess[6003] = {
    entityId: 6003,
    ownerId: 1001,
    endsAtMs: NOW_MS + 86_400_000,
    timeframeDays: 7,
    terms: {},
    sales: [],
  };
  w.paidAccessGates = [5001];
  fx('detail-all-levels', detail(5001), w);
}

// 2. A restricted region: SFW level, the model's .com face (name, description, every version's
// description blanked), images and the creator avatar held to PG/PG-13.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5002, {
      nsfwLevel: 7,
      sfwName: 'Safe Golden Model',
      sfwDescription: '<p>Safe words</p>',
      sfwCoverImageId: 8011,
      coverImageId: 8012,
      cursorId: '1|2|5002',
    }),
    [version(6011, { nsfwLevel: 7 })],
    {
      files: { 6011: [file(7011, 6011)] },
      images: { 6011: [image(8011, 6011, { nsfwLevel: 2 }), image(8012, 6011, { nsfwLevel: 4 })] },
    }
  );
  w.profilePictures[1001] = { ...PICTURES[1001], nsfwLevel: 4 };
  fx('detail-restricted-sfw-face', detail(5002, { 'cf-ipcountry': 'GB' }), w, {
    config: { regionRestricted: true },
  });
}

// 2b. The metric copy of the level and the model's own differ: the metric row is mature only, the
// model has a safe level. The face follows the model's own level (the .com face, hasSfwFace true)
// while the response's nsfwLevel keeps the metric value.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5003, {
      nsfw: true,
      nsfwLevel: 28,
      modelNsfwLevel: 31,
      sfwName: 'Safe Face Model',
      sfwDescription: '<p>Safe face</p>',
      sfwCoverImageId: 8021,
      coverImageId: 8022,
      cursorId: '1|2|5003',
    }),
    [version(6021, { nsfwLevel: 31 })],
    {
      files: { 6021: [file(7021, 6021)] },
      images: { 6021: [image(8021, 6021, { nsfwLevel: 1 }), image(8022, 6021, { nsfwLevel: 4 })] },
    }
  );
  fx('list-face-reads-model-level', list('limit=5', { 'cf-ipcountry': 'GB' }), w, {
    config: { regionRestricted: true },
  });
}

// 3. A linked VAE (a file of another version: unpinned, discriminator URL), an owner who hides
// downloads (on the model) and tips (by default) with a valid membership.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5003, {
      userId: 1002,
      meta: { metricVisibility: { downloads: 'hide' } },
      cursorId: '1|1|5003',
    }),
    [version(6021, { vaeId: 6999 })],
    { files: { 6021: [file(7021, 6021)] }, images: { 6021: [image(8021, 6021, { userId: 1002 })] } }
  );
  w.stats.vaeLinked = [
    {
      sourceId: 6021,
      resourceId: 6999,
      settings: { isLinkedComponent: true, componentType: 'VAE', fileId: 7999 },
    },
  ];
  w.vaeFiles = [
    {
      id: 7999,
      url: 'https://storage.example.test/models/7999.safetensors',
      sizeKB: 320000,
      name: 'golden_vae.safetensors',
      overrideName: null,
      type: 'Model',
      visibility: 'Public',
      metadata: { format: 'SafeTensor', size: 'full', fp: 'fp16' },
      pickleScanResult: 'Success',
      pickleScanMessage: null,
      virusScanResult: 'Success',
      virusScanMessage: null,
      scannedAt: date('2026-04-01T00:00:00.000Z'),
      modelVersionId: 6999,
      hashes: [{ type: 'SHA256', hash: 'VAE7999' }],
    },
  ];
  w.metricPrivacy[1002] = {
    hideModelBuzz: true,
    hideModelDownloads: false,
    hideModelGenerations: false,
  };
  w.membership[1002] = true;
  fx('detail-vae-hidden-metrics', detail(5003), w);
}

// 4. (Removed: the origin-cache fixture. The Go service no longer reads that cache; DESIGN.md §20.7.)

// 5. A minor model: its showcase held to its gallery level; a taken-down model in the list form is
// separate (7).
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5005, { minor: true, nsfwLevel: 3, cursorId: '1|1|5005' }),
    [version(6041, { nsfwLevel: 3 })],
    {
      files: { 6041: [file(7041, 6041)] },
      images: { 6041: [image(8041, 6041, { nsfwLevel: 1 }), image(8042, 6041, { nsfwLevel: 2 })] },
    }
  );
  w.gallerySettings[5005] = JSON.stringify({
    hiddenTags: [],
    hiddenUsers: [],
    hiddenImages: {},
    level: 1,
    pinnedPosts: {},
    creatorHiddenUserIds: [],
    sfwHeld: true,
  });
  fx('detail-minor-held-showcase', detail(5005), w);
}

// 6. Training Data files on `[id]`: each refusal of trainingDataListing's predicate in one version
// (the statement's restriction, NULL included; a scan not yet a Success; a mature or partly rated
// dataset off a red-capable host), a listed one (no metadata, its download pinned by fileId), a
// level the predicate reads as no number, a Private dataset (never listed), and a dataset the
// statement returns no row for (listed, as Node lists it). On a red-capable host the rating no
// longer refuses.
function trainingDataDetailWorld() {
  const w = baseWorld();
  const v = 6051;
  addModel(w, modelRow(5006, { type: 'Checkpoint' }), [version(v)], {
    files: {
      [v]: [
        file(7051, v),
        dataset(w, 7052, v),
        dataset(w, 7053, v, { row: { restricted: true } }),
        dataset(w, 7054, v, { row: { nsfwLevel: 4 } }),
        dataset(w, 7055, v, { row: { fullyRated: false } }),
        dataset(w, 7056, v, { row: { virusScanResult: 'Pending' } }),
        dataset(w, 7057, v, { row: { restricted: null } }),
        dataset(w, 7058, v, { file: { visibility: 'Private' } }),
        dataset(w, 7059, v, { row: { nsfwLevel: '4' } }),
        file(7060, v, { type: 'Training Data', name: 'norow.zip', metadata: {} }),
      ],
    },
  });
  return w;
}
fx('detail-training-data', detail(5006), trainingDataDetailWorld());
fx('detail-training-data-red-host', detail(5006, { host: RED_HOST }), trainingDataDetailWorld());

// 6b. Every Public file of the version refused: `files: []` (the listing runs after removeEmpty).
{
  const w = baseWorld();
  const v = 6061;
  addModel(w, modelRow(5016, { type: 'Checkpoint' }), [version(v)], {
    files: {
      [v]: [
        file(7061, v, { visibility: 'Private' }),
        dataset(w, 7062, v, { row: { restricted: true } }),
      ],
    },
  });
  fx('detail-training-data-all-refused', detail(5016), w);
}

// 6c. (Removed: the two cached-body fixtures, for the same reason as 4.)

// 6c'. Not found: Node answers `res.status(404).json({ error })` (expect.status). With no row from
// the model statement feed-go may answer that 404 itself (FEED_GO_V1_MODELS_ANSWER_NOT_FOUND); with
// a row getModelsWithVersions then drops (here: no Published version), the same 404 is Node's, but
// the decision rests on the model-data cache, and feed-go hands it back.
fx('detail-not-found', detail(5099), baseWorld());
{
  const w = baseWorld();
  addModel(w, modelRow(5098, { cursorId: '1|1|5098' }), [version(6098, { status: 'Draft' })], {
    files: { 6098: [file(7098, 6098)] },
  });
  fx('detail-not-found-no-published-version', detail(5098), w);
}

// 6d. The listing's read fails: Node leaves every Training Data file out; whether Node's own read
// failed is unknown to feed-go, so it falls back rather than answer.
{
  const w = trainingDataDetailWorld();
  w.trainingDataError = true;
  fx('fallback-detail-training-data-unread', detail(5006), w, {
    expect: { fallback: 'v1-models-training-data-unread' },
  });
}

// 7. The default list (PG, Highest Rated): a lookahead row (nextCursor, nextPage), a Private version
// left out, a mature version on a restricted base model left out, a taken-down model's images.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5101, { cursorId: '320|1009|5101' }),
    [
      version(6101),
      version(6102, { index: 1, availability: 'Private' }),
      version(6103, { index: 2, baseModel: 'SD 3.5', nsfwLevel: 4 }),
    ],
    {
      files: { 6101: [file(7101, 6101)], 6102: [file(7102, 6102)], 6103: [file(7103, 6103)] },
      images: { 6101: [image(8101, 6101), image(8102, 6101, { nsfwLevel: 2 })] },
    }
  );
  addModel(
    w,
    modelRow(5102, { mode: 'TakenDown', userId: 1002, cursorId: '310|1004|5102' }),
    [version(6111)],
    {
      files: { 6111: [file(7111, 6111, { name: 'Taken Model.safetensors' })] },
      images: { 6111: [image(8111, 6111)] },
    }
  );
  addModel(w, modelRow(5103, { cursorId: '300|999|5103' }), [version(6121)], {
    files: { 6121: [file(7121, 6121)] },
  });
  fx('list-defaults-lookahead', list('limit=2&foo=bar'), w);
}

// 8. Newest, every level (nsfw=true: images pass through), two types, a date cursor (split into
// the tuple and equality branches).
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5201, {
      type: 'LoCon',
      nsfwLevel: 28,
      nsfw: true,
      cursorId: '2026-06-01 10:00:00.5|5201',
    }),
    [version(6201, { nsfwLevel: 28, covered: true, coveredNext: true })],
    {
      files: { 6201: [file(7201, 6201, { name: 'lowres.safetensors' })] },
      images: {
        6201: [image(8201, 6201, { nsfwLevel: 16 }), image(8202, 6201, { nsfwLevel: 32 })],
      },
    }
  );
  fx(
    'list-newest-nsfw-date-cursor',
    list(
      'types=LORA&types=LoCon&sort=Newest&nsfw=true&limit=1&cursor=2026-06-02%2009%3A00%3A00.250%7C5300'
    ),
    w
  );
}

// 9. Oldest over a month (the period bound), its cursor the OR-chain (an ASC head is not split);
// archived models included, one archived (no files, no download URL).
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5301, { mode: 'Archived', cursorId: '2026-06-10 00:00:00|5301' }),
    [version(6301)],
    {
      files: { 6301: [file(7301, 6301)] },
      images: { 6301: [image(8301, 6301)] },
    }
  );
  fx(
    'list-oldest-month-archived-cursor',
    list('sort=Oldest&period=Month&archived=true&cursor=2026-06-05%2000%3A00%3A00%7C5250'),
    w
  );
}

// 10. A username (slugified, resolved on the replica), paging metadata, primary file only.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5401, { type: 'Checkpoint', userId: 1002, cursorId: '1|1|5401' }),
    [version(6401), version(6402, { index: 1, availability: 'EarlyAccess' })],
    {
      files: {
        6401: [
          file(7401, 6401, {
            name: 'model.safetensors',
            metadata: { format: 'SafeTensor', size: 'full', fp: 'fp16' },
          }),
          file(7402, 6401, {
            name: 'model.safetensors',
            metadata: { format: 'SafeTensor', size: 'pruned', fp: 'fp16' },
          }),
        ],
        6402: [file(7403, 6402)],
      },
    }
  );
  w.usernames.artist_two = 1002;
  fx(
    'list-username-paging-primary-only',
    list('username=Artist%20Two&page=2&limit=5&primaryFileOnly=true'),
    w
  );
}

// 11. Base models with the per-base-model metrics (the aggregate path), Most Downloaded.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5501, { type: 'Checkpoint', cursorId: '900|10|5501' }),
    [
      version(6501, { baseModel: 'Pony' }),
      version(6502, { index: 1, baseModel: 'Illustrious' }),
      version(6503, { index: 2, baseModel: 'SDXL 1.0' }),
    ],
    {
      files: {
        6501: [file(7501, 6501, { name: 'model.safetensors' })],
        6502: [file(7502, 6502)],
        6503: [
          file(7503, 6503, {
            type: 'Pruned Model',
            metadata: { format: 'SafeTensor', size: 'pruned', fp: 'bf16' },
          }),
        ],
      },
    }
  );
  fx(
    'list-base-models-metrics',
    list('baseModels=SDXL%201.0&baseModels=Pony&sort=Most%20Downloaded&types=Checkpoint'),
    w,
    {
      config: { baseModelFeedMetrics: true },
    }
  );
}

// 12. The addons at PG exclude a tag: the statement's NOT EXISTS, a model carrying it dropped, a
// showcase image carrying it filtered out.
{
  const w = baseWorld();
  w.addons = [{ type: 'some', nsfwLevels: [1], excludedTagIds: [13], disablePoi: true }];
  addModel(w, modelRow(5601, { cursorId: '1|1|5601' }), [version(6601)], {
    files: { 6601: [file(7601, 6601)] },
    images: { 6601: [image(8601, 6601), image(8602, 6601), image(8603, 6601, { poi: true })] },
  });
  w.imageTags[8602] = { imageId: 8602, tags: [13] };
  addModel(w, modelRow(5602, { cursorId: '1|1|5602' }), [version(6611)], {
    tagIds: [13],
    files: { 6611: [file(7611, 6611)] },
  });
  fx('list-addon-excluded-tags', list('limit=10'), w);
}

// 13. An empty `query` is falsy: the database path (no Meilisearch), alone, with other params (the
// lookahead's nextPage leaves the empty value out: QS.stringify's skipEmptyString), and with `page`
// (no 400: `query && page` is false).
{
  const w = baseWorld();
  addModel(w, modelRow(5701, { cursorId: '1|1|5701' }), [version(6701)], {
    files: { 6701: [file(7701, 6701)] },
    images: { 6701: [image(8701, 6701)] },
  });
  fx('list-query-empty-alone', list('query='), w);
}
{
  const w = baseWorld();
  addModel(w, modelRow(5711, { cursorId: '9|9|5711' }), [version(6711)], {
    files: { 6711: [file(7711, 6711)] },
  });
  addModel(w, modelRow(5712, { cursorId: '8|8|5712' }), [version(6712)], {
    files: { 6712: [file(7712, 6712)] },
  });
  fx('list-query-empty-lookahead', list('limit=1&query=&foo=bar'), w);
}
{
  const w = baseWorld();
  addModel(w, modelRow(5721, { cursorId: '1|1|5721' }), [version(6721)], {
    files: { 6721: [file(7721, 6721)] },
  });
  fx('list-query-empty-paging', list('query=&page=2&limit=5'), w);
}

// 14. `tag`: a name the replica holds adds its EXISTS clause; a name it does not hold adds none; a
// blocked name (matched lowercased) is an empty page with no statement.
{
  const w = baseWorld();
  w.tagIdsByName = { character: 11 };
  addModel(w, modelRow(5801, { cursorId: '1|1|5801' }), [version(6801)], {
    files: { 6801: [file(7801, 6801)] },
  });
  fx('list-tag-filter', list('tag=character&limit=5'), w);
}
{
  const w = baseWorld();
  w.tagIdsByName = { character: 11 };
  addModel(w, modelRow(5811, { cursorId: '1|1|5811' }), [version(6811)], {
    files: { 6811: [file(7811, 6811)] },
  });
  fx('list-tag-unknown', list('tag=nosuch&limit=5'), w);
}
{
  const w = baseWorld();
  w.tagIdsByName = { 'Blocked Thing': 14 };
  w.blockedTags = [{ id: 14, name: 'Blocked Thing' }];
  addModel(w, modelRow(5821, { cursorId: '1|1|5821' }), [version(6821)], {
    files: { 6821: [file(7821, 6821)] },
  });
  fx('list-tag-blocked', list('tag=blocked%20THING&page=2&limit=5'), w);
}
// 14b. `tagname` (FEED_GO_V1_MODELS_SERVE_TAGNAME): modelFeedTagNames' `tagname !== undefined ?
// [tagname] : tag` (src/shared/utils/model-feed-tags.ts), so a present `tagname` replaces `tag`, an
// empty one included (its name is dropped as falsy: no filter at all). Each world is fixture 14's.
for (const [name, query] of [
  ['list-tagname-filter', 'tagname=character&limit=5'],
  ['list-tagname-over-tag', 'tag=nosuch&tagname=character&limit=5'],
  ['list-tagname-empty-over-tag', 'tagname=&tag=character&limit=5'],
]) {
  const w = baseWorld();
  w.tagIdsByName = { character: 11 };
  addModel(w, modelRow(5801, { cursorId: '1|1|5801' }), [version(6801)], {
    files: { 6801: [file(7801, 6801)] },
  });
  fx(name, list(query), w);
}
{
  const w = baseWorld();
  w.tagIdsByName = { character: 11 };
  addModel(w, modelRow(5811, { cursorId: '1|1|5811' }), [version(6811)], {
    files: { 6811: [file(7811, 6811)] },
  });
  fx('list-tagname-unknown', list('tagname=nosuch&limit=5'), w);
}
{
  const w = baseWorld();
  w.tagIdsByName = { 'Blocked Thing': 14 };
  w.blockedTags = [{ id: 14, name: 'Blocked Thing' }];
  addModel(w, modelRow(5821, { cursorId: '1|1|5821' }), [version(6821)], {
    files: { 6821: [file(7821, 6821)] },
  });
  fx('list-tagname-blocked', list('tagname=blocked%20THING&page=2&limit=5'), w);
}

// 15. Training Data files in the list: the listing reads every version listing one (a Private dataset
// and an archived model's included), lists a clean one (no metadata, its download by discriminators),
// and leaves a refused one out; on a red-capable host a mature dataset is listed, a scan that is not
// a Success never is.
function trainingDataListWorld() {
  const w = baseWorld();
  addModel(
    w,
    modelRow(5901, { cursorId: '9|9|5901' }),
    [version(6901), version(6902, { index: 1 })],
    {
      files: {
        6901: [
          file(7901, 6901),
          dataset(w, 7902, 6901),
          dataset(w, 7903, 6901, { row: { restricted: true } }),
          dataset(w, 7904, 6901, { row: { nsfwLevel: 28 } }),
          dataset(w, 7905, 6901, { row: { virusScanResult: 'Danger' } }),
        ],
        6902: [file(7911, 6902), dataset(w, 7912, 6902, { file: { visibility: 'Private' } })],
      },
    }
  );
  addModel(w, modelRow(5902, { mode: 'Archived', cursorId: '8|8|5902' }), [version(6921)], {
    files: { 6921: [file(7921, 6921), dataset(w, 7922, 6921)] },
  });
  return w;
}
fx('list-training-data', list('limit=5&archived=true'), trainingDataListWorld());
fx(
  'list-training-data-red-host',
  list('limit=5&archived=true', { host: RED_HOST }),
  trainingDataListWorld()
);
{
  const w = trainingDataListWorld();
  w.trainingDataError = true;
  fx('fallback-list-training-data-unread', list('limit=5'), w, {
    expect: { fallback: 'v1-models-training-data-unread' },
  });
}

// 16. A text `query`: the search index answers the page's ids (`world.search.hits`, in its order, from
// the request's offset on), then the statement reads those ids. The answer keeps the search's order,
// leaves out a hit the statement did not return and a row the search did not name, and pages by the
// search's offset. A page left short while hits remain is refilled from the next offset.
{
  const w = baseWorld();
  // Statement order (by the sort) is 5951, 5952, 5953; the search's is 5952, 5999 (no row), 5951,
  // then the lookahead 5953, which refills the page 5999 left short.
  w.search = { hits: [5952, 5999, 5951, 5953] };
  addModel(w, modelRow(5951, { cursorId: '9|9|5951' }), [version(6951)], {
    files: { 6951: [file(7951, 6951)] },
  });
  addModel(w, modelRow(5952, { cursorId: '8|8|5952' }), [version(6952)], {
    files: { 6952: [file(7952, 6952)] },
    images: { 6952: [image(8952, 6952)] },
  });
  addModel(w, modelRow(5953, { cursorId: '7|7|5953' }), [version(6953)], {
    files: { 6953: [file(7953, 6953)] },
  });
  fx('list-query-search-order', list('query=golden%20cat&limit=3'), w);
}
{
  // Every option the search takes: the offset (the cursor), a named sort, the types, the base
  // models and the level `nsfw` opens; no lookahead hit, so no cursor.
  const w = baseWorld();
  w.search = { hits: [5961] };
  addModel(w, modelRow(5961, { cursorId: '1|1|5961' }), [version(6961)], {
    files: { 6961: [file(7961, 6961)] },
  });
  fx(
    'list-query-search-options',
    list(
      'query=golden&cursor=4&limit=2&sort=Newest&types=LORA&types=Checkpoint&baseModels=SDXL%201.0&nsfw=true'
    ),
    w
  );
}
{
  // No hit is no result, whatever the statement would return.
  const w = baseWorld();
  w.search = { hits: [] };
  fx('list-query-search-no-hits', list('query=zzzq&limit=5'), w);
}
{
  // A blocked tag empties the page after the search, so each refill round (up to three searches)
  // finds it empty too.
  const w = baseWorld();
  w.search = { hits: [5971, 5972] };
  w.tagIdsByName = { 'Blocked Thing': 14 };
  w.blockedTags = [{ id: 14, name: 'Blocked Thing' }];
  addModel(w, modelRow(5971, { cursorId: '1|1|5971' }), [version(6971)], {
    files: { 6971: [file(7971, 6971)] },
  });
  fx('list-query-search-tag-blocked', list('query=golden&tag=blocked%20THING&limit=1'), w);
}
{
  // A page the statement emptied is refilled from the next hit, not answered empty with a cursor
  // (civitai/civitai#1848): 5981 has no row.
  const w = baseWorld();
  w.search = { hits: [5981, 5982, 5983] };
  addModel(w, modelRow(5982, { cursorId: '1|1|5982' }), [version(6982)], {
    files: { 6982: [file(7982, 6982)] },
  });
  addModel(w, modelRow(5983, { cursorId: '1|1|5983' }), [version(6983)], {
    files: { 6983: [file(7983, 6983)] },
  });
  fx('list-query-search-refill', list('query=golden&limit=1'), w);
}
{
  // The refill stops at three searches: no hit has a row, so the page is empty with the third
  // search's cursor.
  const w = baseWorld();
  w.search = { hits: [5991, 5992, 5993, 5994, 5995] };
  fx('list-query-search-refill-capped', list('query=golden&limit=1'), w);
}
{
  const w = baseWorld();
  w.search = { hits: [5951] };
  fx('fallback-list-query-page', list('query=golden&page=2'), w, {
    expect: { fallback: 'v1-models-query' },
  });
}
{
  const w = baseWorld();
  w.search = { hits: [5951] };
  fx('fallback-list-query-cursor', list('query=golden&cursor=1.5'), w, {
    expect: { fallback: 'v1-models-query' },
  });
}

// Fallbacks before any read. A text query with no search backend (no `world.search`) falls back.
fx('fallback-list-query-blank', list('query=%20&limit=5'), baseWorld(), {
  expect: { fallback: 'v1-models-query' },
});
fx('fallback-list-query-repeated', list('query=&query='), baseWorld(), {
  expect: { fallback: 'v1-models-query' },
});
fx('fallback-list-tag-nonascii', list('tag=caf%C3%A9'), baseWorld(), {
  expect: { fallback: 'v1-models-tag' },
});
fx('fallback-list-query', list('query=golden&limit=5'), baseWorld(), {
  expect: { fallback: 'v1-models-query' },
});
fx('fallback-list-favorites', list('favorites=false'), baseWorld(), {
  expect: { fallback: 'v1-models-authed-only' },
});

// A model-data cache miss on the list (FEED_GO_V1_MODELS_SERVE_DATA_MISS): the record is not in
// the cache (`coldModelData`), so feed-go computes it with dataForModelsCache's lookup over the
// replica rows its harness builds from `world.modelData`; Node's fetch answers the same record (its
// mock returns `world.modelData`, which is what the lookup writes). A cold fixture: the record shape is
// the lookup's transcription (internal/hydrate/modeldata.go), the answer is the real handler's.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5981, { cursorId: '9|9|5981' }),
    [version(6981, { trainedWords: ['cold'] })],
    {
      files: { 6981: [file(7981, 6981)] },
      images: { 6981: [image(8981, 6981)] },
    }
  );
  addModel(w, modelRow(5982, { cursorId: '8|8|5982' }), [version(6982)], {
    files: { 6982: [file(7982, 6982)] },
  });
  w.coldModelData = [5981];
  fx('list-data-miss-computed', list('limit=5'), w, { config: { serveDataMiss: true } });
}

// The same world with the other cache misses the v1 models routes compute (FEED_GO_V1_MODELS_SERVE_*
// with the miss computation on): model 5981's model-tags entry is absent too (`coldModelTags`, computed
// with modelTagCache's lookup over the TagsOnModels rows the Go harness builds from
// `world.modelTags`), and tag 12's basic-tags entry is past its day (`staleTags`, named by tagCache's
// lookup over `world.tags`, as the Node reader that wins the revalidate lock names it). Node's answer
// is the same world's: its fetches answer the records whatever the cache holds.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5981, { cursorId: '9|9|5981' }),
    [version(6981, { trainedWords: ['cold'] })],
    {
      files: { 6981: [file(7981, 6981)] },
      images: { 6981: [image(8981, 6981)] },
    }
  );
  addModel(w, modelRow(5982, { cursorId: '8|8|5982' }), [version(6982)], {
    files: { 6982: [file(7982, 6982)] },
  });
  w.coldModelData = [5981];
  w.coldModelTags = [5981];
  w.staleTags = [12];
  fx('list-cache-misses-computed', list('limit=5'), w, { config: { serveDataMiss: true } });
}

// The same world with version 6981's files entry absent (`coldFiles`, computed with
// filesForModelVersionCache's lookup over the ModelFile / ModelFileHash rows the Go harness builds
// from `world.files`) and version 6982's past its day (`staleFiles`, revalidated by the same lookup).
// Node's answer is the same world's.
{
  const w = baseWorld();
  addModel(
    w,
    modelRow(5981, { cursorId: '9|9|5981' }),
    [version(6981, { trainedWords: ['cold'] })],
    {
      files: { 6981: [file(7981, 6981)] },
      images: { 6981: [image(8981, 6981)] },
    }
  );
  addModel(w, modelRow(5982, { cursorId: '8|8|5982' }), [version(6982)], {
    files: { 6982: [file(7982, 6982)] },
  });
  w.coldModelData = [5981];
  w.coldFiles = [6981];
  w.staleFiles = [6982];
  fx('list-files-misses-computed', list('limit=5'), w, { config: { serveDataMiss: true } });
}

// --- writing -------------------------------------------------------------------------------------

// 17. The list filters served behind FEED_GO_V1_MODELS_SERVE_FILTERS, _SERVE_AVAILABILITY and
// _SERVE_USER. Every model here is an existing fixture's, byte for byte (5401 of fixture 10, 5801 of
// fixture 14), so the cache records it packs add nothing to the corpus the msgpack benchmarks decode.
const userModel = (w) =>
  addModel(
    w,
    modelRow(5401, { type: 'Checkpoint', userId: 1002, cursorId: '1|1|5401' }),
    [version(6401), version(6402, { index: 1, availability: 'EarlyAccess' })],
    {
      files: {
        6401: [
          file(7401, 6401, {
            name: 'model.safetensors',
            metadata: { format: 'SafeTensor', size: 'full', fp: 'fp16' },
          }),
          file(7402, 6401, {
            name: 'model.safetensors',
            metadata: { format: 'SafeTensor', size: 'pruned', fp: 'fp16' },
          }),
        ],
        6402: [file(7403, 6402)],
      },
    }
  );
const tagModel = (w) =>
  addModel(w, modelRow(5801, { cursorId: '1|1|5801' }), [version(6801)], {
    files: { 6801: [file(7801, 6801)] },
  });
// `user` (not slugified) with `hidePaid`: the user lookup of `username || user`, hidePrivateModels off
// (the EarlyAccess version stays, and Hide Paid's free version is not held to Public), the gated
// version left off the card (`world.paidAccessGateVersions`: getModelPaidAccessGates' versionIds) and
// the paid chip unset.
{
  const w = baseWorld();
  userModel(w);
  w.paidAccessGates = [5401];
  w.paidAccessGateVersions = { 5401: [6401] };
  w.usernames['Artist Two'] = 1002;
  fx('list-filter-user-hide-paid', list('user=Artist%20Two&hidePaid=true&limit=5'), w);
}
// `checkpointType` with other types (its OR of literal types), `onSale`, a repeated `fileFormats`
// (interpolated), and a `rating` (parsed, never read by getModelsRaw).
{
  const w = baseWorld();
  tagModel(w);
  fx(
    'list-filter-checkpoint-onsale-formats',
    list(
      'checkpointType=Trained&types=Checkpoint&types=LORA&onSale=true&fileFormats=SafeTensor&fileFormats=GGUF&rating=3&limit=5'
    ),
    w
  );
}
// `allowCommercialUse`: the stored array, overridden by a non-commercial base on the version the
// card shows ([None] adds those models; any other value drops them).
for (const [name, query] of [
  ['list-filter-commercial-use', 'allowCommercialUse=Image&allowCommercialUse=Sell&limit=5'],
  ['list-filter-commercial-use-none', 'allowCommercialUse=None&limit=5'],
  // The version filters narrow which version's base counts.
  [
    'list-filter-commercial-use-versions',
    'allowCommercialUse=Sell&baseModels=SDXL%201.0&baseModels=Pony&modelVersionIds=6402,6403&limit=5',
  ],
]) {
  const w = baseWorld();
  tagModel(w);
  fx(name, list(query), w);
}
// `modelVersionIds`: the EXISTS clause and the card's versions narrowed to the listed ones (an empty
// part is Number('') = 0); `user` keeps both versions visible otherwise.
{
  const w = baseWorld();
  userModel(w);
  w.usernames['Artist Two'] = 1002;
  fx(
    'list-filter-model-version-ids',
    list('user=Artist%20Two&modelVersionIds=6402,,99&limit=5'),
    w
  );
}
// `availability` other than Private: its clause in place of `!= 'Private'`.
{
  const w = baseWorld();
  tagModel(w);
  fx('list-filter-availability', list('availability=Unsearchable&limit=5'), w);
}
// 17b. The price range (FEED_GO_V1_MODELS_SERVE_PRICE, civitai#11385) and the Download Available filter
// (FEED_GO_V1_MODELS_SERVE_DOWNLOADABLE, civitai#11689), as modelsEndpointSchema reads them off
// req.query: `priceMin` / `priceMax` are numericString (Number(): "" is 0), `downloadable` booleanString.
// getModelsRaw: `if (priceMin || priceMax != null)` (a minimum of 0 is none; an empty `priceMax` is a
// maximum of 0), `if (downloadable)`; both hold their version to Public under hidePrivateModels, which
// `user` turns off. The statement is what these pin: the world's rows answer it whatever it says.
for (const [name, query, world] of [
  ['list-filter-price-range', 'priceMin=100&priceMax=500&limit=5', tagModel],
  ['list-filter-price-empty', 'priceMin=&priceMax=&limit=5', tagModel],
  ['list-filter-price-user', 'user=Artist%20Two&priceMax=1000&limit=5', userModel],
  ['list-filter-downloadable', 'downloadable=true&limit=5', tagModel],
  ['list-filter-downloadable-user', 'user=Artist%20Two&downloadable=yes&limit=5', userModel],
  ['list-filter-downloadable-false-price-zero', 'downloadable=false&priceMin=0&limit=5', tagModel],
]) {
  const w = baseWorld();
  world(w);
  w.usernames['Artist Two'] = 1002;
  fx(name, list(query), w);
}
// A price spelling Number() reads but this port does not (an exponent), and one above
// MAX_PRICE_FILTER (the schema's 400): each handed back.
for (const [name, query, reason] of [
  ['fallback-list-price-exponent', 'priceMin=1e2&limit=5', 'v1-models-priceMin'],
  ['fallback-list-price-over-max', 'priceMax=10000001&limit=5', 'v1-models-priceMax'],
]) {
  const w = baseWorld();
  tagModel(w);
  fx(name, list(query), w, { expect: { fallback: reason } });
}
// 17c. The last request-decided hand-backs, each behind its own switch:
//   - a lone empty `baseModels` (FEED_GO_V1_MODELS_SERVE_BASE_MODELS_EMPTY): modelsEndpointSchema's
//     transform reads it falsy, so no base model filter, on the statement and on the text search;
//   - `followed` with no user (FEED_GO_V1_MODELS_SERVE_FOLLOWED_SIGNED_OUT): no follow clause
//     (`followed && sessionUser?.id`) but hidePrivateModels off, so the EarlyAccess version stays; the
//     false control keeps hidePrivateModels on;
//   - `fromPlatform` (FEED_GO_V1_MODELS_SERVE_FROM_PLATFORM): getModelsRaw's trainingStatus EXISTS.
for (const [name, query, world, hits] of [
  ['list-base-models-empty', 'baseModels=&limit=5', tagModel],
  ['list-base-models-empty-query', 'query=golden&baseModels=&limit=2', tagModel, [5801]],
  ['list-followed-signed-out', 'followed=true&limit=5', userModel],
  ['list-followed-false-signed-out', 'followed=false&limit=5', userModel],
  ['list-filter-from-platform', 'fromPlatform=true&limit=5', tagModel],
  ['list-filter-from-platform-false', 'fromPlatform=false&limit=5', tagModel],
]) {
  const w = baseWorld();
  world(w);
  if (hits) w.search = { hits };
  fx(name, list(query), w);
}

// 18. Description images, the reader filter on (`model-description-media-raw` off). The
// `ImageConnection` statement is answered from `world.descriptionImages` (its rows, by `entityId`).
// Kept: a linked, scanned PG image of the owner. Removed: a linked Pending image, one linked only to
// the .com face (`ModelSfw`), another user's linked image, an unlinked one, an off-site `img`, a
// report-listed one (`visible` false), and each state isServableBodyImage refuses (held for review,
// blocked, a violation, minor and mature, rated Blocked). A site link to an unlinked image keeps its
// text, not its href, on any site host (wasabi, the S3 bucket). An `img` inside an `iframe` (which a
// save keeps), self-closed or not, is filtered too. Model 5992 (PG with a mature description image) is served at the
// request's level: its PG image stays, its R one leaves. With nsfw=true, a minor model (5993) withholds its
// R image and serves its PG one; the same R image on a non-minor model (5994) is served.
{
  const w = baseWorld();
  const cdn = (n, rest = 'original=true') =>
    `https://image.civitai.com/AbCdEfGhIjKlMnOpQrStUv/${uuid(n)}/${rest}/${n}.jpeg`;
  const description = [
    '<p>Golden description</p>',
    `<p><img src="${cdn(9901)}" alt="kept" /></p>`,
    `<p><img src="${cdn(9902, 'width=450')}" /></p>`,
    `<p><img src="${cdn(9903)}" /></p>`,
    `<p><img src="${cdn(9904)}" /></p>`,
    `<p><img src="${cdn(9905)}" /></p>`,
    `<p><img src="${cdn(9906)}" /></p>`,
    '<p><img src="https://elsewhere.example.test/picture.png" /></p>',
    `<p><a target="_blank" rel="ugc" href="${cdn(
      9907
    )}">full size</a> and <a target="_blank" rel="ugc" href="https://elsewhere.example.test/page">elsewhere</a></p>`,
    ...[9908, 9909, 9910, 9911, 9912].map((n) => `<p><img src="${cdn(n)}" /></p>`),
    `<iframe><img src="${cdn(9902)}" /></iframe>`,
    `<iframe/><img src="${cdn(9902)}" /><img src="${cdn(9901)}" /></iframe>`,
    `<iframe /><img src="${cdn(9902)}" /><img src="${cdn(9901)}" /></iframe>`,
    `<p><a href="https://s3.us-east-1.wasabisys.com/bucket-a/${uuid(9914)}/x.jpeg">wasabi</a>`,
    ` <a href="https://civitai-prod.s3.amazonaws.com/${uuid(9915)}/x.jpeg">s3</a></p>`,
  ].join('');
  addModel(w, modelRow(5991, { description, cursorId: '1|1|5991' }), [version(6991)], {
    files: { 6991: [file(7991, 6991)] },
  });
  const mature = `<p><img src="${cdn(9921)}" /></p><p><img src="${cdn(9922)}" /></p>`;
  addModel(
    w,
    modelRow(5992, { description: mature, nsfwLevel: 5, cursorId: '1|1|5992' }),
    [version(6992)],
    { files: { 6992: [file(7992, 6992)] } }
  );
  // Models 5993 and 5994: the statement answers 5993's rows with a minor model (`modelMinor`), whose
  // flag counts as its images' own.
  for (const id of [5993, 5994])
    addModel(
      w,
      modelRow(id, {
        description: `<p><img src="${cdn(id * 10 - 50000 + 1)}" /></p><p><img src="${cdn(
          id * 10 - 50000 + 2
        )}" /></p>`,
        nsfwLevel: 5,
        cursorId: `1|1|${id}`,
      }),
      [version(id + 1000)],
      { files: { [id + 1000]: [file(id + 2000, id + 1000)] } }
    );
  const row = (id, o = {}) => ({
    entityId: 5991,
    entityType: 'Model',
    id,
    url: uuid(id),
    userId: 1001,
    ingestion: 'Scanned',
    nsfwLevel: 1,
    needsReview: null,
    blockedFor: null,
    tosViolation: false,
    modelRestricted: false,
    minor: false,
    visible: true,
    ...o,
  });
  w.descriptionImages = [
    row(9901),
    row(9902, { ingestion: 'Pending', nsfwLevel: 0 }),
    row(9903, { entityType: 'ModelSfw' }),
    row(9904, { userId: 1002 }),
    row(9906, { visible: false }),
    row(9908, { needsReview: 'minor' }),
    row(9909, { blockedFor: 'moderated' }),
    row(9910, { tosViolation: true }),
    row(9911, { nsfwLevel: 4, minor: true }),
    row(9912, { nsfwLevel: 32 }),
    row(9921, { entityId: 5992 }),
    row(9922, { entityId: 5992, nsfwLevel: 4 }),
    row(9931, { entityId: 5993, modelMinor: true }),
    row(9932, { entityId: 5993, nsfwLevel: 4, modelMinor: true }),
    row(9941, { entityId: 5994, modelMinor: false }),
    row(9942, { entityId: 5994, nsfwLevel: 4, modelMinor: false }),
  ];
  fx('list-description-images', list('limit=5'), w);
  // A mature reader (nsfw=true): 5993's R image is withheld, its PG one and 5994's R one are served.
  fx('list-description-images-nsfw', list('limit=5&nsfw=true'), w);
}

/** The world's cache values under their real keys, as the Node app writes them. */
function redisEntries(w) {
  const out = {};
  const record = (key, id, v, cached = true) => {
    out[`${key}:${id}`] = {
      value:
        v === 'notFound'
          ? { notFound: true, cachedAt: CACHED_AT }
          : cached
          ? { ...v, cachedAt: CACHED_AT }
          : v,
    };
  };
  for (const [id, v] of Object.entries(w.modelData))
    if (!(w.coldModelData ?? []).includes(Number(id)))
      record('packed:caches:data-for-model-2', id, v);
  for (const [id, v] of Object.entries(w.modelTags))
    if (!(w.coldModelTags ?? []).includes(Number(id))) record('packed:caches:model-tags', id, v);
  for (const [id, v] of Object.entries(w.tags)) {
    record('packed:caches:basic-tags', id, v);
    // A stale entry: cachedAt past tagCache's day (CacheTTL.day) before the request.
    if ((w.staleTags ?? []).includes(Number(id)))
      out[`packed:caches:basic-tags:${id}`].value.cachedAt = STALE_AT;
  }
  for (const [id, v] of Object.entries(w.users)) record('packed:caches:basic-users', id, v);
  for (const [id, v] of Object.entries(w.profilePictures))
    record('packed:caches:profile-pictures:v5', id, v);
  for (const [id, v] of Object.entries(w.paidAccess))
    record('packed:caches:paid-access:ModelVersion', id, v);
  for (const [id, v] of Object.entries(w.images))
    record('packed:caches:images-for-model-version-2', id, v);
  for (const [id, v] of Object.entries(w.files)) {
    if ((w.coldFiles ?? []).includes(Number(id))) continue;
    record('packed:caches:files-for-model-version-2', id, v);
    // A stale entry: cachedAt past filesForModelVersionCache's day (CacheTTL.day) before the request.
    if ((w.staleFiles ?? []).includes(Number(id)))
      out[`packed:caches:files-for-model-version-2:${id}`].value.cachedAt = STALE_AT;
  }
  for (const [id, v] of Object.entries(w.imageTags))
    record('packed:caches:tag-ids-for-images', id, v);
  for (const [id, v] of Object.entries(w.metricPrivacy))
    record('packed:caches:user-metric-privacy-defaults', id, v, false);
  for (const [id, v] of Object.entries(w.membership))
    out[`packed:caches:creator-membership-valid:${id}`] = { value: v };
  for (const [key, v] of Object.entries(w.responseCache)) out[key] = { value: v };
  for (const e of Object.values(out)) e.packed = packMarked(e.value);
  // getBlockedBrowsingTags' cached list: plain JSON, not packed.
  out['system:blocked-browsing-tags'] = { raw: JSON.stringify(w.blockedTags ?? []) };
  for (const [id, raw] of Object.entries(w.gallerySettings))
    out[`model:gallery-settings:${id}`] = { raw };
  return out;
}

mkdirSync(OUT, { recursive: true });
for (const f of fixtures) {
  const path = join(OUT, `${f.name}.json`);
  const prev = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  const doc = {
    name: f.name,
    now: f.now,
    config: f.config,
    request: f.request,
    world: f.world,
    redis: redisEntries(f.world),
    sysRedis: { 'system:browsing-setting-addons': { raw: JSON.stringify(f.world.addons) } },
    expect: f.expect ?? prev?.expect ?? { body: null, sql: null },
  };
  writeFileSync(path, JSON.stringify(doc, null, 2) + '\n');
}
console.log(`wrote ${fixtures.length} fixtures to ${OUT}`);
