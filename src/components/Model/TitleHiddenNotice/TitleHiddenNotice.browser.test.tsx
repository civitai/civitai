import { expect, test } from 'vitest';
import { page } from 'vitest/browser';

import { renderWithProviders } from '../../../../test/component-setup';
import {
  TITLE_HIDDEN_NO_REVEAL_TEXT,
  TitleHiddenNotice,
} from '~/components/Model/TitleHiddenNotice/TitleHiddenNotice';

/** The notice beside a sentinel: once the sentinel is in, so is whatever the notice renders. */
async function renderBeside(props: Partial<Parameters<typeof TitleHiddenNotice>[0]>) {
  const { container } = await renderWithProviders(
    <>
      <div data-testid="render-barrier" />
      <TitleHiddenNotice titleHidden canReveal signedIn returnUrl="/models/1/x" {...props} />
    </>
  );
  await expect.element(page.getByTestId('render-barrier')).toBeInTheDocument();
  return container;
}

test.each([false, undefined])('renders nothing when the server flag is %s', async (flag) => {
  const container = await renderBeside({ titleHidden: flag });
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

test('signed in: points at the content settings, with no sign-in link', async () => {
  const container = await renderBeside({ signedIn: true });
  await expect
    .element(page.getByRole('link', { name: 'Turn on a mature level' }))
    .toHaveAttribute('href', '/user/account/content');
  expect(container.textContent).toContain('hidden at your content level');
  expect(page.getByRole('link', { name: 'Sign in' }).elements()).toHaveLength(0);
});

test('signed out: links to sign in, returning to the page', async () => {
  const container = await renderBeside({ signedIn: false });
  const href = page.getByRole('link', { name: 'Sign in' }).element().getAttribute('href') ?? '';
  expect(href).toContain(encodeURIComponent('/models/1/x'));
  expect(container.textContent).not.toContain('content level');
  expect(page.getByRole('link', { name: 'Turn on a mature level' }).elements()).toHaveLength(0);
});

test.each([true, false])(
  'civitai.com (cannot reveal), signed in %s: no settings or sign-in link',
  async (signedIn) => {
    const container = await renderBeside({ canReveal: false, signedIn });
    expect(container.textContent).toContain(TITLE_HIDDEN_NO_REVEAL_TEXT);
    expect(page.getByRole('link').elements()).toHaveLength(0);
  }
);
