import { useMemo } from 'react';
import type { ChatExample } from '@civitai/components-chat/civitai-chat';
import { useSiteSuggestions } from '~/components/Assistant/suggestions';
import type { SiteTool } from '~/components/Assistant/webmcp';
import { useSiteTool } from '~/components/Assistant/webmcp';
import { usePostEditStore } from '~/components/Post/EditV2/PostEditProvider';
import { POST_TAG_LIMIT, POST_TITLE_MAX_LENGTH } from '~/server/common/constants';
import { trpc } from '~/utils/trpc';

const SUGGESTIONS: ChatExample[] = [
  { title: 'Make a picture for this post', prompt: 'Help me make a picture for this post.' },
  {
    title: 'Fill in the title and tags',
    prompt: 'Look at the post I am editing and fill in a title and a few tags for it.',
  },
];

const paragraph = (text: string) =>
  `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`;

/** What the post editor offers an agent: the draft being edited, filling it in, and where to start. */
export function PostEditAssistant({
  setField,
}: {
  /** Writes a field of the post form, whose autosave is the only writer of the title and description. */
  setField: (name: 'title' | 'detail', value: string) => void;
}) {
  const [post, images, updatePost] = usePostEditStore((state) => [
    state.post,
    state.images,
    state.updatePost,
  ]);
  const { mutateAsync: addTag } = trpc.post.addTag.useMutation();
  useSiteSuggestions(SUGGESTIONS);

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'get_post_draft',
        naturalLanguageProperties: {
          description:
            'Reads the post the user is editing on this page: its title, description, tags and how many pictures or videos it has.',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: {
            type: 'object',
            properties: {
              title: { type: ['string', 'null'] },
              description: { type: ['string', 'null'] },
              tags: { type: 'array', items: { type: 'string' } },
              published: { type: 'boolean' },
              media: { type: 'number' },
            },
          },
          annotations: { readOnlyHint: true },
        },
        execute: () => ({
          title: post?.title ?? null,
          description: post?.detail ?? null,
          tags: post?.tags.map((tag) => tag.name) ?? [],
          published: !!post?.publishedAt,
          media: images.length,
        }),
      }),
      [post, images]
    )
  );

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'fill_post_draft',
        naturalLanguageProperties: {
          description:
            'Fills in the post the user is editing on this page: sets its title, adds tags, and writes the description when it is still empty. The user sees the change in the editor and publishes themselves.',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string', maxLength: POST_TITLE_MAX_LENGTH },
              description: { type: 'string', description: 'One or two plain sentences.' },
              tags: { type: 'array', maxItems: POST_TAG_LIMIT, items: { type: 'string' } },
            },
          },
          outputSchema: {
            type: 'object',
            properties: {
              title: { type: 'boolean' },
              description: { type: ['boolean', 'string'] },
              tagsAdded: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        execute: async ({ title, description, tags }) => {
          if (!post) throw new Error('There is no post open in the editor.');
          const done: Record<string, unknown> = {};
          if (typeof title === 'string' && title.trim()) {
            setField('title', title.trim().slice(0, POST_TITLE_MAX_LENGTH));
            done.title = true;
          }
          if (typeof description === 'string' && description.trim()) {
            // The editor takes a value from outside only while it is empty.
            if (post.detail) done.description = 'kept: the user already wrote one';
            else {
              setField('detail', paragraph(description.trim()));
              done.description = true;
            }
          }
          if (Array.isArray(tags)) {
            const existing = new Set(post.tags.map((tag) => tag.name.toLowerCase()));
            const names = [...new Set(tags.filter((tag): tag is string => typeof tag === 'string'))]
              .map((name) => name.trim().toLowerCase())
              .filter((name) => name && !existing.has(name))
              .slice(0, Math.max(0, POST_TAG_LIMIT - post.tags.length));
            const results = await Promise.allSettled(
              names.map((name) => addTag({ id: post.id, name }))
            );
            const added = results.flatMap((result) =>
              result.status === 'fulfilled' ? [result.value] : []
            );
            if (added.length)
              updatePost((draft) => {
                draft.tags = [...draft.tags, ...added];
              });
            done.tagsAdded = added.map((tag) => tag.name);
          }
          return done;
        },
      }),
      [post, setField, addTag, updatePost]
    )
  );

  return null;
}
