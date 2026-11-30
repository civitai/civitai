import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';

vi.mock('$app/forms', () => ({ enhance: () => ({}), applyAction: async () => undefined }));
vi.mock('$lib/media/edge-url', () => ({ getEdgeUrl: (u: string) => u }));

import AnnouncementComposer from './AnnouncementComposer.svelte';

// Creator Studio always posts as the account signed in on civitai.com, which can differ from the
// civitai.red account a creator came from. The composer has to say which one it posts as.
function postingAs(username: string | null) {
  const body = render(AnnouncementComposer, {
    props: { allowance: null, isMember: false, postingAs: username, onDone: () => undefined },
  }).body;
  const at = body.indexOf('data-testid="announcement-posting-as"');
  expect(at).toBeGreaterThan(-1);
  return body
    .slice(body.indexOf('>', at) + 1, body.indexOf('</p>', at))
    .replace(/<!--[^>]*-->/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('announcement composer', () => {
  it('names the account it posts as', () => {
    expect(postingAs('maker')).toBe('Posting as @maker, the account signed in on civitai.com.');
  });

  it('still says which sign-in it uses when the account has no username', () => {
    expect(postingAs(null)).toBe('Posting as the account signed in on civitai.com.');
  });
});
