import type { Attribute, ChainedCommands, Editor } from '@tiptap/core';
import { Extension, Node, findParentNode, mergeAttributes } from '@tiptap/core';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Subscript } from '@tiptap/extension-subscript';
import { Superscript } from '@tiptap/extension-superscript';
import { Fragment, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type {
  CalloutKind,
  ColumnsLayout,
  ParagraphVariant,
} from '~/shared/tiptap/article-block-values';
import {
  CALLOUT_KINDS,
  COLUMNS_LAYOUTS,
  INDENTS,
  LINE_SPACINGS,
  PARAGRAPH_VARIANTS,
  QUOTE_VARIANTS,
} from '~/shared/tiptap/article-block-values';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    callout: {
      /** Wraps the selection in a box, changes the kind of the one it is in, or lifts it out of that kind. */
      toggleCallout: (kind: CalloutKind) => ReturnType;
    };
    columns: {
      /** Inserts columns, one per entry, each holding that entry's blocks. */
      insertColumns: (
        columns: { type: string; [key: string]: unknown }[][],
        layout?: ColumnsLayout
      ) => ReturnType;
      /** Replaces the columns around the cursor with their content, in order. */
      unsetColumns: () => ReturnType;
    };
  }
}

/** An attribute stored as `data-*` that only ever holds a listed value. */
function enumAttribute(
  name: string,
  dataName: string,
  values: readonly string[],
  keepOnSplit: boolean
): Attribute {
  const parse = (value: unknown) => (values.includes(value as string) ? (value as string) : null);
  return {
    default: null,
    keepOnSplit,
    parseHTML: (element) => parse(element.getAttribute(dataName)),
    renderHTML: (attributes) => {
      const value = parse(attributes[name]);
      return value ? { [dataName]: value } : {};
    },
  };
}

const BlockStyle = Extension.create({
  name: 'blockStyle',
  addGlobalAttributes() {
    return [
      {
        types: ['paragraph'],
        attributes: {
          variant: enumAttribute('variant', 'data-variant', PARAGRAPH_VARIANTS, false),
          indent: enumAttribute('indent', 'data-indent', INDENTS, true),
          lineSpacing: enumAttribute('lineSpacing', 'data-line-spacing', LINE_SPACINGS, true),
        },
      },
      {
        types: ['blockquote'],
        attributes: { variant: enumAttribute('variant', 'data-variant', QUOTE_VARIANTS, false) },
      },
    ];
  },
});

export const CalloutNode = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,

  addAttributes() {
    return {
      kind: {
        default: 'note',
        parseHTML: (element) => {
          const kind = element.getAttribute('data-kind');
          return CALLOUT_KINDS.includes(kind as CalloutKind) ? kind : 'note';
        },
        renderHTML: ({ kind }) => ({ 'data-kind': kind }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="callout"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes({ 'data-type': 'callout' }, HTMLAttributes), 0];
  },

  addCommands() {
    return {
      toggleCallout:
        (kind) =>
        ({ commands, editor }) => {
          if (editor.isActive(this.name, { kind })) return commands.lift(this.name);
          if (editor.isActive(this.name)) return commands.updateAttributes(this.name, { kind });
          return commands.wrapIn(this.name, { kind });
        },
    };
  },
});

// Holds any block, not images only: images are inline in the editor and blocks in the shared
// schema, so a content rule naming them could not build in both.
export const ColumnNode = Node.create({
  name: 'column',
  content: 'block+',
  isolating: true,

  parseHTML() {
    return [{ tag: 'div[data-type="column"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes({ 'data-type': 'column' }, HTMLAttributes), 0];
  },
});

export const ColumnsNode = Node.create({
  name: 'columns',
  group: 'block',
  content: 'column{2,4}',
  isolating: true,

  addAttributes() {
    return { layout: enumAttribute('layout', 'data-layout', COLUMNS_LAYOUTS, false) };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="columns"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes({ 'data-type': 'columns' }, HTMLAttributes), 0];
  },

  addCommands() {
    return {
      insertColumns:
        (columns, layout) =>
        ({ chain, editor }) => {
          if (editor.isActive(this.name)) return false;
          const start = editor.state.selection.from;
          return chain()
            .insertContent({
              type: this.name,
              attrs: { layout: layout ?? null },
              content: columns.map((content) => ({ type: 'column', content })),
            })
            .command(({ tr }) => {
              // The first paragraph of the first column, wherever the insert landed.
              let target: number | null = null;
              tr.doc.nodesBetween(Math.max(0, start - 1), tr.doc.content.size, (node, pos) => {
                if (target !== null) return false;
                if (node.type.name === 'column') target = pos + 2;
                return target === null;
              });
              if (target !== null) tr.setSelection(TextSelection.near(tr.doc.resolve(target)));
              return true;
            })
            .run();
        },
      unsetColumns:
        () =>
        ({ state, tr, dispatch }) => {
          const found = findParentNode((node) => node.type.name === this.name)(state.selection);
          if (!found) return false;
          if (dispatch) {
            const blocks: ProseMirrorNode[] = [];
            found.node.forEach((column) => column.forEach((block) => blocks.push(block)));
            tr.replaceWith(found.pos, found.pos + found.node.nodeSize, Fragment.from(blocks));
            tr.setSelection(TextSelection.near(tr.doc.resolve(found.pos + 1)));
          }
          return true;
        },
    };
  },
});

// The stock output also stores a label and an input, which the save sanitizer strips.
const ChecklistItem = TaskItem.extend({
  renderHTML({ HTMLAttributes }) {
    return ['li', mergeAttributes(HTMLAttributes, { 'data-type': 'taskItem' }), 0];
  },
}).configure({ nested: true });

/**
 * The article body's block styles, boxes, checklists and columns. In the article editor,
 * `tiptapExtensions` and RenderRichText alike; the article sanitizer keeps their markup through
 * `allowArticleBlocks`.
 */
export const articleBlockExtensions = [
  BlockStyle,
  Superscript,
  Subscript,
  TaskList,
  ChecklistItem,
  CalloutNode,
  ColumnsNode,
  ColumnNode,
];

/** One step in or out: a list item nests, a paragraph indents. */
export function changeIndent(editor: Editor, step: 1 | -1) {
  const chain = editor.chain().focus();
  const item = ['taskItem', 'listItem'].find((name) => editor.isActive(name));
  if (item) return (step > 0 ? chain.sinkListItem(item) : chain.liftListItem(item)).run();
  const next = Number(editor.getAttributes('paragraph').indent ?? 0) + step;
  if (next < 0 || next > INDENTS.length) return false;
  return chain.updateAttributes('paragraph', { indent: next ? String(next) : null }).run();
}

/** A plain paragraph in `variant`, out of any heading or quote it was in. */
export function setParagraphStyle(editor: Editor, variant: ParagraphVariant | null) {
  let chain: ChainedCommands = editor.chain().focus();
  if (editor.isActive('blockquote')) chain = chain.unsetBlockquote();
  return chain.setParagraph().updateAttributes('paragraph', { variant }).run();
}

/** Puts the text in a quote of this kind, or out of it when it already is in one. */
export function toggleQuote(editor: Editor, variant: 'pull' | null) {
  const chain = editor.chain().focus();
  if (!editor.isActive('blockquote'))
    return chain.setBlockquote().updateAttributes('blockquote', { variant }).run();
  if (editor.getAttributes('blockquote').variant === variant) return chain.unsetBlockquote().run();
  return chain.updateAttributes('blockquote', { variant }).run();
}
