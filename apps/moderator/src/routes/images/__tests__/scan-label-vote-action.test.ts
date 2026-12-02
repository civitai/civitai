import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CSAM_HOLD_REASON } from '$lib/scan-labels';

/** A vote runs the hold and majority-block sweeps with the real paths, and a refused vote does not. */

const {
  castVote,
  applyCsamHolds,
  applyMajorityBlocks,
  callModEndpoint,
  blockImage,
  isModerationBlocked,
  getVotedItemOwner,
  claimNext,
  getCounters,
  getOpenFlaggerVersions,
  isControlFlaggerVersion,
  itemForToken,
  itemWithheld,
  skipCard,
} = vi.hoisted(() => ({
  skipCard: vi.fn(),
  itemForToken: vi.fn(),
  itemWithheld: vi.fn(),
  getVotedItemOwner: vi.fn(),
  claimNext: vi.fn(),
  getCounters: vi.fn(),
  getOpenFlaggerVersions: vi.fn(),
  isControlFlaggerVersion: vi.fn(),
  castVote: vi.fn(),
  applyCsamHolds: vi.fn(),
  applyMajorityBlocks: vi.fn(),
  callModEndpoint: vi.fn(),
  blockImage: vi.fn(),
  isModerationBlocked: vi.fn(),
}));

vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));
vi.mock('$lib/server/image-moderation.service', () => ({ blockImage, isModerationBlocked }));
vi.mock('$lib/server/user-actions.service', () => ({ callModEndpoint }));
vi.mock('$lib/server/scan-label.service', () => ({
  castVote,
  applyCsamHolds,
  applyMajorityBlocks,
  claimNext,
  getCounters,
  getOpenFlaggerVersions,
  getVotedItemOwner,
  isControlFlaggerVersion,
  itemForToken,
  itemWithheld,
  skipCard,
}));

const { actions, load } = await import('../scan-labels/+page.server');

const event = (fields: Record<string, string>) =>
  ({
    request: {
      formData: async () => {
        const form = new FormData();
        for (const [k, v] of Object.entries(fields)) form.set(k, v);
        return form;
      },
      headers: new Headers({ 'user-agent': 'ua' }),
    },
    getClientAddress: () => '1.2.3.4',
    locals: { user: { id: 7 } },
  } as never);

const OWNER = { imageId: 3, ownerId: 500, ownerUsername: 'uploader' };
const TOKEN = '00000000-0000-4000-8000-000000000005';

beforeEach(() => {
  vi.clearAllMocks();
  applyCsamHolds.mockResolvedValue({ held: [], failed: [] });
  applyMajorityBlocks.mockResolvedValue({ blocked: [], failed: [] });
  getVotedItemOwner.mockResolvedValue(OWNER);
  itemForToken.mockResolvedValue(5);
  itemWithheld.mockResolvedValue(false);
});

