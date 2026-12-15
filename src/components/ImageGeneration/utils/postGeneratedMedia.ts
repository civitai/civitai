import type { NextRouter } from 'next/router';
import { generationGraphPanel } from '~/store/generation-graph.store';
import {
  hasGeneratorMediaReceiver,
  orchestratorMediaTransmitter,
} from '~/store/post-image-transmitter.store';
import type { SongDetails } from '~/shared/form-graph/generation/audio/song-metadata';
import { removeEmpty } from '~/utils/object-helpers';
import type { GeneratedOutputRef } from '~/server/schema/post.schema';

/**
 * The key the post editor reads generated media back out of.
 *
 * 🔴 A constant because the store is a single-slot mailbox: `getData` DELETES
 * the entry on read and `setData` overwrites, so every writer and the reader
 * have to agree on one string. It was a bare `'generator'` literal in two
 * separate call sites, which is a shared mailbox nobody declares — and the
 * failure mode of getting it wrong is not an error, it is the poster landing in
 * an empty post editor with their output gone.
 */
export const GENERATOR_TRANSMITTER_KEY = 'generator';

/**
 * Mirrors the transmitter store's own row shape. Kept structural rather than
 * imported because the store does not export it — and the shape is the contract
 * `PostImageDropzone` reads back out, so a field added here without adding it
 * there transmits something nothing consumes.
 */
export type PostableGeneratedMedia = {
  url: string;
  meta?: Record<string, unknown>;
  generationWorkflowId?: string;
  generatedOutput?: GeneratedOutputRef;
  /** A song is posted as audio even when its blob is a video (an ACE song with a cover). */
  mediaType?: 'audio';
  audioMetadata?: SongDetails;
};

/**
 * Hand generated outputs to the post editor, creating the post if there is not
 * already one being edited.
 *
 * Four decisions, which is why this is shared rather than copied: the
 * transmitter key, the payload shape the dropzone consumes, the
 * already-on-the-editor `replace` fork, and closing the generation panel. The
 * fork is the fiddly one and the one nobody re-tests in a second copy.
 *
 * Throws whatever `createPost` throws — callers report it, because the two of
 * them word it differently.
 */
export async function postGeneratedMedia({
  media,
  router,
  createPost,
  extraQuery,
  onPostCreated,
}: {
  media: PostableGeneratedMedia[];
  router: NextRouter;
  createPost: () => Promise<{ id: number }>;
  /** Extra query params for the push. Undefined values are stripped. */
  extraQuery?: Record<string, string | undefined>;
  /**
   * Runs after the post exists and before the navigation. The product tour
   * advances here, and it has to be between the two: earlier and it steps ahead
   * of a post that may fail to create, later and the route change has already
   * unmounted what it points at. When the media is handed to a storyline
   * chapter's create page instead, no post is made here; it runs once that page
   * has the media.
   */
  onPostCreated?: () => void;
}) {
  orchestratorMediaTransmitter.setUrls(GENERATOR_TRANSMITTER_KEY, media);

  if (router.pathname === '/posts/[postId]/edit') {
    await router.replace(
      {
        pathname: '/posts/[postId]/edit',
        query: { postId: router.query.postId, src: GENERATOR_TRANSMITTER_KEY },
      },
      undefined,
      { shallow: true }
    );
    return null;
  }

  // Writing a storyline chapter (`storyline` starts one, `continues` adds the next):
  // the create page owns the post, because only it creates one linked to the
  // storyline or parent chapter. A post made here has neither, so the media goes to
  // that page's dropzone instead. Without a dropzone mounted (chapter 1 already
  // written or drafted, or the storyline still loading) nothing would read it, so
  // the post is made here as before.
  if (
    router.pathname === '/posts/create' &&
    (router.query.storyline || router.query.continues) &&
    hasGeneratorMediaReceiver()
  ) {
    await router.replace(
      {
        pathname: '/posts/create',
        query: {
          ...router.query,
          ...removeEmpty(extraQuery ?? {}),
          src: GENERATOR_TRANSMITTER_KEY,
        },
      },
      undefined,
      { shallow: true }
    );
    // The tour's Post step is its last: `next` ends it. Left running, its overlay
    // stays over the page with nothing behind it to click once the panel closes.
    onPostCreated?.();
    generationGraphPanel.close();
    return null;
  }

  const post = await createPost();
  onPostCreated?.();
  await router.push({
    pathname: '/posts/[postId]/edit',
    query: removeEmpty({
      postId: post.id,
      src: GENERATOR_TRANSMITTER_KEY,
      ...extraQuery,
    }),
  });
  generationGraphPanel.close();
  return post;
}
