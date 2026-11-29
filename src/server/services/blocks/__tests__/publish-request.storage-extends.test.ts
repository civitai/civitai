import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ManifestSubmitValidation from '~/server/services/blocks/manifest-submit-validation';
// Submit-time deep manifest validation is pinned in publish-request.submitValidation.test.ts;
// this file's fixtures are not full manifests, so that seam is a no-op here.
vi.mock('~/server/services/blocks/manifest-submit-validation', async (importOriginal) => ({
  ...(await importOriginal<typeof ManifestSubmitValidation>()),
  assertManifestValidAtSubmit: vi.fn(async () => undefined),
}));
import type * as StorageConstants from '~/shared/constants/block-storage.constants';
import type * as FliptClient from '~/server/flipt/client';

/**
 * App Storage EXTENSIONS — the submit check, through the real `submitVersion`.
 *
 * 🔴 THE REGRESSION THIS FILE EXISTS FOR: nothing at submit read the source app's approved
 * manifest or the app's approval history for an `extends`. At origin/main every refusal below
 * fails: the submit resolves and the request is inserted.
 *
 * The `extensions` storage feature is switched on HERE (it ships off) by replacing the exported
 * switch; the author cohort is the real one over a mocked Flipt and session lookup.
 */

const h = vi.hoisted(() => ({
  features: {} as Record<string, boolean>,
  s3Send: vi.fn(),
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
vi.mock('~/utils/bundle-s3', () => ({
  bundleKey: (sha: string) => `bundles/${sha}.zip`,
  getBundleBucket: () => 'bundle-bucket-test',
  getBundleS3Client: () => ({ send: h.s3Send }),
}));
vi.mock('~/server/services/blocks/forgejo.service', () => ({
  ensureReviewRepo: vi.fn().mockResolvedValue(undefined),
  commitFiles: vi.fn().mockResolvedValue(undefined),
  listRepoTreeAtRef: vi.fn(async () => new Map()),
  getBlobContent: vi.fn(async () => Buffer.from('')),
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

// Only the service under test is imported, so at origin/main this file still loads and each
// refusal fails on BEHAVIOUR (the submit resolves), not on a missing module.
const { submitVersion } = await import('~/server/services/blocks/publish-request.service');

const SLUG = 'annotator-4b1c';
const AUTHOR = 9301;
const EXT = { from: 'notes-app', collection: 'records' };
const READ_IMPORT = { from: 'notes-app', collections: ['records'], access: 'read' };
const SOURCE = {
  blockId: 'notes-app',
  storage: {
    collections: {
      records: {
        visibility: 'private',
        schema: { type: 'object', properties: { title: { type: 'string' } } },
      },
    },
  },
};
/** The approved version 1 of this app: `cards` only, never an extension. */
const V1_MANIFEST = {
  blockId: SLUG,
  version: '1.0.0',
  storage: { collections: { cards: { visibility: 'private' } } },
};

async function bundle(storageDecl: unknown): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'block.manifest.json',
    JSON.stringify({
      blockId: SLUG,
      version: '2.0.0',
      name: 'Annotator',
      contentRating: 'g',
      scopes: ['apps:storage', 'apps:storage:import'],
      scopeJustifications: {
        'apps:storage:import': 'Reads the notes you keep in Notes to annotate them',
      },
      storage: storageDecl,
    })
  );
  zip.file('index.html', '<!doctype html><html><body>notes</body></html>');
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
}

const submit = async (collections: Record<string, unknown>) =>
  submitVersion({
    bundleBuffer: await bundle({ collections, imports: [READ_IMPORT] }),
    submittedByUserId: AUTHOR,
    submitterIsModerator: true,
  });

const rejection = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error & { problems?: unknown }
  );

/** The source lookups `storage-extends.ts` made (other `appBlock.findMany` reads are ignored). */
const sourceLookups = () =>
  (dbMock.dbRead.appBlock.findMany.mock.calls as unknown[][])
    .map(([args]) => args as { where?: { blockId?: { in?: string[] }; status?: string } })
    .filter((args) => args.where?.blockId?.in !== undefined)
    .map((args) => args.where);

function expectNothingWritten() {
  expect(h.s3Send).not.toHaveBeenCalled();
  expect(dbMock.dbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.features.extensions = true;
  h.sources = new Map([['notes-app', SOURCE]]);
  h.isFlipt.mockResolvedValue(true);
  h.getSessionUserById.mockImplementation(async (id: number) => ({
    id,
    username: `u${id}`,
    isModerator: false,
  }));
  h.s3Send.mockResolvedValue({});
  dbMock.dbRead.appBlock.findFirst.mockResolvedValue({ id: 'ab_annotator', appId: 'appblk-a' });
  dbMock.dbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: AUTHOR } });
  dbMock.dbRead.appBlock.findMany.mockImplementation((async (args: {
    where?: { blockId?: { in?: string[] } };
  }) =>
    (args.where?.blockId?.in ?? []).flatMap((blockId) =>
      h.sources.has(blockId) ? [{ blockId, manifest: h.sources.get(blockId) }] : []
    )) as never);
  dbMock.dbRead.appListing.findFirst.mockResolvedValue(null);
  dbMock.dbRead.appListingPublishRequest.findFirst.mockResolvedValue(null);
  dbMock.dbRead.appBlockPublishRequest.findFirst.mockImplementation((async (args: {
    where: { status?: string };
  }) =>
    args.where.status === 'approved'
      ? { manifest: V1_MANIFEST, fileSummary: { files: [] } }
      : null) as never);
  dbMock.dbWrite.appBlock.findFirst.mockResolvedValue({
    id: 'ab_annotator',
    manifest: V1_MANIFEST,
  });
  dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValue([
    { id: 'pubreq_v1', manifest: V1_MANIFEST },
  ]);
  dbMock.dbWrite.appBlockPublishRequest.findFirst.mockResolvedValue(null);
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
});

