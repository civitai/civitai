import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as HotReads5 from '@civitai/db-queries/hot-reads-5';
import type * as HotReads6 from '@civitai/db-queries/hot-reads-6';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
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
  vi.clearAllMocks();
  for (const mock of [
    versionRead,
    listDownloadFiles,
    dbMock.dbRead.modelFile.findMany,
    dbMock.dbRead.$queryRaw,
    dbMock.dbRead.bounty.findUnique,
    dbMock.dbRead.bountyEntry.findUnique,
    dbMock.dbRead.bountyBenefactor.findUnique,
  ])
    mock.mockReset();
  installFakeCacheRedis();
  dbMock.dbRead.modelFile.findMany.mockResolvedValue([]);
  blockedBy();
  attached('Article');
});

// Read rules for attachment downloads: civitai/civitai#11674.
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

// Read rules for attachment downloads: civitai/civitai#11674.
describe('getFileWithPermission for a bounty', () => {
  beforeEach(() => attached('Bounty'));

  it('serves a public bounty, refuses a Private one to a stranger', async () => {
    bounty({ availability: 'Public', userId: OWNER });
    expect(await read({ userId: STRANGER })).toEqual(file('Bounty'));
    bounty({ availability: 'Private', userId: OWNER });
    expect(await read({ userId: STRANGER })).toBeNull();
    expect(await read({ userId: OWNER })).toEqual(file('Bounty'));
  });

  it("refuses the owner's Private bounty file without the owner's view (a scoped key)", async () => {
    bounty({ availability: 'Private', userId: OWNER });
    expect(await read({ userId: OWNER, ownerView: false })).toBeNull();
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

// Read rules for attachment downloads: civitai/civitai#11674.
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

  it('keeps serving the entry to a benefactor who awarded it, after the entrant blocks them', async () => {
    bountyEntry('Public');
    blockedBy(ENTRANT);
    dbMock.dbRead.bountyBenefactor.findUnique.mockResolvedValue({ awardedToId: 7 } as never);
    expect(await read({ userId: OWNER })).toEqual(file('BountyEntry'));
    dbMock.dbRead.bountyBenefactor.findUnique.mockResolvedValue({ awardedToId: 8 } as never);
    expect(await read({ userId: OWNER })).toBeNull();
  });

  it('keeps serving the entry to its entrant and an awarding benefactor when the bounty owner blocks them', async () => {
    bountyEntry('Public');
    blockedBy(OWNER);
    expect(await read({ userId: ENTRANT })).toEqual(file('BountyEntry'));
    dbMock.dbRead.bountyBenefactor.findUnique.mockResolvedValue({ awardedToId: 7 } as never);
    expect(await read({ userId: STRANGER })).toEqual(file('BountyEntry'));
    dbMock.dbRead.bountyBenefactor.findUnique.mockResolvedValue({ awardedToId: 8 } as never);
    expect(await read({ userId: STRANGER })).toBeNull();
  });

  it("refuses an entry on the owner's Private bounty without the owner's view (a scoped key)", async () => {
    bountyEntry('Private');
    expect(await read({ userId: OWNER, ownerView: false })).toBeNull();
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

// Read rules for attachment downloads: civitai/civitai#11674.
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

  const MODEL_FILE_URL = `https://civitai-modelfiles.s3.us-west-004.backblazeb2.com/${MODEL_KEY}`;
  type FileWhere = {
    OR: { url: { endsWith: string } }[];
    modelVersionId?: number;
    modelVersion?: { model: { userId: number } };
  };

  /**
   * An entry by ENTRANT whose file is stored at `url`, while model file 55 sits at MODEL_FILE_URL on
   * version 5 of ENTRANT's model. The model file read answers only a query scoped to that owner or
   * version, as the database would.
   */
  function entryOfModelFile(
    url: string,
    version: Record<string, unknown> = {},
    modelFileUrl = MODEL_FILE_URL
  ) {
    bountyEntry('Public', url);
    dbMock.dbRead.modelFile.findMany.mockImplementation((async ({ where }: { where: FileWhere }) =>
      (where.modelVersion?.model.userId === ENTRANT || where.modelVersionId === 5) &&
      where.OR.some(({ url }) => modelFileUrl.endsWith(url.endsWith))
        ? [{ id: 55, url: modelFileUrl, modelVersionId: 5 }]
        : []) as never);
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
      modelMode: null,
      modelNsfw: false,
      modelAvailability: 'Public',
      modelPoi: false,
      ...version,
    });
    listDownloadFiles.mockResolvedValue([
      { id: 55, url: modelFileUrl, name: 'w', type: 'Model', metadata: {}, sizeKB: 1, hashes: [] },
    ]);
    // The entry's earned buzz, then the version's availability.
    dbMock.dbRead.$queryRaw
      .mockResolvedValueOnce([{ id: 7, awardedUnitAmount: 0 }] as never)
      .mockResolvedValueOnce([{ entityId: 5, userId: ENTRANT, availability: 'Public' }] as never);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ url: 'https://signed', urlExpiryDate: new Date() }))
    );
  }

  it.each([
    ['current', `${B2}/${MODEL_KEY}`],
    ['percent-encoded', `${B2}/${MODEL_KEY.replaceAll('/', '%2F')}`],
  ])('serves a bounty entry file that is a servable model file, at its %s key', async (_, url) => {
    entryOfModelFile(url);
    expect(await read({ userId: STRANGER })).toEqual(file('BountyEntry', url));
    expect(versionRead).toHaveBeenCalledWith(expect.anything(), 5);
  });

  it.each<[string, Record<string, unknown>]>([
    ['taken down', { modelMode: 'TakenDown' }],
    ['unpublished', { status: 'Draft', modelStatus: 'Draft' }],
  ])('refuses a bounty entry file that is a %s model file', async (_, version) => {
    entryOfModelFile(`${B2}/${MODEL_KEY}`, version);
    expect(await read({ userId: STRANGER })).toBeNull();
  });

  it("finds a pre-2023 key's model file among its owner's models", async () => {
    const legacyKey = `${ENTRANT}/model/${MODEL_KEY.split('/').pop()}`;
    entryOfModelFile(
      `${B2}/${legacyKey}`,
      { modelMode: 'TakenDown' },
      `https://civitai-modelfiles.s3.us-west-004.backblazeb2.com/${legacyKey}`
    );
    expect(await read({ userId: STRANGER })).toBeNull();
  });

  it('finds a model file stored under an encoded name', async () => {
    const key = 'model/40/my%20weights.safetensors';
    entryOfModelFile(
      `${B2}/model/40/my weights.safetensors`,
      { modelMode: 'TakenDown' },
      `https://civitai-modelfiles.s3.us-west-004.backblazeb2.com/${key}`
    );
    expect(await read({ userId: STRANGER })).toBeNull();
  });

  it('finds a model file uploaded as `default`, and refuses it on an article', async () => {
    const key = `default/${ENTRANT}/${MODEL_KEY.split('/').pop()}`;
    const modelFileUrl = `https://civitai-modelfiles.s3.us-west-004.backblazeb2.com/${key}`;
    entryOfModelFile(`${B2}/${key}`, { modelMode: 'TakenDown' }, modelFileUrl);
    expect(await read({ userId: STRANGER })).toBeNull();
    article({});
    attached('Article', `${B2}/${key}`);
    expect(await read({ userId: STRANGER })).toBeNull();
  });

  it.each([
    ['a dot segment', `${B2}/default/${ENTRANT}/..%2F..%2F${MODEL_KEY}`],
    ['a separator encoded twice', `${B2}/default/${ENTRANT}/x%252F..%252F..%252F${MODEL_KEY}`],
    ['an empty segment', `${B2}/default/${ENTRANT}//${MODEL_KEY.split('/').pop()}`],
  ])('refuses an entry file whose key storage could read differently: %s', async (_, url) => {
    entryOfModelFile(url, { modelMode: 'TakenDown' });
    expect(await read({ userId: STRANGER })).toBeNull();
  });

  it('serves under the entry rules a model-space file that is no model file', async () => {
    const other = `${B2}/model/${ENTRANT}/other/${MODEL_KEY.split('/').pop()}`;
    entryOfModelFile(other, { modelMode: 'TakenDown' });
    expect(await read({ userId: STRANGER })).toEqual(file('BountyEntry', other));
    expect(versionRead).not.toHaveBeenCalled();
  });
});

it('refuses a file of an unknown entity type', async () => {
  attached('Something');
  expect(await read({ userId: MOD, isModerator: true })).toBeNull();
});
