import { describe, expect, it } from 'vitest';
import { crucibleDescriptionToPlainText } from '~/components/Crucible/crucible-description-markdown';

describe('crucibleDescriptionToPlainText', () => {
  it('drops the Markdown and keeps what it shows', () => {
    expect(
      crucibleDescriptionToPlainText(
        'Read [the rules](https://example.com/rules), **no upscales**,\n\n_one_ entry *each*.'
      )
    ).toBe('Read the rules, no upscales, one entry each.');
  });

  it('keeps the characters of constructs a description never had', () => {
    expect(
      crucibleDescriptionToPlainText(
        '- one\n# two &amp; <b>three</b>\n<div>four</div>\n![five](/x)'
      )
    ).toBe('- one # two &amp; <b>three</b> <div>four</div> !five');
  });
});
