import type { Node } from '@tiptap/core';
import { DOMSerializer } from '@tiptap/pm/model';
import classes from './ArticleToolbar.module.scss';

/** An embed node with a remove button in its corner while editing. */
export function withRemoveButton<T extends Node>(embed: T): T {
  return embed.extend({
    addNodeView() {
      return ({ node, editor, getPos }) => {
        const dom = document.createElement('div');
        dom.className = classes.removableEmbed;
        const toDOM = node.type.spec.toDOM;
        if (toDOM) dom.append(DOMSerializer.renderSpec(document, toDOM(node)).dom);

        const button = document.createElement('button');
        button.type = 'button';
        button.className = classes.removeEmbed;
        button.setAttribute('aria-label', 'Remove embed');
        button.title = 'Remove embed';
        button.textContent = '×';
        button.addEventListener('click', () => {
          const pos = getPos();
          if (typeof pos !== 'number' || !editor.isEditable) return;
          editor
            .chain()
            .focus()
            .deleteRange({ from: pos, to: pos + node.nodeSize })
            .run();
        });
        dom.append(button);
        return { dom, stopEvent: (event) => button.contains(event.target as globalThis.Node) };
      };
    },
  }) as T;
}
