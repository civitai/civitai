import type { ChatToolCall } from '@civitai/components-chat/civitai-chat';

type Generation = {
  workflowId: string;
  createdAt?: string | Date;
  prompt?: string;
  outputs: { id: string; url: string; type: 'image' | 'video' | 'audio' }[];
};

/** Sends `text` from the chat the node was rendered into, as if the user typed it. */
function sendFromChat(node: Node, text: string) {
  const chat = (node.getRootNode() as ShadowRoot).host as
    | (Element & { send?(text: string): void })
    | null;
  chat?.send?.(text);
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  style: string,
  props: Partial<HTMLElementTagNameMap[K]> = {}
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.setAttribute('style', style);
  return node;
}

const BUTTON =
  'font: inherit; font-size: 12px; padding: 2px 8px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.25); background: rgba(0,0,0,0.55); color: #fff; cursor: pointer;';

/**
 * `list_my_generations` in the chat: each generation's prompt and date over its pictures, with Post on
 * each and Post all on the generation. A button sends the request as a message, so the post goes
 * through start_post like any other. Inline styles: this renders inside the chat's shadow root.
 */
export function renderGenerations(call: ChatToolCall): unknown {
  if (call.state !== 'done') return undefined;
  const generations = (call.output as { generations?: Generation[] } | undefined)?.generations;
  if (!generations) return undefined;
  if (!generations.length) return 'No finished generations to show yet.';

  const list = element('div', 'display: flex; flex-direction: column; gap: 12px; margin: 4px 0;');
  generations.forEach((generation, index) => {
    const row = element('div', 'display: flex; flex-direction: column; gap: 6px;');
    const head = element('div', 'display: flex; align-items: baseline; gap: 8px; font-size: 12px;');
    const label = element(
      'span',
      'flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.8;',
      {
        textContent: `${index + 1}. ${generation.prompt || 'Untitled generation'}`,
        title: generation.prompt ?? '',
      }
    );
    head.append(label);
    if (generation.createdAt)
      head.append(
        element('span', 'opacity: 0.6; white-space: nowrap;', {
          textContent: new Date(generation.createdAt).toLocaleDateString(),
        })
      );
    const postAll = element('button', BUTTON, {
      type: 'button',
      textContent: `Post all ${generation.outputs.length}`,
    });
    postAll.addEventListener('click', () =>
      sendFromChat(
        postAll,
        `Post all of generation ${index + 1} (workflow ${generation.workflowId}).`
      )
    );
    head.append(postAll);
    row.append(head);

    const grid = element(
      'div',
      'display: grid; grid-template-columns: repeat(auto-fill, minmax(88px, 1fr)); gap: 6px;'
    );
    generation.outputs.forEach((output) => {
      const cell = element(
        'div',
        'position: relative; aspect-ratio: 1; border-radius: 8px; overflow: hidden; background: rgba(127,127,127,0.15);'
      );
      const media =
        output.type === 'video'
          ? element('video', 'width: 100%; height: 100%; object-fit: cover;', {
              src: output.url,
              muted: true,
              loop: true,
              autoplay: true,
              playsInline: true,
            })
          : element('img', 'width: 100%; height: 100%; object-fit: cover;', {
              src: output.url,
              alt: generation.prompt ?? '',
              loading: 'lazy',
            });
      const post = element('button', `${BUTTON} position: absolute; right: 4px; bottom: 4px;`, {
        type: 'button',
        textContent: 'Post',
      });
      post.addEventListener('click', () =>
        sendFromChat(
          post,
          `Post output ${output.id} of generation ${index + 1} (workflow ${generation.workflowId}).`
        )
      );
      cell.append(media, post);
      grid.append(cell);
    });
    row.append(grid);
    list.append(row);
  });
  return list;
}
