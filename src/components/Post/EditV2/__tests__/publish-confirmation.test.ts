import { describe, expect, it } from 'vitest';
import {
  confirmationDecision,
  draftFingerprint,
} from '~/components/Post/EditV2/publish-confirmation';

describe('publish_post confirmation', () => {
  const pending = { code: 'abc123', reply: 4, fingerprint: 'f' };

  it('publishes only in a reply after the one that showed the summary', () => {
    expect(confirmationDecision(pending, 'abc123', 4)).toHaveProperty('refuse');
    expect(confirmationDecision(pending, 'abc123', 5)).toEqual({ allow: true });
  });

  it('refuses a code that is not the latest summary’s, or with no summary at all', () => {
    expect(confirmationDecision(pending, 'other', 5)).toHaveProperty('refuse');
    expect(confirmationDecision(null, 'abc123', 5)).toHaveProperty('refuse');
  });

  it('covers the title, description, tags and media, so a change needs a new yes', () => {
    const post = { title: 'Cats', detail: null, tags: [{ name: 'b' }, { name: 'a' }] };
    const same = draftFingerprint(post, [1, 2]);
    expect(draftFingerprint({ ...post, tags: [{ name: 'a' }, { name: 'b' }] }, [1, 2])).toBe(same);
    expect(draftFingerprint({ ...post, title: 'Dogs' }, [1, 2])).not.toBe(same);
    expect(draftFingerprint(post, [1, 2, 3])).not.toBe(same);
  });
});
