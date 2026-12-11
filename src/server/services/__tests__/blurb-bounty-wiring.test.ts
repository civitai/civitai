import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as ModeModule from '~/server/services/text-scan/mode';
import { getTextScanMode } from '~/server/services/text-scan/mode';
import type * as BlocklistService from '~/server/services/blocklist.service';
import type * as AutoNsfw from '~/server/services/auto-nsfw';
import type * as BlurbMaterializeService from '~/server/services/blurb-materialize.service';
import type * as RedisCaches from '~/server/redis/caches';
import type * as ImageIngestion from '~/server/services/image.service';
import type * as SubmitModule from '~/server/services/text-scan/submit';

// The Bounty half of the blurb save path, run against the REAL `upsertBounty` /
// `applyBountyContentChange`. Only the blurb modules, the blocklist guard and the Redis-backed
// post-commit helpers are stubbed — with no live Redis those awaits never settle and the tests
// hang.
//
// Hoisted: bounty.service imports every module mocked below, so these factories run while this
// file's own imports are still resolving.
const {
  expandBlurbs,
  getReferencedBlurbIds,
  reconcileBlurbReferences,
  throwOnBlockedUserContent,
  enqueueImageIngestion,
  refreshUserBountyCount,
  evaluateAutoNsfw,
  scanEntityInBackground,
} = vi.hoisted(() => ({
  evaluateAutoNsfw: vi.fn(),
  scanEntityInBackground: vi.fn(),
  expandBlurbs: vi.fn(),
  getReferencedBlurbIds: vi.fn(),
  reconcileBlurbReferences: vi.fn(),
  throwOnBlockedUserContent: vi.fn(),
  enqueueImageIngestion: vi.fn(),
  refreshUserBountyCount: vi.fn(async () => undefined),
}));

// Pinned per test: 'off' by default keeps the profanity tests about the path they were written for.
vi.mock('~/server/services/text-scan/mode', async (importOriginal) => ({
  ...(await importOriginal<typeof ModeModule>()),
  getTextScanMode: vi.fn(),
}));
vi.mock('~/server/services/auto-nsfw', async (importOriginal) => ({
  ...(await importOriginal<typeof AutoNsfw>()),
  evaluateAutoNsfw,
}));
vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BlocklistService>()),
  throwOnBlockedUserContent,
}));
vi.mock('~/server/services/blurb-materialize.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BlurbMaterializeService>()),
  expandBlurbs,
  getReferencedBlurbIds,
  reconcileBlurbReferences,
}));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageIngestion>()),
  enqueueImageIngestion,
}));
vi.mock('~/server/services/text-scan/submit', async (importOriginal) => ({
  ...(await importOriginal<typeof SubmitModule>()),
  scanEntityInBackground,
}));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof RedisCaches>();
  return {
    ...actual,
    userBountyCountCache: { ...actual.userBountyCountCache, refresh: refreshUserBountyCount },
  };
});

import { applyBountyContentChange, upsertBounty } from '~/server/services/bounty.service';
import { NsfwLevel } from '~/server/common/enums';

const BOUNTY_ID = 41;
const OWNER_ID = 7;
const MODERATOR_ID = 9;

const CLIENT_HTML = '<div data-type="blurb" data-id="7">ATTACKER SUPPLIED</div>';
const EXPANDED_HTML = '<div data-type="blurb" data-id="7">REAL</div>';
const USES = [{ blurbId: 7, contentHash: 'h7' }];

const upsert = (input: Record<string, unknown> = {}) => {
  // The fixture image's upload key was issued to whoever saves.
  const saver = String(input.userId ?? OWNER_ID);
  redisMock.redis.mGet.mockImplementation((async (keys: string[]) =>
    keys.map(() => saver)) as never);
  return upsertBounty({
    id: BOUNTY_ID,
    userId: OWNER_ID,
    isModerator: false,
    name: 'A bounty',
    description: CLIENT_HTML,
    unitAmount: 5000,
    entryMode: 'Open',
    type: 'ModelCreation',
    mode: 'Individual',
    currency: 'BUZZ',
    startsAt: new Date(Date.now() + 86_400_000),
    expiresAt: new Date(Date.now() + 30 * 86_400_000),
    details: {},
    tags: [],
    files: [],
    images: [
      {
        url: '00000000-0000-0000-0000-000000000000',
        nsfw: 'None',
        width: 100,
        height: 100,
        hash: 'x',
        mimeType: 'image/png',
      },
    ],
    ...input,
  } as never);
};

