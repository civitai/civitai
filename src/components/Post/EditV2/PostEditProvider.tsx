import { useDidUpdate, useLocalStorage } from '@mantine/hooks';
import { uniqBy } from 'lodash-es';
import Router from 'next/router';
import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { createStore, useStore } from 'zustand';
import { devtools } from 'zustand/middleware';
import { immer } from 'zustand/middleware/immer';
import { shallow } from 'zustand/shallow';
import { FileUploadProvider } from '~/components/FileUpload/FileUploadProvider';
import { dedupeAddedImages } from '~/components/Post/EditV2/post-edit-images';
import type { MediaUploadOnCompleteProps } from '~/hooks/useMediaUpload';
import type { PostEditQuerySchema } from '~/server/schema/post.schema';
import type {
  PostDetailEditable,
  PostEditImageDetail,
  PostEditTextDetail,
} from '~/server/services/post.service';
import type { Debouncer } from '~/utils/debouncer';
import { trpc } from '~/utils/trpc';
import { isDefined } from '~/utils/type-guards';

// #region [types]
type ExtendedParams = {
  postTitle?: string;
  confirmTitle?: React.ReactNode;
  confirmPublish?: boolean;
  confirmMessage?: string;
  afterPublish?: (data: { postId: number; publishedAt: Date }) => void | Promise<void>;
};
type Params = PostEditQuerySchema & ExtendedParams;
type Props = {
  post?: PostDetailEditable;
  params?: PostEditQuerySchema;
  children: React.ReactNode;
} & ExtendedParams;

export type PostEditMediaDetail = MediaUploadOnCompleteProps;
export type ControlledImage =
  | {
      type: 'added';
      data: PostEditImageDetail;
    }
  | {
      type: 'blocked' | 'resolving' | 'error';
      data: PostEditMediaDetail;
    };

type PostParams = Omit<PostDetailEditable, 'images'>;
type State = {
  post?: PostDetailEditable;
  images: ControlledImage[];
  /** Storyline text items, at their server `index` (shared with the images'). */
  texts: PostEditTextDetail[];
  isReordering: boolean;
  /** A title from Apply preset, for the post form to take only if its field is still empty. */
  presetTitle: string | null;
  setPresetTitle: (title: string | null) => void;
  collectionId?: number | null;
  collectionTagId: number | null;
  collectionItemExists?: boolean;
  setPost: (data: PostParams) => void;
  updatePost: (cb: (data: PostParams) => void) => void;
  setImages: (cb: (images: ControlledImage[]) => ControlledImage[]) => void;
  updateImage: (id: number, cb: (image: PostEditImageDetail) => void) => void;
  setTexts: (cb: (texts: PostEditTextDetail[]) => PostEditTextDetail[]) => void;
  toggleReordering: () => void;
  /** Returns its own unregister, so callers can use it as an effect cleanup. */
  registerPendingSave: (key: string, flush: () => void) => () => void;
  flushPendingSaves: () => void;
  updateCollection: (
    collectionId: number | null,
    tagId?: number | null,
    collectionItemExists?: boolean
  ) => void;
};
// #endregion

// #region [create store]
type Store = ReturnType<typeof createContextStore>;
export const createContextStore = (post?: PostDetailEditable) => {
  // Deliberately outside the store's reactive state: these are per-mount callbacks, not data.
  // Keeping them here means registering costs no `set()` (so no notification to every
  // subscriber, and nothing extra for the devtools middleware to serialize) and lets the many
  // tool/technique rows register at once — a single slot would silently drop all but the last.
  const pendingSaves = new Map<string, () => void>();

  return createStore<State>()(
    devtools(
      immer((set) => ({
        post,
        images: dedupeAddedImages(
          post?.images.map((data, index) => ({
            type: 'added' as const,
            data: { ...data, index: data.index ?? index },
          })) ?? []
        ),
        texts: post?.texts ?? [],
        isReordering: false,
        presetTitle: null,
        setPresetTitle: (presetTitle) => set({ presetTitle }),
        collectionId: post?.collectionId,
        collectionTagId: post?.collectionTagId ?? null,
        collectionItemExists: post?.collectionItemExists,
        /**
         * @deprecated
         */
        setPost: (post) => set({ post: { ...post, images: [] } }),
        updatePost: (cb) =>
          set(({ post }) => {
            if (!post) return;
            cb(post);
          }),
        setImages: (cb) =>
          set((state) => {
            state.images = dedupeAddedImages(cb(state.images));
          }),
        updateImage: (id, cb) =>
          set((state) => {
            const index = state.images.findIndex((x) => x.type === 'added' && x.data.id === id);
            if (index > -1) cb(state.images[index].data as PostEditImageDetail);
          }),
        setTexts: (cb) =>
          set((state) => {
            state.texts = cb(state.texts);
          }),
        toggleReordering: () =>
          set((state) => {
            state.isReordering = !state.isReordering;
          }),
        registerPendingSave: (key, flush) => {
          pendingSaves.set(key, flush);
          return () => {
            if (pendingSaves.get(key) === flush) pendingSaves.delete(key);
          };
        },
        flushPendingSaves: () => {
          for (const flush of pendingSaves.values()) flush();
        },
        updateCollection: (collectionId, tagId, collectionItemExists) =>
          set({
            collectionId,
            collectionTagId: tagId,
            // Generally speaking we are sure it exists/will exist. However, if it's forcefully set as false, then we should respect that.
            collectionItemExists: collectionItemExists ?? true,
          }),
      })),
      {
        name: 'PostDetailEditable',
        // `import.meta.env` doesn't exist in a Next bundle, so zustand's own default resolves
        // to enabled everywhere — which serializes the whole store, images included, on every
        // `set()` for anyone with the Redux devtools extension installed.
        enabled: process.env.NODE_ENV !== 'production',
      }
    )
  );
};
// #endregion

