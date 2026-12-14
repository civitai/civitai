import { describe, expect, it } from 'vitest';

const { hasIssue } = await import('~/server/jobs/entity-moderation');

const scansCollection = (text: string) => hasIssue(text, [], [], false, 'Collection');

describe('entity moderation skips the default bookmark collection texts', () => {
  it('skips Liked Songs and its default description', () => {
    expect(scansCollection('Liked Songs')).toBe(false);
    expect(scansCollection('Your liked songs will appear in this collection.')).toBe(false);
  });

  it('still scans a collection a user named', () => {
    expect(scansCollection('My Songs')).toBe(true);
  });
});
