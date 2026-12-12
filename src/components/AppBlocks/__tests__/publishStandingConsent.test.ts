import { describe, expect, it } from 'vitest';
import {
  isPublishBodyRefusal,
  mayTryPublishStanding,
  publishedImageIds,
  rememberSubmittedWorkflow,
} from '~/components/AppBlocks/publishStandingConsent';

const WF = 'wf-1';
const allowed = {
  flagOn: true,
  reviewMode: false,
  activation: { userActivation: true, frameHasFocus: true },
  workflowIds: [WF],
  submitted: new Set([WF]),
  inFlight: false,
};

describe('mayTryPublishStanding', () => {
  it('tries the standing path only when every condition holds', () => {
    expect(mayTryPublishStanding(allowed)).toBe(true);
  });

  // Each one alone sends the publish to the confirm.
  it.each([
    ['flag off', { flagOn: false }],
    ['review mode', { reviewMode: true }],
    [
      'no activation (a timer, on load, a background call)',
      {
        activation: { userActivation: false, frameHasFocus: true },
      },
    ],
    ['no userActivation API', { activation: { userActivation: null, frameHasFocus: true } }],
    [
      'a click on host chrome, not in the app frame',
      {
        activation: { userActivation: true, frameHasFocus: false },
      },
    ],
    [
      'a workflow the app only queried, never submitted on this page',
      {
        workflowIds: [WF, 'wf-older'],
      },
    ],
    ['no workflows named', { workflowIds: [] }],
    ['another publish without asking still in flight', { inFlight: true }],
  ])('asks instead: %s', (_label, over) => {
    expect(mayTryPublishStanding({ ...allowed, ...over })).toBe(false);
  });
});

describe('rememberSubmittedWorkflow', () => {
  it('records the workflow a submit reply names, and nothing else', () => {
    const set = new Set<string>();
    rememberSubmittedWorkflow(set, { workflowId: 'wf-9', status: 'pending' });
    rememberSubmittedWorkflow(set, { status: 'failed' });
    rememberSubmittedWorkflow(set, { workflowId: '' });
    rememberSubmittedWorkflow(set, undefined);
    expect([...set]).toEqual(['wf-9']);
  });
});

describe('isPublishBodyRefusal', () => {
  it('passes a refusal of the publish itself straight to the block', () => {
    expect(isPublishBodyRefusal({ data: { code: 'BAD_REQUEST' } })).toBe(true);
  });

  it.each([
    ['not opted in / flag off / session must ask', { data: { code: 'FORBIDDEN' } }],
    ['the burst bucket', { data: { code: 'TOO_MANY_REQUESTS' } }],
    ['an older server without the procedure', { data: { code: 'NOT_FOUND' } }],
    ['the record could not be written', { data: { code: 'INTERNAL_SERVER_ERROR' } }],
    ['a network error', new Error('fetch failed')],
  ])('asks instead on %s', (_label, err) => {
    expect(isPublishBodyRefusal(err)).toBe(false);
  });
});

describe('publishedImageIds', () => {
  it('reads the image ids from either publish reply shape', () => {
    expect(publishedImageIds({ imageIds: [3, 4] })).toEqual([3, 4]);
    expect(publishedImageIds({ imageIds: [5], items: [] })).toEqual([5]);
    expect(publishedImageIds(null)).toEqual([]);
  });
});
