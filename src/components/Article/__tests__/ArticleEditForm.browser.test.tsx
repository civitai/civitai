import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as z from 'zod';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { InputArticleTags } from '~/components/Article/ArticleTagsInput';
import { ActionButtons } from '~/components/Article/ArticleUpsertForm';
import { Form } from '~/libs/form/components/Form';
import { useForm } from '~/libs/form/hooks/useForm';

const viewer = { id: 1, username: 'author' };
let wire: ReturnType<typeof installTrpcWire>;
beforeEach(() => {
  wire = installTrpcWire({});
});
afterEach(() => wire.restore());

describe('keyboard use of the article edit form', () => {
  test.each([true, false])(
    '🔴 Enter in a field saves, never publishes (new page: %s)',
    async (on) => {
      const save = vi.fn();
      const publish = vi.fn();
      renderWithTrpcWire(
        <form onSubmit={(e) => e.preventDefault()}>
          <input aria-label="Field" />
          <ActionButtons
            saveButtonProps={{ onClick: save }}
            publishButtonProps={{ onClick: publish }}
            scheduleProps={{ disabled: false, onSchedule: vi.fn(), onCancelSchedule: vi.fn() }}
          />
        </form>,
        { viewer, flags: { articleEditorTools: on } }
      );
      await userEvent.click(page.getByRole('textbox', { name: 'Field' }));
      await userEvent.keyboard('{Enter}');
      expect(save).toHaveBeenCalledOnce();
      expect(publish).not.toHaveBeenCalled();
    }
  );

  test('🔴 Shift+Enter adds the tag and does not submit the article', async () => {
    const submitted = vi.fn();
    const schema = z.object({ tags: z.array(z.object({ name: z.string() })) });
    function Harness() {
      const form = useForm({ schema, defaultValues: { tags: [] } });
      return (
        <Form form={form} onSubmit={submitted}>
          <InputArticleTags name="tags" />
          <button type="submit">Save</button>
        </Form>
      );
    }
    renderWithTrpcWire(<Harness />, { viewer, flags: {} });
    const add = page.getByRole('button', { name: 'Add tag' });
    await expect.element(add).toBeVisible();
    (add.element() as HTMLElement).focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('robots{Shift>}{Enter}{/Shift}');
    await expect.element(page.getByText('robots')).toBeVisible();
    expect(document.querySelector('form form')).toBeNull();
    expect(submitted).not.toHaveBeenCalled();
  });
});
