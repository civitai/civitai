import { Kbd, Text } from '@mantine/core';
import { useMediaQuery, useOs } from '@mantine/hooks';
import { RichTextEditor as RTE, useRichTextEditorContext } from '@mantine/tiptap';
import {
  IconAlertTriangle,
  IconAlignCenter,
  IconAlignJustified,
  IconAlignLeft,
  IconAlignRight,
  IconBrandYoutube,
  IconBulb,
  IconColumns2,
  IconColumnInsertRight,
  IconColumnRemove,
  IconColumns3,
  IconColumnsOff,
  IconHighlight,
  IconIndentDecrease,
  IconIndentIncrease,
  IconInfoCircle,
  IconLineHeight,
  IconList,
  IconLetterA,
  IconLibraryPhoto,
  IconListCheck,
  IconPhoto,
  IconPlus,
  IconRowInsertBottom,
  IconRowRemove,
  IconSubscript,
  IconSuperscript,
  IconTableOff,
  IconTableRow,
  IconSeparatorHorizontal,
} from '@tabler/icons-react';
import type { Editor } from '@tiptap/core';
import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';
import { setAlignment } from '~/components/RichTextEditor/TextAlignControl';
import type { TextAlignment } from '~/shared/tiptap/text-align';
import { Fragment, useMemo, useState } from 'react';
import { InsertEmbedControl } from '~/components/RichTextEditor/InsertEmbedControl';
import { InsertImageControl } from '~/components/RichTextEditor/InsertImageControl';
import {
  SpoilerBlockControl,
  SpoilerTextControl,
} from '~/components/RichTextEditor/InsertSpoilerControl';
import { InsertTimestampControl } from '~/components/RichTextEditor/InsertTimestampControl';
import { TextColorControl } from '~/components/RichTextEditor/TextColorControl';
import { constants } from '~/server/common/constants';
import type { CalloutKind, LineSpacing } from '~/shared/tiptap/article-block-values';
import { changeIndent, setParagraphStyle, toggleQuote } from '~/shared/tiptap/article-blocks';
import type { MediaType } from '~/shared/utils/prisma/enums';
import type { Choice } from './ToolControls';
import {
  ChoiceMenu,
  insertImageBesideText,
  insertImageRow,
  TableControl,
  ToolButton,
} from './ToolControls';
import classes from './ArticleToolbar.module.scss';

const InsertMarkdownControl = dynamic(() =>
  import('~/components/RichTextEditor/InsertMarkdownControl').then((m) => m.InsertMarkdownControl)
);

