import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
  allBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import {
  comCoverState,
  comFaceRemovedMessage,
  hasCompleteSfwFace,
  hoistCoverImage,
  normalizeSfwFaceInput,
  pickCoverImageId,
  resolveModelFace,
  showsSfwFace,
  neutralVersionName,
  withServedModelNames,
  NEUTRAL_MODEL_NAME,
  servedModelFace,
  servedModelText,
  isComTitleHeld,
} from '~/shared/utils/model-sfw-face';

const model = {
  id: 1,
  name: 'Red title',
  description: '<p>Red description</p>',
  sfwName: 'Com title',
  sfwDescription: '<p>Com description</p>',
};

describe('showsSfwFace', () => {
  it('is on for the .com and signed-out levels and off once a mature bit is selected', () => {
    expect(showsSfwFace(publicBrowsingLevelsFlag)).toBe(true);
    expect(showsSfwFace(sfwBrowsingLevelsFlag)).toBe(true);
    expect(showsSfwFace(allBrowsingLevelsFlag)).toBe(false);
  });

  it('keeps the .red face when no viewer level is known', () => {
    expect(showsSfwFace(undefined)).toBe(false);
    expect(showsSfwFace(0)).toBe(false);
  });
});

describe('resolveModelFace', () => {
  it('swaps in the .com face and never ships the stored pair', () => {
    const resolved = resolveModelFace(model, true);
    expect(resolved).toEqual({ id: 1, name: 'Com title', description: '<p>Com description</p>' });
  });

  it('shows no description rather than the .red one when the .com description is blank', () => {
    const resolved = resolveModelFace({ ...model, sfwDescription: null }, true);
    expect(resolved.description).toBeNull();
  });

  it('keeps the .red face for a mature viewer or a model with no face', () => {
    expect(resolveModelFace(model, false).name).toBe('Red title');
    expect(resolveModelFace({ ...model, sfwName: null }, true).name).toBe('Red title');
  });

  it('adds no description key to a row that never selected one', () => {
    const resolved = resolveModelFace({ id: 1, name: 'Red title', sfwName: 'Com title' }, true);
    expect('description' in resolved).toBe(false);
  });

  it('does not mutate the source row', () => {
    const row = { ...model };
    resolveModelFace(row, true);
    expect(row).toEqual(model);
  });
});

describe('withServedModelNames', () => {
  const rows = [
    { modelId: 1, modelName: 'Red title', versionId: 11, versionName: 'Red v1' },
    { modelId: 2, modelName: 'No face', versionId: 21, versionName: 'v2' },
    { modelId: 3, modelName: 'Red neutral', versionId: 31, versionName: 'Red version' },
    { modelId: 3, modelName: 'Red neutral', versionId: 39, versionName: 'Red unlisted' },
  ];
  const served = {
    models: new Map([
      [1, 'Com title'],
      [3, NEUTRAL_MODEL_NAME],
    ]),
    versions: new Map([[31, 'V2']]),
    neutral: new Set([3]),
  };
  const version = { id: 'versionId', name: 'versionName' } as const;

  it('renames the served models, and the versions of a neutral one by their listed place', () => {
    expect(withServedModelNames(rows, served, version)).toEqual([
      { modelId: 1, modelName: 'Com title', versionId: 11, versionName: 'Red v1' },
      rows[1],
      { modelId: 3, modelName: NEUTRAL_MODEL_NAME, versionId: 31, versionName: 'V2' },
      { modelId: 3, modelName: NEUTRAL_MODEL_NAME, versionId: 39, versionName: 'V1' },
    ]);
  });

  it('leaves the version name alone when the row is not said to carry one', () => {
    expect(withServedModelNames(rows, served)[2].versionName).toBe('Red version');
  });

  it('leaves the rows untouched for a viewer who gets every stored name', () => {
    const none = { models: new Map(), versions: new Map(), neutral: new Set<number>() };
    expect(withServedModelNames(rows, none, version)).toEqual(rows);
  });

  it('does not write into rows shared with a cache', () => {
    withServedModelNames(rows, served, version);
    expect(rows[0].modelName).toBe('Red title');
    expect(rows[2].versionName).toBe('Red version');
  });
});

describe('NEUTRAL_MODEL_NAME', () => {
  // A wire value: the API and the og card serve it, and feed-go serves a copy of it. The wording
  // is the one in docs/features/model-com-face.md; changing it also means regenerating modelface.json.
  it('is the wording the product agreed', () => {
    expect(NEUTRAL_MODEL_NAME).toBe('Mature model (hidden by your browsing settings)');
  });
});

describe('neutralVersionName', () => {
  it('numbers a version by its place among the listed ones, the last shown V1', () => {
    expect([30, 20, 10].map((id) => neutralVersionName([30, 20, 10], id))).toEqual([
      'V3',
      'V2',
      'V1',
    ]);
  });

  it('names an unlisted version as if it were the only one', () => {
    expect(neutralVersionName([30, 20], 99)).toBe('V1');
  });
});

