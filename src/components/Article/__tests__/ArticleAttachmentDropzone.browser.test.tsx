import { describe, expect, test } from 'vitest';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ARTICLE_ATTACHMENT_ACCEPT } from '~/components/Article/article-attachment-accept';
import { MultiFileInputUpload } from '~/libs/form/components/MultiFileInputUpload';

// On Windows a dragged zip or Markdown file reports an alias MIME type, and the
// dropzone, which sees only the type during a drag, showed it as rejected.
async function dragOver(type: string, name = 'ignored') {
  await expect.poll(() => document.querySelector('.mantine-Dropzone-root')).not.toBeNull();
  const root = document.querySelector('.mantine-Dropzone-root') as HTMLElement;
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['x'], name, { type }));
  root.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer }));
  return root;
}

describe('article attachments dropzone', () => {
  test.each([
    'application/zip',
    'application/x-zip-compressed',
    'application/x-zip',
    'multipart/x-zip',
    'text/markdown',
    'text/x-markdown',
  ])('accepts a dragged %s file', async (type) => {
    renderWithProviders(
      <MultiFileInputUpload dropzoneProps={{ accept: ARTICLE_ATTACHMENT_ACCEPT, maxFiles: 10 }} />
    );
    const root = await dragOver(type);
    await expect.poll(() => root.hasAttribute('data-accept')).toBe(true);
    expect(root.hasAttribute('data-reject')).toBe(false);
  });

  // Windows often reports a .md (and sometimes a .zip) with no type at all; it is judged on drop.
  test('shows a dragged file with no type as droppable, not rejected', async () => {
    await renderWithProviders(
      <MultiFileInputUpload dropzoneProps={{ accept: ARTICLE_ATTACHMENT_ACCEPT, maxFiles: 10 }} />
    );
    const root = await dragOver('', 'notes.md');
    await expect.poll(() => root.querySelector('.tabler-icon-upload')).not.toBeNull();
    expect(root.querySelector('.tabler-icon-x')).toBeNull();
    const vars = getComputedStyle(root);
    expect(vars.getPropertyValue('--dropzone-reject-color')).toBe(
      vars.getPropertyValue('--dropzone-accept-color')
    );
  });

  test('still shows a dragged file of a type it does not take as rejected', async () => {
    await renderWithProviders(
      <MultiFileInputUpload dropzoneProps={{ accept: ARTICLE_ATTACHMENT_ACCEPT, maxFiles: 10 }} />
    );
    const root = await dragOver('image/png');
    await expect.poll(() => root.hasAttribute('data-reject')).toBe(true);
    expect(root.querySelector('.tabler-icon-x')).not.toBeNull();
  });

  test('lists each accepted extension once', async () => {
    const screen = await renderWithProviders(
      <MultiFileInputUpload dropzoneProps={{ accept: ARTICLE_ATTACHMENT_ACCEPT, maxFiles: 10 }} />
    );
    await expect
      .element(screen.getByText(/Accepted file types:/))
      .toHaveTextContent('Accepted file types: .pdf, .zip, .json, .yaml, .yml, .txt, .md, .py');
  });
});