describe('submitVersion — App Storage extensions', () => {
  it('🔴 refuses an extension whose source app has no approved version', async () => {
    h.sources = new Map();
    const err = await rejection(
      submit({ cards: { visibility: 'private' }, notes: { visibility: 'private', extends: EXT } })
    );
    expect(err?.name).toBe('StorageExtendsRefusal');
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_base_not_found' }]);
    // The source is read as APPROVED, by its blockId.
    expect(sourceLookups()).toEqual([{ blockId: { in: ['notes-app'] }, status: 'approved' }]);
    expectNothingWritten();
  });

  it('🔴 refuses adding extends to a collection an approved version declared without it', async () => {
    const err = await rejection(submit({ cards: { visibility: 'private', extends: EXT } }));
    expect(err?.problems).toEqual([{ collection: 'cards', reason: 'extends_immutable' }]);
    expectNothingWritten();
  });

  it('🔴 refuses a new extension from a submitter outside the extensions cohort', async () => {
    h.isFlipt.mockResolvedValue(false);
    const err = await rejection(
      submit({ cards: { visibility: 'private' }, notes: { visibility: 'private', extends: EXT } })
    );
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_in_cohort' }]);
    expect(h.isFlipt).toHaveBeenCalledWith(
      'app-blocks-storage-extensions',
      String(AUTHOR),
      expect.objectContaining({ userId: String(AUTHOR) })
    );
    expectNothingWritten();
  });

  it('🔴 refuses an extension whose schema declares a property the source collection declares', async () => {
    const err = await rejection(
      submit({
        cards: { visibility: 'private' },
        notes: {
          visibility: 'private',
          extends: EXT,
          schema: { type: 'object', properties: { title: { type: 'string' } } },
        },
      })
    );
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_property_collision' }]);
    expectNothingWritten();
  });

  it('🔴 refuses an extension of a collection that is itself an extension', async () => {
    h.sources = new Map([
      [
        'notes-app',
        {
          blockId: 'notes-app',
          storage: {
            collections: {
              records: {
                visibility: 'private',
                extends: { from: 'root-app', collection: 'items' },
              },
            },
            imports: [{ from: 'root-app', collections: ['items'], access: 'read' }],
          },
        },
      ],
    ]);
    const err = await rejection(
      submit({ cards: { visibility: 'private' }, notes: { visibility: 'private', extends: EXT } })
    );
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_chain' }]);
    expectNothingWritten();
  });

  it('refuses an extension while the feature is off, as not available', async () => {
    h.features.extensions = false;
    const err = await rejection(
      submit({ cards: { visibility: 'private' }, notes: { visibility: 'private', extends: EXT } })
    );
    expect(err?.problems).toEqual([{ collection: 'notes', reason: 'extends_not_available' }]);
    expectNothingWritten();
  });

  describe('an app whose approved version already extends the source', () => {
    // Same declaration in the approved version and the submission, so no other check moves.
    const NOTES = {
      visibility: 'private',
      extends: EXT,
      schema: { type: 'object', properties: { rating: {} } },
    };
    beforeEach(() => {
      const approved = {
        ...V1_MANIFEST,
        storage: {
          collections: { cards: { visibility: 'private' }, notes: NOTES },
          imports: [READ_IMPORT],
        },
      };
      dbMock.dbRead.appBlockPublishRequest.findFirst.mockImplementation((async (args: {
        where: { status?: string };
      }) =>
        args.where.status === 'approved'
          ? { manifest: approved, fileSummary: { files: [] } }
          : null) as never);
      dbMock.dbWrite.appBlock.findFirst.mockResolvedValue({
        id: 'ab_annotator',
        manifest: approved,
      });
      dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValue([
        { id: 'pubreq_v1', manifest: approved },
      ]);
    });

    it.each<[string, Map<string, unknown>]>([
      [
        'the source has since declared a property the extension declares',
        new Map([
          [
            'notes-app',
            {
              ...SOURCE,
              storage: {
                collections: {
                  records: {
                    visibility: 'private',
                    schema: { type: 'object', properties: { title: {}, rating: {} } },
                  },
                },
              },
            },
          ],
        ]),
      ],
      ['the source app is no longer approved', new Map()],
    ])('🔴 can still ship a new version when %s', async (_label, sources) => {
      h.sources = sources;
      await expect(
        submit({ cards: { visibility: 'private' }, notes: NOTES })
      ).resolves.toBeDefined();
      expect(dbMock.dbWrite.appBlockPublishRequest.create).toHaveBeenCalledTimes(1);
    });
  });

  // Positive control: the same submit with a valid extension is queued.
  it('queues a version adding a new collection that extends an approved, exportable source', async () => {
    await expect(
      submit({ cards: { visibility: 'private' }, notes: { visibility: 'private', extends: EXT } })
    ).resolves.toBeDefined();
    expect(sourceLookups()).toEqual([{ blockId: { in: ['notes-app'] }, status: 'approved' }]);
    expect(dbMock.dbWrite.appBlockPublishRequest.create).toHaveBeenCalledTimes(1);
  });
});
