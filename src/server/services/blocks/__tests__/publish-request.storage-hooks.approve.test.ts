import { createHash } from 'crypto';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as StorageConstants from '~/shared/constants/block-storage.constants';
import type * as FliptClient from '~/server/flipt/client';
import type { Harness } from '~/server/services/apps/__tests__/doc-store.harness';

/**
 * App Storage PERMISSION HOOKS — the approve re-check, through the real `approveRequest`.
 *
 * 🔴 THE REGRESSION THIS FILE EXISTS FOR: approve shipped whatever the stored bundle (or, for a
 * push-originated request, the repo at the reviewed sha) held, so a hook file that no longer
 * matched its pinned sha256, or a reviewed file list that disagreed with the bytes, went live. At
 * origin/main every refusal below fails: approve gets past this point.
 *
 * Harness as in `listing-media-split.approve-request.test.ts` (the manifest validator is stubbed
 * valid, MinIO and Forgejo are stubbed); the `hooks` storage feature is switched on by replacing the
 * exported switch, and the submitter's cohort gate is the real one over a mocked Flipt.
 */

const h = vi.hoisted(() => ({
  features: {} as Record<string, boolean>,
  zip: new Uint8Array() as Uint8Array,
  isFlipt: vi.fn(),
  getSessionUserById: vi.fn(),
  tree: new Map<string, string>(),
  blobs: new Map<string, Buffer>(),
  /** The document store's database (PGlite), for the serve-time unstamped-documents guard. */
  appdata: null as unknown,
}));
vi.mock('~/server/db/appdataDb', () => ({
  get appdataDb() {
    return h.appdata;
  },
}));