/** The `$executeRaw` templates that write the description column, joined into readable SQL. */
function descriptionSql() {
  return dbMock.dbWrite.$executeRaw.mock.calls
    .map(([strings]) => (strings as string[]).join('?'))
    .filter((sql) => /UPDATE "Bounty"\s+SET description =/.test(sql));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getTextScanMode).mockResolvedValue('off');
  expandBlurbs.mockResolvedValue({ evaluated: true, html: EXPANDED_HTML, uses: USES });
  getReferencedBlurbIds.mockResolvedValue([7]);
  reconcileBlurbReferences.mockResolvedValue(undefined);
  throwOnBlockedUserContent.mockResolvedValue(undefined);
  dbMock.dbRead.bounty.findUnique.mockResolvedValue({
    lockedProperties: [],
    userId: OWNER_ID,
  });
  dbMock.dbWrite.bounty.findUniqueOrThrow.mockResolvedValue({
    id: BOUNTY_ID,
    entryLimit: 1,
    complete: false,
    lockedProperties: [],
    _count: { entries: 0 },
  });
  dbMock.dbWrite.bounty.update.mockResolvedValue({
    id: BOUNTY_ID,
    userId: OWNER_ID,
    details: null,
  });
  // `applyBountyContentChange` reads the row back so it can re-run the auto-NSFW gate on the text
  // it just wrote — see the fan-out branch in bounty.service.
  dbMock.dbWrite.bounty.findUnique.mockResolvedValue({
    name: 'a clean bounty',
    nsfw: false,
    lockedProperties: [],
    details: null,
  });
  evaluateAutoNsfw.mockReturnValue(null);
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
});

/**
 * The guard takes one value or several — a title alongside a body — so a call's checked text is a
 * list. Flattened here rather than indexed, so an assertion below says WHICH text was checked
 * without also pinning how many fields the call happens to bundle.
 */
const checkedTexts = () =>
  throwOnBlockedUserContent.mock.calls.map(([value]: [string | string[]]) =>
    Array.isArray(value) ? value : [value]
  );

describe('upsertBounty — blurb expansion', () => {
  it('stores what the blurb says, not the html the client sent', async () => {
    await upsert();

    const { data } = dbMock.dbWrite.bounty.update.mock.calls[0][0];
    expect(data.description).toBe(EXPANDED_HTML);
    expect(data.description).not.toContain('ATTACKER SUPPLIED');
  });

  it('re-checks blocked link domains against the EXPANDED html', async () => {
    await upsert();

    // The first guard saw the client's html. Drop the `data.description = expansion.html`
    // assignment and this second call re-checks the same unexpanded string, so a blocked domain
    // that arrived inside the blurb body is never seen.
    const checked = checkedTexts();
    expect(checked[0]).toContain(CLIENT_HTML);
    expect(checked[1]).toEqual([EXPANDED_HTML]);
  });

  it('expands against the owner, not the moderator doing the saving', async () => {
    await upsert({ userId: MODERATOR_ID, isModerator: true });

    // A moderator's own blurb set resolves none of the owner's `data-id`s, so every span would be
    // unwrapped to plain text — a silent, permanent loss of the bounty's blurbs.
    expect(expandBlurbs).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OWNER_ID, html: CLIENT_HTML })
    );
  });

  it('resolves only the blurbs the bounty already references when a moderator saves', async () => {
    await upsert({ userId: MODERATOR_ID, isModerator: true });

    // Handed over as a RESOLVER, not an awaited array. `expandBlurbs` owns the flag gate
    // and the has-spans check, so resolving the set before it is called reads
    // BlurbReference on saves where the feature is off or no blurb is named.
    const { restrictToBlurbIds } = expandBlurbs.mock.calls[0][0];
    expect(getReferencedBlurbIds).not.toHaveBeenCalled();

    expect(await restrictToBlurbIds()).toEqual([7]);
    expect(getReferencedBlurbIds).toHaveBeenCalledWith({
      entityType: 'Bounty',
      entityId: BOUNTY_ID,
    });
  });

  it('leaves the owner unrestricted', async () => {
    await upsert();

    expect(getReferencedBlurbIds).not.toHaveBeenCalled();
    expect(expandBlurbs).toHaveBeenCalledWith(
      expect.objectContaining({ restrictToBlurbIds: undefined })
    );
  });
});

describe('upsertBounty — blurb reconciliation', () => {
  it('reconciles in the same transaction as the write, against the bounty id', async () => {
    await upsert();

    expect(reconcileBlurbReferences).toHaveBeenCalledWith({
      entityType: 'Bounty',
      entityId: BOUNTY_ID,
      uses: USES,
      tx: expect.anything(),
    });

    const [write] = dbMock.dbWrite.bounty.update.mock.invocationCallOrder;
    const [reconcile] = reconcileBlurbReferences.mock.invocationCallOrder;
    expect(reconcile).toBeGreaterThan(write);
  });

  it('leaves an existing reference row alone when the flag is off for the owner', async () => {
    // Reconciling on an unevaluated expansion deletes EVERY reference row for the bounty, and the
    // fan-out — deliberately ungated so it can still maintain them — then has nothing left.
    expandBlurbs.mockResolvedValue({ evaluated: false, html: CLIENT_HTML });

    await upsert();

    expect(reconcileBlurbReferences).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.bounty.update).toHaveBeenCalled();
  });
});

