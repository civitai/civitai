import { describe, expect, it } from 'vitest';
import { createModeratorClient, modActionResponse } from '../index';

const unblock = (reply: unknown) =>
  createModeratorClient({
    endpoint: 'http://mod.test/',
    token: 't',
    fetch: async () => Response.json(reply),
  }).imageModerate({ ids: [10], reviewAction: 'unblock', userId: 30 });

describe('image-moderate reply', () => {
  it('carries how many images were restored and how many stay blocked', async () => {
    await expect(unblock(modActionResponse({ count: 1, restored: 0, kept: 1 }))).resolves.toEqual({
      restored: 0,
      kept: 1,
    });
  });

  // The moderation has committed, so failing here would report a saved unblock as refused.
  it.each([
    ['no counts', modActionResponse({ count: 1 })],
    ['no result', { ok: true }],
    ['a count it cannot read', modActionResponse({ restored: 0, kept: 'one' })],
  ])('answers without counts for a reply with %s', async (_, reply) => {
    await expect(unblock(reply)).resolves.toEqual({});
  });
});
