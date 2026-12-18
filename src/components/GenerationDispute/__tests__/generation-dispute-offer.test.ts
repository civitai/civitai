import { describe, expect, it } from 'vitest';
import {
  blockedOutputsAction,
  disputeOffer,
} from '~/components/GenerationDispute/GenerationDisputePanel';
import {
  disputesView,
  disputeWorkflowIds,
} from '~/components/GenerationDispute/useGenerationDisputes';
import type { GenerationDisputes } from '~/components/GenerationDispute/useGenerationDisputes';

/** What the generator offers under a request's hidden outputs, and which requests it asks about. */

const disputes = (over: Partial<GenerationDisputes> = {}): GenerationDisputes => ({
  byWorkflow: new Map(),
  revokedUntil: null,
  limit: { limit: 3, remaining: 2, nextAt: null },
  ...over,
});
const req = (blockedReasons: string[], id = 'w1', createdAt: Date | string = new Date()) => ({
  id,
  blockedReasons,
  createdAt,
});

describe('the dispute state read', () => {
  it('asks only about requests with a blocked output, and nothing with the flag off', () => {
    const workflows = [
      { id: 'a', blockedCount: 0 },
      { id: 'b', blockedCount: 2 },
    ];
    expect(disputeWorkflowIds(workflows, true)).toEqual(['b']);
    expect(disputeWorkflowIds(workflows, false)).toEqual([]);
    expect(disputeWorkflowIds([{ id: 'a', blockedCount: 0 }], true)).toEqual([]);
  });
});

describe('what a blocked request offers', () => {
  it('offers a dispute with the disputes left today', () => {
    expect(disputeOffer(req(['canUpgrade']), disputes())).toEqual({
      kind: 'dispute',
      remaining: 2,
      limit: 3,
    });
  });

  it('offers nothing for a request already disputed, with a child-safety block, or with nothing disputable', () => {
    const filed = disputes({ byWorkflow: new Map([['w1', {} as never]]) });
    expect(disputeOffer(req(['canUpgrade']), filed)).toEqual({ kind: 'none' });
    expect(disputeOffer(req(['canUpgrade', 'ChildReference']), disputes())).toEqual({
      kind: 'none',
    });
    // Blocked for something a rating cannot change: said, not offered.
    expect(disputeOffer(req(['membershipRequired', 'tos']), disputes())).toEqual({
      kind: 'notDisputable',
    });
  });

  it('disables it, saying why, when revoked or at the cap', () => {
    const revoked = disputeOffer(
      req(['MatureContent']),
      disputes({ revokedUntil: '2027-01-15T00:00:00Z' })
    );
    expect(revoked).toMatchObject({ kind: 'disabled', why: expect.stringMatching(/turned off/) });
    const capped = disputeOffer(
      req(['MatureContent']),
      disputes({ limit: { limit: 3, remaining: 0, nextAt: null } })
    );
    expect(capped).toMatchObject({
      kind: 'disabled',
      why: expect.stringMatching(/all 3 disputes/),
    });
  });
});

describe('the dispute window in the generator', () => {
  const DAY = 86_400_000;
  it('offers a dispute up to the retention window, and nothing past it', () => {
    const at = (days: number) => new Date(Date.now() - days * DAY);
    expect(disputeOffer(req(['MatureContent'], 'w1', at(29.9)), disputes())).toMatchObject({
      kind: 'dispute',
    });
    expect(disputeOffer(req(['MatureContent'], 'w1', at(30.1)), disputes())).toEqual({
      kind: 'none',
    });
  });
});

describe('before disputes are widened (the flag off for this viewer)', () => {
  it('reads no dispute state, so every dispute surface is off', () => {
    const data = {
      disputes: [],
      revokedUntil: null,
      limit: { limit: 3, remaining: 3, nextAt: null },
    };
    expect(disputesView(false, data as never)).toBeNull();
    expect(disputesView(true, undefined)).toBeNull();
    expect(disputesView(true, data as never)).toMatchObject({ revokedUntil: null });
  });

  it('keeps the orange flag on the old review form, exactly as before', () => {
    expect(blockedOutputsAction(req(['MatureContent']), null)).toEqual({ kind: 'legacyForm' });
  });

  it('with disputes on, opens the in-app dispute while one can be filed, and hides it otherwise', () => {
    expect(blockedOutputsAction(req(['MatureContent']), disputes())).toMatchObject({
      kind: 'dispute',
      offer: { kind: 'dispute' },
    });
    const filed = disputes({ byWorkflow: new Map([['w1', { workflowId: 'w1' } as never]]) });
    expect(blockedOutputsAction(req(['MatureContent']), filed)).toBeNull();
  });
});