describe('applyBountyContentChange', () => {
  it('hands the text it just wrote to the text scan', async () => {
    await applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML });
    expect(scanEntityInBackground).toHaveBeenCalledWith({
      entityType: 'Bounty',
      entityId: BOUNTY_ID,
    });
  });

  it('writes the description column and nothing else', async () => {
    await applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML });

    // The fan-out calls this with nothing but new HTML. Route it back through the form-shaped
    // upsert and the failure mode is silent field loss — name, tags, files, images and the entry
    // limit cleared on every bounty the job touches.
    const [sql, ...extra] = descriptionSql();
    expect(extra).toEqual([]);
    expect(sql).toMatch(/WHERE id =/);
    expect(sql).not.toMatch(/name|tags|entryLimit|startsAt|expiresAt/);
  });

  it('writes through raw SQL so a re-materialization does not bump updatedAt', async () => {
    await applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML });

    // Prisma's @updatedAt would reorder every "recently updated" surface reading this column on
    // every blurb edit the owner makes.
    expect(descriptionSql()).toHaveLength(1);
    expect(dbMock.dbWrite.bounty.update).not.toHaveBeenCalled();
  });

  it('rejects a blocked link domain before writing anything', async () => {
    throwOnBlockedUserContent.mockRejectedValue(new Error('invalid urls: blocked.example'));

    await expect(
      applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML })
    ).rejects.toThrow('invalid urls');

    expect(descriptionSql()).toEqual([]);
  });

  it('reports a missing bounty rather than silently doing nothing', async () => {
    dbMock.dbWrite.$executeRaw.mockResolvedValue(0);

    await expect(
      applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML })
    ).rejects.toThrow(/No bounty with id/);
  });
});

// The bypass this closes: `upsertBounty` evaluates the text a creator types, but this path
// rewrites an already-published description with text that gate never saw.
describe('applyBountyContentChange — the auto-NSFW gate', () => {
  it('does not run once Bounty text scan is active; the rescan is the rating path', async () => {
    vi.mocked(getTextScanMode).mockResolvedValue('active');
    evaluateAutoNsfw.mockReturnValue(FLAGGED);

    await applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML });

    expect(evaluateAutoNsfw).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.bounty.update).not.toHaveBeenCalled();
    expect(scanEntityInBackground).toHaveBeenCalledWith({
      entityType: 'Bounty',
      entityId: BOUNTY_ID,
    });
  });

  const FLAGGED = {
    metaPatch: { profanityMatches: ['x'], profanityEvaluation: { reason: 'r', metrics: {} } },
    lock: true,
  };

  it('🔴 evaluates the text it just wrote', async () => {
    await applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML });

    expect(evaluateAutoNsfw).toHaveBeenCalledWith({
      name: 'a clean bounty',
      description: EXPANDED_HTML,
      alreadyNsfw: false,
      lockedProperties: [],
      // No managed list readable in this file: the shipped list stands in.
      profanity: expect.objectContaining({ source: 'fallback', filter: expect.anything() }),
    });
  });

  it('🔴 marks the bounty nsfw and locks it when the gate fires', async () => {
    evaluateAutoNsfw.mockReturnValue(FLAGGED);

    await applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML });

    const [{ data }] = dbMock.dbWrite.bounty.update.mock.calls[0];
    expect(data.nsfw).toBe(true);
    expect(data.lockedProperties).toEqual(['nsfw']);
    expect(data.details).toMatchObject({ profanityMatches: ['x'] });
  });

  it('🔴 raises a moderator rating below R to R when the gate sets the flag', async () => {
    evaluateAutoNsfw.mockReturnValue(FLAGGED);
    dbMock.dbWrite.bounty.findUnique.mockResolvedValue({
      name: 'a clean bounty',
      nsfw: false,
      moderatorNsfwLevel: NsfwLevel.PG13,
      lockedProperties: [],
      details: null,
    });

    await applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML });

    const [{ data }] = dbMock.dbWrite.bounty.update.mock.calls[0];
    expect(data).toMatchObject({
      nsfw: true,
      moderatorNsfwLevel: NsfwLevel.R,
      moderatorNsfwLevelBasis: null,
    });
  });

  it('records the detection but never overturns a moderator lock', async () => {
    evaluateAutoNsfw.mockReturnValue({ ...FLAGGED, lock: false });

    await applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML });

    const [{ data }] = dbMock.dbWrite.bounty.update.mock.calls[0];
    expect(data.nsfw).toBeUndefined();
    expect(data.details).toMatchObject({ profanityMatches: ['x'] });
  });

  it('writes nothing extra when the gate does not fire', async () => {
    await applyBountyContentChange({ id: BOUNTY_ID, description: EXPANDED_HTML });
    expect(dbMock.dbWrite.bounty.update).not.toHaveBeenCalled();
  });
});
