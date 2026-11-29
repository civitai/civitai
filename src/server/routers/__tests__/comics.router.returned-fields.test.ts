import { describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel, OnboardingSteps } from '~/server/common/enums';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import { comicsRouter, getOrchestratorErrorMessage } from '../comics.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const OWNER = 5;
const MODERATOR = 6;
const OTHER = 7;

const imageRow = (url: string, nsfwLevel: number, userId = OWNER, id = 0) => ({
  id,
  url,
  nsfwLevel,
  userId,
  modelRestricted: false,
  blockedFor: null,
  needsReview: null,
  ingestion: ImageIngestionStatus.Scanned,
});

const storedMetadata = (sourceImageUrl: string) => ({
  enhanceEnabled: true,
  useContext: false,
  referencePanelId: 3,
  includePreviousImage: true,
  quantity: 2,
  selectedImageIds: [11, 12],
  blockedReason: 'canUpgrade',
  sourceImageUrl,
  previousPanelImageUrl: 'prev-key',
  referencePanelImageUrl: 'ref-panel-key',
  layoutImagePath: 'layout-key',
  referenceImages: [{ url: 'ref-key', width: 1, height: 1 }],
  previousPanelPrompt: 'p',
  somethingNew: 'x',
  generationParams: {
    engine: 'e',
    baseModel: 'b',
    checkpointVersionId: 9,
    width: 512,
    height: 768,
    prompt: 'a',
    negativePrompt: '',
    images: ['nested-key'],
    extra: { url: 'nested-url' },
  },
  candidateImages: [
    'plain-key',
    { key: 'cand-key', nsfwLevel: 1 },
    {
      requiresUnlock: true,
      blockedReason: 'canUpgrade',
      blurredPreviewUrl: 'blur-url',
      key: 'locked-key',
      nsfwLevel: 8,
    },
  ],
});

async function panelMetadataFor(
  viewer: { id: number; isModerator: boolean },
  {
    source = 'source-key',
    rows = [imageRow('source-key', NsfwLevel.PG)],
    isGreen = false,
    selectedRows = [imageRow('a', NsfwLevel.PG, OWNER, 11), imageRow('b', NsfwLevel.PG, OWNER, 12)],
    metadata = storedMetadata(source) as Record<string, unknown>,
  } = {}
) {
  dbMock.dbWrite.comicProject.findUnique.mockResolvedValue({ id: 3, userId: OWNER } as never);
  dbMock.dbWrite.comicChapter.findUnique.mockResolvedValue({
    projectId: 3,
    position: 0,
    nsfwLevel: 1,
    panels: [{ id: 1, imageUrl: null, image: null, metadata }],
  } as never);
  dbMock.dbWrite.image.findMany.mockImplementation((async (args: { where: { id?: unknown } }) =>
    args.where.id ? selectedRows : rows) as never);
  const caller = comicsRouter.createCaller({
    user: { ...viewer, onboarding: OnboardingSteps.Buzz, muted: false },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: { trpcFlagGuardPerRequest: true, comicCreator: true, isGreen },
    req: undefined,
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    track: {},
    ip: '127.0.0.1',
  } as never);
  const chapter = await caller.getChapter({ projectId: 3, chapterPosition: 0 });
  return chapter.panels[0].metadata as Record<string, unknown>;
}

const owner = { id: OWNER, isModerator: false };
const moderator = { id: MODERATOR, isModerator: true };

