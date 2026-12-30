import { RichTextEditor, useRichTextEditorContext } from '@mantine/tiptap';
import { IconMoodSmile } from '@tabler/icons-react';
import { StickerPicker } from '~/components/Sticker/StickerPicker';
import type { StickerSurface } from '~/shared/utils/sticker-token';

const controlTitle = 'Insert sticker';

/**
 * Wraps the shared picker in a toolbar control. The picker itself is mount-point
 * agnostic — the same component backs the chat composer.
 */
export function InsertStickerControl({ surface }: { surface: StickerSurface }) {
  const { editor } = useRichTextEditorContext();

  return (
    <StickerPicker
      position="bottom-start"
      surface={surface}
      onSelect={(sticker) =>
        editor?.chain().focus().setSticker({ id: sticker.id, slug: sticker.slug }).run()
      }
      target={
        <RichTextEditor.Control aria-label={controlTitle} title={controlTitle}>
          <IconMoodSmile size={16} stroke={1.5} />
        </RichTextEditor.Control>
      }
    />
  );
}
