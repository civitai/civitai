import { beforeEach, describe, expect, it } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';

// The workflows created under one block token, held in a Redis set per token. The fake below is
// the Redis boundary: a set per key, written by a MULTI and read by SMISMEMBER.
const sets = new Map<string, Set<string>>();
const ttls = new Map<string, number>();

beforeEach(() => {
  sets.clear();
  ttls.clear();
  redisMock.redis.multi.mockImplementation((() => {
    const ops: Array<() => unknown> = [];
    const chain = {
      sAdd: (k: string, v: string) => {
        ops.push(() => (sets.get(k) ?? sets.set(k, new Set()).get(k)!).add(v));
        return chain;
      },
      expire: (k: string, s: number) => {
        ops.push(() => ttls.set(k, s));
        return chain;
      },
      exec: async () => ops.map((op) => op()),
    };
    return chain;
  }) as never);
  redisMock.redis.smIsMember.mockImplementation((async (k: string, ids: string[]) =>
    ids.map((id) => sets.get(k)?.has(id) ?? false)) as never);
});

const NOW = Math.floor(Date.now() / 1000);
/** The viewer and app every record below belongs to. */
const OWNER = { userId: 42, appBlockId: 'apb_x' };
/** A token issued a minute ago, and a workflow the orchestrator created just now under it. */
const token = (jti: string, createdSecondsAgo = 0) => ({
  jti,
  iat: NOW - 60,
  exp: NOW + 840,
  workflowCreatedAt: new Date((NOW - createdSecondsAgo) * 1000).toISOString(),
});