describe('normalizeSfwFaceInput', () => {
  it('stores a cleared title or empty RTE document as NULL', () => {
    const data = { sfwName: '  ', sfwDescription: '<p></p>' };
    normalizeSfwFaceInput(data);
    expect(data).toEqual({ sfwName: null, sfwDescription: null });
  });

  it('clears the description when the face is turned off', () => {
    const data = { sfwName: null, sfwDescription: '<p>left behind</p>' };
    normalizeSfwFaceInput(data);
    expect(data.sfwDescription).toBeNull();
  });

  it('leaves a write that does not carry the face untouched', () => {
    const data: { sfwName?: string | null; sfwDescription?: string | null } = {};
    normalizeSfwFaceInput(data);
    expect(data).toEqual({});
  });
});

describe('hasCompleteSfwFace', () => {
  const mature = 60;
  it('needs a title, a cover and the safe bits the level computation adds for that cover', () => {
    expect(hasCompleteSfwFace({ sfwName: 'x', sfwCoverImageId: 1, nsfwLevel: mature | 1 })).toBe(
      true
    );
    // A cover the computation rejected (moderated, deleted, not the creator's) leaves no safe bits.
    expect(hasCompleteSfwFace({ sfwName: 'x', sfwCoverImageId: 1, nsfwLevel: mature })).toBe(false);
    expect(hasCompleteSfwFace({ sfwName: null, sfwCoverImageId: 1, nsfwLevel: 1 })).toBe(false);
    expect(hasCompleteSfwFace({ sfwName: 'x', sfwCoverImageId: null, nsfwLevel: 1 })).toBe(false);
  });
});

describe('pickCoverImageId', () => {
  const model = { hasSfwFace: true, coverImageId: 10, sfwCoverImageId: 20 };
  it('gives the .com cover only to a face viewer of a model with a complete face', () => {
    expect(pickCoverImageId(model, true)).toBe(20);
    expect(pickCoverImageId(model, false)).toBe(10);
    expect(pickCoverImageId({ ...model, hasSfwFace: false }, true)).toBe(10);
    expect(pickCoverImageId({ hasSfwFace: false }, true)).toBeNull();
  });
});

describe('hoistCoverImage', () => {
  const images = [{ id: 1 }, { id: 2 }, { id: 3 }];
  it('moves the cover to the front without duplicating it', () => {
    expect(hoistCoverImage(images, { id: 3 }).map((i) => i.id)).toEqual([3, 1, 2]);
    expect(hoistCoverImage(images, { id: 9 }).map((i) => i.id)).toEqual([9, 1, 2, 3]);
    expect(hoistCoverImage(images, undefined)).toBe(images);
  });
});

describe('comCoverState', () => {
  const counts = {
    nsfwLevel: 1,
    needsReview: null,
    tosViolation: false,
    acceptableMinor: false,
    blockedFor: null,
    ingestion: 'Scanned',
    ownPost: true,
    postPublished: true,
    sameModel: true,
    versionPublished: true,
  };

  it('is null for a cover that lists the model', () => {
    expect(comCoverState(counts)).toBeNull();
  });

  // Moderation decision: waiting on a moderator must read the same as being flagged. Do not map any
  // review state to `scanning`, which would tell the owner a review is under way.
  it.each(['minor', 'csam', 'poi', 'tag'])(
    'says an image under %s review cannot be used, not that it is being reviewed',
    (needsReview) => {
      expect(comCoverState({ ...counts, needsReview })).toBe('unusable');
      expect(comCoverState({ ...counts, needsReview, ingestion: 'Pending' })).toBe('unusable');
    }
  );

  it.each([
    { tosViolation: true },
    { acceptableMinor: true },
    { blockedFor: 'tos' },
    { ingestion: 'Blocked' },
    { ingestion: 'PendingManualAssignment' },
    { nsfwLevel: 4 },
  ])('says an image with %o cannot be used', (flag) => {
    expect(comCoverState({ ...counts, ...flag })).toBe('unusable');
  });

  it.each([{ tosViolation: true }, { acceptableMinor: true }, { blockedFor: 'tos' }])(
    'says an unscanned image with %o cannot be used, not that it is being reviewed',
    (flag) => {
      expect(comCoverState({ ...counts, ingestion: 'Pending', ...flag })).toBe('unusable');
    }
  );

  it('says a missing image cannot be used', () => {
    expect(comCoverState(null)).toBe('unusable');
  });

  it('says only an unflagged image the scanner has not finished is being reviewed', () => {
    expect(comCoverState({ ...counts, ingestion: 'Pending', nsfwLevel: 0 })).toBe('scanning');
  });

  it.each([
    { sameModel: false },
    { versionPublished: false },
    { postPublished: false },
    { ownPost: false },
  ])('asks for a cover from this model’s published version when %o', (miss) => {
    expect(comCoverState({ ...counts, ...miss })).toBe('version');
  });
});

describe('comFaceRemovedMessage', () => {
  it('tells a removal without a verdict apart from a refusal', () => {
    expect(comFaceRemovedMessage('recheck-unverified', true)).toMatch(/not a decision/);
    expect(comFaceRemovedMessage('detected', true)).not.toMatch(/not a decision/);
  });

  it('does not tell a non-mature model it left civitai.com', () => {
    expect(comFaceRemovedMessage('detected', false)).toMatch(/still on civitai\.com/);
    expect(comFaceRemovedMessage('recheck-unverified', false)).toBeNull();
  });
});

