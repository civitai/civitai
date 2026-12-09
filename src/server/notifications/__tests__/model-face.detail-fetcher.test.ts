import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type { BareNotification } from '~/server/notifications/base.notifications';
import { offSiteReader, populateNotificationDetails } from '~/server/notifications/detail-fetchers';
import { getNotificationMessage } from '~/server/notifications/utils.notifications';

const findMany = dbMock.dbRead.model.findMany;

const stored = { name: 'Red title', type: 'LORA', sfwCoverImageId: null, meta: null };
// What `Model` holds: model 7 has a .com face, model 8 does not, model 9 is mature with no face.
const models = [
  { ...stored, id: 7, nsfw: false, nsfwLevel: 1, sfwName: 'Com title' },
  { ...stored, id: 8, nsfw: false, nsfwLevel: 1, sfwName: null },
  { ...stored, id: 9, nsfw: true, nsfwLevel: 28, sfwName: null },
  // Mature, with a .com title but no .com cover, so not listed on .com.
  { ...stored, id: 10, nsfw: true, nsfwLevel: 28, sfwName: 'Com title' },
];
const COM = { site: 'com', showSfwFace: true } as const;
const RED_MATURE = { site: 'red', showSfwFace: false } as const;

function notification(type: string, details: Record<string, unknown>): BareNotification {
  return { id: 1, type, details };
}

describe('model face on notifications', () => {
  beforeEach(() => {
    findMany.mockClear();
    findMany.mockImplementation(async ({ where }: { where: { id: { in: number[] } } }) => {
      // As Prisma does: an int filter refuses a value that is not a number.
      if (where.id.in.some((id) => typeof id !== 'number')) throw new Error('Invalid id');
      return models.filter(
        (model) => where.id.in.includes(model.id) && (model.nsfw || model.sfwName !== null)
      );
    });
    // Model 9's listed versions, newest first.
    dbMock.dbRead.modelVersion.findMany.mockResolvedValue([
      { id: 92, modelId: 9 },
      { id: 91, modelId: 9 },
    ] as never);
  });

  it.each([
    ['new-model-version', { modelVersionId: 92, versionName: 'Red v2' }, 'V2'],
    ['model-hash-fix', { versionId: 91, versionName: 'Red v1' }, 'LoRA: V1'],
    [
      'model-version-unpublished',
      { modelVersionId: 91, modelVersionName: 'Red v1', reason: 'other' },
      'LoRA - V1',
    ],
  ])(
    'civitai.com names a mature model not listed there, and its version, neutrally in %s',
    async (type, details, shown) => {
      const n = notification(type, { modelId: 9, modelName: 'Red title', ...details });
      await populateNotificationDetails([n], COM);

      expect(getNotificationMessage(n)?.message).toContain(shown);
      expect(getNotificationMessage(n)?.message).not.toContain('Red');
    }
  );

  it('control: civitai.red keeps the stored names for a reader browsing mature content', async () => {
    const n = notification('new-model-version', {
      modelId: 9,
      modelName: 'Red title',
      modelVersionId: 92,
      versionName: 'Red v2',
    });
    await populateNotificationDetails([n], RED_MATURE);

    expect(n.details).toMatchObject({ modelName: 'Red title', versionName: 'Red v2' });
  });

  it.each([
    ['new-model-version', { modelId: 7, modelName: 'Red title', versionName: 'v2' }],
    ['featured-model', { modelId: 7, modelName: 'Red title' }],
    ['new-mention', { mentionedIn: 'model', modelId: 7, modelName: 'Red title', username: 'u' }],
    ['model-text-scan-flagged', { modelId: 7, modelName: 'Red title', label: 'poi' }],
  ])(
    'renders the .com title in a %s notification for a reader who gets the face',
    async (type, details) => {
      const n = notification(type, details);
      await populateNotificationDetails([n], COM);

      expect(getNotificationMessage(n)?.message).toContain('Com title');
      expect(getNotificationMessage(n)?.message).not.toContain('Red title');
    }
  );

  it('keeps the stored name of a model without a face', async () => {
    const n = notification('new-model-version', {
      modelId: 8,
      modelName: 'Plain',
      versionName: 'v1',
    });
    await populateNotificationDetails([n], COM);

    expect(n.details.modelName).toBe('Plain');
  });

  it('keeps the stored name for a civitai.red reader who sees mature content', async () => {
    const n = notification('new-model-version', {
      modelId: 7,
      modelName: 'Red title',
      versionName: 'v2',
    });
    await populateNotificationDetails([n], RED_MATURE);

    expect(n.details.modelName).toBe('Red title');
  });

  // Email, push and the digest are read off-site, so they get .com's answer, owners included.
  it('off-site, a mature model with a .com title it is not listed by is named neutrally', async () => {
    const n = notification('featured-model', { modelId: 10, modelName: 'Red title' });
    await populateNotificationDetails([n], offSiteReader({ browsingLevel: 31, showNsfw: true }));
    expect(n.details.modelName).toBe('LoRA');
  });

  it('skips a modelId that is not a number instead of failing the page', async () => {
    const n = notification('featured-model', { modelId: '7', modelName: 'Red title' });
    await populateNotificationDetails([n], COM);

    expect(n.details.modelName).toBe('Red title');
  });

  it('a new model from someone you follow names no title once the name is the stand-in, only the type', async () => {
    const n = notification('new-model-from-following', {
      modelId: 9,
      modelName: 'Red title',
      username: 'maker',
      modelType: 'LORA',
    });
    await populateNotificationDetails([n], COM);

    expect(getNotificationMessage(n)?.message).toBe('maker released a new LoRA');
  });

  it('control: a new model that is not masked still names its title', async () => {
    const n = notification('new-model-from-following', {
      modelId: 7,
      modelName: 'Red title',
      username: 'maker',
      modelType: 'LORA',
    });
    await populateNotificationDetails([n], RED_MATURE);

    expect(getNotificationMessage(n)?.message).toBe('maker released a new LoRA: Red title');
  });

  it.each([
    'old-draft',
    'model-hash-fix',
    'model-version-showcase-featured',
    'model-gallery-post-pinned',
    'model-version-unpublished',
    'model-unpublished',
    'model-republish-declined',
    'model-text-scan-flagged',
    'model-flagged-minor',
  ])('links a masked model by its bare id, not a slug of the stand-in, in %s', async (type) => {
    const masked = notification(type, {
      modelId: 9,
      modelName: 'Red title',
      versionId: 91,
      modelVersionId: 91,
      versionName: 'v1',
      modelVersionName: 'v1',
      label: 'x',
      reason: 'other',
    });
    await populateNotificationDetails(
      [masked],
      offSiteReader({ browsingLevel: 31, showNsfw: true })
    );
    const url = getNotificationMessage(masked)?.url ?? '';
    expect(url).toMatch(/^\/models\/9(\?|$)/);
    expect(url).not.toContain('mature');
  });

  it('control: a model that keeps its name keeps its slug', async () => {
    const own = notification('model-flagged-minor', { modelId: 7, modelName: 'Red title' });
    await populateNotificationDetails([own], RED_MATURE);
    expect(getNotificationMessage(own)?.url).toBe('/models/7/red-title');
  });

  it('a masked model reads as its type mid-sentence, never the stand-in title', async () => {
    const n = notification('featured-model', { modelId: 9, modelName: 'Red title' });
    await populateNotificationDetails([n], COM);

    expect(getNotificationMessage(n)?.message).toBe(
      'Congrats! Your LoRA model has been featured on the homepage'
    );
  });
});