describe('getChapter returned fields', () => {
  it('returns the listed fields to the owner', async () => {
    expect(await panelMetadataFor(owner)).toEqual({
      enhanceEnabled: true,
      useContext: false,
      referencePanelId: 3,
      includePreviousImage: true,
      quantity: 2,
      selectedImageIds: [11, 12],
      blockedReason: 'canUpgrade',
      sourceImageUrl: 'source-key',
      hasSourceImage: true,
      generationParams: {
        engine: 'e',
        baseModel: 'b',
        checkpointVersionId: 9,
        width: 512,
        height: 768,
        prompt: 'a',
        negativePrompt: '',
      },
      candidateImages: [
        { key: 'plain-key', nsfwLevel: null },
        { key: 'cand-key', nsfwLevel: 1 },
        { requiresUnlock: true, blockedReason: 'canUpgrade', nsfwLevel: 8 },
      ],
    });
  });

  it('returns the listed candidate fields to another viewer', async () => {
    expect((await panelMetadataFor(moderator)).candidateImages).toEqual([
      { nsfwLevel: null },
      { nsfwLevel: 1 },
      { requiresUnlock: true, blockedReason: 'canUpgrade', nsfwLevel: 8 },
    ]);
  });

  it('returns the source field to a moderator when its image may be shown', async () => {
    expect((await panelMetadataFor(moderator)).sourceImageUrl).toBe('source-key');
  });

  it('returns the source field to the uploader only, by the shared visibility rule', async () => {
    const rows = [imageRow('source-key', NsfwLevel.Blocked, OWNER)];
    expect((await panelMetadataFor(moderator, { rows })).sourceImageUrl).toBeUndefined();
    expect((await panelMetadataFor(owner, { rows })).sourceImageUrl).toBe('source-key');
  });

  it('withholds the source field when no image row matches', async () => {
    expect((await panelMetadataFor(owner, { rows: [] })).sourceImageUrl).toBeUndefined();
  });

  it('withholds the source field when any matching row may not be shown', async () => {
    const rows = [
      imageRow('source-key', NsfwLevel.PG),
      imageRow('source-key', NsfwLevel.Blocked, OTHER),
    ];
    expect((await panelMetadataFor(owner, { rows })).sourceImageUrl).toBeUndefined();
  });

  it('withholds the source field by level on the green site', async () => {
    const rows = [imageRow('source-key', NsfwLevel.R)];
    expect((await panelMetadataFor(owner, { rows, isGreen: true })).sourceImageUrl).toBeUndefined();
    expect((await panelMetadataFor(owner, { rows })).sourceImageUrl).toBe('source-key');
  });

  it('says a source exists when its url is withheld', async () => {
    const metadata = await panelMetadataFor(owner, { rows: [] });
    expect(metadata.hasSourceImage).toBe(true);
    expect(metadata).not.toHaveProperty('sourceImageUrl');
  });

  // Green-site policy (civitai/civitai#10848): an owner sees their own unrated image; their own rated-mature one stays withheld, and a candidate the domain does not show is a locked siteRestricted slot.
  it('gives the owner on the green site a key only for a candidate rated safe, locking the rest', async () => {
    expect((await panelMetadataFor(owner, { isGreen: true })).candidateImages).toEqual([
      { requiresUnlock: true, blockedReason: 'siteRestricted', nsfwLevel: null },
      { key: 'cand-key', nsfwLevel: 1 },
      { requiresUnlock: true, blockedReason: 'canUpgrade', nsfwLevel: 8 },
    ]);
  });

  it('returns only the selected ids whose image may be shown', async () => {
    const selectedRows = [
      imageRow('a', NsfwLevel.PG, OWNER, 11),
      imageRow('b', NsfwLevel.Blocked, OTHER, 12),
    ];
    expect((await panelMetadataFor(owner, { selectedRows })).selectedImageIds).toEqual([11]);
    expect((await panelMetadataFor(owner, { selectedRows: [] })).selectedImageIds).toEqual([]);
  });

  it('says the selection was withheld when every selected image is, instead of returning one that reads as all', async () => {
    const withheld = await panelMetadataFor(owner, { selectedRows: [] });
    expect(withheld.selectedImageIds).toEqual([]);
    expect(withheld.selectionWithheld).toBe(true);
    const partly = await panelMetadataFor(owner, {
      selectedRows: [imageRow('a', NsfwLevel.PG, OWNER, 11)],
    });
    expect(partly.selectedImageIds).toEqual([11]);
    expect(partly).not.toHaveProperty('selectionWithheld');
    const none = await panelMetadataFor(owner, { metadata: { selectedImageIds: [] } });
    expect(none).not.toHaveProperty('selectionWithheld');
  });

  // Green-site policy (civitai/civitai#10848): an owner sees their own unrated image; their own rated-mature one stays withheld, and a candidate the domain does not show is a locked siteRestricted slot.
  it('returns no selected id on the green site whose image is rated above it', async () => {
    const selectedRows = [
      imageRow('a', NsfwLevel.PG, OWNER, 11),
      imageRow('b', NsfwLevel.R, OWNER, 12),
    ];
    const metadata = await panelMetadataFor(owner, { selectedRows, isGreen: true });
    expect(metadata.selectedImageIds).toEqual([11]);
  });

  it('looks up at most the allowed number of valid selected ids', async () => {
    const many = Array.from({ length: 150 }, (_, i) => i + 1);
    dbMock.dbWrite.image.findMany.mockClear();
    await panelMetadataFor(owner, { metadata: { selectedImageIds: [-1, 2 ** 31, 1.5, ...many] } });
    const byId = dbMock.dbWrite.image.findMany.mock.calls
      .map((c) => (c[0] as { where: { id?: { in: number[] } } }).where.id?.in)
      .find(Boolean);
    expect(byId).toEqual(many.slice(0, 100));
  });

  // Green-site policy (civitai/civitai#10848): an owner sees their own unrated image; their own rated-mature one stays withheld, and a candidate the domain does not show is a locked siteRestricted slot.
  it('gives no key on the green site for a candidate whose image row is rated above it', async () => {
    const metadata = await panelMetadataFor(owner, {
      isGreen: true,
      metadata: { candidateImages: [{ key: 'cand-key', nsfwLevel: 1 }] },
      rows: [imageRow('cand-key', NsfwLevel.R)],
    });
    expect(metadata.candidateImages).toEqual([{ nsfwLevel: 1 }]);
    const red = await panelMetadataFor(owner, {
      metadata: { candidateImages: [{ key: 'cand-key', nsfwLevel: 1 }] },
      rows: [imageRow('cand-key', NsfwLevel.R)],
    });
    expect(red.candidateImages).toEqual([{ key: 'cand-key', nsfwLevel: 1 }]);
  });

  it('says no source exists when none was stored', async () => {
    expect((await panelMetadataFor(owner, { source: '' })).hasSourceImage).toBe(false);
  });
});

