import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as StorageConstants from '~/shared/constants/block-storage.constants';
import type * as FliptClient from '~/server/flipt/client';

/**
 * App Storage EXTENSIONS — the approve check, through the real `approveRequest`: the source app's
 * approved manifest is read again AS IT IS NOW (it may have changed since submit), and a
 * push-originated request, which never passed submit, is checked here for the first time.
 *
 * 🔴 At origin/main the refusal below fails: approve never reads the source for an `extends`.
 * The `extensions` feature is switched on HERE (it ships off) by replacing the exported switch.
 */

const h = vi.hoisted(() => ({
  features: {} as Record<string, boolean>,
  zip: new Uint8Array() as Uint8Array,
  isFlipt: vi.fn(),
  getSessionUserById: vi.fn(),
  sources: new Map<string, unknown>(),
}));

vi.mock('~/shared/constants/block-storage.constants', async (importOriginal) => {
  const actual = await importOriginal<typeof StorageConstants>();
  Object.assign(h.features, actual.APP_STORAGE_ENABLED_FEATURES, { extensions: true });
  return { ...actual, APP_STORAGE_ENABLED_FEATURES: h.features };
});
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: h.isFlipt,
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
  listRepoTreeAtRef: vi.fn(async () => new Map()),
  getBlobContent: vi.fn(async () => Buffer.from('')),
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
vi.mock('~/server/services/blocks/app-developer-terms.service', async (importOriginal) => ({
  ...(await importOriginal<typeof AppDeveloperTermsService>()),
  hasAcceptedAppDeveloperTerms: vi.fn(async () => true),
  assertAcceptedAppDeveloperTerms: vi.fn(async () => undefined),
  assertAcceptedAppDeveloperTermsTrpc: vi.fn(async () => undefined),
  assertOwnerAcceptedAppDeveloperTerms: vi.fn(async () => undefined),
  assertListingOwnerAcceptedAppDeveloperTerms: vi.fn(async () => undefined),
}));

const { approveRequest } = await import('~/server/services/blocks/publish-request.service');
const { commitFiles } = await import('~/server/services/blocks/forgejo.service');

const SLUG = 'annotator-8d2e';
const SUBMITTER = 9402;
const MOD = 9;
const RECORDS = {
  visibility: 'private',
  schema: { type: 'object', properties: { title: { type: 'string' } } },
};
const source = (records: Record<string, unknown>) => ({
  blockId: 'notes-app',
  storage: { collections: { records } },
});
const MANIFEST = {
  blockId: SLUG,
  version: '1.0.0',
  name: 'Annotator',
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

function pendingRequest() {
  dbMock.dbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
    id: 'pubreq_ext',
    status: 'pending',
    slug: SLUG,
    version: '1.0.0',
    manifest: structuredClone(MANIFEST),
    bundleKey: 'bundles/ext.zip',
    forgejoCommitSha: null,
    submittedByUserId: SUBMITTER,
    appBlockId: null,
    fileSummary: { files: [], added: [], removed: [], changed: [] },
    deployState: null,
  });
}

const rejection = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error & { problems?: unknown }
  );

const approve = () => approveRequest({ publishRequestId: 'pubreq_ext', reviewerUserId: MOD });

const sourceLookups = () =>
  (dbMock.dbRead.appBlock.findMany.mock.calls as unknown[][])
    .map(([args]) => args as { where?: { blockId?: { in?: string[] }; status?: string } })
    .filter((args) => args.where?.blockId?.in !== undefined)
    .map((args) => args.where);

beforeEach(async () => {
  vi.clearAllMocks();
  h.features.extensions = true;
  h.isFlipt.mockResolvedValue(true);
  h.getSessionUserById.mockImplementation(async (id: number) => ({ id, username: `u${id}` }));
  const zip = new JSZip();
  zip.file('block.manifest.json', JSON.stringify(MANIFEST));
  h.zip = await zip.generateAsync({ type: 'uint8array' });
  dbMock.dbRead.appBlock.findFirst.mockResolvedValue(null);
  dbMock.dbRead.appBlock.findMany.mockImplementation((async (args: {
    where?: { blockId?: { in?: string[] } };
  }) =>
    (args.where?.blockId?.in ?? []).flatMap((blockId) =>
      h.sources.has(blockId) ? [{ blockId, manifest: h.sources.get(blockId) }] : []
    )) as never);
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
  pendingRequest();
});

describe('approveRequest — App Storage extensions', () => {
  it('🔴 refuses when the source has made the collection unexportable since submit', async () => {
    h.sources = new Map([['notes-app', source({ ...RECORDS, exportable: false })]]);
    const err = await rejection(approve());
    expect(err?.name).toBe('StorageExtendsRefusal');
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_exportable' }]);
    expect(sourceLookups()).toEqual([{ blockId: { in: ['notes-app'] }, status: 'approved' }]);
    expect(dbMock.dbWrite.appBlock.create).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.appBlockPublishRequest.update).not.toHaveBeenCalled();
    expect(commitFiles).not.toHaveBeenCalled();
  });

  it('🔴 evaluates the SUBMITTER’s cohort, not the approving moderator’s', async () => {
    h.sources = new Map([['notes-app', source(RECORDS)]]);
    h.isFlipt.mockResolvedValue(false);
    const err = await rejection(approve());
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_in_cohort' }]);
    expect(h.getSessionUserById).toHaveBeenCalledWith(SUBMITTER);
    expect(h.getSessionUserById).not.toHaveBeenCalledWith(MOD);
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
      const approved = { ...MANIFEST, version: '0.9.0' };
      dbMock.dbWrite.appBlock.findFirst.mockResolvedValue({
        id: 'ab_annotator',
        manifest: approved,
      });
      dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValue([
        { id: 'pubreq_prev', manifest: approved },
      ]);
    });

    it.each<[string, Map<string, unknown>]>([
      [
        'the source has since declared a property the extension declares',
        new Map([
          [
            'notes-app',
            source({
              ...RECORDS,
              schema: { type: 'object', properties: { title: {}, rating: {} } },
            }),
          ],
        ]),
      ],
      ['the source app is no longer approved', new Map()],
    ])('🔴 is not refused for its kept extension when %s', async (_label, sources) => {
      h.sources = sources;
      const err = await rejection(approve());
      expect(err?.name).not.toBe('StorageExtendsRefusal');
      // A kept extension does not read the source at all: it changed after the extension was
      // approved, and that is resolved when the two are read together.
      expect(sourceLookups()).toEqual([]);
    });
  });

  // Positive control: the same request against a consistent source passes the extension check.
  // What approve does after that is outside this file; whatever it does, it is not this refusal.
  it('passes a request whose source is approved and exportable', async () => {
    h.sources = new Map([['notes-app', source(RECORDS)]]);
    const err = await rejection(approve());
    expect(err?.name).not.toBe('StorageExtendsRefusal');
    expect(sourceLookups()).toEqual([{ blockId: { in: ['notes-app'] }, status: 'approved' }]);
  });
});