describe('vote action', () => {
  const recorded = {
    ok: true,
    votes: 2,
    blockVotes: 2,
    reachedBlockMajority: true,
    decided: false,
  };

  it('records the reason and runs the sweep with the real block path', async () => {
    castVote.mockResolvedValue(recorded);
    expect(
      await actions.vote(event({ token: TOKEN, block: '1', reason: 'bestiality', ms: '900' }))
    ).toEqual({ voted: true, owner: OWNER });
    // The owner of the item this vote was recorded on, read as this moderator.
    expect(getVotedItemOwner).toHaveBeenCalledExactlyOnceWith(5, 7);
    expect(itemForToken).toHaveBeenCalledExactlyOnceWith(TOKEN, 7);
    expect(castVote).toHaveBeenCalledWith({
      itemId: 5,
      userId: 7,
      choice: { block: true, reason: 'bestiality', reasonComment: null },
      msOnItem: 900,
      claimToken: TOKEN,
    });
    expect(applyMajorityBlocks).toHaveBeenCalledExactlyOnceWith(
      { requester: 7, ip: '1.2.3.4', userAgent: 'ua' },
      { block: expect.any(Function), isModerationBlocked }
    );
    // The voting majority is the second opinion, so the sweep's block skips the re-removal hold.
    const { block } = applyMajorityBlocks.mock.calls[0][1];
    blockImage.mockResolvedValue({});
    await block({ imageId: 3, userId: 7 });
    expect(blockImage).toHaveBeenCalledExactlyOnceWith({
      imageId: 3,
      userId: 7,
      skipAppealCheck: true,
    });
  });

  it('runs the hold sweep through the main app’s report-CSAM action, and a refusal fails the hold', async () => {
    castVote.mockResolvedValue(recorded);
    await actions.vote(event({ token: TOKEN, block: '1', reason: 'csam-realistic' }));
    expect(castVote).toHaveBeenCalledWith(
      expect.objectContaining({
        choice: { block: true, reason: 'csam-realistic', reasonComment: null },
      })
    );
    expect(applyCsamHolds).toHaveBeenCalledOnce();
    const { hold } = applyCsamHolds.mock.calls[0][1];
    callModEndpoint.mockResolvedValue({ ok: true, body: {} });
    await hold(3, 11);
    expect(callModEndpoint).toHaveBeenCalledExactlyOnceWith(
      'image/report-csam',
      { imageIds: [3], scanLabelVoterId: 11 },
      'Hold for CSAM review'
    );
    callModEndpoint.mockResolvedValue({ ok: false, error: 'Forbidden' });
    await expect(hold(3, 11)).rejects.toThrow('Forbidden');
  });

  it('tells the voter when their csam-realistic vote did not get its hold, and not otherwise', async () => {
    castVote.mockResolvedValue(recorded);
    const csamVote = () =>
      actions.vote(event({ token: TOKEN, block: '1', reason: 'csam-realistic' }));
    applyCsamHolds.mockResolvedValue({ held: [], failed: [{ itemId: 5, error: 'down' }] });
    expect(await csamVote()).toEqual({
      voted: true,
      owner: OWNER,
      error: expect.stringContaining('holding it for CSAM review failed'),
    });
    applyCsamHolds.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await csamVote()).toMatchObject({ error: expect.stringContaining('failed') });
    applyCsamHolds.mockResolvedValue({ held: [5], failed: [] });
    expect(await csamVote()).toEqual({ voted: true, owner: OWNER });
    // Held by a concurrent vote's sweep: not in this sweep's results, and not a failure.
    applyCsamHolds.mockResolvedValue({ held: [], failed: [] });
    expect(await csamVote()).toEqual({ voted: true, owner: OWNER });
    // Another item's failed hold is not this voter's to hear about.
    applyCsamHolds.mockResolvedValue({ held: [], failed: [{ itemId: 9, error: 'down' }] });
    expect(await actions.vote(event({ token: TOKEN, block: '1', reason: 'bestiality' }))).toEqual({
      voted: true,
      owner: OWNER,
    });
  });

  it('still reports the vote and runs the block sweep when the hold sweep throws', async () => {
    castVote.mockResolvedValue(recorded);
    applyCsamHolds.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await actions.vote(event({ token: TOKEN, block: '0' }))).toEqual({
      voted: true,
      owner: OWNER,
    });
    expect(applyMajorityBlocks).toHaveBeenCalledOnce();
  });

  it('keeps the comment for "other"', async () => {
    castVote.mockResolvedValue(recorded);
    await actions.vote(
      event({ token: TOKEN, block: '1', reason: 'other', reasonComment: ' self-harm ' })
    );
    expect(castVote).toHaveBeenCalledWith(
      expect.objectContaining({
        choice: { block: true, reason: 'other', reasonComment: 'self-harm' },
      })
    );
  });

  it('drops a comment left over from "other" when another reason is picked', async () => {
    castVote.mockResolvedValue(recorded);
    await actions.vote(
      event({ token: TOKEN, block: '1', reason: 'bestiality', reasonComment: 'draft' })
    );
    expect(castVote).toHaveBeenCalledWith(
      expect.objectContaining({
        choice: { block: true, reason: 'bestiality', reasonComment: null },
      })
    );
  });

  it.each([
    ['a block with no reason', { block: '1' }, 'Pick a reason'],
    ['an unknown reason', { block: '1', reason: 'made-up' }, 'Pick a reason'],
    ['"other" with no comment', { block: '1', reason: 'other', reasonComment: ' ' }, 'comment'],
  ])('refuses %s before recording anything', async (_, fields, message) => {
    const result = (await actions.vote(event({ token: TOKEN, ...fields }))) as {
      status: number;
      data: { error: string };
    };
    expect(result.status).toBe(400);
    expect(result.data.error).toContain(message);
    expect(castVote).not.toHaveBeenCalled();
  });

  it('records a keep vote with no reason even if one is posted', async () => {
    castVote.mockResolvedValue({ ...recorded, blockVotes: 0, reachedBlockMajority: false });
    await actions.vote(event({ token: TOKEN, block: '0', reason: 'bestiality' }));
    expect(castVote).toHaveBeenCalledWith(expect.objectContaining({ choice: { block: false } }));
  });

  it('still reports the vote when the sweep throws', async () => {
    castVote.mockResolvedValue(recorded);
    applyMajorityBlocks.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await actions.vote(event({ token: TOKEN, block: '0' }))).toEqual({
      voted: true,
      owner: OWNER,
    });
  });

  it('still reports the vote when the owner read throws', async () => {
    castVote.mockResolvedValue(recorded);
    getVotedItemOwner.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await actions.vote(event({ token: TOKEN, block: '0' }))).toEqual({
      voted: true,
      owner: null,
    });
  });

  it('refuses a card token minted for another moderator, recording nothing', async () => {
    itemForToken.mockResolvedValue(null);
    const result = (await actions.vote(event({ token: TOKEN, block: '0' }))) as {
      status: number;
      data: { error: string };
    };
    expect(result.status).toBe(409);
    expect(result.data.error).toContain('not held by you');
    expect(castVote).not.toHaveBeenCalled();
  });

  it('refuses a vote on an item whose image became withheld after the claim, recording nothing', async () => {
    itemWithheld.mockResolvedValue(true);
    const result = (await actions.vote(event({ token: TOKEN, block: '0' }))) as {
      status: number;
      data: { error: string };
    };
    expect(result.status).toBe(409);
    expect(itemWithheld).toHaveBeenCalledWith(5, false);
    expect(castVote).not.toHaveBeenCalled();
  });

  it('tells a page from before the claim token to reload, recording nothing', async () => {
    const result = (await actions.vote(event({ itemId: '5', block: '0' }))) as {
      status: number;
      data: { error: string };
    };
    expect(result.status).toBe(400);
    expect(result.data.error).toContain('Reload');
    expect(itemForToken).not.toHaveBeenCalled();
    expect(castVote).not.toHaveBeenCalled();
  });

  it('refuses without sweeping when the vote was refused', async () => {
    castVote.mockResolvedValue({ ok: false, reason: 'full' });
    const result = (await actions.vote(event({ token: TOKEN, block: '0' }))) as { status: number };
    expect(result.status).toBe(409);
    expect(applyCsamHolds).not.toHaveBeenCalled();
    expect(applyMajorityBlocks).not.toHaveBeenCalled();
    expect(getVotedItemOwner).not.toHaveBeenCalled();
  });

  it.each(['not-open', 'released', 'full'] as const)(
    'tells a moderator their CSAM hold did not land when the vote is refused (%s)',
    async (reason) => {
      castVote.mockResolvedValue({ ok: false, reason });
      const hold = event({ token: TOKEN, block: '1', reason: CSAM_HOLD_REASON });
      const result = (await actions.vote(hold)) as { status: number; data: { error: string } };
      expect(result.status).toBe(409);
      expect(result.data.error).toMatch(/CSAM hold was not recorded/);
      // Control: any other refused vote keeps its own message.
      const keep = (await actions.vote(event({ token: TOKEN, block: '0' }))) as {
        data: { error: string };
      };
      expect(keep.data.error).not.toMatch(/CSAM hold/);
    }
  );

  it('tells a moderator their CSAM hold did not land when the card is refused before the vote', async () => {
    const hold = () => event({ token: TOKEN, block: '1', reason: CSAM_HOLD_REASON });
    itemForToken.mockResolvedValueOnce(null);
    const notYours = (await actions.vote(hold())) as { data: { error: string } };
    expect(notYours.data.error).toMatch(/CSAM hold was not recorded/);
    itemWithheld.mockResolvedValueOnce(true);
    const withheld = (await actions.vote(hold())) as { data: { error: string } };
    expect(withheld.data.error).toMatch(/CSAM hold was not recorded/);
    expect(castVote).not.toHaveBeenCalled();
  });

  // A repeat of a hold that landed (a second tab, a retry) must not say it was not recorded.
  it('does not tell a moderator a hold that landed was refused', async () => {
    castVote.mockResolvedValue({ ok: false, reason: 'already-voted' });
    const hold = event({ token: TOKEN, block: '1', reason: CSAM_HOLD_REASON });
    const result = (await actions.vote(hold)) as { data: { error: string } };
    expect(result.data.error).toMatch(/already voted/);
  });
});

