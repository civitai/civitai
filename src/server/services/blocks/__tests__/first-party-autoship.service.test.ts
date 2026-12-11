import { describe, expect, it, vi } from 'vitest';
import {
  maybeAutoApproveFirstParty,
  type AutoshipDeps,
} from '~/server/services/blocks/first-party-autoship.service';
import { ACTOR, autoshipTwin, CLEAN_REPORT } from './first-party-autoship.fixture';

/**
 * What the hook does with a decision: the brake, the hourly claim and the
 * approve, in that order, and that nothing after a refusal runs. The rules themselves are in
 * `first-party-autoship.logic.test.ts`; the claim's SQL in `first-party-autoship.claim.pglite.test.ts`.
 */

function deps(over: Partial<AutoshipDeps> = {}) {
  return {
    brakeOn: vi.fn(async () => true),
    gather: vi.fn(async () => autoshipTwin()),
    claim: vi.fn(async () => 'claimed' as const),
    approve: vi.fn(async (): Promise<{ lateHoldIds?: number[]; liveNote?: string }> => ({})),
    statusAfterFailure: vi.fn(
      async (): Promise<{ status: string; reviewedByUserId: number | null } | null> => ({
        status: 'pending',
        reviewedByUserId: null,
      })
    ),
    alert: vi.fn(async () => undefined),
    ...over,
  } satisfies AutoshipDeps;
}
const titles = (d: ReturnType<typeof deps>) => vi.mocked(d.alert).mock.calls.map((c) => c[0]);

describe('maybeAutoApproveFirstParty', () => {
  it('🔴 the twin is approved by the system reviewer, carrying who submitted it', async () => {
    const d = deps();
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toEqual({ result: 'approved' });
    expect(d.approve).toHaveBeenCalledWith({
      publishRequestId: 'req_1',
      mediaSplit: 'rate-mature',
      firstPartyAutoship: { impersonatedBy: ACTOR, version: '1.3.0' },
      reviewerUserId: -1,
      approvalNotes: 'auto:first-party',
      agentReviewRequired: true,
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

  it('🔴 a hold placed during the approve is alerted as held, never as done', async () => {
    const d = deps({
      approve: vi.fn(async () => ({ lateHoldIds: [7], liveNote: 'v1.2.0 may still be serving.' })),
    });
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toEqual({
      result: 'held',
      holdIds: [7],
    });
    expect(titles(d)).toEqual([
      'Official app auto-approve: starting',
      'Official app auto-approve: held',
    ]);
    expect(vi.mocked(d.alert).mock.calls[1][1]).toContain('v1.2.0 may still be serving.');
  });

  it('🔴 a throw after the approve committed is alerted as approved without a deploy', async () => {
    const d = deps({
      approve: vi.fn(async () => {
        throw new Error('approved + committed, but the build trigger failed: 503');
      }),
      statusAfterFailure: vi.fn(async () => ({ status: 'approved', reviewedByUserId: -1 })),
    });
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toMatchObject({
      result: 'approved-no-deploy',
    });
    expect(d.statusAfterFailure).toHaveBeenCalledWith('req_1');
    expect(titles(d)).toEqual([
      'Official app auto-approve: starting',
      'Official app auto-approve: approved, deploy did not start',
    ]);
  });

  it('🔴 a moderator approving the row meanwhile is not alerted as a stalled deploy', async () => {
    const d = deps({
      approve: vi.fn(async () => {
        throw new Error('no longer waiting for review');
      }),
      statusAfterFailure: vi.fn(async () => ({ status: 'approved', reviewedByUserId: 77 })),
    });
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toEqual({
      result: 'refused',
      reason: 'approved by a moderator meanwhile',
    });
    expect(titles(d)).toEqual([
      'Official app auto-approve: starting',
      'Official app auto-approve: approved by a moderator meanwhile',
    ]);
  });

  it('🔴 a failed approve whose status cannot be read says so', async () => {
    const d = deps({
      approve: vi.fn(async () => {
        throw new Error('connection reset');
      }),
      statusAfterFailure: vi.fn(async () => null),
    });
    await expect(maybeAutoApproveFirstParty('req_1', d)).resolves.toMatchObject({
      result: 'error',
    });
    expect(titles(d)).toEqual([
      'Official app auto-approve: starting',
      'Official app auto-approve: failed, status unknown',
    ]);
  });
});