type PanelFields = Record<string, unknown>;

async function chapterPanelFor(
  viewer: { id: number; isModerator: boolean },
  { isGreen = false, panel = {} }: { isGreen?: boolean; panel?: PanelFields } = {}
) {
  dbMock.dbWrite.comicProject.findUnique.mockResolvedValue({ id: 3, userId: OWNER } as never);
  dbMock.dbWrite.comicChapter.findUnique.mockResolvedValue({
    projectId: 3,
    position: 0,
    nsfwLevel: 1,
    panels: [
      {
        id: 1,
        imageUrl: null,
        imageId: null,
        image: null,
        errorMessage: null,
        metadata: null,
        ...panel,
      },
    ],
  } as never);
  dbMock.dbWrite.image.findMany.mockResolvedValue([] as never);
  const caller = comicsRouter.createCaller({
    user: { ...viewer, onboarding: OnboardingSteps.Buzz, muted: false },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: { trpcFlagGuardPerRequest: true, comicCreator: true, isGreen },
    req: undefined,
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    track: {},
    ip: '127.0.0.1',
  } as never);
  const chapter = await caller.getChapter({ projectId: 3, chapterPosition: 0 });
  return chapter.panels[0] as PanelFields;
}

describe('getChapter panel image fields', () => {
  it('returns no image id or image meta for a panel image withheld from a viewer who did not upload it', async () => {
    const image = { ...imageRow('panel-key', NsfwLevel.R), meta: { prompt: 'p' } };
    const fields = await chapterPanelFor(moderator, {
      isGreen: true,
      panel: { imageUrl: 'panel-key', imageId: 40, image },
    });
    expect(fields.imageUrl).toBeNull();
    expect(fields.imageId).toBeNull();
    expect((fields.image as PanelFields).meta).toBeNull();
  });

  it("returns the uploader's own image id and meta when its url is withheld", async () => {
    const image = { ...imageRow('panel-key', 0), meta: { prompt: 'p' } };
    const fields = await chapterPanelFor(owner, {
      isGreen: true,
      panel: { imageUrl: 'panel-key', imageId: 40, image },
    });
    expect(fields.imageUrl).toBeNull();
    expect(fields.imageId).toBe(40);
    expect((fields.image as PanelFields).meta).toEqual({ prompt: 'p' });
  });

  it('returns the error text without links', async () => {
    const fields = await chapterPanelFor(owner, {
      panel: { errorMessage: 'failed on https://host.example/a.png?x=1 retry' },
    });
    expect(fields.errorMessage).toBe('failed on [link] retry');
    expect((await chapterPanelFor(owner)).errorMessage).toBeNull();
  });

  it('returns the image id and meta of a shown panel image', async () => {
    const image = { ...imageRow('panel-key', NsfwLevel.PG), meta: { prompt: 'p' } };
    const fields = await chapterPanelFor(moderator, {
      panel: { imageUrl: 'panel-key', imageId: 40, image },
    });
    expect(fields.imageUrl).toBe('panel-key');
    expect(fields.imageId).toBe(40);
    expect((fields.image as PanelFields).meta).toEqual({ prompt: 'p' });
  });
});

