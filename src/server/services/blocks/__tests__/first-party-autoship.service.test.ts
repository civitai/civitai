import { describe, expect, it, vi } from 'vitest';
import {
  maybeAutoApproveFirstParty,
  type AutoshipDeps,
} from '~/server/services/blocks/first-party-autoship.service';
import { ACTOR, autoshipTwin, CLEAN_REPORT } from './first-party-autoship.fixture';

/**
 * What the hook does with a decision (plan §5 wiring pairs): the brake, the hourly claim and the
 * approve, in that order, and that nothing after a refusal runs. The rules themselves are in
 * `first-party-autoship.logic.test.ts`; the claim's SQL in `first-party-autoship.claim.pglite.test.ts`.
 */

function deps(over: Partial<AutoshipDeps> = {}) {
  return {
    brakeOn: vi.fn(async () => true),
    gather: vi.fn(async () => autoshipTwin()),
    claim: vi.fn(async () => 'claimed' as const),
    approve: vi.fn(async () => undefined),
    alert: vi.fn(async () => undefined),
    ...over,
  } satisfies AutoshipDeps;
}
const titles = (d: ReturnType<typeof deps>) => d.alert.mock.calls.map((c) => c[0]);

describe('maybeAutoApproveFirstParty', () => {
  it('the twin is approved by the system reviewer, carrying who submitted it', async () => {
    const d = deps();
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toEqual({ result: 'approved' });
    expect(d.approve).toHaveBeenCalledWith({
      publishRequestId: 'req_1',
      mediaSplit: 'rate-mature',
      firstPartyAutoship: { impersonatedBy: ACTOR, version: '1.3.0' },
    });
    // "starting" before the approve and "done" after: a missing "done" shows a stranded approve.
    expect(titles(d)).toEqual([
      'Official app auto-approve: starting',
      'Official app auto-approve: done',
    ]);
  });

  it('🔴 brake off: nothing is read or approved', async () => {
    const d = deps({ brakeOn: vi.fn(async () => false) });
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toEqual({ result: 'off' });
    expect(d.gather).not.toHaveBeenCalled();
    expect(d.approve).not.toHaveBeenCalled();
  });

  it('🔴 a refused decision takes no claim and approves nothing', async () => {
    const twin = autoshipTwin();
    twin.signals!.agentReview = { ...CLEAN_REPORT, severities: ['low'] };
    const d = deps({ gather: vi.fn(async () => twin) });
    const out = await maybeAutoApproveFirstParty('req_1', d);
    expect(out).toMatchObject({ result: 'refused' });
    expect(d.claim).not.toHaveBeenCalled();
    expect(d.approve).not.toHaveBeenCalled();
  });

  it('🔴 a refusal found while reading takes no claim', async () => {
    const d = deps({
      gather: vi.fn(async () => ({ ok: false as const, reason: 'first version' })),
    });
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toEqual({
      result: 'refused',
      reason: 'first version',
    });
    expect(d.claim).not.toHaveBeenCalled();
  });

  it('🔴 over the hourly cap: queued with an alert, nothing approved', async () => {
    const d = deps({ claim: vi.fn(async () => 'capped' as const) });
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toEqual({ result: 'capped' });
    expect(d.approve).not.toHaveBeenCalled();
    expect(titles(d)).toEqual(['Official app auto-approve: queued (hourly cap)']);
  });

  it('🔴 the claim transaction throws: queued with an alert, nothing approved, never thrown', async () => {
    const d = deps({
      claim: vi.fn(async () => {
        throw new Error('lock timeout');
      }),
    });
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toEqual({
      result: 'error',
      reason: 'lock timeout',
    });
    expect(d.approve).not.toHaveBeenCalled();
    expect(titles(d)).toEqual(['Official app auto-approve: queued (claim failed)']);
  });

  it('🔴 an approve that fails is alerted and never thrown to the callback', async () => {
    const d = deps({
      approve: vi.fn(async () => {
        throw new Error('no longer waiting for review');
      }),
    });
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toMatchObject({
      result: 'error',
    });
    expect(titles(d)).toEqual([
      'Official app auto-approve: starting',
      'Official app auto-approve: refused at approve',
    ]);
  });
});