vi.mock('~/shared/constants/block-storage.constants', async (importOriginal) => {
  const actual = await importOriginal<typeof StorageConstants>();
  Object.assign(h.features, actual.APP_STORAGE_ENABLED_FEATURES, { hooks: true });
  return { ...actual, APP_STORAGE_ENABLED_FEATURES: h.features };
});
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: h.isFlipt,
  // The fail-closed reads answer as `isFlipt` does here; a case returns null for "unreadable".
  readFliptBoolean: (flag: string, entityId?: string) => h.isFlipt(flag, entityId),
}));
vi.mock('~/server/auth/session-client', () => ({
  getHubSession: vi.fn(async () => null),
  maybeRollHubCookie: vi.fn(async () => undefined),
  sessionClient: { getSessionUserById: h.getSessionUserById },
}));
// See listing-media-split.approve-request.test.ts: approve lazily loads a module whose body
// builds a logger off the real env.
vi.mock('~/server/utils/cache-helpers', () => ({
  queryCache: () => async (): Promise<unknown[]> => [],
  bustCacheTag: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/blocks/app-block-notify', () => ({
  notifyAppBlockSubmitter: vi.fn(async () => undefined),
}));
vi.mock('~/env/server', () => ({
  env: {
    FORGEJO_BASE_URL: 'https://forgejo.example',
    FORGEJO_ADMIN_TOKEN: 'tok',
    FORGEJO_WEBHOOK_SECRET: 'sec',
    APPS_DOMAIN: 'apps.example',
    NEXTAUTH_URL: 'https://civitai.example',
  },
}));
vi.mock('~/server/services/block-manifest-validator.service', () => ({
  BlockManifestValidator: {
    validate: () => ({ valid: true, errors: [] }),
    validateSubmission: async () => ({ valid: true, errors: [] }),
  },
}));
vi.mock('~/server/services/blocks/forgejo.service', () => ({
  commitFiles: vi.fn(async () => ({ sha: 'deadbeefsha' })),
  setCommitStatus: vi.fn(async () => undefined),
  createRepoFromTemplate: vi.fn(async () => ({ html_url: 'https://forgejo.example/x' })),
  ensurePushWebhook: vi.fn(async () => undefined),
  listRepoTreeAtRef: vi.fn(async () => h.tree),
  getBlobContent: vi.fn(async (_slug: string, blobSha: string) => {
    const blob = h.blobs.get(blobSha);
    if (!blob) throw new Error(`no blob ${blobSha}`);
    return blob;
  }),
}));
vi.mock('~/server/services/blocks/apps-pipeline.service', () => ({
  triggerBuild: vi.fn(async () => undefined),
}));
vi.mock('~/utils/bundle-s3', () => ({
  getBundleBucket: () => 'bundles',
  getBundleS3Client: () => ({
    send: vi.fn(async () => ({ Body: { transformToByteArray: async () => h.zip } })),
  }),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as AppDeveloperTermsService from '~/server/services/blocks/app-developer-terms.service';
import { VERIFIED_REVIEW_BUILD } from './review-build-gate.fixture';
// Publish paths here run as a developer who accepted the App Developer Terms.
vi.mock('~/server/services/blocks/app-developer-terms.service', async (importOriginal) => ({
  ...(await importOriginal<typeof AppDeveloperTermsService>()),
  hasAcceptedAppDeveloperTerms: vi.fn(async () => true),
  assertAcceptedAppDeveloperTerms: vi.fn(async () => undefined),
  assertAcceptedAppDeveloperTermsTrpc: vi.fn(async () => undefined),
  assertOwnerAcceptedAppDeveloperTerms: vi.fn(async () => undefined),
  assertListingOwnerAcceptedAppDeveloperTerms: vi.fn(async () => undefined),
}));

/**
 * App Storage SERVE TIME at approve (`app-blocks-storage-serve-time`, per app): a serve-time app's
 * approve reserves no data run, only a reindex of the indexes its migrations move
 * (`serveTimeRunPlan`, pinned on the service). These pin that `approveRequest` reserves that.
 */
describe('approveRequest — App Storage serve time', () => {
  const SERVE_APP = 'ab_server_7309';
  const cardsOf = (stars: number, migrations?: unknown[]) => ({
    blockId: SLUG,
    version: '1.0.0',
    name: 'Card Server',
    contentRating: 'g',
    scopes: ['apps:storage'],
    storage: {
      collections: {
        cards: {
          visibility: 'private',
          indexes: { stars: 'number' },
          schema: { type: 'object', properties: { stars: { type: 'integer', maximum: stars } } },
          ...(migrations ? { migrations } : {}),
        },
      },
    },
  });
  /** `stars` capped 10 → 5, its old values removed. */
  const NARROWING = cardsOf(5, [{ op: 'remove', path: '/stars' }]);
  let serveOn: boolean | null = false;

  /** The ops of each migration run approve reserved, by collection. */
  const reservedRuns = () =>
    (dbMock.dbWrite.$queryRaw.mock.calls as unknown[][])
      .filter(([strings]) =>
        (strings as string[]).join('?').includes('INSERT INTO "app_storage_migration_runs"')
      )
      .map(([, , , collections, ops]) =>
        Object.fromEntries(
          (collections as string[]).map((c, i) => [c, JSON.parse((ops as string[])[i])])
        )
      );

  beforeEach(async () => {
    serveOn = false;
    h.isFlipt.mockImplementation(async (flag: string, entityId?: string) =>
      flag === 'app-blocks-storage-serve-time'
        ? serveOn === null
          ? null
          : serveOn && entityId === SERVE_APP
        : false
    );
    dbMock.dbRead.appBlock.findFirst.mockResolvedValue({
      id: SERVE_APP,
      appId: 'appblk-server',
      repoUrl: null,
      trustTier: 'unverified',
      app: { allowedScopes: 0n, allowedOrigins: [], userId: SUBMITTER },
    });
    const approved = { ...cardsOf(10), version: '0.9.0' };
    dbMock.dbWrite.appBlock.findFirst.mockResolvedValue({ id: SERVE_APP, manifest: approved });
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValue([
      { id: 'pubreq_prev', manifest: approved },
    ]);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
    await setBundle({ 'block.manifest.json': '{}' });
    pendingRequest({ manifest: NARROWING, files: [] });
  });

  it('control: serve time off, the data run is reserved with its ops', async () => {
    await rejection(approve());
    expect(reservedRuns()).toEqual([{ cards: [{ op: 'remove', path: '/stars' }] }]);
  });

  it('🔴 serve time unreadable: refused before anything is written, and no run is reserved', async () => {
    serveOn = null;
    const err = await rejection(approve());
    expect(err?.message).toBe(
      'App Storage could not decide how to migrate the stored documents of this version (a platform setting could not be read). Nothing was changed; approve again in a minute.'
    );
    expect(reservedRuns()).toEqual([]);
    expectNothingShipped();
  });

  it('🔴 serve time on: no data run, only a reindex of the moved index', async () => {
    serveOn = true;
    await rejection(approve());
    expect(reservedRuns()).toEqual([{ cards: [{ op: 'reindex', build: ['stars'] }] }]);
  });

  describe('serve time on, a migrated collection still holding an unstamped document (HQ f_a32919dc67ae)', () => {
    const putCard = async (schemaMajor?: number) => {
      const { createDocStore } = await import('~/server/services/apps/doc-store');
      const { parseManifestStorage } = await import('~/shared/constants/block-storage.constants');
      const config = parseManifestStorage(cardsOf(10)).collections.get('cards');
      if (!config) throw new Error('cards not declared');
      await createDocStore({ db: harness.db }).put(
        { appId: SERVE_APP, ns: 'prod', viewerUid: SUBMITTER },
        { name: 'cards', config, ...(schemaMajor !== undefined ? { schemaMajor } : {}) },
        `k-${schemaMajor ?? 'none'}`,
        { stars: 7 }
      );
    };

    it('🔴 refused before anything is written, naming the collection, and no run is reserved', async () => {
      serveOn = true;
      await putCard(1);
      await putCard(undefined);
      const err = await rejection(approve());
      expect(err?.message).toBe(
        'App Storage cannot migrate this version yet: a stamp sweep is pending for storage.collections.cards; approve again once it completes. Nothing was changed.'
      );
      expect(reservedRuns()).toEqual([]);
      expectNothingShipped();
      // Control: once every document carries a stamp, the same approve reserves its reindex run.
      await harness.raw(`UPDATE appdata.doc d SET schema_major = 1 WHERE d.app_id = $1`, [
        SERVE_APP,
      ]);
      await rejection(approve());
      expect(reservedRuns()).toEqual([{ cards: [{ op: 'reindex', build: ['stars'] }] }]);
    });
  });
});

const { approveRequest } = await import('~/server/services/blocks/publish-request.service');
const { commitFiles } = await import('~/server/services/blocks/forgejo.service');

const SLUG = 'card-hooks-7c3b';
const SUBMITTER = 9202;
const MOD = 9;
const HOOK_FILE = 'hooks/cards.js';
const HOOK_SRC = 'export default function check() { return { allow: true }; }\n';
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const HOOK_SHA = sha256(HOOK_SRC);
const OTHER_SHA = 'e'.repeat(64);

const manifestPinning = (sha: string) => ({
  blockId: SLUG,
  version: '1.0.0',
  name: 'Card Hooks',
  contentRating: 'g',
  scopes: ['apps:storage'],
  storage: {
    collections: { cards: { visibility: 'private', hook: { file: HOOK_FILE, sha256: sha } } },
  },
});

async function setBundle(files: Record<string, string>) {
  const zip = new JSZip();
  for (const [path, content] of Object.entries(files)) zip.file(path, content);
  h.zip = await zip.generateAsync({ type: 'uint8array' });
}

/** A pending request (first version of the app). `bundleKey: ''` makes it push-originated. */
function pendingRequest(args: {
  manifest: Record<string, unknown>;
  files: { path: string; sha256: string; sizeBytes: number }[];
  bundleKey?: string;
}) {
  dbMock.dbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
    id: 'pubreq_hooks',
    status: 'pending',
    slug: SLUG,
    version: '1.0.0',
    manifest: structuredClone(args.manifest),
    bundleKey: args.bundleKey ?? 'bundles/hooks.zip',
    forgejoCommitSha: args.bundleKey === '' ? 'abc123' : null,
    submittedByUserId: SUBMITTER,
    appBlockId: null,
    fileSummary: { files: args.files, added: [], removed: [], changed: [] },
    deployState: null,
    ...VERIFIED_REVIEW_BUILD,
  });
}

const rejection = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error & { problems?: unknown }
  );