// #region [state context]
const StoreContext = createContext<Store | null>(null);
export function usePostEditStore<T>(selector: (state: State) => T) {
  const store = useContext(StoreContext);
  if (!store) throw new Error('missing PostEditProvider');
  return useStore(store, selector, shallow);
}
// #endregion

/**
 * Lets an intentional exit flush this debouncer before it navigates. An effect is the right
 * shape here and not an incidental one: the registry lives outside React, so registering is a
 * subscription, and the unregister has to run on unmount or a stale row's flush outlives it.
 */
export function usePendingSave(key: string, debouncer: Debouncer) {
  const registerPendingSave = usePostEditStore((state) => state.registerPendingSave);
  useEffect(() => registerPendingSave(key, debouncer.flush), [registerPendingSave, key, debouncer]);
}
// #endregion

// #region [params context]
const ParamsContext = createContext<Params | null>(null);
export function usePostEditParams() {
  const context = useContext(ParamsContext);
  if (!context) throw new Error('missing ParamsContext');
  return context;
}
// #endregion

// #region [provider]
export function PostEditProvider({ post, params = {}, children, ...extendedParams }: Props) {
  const queryUtils = trpc.useUtils();
  const [store] = useState(() => createContextStore(post));
  // Keyed on data only: `confirmTitle` is JSX and `afterPublish` a function, and stringifying an
  // element walks React's internals in dev. Those two keep the value they had at the last recompute.
  const { postTitle, confirmPublish, confirmMessage } = extendedParams;
  const stringDependencies = JSON.stringify({
    ...params,
    postTitle,
    confirmPublish,
    confirmMessage,
  });

  const mergedParams = useMemo(() => {
    return {
      ...params,
      ...extendedParams,
      postId: post?.id ?? params.postId,
      modelVersionId: post?.modelVersionId ?? params.modelVersionId,
    };
  }, [post, stringDependencies]); //eslint-disable-line

  const { modelVersionId, modelId, postId } = mergedParams;

  useDidUpdate(() => {
    store.setState((state) => {
      const isSamePost = state.post && state.post.id === post?.id;
      const addedImages = state.images
        .map((x) => (x.type === 'added' ? x.data : undefined))
        .filter(isDefined);
      const postImages = post?.images ?? [];
      const images = isSamePost ? uniqBy([...postImages, ...addedImages], 'id') : postImages;

      return {
        post,
        images: images.map((data, index) => ({
          type: 'added',
          data: { ...data, index: data.index ?? index },
        })),
        texts: post?.texts ?? [],
      };
    });
  }, [post]);

  useEffect(() => {
    const handleBrowsingAway = async () => {
      // Runs after `useCatchNavigation`'s guard (registered first, by a descendant), so by here
      // the navigation is going ahead. Flush before the snapshot below: an edit still inside the
      // autosave debounce would otherwise be dropped on unmount, and the snapshot would record
      // the value it replaced.
      store.getState().flushPendingSaves();
      if (postId) {
        // console.log('browse away');
        await queryUtils.post.get.invalidate({ id: postId });
        // await queryUtils.post.getEdit.invalidate({ id: postId });
        await queryUtils.post.getEdit.setData({ id: postId }, (old) => {
          const { post, images, texts } = store.getState();
          if (!post) return old;
          return {
            ...post,
            detail: post.detail ?? null,
            images: images.map((x) => (x.type === 'added' ? x.data : undefined)).filter(isDefined),
            texts,
          };
        });
        await queryUtils.post.getInfinite.invalidate();
        await queryUtils.image.invalidate();
        if (modelVersionId) {
          await queryUtils.modelVersion.getById.invalidate({ id: modelVersionId });
          await queryUtils.image.getImagesAsPostsInfinite.invalidate();
        }
        if (modelId) await queryUtils.model.getById.invalidate({ id: modelId });
      }
    };

    Router.events.on('routeChangeStart', handleBrowsingAway);
    return () => {
      Router.events.off('routeChangeStart', handleBrowsingAway);
    };
  }, [modelVersionId, modelId, postId]); // eslint-disable-line

  return (
    <StoreContext.Provider value={store}>
      <ParamsContext.Provider value={mergedParams}>
        <PostPreviewProvider>
          <FileUploadProvider>{children}</FileUploadProvider>
        </PostPreviewProvider>
      </ParamsContext.Provider>
    </StoreContext.Provider>
  );
}

// #endregion

type PostPreviewState = {
  showPreview: boolean;
  toggleShowPreview: (value?: boolean) => void;
};
const PostPreviewContext = createContext<PostPreviewState | null>(null);
export function usePostPreviewContext() {
  const context = useContext(PostPreviewContext);
  if (!context) throw new Error('missing PostPreviewContext');
  return context;
}

function PostPreviewProvider({ children }: { children: React.ReactNode }) {
  const [showPreview, setShowPreview] = useLocalStorage({
    key: 'post-preview',
    defaultValue: false,
  });
  function toggleShowPreview(value?: boolean) {
    setShowPreview((o) => (value !== undefined ? !value : !o));
  }
  return (
    <PostPreviewContext.Provider value={{ showPreview, toggleShowPreview }}>
      {children}
    </PostPreviewContext.Provider>
  );
}
