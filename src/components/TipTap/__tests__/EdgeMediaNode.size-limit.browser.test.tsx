import type { Editor } from '@tiptap/react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, test } from 'vitest';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { EdgeMediaEditNode } from '~/components/TipTap/EdgeMediaNode';

let editor: Editor | null = null;
function Harness() {
  editor = useEditor({
    // The article editor's media node: the addVideo branch of RichTextEditorComponent.
    extensions: [
      StarterKit.configure({ heading: false }),
      EdgeMediaEditNode.configure({ accepts: ['image', 'video'] }),
    ],
    content: '<p></p>',
    immediatelyRender: true,
  });
  return editor ? <EditorContent editor={editor} /> : null;
}

async function mount() {
  editor = null;
  renderWithProviders(<Harness />);
  await expect.poll(() => editor?.view.dom.isConnected).toBe(true);
}

const mediaNodes = () => {
  const types: string[] = [];
  editor!.state.doc.descendants((node) => {
    if (node.type.name === EdgeMediaEditNode.name) types.push(node.attrs.type);
  });
  return types;
};

// 60 MB: over the editor's 50 MB image limit, well under the general video limit.
const sixtyMB = () => new ArrayBuffer(60 * 1024 ** 2);

describe('article body media size limit', () => {
  test('takes a video over the image limit', async () => {
    await mount();
    editor!.commands.addMedia(new File([sixtyMB()], 'film.mp4', { type: 'video/mp4' }));
    expect(mediaNodes()).toEqual(['video']);
  });

  test('still refuses an image over the image limit', async () => {
    await mount();
    editor!.commands.addMedia(new File([sixtyMB()], 'big.png', { type: 'image/png' }));
    expect(mediaNodes()).toEqual([]);
  });
});
