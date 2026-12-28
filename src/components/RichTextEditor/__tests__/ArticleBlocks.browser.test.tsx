import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import articleBodyClasses from '~/components/RichTextEditor/ArticleBody.module.scss';
import { RenderRichText } from '~/components/RichTextEditor/RenderRichText';
import rteClasses from '~/components/RichTextEditor/RichTextEditorComponent.module.scss';

const nested = (depth: number): string =>
  depth ? `<blockquote data-variant="pull">${nested(depth - 1)}</blockquote>` : '<p>deep</p>';

test.each([
  ['with article typography', `${rteClasses.htmlRenderer} ${articleBodyClasses.articleBody}`],
  ['without it', rteClasses.htmlRenderer],
])('🔴 pull quotes inside each other keep one size, %s', async (_, className) => {
  const size = async (depth: number) => {
    const { unmount } = await renderWithProviders(
      <div className={className} dangerouslySetInnerHTML={{ __html: nested(depth) }} />
    );
    const px = parseFloat(getComputedStyle(page.getByText('deep').element()).fontSize);
    await unmount();
    return px;
  };
  const one = await size(1);
  expect(one).toBeGreaterThan(await size(0));
  expect(await size(6)).toBe(one);
});

test('a ticked checklist item is ticked for the reader, who cannot change it', async () => {
  const item = (checked: boolean, text: string) => ({
    type: 'taskItem',
    attrs: { checked },
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });
  await renderWithProviders(
    <RenderRichText
      content={{
        type: 'doc',
        content: [{ type: 'taskList', content: [item(true, 'done'), item(false, 'todo')] }],
      }}
    />
  );
  const boxes = page.getByRole('checkbox');
  await expect.element(boxes.nth(0)).toBeChecked();
  await expect.element(boxes.nth(0)).toBeDisabled();
  await expect.element(boxes.nth(1)).not.toBeChecked();
});
