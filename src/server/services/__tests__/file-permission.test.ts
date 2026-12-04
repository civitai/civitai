import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as HotReads5 from '@civitai/db-queries/hot-reads-5';
import type * as HotReads6 from '@civitai/db-queries/hot-reads-6';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getFileWithPermission } from '~/server/services/file.service';

// The model version a model file belongs to, and its files, as the download gate reads them.
const { versionRead, listDownloadFiles } = vi.hoisted(() => ({
  versionRead: vi.fn(),
  listDownloadFiles: vi.fn(),
}));
vi.mock('@civitai/db-queries/hot-reads-5', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads5>()),
  getModelVersionForFile: versionRead,
}));
vi.mock('@civitai/db-queries/hot-reads-6', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads6>()),
  listDownloadFiles,
}));

const OWNER = 10;
const STRANGER = 20;
const MOD = 30;
const ENTRANT = 40;
const ATTACHMENT =
  'https://uploads.example.com/default/10/notes.0123456789abcdef0123456789abcdef.pdf';
const file = (entityType: string, url = ATTACHMENT) => ({
  url,
  name: 'n',
  metadata: {},
  entityId: 7,
  entityType,
});

type Viewer = { userId?: number; isModerator?: boolean; ownerView?: boolean };
const read = (viewer: Viewer) =>
  getFileWithPermission({
    fileId: 1,
    ownerView: true,
    redCapable: false,
    attribution: { caller: 'download-route', actor: 'user' },
    ...viewer,
  });

const liveArticle = {
  availability: 'Public',
  userId: OWNER,
  nsfwLevel: 1,
  publishedAt: new Date('2026-01-01'),
  status: 'Published',
  ingestion: 'Scanned',
};
const article = (row: Partial<typeof liveArticle> | null) =>
  dbMock.dbRead.article.findUnique.mockResolvedValue(
    (row ? { ...liveArticle, ...row } : null) as never
  );
const bounty = (row: { availability: string; userId: number } | null) =>
  dbMock.dbRead.bounty.findUnique.mockResolvedValue(row as never);
const attached = (entityType: string, url?: string) =>
  dbMock.dbRead.file.findUnique.mockResolvedValue(file(entityType, url) as never);
/** Users who block the viewer (the block cache refills from the primary). */
const blockedBy = (...ids: number[]) =>
  dbMock.dbWrite.$queryRaw.mockResolvedValue(ids.map((id) => ({ id, username: null })) as never);

/** A bounty entry by ENTRANT on a bounty by OWNER, with one free file, id 1. */
function bountyEntry(bountyAvailability: string, url = ATTACHMENT) {
  attached('BountyEntry', url);
  const entry = { id: 7, userId: ENTRANT, bountyId: 3 };
  dbMock.dbRead.bountyEntry.findUnique.mockResolvedValue({
    ...entry,
    bounty: { availability: bountyAvailability, userId: OWNER },
  } as never);
  dbMock.dbRead.bountyEntry.findUniqueOrThrow.mockResolvedValue(entry as never);
  dbMock.dbRead.file.findMany.mockResolvedValue([
    { id: 1, name: 'n', url, sizeKB: 1, metadata: {}, entityId: 7 },
  ] as never);
  dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: 7, awardedUnitAmount: 0 }] as never);
}

beforeEach(() => {
  blockedBy();
  attached('Article');
});

describe('getFileWithPermission for an article', () => {
  it.each<[string, Viewer]>([
    ['signed out', {}],
    ['another viewer', { userId: STRANGER }],
  ])('refuses a Private article to %s', async (_, viewer) => {
    article({ availability: 'Private' });
    expect(await read(viewer)).toBeNull();
  });

  it.each<[string, Viewer]>([
    ['the owner', { userId: OWNER }],
    ['a moderator', { userId: MOD, isModerator: true }],
  ])('serves a Private article to %s', async (_, viewer) => {
    article({ availability: 'Private' });
    expect(await read(viewer)).toEqual(file('Article'));
  });

  it("refuses the owner's Private article file without the owner's view (a scoped key)", async () => {
    article({ availability: 'Private' });
    expect(await read({ userId: OWNER, ownerView: false })).toBeNull();
  });

  it('serves a live public article to anyone', async () => {
    article({});
    expect(await read({})).toEqual(file('Article'));
  });

  it.each<[string, Partial<typeof liveArticle>]>([
    ['a draft', { publishedAt: null as never, status: 'Draft' }],
    ['an unpublished article', { status: 'Unpublished' }],
    ['an article held for a violation', { status: 'UnpublishedViolation' }],
    ['an article whose images are blocked', { ingestion: 'Blocked' }],
  ])('refuses %s to a stranger but not its author', async (_, row) => {
    article(row);
    expect(await read({ userId: STRANGER })).toBeNull();
    expect(await read({ userId: OWNER })).toEqual(file('Article'));
  });

  it('refuses a viewer the author blocks', async () => {
    article({});
    blockedBy(OWNER);
    expect(await read({ userId: STRANGER })).toBeNull();
  });

  it('serves a missing article to moderators only', async () => {
    article(null);
    expect(await read({ userId: STRANGER })).toBeNull();
    expect(await read({ userId: MOD, isModerator: true })).toEqual(file('Article'));
  });
});

