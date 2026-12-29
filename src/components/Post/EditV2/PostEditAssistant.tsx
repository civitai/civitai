import { useMemo, useRef } from 'react';
import type { ChatExample } from '@civitai/components-chat/civitai-chat';
import { useSiteSuggestions } from '~/components/Assistant/suggestions';
import type { SiteTool } from '~/components/Assistant/webmcp';
import { useSiteTool } from '~/components/Assistant/webmcp';
import { usePostEditStore } from '~/components/Post/EditV2/PostEditProvider';
import { usePostPublishHandle } from '~/components/Post/EditV2/post-publish-handle';
import type { PendingPublish } from '~/components/Post/EditV2/publish-confirmation';
import {
  confirmationDecision,
  draftFingerprint,
} from '~/components/Post/EditV2/publish-confirmation';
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
  const publishHandle = usePostPublishHandle();
  // The summary the user is asked about: its code, the reply it was shown in, and what it covered.
  const pendingPublish = useRef<PendingPublish | null>(null);
  const previewReply = useRef(0);
  const mediaIds = useMemo(
    () => (images ?? []).flatMap((image) => (image.type === 'added' ? [image.data.id] : [])),
    [images]
  );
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
            'Fills in the post the user is editing on this page: sets its title when it has none, adds tags, and writes the description when it is still empty. Tags the site refuses come back in tagsRejected with the reason; tell the user. The user sees the change in the editor.',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string', maxLength: POST_TITLE_MAX_LENGTH },
              replaceTitle: {
                type: 'boolean',
                description:
                  'Replace a title the user already wrote. Only when they asked for a new one.',
              },
              description: { type: 'string', description: 'One or two plain sentences.' },
              tags: { type: 'array', maxItems: POST_TAG_LIMIT, items: { type: 'string' } },
            },
          },
          outputSchema: {
            type: 'object',
            properties: {
              title: { type: ['boolean', 'string'] },
              description: { type: ['boolean', 'string'] },
              tagsAdded: { type: 'array', items: { type: 'string' } },
              tagsRejected: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { tag: { type: 'string' }, reason: { type: 'string' } },
                },
              },
            },
          },
        },
        execute: async ({ title, replaceTitle, description, tags }) => {
          if (!post) throw new Error('There is no post open in the editor.');
          const done: Record<string, unknown> = {};
          if (typeof title === 'string' && title.trim()) {
            if (post.title && replaceTitle !== true)
              done.title = 'kept: the user already wrote one';
            else {
              setField('title', title.trim().slice(0, POST_TITLE_MAX_LENGTH));
              done.title = true;
            }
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
            const rejected = results.flatMap((result, index) =>
              result.status === 'rejected'
                ? [
                    {
                      tag: names[index]!,
                      reason:
                        result.reason instanceof Error
                          ? result.reason.message
                          : 'The site refused it.',
                    },
                  ]
                : []
            );
            if (rejected.length) done.tagsRejected = rejected;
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

  useSiteTool(
    useMemo<SiteTool>(
      () => ({
        name: 'publish_post',
        naturalLanguageProperties: {
          description:
            'Publishes the post the user is editing on this page, in two steps. First call it without `confirmation`: it answers with a summary of what will be published, or why it cannot be yet. Show the user that summary and ask "Everything look good?". Only when they answer yes, call it again with the `confirmation` it gave. Never publish without that yes; if anything changes, ask again.',
          inputSchema: {
            type: 'object',
            properties: {
              confirmation: {
                type: 'string',
                description: 'The code from the summary the user said yes to.',
              },
            },
          },
          outputSchema: { type: 'object', properties: {} },
          annotations: { consequentialHint: true },
        },
        beforeCall: ({ confirmation }, { reply }) => {
          if (confirmation === undefined) {
            previewReply.current = reply;
            return { allow: true };
          }
          return confirmationDecision(pendingPublish.current, String(confirmation), reply);
        },
        execute: async ({ confirmation }) => {
          if (!post) throw new Error('There is no post open in the editor.');
          if (!publishHandle || publishHandle.postId !== post.id)
            throw new Error('The editor is still loading; try again in a moment.');
          if (publishHandle.problems.length)
            return { canPublish: false, problems: publishHandle.problems };
          const fingerprint = draftFingerprint(post, mediaIds);

          if (confirmation === undefined) {
            const code = Math.random().toString(36).slice(2, 10);
            pendingPublish.current = { code, reply: previewReply.current, fingerprint };
            return {
              canPublish: true,
              action: publishHandle.label,
              title: post.title,
              description: post.detail,
              tags: post.tags.map((tag) => tag.name),
              media: mediaIds.length,
              ...(publishHandle.imagesInReview
                ? {
                    note: `${publishHandle.imagesInReview} of its images are flagged for review and stay hidden from others until a moderator approves them.`,
                  }
                : {}),
              confirmation: code,
              next: 'Show this to the user and ask "Everything look good?". Publish only after they say yes.',
            };
          }

          const pending = pendingPublish.current;
          pendingPublish.current = null;
          if (!pending || pending.fingerprint !== fingerprint)
            return {
              published: false,
              reason: 'The post changed since the summary. Show the new summary and ask again.',
            };
          const outcome = await publishHandle.publish();
          return outcome.ok ? { published: true } : { published: false, reason: outcome.error };
        },
      }),
      [post, mediaIds, publishHandle]
    )
  );

  return null;
}
