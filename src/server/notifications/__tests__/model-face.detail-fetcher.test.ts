import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type { BareNotification } from '~/server/notifications/base.notifications';
import { offSiteReader, populateNotificationDetails } from '~/server/notifications/detail-fetchers';
import { getNotificationMessage } from '~/server/notifications/utils.notifications';

const findMany = dbMock.dbRead.model.findMany;
const imageResources = dbMock.dbRead.imageResourceNew.findMany;
const posts = dbMock.dbRead.post.findMany;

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
    imageResources.mockClear();
    posts.mockClear();
    // Image 50 uses two versions of model 7 and one of model 8.
    imageResources.mockImplementation(async ({ where }: { where: { imageId: { in: number[] } } }) =>
      where.imageId.in.includes(50)
        ? [
            { imageId: 50, modelVersion: { model: { id: 7, name: 'Red title' } } },
            { imageId: 50, modelVersion: { model: { id: 7, name: 'Red title' } } },
            { imageId: 50, modelVersion: { model: { id: 8, name: 'Plain' } } },
          ]
        : []
    );
    // Post 60 is on model 7.
    posts.mockImplementation(async ({ where }: { where: { id: { in: number[] } } }) =>
      where.id.in.includes(60) ? [{ id: 60, modelVersion: { modelId: 7 } }] : []
    );
    findMany.mockImplementation(async ({ where }: { where: { id: { in: number[] } } }) => {
      // As Prisma does: an int filter refuses a value that is not a number.
      if (where.id.in.some((id) => typeof id !== 'number')) throw new Error('Invalid id');
      return models.filter(
        (model) => where.id.in.includes(model.id) && (model.nsfw || model.sfwName !== null)
      );
    });
  });

  it.each([
    ['new-model-version', { modelVersionId: 92, versionName: 'Red v2' }],
    ['model-hash-fix', { versionId: 91, versionName: 'Red v1' }],
    [
      'model-version-unpublished',
      { modelVersionId: 91, modelVersionName: 'Red v1', reason: 'other' },
    ],
  ])(
    'civitai.com keeps the own names of a mature model not listed there in %s',
    async (type, details) => {
      const n = notification(type, { modelId: 9, modelName: 'Red title', ...details });
      await populateNotificationDetails([n], COM);

      expect(n.details).toMatchObject({ modelName: 'Red title', ...details });
      expect(getNotificationMessage(n)?.message).toContain('Red');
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
  it('off-site, a mature model with a .com title it is not listed by keeps its own title', async () => {
    const n = notification('featured-model', { modelId: 10, modelName: 'Red title' });
    await populateNotificationDetails([n], offSiteReader({ browsingLevel: 31, showNsfw: true }));
    expect(n.details.modelName).toBe('Red title');
  });

  it('skips a modelId that is not a number instead of failing the page', async () => {
    const n = notification('featured-model', { modelId: '7', modelName: 'Red title' });
    await populateNotificationDetails([n], COM);

    expect(n.details.modelName).toBe('Red title');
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

  it('control: a model that keeps its name keeps its slug', async () => {
    const own = notification('model-flagged-minor', { modelId: 7, modelName: 'Red title' });
    await populateNotificationDetails([own], RED_MATURE);
    expect(getNotificationMessage(own)?.url).toBe('/models/7/red-title');
  });

  // Stored with model names and no ids, so the face is found from the image.
  const milestone = () =>
    notification('image-reaction-milestone', {
      version: 2,
      imageId: 50,
      postId: 60,
      models: ['Red title', 'Plain'],
      reactionCount: 10,
    });

  it('names the image models of a reaction milestone by their .com face', async () => {
    const n = milestone();
    await populateNotificationDetails([n], COM);

    expect(getNotificationMessage(n)?.message).toBe(
      'Your image using Com title, and Plain has received 10 reactions'
    );
  });

  it('control: a reaction milestone keeps its names for a civitai.red reader of mature content', async () => {
    const n = milestone();
    await populateNotificationDetails([n], RED_MATURE);

    expect(getNotificationMessage(n)?.message).toBe(
      'Your image using Red title, and Plain has received 10 reactions'
    );
    expect(imageResources).not.toHaveBeenCalled();
  });

  it('keeps the stored names of a milestone whose image models cannot be read', async () => {
    const n = notification('image-reaction-milestone', {
      version: 2,
      imageId: 51,
      models: ['Red title'],
      reactionCount: 5,
    });
    await populateNotificationDetails([n], COM);

    expect(n.details.models).toEqual(['Red title']);
  });

  it.each([
    ['stored before it carried modelId', { modelName: 'Red title' }],
    ['carrying modelId', { modelName: 'Red title', modelId: 7 }],
  ])('names the model of a new-post-comment %s by its .com face', async (_, model) => {
    const n = notification('new-post-comment', {
      version: 3,
      postId: 60,
      postTitle: null,
      username: 'u',
      ...model,
    });
    await populateNotificationDetails([n], COM);

    expect(getNotificationMessage(n)?.message).toBe(
      'u commented on your post on the Com title model'
    );
  });
});