const approve = () => approveRequest({ publishRequestId: 'pubreq_hooks', reviewerUserId: MOD });

const sourceInserts = () =>
  (dbMock.dbWrite.$executeRaw.mock.calls as unknown[][])
    .filter(([strings]) => (strings as string[]).join('?').includes('app_storage_hook_sources'))
    .map(([, shas]) => shas);

// The document store's database for the whole file, set before any approve runs: the maintenance
// instance keeps the database it was first built with. Empty unless a case writes to it.
let harness: Harness;
beforeAll(async () => {
  const { createPgliteHarness } = await import(
    '~/server/services/apps/__tests__/doc-store.harness'
  );
  harness = await createPgliteHarness({ rls: true, schemaMajor: true });
  h.appdata = harness.db;
}, 60_000);
afterAll(async () => {
  await harness?.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  h.features.hooks = true;
  h.isFlipt.mockResolvedValue(true);
  h.getSessionUserById.mockImplementation(async (id: number) => ({ id, username: `u${id}` }));
  h.tree = new Map();
  h.blobs = new Map();
  dbMock.dbRead.appBlock.findFirst.mockResolvedValue(null);
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
});

/** The refusal came before anything was written or committed. */
function expectNothingShipped() {
  expect(dbMock.dbWrite.appBlock.create).not.toHaveBeenCalled();
  // The request's approved flip is a compare-and-set `updateMany`: none was made.
  expect(
    dbMock.dbWrite.appBlockPublishRequest.updateMany.mock.calls.filter(
      (c: unknown[]) =>
        (c[0] as { data?: { status?: string } } | undefined)?.data?.status === 'approved'
    )
  ).toEqual([]);
  expect(commitFiles).not.toHaveBeenCalled();
  expect(sourceInserts()).toEqual([]);
}