// Installed fonts only, so nothing downloads for readers. No quotes: the browser normalises them
// differently, and `sameFont` compares what comes back.
const FONTS = [
  { label: 'Serif', family: 'Georgia, Cambria, Times New Roman, serif' },
  { label: 'Slab', family: 'Rockwell, Roboto Slab, Courier New, serif' },
  { label: 'Rounded', family: 'ui-rounded, Arial Rounded MT Bold, Nunito, sans-serif' },
  {
    label: 'Condensed',
    family: 'Arial Narrow, Roboto Condensed, sans-serif-condensed, sans-serif',
  },
  { label: 'Handwritten', family: 'Bradley Hand, Segoe Print, Comic Sans MS, cursive' },
  { label: 'Display', family: 'Impact, Haettenschweiler, Anton, sans-serif' },
  { label: 'Mono', family: 'Menlo, Consolas, Courier New, monospace' },
];
const sameFont = (a: string | undefined, b: string) => a?.replace(/["']/g, '') === b;

// Stored in em, so a size keeps its proportion to the article's own text, which is larger than 16px.
const BASE_FONT_SIZE = 16;
const FONT_SIZES = [12, 14, 16, 18, 20, 24, 32];
const LINE_SPACING_LABELS: { value: LineSpacing | null; label: string }[] = [
  { value: 'tight', label: 'Tight' },
  { value: null, label: 'Normal' },
  { value: 'relaxed', label: 'Relaxed' },
  { value: 'double', label: 'Double' },
];
const ALIGNMENTS = [
  { value: 'left', label: 'Align left', shortcut: 'Mod+Shift+L', Icon: IconAlignLeft },
  { value: 'center', label: 'Center', shortcut: 'Mod+Shift+E', Icon: IconAlignCenter },
  { value: 'right', label: 'Align right', shortcut: 'Mod+Shift+R', Icon: IconAlignRight },
  { value: 'justify', label: 'Justify', shortcut: 'Mod+Shift+J', Icon: IconAlignJustified },
] satisfies { value: TextAlignment; label: string; shortcut: string; Icon: typeof IconBulb }[];
const CALLOUTS: { kind: CalloutKind; label: string; Icon: typeof IconBulb }[] = [
  { kind: 'note', label: 'Note', Icon: IconInfoCircle },
  { kind: 'tip', label: 'Tip', Icon: IconBulb },
  { kind: 'warning', label: 'Warning', Icon: IconAlertTriangle },
];

/** An empty box starts with its name in bold, which the author can change or delete. */
function toggleCalloutBox(editor: Editor, kind: CalloutKind, label: string) {
  const { empty, $from } = editor.state.selection;
  const starts = empty && !$from.parent.content.size && !editor.isActive('callout');
  const chain = editor.chain().focus().toggleCallout(kind);
  if (starts)
    chain.insertContent([
      { type: 'text', text: `${label}:`, marks: [{ type: 'bold' }] },
      { type: 'text', text: ' ' },
    ]);
  return chain.run();
}
// See-through, so text stays readable on the light and the dark site alike.
const HIGHLIGHTS = [
  'rgba(250, 176, 5, 0.35)',
  'rgba(18, 184, 134, 0.35)',
  'rgba(34, 139, 230, 0.35)',
  'rgba(230, 73, 128, 0.35)',
  'rgba(121, 80, 242, 0.35)',
];

type Tool = {
  label: string;
  control: ReactNode;
  /** `Mod` is Cmd on a Mac and Ctrl elsewhere. */
  shortcut?: string;
  /** Also on the phone toolbar, which has to fit two rows. The rest are under "All tools" there. */
  quick?: boolean;
  /** `menu`: opens tools that "All tools" lists one by one. `item`: in such a menu, so only listed there. */
  place?: 'menu' | 'item';
};

/** The article editor's toolbar, and the same tools listed by name under "All tools". */
export function ArticleToolbar({
  accepts,
  snippets,
  stickyToolbar,
  toolbarOffset,
}: {
  accepts: MediaType[];
  /** The snippets button, when they are on. Passed in: it opens an editor, so importing it here would be a cycle. */
  snippets?: ReactNode;
  stickyToolbar?: boolean;
  toolbarOffset?: number;
}) {
  const { editor } = useRichTextEditorContext();
  const isPhone = useMediaQuery('(max-width: 640px)');
  const isMac = ['macos', 'ios'].includes(useOs());
  const [showAll, setShowAll] = useState(false);

  const keys = (shortcut: string) => shortcut.replace('Mod', isMac ? 'Cmd' : 'Ctrl');
  const isActive = (name: string, attributes?: Record<string, unknown>) =>
    !!editor?.isActive(name, attributes);
  const button = (
    label: string,
    icon: ReactNode,
    run: Parameters<typeof ToolButton>[0]['run'],
    {
      shortcut,
      quick,
      ...state
    }: Partial<Pick<Tool, 'shortcut' | 'quick'>> & {
      active?: boolean;
      disabled?: boolean;
    } = {}
  ): Tool => ({
    label,
    shortcut,
    quick,
    control: (
      <ToolButton
        label={label}
        icon={icon}
        run={run}
        shortcut={shortcut && keys(shortcut)}
        {...state}
      />
    ),
  });

  const variant = editor?.getAttributes('paragraph').variant ?? null;
  const quote = isActive('blockquote')
    ? editor?.getAttributes('blockquote').variant ?? 'quote'
    : null;
  const plain = !quote && isActive('paragraph');
  const heading = (level: 1 | 2 | 3 | 4, style: Choice['style']): Choice => ({
    label: `Heading ${level}`,
    style: { fontWeight: 700, ...style },
    active: isActive('heading', { level }),
    run: () => editor?.chain().focus().setHeading({ level }).run(),
  });
  const textStyles: Choice[] = [
    {
      label: 'Paragraph',
      active: plain && !variant,
      run: () => editor && setParagraphStyle(editor, null),
    },
    {
      label: 'Lead paragraph',
      style: { fontSize: 17 },
      active: plain && variant === 'lead',
      run: () => editor && setParagraphStyle(editor, 'lead'),
    },
    {
      label: 'Small print',
      style: { fontSize: 12 },
      active: plain && variant === 'small',
      run: () => editor && setParagraphStyle(editor, 'small'),
    },
    {
      label: 'Caption',
      style: { fontSize: 12, fontStyle: 'italic' },
      active: plain && variant === 'caption',
      run: () => editor && setParagraphStyle(editor, 'caption'),
    },
    heading(1, { fontSize: 22 }),
    heading(2, { fontSize: 19 }),
    heading(3, { fontSize: 16 }),
    heading(4, { fontSize: 12, letterSpacing: '.04em', textTransform: 'uppercase' }),
    { label: 'Quote', active: quote === 'quote', run: () => editor && toggleQuote(editor, null) },
    {
      label: 'Pull quote',
      style: { fontFamily: 'Georgia, serif', fontSize: 17 },
      active: quote === 'pull',
      run: () => editor && toggleQuote(editor, 'pull'),
    },
    {
      label: 'Code block',
      style: { fontFamily: 'monospace' },
      active: isActive('codeBlock'),
      run: () => editor?.chain().focus().toggleCodeBlock().run(),
    },
  ];

  const textStyle = editor?.getAttributes('textStyle') ?? {};
  const fonts: Choice[] = [
    {
      label: 'Sans',
      active: !textStyle.fontFamily,
      run: () => editor?.chain().focus().unsetFontFamily().run(),
    },
    ...FONTS.map(({ label, family }) => ({
      label,
      style: { fontFamily: family },
      active: sameFont(textStyle.fontFamily, family),
      run: () => editor?.chain().focus().setFontFamily(family).run(),
    })),
  ];
  const sizes: Choice[] = FONT_SIZES.map((size) => {
    const value = size === BASE_FONT_SIZE ? undefined : `${size / BASE_FONT_SIZE}em`;
    return {
      label: `${size}`,
      active: (textStyle.fontSize ?? undefined) === value,
      run: () =>
        (value
          ? editor?.chain().focus().setFontSize(value)
          : editor?.chain().focus().unsetFontSize()
        )?.run(),
    };
  });
  const lineSpacing = editor?.getAttributes('paragraph').lineSpacing ?? null;
  const lineSpacings: Choice[] = LINE_SPACING_LABELS.map(({ value, label }) => ({
    label,
    active: lineSpacing === value,
    run: () => editor?.chain().focus().updateAttributes('paragraph', { lineSpacing: value }).run(),
  }));

  const isAligned = (value: TextAlignment) => !!editor?.isActive({ textAlign: value });
  const alignments = ALIGNMENTS.map(({ value, label, shortcut, Icon }) =>
    button(label, <Icon size={16} stroke={1.5} />, (e) => setAlignment(e, value), {
      shortcut,
      // Unaligned text reads as left.
      active:
        value === 'left'
          ? !ALIGNMENTS.some((other) => other.value !== 'left' && isAligned(other.value))
          : isAligned(value),
    })
  );

  const inTable = isActive('table');
  const inColumns = isActive('columns');
  const inRow = isActive('columns', { layout: 'images' });
  const insertColumns = (count: number) =>
    editor
      ?.chain()
      .focus()
      .insertColumns(Array.from({ length: count }, () => [{ type: 'paragraph' }]))
      .run();
  const columnChoices: Choice[] = [
    {
      label: 'Two columns',
      icon: <IconColumns2 size={16} stroke={1.5} />,
      disabled: inColumns,
      run: () => insertColumns(2),
    },
    {
      label: 'Three columns',
      icon: <IconColumns3 size={16} stroke={1.5} />,
      disabled: inColumns,
      run: () => insertColumns(3),
    },
    {
      label: 'Image beside text',
      icon: <IconPhoto size={16} stroke={1.5} />,
      disabled: inColumns,
      run: () => editor && insertImageBesideText(editor),
    },
  ];
  const blockChoices: Choice[] = [
    {
      label: 'Divider',
      icon: <IconSeparatorHorizontal size={16} stroke={1.5} />,
      run: () => editor?.chain().focus().setHorizontalRule().run(),
    },
    ...CALLOUTS.map(({ kind, label, Icon }) => ({
      label,
      icon: <Icon size={16} stroke={1.5} />,
      active: isActive('callout', { kind }),
      run: () => editor && toggleCalloutBox(editor, kind, label),
    })),
  ];
  const listed = (choices: Choice[]): Tool[] =>
    choices.map(({ label, icon, active, disabled, run }) => ({
      ...button(label, icon, run, { active, disabled }),
      place: 'item',
    }));

  const groups: { name: string; tools: Tool[] }[] = [
    {
      name: 'History',
      tools: [
        { label: 'Undo', shortcut: 'Mod+Z', quick: true, control: <RTE.Undo /> },
        { label: 'Redo', shortcut: 'Mod+Shift+Z', quick: true, control: <RTE.Redo /> },
      ],
    },
    {
      name: 'Text style',
      tools: [
        {
          label: 'Text style',
          shortcut: 'Mod+Alt+1 to 4',
          quick: true,
          control: <ChoiceMenu label="Text style" choices={textStyles} fallback="Mixed" />,
        },
      ],
    },
    {
      name: 'Font',
      tools: [
        { label: 'Font', control: <ChoiceMenu label="Font" choices={fonts} fallback="Font" /> },
        {
          label: 'Text size',
          control: <ChoiceMenu label="Text size" choices={sizes} fallback="Size" />,
        },
      ],
    },
    {
      name: 'Text',
      tools: [
        { label: 'Bold', shortcut: 'Mod+B', quick: true, control: <RTE.Bold /> },
        { label: 'Italic', shortcut: 'Mod+I', quick: true, control: <RTE.Italic /> },
        { label: 'Underline', shortcut: 'Mod+U', quick: true, control: <RTE.Underline /> },
        {
          label: 'Strikethrough',
          shortcut: 'Mod+Shift+S',
          control: <RTE.Strikethrough />,
        },
        button(
          'Superscript',
          <IconSuperscript size={16} stroke={1.5} />,
          (e) => e.chain().focus().unsetSubscript().toggleSuperscript().run(),
          { shortcut: 'Mod+.', active: isActive('superscript') }
        ),
        button(
          'Subscript',
          <IconSubscript size={16} stroke={1.5} />,
          (e) => e.chain().focus().unsetSuperscript().toggleSubscript().run(),
          { shortcut: 'Mod+,', active: isActive('subscript') }
        ),
        { label: 'Clear formatting', control: <RTE.ClearFormatting /> },
        { label: 'Code block', shortcut: 'Mod+Alt+C', control: <RTE.CodeBlock /> },
      ],
    },
    {
      name: 'Color',
      tools: [
        {
          label: 'Text color',
          control: (
            <TextColorControl
              colors={constants.richTextEditor.presetColors}
              icon={<IconLetterA size={16} stroke={2} />}
            />
          ),
        },
        {
          label: 'Highlight',
          control: (
            <TextColorControl
              colors={HIGHLIGHTS}
              target="backgroundColor"
              icon={<IconHighlight size={16} stroke={1.5} />}
            />
          ),
        },
      ],
    },
    {
      name: 'Paragraph',
      tools: [
        ...alignments,
        {
          label: 'Line spacing',
          control: (
            <ChoiceMenu
              label="Line spacing"
              icon={<IconLineHeight size={16} stroke={1.5} />}
              choices={lineSpacings}
            />
          ),
        },
      ],
    },
    {
      name: 'Lists and indent',
      tools: [
        { label: 'Bullet list', shortcut: 'Mod+Shift+8', quick: true, control: <RTE.BulletList /> },
        {
          label: 'Numbered list',
          shortcut: 'Mod+Shift+7',
          quick: true,
          control: <RTE.OrderedList />,
        },
        button(
          'Checklist',
          <IconListCheck size={16} stroke={1.5} />,
          (e) => e.chain().focus().toggleTaskList().run(),
          { shortcut: 'Mod+Shift+9', active: isActive('taskList') }
        ),
        button('Decrease indent', <IconIndentDecrease size={16} stroke={1.5} />, (e) =>
          changeIndent(e, -1)
        ),
        button('Increase indent', <IconIndentIncrease size={16} stroke={1.5} />, (e) =>
          changeIndent(e, 1)
        ),
      ],
    },
    {
      name: 'Links',
      tools: [
        { label: 'Link', quick: true, control: <RTE.Link /> },
        { label: 'Remove link', control: <RTE.Unlink /> },
      ],
    },
    {
      name: 'Media',
      tools: [
        { label: 'Image or video', quick: true, control: <InsertImageControl accepts={accepts} /> },
        button('Images side by side', <IconLibraryPhoto size={16} stroke={1.5} />, insertImageRow, {
          disabled: inColumns,
        }),
        {
          label: 'Embed a link',
          // The default icon is the same as the code block's, which sits in this toolbar too.
          control: <InsertEmbedControl icon={<IconBrandYoutube size={16} stroke={1.5} />} />,
        },
      ],
    },
    {
      name: 'Blocks',
      tools: [
        { label: 'Table', control: <TableControl disabled={inTable} /> },
        {
          label: 'Columns',
          place: 'menu',
          control: (
            <ChoiceMenu
              label="Columns"
              icon={<IconColumns2 size={16} stroke={1.5} />}
              choices={columnChoices}
            />
          ),
        },
        ...listed(columnChoices),
        ...(inColumns
          ? [
              button(
                inRow ? 'Remove row, keep images' : 'Remove columns, keep content',
                <IconColumnsOff size={16} stroke={1.5} />,
                (e) => e.chain().focus().unsetColumns().run(),
                { quick: true }
              ),
            ]
          : []),
        {
          label: 'Insert',
          place: 'menu',
          control: (
            <ChoiceMenu
              label="Insert"
              icon={
                <>
                  <IconPlus size={14} stroke={1.5} />
                  <span className="ml-1 text-xs">Insert</span>
                </>
              }
              choices={blockChoices}
            />
          ),
        },
        ...listed(blockChoices),
      ],
    },
    {
      name: 'This table',
      tools: inTable
        ? [
            button(
              'Add row below',
              <IconRowInsertBottom size={16} stroke={1.5} />,
              (e) => e.chain().focus().addRowAfter().run(),
              { quick: true }
            ),
            button(
              'Add column after',
              <IconColumnInsertRight size={16} stroke={1.5} />,
              (e) => e.chain().focus().addColumnAfter().run(),
              { quick: true }
            ),
            button(
              'Delete row',
              <IconRowRemove size={16} stroke={1.5} />,
              (e) => e.chain().focus().deleteRow().run(),
              { quick: true }
            ),
            button(
              'Delete column',
              <IconColumnRemove size={16} stroke={1.5} />,
              (e) => e.chain().focus().deleteColumn().run(),
              { quick: true }
            ),
            button(
              'Toggle header row',
              <IconTableRow size={16} stroke={1.5} />,
              (e) => e.chain().focus().toggleHeaderRow().run(),
              { quick: true }
            ),
            button(
              'Delete table',
              <IconTableOff size={16} stroke={1.5} />,
              (e) => e.chain().focus().deleteTable().run(),
              { quick: true }
            ),
          ]
        : [],
    },
    {
      name: 'Spoilers',
      tools: [
        { label: 'Spoiler text', control: <SpoilerTextControl /> },
        { label: 'Spoiler block', control: <SpoilerBlockControl /> },
      ],
    },
    {
      name: 'Text to insert',
      tools: [
        { label: 'Insert Markdown', control: <InsertMarkdownControl /> },
        { label: 'Timestamp', control: <InsertTimestampControl /> },
      ],
    },
    {
      name: 'Snippets',
      tools: snippets ? [{ label: 'Snippets', control: snippets }] : [],
    },
  ];

  return (
    <RTE.Toolbar className={classes.toolbar} sticky={stickyToolbar} stickyOffset={toolbarOffset}>
      {groups.map(({ name, tools }) => {
        const shown = tools.filter((tool) => tool.place !== 'item' && (tool.quick || !isPhone));
        if (!shown.length) return null;
        return (
          <RTE.ControlsGroup key={name}>
            {shown.map(({ label, control }) => (
              <Fragment key={label}>{control}</Fragment>
            ))}
          </RTE.ControlsGroup>
        );
      })}
      <RTE.ControlsGroup className={classes.allTools}>
        <RTE.Control
          w="auto"
          px={8}
          active={showAll}
          aria-expanded={showAll}
          aria-label="All tools"
          title="All tools, by name"
          onClick={() => setShowAll((shown) => !shown)}
        >
          <IconList size={16} stroke={1.5} />
          <span className="ml-1 whitespace-nowrap text-xs">All tools</span>
        </RTE.Control>
      </RTE.ControlsGroup>
      {showAll && (
        <div className={classes.tools} role="group" aria-label="All tools by name">
          <div className={classes.toolGroups}>
            {groups
              .map((group) => ({
                ...group,
                tools: group.tools.filter((tool) => tool.place !== 'menu'),
              }))
              .filter(({ tools }) => tools.length)
              .map(({ name, tools }) => (
                <div key={name} className={classes.toolGroup}>
                  <Text size="xs" fw={600} c="dimmed" mb={4}>
                    {name}
                  </Text>
                  {tools.map(({ label, control, shortcut }) => (
                    // A label around its button: clicking the name clicks the button.
                    <label key={label} className={classes.tool}>
                      {control}
                      <Text span size="sm" className="flex-1">
                        {label}
                      </Text>
                      {shortcut && !isPhone && <Kbd size="xs">{keys(shortcut)}</Kbd>}
                    </label>
                  ))}
                </div>
              ))}
          </div>
        </div>
      )}
    </RTE.Toolbar>
  );
}

const WORDS_PER_MINUTE = 220;

export function ArticleStatusBar() {
  const { editor } = useRichTextEditorContext();
  const doc = editor?.state.doc;
  const words = useMemo(
    () => doc?.textBetween(0, doc.content.size, ' ', ' ').match(/\S+/g)?.length ?? 0,
    [doc]
  );
  return (
    <div className={classes.statusBar}>
      <span>{words === 1 ? '1 word' : `${words.toLocaleString()} words`}</span>
      <span>{Math.max(1, Math.ceil(words / WORDS_PER_MINUTE))} min read</span>
    </div>
  );
}
