import { useOs } from '@mantine/hooks';
import type { RichTextEditorLabels } from '@mantine/tiptap';

export const shortcutKeys = (shortcut: string, isMac: boolean) =>
  shortcut.replace('Mod', isMac ? 'Cmd' : 'Ctrl');

/** Names and shortcuts for Mantine's own buttons, which take their label from the editor only. */
export function useArticleToolLabels(): Partial<RichTextEditorLabels> {
  const isMac = ['macos', 'ios'].includes(useOs());
  const label = (name: string, shortcut: string) => `${name} (${shortcutKeys(shortcut, isMac)})`;
  return {
    undoControlLabel: label('Undo', 'Mod+Z'),
    redoControlLabel: label('Redo', 'Mod+Shift+Z'),
    boldControlLabel: label('Bold', 'Mod+B'),
    italicControlLabel: label('Italic', 'Mod+I'),
    underlineControlLabel: label('Underline', 'Mod+U'),
    strikeControlLabel: label('Strikethrough', 'Mod+Shift+S'),
    codeBlockControlLabel: label('Code block', 'Mod+Alt+C'),
    bulletListControlLabel: label('Bullet list', 'Mod+Shift+8'),
    orderedListControlLabel: label('Numbered list', 'Mod+Shift+7'),
    linkControlLabel: label('Link', 'Mod+K'),
  };
}
