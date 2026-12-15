import { describe, expect, it } from 'vitest';
import { validProposal } from '~/server/api-routes/admin/reschedule-daily-challenges';

const proposal = (title: string) => ({
  challengeId: 749,
  preImageHash: 'a'.repeat(64),
  mode: 'schedule' as const,
  rubricOnly: false,
  setKey: 'story',
  article: { title, description: 'd', theme: 't', invitation: 'i', themeElements: [] },
});

describe('validProposal', () => {
  it('passes a proposal the POST accepts', () => {
    expect(validProposal(proposal('Lantern Night'))).toEqual(proposal('Lantern Night'));
  });

  // The Dec 1-31 dry run returned 4 articles with an empty title; the POST then 400'd their batch.
  it('rejects a generated article with no title at dry-run time', () => {
    expect(() => validProposal(proposal(''))).toThrow(/apply schema[\s\S]*title/);
  });
});