const hookEntry = { path: HOOK_FILE, sha256: HOOK_SHA, sizeBytes: Buffer.byteLength(HOOK_SRC) };

describe('approveRequest — App Storage permission hooks', () => {
  // INVARIANT GUARD, not regression coverage: a normal flow cannot produce this request. A bundle
  // request's file list is computed at submit from the same content-addressed bundle approve
  // reads, and a push-originated request's list is empty until enrichment fills it from the same
  // sha. The row is hand-built here to pin that `summary_mismatch` would still refuse one.
  it('invariant guard: refuses a reviewed file list that disagrees with the bundle’s hook file', async () => {
    await setBundle({ 'block.manifest.json': '{}', [HOOK_FILE]: HOOK_SRC });
    pendingRequest({
      manifest: manifestPinning(HOOK_SHA),
      files: [{ ...hookEntry, sha256: OTHER_SHA }],
    });
    const err = await rejection(approve());
    expect(err?.name).toBe('StorageHookRefusal');
    expect(err?.problems).toEqual([
      {
        collection: 'cards',
        file: HOOK_FILE,
        kind: 'write',
        reason: 'summary_mismatch',
        expected: OTHER_SHA,
        actual: HOOK_SHA,
      },
    ]);
    expectNothingShipped();
  });

  it('🔴 refuses when the stored bundle’s hook file no longer matches the pinned sha256', async () => {
    const shipped = `${HOOK_SRC}// changed\n`;
    await setBundle({ 'block.manifest.json': '{}', [HOOK_FILE]: shipped });
    pendingRequest({
      manifest: manifestPinning(HOOK_SHA),
      files: [{ ...hookEntry, sha256: sha256(shipped) }],
    });
    const err = await rejection(approve());
    expect(err?.problems).toEqual([
      {
        collection: 'cards',
        file: HOOK_FILE,
        kind: 'write',
        reason: 'sha_mismatch',
        expected: HOOK_SHA,
        actual: sha256(shipped),
      },
    ]);
    expectNothingShipped();
  });

  it('🔴 refuses a new hook when the submitter has left the hooks cohort since submitting', async () => {
    await setBundle({ 'block.manifest.json': '{}', [HOOK_FILE]: HOOK_SRC });
    pendingRequest({ manifest: manifestPinning(HOOK_SHA), files: [hookEntry] });
    h.isFlipt.mockResolvedValue(false);
    const err = await rejection(approve());
    expect(err?.problems).toEqual([
      { collection: 'cards', file: HOOK_FILE, kind: 'write', reason: 'not_in_cohort' },
    ]);
    // The SUBMITTER is evaluated, not the approving moderator.
    expect(h.getSessionUserById).toHaveBeenCalledWith(SUBMITTER);
    expectNothingShipped();
  });

  it('🔴 refuses a push-originated request whose reviewed commit holds a different hook file', async () => {
    const pushed = `${HOOK_SRC}// pushed\n`;
    h.tree.set(HOOK_FILE, 'blob-1');
    h.blobs.set('blob-1', Buffer.from(pushed));
    pendingRequest({ manifest: manifestPinning(HOOK_SHA), files: [], bundleKey: '' });
    const err = await rejection(approve());
    expect(err?.problems).toEqual([
      {
        collection: 'cards',
        file: HOOK_FILE,
        kind: 'write',
        reason: 'sha_mismatch',
        expected: HOOK_SHA,
        actual: sha256(pushed),
      },
    ]);
    expectNothingShipped();
  });

  describe('a later version of an approved app', () => {
    /** An existing app whose approved manifest pins `approvedSha`. */
    const existingApp = (approvedSha: string) => {
      dbMock.dbRead.appBlock.findFirst.mockResolvedValue({
        id: 'ab_hooks',
        appId: 'appblk-hooks',
        repoUrl: null,
        trustTier: 'unverified',
        app: { allowedScopes: 0n, allowedOrigins: [], userId: SUBMITTER },
      });
      const approved = { ...manifestPinning(approvedSha), version: '0.9.0' };
      dbMock.dbWrite.appBlock.findFirst.mockResolvedValue({ id: 'ab_hooks', manifest: approved });
      dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValue([
        { id: 'pubreq_prev', manifest: approved },
      ]);
    };

    it('🔴 does not re-gate a hook pinned exactly as approved: passes with the submitter outside the cohort', async () => {
      existingApp(HOOK_SHA);
      await setBundle({ 'block.manifest.json': '{}', [HOOK_FILE]: HOOK_SRC });
      pendingRequest({ manifest: manifestPinning(HOOK_SHA), files: [hookEntry] });
      h.isFlipt.mockResolvedValue(false);
      const err = await rejection(approve());
      expect(err?.name).not.toBe('StorageHookRefusal');
      expect(h.isFlipt).not.toHaveBeenCalledWith(
        'app-blocks-storage-hooks',
        expect.anything(),
        expect.anything()
      );
      // Pinned all the same: its bytes verified and its source recorded.
      expect(sourceInserts()).toEqual([[HOOK_SHA]]);
    });

    it('🔴 cohort-gates a hook whose sha256 changed since the approved version', async () => {
      existingApp(OTHER_SHA);
      await setBundle({ 'block.manifest.json': '{}', [HOOK_FILE]: HOOK_SRC });
      pendingRequest({ manifest: manifestPinning(HOOK_SHA), files: [hookEntry] });
      h.isFlipt.mockResolvedValue(false);
      const err = await rejection(approve());
      expect(err?.problems).toEqual([
        { collection: 'cards', file: HOOK_FILE, kind: 'write', reason: 'not_in_cohort' },
      ]);
      expect(h.getSessionUserById).toHaveBeenCalledWith(SUBMITTER);
      expectNothingShipped();
    });
  });

  // Positive control for the refusals above: the same request, consistent, passes the hook pin
  // (its source is recorded, which happens only after every check). What approve does after that
  // is outside this file; whatever it does, it is not a hook refusal.
  it('passes a consistent request and records its hook source', async () => {
    await setBundle({ 'block.manifest.json': '{}', [HOOK_FILE]: HOOK_SRC });
    pendingRequest({ manifest: manifestPinning(HOOK_SHA), files: [hookEntry] });
    const err = await rejection(approve());
    expect(err?.name).not.toBe('StorageHookRefusal');
    expect(sourceInserts()).toEqual([[HOOK_SHA]]);
  });
});

