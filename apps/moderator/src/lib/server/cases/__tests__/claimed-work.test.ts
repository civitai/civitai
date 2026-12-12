import { describe, expect, it } from 'vitest';
import { claimedWorkUrls } from '../claimed-work';

// Legal's condition (2026-12-11): a viewer without pii sees only the web links in "work".
describe('claimedWorkUrls', () => {
  it('shows the portfolio links and no email address or phone number written beside them', () => {
    const work =
      'My piece https://portfolio.example/art/42, see also http://gallery.example. ' +
      'Contact me at artist@example.com or +1 (555) 010-7788.';
    const shown = claimedWorkUrls(work);
    expect(shown).toEqual(['https://portfolio.example/art/42', 'http://gallery.example']);
    const all = (shown ?? []).join(' ');
    for (const leak of ['artist@example.com', '555', '010-7788']) expect(all).not.toContain(leak);
  });

  it('cuts the query, fragment and login part, which can carry contact details', () => {
    expect(
      claimedWorkUrls('https://me:secret@portfolio.example/art?email=a@b.com&tel=5550107788#call')
    ).toEqual(['https://portfolio.example/art']);
  });

  it('drops a link whose path is an email address', () => {
    expect(claimedWorkUrls('https://mail.example/artist%40example.com')).toEqual([]);
    // A malformed escape elsewhere in the link must not let the encoded address through.
    expect(claimedWorkUrls('https://mail.example/%E0%A4/artist%40example.com')).toEqual([]);
    // Control: the same host with an ordinary path is shown.
    expect(claimedWorkUrls('https://mail.example/artist')).toEqual(['https://mail.example/artist']);
  });

  it('drops a messaging link, which is contact data, and keeps the work link beside it', () => {
    expect(
      claimedWorkUrls(
        'https://wa.me/15550107788 https://api.whatsapp.com/send?phone=1555 https://t.me/artist ' +
          'https://ig.me/m/artist https://discord.gg/abc https://discord.com/users/123 ' +
          'https://discord.com/channels/@me/456 https://discordapp.com/channels/@me/7 ' +
          'https://discordapp.com/users/9 ' +
          'https://portfolio.example/art/42 https://discord.com/channels/1/2'
      )
    ).toEqual(['https://portfolio.example/art/42', 'https://discord.com/channels/1/2']);
  });

  it('shows nothing for text with no web link, or no text', () => {
    expect(
      claimedWorkUrls('artist@example.com, ftp://files.example/x, javascript:alert(1)')
    ).toEqual([]);
    expect(claimedWorkUrls(undefined)).toBeNull();
    expect(claimedWorkUrls({ work: 'https://x.example' })).toBeNull();
  });
});