describe('selected image ids on a generation input', () => {
  const generate = (selectedImageIds: number[]) => {
    // The account-restriction read the generation procedures make before their input.
    dbMock.dbWrite.user.findUnique.mockResolvedValue({ muted: false, bannedAt: null } as never);
    dbMock.dbRead.comicChapter.findUnique.mockClear();
    dbMock.dbRead.comicChapter.findUnique.mockResolvedValue(null as never);
    return comicsRouter
      .createCaller({
        user: { id: OWNER, isModerator: false, onboarding: OnboardingSteps.Buzz, muted: false },
        acceptableOrigin: true,
        tokenScope: TokenScope.Full,
        features: { trpcFlagGuardPerRequest: true, comicCreator: true },
        req: undefined,
        res: { setHeader: () => undefined },
        cache: { edgeTTL: 0 },
        track: {},
        ip: '127.0.0.1',
      } as never)
      .createPanel({ projectId: 3, chapterPosition: 0, prompt: 'p', selectedImageIds })
      .catch((e: { code?: string; message?: string }) => e);
  };
  const inputRefusal = expect.objectContaining({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('selectedImageIds'),
  });

  it('refuses more than 100 ids, and an id past the int4 range', async () => {
    expect(await generate(Array.from({ length: 101 }, (_, i) => i + 1))).toEqual(inputRefusal);
    expect(await generate([2 ** 31])).toEqual(inputRefusal);
    expect(await generate([0])).toEqual(inputRefusal);
  });

  it('takes 100 ids in range past input validation', async () => {
    expect(await generate(Array.from({ length: 100 }, (_, i) => i + 1))).not.toEqual(inputRefusal);
    expect(dbMock.dbRead.comicChapter.findUnique).toHaveBeenCalled();
  });
});

describe('the generation error text a comics procedure returns', () => {
  it('quotes the orchestrator without the links in its message', () => {
    expect(
      getOrchestratorErrorMessage(new Error('bad input https://host.example/in.png?sig=1 rejected'))
    ).toBe('Generation failed: bad input [link] rejected');
    expect(getOrchestratorErrorMessage(new Error('bad input'))).toBe(
      'Generation failed: bad input'
    );
  });
});