/**
 * App Storage EXTENSIONS at approve, through this file's harness. The reasons are pinned on the pure
 * check (`storage-extends.test.ts`); these pin that `approveRequest` runs it again against the
 * source app's approved row AS IT IS NOW, on the submitter, and that a source changing after an
 * extension was approved never refuses the extending app's later version (red before the source
 * checks were limited to introduced extensions).
 */
describe('approveRequest — App Storage extensions', () => {
  const manifestExtending = {
    blockId: SLUG,
    version: '1.0.0',
    name: 'Card Hooks',
    contentRating: 'g',
    scopes: ['apps:storage', 'apps:storage:import'],
    storage: {
      collections: {
        notes: {
          visibility: 'private',
          extends: { from: 'notes-app', collection: 'records' },
          schema: { type: 'object', properties: { rating: {} } },
        },
      },
      imports: [{ from: 'notes-app', collections: ['records'], access: 'read' }],
    },
  };
  const records = (extra: Record<string, unknown>) => ({
    blockId: 'notes-app',
    storage: {
      collections: {
        records: { visibility: 'private', schema: { properties: { title: {} } }, ...extra },
      },
    },
  });
  let sources = new Map<string, unknown>();
  const sourceLookups = () =>
    (dbMock.dbRead.appBlock.findMany.mock.calls as unknown[][])
      .map(([args]) => (args as { where?: { blockId?: { in?: string[] } } }).where)
      .filter((where) => where?.blockId?.in !== undefined);

  beforeEach(async () => {
    h.features.extensions = true;
    sources = new Map([['notes-app', records({})]]);
    dbMock.dbRead.appBlock.findMany.mockImplementation((async (args: {
      where?: { blockId?: { in?: string[] } };
    }) =>
      (args.where?.blockId?.in ?? []).flatMap((blockId) =>
        sources.has(blockId) ? [{ blockId, manifest: sources.get(blockId) }] : []
      )) as never);
    await setBundle({ 'block.manifest.json': JSON.stringify(manifestExtending) });
    pendingRequest({ manifest: manifestExtending, files: [] });
  });
  afterEach(() => {
    h.features.extensions = false;
  });

  it('🔴 refuses when the source has made the collection unexportable since submit', async () => {
    sources = new Map([['notes-app', records({ exportable: false })]]);
    const err = await rejection(approve());
    expect(err?.name).toBe('StorageExtendsRefusal');
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_exportable' }]);
    expect(sourceLookups()).toEqual([{ blockId: { in: ['notes-app'] }, status: 'approved' }]);
    expectNothingShipped();
  });

  it('🔴 evaluates the SUBMITTER’s cohort, not the approving moderator’s', async () => {
    h.isFlipt.mockResolvedValue(false);
    const err = await rejection(approve());
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_in_cohort' }]);
    expect(h.getSessionUserById).toHaveBeenCalledWith(SUBMITTER);
    expect(h.getSessionUserById).not.toHaveBeenCalledWith(MOD);
  });

  // Positive control for the refusals: a consistent source passes the extension check. What approve
  // does after that is outside this file; whatever it does, it is not this refusal.
  it('passes a request whose source is approved and exportable', async () => {
    const err = await rejection(approve());
    expect(err?.name).not.toBe('StorageExtendsRefusal');
    expect(sourceLookups()).toEqual([{ blockId: { in: ['notes-app'] }, status: 'approved' }]);
  });

  describe('a later version of an app whose approved version already extends the source', () => {
    beforeEach(() => {
      dbMock.dbRead.appBlock.findFirst.mockResolvedValue({
        id: 'ab_annotator',
        appId: 'appblk-annotator',
        repoUrl: null,
        trustTier: 'unverified',
        app: { allowedScopes: 0n, allowedOrigins: [], userId: SUBMITTER },
      });
      const approved = { ...manifestExtending, version: '0.9.0' };
      dbMock.dbWrite.appBlock.findFirst.mockResolvedValue({
        id: 'ab_annotator',
        manifest: approved,
      });
      dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValue([
        { id: 'pubreq_prev', manifest: approved },
      ]);
    });

    it.each<[string, () => void]>([
      [
        'the source has since declared a property the extension declares',
        () =>
          (sources = new Map([
            ['notes-app', records({ schema: { properties: { title: {}, rating: {} } } })],
          ])),
      ],
      ['the source app is no longer approved', () => (sources = new Map())],
    ])('🔴 is not refused for its kept extension when %s', async (_label, arrange) => {
      arrange();
      const err = await rejection(approve());
      expect(err?.name).not.toBe('StorageExtendsRefusal');
      // A kept extension does not read the source at all.
      expect(sourceLookups()).toEqual([]);
    });
  });
});

