import { useEffect, useSyncExternalStore } from 'react';

export type PostPublishOutcome = { ok: true } | { ok: false; error: string };

/**
 * The post editor's Publish button, for code that publishes without clicking it (CivBot's
 * `publish_post`): the same checks and the same publish call, read from the sidebar that owns them.
 */
export interface PostPublishHandle {
  postId: number;
  /** What the button says: Publish, Submit (to a contest), Publish chapter 1, … */
  label: string;
  /** Why publishing is not possible right now, in words for the user; empty when it is. */
  problems: string[];
  /** How many of its images will stay hidden until a moderator reviews them. */
  imagesInReview: number;
  publish(): Promise<PostPublishOutcome>;
}

let current: PostPublishHandle | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

/** Offers the sidebar's publish while it is mounted. */
export function useProvidePostPublish(handle: PostPublishHandle) {
  useEffect(() => {
    current = handle;
    changed();
    return () => {
      if (current !== handle) return;
      current = null;
      changed();
    };
  }, [handle]);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The editor's publish, or null when no post editor is open. */
export function usePostPublishHandle(): PostPublishHandle | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null
  );
}
