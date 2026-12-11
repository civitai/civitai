import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';

// The workflows one page load submitted, held in a Redis set per token. The fake below is the
// Redis boundary: a set per key, written by a MULTI and read by SMISMEMBER.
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

const now = () => Math.floor(Date.now() / 1000);

describe('the workflows a page load submitted', () => {
  it('a submit recorded under a token is found under that token only', async () => {
    const { rememberMountWorkflow, allSubmittedOnMount } = await import(
      '../standing-mount-workflows'
    );
    await rememberMountWorkflow({ jti: 'jti_a', exp: now() + 900 }, 'wf_1');
    await rememberMountWorkflow({ jti: 'jti_a', exp: now() + 900 }, 'wf_2');
    await rememberMountWorkflow({ jti: 'jti_b', exp: now() + 900 }, 'wf_3');

    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_1', 'wf_2'])).toBe(true);
    // One workflow from elsewhere fails the whole request.
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_1', 'wf_3'])).toBe(false);
    expect(await allSubmittedOnMount({ jti: 'jti_b' }, ['wf_1'])).toBe(false);
  });

  it('the record outlives the token, so a publish just before expiry still finds it', async () => {
    const { rememberMountWorkflow } = await import('../standing-mount-workflows');
    await rememberMountWorkflow({ jti: 'jti_a', exp: now() + 900 }, 'wf_1');
    const [ttl] = [...ttls.values()];
    expect(ttl).toBeGreaterThan(900);
    expect(ttl).toBeLessThan(900 + 3600);
  });

  it('fails closed: no ids, no token id, or an unreadable store all read as not submitted', async () => {
    const { rememberMountWorkflow, allSubmittedOnMount } = await import(
      '../standing-mount-workflows'
    );
    await rememberMountWorkflow({ jti: 'jti_a', exp: now() + 900 }, 'wf_1');
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, [])).toBe(false);
    expect(await allSubmittedOnMount({ jti: '' }, ['wf_1'])).toBe(false);
    redisMock.redis.smIsMember.mockRejectedValueOnce(new Error('redis down'));
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_1'])).toBe(false);
  });

  it('a lost write never throws into the submit', async () => {
    const { rememberMountWorkflow } = await import('../standing-mount-workflows');
    redisMock.redis.multi.mockImplementationOnce((() => {
      throw new Error('redis down');
    }) as never);
    await expect(
      rememberMountWorkflow({ jti: 'jti_a', exp: now() + 900 }, 'wf_1')
    ).resolves.toBeUndefined();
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
      mountToken: { jti: 'jti_a', exp: now() + 900 },
    });
    expect(await allSubmittedOnMount({ jti: 'jti_a' }, ['wf_9'])).toBe(true);
  });
});

describe('every bridge submit records its workflow for this page load', () => {
  // A submit path that does not pass its token sends that app's publishes back to the confirm:
  // safe, but a silent loss of the feature for that path. Every submit-queue write in the router
  // passes the verified token.
  const router = readFileSync(path.resolve(__dirname, '../../../routers/blocks.router.ts'), 'utf8');
  const calls = router.split('await upsertBlockWorkflowOnSubmit({').slice(1);

  it('finds the submit-queue writes (instrument control)', () => {
    expect(calls.length).toBe(6);
  });

  it('each one passes the verified token', () => {
    const missing = calls.filter(
      (call) =>
        !call
          .slice(0, call.indexOf('});'))
          .includes('mountToken: { jti: claims.jti, exp: claims.exp }')
    );
    expect(missing).toHaveLength(0);
  });
});