// Policy: docs/features/model-com-face.md (civitai/civitai#12086): a mature model's own title shows
// on .com only with a clean-check record for that title and no hold.
describe('a mature model on .com', () => {
  const mature = { nsfw: true, nsfwLevel: 28, sfwName: null, sfwCoverImageId: null };
  const viewer = { kind: 'viewer', showSfwFace: true } as const;
  const LIST = 'L1';
  const checked = { comTitleChecked: { name: 'Real title', list: LIST } };
  // The listing's title was checked clean as 'Real title', plus whatever `meta` adds.
  const text = (meta: object | null, extra: object = {}) => {
    const row = { ...mature, ...extra, name: 'Real title', meta: { ...checked, ...meta } };
    return servedModelText(
      { name: 'Real title', description: '<p>Body</p>' },
      servedModelFace(row, 'com', viewer, LIST)
    );
  };

  it.each([
    ['never checked', null],
    ['an empty meta', {}],
    ['retitled since the check', { comTitleChecked: { name: 'An older title', list: LIST } }],
    [
      'checked against another list version',
      { comTitleChecked: { name: 'Real title', list: 'L0' } },
    ],
  ])('keeps the neutral name for a model %s, with nothing recorded against it', (_why, meta) => {
    const face = servedModelFace({ ...mature, name: 'Real title', meta }, 'com', viewer, LIST);
    expect(face).toBe('neutral');
  });

  it('shows its real title, never its description, when nothing holds it', () => {
    expect(text(null)).toEqual({ name: 'Real title', description: null });
    expect(text({ unrelated: 1, profanityMatches: [] })).toEqual({
      name: 'Real title',
      description: null,
    });
  });

  it.each([
    [
      'the listing intent check locked it',
      { systemNsfwLock: { source: 'com-face-intent', at: 'x' } },
    ],
    [
      'the profanity filter marked the title',
      { systemNsfwLock: { source: 'profanity-filter', fields: ['name'] } },
    ],
    [
      'a legacy row recorded profanity matches with no per-field marker',
      { profanityMatches: ['x'] },
    ],
    ['the .com face was removed', { comFaceRemoved: { at: 'x' } }],
  ])('keeps the neutral name when %s', (_why, meta) => {
    expect(text(meta)).toEqual({ name: NEUTRAL_MODEL_NAME, description: null });
  });

  it('shows a title the profanity filter only matched in the description', () => {
    expect(
      text({ systemNsfwLock: { source: 'profanity-filter', fields: ['description'] } }).name
    ).toBe('Real title');
  });

  it("serves the creator's own .com title ahead of the real one, even for a held model", () => {
    const meta = { systemNsfwLock: { source: 'com-face-intent', at: 'x' } };
    const complete = { sfwName: 'Com title', sfwCoverImageId: 5, nsfwLevel: 1 | 28 };
    const face = servedModelFace({ ...mature, ...complete, meta }, 'com', viewer, LIST);
    expect(face).toBe('face');
  });

  it('leaves .red as it was', () => {
    const meta = { systemNsfwLock: { source: 'com-face-intent', at: 'x' } };
    expect(
      servedModelFace(
        { ...mature, meta: null },
        'red',
        { kind: 'viewer', showSfwFace: false },
        LIST
      )
    ).toBe('own');
    expect(servedModelFace({ ...mature, meta }, 'red', viewer, LIST)).toBe('neutral');
    expect(servedModelFace({ ...mature, meta: null }, 'red', viewer, LIST)).toBe('neutral');
  });

  it('holds the title of an absent or malformed meta, and only a clean record frees it', () => {
    expect(isComTitleHeld(undefined, 'T', LIST)).toBe(true);
    expect(isComTitleHeld('x', 'T', LIST)).toBe(true);
    expect(
      isComTitleHeld(
        { comTitleChecked: { name: 'T', list: LIST }, systemNsfwLock: null },
        'T',
        LIST
      )
    ).toBe(false);
  });

  // The same table runs against modelface.TitleHeld in apps/feed-go, so the two holds cannot drift.
  const { cases: titleHeldCases } = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '../../../../apps/feed-go/internal/modelface/title-held-cases.json'),
      'utf8'
    )
  ) as {
    cases: { name: string; meta: Record<string, unknown>; held: boolean; currentList?: string }[];
    listVersionVectors: { blocked: string[]; allowed: string[] | null; version: string }[];
  };

  it('reads the shared table', () => {
    expect(titleHeldCases.length).toBeGreaterThan(5);
    expect(titleHeldCases.some((c) => c.held)).toBe(true);
    expect(titleHeldCases.some((c) => !c.held)).toBe(true);
  });

  it.each(titleHeldCases)('holds the title as the shared table says: $name', (c) => {
    const current = c.currentList ?? LIST;
    expect(
      isComTitleHeld(
        { comTitleChecked: { name: 'T', list: LIST }, ...c.meta },
        'T',
        current === '' ? null : current
      )
    ).toBe(c.held);
  });
});