describe('the workflows created under a token', () => {
  it('a submit recorded under a token is found under that token only', async () => {
    const { rememberMountWorkflow, allSubmittedOnMount } = await import(
      '../standing-mount-workflows'
    );
    await rememberMountWorkflow(token('jti_a'), 'wf_1', OWNER);
    await rememberMountWorkflow(token('jti_a'), 'wf_2', OWNER);
    await rememberMountWorkflow(token('jti_b'), 'wf_3', OWNER);

    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_1', 'wf_2'], OWNER)).toBe(true);
    // One workflow from elsewhere fails the whole request.
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_1', 'wf_3'], OWNER)).toBe(false);
    expect(await allSubmittedOnMount({ jti: 'jti_b' }, ['wf_1'], OWNER)).toBe(false);
  });

  // A page's token is re-minted every ~13 minutes and on each consent change, so a generation
  // submitted under one token is often kept under the next. Live repro: an opted-in viewer was
  // asked again on Keep. The record belongs to the page load (`mountId`), not the token.
  it('a submit is still found after the same page re-mints its token, and not from another page', async () => {
    const { rememberMountWorkflow, allSubmittedOnMount } = await import(
      '../standing-mount-workflows'
    );
    const load = 'mount_page_1';
    await rememberMountWorkflow({ ...token('jti_first'), mountId: load }, 'wf_1', OWNER);

    const found = (jti: string, mountId: string, owner = OWNER) =>
      allSubmittedOnMount({ jti, mountId }, ['wf_1'], owner);
    expect(await found('jti_refreshed', load)).toBe(true);
    expect(await found('jti_other', 'mount_page_2')).toBe(false);
    // A load id names a record only for its own viewer and app.
    expect(await found('jti_refreshed', load, { ...OWNER, userId: 43 })).toBe(false);
    expect(await found('jti_refreshed', load, { ...OWNER, appBlockId: 'apb_other' })).toBe(false);
  });

  // Every submit site builds its record through this, so a refreshed token of the same load finds
  // it only if the claim's load id is carried.
  it('mountTokenFor carries the load id from the claims into the record', async () => {
    const { rememberMountWorkflow, allSubmittedOnMount, mountTokenFor } = await import(
      '../standing-mount-workflows'
    );
    const t = token('jti_first');
    const claims = { jti: t.jti, mountId: 'mount_page_1', iat: t.iat, exp: t.exp };
    await rememberMountWorkflow(mountTokenFor(claims, t.workflowCreatedAt), 'wf_1', OWNER);
    expect(
      await allSubmittedOnMount({ jti: 'jti_refreshed', mountId: 'mount_page_1' }, ['wf_1'], OWNER)
    ).toBe(true);
  });

  // 🔴 RED CONTROL for the idempotency dedupe: a resubmit whose key dedupes to a workflow created
  // before this token was issued returns that OLD workflow, which must not be recorded.
  it('does not record a workflow created before the token was issued (a deduped resubmit)', async () => {
    const { rememberMountWorkflow, allSubmittedOnMount } = await import(
      '../standing-mount-workflows'
    );
    await rememberMountWorkflow(token('jti_a', 3600), 'wf_old', OWNER);
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_old'], OWNER)).toBe(false);
    expect(sets.size).toBe(0);
  });

  it('accepts an explicit offset as well as Z', async () => {
    const { rememberMountWorkflow, allSubmittedOnMount } = await import(
      '../standing-mount-workflows'
    );
    const offset = new Date(NOW * 1000).toISOString().replace('Z', '+00:00');
    await rememberMountWorkflow({ ...token('jti_a'), workflowCreatedAt: offset }, 'wf_off', OWNER);
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_off'], OWNER)).toBe(true);
  });

  it('allows a few seconds of clock skew, not more', async () => {
    const { rememberMountWorkflow, allSubmittedOnMount } = await import(
      '../standing-mount-workflows'
    );
    // Created 3s before the token's issue time: inside the skew.
    await rememberMountWorkflow(token('jti_a', 63), 'wf_skew', OWNER);
    // Created 30s before it: outside.
    await rememberMountWorkflow(token('jti_a', 90), 'wf_before', OWNER);
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_skew'], OWNER)).toBe(true);
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_before'], OWNER)).toBe(false);
  });

  it.each([
    ['missing', null],
    ['unparseable', 'not a date'],
    // 🔴 RED CONTROL for a zoneless string, which would parse as server-local time.
    ['without a time zone', new Date(NOW * 1000).toISOString().slice(0, -1)],
  ])('records nothing when the createdAt is %s', async (_label, workflowCreatedAt) => {
    const { rememberMountWorkflow, allSubmittedOnMount } = await import(
      '../standing-mount-workflows'
    );
    await rememberMountWorkflow({ ...token('jti_a'), workflowCreatedAt }, 'wf_1', OWNER);
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_1'], OWNER)).toBe(false);
  });

  it('the record outlives the token, so a publish just before expiry still finds it', async () => {
    const { rememberMountWorkflow } = await import('../standing-mount-workflows');
    await rememberMountWorkflow(token('jti_a'), 'wf_1', OWNER);
    const [ttl] = [...ttls.values()];
    expect(ttl).toBeGreaterThan(840);
    expect(ttl).toBeLessThan(840 + 3600);
  });

  it("a page load's record outlives many re-mints of its token", async () => {
    const { rememberMountWorkflow } = await import('../standing-mount-workflows');
    await rememberMountWorkflow({ ...token('jti_a'), mountId: 'mount_page_1' }, 'wf_1', OWNER);
    const [ttl] = [...ttls.values()];
    expect(ttl).toBeGreaterThanOrEqual(6 * 60 * 60);
  });

  it('fails closed: no ids, no token id, or an unreadable store all read as not submitted', async () => {
    const { rememberMountWorkflow, allSubmittedOnMount } = await import(
      '../standing-mount-workflows'
    );
    await rememberMountWorkflow(token('jti_a'), 'wf_1', OWNER);
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, [], OWNER)).toBe(false);
    expect(await allSubmittedOnMount({ jti: '' }, ['wf_1'], OWNER)).toBe(false);
    redisMock.redis.smIsMember.mockRejectedValueOnce(new Error('redis down'));
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_1'], OWNER)).toBe(false);
  });

  it('a lost write never throws into the submit', async () => {
    const { rememberMountWorkflow } = await import('../standing-mount-workflows');
    redisMock.redis.multi.mockImplementationOnce((() => {
      throw new Error('redis down');
    }) as never);
    await expect(rememberMountWorkflow(token('jti_a'), 'wf_1', OWNER)).resolves.toBeUndefined();
  });

  it('the submit-queue write records the workflow under the submitting token', async () => {
    const { upsertBlockWorkflowOnSubmit } = await import('../block-workflows.service');
    const { allSubmittedOnMount } = await import('../standing-mount-workflows');
    await upsertBlockWorkflowOnSubmit({
      workflowId: 'wf_9',
      appBlockId: 'apb_x',
      blockInstanceId: 'bki_x',
      userId: 42,
      status: 'scheduled',
      mountToken: token('jti_a'),
    });
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_9'], OWNER)).toBe(true);
  });
});