/**
 * App Storage ERASE at approve, through this file's harness: the gate (Flipt
 * `app-blocks-storage-erase`, per app) and the erase-run reservation, both before anything is
 * written. The rules are pinned on the service (`storage-erase-run.service.test.ts`); these pin
 * that `approveRequest` calls them.
 */
describe('approveRequest — App Storage erase', () => {
  const ERASE_APP = 'ab_eraser_7301';
  const cardsOf = (stars: number, migrations?: unknown[]) => ({
    blockId: SLUG,
    version: '1.0.0',
    name: 'Card Eraser',
    contentRating: 'g',
    scopes: ['apps:storage'],
    storage: {
      collections: {
        cards: {
          visibility: 'private',
          schema: { type: 'object', properties: { stars: { type: 'integer', maximum: stars } } },
          ...(migrations ? { migrations } : {}),
        },
      },
    },
  });
  /** `stars` capped 10 → 5 and erased. */
  const ERASING = cardsOf(5, [{ op: 'erase', path: '/stars' }]);
  let eraseOn = false;

  /** The erase-run reservations approve issued (their values are pinned on PGlite). */
  const eraseRunInserts = () =>
    (dbMock.dbWrite.$queryRaw.mock.calls as unknown[][]).filter(([strings]) =>
      (strings as string[]).join('?').includes('INSERT INTO "app_storage_erase_runs"')
    );

  beforeEach(async () => {
    eraseOn = false;
    h.isFlipt.mockImplementation(async (flag: string, entityId?: string) =>
      flag === 'app-blocks-storage-erase' ? eraseOn && entityId === ERASE_APP : false
    );
    dbMock.dbRead.appBlock.findFirst.mockResolvedValue({
      id: ERASE_APP,
      appId: 'appblk-eraser',
      repoUrl: null,
      trustTier: 'unverified',
      app: { allowedScopes: 0n, allowedOrigins: [], userId: SUBMITTER },
    });
    const approved = { ...cardsOf(10), version: '0.9.0' };
    dbMock.dbWrite.appBlock.findFirst.mockResolvedValue({ id: ERASE_APP, manifest: approved });
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValue([
      { id: 'pubreq_prev', manifest: approved },
    ]);
    await setBundle({ 'block.manifest.json': '{}' });
    pendingRequest({ manifest: ERASING, files: [] });
  });

  it('🔴 erase off for the app: refused before anything is written, and no erase run is reserved', async () => {
    const err = await rejection(approve());
    expect(err?.message).toBe(
      '"erase" migration ops are not available for this app yet: storage.collections.cards ("/stars"). Use "remove" instead, which covers the same changes and keeps the stored values unserved.'
    );
    expect(eraseRunInserts()).toEqual([]);
    expectNothingShipped();
  });

  it('🔴 erase on for the app: the erase run is reserved', async () => {
    eraseOn = true;
    const err = await rejection(approve());
    expect(err?.message ?? '').not.toContain('"erase" migration ops are not available');
    expect(eraseRunInserts()).toHaveLength(1);
  });
});

