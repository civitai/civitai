import { ActionIcon, Button, Group } from '@mantine/core';
import {
  IconColumnInsertRight,
  IconColumnRemove,
  IconColumnsOff,
  IconRowInsertBottom,
  IconRowRemove,
  IconTableOff,
  IconTableRow,
} from '@tabler/icons-react';
import { useMediaQuery } from '@mantine/hooks';
import { findParentNode, type Editor } from '@tiptap/core';
import { BubbleMenu } from '@tiptap/react/menus';
import rteClasses from '~/components/RichTextEditor/RichTextEditorComponent.module.scss';

export type BlockTool = {
  label: string;
  /** What the bar shows, when shorter than the name. */
  text?: string;
  Icon: typeof IconTableRow;
  isOn?: (editor: Editor) => boolean;
  run: (editor: Editor) => unknown;
};

function hasHeaderRow(editor: Editor) {
  const row = findParentNode((node) => node.type.name === 'table')(editor.state.selection)?.node
    .firstChild;
  return !!row?.childCount && row.children.every((cell) => cell.type.name === 'tableHeader');
}

export const TABLE_TOOLS: BlockTool[] = [
  {
    label: 'Add row below',
    text: 'Row',
    Icon: IconRowInsertBottom,
    run: (e) => e.chain().focus().addRowAfter().run(),
  },
  {
    label: 'Add column after',
    text: 'Column',
    Icon: IconColumnInsertRight,
    run: (e) => e.chain().focus().addColumnAfter().run(),
  },
  {
    label: 'Remove row',
    Icon: IconRowRemove,
    run: (e) => e.chain().focus().deleteRow().run(),
  },
  {
    label: 'Remove column',
    Icon: IconColumnRemove,
    run: (e) => e.chain().focus().deleteColumn().run(),
  },
  {
    label: 'Header row',
    Icon: IconTableRow,
    isOn: hasHeaderRow,
    run: (e) => e.chain().focus().toggleHeaderRow().run(),
  },
  {
    label: 'Remove table',
    Icon: IconTableOff,
    run: (e) => e.chain().focus().deleteTable().run(),
  },
];

const removeColumns = (label: string): BlockTool => ({
  label,
  Icon: IconColumnsOff,
  run: (e) => e.chain().focus().unsetColumns().run(),
});
const COLUMN_TOOLS = [removeColumns('Remove columns, keep content')];
const ROW_TOOLS = [removeColumns('Remove row, keep images')];
export const columnTools = (editor: Editor) =>
  editor.isActive('columns', { layout: 'images' }) ? ROW_TOOLS : COLUMN_TOOLS;

/** Tools for the table or columns the cursor is in, at the block so the toolbar never grows. */
export function BlockBar({ editor }: { editor: Editor }) {
  return (
    <>
      <Bar
        editor={editor}
        name="table"
        shown={() => editor.isActive('table')}
        tools={TABLE_TOOLS}
      />
      <Bar
        editor={editor}
        name="columns"
        shown={() => editor.isActive('columns') && !editor.isActive('table')}
        tools={columnTools(editor)}
      />
    </>
  );
}

function Bar({
  editor,
  name,
  shown,
  tools,
}: {
  editor: Editor;
  name: 'table' | 'columns';
  shown: () => boolean;
  tools: BlockTool[];
}) {
  const isPhone = useMediaQuery('(max-width: 640px)');
  // Six names would take three rows on a phone.
  const iconsOnly = isPhone && tools.length > 1;
  return (
    <BubbleMenu
      editor={editor}
      pluginKey={`${name}Bar`}
      // Selected text and a selected image have their own menus, which would sit under this one.
      shouldShow={({ state }) => state.selection.empty && shown()}
      getReferencedVirtualElement={() => {
        const block = findParentNode((node) => node.type.name === name)(editor.state.selection);
        const dom = block && editor.view.nodeDOM(block.pos);
        return dom instanceof HTMLElement ? dom : null;
      }}
      options={{ placement: 'top-start' }}
      className={rteClasses.bubbleTooltip}
    >
      <Group
        gap={2}
        role="group"
        aria-label={name === 'table' ? 'Table tools' : 'Column tools'}
        className="max-w-[calc(100vw-4.5rem)] rounded-md border border-solid border-gray-3 p-1 dark:border-dark-4"
      >
        {tools.map(({ label, text, Icon, isOn, run }) => {
          const on = isOn?.(editor);
          const props = {
            type: 'button' as const,
            variant: on ? 'light' : 'subtle',
            color: on ? 'blue' : 'gray',
            c: on ? undefined : 'var(--mantine-color-text)',
            'aria-label': label,
            'aria-pressed': on,
            title: label,
            onClick: () => run(editor),
          };
          return iconsOnly ? (
            <ActionIcon key={label} {...props} size={36}>
              <Icon size={18} stroke={1.5} />
            </ActionIcon>
          ) : (
            <Button
              key={label}
              {...props}
              size="compact-sm"
              fz="xs"
              leftSection={<Icon size={14} stroke={1.5} />}
            >
              {text ?? label}
            </Button>
          );
        })}
      </Group>
    </BubbleMenu>
  );
}