describe('load', () => {
  const open = (search: string) =>
    load({
      url: new URL(`https://moderator.test/images/scan-labels${search}`),
      locals: { user: { id: 7 } },
    } as never) as Promise<{ version: string }>;

  beforeEach(() => {
    claimNext.mockResolvedValue(null);
    getCounters.mockResolvedValue({});
    getOpenFlaggerVersions.mockResolvedValue(['scan@1']);
  });

  it('treats the control version in the URL as no version filter', async () => {
    isControlFlaggerVersion.mockResolvedValue(true);

    const data = await open('?day=2026-10-12&version=control-sample%402026-10-17');

    expect(isControlFlaggerVersion).toHaveBeenCalledWith('control-sample@2026-10-17');
    expect(claimNext).toHaveBeenCalledWith(
      { userId: 7, csamReview: false },
      { day: '2026-10-12', flaggerVersion: undefined }
    );
    expect(getCounters).toHaveBeenCalledWith(7, { day: '2026-10-12', flaggerVersion: undefined });
    expect(data.version).toBe('');
  });

  it('sends the card with no item id, image id or media key anywhere in the page data', async () => {
    isControlFlaggerVersion.mockResolvedValue(false);
    claimNext.mockResolvedValue({
      itemId: 41,
      imageId: 42,
      token: TOKEN,
      url: 'media-key-x7',
      type: 'image',
      name: 'upload-name.png',
      width: 1,
      height: 1,
      leaseExpiresAt: new Date(0),
    });
    const data = (await open('')) as unknown as { card: unknown };
    // Exactly these fields, so no id or media key reaches the page under any name.
    expect(data.card).toEqual({
      token: TOKEN,
      type: 'image',
      width: 1,
      height: 1,
      leaseExpiresAt: new Date(0),
      mediaSrc: `/images/scan-labels/media/${TOKEN}`,
    });
    const json = JSON.stringify(data);
    expect(json).not.toMatch(/[^0-9.]4[12][^0-9]/);
    expect(json).not.toContain('media-key-x7');
    expect(json).not.toContain('upload-name');
  });

  it('keeps any other version as the filter', async () => {
    isControlFlaggerVersion.mockResolvedValue(false);

    const data = await open('?version=scan%401');

    expect(claimNext).toHaveBeenCalledWith(
      { userId: 7, csamReview: false },
      { day: undefined, flaggerVersion: 'scan@1' }
    );
    expect(data.version).toBe('scan@1');
  });
});

describe('skip action', () => {
  it('releases the card’s claim and records no vote', async () => {
    skipCard.mockResolvedValue(true);
    expect(await actions.skip(event({ token: TOKEN }))).toEqual({ skipped: true });
    expect(skipCard).toHaveBeenCalledExactlyOnceWith(TOKEN, 7, 'skip');
    expect(castVote).not.toHaveBeenCalled();
  });

  it('records a skip sent from a card whose media failed as a media-error skip', async () => {
    skipCard.mockResolvedValue(true);
    expect(await actions.skip(event({ token: TOKEN, mediaError: '1' }))).toEqual({ skipped: true });
    expect(skipCard).toHaveBeenCalledExactlyOnceWith(TOKEN, 7, 'media-error');
  });

  it('refuses a token that released nothing, so the page says so before it reloads', async () => {
    skipCard.mockResolvedValue(false);
    expect(await actions.skip(event({ token: TOKEN }))).toMatchObject({ status: 409 });
  });

  it('refuses a malformed token without touching the claim', async () => {
    expect(await actions.skip(event({ token: 'nope' }))).toMatchObject({ status: 400 });
    expect(skipCard).not.toHaveBeenCalled();
  });
});