/**
 * THE STORAGE SDK FLOOR at approve (`storage-sdk-floor.ts`), through this file's harness. A request
 * queued before the submit check existed (a client that sent `--allow-outdated-sdk`), or through the
 * git-push path (which never runs the submit check), may install an `@civitai/sdk` that cannot parse
 * a document reply: approve refuses it on the bytes it would ship, before anything is written. The
 * hook pin runs after the floor, so a recorded hook source shows a case got past it.
 */
describe('approveRequest — the storage SDK floor', () => {
  const lockFor = (sdk: string) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: { 'node_modules/@civitai/sdk': { version: sdk } },
    });
  const REFUSAL_31 =
    'This app declares storage and its package-lock.json installs @civitai/sdk 0.31.2. ' +
    'Upgrade to @civitai/sdk 0.33.0 or later (npm install @civitai/sdk@latest) and resubmit: ' +
    'App Storage document replies no longer carry the legacy counters, marks and viewer ' +
    'fields, and @civitai/sdk older than 0.33.0 refuses every document without them. ' +
    '--allow-outdated-sdk does not apply to apps that declare storage.';

  it('🔴 a stored bundle of a storage app on @civitai/sdk 0.31.2 is refused before anything is written', async () => {
    await setBundle({ [HOOK_FILE]: HOOK_SRC, 'package-lock.json': lockFor('0.31.2') });
    pendingRequest({ manifest: manifestPinning(HOOK_SHA), files: [hookEntry] });
    const err = await rejection(approve());
    expect([err?.name, err?.message]).toEqual(['StorageSdkFloorRefusal', REFUSAL_31]);
    expectNothingShipped();
  });

  it('🔴 a push-originated request is read at its commit and refused the same way', async () => {
    h.tree.set(HOOK_FILE, 'blob-hook');
    h.blobs.set('blob-hook', Buffer.from(HOOK_SRC));
    h.tree.set('package-lock.json', 'blob-lock');
    h.blobs.set('blob-lock', Buffer.from(lockFor('0.30.5')));
    pendingRequest({ manifest: manifestPinning(HOOK_SHA), files: [], bundleKey: '' });
    const err = await rejection(approve());
    expect(err?.name).toBe('StorageSdkFloorRefusal');
    expect(err?.message).toMatch(
      /installs @civitai\/sdk 0\.30\.5\. Upgrade to @civitai\/sdk 0\.33\.0/
    );
    expectNothingShipped();
  });

  it('CONTROL: the same storage app on 0.34.1 gets past the floor (its hook source is recorded)', async () => {
    await setBundle({ [HOOK_FILE]: HOOK_SRC, 'package-lock.json': lockFor('0.34.1') });
    pendingRequest({ manifest: manifestPinning(HOOK_SHA), files: [hookEntry] });
    const err = await rejection(approve());
    expect(err?.name).not.toBe('StorageSdkFloorRefusal');
    expect(sourceInserts()).toEqual([[HOOK_SHA]]);
  });

  it('a storage app with no detectable @civitai/sdk (no lockfile) gets past the floor', async () => {
    await setBundle({ [HOOK_FILE]: HOOK_SRC });
    pendingRequest({ manifest: manifestPinning(HOOK_SHA), files: [hookEntry] });
    const err = await rejection(approve());
    expect(err?.name).not.toBe('StorageSdkFloorRefusal');
    expect(sourceInserts()).toEqual([[HOOK_SHA]]);
  });

  it('an app without storage on 0.31.2 is not refused by the floor', async () => {
    const { storage: _none, ...noStorage } = manifestPinning(HOOK_SHA);
    await setBundle({ 'package-lock.json': lockFor('0.31.2') });
    pendingRequest({ manifest: { ...noStorage, scopes: [] }, files: [] });
    // Stopped at the Forgejo commit, which runs after the floor (a full approve would leave
    // background work running past this file's database).
    vi.mocked(commitFiles).mockRejectedValueOnce(new Error('STOP_AT_COMMIT'));
    const err = await rejection(approve());
    expect(err?.message).toBe('STOP_AT_COMMIT');
  });
});
