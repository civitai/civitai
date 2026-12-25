import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  nsfwPromptWords,
  nsfwWordsPaddle,
  nsfwWordsSoft,
  youngWords,
} from '@civitai/mod-utils/prompt-audit/lists';
import type * as Blocklist from '~/server/services/blocklist.service';
import type * as ImageService from '~/server/services/image.service';
import { includesInappropriate, includesNsfw } from '~/utils/metadata/audit';
import { TagSource } from '~/shared/utils/prisma/enums';

const strip = vi.hoisted(() => ({ phrase: '' }));
vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<typeof Blocklist>()),
  stripBenignPhrases: async (text: string) =>
    strip.phrase ? text.split(strip.phrase).join(' ').trim() : text,
}));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getImagesModRules: vi.fn(async () => []),
}));
vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));

import { resolveScanOutcome, type ScanImage } from '../image-scan-pipeline';
import { dbMock } from '~/__tests__/mocks/db.mock';

const image = {
  id: 1,
  userId: 2,
  createdAt: new Date('2025-12-01T00:00:00.000Z'),
  scannedAt: new Date('2026-01-01T00:00:00.000Z'),
  type: 'image',
  meta: {},
  metadata: {},
  postId: null,
  nsfwLevelLocked: false,
  nsfwLevel: 0,
  ingestion: 'Pending',
} as unknown as ScanImage;

type ImageTag = {
  id: number;
  name: string;
  nsfwLevel: number;
  confidence: number;
  source: TagSource;
};
let imageTags: ImageTag[] = [];

beforeEach(() => {
  imageTags = [];
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation((async (strings: TemplateStringsArray) => {
    const text = strings.join('');
    if (text.includes('TagsOnImageDetails')) return imageTags;
    if (text.includes('is_new_user')) return [{ isNewUser: false }];
    return [{ poi: false, minor: false, hasResource: false }];
  }) as never);
});

/** Two words the audit flags together but not apart. */
function pickPair() {
  for (const n of [...nsfwPromptWords, ...nsfwWordsSoft, ...nsfwWordsPaddle]) {
    if (!/^[a-z]+$/.test(n) || !includesNsfw(n)) continue;
    for (const y of youngWords.nouns) {
      if (!/^[a-z]+$/.test(y) || includesInappropriate({ prompt: y })) continue;
      if (includesInappropriate({ prompt: `${n} ${y}` }) === 'minor') return { n, y };
    }
  }
  throw new Error('no word pair found');
}

const minorReview = async (prompt: string) =>
  (await resolveScanOutcome({ image, workflowId: 'wf', prompt })).audit?.minorReview;

describe('the scan prompt audit with benign phrases', () => {
  const { n, y } = pickPair();

  it('reviews the pair when nothing is stripped', async () => {
    strip.phrase = '';
    expect(await minorReview(`${n} ${y}`)).toBe(true);
  });

  it('decides which checks run from the prompt as written', async () => {
    strip.phrase = n;
    expect(await minorReview(`${n} ${y}`)).toBe(true);
  });

  it('does not review the second word alone', async () => {
    strip.phrase = '';
    expect(await minorReview(y)).toBe(false);
  });
});

const tag = (name: string, source: TagSource, nsfwLevel = 1): ImageTag => ({
  id: 10,
  name,
  nsfwLevel,
  confidence: 90,
  source,
});

describe('the scan POI audit on "usher", a job and a name', () => {
  const scan = async (prompt: string | undefined, tags: ImageTag[] = []) => {
    strip.phrase = '';
    imageTags = tags;
    const { audit } = await resolveScanOutcome({ image, workflowId: 'wf', prompt });
    return { poi: audit?.poi, poiReview: audit?.poiReview };
  };

  it.each([
    'Usher Raymond',
    'Usher singing on stage',
    'portrait of the singer Usher',
    'looks like Usher',
    'a song by Usher',
    'a poster, usher, the famous R&B star',
    'an usher at the door, beside the singer Usher',
  ])('flags the person: %s', async (prompt) => {
    expect((await scan(prompt)).poi).toBe(true);
  });

  it.each([
    'an old man (Usher:1.3), city street',
    'portrait of Usher in a suit',
    'famous Usher',
    '<lora:Usher:1> a man in a suit',
    '<lora:Dark Fantasy:1> famous Usher',
  ])('reviews a capitalized name without flagging it: %s', async (prompt) => {
    expect(await scan(prompt)).toEqual({ poi: false, poiReview: true });
  });

  it.each([
    'while one adult usher in a dark waistcoat stands by the door',
    'he bows like an usher',
    'an usher shows guests in. A band is performing',
    'sparks usher in the evening',
    'it is up to us—her friends',
    'taylor usher swift',
    'church Usher',
    'Usher on stage',
    '<lora:Velvet Usher Style:1> a red curtain',
  ])('leaves the ordinary word alone: %s', async (prompt) => {
    expect(await scan(prompt)).toEqual({ poi: false, poiReview: false });
  });

  it('still flags another name beside the ordinary word', async () => {
    expect((await scan('an usher shows Taylor Swift to a seat')).poi).toBe(true);
  });

  it('reviews the ordinary word on an NSFW image without flagging it', async () => {
    const nsfw = [tag('woman', TagSource.WD14, 4)];
    expect(await scan('an adult usher in a waistcoat', nsfw)).toEqual({
      poi: false,
      poiReview: true,
    });
    expect((await scan('an adult waiter in a waistcoat', nsfw)).poiReview).toBe(false);
  });

  it('lets the prompt decide a tag that came from the prompt', async () => {
    const stored = [tag('usher', TagSource.Computed)];
    expect(await scan('an adult usher in a waistcoat', stored)).toEqual({
      poi: false,
      poiReview: false,
    });
    expect(await scan('Usher singing on stage', stored)).toEqual({ poi: true, poiReview: true });
  });

  it('flags a scanner tag whatever the prompt says', async () => {
    const scanned = [tag('usher', TagSource.WD14)];
    expect((await scan('an adult usher in a waistcoat', scanned)).poi).toBe(true);
  });

  it('flags a stored tag when there is no prompt', async () => {
    expect((await scan(undefined, [tag('usher', TagSource.Computed)])).poi).toBe(true);
    expect((await scan(undefined, [tag('usher', TagSource.WD14)])).poi).toBe(true);
  });
});