describe('getFileWithPermission for a bounty', () => {
  beforeEach(() => attached('Bounty'));

  it('serves a public bounty, refuses a Private one to a stranger', async () => {
    bounty({ availability: 'Public', userId: OWNER });
    expect(await read({ userId: STRANGER })).toEqual(file('Bounty'));
    bounty({ availability: 'Private', userId: OWNER });
    expect(await read({ userId: STRANGER })).toBeNull();
    expect(await read({ userId: OWNER })).toEqual(file('Bounty'));
  });

  it('serves a missing bounty to moderators only', async () => {
    bounty(null);
    expect(await read({ userId: STRANGER })).toBeNull();
    expect(await read({ userId: MOD, isModerator: true })).toEqual(file('Bounty'));
  });

  it('refuses a viewer the bounty owner blocks', async () => {
    bounty({ availability: 'Public', userId: OWNER });
    blockedBy(OWNER);
    expect(await read({ userId: STRANGER })).toBeNull();
  });
});

describe('getFileWithPermission for a bounty entry', () => {
  it("serves an entry's unlocked file", async () => {
    bountyEntry('Public');
    expect(await read({ userId: STRANGER })).toEqual(file('BountyEntry'));
  });

  it('refuses an entry on a Private bounty to a stranger, not to a moderator', async () => {
    bountyEntry('Private');
    expect(await read({ userId: STRANGER })).toBeNull();
    expect(await read({ userId: MOD, isModerator: true })).toEqual(file('BountyEntry'));
  });

  it.each([
    ['the bounty owner', OWNER],
    ['the entrant', ENTRANT],
  ])('refuses a viewer %s blocks', async (_, blocker) => {
    bountyEntry('Public');
    blockedBy(blocker);
    expect(await read({ userId: STRANGER })).toBeNull();
  });
});

describe('getFileWithPermission for a file stored where model files live', () => {
  afterEach(() => vi.unstubAllGlobals());
  const MODEL_KEY = 'model/40/weights.0123456789abcdef0123456789abcdef.safetensors';
  const B2 = 'https://s3.us-west-004.backblazeb2.com/civitai-modelfiles';

  it.each([
    ['our storage', `${B2}/${MODEL_KEY}`],
    ['a foreign host', `https://elsewhere.example.com/${MODEL_KEY}`],
    ['the pre-2023 layout', `${B2}/40/model/weights.safetensors`],
  ])('refuses it on a public article or bounty, on %s', async (_, url) => {
    article({});
    bounty({ availability: 'Public', userId: OWNER });
    for (const entityType of ['Article', 'Bounty']) {
      attached(entityType, url);
      expect(await read({ userId: STRANGER })).toBeNull();
      expect(await read({ userId: MOD, isModerator: true })).toBeNull();
    }
  });

  /** The entry's file is also model file 55 on a published version of ENTRANT's model. */
  function entryOfModelFile(mode: string | null) {
    bountyEntry('Public', `${B2}/${MODEL_KEY}`);
    dbMock.dbRead.modelFile.findMany.mockResolvedValue([
      {
        id: 55,
        url: `https://civitai-modelfiles.s3.us-west-004.backblazeb2.com/${MODEL_KEY}`,
        modelVersionId: 5,
      },
    ] as never);
    versionRead.mockResolvedValue({
      id: 5,
      status: 'Published',
      name: 'v1',
      baseModel: 'SD 1.5',
      requireAuth: false,
      usageControl: 'Download',
      trainedWords: [],
      createdAt: new Date('2026-01-01'),
      modelId: 50,
      modelName: 'm',
      modelType: 'Checkpoint',
      modelPublishedAt: new Date('2026-01-01'),
      modelStatus: 'Published',
      modelUserId: ENTRANT,
      modelMode: mode,
      modelNsfw: false,
      modelAvailability: 'Public',
      modelPoi: false,
    });
    listDownloadFiles.mockResolvedValue([
      {
        id: 55,
        url: `${B2}/${MODEL_KEY}`,
        name: 'w',
        type: 'Model',
        metadata: {},
        sizeKB: 1,
        hashes: [],
      },
    ]);
    // One raw-read row answers both the entry's earned buzz and the version's availability.
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      { id: 7, awardedUnitAmount: 0, entityId: 5, userId: ENTRANT, availability: 'Public' },
    ] as never);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ url: 'https://signed', urlExpiryDate: new Date() }))
    );
  }

  it('serves a bounty entry file that is a servable model file', async () => {
    entryOfModelFile(null);
    expect(await read({ userId: STRANGER })).toEqual(file('BountyEntry', `${B2}/${MODEL_KEY}`));
    expect(versionRead).toHaveBeenCalledWith(expect.anything(), 5);
  });

  it('refuses a bounty entry file that is a taken-down model file', async () => {
    entryOfModelFile('TakenDown');
    expect(await read({ userId: STRANGER })).toBeNull();
    expect(dbMock.dbRead.modelFile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ modelVersion: { model: { userId: ENTRANT } } }),
      })
    );
  });
});

it('refuses a file of an unknown entity type', async () => {
  attached('Something');
  expect(await read({ userId: MOD, isModerator: true })).toBeNull();
});
