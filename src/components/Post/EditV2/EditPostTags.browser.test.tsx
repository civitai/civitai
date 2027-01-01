import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import type * as TrpcMod from '~/utils/trpc';

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return { ...(await importOriginal<typeof TrpcMod>()), trpc: makeTrpcProxy() };
});

// eslint-disable-next-line import/first
import { TagPicker } from '~/components/Post/EditV2/EditPostTags';

// The post editor's shape: the tag input shares a form with a field after it.
function renderInForm() {
  const onAdd = vi.fn();
  const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
  renderWithProviders(
    <form onSubmit={onSubmit}>
      <TagPicker tags={[]} onAdd={onAdd} />
      <input aria-label="Next field" />
    </form>
  );
  return { onAdd, onSubmit };
}

describe('TagPicker inside a form', () => {
  test('asks a phone keyboard for a key that sends Enter, not one that moves to the next field', async () => {
    renderInForm();
    await userEvent.click(page.getByRole('button', { name: 'Add tag' }));

    await expect
      .element(page.getByRole('textbox', { name: 'Tag name' }))
      .toHaveAttribute('enterkeyhint', 'done');
  });

  test('Enter adds the typed tag without submitting the form', async () => {
    const { onAdd, onSubmit } = renderInForm();
    await userEvent.click(page.getByRole('button', { name: 'Add tag' }));
    await userEvent.keyboard('robots{Enter}');

    await vi.waitFor(() => expect(onAdd).toHaveBeenCalledWith({ name: 'robots' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
