import { ActionIcon, Group, NumberInput, SegmentedControl } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import {
  IconAlignCenter,
  IconAlignLeft,
  IconAlignRight,
  IconArrowsHorizontal,
  IconFloatLeft,
  IconFloatRight,
} from '@tabler/icons-react';
import type { EditorState } from '@tiptap/pm/state';
import { NodeSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import { useEffect, useRef, useState } from 'react';
import type { ImageAlign, ImageWidth } from '~/shared/tiptap/image-width';
import { parseImageAlign, parseImageWidth, snapImageWidth } from '~/shared/tiptap/image-width';
import classes from './RichTextEditorComponent.module.scss';

const ALIGN_OPTIONS: { label: string; value: ImageAlign; Icon: typeof IconAlignLeft }[] = [
  { label: 'Align left', value: 'left', Icon: IconAlignLeft },
  { label: 'Center', value: 'center', Icon: IconAlignCenter },
  { label: 'Align right', value: 'right', Icon: IconAlignRight },
  { label: 'Float left, text wraps', value: 'float-left', Icon: IconFloatLeft },
  { label: 'Float right, text wraps', value: 'float-right', Icon: IconFloatRight },
];

export function getSelectedImage(state: EditorState) {
  const { selection } = state;
  if (!(selection instanceof NodeSelection)) return null;
  const { node } = selection;
  if (node.type.name === 'image') return node;
  if (node.type.name === 'media' && node.attrs.type === 'image') return node;
  return null;
}

/** Placement and width for a selected image. Dragging the image's edges sets the width too. */
export function ImageSizeMenu({ editor }: { editor: Editor }) {
  const align = useEditorState({
    editor,
    selector: ({ editor }) => {
      const node = editor ? getSelectedImage(editor.state) : null;
      if (!node) return null;
      // What the image shows with no align set: a sized image centers, an unsized one starts the line.
      return (
        parseImageAlign(node.attrs.align) ?? (parseImageWidth(node.attrs.size) ? 'center' : 'left')
      );
    },
  });

  const width = useEditorState({
    editor,
    selector: ({ editor }) =>
      parseImageWidth(editor ? getSelectedImage(editor.state)?.attrs.size : null),
  });

  // The menu is not next to the image in the page's tab order, so Tab from the image leads to it.
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.shiftKey || !getSelectedImage(editor.state)) return;
      const control = menuRef.current?.querySelector<HTMLElement>('input:checked, button');
      if (!control) return;
      event.preventDefault();
      event.stopPropagation();
      control.focus();
    };
    const dom = editor.view.dom;
    dom.addEventListener('keydown', onKeyDown, true);
    return () => dom.removeEventListener('keydown', onKeyDown, true);
  }, [editor]);

  const update = (attrs: Record<string, unknown>) => {
    const node = getSelectedImage(editor.state);
    if (!node) return;
    const { from } = editor.state.selection;
    editor
      .chain()
      .focus()
      .updateAttributes(node.type.name, attrs)
      // Replacing a leaf node turns its selection into text and closes this menu; reselect it.
      .setNodeSelection(from)
      .run();
  };

  return (
    <BubbleMenu
      editor={editor}
      pluginKey="imageSizeMenu"
      shouldShow={({ state }) => !!getSelectedImage(state)}
      className={classes.bubbleTooltip}
    >
      <Group gap={4} wrap="nowrap" ref={menuRef}>
        <SegmentedControl
          size="xs"
          aria-label="Image alignment"
          value={align ?? 'left'}
          onChange={(value) => update({ align: value })}
          data={ALIGN_OPTIONS.map(({ label, value, Icon }) => ({
            value,
            label: (
              <Tooltip label={label} withinPortal>
                <span aria-label={label} className="flex">
                  <Icon size={16} />
                </span>
              </Tooltip>
            ),
          }))}
        />
        <ImageWidthInput
          key={width ?? 'full'}
          width={width}
          onChange={(size) => update({ size })}
        />
        <Tooltip label="Full width" withinPortal>
          <ActionIcon
            variant="default"
            aria-label="Full width"
            onClick={() => update({ size: null, align: null })}
          >
            <IconArrowsHorizontal size={16} />
          </ActionIcon>
        </Tooltip>
      </Group>
    </BubbleMenu>
  );
}

/** A typed width. It applies on Enter or on leaving the field, rounded to the 5% steps we store. */
function ImageWidthInput({
  width,
  onChange,
}: {
  width: ImageWidth | null;
  onChange: (size: ImageWidth | null) => void;
}) {
  const [value, setValue] = useState<string | number>(Number(width ?? 100));

  const apply = () => {
    // Untouched: an older 33% is not a step, and must not become 35% on a passing focus.
    if (Number(value) === Number(width ?? 100)) return;
    const size = value === '' ? width : snapImageWidth(Number(value));
    setValue(Number(size ?? 100));
    if (size !== width) onChange(size);
  };

  return (
    <Tooltip label="Width: 10 to 100%, in steps of 5" withinPortal>
      <NumberInput
        size="xs"
        w={72}
        aria-label="Image width in percent"
        suffix="%"
        min={10}
        max={100}
        step={5}
        allowDecimal={false}
        allowNegative={false}
        hideControls
        value={value}
        onChange={setValue}
        onBlur={apply}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          // The editor sits in a form, which Enter would submit.
          e.preventDefault();
          apply();
        }}
      />
    </Tooltip>
  );
}
