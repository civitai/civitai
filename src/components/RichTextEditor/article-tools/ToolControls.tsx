import { Text } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { RichTextEditor, useRichTextEditorContext } from '@mantine/tiptap';
import { IconChevronDown, IconTable } from '@tabler/icons-react';
import type { Editor } from '@tiptap/core';
import type { CSSProperties, ReactNode } from 'react';
import { useState } from 'react';
import { Menu, Popover } from '~/components/MantineOverlays';
import { getRichTextMaxFileSize } from '~/components/RichTextEditor/rich-text-media-limits';
import { getMimeTypesFromMediaTypes } from '~/shared/constants/mime-types';
import { formatByteLimit } from '~/utils/number-helpers';
import { showWarningNotification } from '~/utils/notifications';
import classes from './ArticleToolbar.module.scss';

export function ToolButton({
  label,
  shortcut,
  icon,
  active,
  disabled,
  run,
}: {
  label: string;
  shortcut?: string;
  icon: ReactNode;
  active?: boolean;
  disabled?: boolean;
  run: (editor: Editor) => unknown;
}) {
  const { editor } = useRichTextEditorContext();
  return (
    <RichTextEditor.Control
      aria-label={label}
      title={shortcut ? `${label} (${shortcut})` : label}
      active={active}
      disabled={disabled}
      onClick={() => editor && run(editor)}
    >
      {icon}
    </RichTextEditor.Control>
  );
}

export type Choice = {
  label: string;
  icon?: ReactNode;
  style?: CSSProperties;
  active?: boolean;
  disabled?: boolean;
  run: () => unknown;
};

/** A menu whose button shows the current choice, or `icon` when the choice is not worth the room. */
export function ChoiceMenu({
  label,
  icon,
  choices,
  fallback,
}: {
  label: string;
  icon?: ReactNode;
  choices: Choice[];
  /** Shown when no choice is active. */
  fallback?: string;
}) {
  const current = choices.find((choice) => choice.active)?.label ?? fallback;
  return (
    <Menu withinPortal position="bottom-start" shadow="md">
      <Menu.Target>
        <RichTextEditor.Control
          aria-label={current ? `${label}: ${current}` : label}
          title={label}
          w="auto"
          px={6}
        >
          {icon ?? <span className="whitespace-nowrap text-xs">{current ?? label}</span>}
          <IconChevronDown size={10} stroke={1.5} className="ml-1" />
        </RichTextEditor.Control>
      </Menu.Target>
      <Menu.Dropdown>
        {choices.map(({ label, icon, style, active, disabled, run }) => (
          <Menu.Item
            key={label}
            bg={active ? 'var(--mantine-primary-color-light)' : undefined}
            data-active={active || undefined}
            leftSection={icon}
            disabled={disabled}
            onClick={run}
          >
            <span style={style}>{label}</span>
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}

const IMAGE_MIME_TYPES = getMimeTypesFromMediaTypes(['image']);

/** Asks for `min` to `max` images and hands them over as blocks, each the image and its paragraph. */
function pickImages(min: number, max: number, onPick: (images: ImageBlock[]) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = max > 1;
  input.accept = IMAGE_MIME_TYPES.join(',');
  input.onchange = () => {
    const files = Array.from(input.files ?? []);
    const maxSize = getRichTextMaxFileSize('image');
    if (!files.length) return;
    if (files.length < min || files.length > max)
      return showWarningNotification({ message: `Pick ${min} to ${max} images.` });
    if (files.some((file) => !IMAGE_MIME_TYPES.includes(file.type)))
      return showWarningNotification({ message: 'Only images can be added here.' });
    if (files.some((file) => file.size > maxSize))
      return showWarningNotification({
        message: `An image is too big. Max file size is ${formatByteLimit(maxSize)}`,
      });
    onPick(
      files.map((file) => ({
        type: 'paragraph',
        content: [
          {
            type: 'media',
            attrs: { url: URL.createObjectURL(file), type: 'image', filename: file.name },
          },
        ],
      }))
    );
  };
  input.click();
}
type ImageBlock = { type: 'paragraph'; content: unknown[] };

export const insertImageRow = (editor: Editor) =>
  pickImages(2, 4, (images) =>
    editor
      .chain()
      .focus()
      .insertColumns(
        images.map((image) => [image, { type: 'paragraph', attrs: { variant: 'caption' } }]),
        'images'
      )
      .run()
  );

export const insertImageBesideText = (editor: Editor) =>
  pickImages(1, 1, ([image]) =>
    editor
      .chain()
      .focus()
      .insertColumns([[{ type: 'paragraph' }], [image]])
      .run()
  );

const GRID_COLUMNS = 6;
const GRID_ROWS = 6;

export function TableControl({ disabled }: { disabled?: boolean }) {
  const { editor } = useRichTextEditorContext();
  const [opened, { toggle, close }] = useDisclosure(false);
  const [size, setSize] = useState({ rows: 0, cols: 0 });

  return (
    <Popover opened={opened} onChange={(next) => !next && close()} withinPortal shadow="md">
      <Popover.Target>
        <RichTextEditor.Control
          aria-label="Table"
          title="Table"
          disabled={disabled}
          onClick={() => {
            setSize({ rows: 0, cols: 0 });
            toggle();
          }}
        >
          <IconTable size={16} stroke={1.5} />
        </RichTextEditor.Control>
      </Popover.Target>
      <Popover.Dropdown p="xs">
        <div className={classes.tableGrid}>
          {Array.from({ length: GRID_ROWS * GRID_COLUMNS }, (_, i) => {
            const rows = Math.floor(i / GRID_COLUMNS) + 1;
            const cols = (i % GRID_COLUMNS) + 1;
            const pick = () => setSize({ rows, cols });
            return (
              <button
                key={i}
                type="button"
                aria-label={`${cols} by ${rows} table`}
                data-hot={(rows <= size.rows && cols <= size.cols) || undefined}
                onMouseEnter={pick}
                onFocus={pick}
                onClick={() => {
                  editor?.chain().focus().insertTable({ rows, cols, withHeaderRow: true }).run();
                  close();
                }}
              />
            );
          })}
        </div>
        <Text size="xs" c="dimmed" mt={6}>
          {size.rows ? `${size.cols} columns, ${size.rows} rows` : 'Pick a size'}
        </Text>
      </Popover.Dropdown>
    </Popover>
  );
}
